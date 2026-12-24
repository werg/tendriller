# Private app code and private releases (design)

Status: private releases are implemented: a private page's bespoke app is a key group's private
content on the page log, and only a generic boot shell is public. Private reducer code is not: reducer
modules are public content on the log, so reducer code is not hidden from the host.

## Why

Tendriller pages are bespoke, agent-generated apps, not one shared generic client. On a private log
the dynamic data (encrypted operations, SQLite-CAS rows, the Git `source` topic) is end-to-end
encrypted from the host, but two things could still sit in plaintext on it:

1. **Application reducers and schemas.** Topic bindings name their modules by content address; the
   module source is content on the log.
2. **The published UI and static content** (`index.html`, bundles, CSS, copy, reports, images).

Plaintext code and assets can leak sensitive user context, baked-in reports, domain models and
private branch names at rest. At the same time, 95% or more of a page's byte weight (`tendril.js`,
`worker.mjs`, `quickjs-ng`, `sqlite-cas.wasm`, `@chronolog/peer-session`, `@tendriller/kit`, standard
vendor libraries) is generic and benefits from HTTP preloading, immutable R2 caching and 103 Early
Hints.

## Trust boundaries

| Adversary | Protection |
| --- | --- |
| Passive or honest-but-curious host, storage breach, backups, subpoena for stored content | Protected at rest. Application data, Git `source`, bespoke UI code, custom CSS, template params, private static assets and private branch UIs are AEAD-encrypted under device-held epoch keys. The host stores the generic shared boot shell, Worker and WASM, opaque ciphertext, and the reducer modules in the clear. Topic and group names stay public on the log like every page log's topic names. |
| A member outside a key group (another member of the same page) | Cryptographically isolated. The group's data topics and its private releases are encrypted under that group's epoch key. Its reducer code is not. |
| Active malicious host (serving trojanized JS on a visit) | Web-platform boundary, unchanged but auditable. Like every browser application, a first visit trusts the host to deliver the boot shell and Service Worker. Moving bespoke HTML out of the host means every private page boots from the same generic, open-source, reproducible shell. |
| Opt-in hosted MCP | Host-trusted in RAM. Refused in Paranoid mode. |

## Reducer code

A topic binding names its module by content address (`cas:sha256-...`), and only a holder of `bind`
changes it. The module source and its dependencies are public content on the log, on private pages
too (`contentImports`, `session/log-page.mjs`), and the host reads them to announce the builtins a
page needs (`server/src/log-builtins.ts`). So a reducer must hold no secrets or personal data: its
rules, field names and texts are not hidden. Its topics' data is encrypted.

## Two-layer private publications

| Layer | Where it lives | Contents |
| --- | --- | --- |
| Public | The log's `release` register for `main`, served from R2 | Generic boot shell (`index.html`, `shell.mjs`, an import map), `worker.mjs` and WASM (`quickjs-ng`, `sqlite-cas.wasm`), `@tendriller/kit`, shared vendor chunks, `tendriller-boot.json` for 103 Early Hints, a minimal `configuration.json`, and optional opt-in `publicBranding` (title, icon, theme color) and `publicAssets` |
| Private release | The group's encrypted `tendriller.releases` topic (`tendriller.releases.<domain>` for a declared group's domain) | The bespoke app (`app.mjs` importing shared dependencies externally), custom CSS, private HTML templates, template params, private static assets and per-branch UI |

A public page (`--access read`) publishes a single-layer plaintext release (zero-auth CDN, SEO,
screening, zero-setup Git clones). The loader opens either kind alike.

### One mechanism: group content and a releases program

- **Files are group content.** Each file is `app.content.put(bytes, { visibility: 'private', group })`:
  sealed under the group's epoch key, its ciphertext published to the log service as public CAS nodes
  that nobody without the key can read.
- **The release record is topic state.** Paths, hashes, content references, entry, CSS and params
  are the state of `tendriller.releases`, bound to the `tendriller/releases` program
  (`contract/private-publication.mjs`): only members of the group read it, so paths and branch names
  never reach the host. An administrator publishes or unpublishes a branch, sets encrypted
  participant or invite routes, and sets the default branch.
- **`treeRoot` names the release.** `tree:sha256-<hex>` is the hash of the `chronolog-tree/v1` of path
  to `cas:sha256-<content id>`. It is an identity, never stored as content (the node would put the
  paths in clear on the host); readers rebuild it from the files to check them.
- **The host learns** the number of opaque objects a release has and their sizes. It never sees
  paths, branch names, params or plaintext.

### Branch confidentiality

- A private branch binds to a key group `g` (the page's own, or a declared group). Its release lives
  in the group's `tendriller.releases` topic and its files are `g`'s content. The host serves the
  same generic public shell, so neither the branch name nor its UI leaks.
- After the session opens, the shell checks which branch releases the device can decrypt, preferring
  a client-only fragment `#~<branch>` (browsers never send fragments to servers), an encrypted
  per-participant route, or the newest release of a non-default group. Members without `g`'s key
  cannot read the branch's record, its UI code or its data topics.
- **Removal.** A removed member keeps the epoch keys it held, so it can still read a release
  published before its removal. A release published after the rotation uses the new epoch and is
  closed to it.

### Browser boot and mounting

1. The browser opens the private page URL. The Worker serves the generic shell with hints for its
   critical modules, configuration and WASM. The runtime starts the Worker early.
2. `shell.mjs` boots the session Worker in parallel with sign-in and admission. While waiting for
   approval or sign-in only generic Tendriller chrome is visible (no app branding unless
   `publicBranding` was opted in).
3. As soon as the session holds the group's epoch key and decrypts `tendriller.releases`, the
   Worker (`privatePub.open`) checks the release's `treeRoot` against its files and reads small
   files with the release (larger ones on demand, `privatePub.readFile`), verifying each file's
   SHA-256. Epoch keys never leave the Worker.
4. The loader registers the decrypted files at `/_tendril/private/<treeRoot hash>/<path>` in the
   Service Worker (in memory, cleared on sign-out and removal), injects the stylesheets, sets
   `document.title` and imports the entry module (through the Service Worker, or an ESM Blob URL with
   the shell's import map before the Service Worker controls the page on a cold first visit). It
   exposes `window.tendril.privateApp` (`params`, `branch`, `files`, `lazy`, `readAsset(path)`,
   `assetUrl(path)`).
5. When a newer release arrives over sync, the loader (`followPrivateRelease`) fetches it and tells the
   runtime (`tendril.publication.privateRelease`), and the page reloads into it by the same rules as
   for a public release: a draft, a hold or a call defers it. The host announces only the public shell,
   which a new private release usually leaves unchanged.

Paranoid mode forces `publicBranding: false`: only the standard Tendriller shell, Worker and WASM
are public.

## The `publication` block of `tendril.json`

A page declares how it publishes under `publication` (a mode string or an object). Read by
`tools/cli/lib/page-publish.mjs`, `sandbox-build.mjs` and `contract/sandbox-package.mjs`:

- `mode`: `auto` (the default; encrypted on a private log), `public` or `encrypted`.
- `publicBranding` (`{ title, icon, themeColor }` or `true`) and `publicAssets` (paths such as PWA
  icons): the only app-specific things the public shell carries. Both are off in Paranoid mode.
- `encryptedAssets` (paths) and `encryptedBlobs` (`{ name: path }`): extra files that join the
  encrypted release, the blobs fetched on demand by name rather than loaded with the release.
- `branchGroups` (`{ branch: group }`) and `group`: the key group a branch's release is sealed to.
- `sharedDependencies`, `encryptedBlobs` or a custom worker entry (unless `genericWorker: true`):
  the in-log Oxc build declines these and the page builds with the offline builder instead.

## Where it lives

- Tendriller: `@tendriller/core/private-publication` (`contract/private-publication.mjs`, re-exported
  by `session/private-publication.mjs`: publish, unpublish, open, copy, capture, routes and the default branch), `contract/sandbox-package.mjs`
  (`generateEncryptedPublicShell`, `packageEncryptedSandboxBuild`), the page Worker's `privatePub.*`
  extension (`docs/tutorial/shared/helpers/page-worker.mjs`), the shell and loader
  (`docs/tutorial/shared/helpers/private-shell.mjs`, `private-app-loader.mjs`), and the build
  (`tools/cli/lib/page-derivation.mjs`, `tools/cli/lib/page-config.mjs`,
  `tools/cli/lib/sandbox-build.mjs`).
- Chronolog: content groups (`ContentPutOptions.group`) and the CAS-mirror content source.
