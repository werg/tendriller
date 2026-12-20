# Private App Reducers & Private Releases (design)

> **Status:** Implemented (2026-12-01). Private releases are group content under the one publications reducer.
> **Scope:** Move application reducers, topic names, and schemas out of the public Chronolog control partition (`$reducers` / `control_cas`), and introduce two-layer private publications — a preloaded generic public shell & shared dependencies paired with a key group's private release (its files are the group's private content) and encrypted key-group branch views.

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
| **Passive / honest-but-curious host, storage breach, backups, subpoena for stored content** | **Protected at rest.** Application data, Git `source`, app reducers/schemas/topic names, bespoke UI code, custom CSS, template params, private static assets, and private branch UIs are all AEAD-encrypted under device-held epoch keys. The host stores only the generic shared boot shell, optional public branding/dependencies, the opaque ciphertext of retained private releases, and `$*` public control state (`$admission`, `$keys`, `$seals`, `$publications`). |
| **Non-member of a key group (another member of the same page)** | **Cryptographically isolated.** Both data topics, reducer schemas/code (`chronolog.reducers.<group>`), private seals (`chronolog.seals.<group>`), and branch UI bundles (`chronolog.publications.<group>`) are encrypted under that group's epoch key. |
| **Active malicious host (MITM serving trojanized JS on visit)** | **Web-platform boundary (unchanged, made auditable).** Like every browser application, first visit trusts the host to deliver the initial boot shell and Service Worker. Moving bespoke HTML out of the host means every private page boots from the **same generic, open-source, reproducible shell** rather than per-page server-rewritten HTML; after initial install, every private file is checked against its SHA-256 in the signed private release before execution. |
| **Opt-in Hosted MCP** | **Host-trusted in RAM (unchanged).** Refused in Paranoid Mode. |

---

## 3. Part 1 — Encrypted App Reducers in Chronolog (`chronolog.reducers.<group>`)

### 3.1 Per-group encrypted reducer registry

Mirrors Chronolog's existing `chronolog.seals.<group>` pattern:

- **Topic naming (`@chronolog/protocol`):**
  - `controlFamilyTopic('reducers', group)` → `'chronolog.reducers.' + group` (and `controlFamilyTopic('reducers', null)` → `'$reducers'`)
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
| **Private release** | Encrypted `chronolog.publications.<group>` naming the group's private content; its ciphertext in the host's CAS mirror while `$publications` retains it, and on peers | Bespoke `app.mjs` (importing shared deps externally), custom CSS, private HTML templates, template `params`, private static assets (`encryptedAssets` / `encryptedBlobs`), and per-branch UIs. | All authored page files by default on `privateLog: true` pages. |

Public (`openRead`) pages continue to publish single-layer plaintext releases (fast zero-auth CDN, SEO, `scanContent()` screening, zero-setup Git clones).

### 4.2 One mechanism: group content under the one publications reducer

A private release reuses what Chronolog already has; there is no second format, endpoint or reducer.

- **Files are group content.** Each file is `session.content.put(bytes, { visibility: 'private', group, deduplicate: true })`: convergent encryption under `epochKey(epoch, group)`, chunked (64 KiB) and deduplicated, stored as public-partition CAS nodes (ciphertext chunks plus an `chronolog-enc-blob/v1` manifest that carries the group). The `ContentReference` names `{ id, epoch, bytes, mediaType, group }`; only holders of that group's epoch key can read it.
- **The release is a Chronolog release.** `chronolog.publications.<group>` is bound implicitly to the same `chronolog/publications:signedReleases` reducer as `$publications`, with `config: { contentGroup: <group> }`. Under a `contentGroup` every file must carry its `content` reference (application id, epoch, size, media type) and its group must match the topic's (`publication_content_group_mismatch`); `$publications` refuses files with `content`. Branches, routes, history, `expectedRevision` and write rules are the ones `$publications` has. `treeRoot` is `tree:sha256-<hash>`, the hash of the `chronolog-tree/v1` of path → `cas:sha256-<content id>`; members rebuild it from `files`, so the tree node (its entries are the paths) is never stored. It is spelled `tree:`, not `cas:`, because it names no stored content: a sealed write may name only content it declares (Chronolog's `content:undeclared`).
- **Boot metadata is a release file.** `tendril-release.json` (format `tendriller-private-release/v1`) carries the CSS list, the private template params and the branch's retention key.
- **The host retains opaque roots.** The publisher signs a public `$publications` `{ action: 'retain', key, roots }`: `key` is an opaque random 64-hex per branch (kept across releases in the release metadata), `roots` the release's content manifest ids. The reducer allows it to publishers and administrators only and bounds it: at most 32 keys, 1024 roots per set and the newest 3 sets per key (`roots: null` drops a key). The host stores a node in R2 (`retained-cas.ts`, outside the replayed control CAS) only while it is a retained root or a link of a kept retained node, counts it against the page's storage quota, serves it through `/_tendril/cas` to the page's readers, and drops what the retained sets no longer reach. Nodes uploaded before their `retain` reached the host are promoted from the control CAS once it does.
- **Readers read content.** A session with `casMirrors` attaches the mirror as a content source (`casMirrorContentSource`): the content layer fetches verified nodes from the mirror or from peers and decrypts them.
- **The agent keeps them.** The agent program (`attachPrivateReleaseKeeper`) pins every private release of every group it holds, so a member still recovers a release the host dropped, and after a group's epoch rotates (a member removal rotates it) it republishes the group's current releases under the new epoch.

The host learns the number of opaque objects a release has and their sizes; it never sees paths, branch names, params or plaintext.

### 4.3 Encrypted Branch Confidentiality

- A private branch binds to a Chronolog Key Group `g` (`default`, or a restricted 64-hex group `G`):
  - Its release lives in `chronolog.publications.<g>`, and its files are group `g`'s content.
  - The host serves the **same generic public shell** — neither the branch name nor its UI leaks to the host.
  - After the browser session opens, the shell checks which branch publications the device can decrypt (preferring an explicit client-only fragment `#~<branch>` — which browsers never send to servers — or an encrypted per-participant route, or the newest release of a non-default group).
  - Members without group `G`'s key cannot decrypt the branch manifest, its UI code, or its data topics.
- **Removal.** A removed member keeps the epoch keys it held, so it can still read a release published before its removal. The next release (the agent's republish after the rotation, and every later one) uses the new epoch and is closed to it.

### 4.4 Browser Boot & Decrypted App Mounting

1. Browser navigates to the private page URL → Worker serves the generic public shell `index.html` with hints for its critical modules, configuration and WASM. The runtime starts the Worker early. The broad `@tendriller/kit` remains importable but is not eagerly imported or preloaded by the shell; the shell imports its required helpers directly.
2. `shell.mjs` boots the session Worker in parallel with auth/admission. Device-management controls load only when access is needed; a late import cannot remount them after admission. While waiting for approval or sign-in, only generic Tendriller chrome is visible (no leaked app branding unless `publicBranding` was opted in).
3. As soon as the session holds the group epoch key and decrypts `chronolog.publications.<g>`:
   - The Worker (`privatePub.open`) checks the release's `treeRoot` against its files and reads every file up to 512 KiB (larger ones on demand, `privatePub.readFile`) through `session.content`, from peers or the host's CAS mirror, verifying each file's SHA-256. Epoch keys never leave the Worker.
   - **Mount path:**
     - Waits for Service Worker readiness in parallel with release selection and content retrieval, then registers decrypted files under `/_tendril/private/<treeRoot hash>/<path>` (in-memory SW map, cleared on sign-out and removal).
     - Injects decrypted stylesheets and updates `document.title` locally.
     - Imports the entry module (`/_tendril/private/<treeRoot hash>/app.mjs` when the SW is active, or an ESM `Blob` URL using the shell's `<script type="importmap">` when the SW is not yet controlling on cold first visit).
     - Exposes `window.tendril.privateApp` (`params`, `branch`, `files`, `lazy`, `readAsset(path)`, `assetUrl(path)`).
4. When a newer release arrives over Chronolog sync, `shell.mjs` opens and remounts it without a server round-trip for HTML.

### 4.5 Build & Authoring Tooling (`tendril.json`)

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
- **Declarative assets & standalone modules:** Declare `publication`, `encryptedAssets`, `publicAssets`, `modules`, `copy`, and `worker` options directly in `tendril.json`, and place any custom Worker RPC handlers in `worker-extensions.mjs` (loaded automatically after decrypt on encrypted releases).

---

## 5. Where it lives

- Chronolog: content groups (`packages/peer-session/src/content.ts`, `ContentPutOptions.group`), the `contentGroup` config and `retain` action of `chronolog/publications:signedReleases` (`packages/materializer/src/std-modules.ts`), the implicit `chronolog.publications.<g>` binding (`kernel.ts`), and the CAS-mirror content source (`content-mirror.ts`).
- Tendriller: `@tendriller/core/private-publication` (`contract/private-publication.mjs`, re-exported via `session/private-publication.mjs`: prepare, publish, open, republish, keeper), `contract/sandbox-package.mjs` (`generateEncryptedPublicShell`, `packageEncryptedSandboxBuild`), the retained CAS store (`server/src/retained-cas.ts`, wired into `cas-mirror.ts`), the page Worker's `privatePub.*` extension (`docs/tutorial/shared/helpers/page-worker.mjs`), the 2-line shell & loader (`docs/tutorial/shared/helpers/private-shell.mjs`, `private-app-loader.mjs`), the declarative build (`tools/cli/lib/page-derivation.mjs`, `tools/cli/lib/page-config.mjs`, `tools/cli/lib/sandbox-build.mjs`) and `publishEncryptedPage` (`docs/tutorial/shared/publish.mjs`).
