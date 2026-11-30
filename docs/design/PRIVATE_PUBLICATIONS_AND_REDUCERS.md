# Private App Reducers & Two-Layer Encrypted Publications (design)

> **Status:** Implementation in progress (2026-11-30).
> **Scope:** Move application reducers, topic names, and schemas out of the public Chronolog control partition (`$reducers` / `control_cas`), and introduce two-layer private publications — a preloaded generic public shell & shared dependencies paired with an end-to-end encrypted application bundle and encrypted key-group branch views.

---

## 1. Motivation & Privacy Gap Addressed

Previously on a `privateLog: true` Tendril:
- **Dynamic application data** (`visibility: 'encrypted'` ops, SQLite-CAS rows, private `session.content` blobs, and the self-hosted `source` Git topic) was end-to-end encrypted from the host.
- **However, two bespoke layers stayed plaintext on the host:**
  1. **Application reducers & schemas (`$reducers` + `control_cas`):** Even though `TopicKernel({ blindHostMode: true })` never executes non-`$` application topics, every app reducer module and every topic name in `$reducers.topics` lived in the public control partition.
  2. **Published application UI & static content (`$publications` → R2 `stored_files`):** Every page's `index.html`, JS bundles, CSS, static copy, reports, and images were stored unencrypted in R2 and scanned/rewritten by the Worker.

Because Tendriller pages are **bespoke, agent-generated apps** rather than one shared generic client, plaintext HTML/JS/static assets and reducer schemas can leak sensitive user context, baked-in reports, domain models, and private branch names at rest.

At the same time, **95%+ of a page's byte weight** (`tendril.js`, `worker.mjs`, `quickjs-ng`, `sqlite-cas.wasm`, `@chronolog/peer-session`, `@tendriller/kit`, and standard vendor libraries) is completely generic and benefits massively from HTTP preloading, immutable R2 caching, and 103 Early Hints.

---

## 2. Threat Model & Exact Trust Boundaries

| Adversary | Protection |
| --- | --- |
| **Passive / honest-but-curious host, storage breach, backups, subpoena for stored content** | **Protected at rest.** Application data, Git `source`, app reducers/schemas/topic names, bespoke UI code, custom CSS, template params, private static assets, and private branch UIs are all AEAD-encrypted under device-held epoch keys. The host stores only the generic shared boot shell, optional public branding/dependencies, opaque ciphertext blobs, and `$*` public control state (`$admission`, `$keys`, `$seals`, `$publications`). |
| **Non-member of a key group (another member of the same page)** | **Cryptographically isolated.** Both data topics, reducer schemas/code (`chronolog.reducers.<group>`), private seals (`chronolog.seals.<group>`), and branch UI bundles (`chronolog.publications.<group>`) are encrypted under that group's epoch key. |
| **Active malicious host (MITM serving trojanized JS on visit)** | **Web-platform boundary (unchanged, made auditable).** Like every browser application, first visit trusts the host to deliver the initial boot shell and Service Worker. Moving bespoke HTML out of the host means every private page boots from the **same generic, open-source, reproducible shell** rather than per-page server-rewritten HTML; after initial install, encrypted bundles are verified against the signed Chronolog log before execution. |
| **Opt-in Hosted MCP** | **Host-trusted in RAM (unchanged).** Refused in Paranoid Mode. |

---

## 3. Part 1 — Encrypted App Reducers in Chronolog (`chronolog.reducers.<group>`)

### 3.1 Per-group encrypted reducer registry

Mirrors Chronolog's existing `chronolog.seals.<group>` pattern:

- **Topic naming (`@chronolog/protocol`):**
  - `PRIVATE_REDUCERS_PREFIX = 'chronolog.reducers.'`
  - `privateReducersTopic(group = 'default')` → `'chronolog.reducers.' + group`
- **Implicit kernel binding on `privateLog: true`:**
  - The kernel implicitly binds `chronolog.reducers.<g>` (for `g === 'default'` or any key group `g` in `$keys.groups`) to `{ module: 'chronolog/admission', export: 'privateReducers', group: g }` using the standard `chronolog/admission` module from public `$reducers.imports` — **without** naming `chronolog.reducers.<g>` in public `$reducers`.
  - Similarly, `chronolog.seals.<g>` is implicitly bound to `{ module: 'chronolog/seals', export: 'privateSeals', group: g }` when not explicitly bound in public `$reducers`.
- **Standard reducer (`chronolog/admission:privateReducers`):**
  - Authorization: `ctx.can('administrator')` (same as `adminOnlyReducers` and `privateSeals`).
  - Input: `{ imports?, topics?, modules?, casNodes?, unmetered?: { add?, remove? }, quarantine?, verifierFuel? }`.
  - Rules:
    - Rejects any `$*` topic in `input.topics` (`private_reducers_control_topic`).
    - Rejects any topic binding whose explicit `group` differs from `<g>` (`private_reducers_group_mismatch`).
    - For `g !== 'default'`, enforces deterministic collision-free topic namespacing so two subgroups can never collide in `#topics` on replicas holding both keys: topic names in a non-default subgroup must match `chronolog.<kind>.<g>` or `g:<g12>:<name>` (where `<g12>` is `g.slice(0, 12)`). `default` allows any non-`$` topic name (`notes`, `source`, `tasks`, etc.) that does not use another group's namespace.
    - Never stores raw `modules` or `casNodes` bytes inside the JSON topic state — the committed topic state stays compact (`{ imports, topics, unmetered?, quarantined?, verifierFuel? }`).

### 3.2 Blind-host & offline replication of private reducer code

Because the blind host only mirrors `public` CAS (`control_cas`), a fresh device booting from the blind mailbox with no peers online must still obtain private reducer source modules:

- An encrypted `chronolog.reducers.<g>` op may carry inline verified code payloads:
  - `modules?: Record<string, string>` (`"cas:sha256-<hex>": "<utf8 JS source>"`), and/or
  - `casNodes?: { hash: string; bytes: string; links?: string[] }[]` (base64-encoded CAS DAG nodes for multi-file `chronolog-pkg/v1` / WASM packages).
- In `TopicKernel`:
  - During evaluation of a `chronolog.reducers.<g>` op, the kernel validates every hash (`computeCasHash(bytes, links) === hash`, bounded by genesis limits) and stages the nodes in memory; **only if `$admission.authorize`, `privateReducers.reduce`, seals, and `$admission.verify` all accept** are they written into the local `'private'` CAS partition on commit (preventing unauthorized CAS pollution).
  - `#commitTopics` and `collectReachableRoots()` extract CAS hashes from all `chronolog.reducers.*` topics into `#historicalReducerRoots`, so encrypted snapshot bundles automatically carry active private reducer CAS nodes.
  - `reducersNeedSqlite` inspects all `chronolog.reducers.*` topics alongside `$reducers` so `sqlite-cas.wasm` loads lazily whenever a private reducer imports `chronolog:sqlite` / `chronolog/sql` / `chronolog/source`.

### 3.3 Effective config resolution & private reducer seals

- **Public ops (`visibility: 'public'`):** Always resolve solely against public `$reducers`. Blind host behavior is bit-for-bit identical.
- **Encrypted ops in group `g`:** Merge public `$reducers` with `topics['chronolog.reducers.' + g]`:
  - `runtime`: inherited from public `$reducers.runtime`.
  - `imports`: `{ ...public.imports, ...private.imports }` (private may not override standard `chronolog/*` control specifiers).
  - `topics`: `{ ...public.topics, ...private.topics }` (private may not shadow a topic already bound in public `$reducers.topics`).
  - `unmetered` / `quarantined`: union of public + private sets. In Paranoid Mode, `privateReducers` clears/refuses `unmetered` entries just like public `$reducers`.
- **Private reducer seals (`chronolog.seals.<g>`):**
  - Extend `privateSeals` to enforce `reducers[topic] = true` (in addition to `paths`) inside group `g`'s partition, so sealing an app reducer never leaks its topic name into public `$seals.reducers`.
- **Backward compatibility:**
  - Existing logs with app topics bound in public `$reducers` continue to work unchanged.
  - New private Tendriller pages leave `genesis.initialTopics.$reducers` strictly `$*`-control-only, and submit one encrypted `chronolog.reducers.default` op immediately on initialization.

---

## 4. Part 2 — Two-Layer Private Publications & Encrypted Branches

### 4.1 Layer split

| Layer | Where it lives | Contents | Default on private pages |
| --- | --- | --- | --- |
| **Public Layer** | Ordinary signed `$publications` op → R2 `stored_files` | Generic boot shell `index.html`, `shell.mjs`, `<script type="importmap">`, `worker.mjs` + WASM (`quickjs-ng`, `sqlite-cas.wasm`), `@tendriller/kit`, shared public vendor chunks, `tendriller-boot.json` (103 Early Hints), minimal `configuration.json`, optional opt-in `publicBranding` (title/icon/theme-color) & explicit `publicAssets`. | Preloaded & cached at edge/browser; zero bespoke app logic, copy, or private template params. |
| **Encrypted Layer** | Encrypted Chronolog topic `chronolog.publications.<group>` + opaque ciphertext blobs in R2 (`/_tendril/blobs/<cipherHash>`) + P2P `session.content` fallback | Bespoke `app.mjs` (importing shared deps externally), custom CSS, private HTML templates, template `params`, private static assets (`encryptedAssets` / `encryptedBlobs`), and per-branch UIs. | All authored page files by default on `privateLog: true` pages. |

Public (`openRead`) pages continue to publish single-layer plaintext releases (fast zero-auth CDN, SEO, `scanContent()` screening, zero-setup Git clones).

### 4.2 Opaque encrypted blob store on the host (`/_tendril/blobs/<hash>`)

To keep the Durable Object SQLite mailbox small and cold loads fast (1 R2 fetch instead of chunked mailbox sync):
- `PUT /_tendril/blobs/<sha256Hex>` — Authorized for page owner or `$publications` publishers (`publication:write` for agents). Verifies `sha256(body) === hash` and enforces page/account storage quotas. Stores bytes verbatim in R2 at `t/<tid>/blobs/<hash>` with **no `scanContent()`, no HTML parsing, and no metadata inference**.
- `GET /_tendril/blobs/<sha256Hex>` — Authorized for authenticated page readers. Responds with `Cache-Control: private, max-age=31536000, immutable`, `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`.
- **Format (`tendriller-enc-bundle/v1`):**
  - Small/medium app files (JS, CSS, JSON, small assets) are packed into one deterministic binary bundle (JSON header + raw file slices), padded to power-of-2 bucket sizes (minimum 4 KiB) to obscure exact app size, and AEAD-encrypted with per-blob 256-bit AES-GCM key derived via HKDF-SHA256 from the group's epoch key (`info = "tendriller/private-pub/v1:<logId>:<group>:<epoch>"`, `aad = "tendriller/private-pub/v1:<logId>:<group>:<epoch>:<plainRootHash>"`).
  - Large binary assets (`encryptedAssets` / `encryptedBlobs` above a configurable inline threshold, e.g. 256 KiB) are encrypted individually as separate opaque blobs and fetched lazily on demand.
  - Publishers also mirror the ciphertext blob into `session.content` (or peers serve it by hash) so pruned R2 blobs remain P2P-recoverable.

### 4.3 Encrypted publication manifest (`chronolog.publications.<group>`)

A lightweight encrypted topic (bound via `chronolog.reducers.<group>` to `chronolog/publications:privatePublications` or a standard encrypted publication reducer) stores per-branch encrypted releases:

```json
{
  "format": "tendriller-private-publications/v1",
  "defaultBranch": "main",
  "branches": {
    "main": {
      "revision": 3,
      "opId": "<64-hex>",
      "release": {
        "format": "tendriller-encrypted-release/v1",
        "entry": "app.mjs",
        "css": ["app.css"],
        "params": { "title": "Private Notes" },
        "bundle": {
          "cipherHash": "<sha256-hex>",
          "cipherSize": 32768,
          "plainRootHash": "<sha256-hex>",
          "nonce": "<24-hex>",
          "epoch": 0,
          "group": "default"
        },
        "files": [
          { "path": "app.mjs", "sha256": "<64-hex>", "size": 14200, "type": "text/javascript; charset=utf-8" }
        ],
        "blobs": {
          "assets/chart.png": {
            "cipherHash": "<64-hex>",
            "cipherSize": 65536,
            "plainHash": "<64-hex>",
            "plainSize": 52100,
            "type": "image/png",
            "nonce": "<24-hex>",
            "epoch": 0,
            "group": "default"
          }
        }
      }
    }
  }
}
```

Authorization: requires `ctx.can('publisher')` or `ctx.can('administrator')` (plus optional per-branch write rules matching `$publications`).

### 4.4 Encrypted Branch Confidentiality

- A private branch binds to a Chronolog Key Group `g` (`default`, or a restricted 64-hex group `G`):
  - Its encrypted publication lives in `chronolog.publications.<g>`, and its ciphertext blobs are encrypted under group `g`'s epoch key.
  - The host serves the **same generic public shell** — neither the branch name nor its UI leaks to the host.
  - After the browser session opens, the shell checks which encrypted branch publications the device can decrypt (preferring an explicit client-only fragment `#~<branch>` — which browsers never send to servers — or an encrypted per-participant route, or the highest-priority decrypted branch).
  - Members without group `G`'s key cannot decrypt the branch manifest, its UI code, or its data topics.

### 4.5 Browser Boot & Decrypted App Mounting

1. Browser navigates to the private page URL → Worker serves the generic public shell `index.html` with `Link` 103 Early Hints for `tendril.js`, `worker.mjs`, WASM, `@tendriller/kit`, and shared public deps.
2. `shell.mjs` boots the session Worker in parallel with auth/admission. While waiting for approval or sign-in, only generic Tendriller chrome is visible (no leaked app branding unless `publicBranding` was opted in).
3. As soon as the session holds the group epoch key and decrypts `chronolog.publications.<g>`:
   - Fetches `bundle.cipherHash` from `/_tendril/blobs/<cipherHash>` (falling back to P2P `session.content` if missing on host).
   - Decrypts in WebCrypto AES-GCM and verifies `sha256` of every unpacked file against the signed manifest.
   - **Mount path:**
     - Registers the decrypted virtual files with the Service Worker under `/_tendril/private/<plainRootHash>/<path>` (in-memory/private SW map, cleared on sign-out and removal).
     - Injects decrypted stylesheets and updates `document.title` locally.
     - Imports the entry module (`/_tendril/private/<plainRootHash>/app.mjs` when SW is active, or an ESM `Blob` URL referencing the shell's `<script type="importmap">` / `window.__TENDRIL_SHARED__` when SW is not yet controlling on cold first visit).
     - Exposes `window.tendril.privateApp` (`params`, `branch`, `files`, `readAsset(path)`, `assetUrl(path)`, `onUpdate(fn)`).
4. When a newer encrypted release arrives over Chronolog sync, `shell.mjs` decrypts and hot-swaps / remounts seamlessly without a server round-trip for HTML.

### 4.6 Build & Authoring Tooling (`tendril.json` & `defineStandardBuild`)

Declarative `tendril.json` fields (all optional with safe defaults):

```json
{
  "format": "tendriller-page/v1",
  "name": "my-private-app",
  "entry": "page.mjs",
  "reducers": { "notes": "domain.mjs" },
  "publication": {
    "mode": "encrypted",
    "publicBranding": false,
    "publicDependencies": true,
    "publicAssets": [],
    "encryptedAssets": ["briefing.md", "assets/diagram.png"],
    "encryptedBlobs": {
      "report": "data/report.json"
    }
  }
}
```

- **Defaults:**
  - `privateLog: true` → `publication.mode` defaults to `'encrypted'`, `publicBranding` defaults to `false` (generic shell title/icon; set `{ title, icon, themeColor }` or `true` to opt in), `publicDependencies` defaults to `true` (shared `@tendriller/kit` + standard npm deps preload from R2; `false` pulls non-kit deps into the encrypted layer).
  - `privateLog: false` (`openRead`) → `publication.mode` defaults to `'public'`.
  - **Paranoid Mode:** Forces `publicBranding: false` and `publicDependencies: false` (only the standard Tendriller shell, Worker, WASM, and `@tendriller/kit` are public; all page-specific deps and assets are encrypted).
- **Custom pages (`defineStandardBuild`):** Adds `publication`, `encryptedAssets`, and `publicAssets` options alongside `modules` and `copy`.

---

## 5. Phased Implementation Plan

1. **Phase 1 — Chronolog encrypted app reducers (`chronolog`):**
   - Add `PRIVATE_REDUCERS_PREFIX`, `privateReducersTopic`, `privateReducers` in `std/admission.ts` (reusing `REDUCERS_STATE_JS`), and `reducers` support in `std/seals.ts:privateSeals`.
   - Update `TopicKernel` (`kernel.ts`) for implicit `chronolog.reducers.<g>` / `chronolog.seals.<g>` bindings, verified inline `modules`/`casNodes` ingestion into `'private'` CAS, effective merged reducer config per group, private reducer seals, and `#historicalReducerRoots` tracking.
   - Update `reducersNeedSqlite` (`sqlite-need.ts`), `planPrivateReducerSync` (`reducer-sync.ts`), and `session.setPrivateReducers(...)` (`session.ts`).
   - Add comprehensive unit & blind-host parity tests; pack and vendor updated `@chronolog/*` archives into Tendriller.
2. **Phase 2 — Tendriller private reducer wiring:**
   - Update `openPageGenesis` / `createPageGenesis` (`session/admission.mjs`), `prepareHost` / `setup` / `init`, `tendril reducers publish`, and `source` init to bind app reducers in `chronolog.reducers.default` on private pages so `genesis` and `control_cas` contain zero app reducers or topic names.
   - Verify Hosted MCP hydrates private reducers seamlessly in RAM.
3. **Phase 3 — Opaque encrypted blob endpoint & encrypted publication protocol:**
   - Add `/_tendril/blobs/<hash>` R2 endpoint (`server/src/private-blobs.ts`, wired into `tendril.ts` and `router.ts`) with quota enforcement and zero content scanning.
   - Add `@tendriller/core/private-publication` (`contract/private-publication.mjs`): deterministic bundle packing, power-of-2 padding, HKDF-AES-256-GCM encrypt/decrypt, manifest verification, and encrypted publication reducer (`privatePublications`).
   - Add Service Worker virtual mount (`/_tendril/private/...`) + cold-start Blob ESM mount + `window.tendril.privateApp` in `runtime/` and generic shell builder in `docs/tutorial/shared/` & `tools/cli/lib/page-derivation.mjs`.
4. **Phase 4 — Two-layer build tooling & encrypted branches:**
   - Extend `defineStandardBuild`, `tendril.json`, `page-derivation.mjs`, `publish.mjs`, and `source-git.mjs` to emit public shell + encrypted app bundle + custom `encryptedAssets`/`encryptedBlobs`, and bind private branches to Chronolog key groups.
5. **Phase 5 — Precise privacy copy, documentation, and full verification:**
   - Update `server/src/site-copy.json`, `docs/SECURITY_SCENARIOS.md`, `docs/AUTHORITY_AND_PUBLICATIONS.md`, `docs/ARCHITECTURE.md`, `docs/MEMBERSHIP.md`, `docs/BUILD_AN_APP.md`, `docs/design/PARANOID_MODE.md`, `README.md`, and `AGENTS.md`.
   - Run full test suites across Chronolog and Tendriller.
