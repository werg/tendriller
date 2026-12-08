# Self-hosted Tendril source

Any Tendril — private or public — can keep its own Git source repository (`chronolog/source:sourceRepo`), making it **self-hosted, inspectable, and editable from any agent or browser** without the original workspace folder. The `source` topic is bound by the first write (or `tendril source init`, an administrator's `$reducers` update), so pages without source never load SQLite; once bound, every replica of the page loads `sqlite-cas.wasm`.

## 1. The minimal self-hosted Tendril (`tendril.json` + `@tendriller/kit`)

Promote shared UI, worker, media, and build helpers into bare imports from `@tendriller/kit` instead of relative `../../shared/*` paths, and use declarative `tendril.json` (`format: "tendriller-page/v1"`) so per-page `build.mjs`, `publish.mjs`, `setup.mjs`, and `agent.mjs` shims are optional:

```text
tendril.json   # name, entry, reducers, starter metadata
domain.mjs     # Chronolog reducer pinned in $reducers
page.mjs       # Browser UI importing from '@tendriller/kit'
index.html     # Page shell (worker.mjs is generated automatically if omitted)
README.md      # Human & agent instructions
```

Example `tendril.json`:

```json
{
  "format": "tendriller-page/v1",
  "name": "notes",
  "title": "Shared Notes",
  "description": "Offline-first notes with photos and search.",
  "entry": "page.mjs",
  "html": "index.html",
  "reducers": { "notes": "domain.mjs" },
  "starter": {
    "category": "productivity",
    "forkModes": ["clean", "state", "follow"]
  }
}
```

## 2. How the source repository stores commits

`createSourceRepo(session)` from `@tendriller/core/source` is the one interface to a page's
repository. The CLI, `git-remote-tendril`, hosted and local MCP and the browser kit all use it.

- **Commits on the log, bytes in content.** The `chronolog/source` reducer keeps relational state
  (`chronolog:sqlite`): `commits` (the exact Git commit object, whose SHA-1 the reducer recomputes
  from its bytes), `parents`, `refs`, `requests` and `settings`. Trees and files never enter the log:
  every directory is one `session.content` blob (`chronolog-source-tree/v1`) and every file one blob.
  Public pages store public blobs; each pushed commit names its new blobs through one linking CAS
  node, so host sync carries them to the host's CAS mirror with the push. Private pages store
  convergent-encrypted content, so the blind host sees no filename and no byte.
- **Lossless Git.** Commits and annotated tags travel as raw Git objects, so signatures (`gpgsig`),
  `mergetag`, taggers, and any other header round-trip with the exact same Git SHA-1. Readers verify
  every directory against its Git tree SHA and every file against its Git blob SHA, so a peer or
  mirror serving content cannot alter it. Unchanged directories and locally present objects are
  reused incrementally, never transferred twice.
- **Commits are never dropped.** A push always stores its commits; only the ref moves. When the ref
  moved since you read it (for example a concurrent push from an offline device ordered earlier) and
  your push is not a fast-forward of the new tip, the push lands under
  `refs/conflicts/<branch>/<opId>` (auto-fetched into `refs/remotes/origin/conflicts/*`). Fetch it,
  merge, and push again. A stale push that is still in your view is refused with `non_fast_forward`
  unless forced (or guarded with `--force-with-lease`).
- **Retries are idempotent.** Every write takes an `operationId`; the reducer records each author's
  outcome per `operationId`, and a retry replays cleanly while re-pushing a previous tip
  (`A -> B -> A -> B`) or delete/recreate/delete still applies.
- **Bounded and paginated.** A push stores at most 256 commits per operation (longer pushes are
  split; only the last part moves the ref). `refs`, `log`, `tree` and `diff` are paginated with a
  `cursor`, so a long history never exceeds the reducer's output limits.
- **One path policy.** `sourcePathPolicy` rejects empty, `.`, `..` and `.git` segments (any case),
  `__proto__`, backslashes and control characters, for every writer and reader. Public pages also
  refuse `.env*` (except `.env.example`/`.env.sample`/`.env.template`), `.tendriller/`,
  `node_modules/`, `wrap-key.json`, `*.pem` and `*.key` unless `allowUnignored` is set; review the
  diff for credentials stored under ordinary filenames.
- **Authorization.** Pushing to shared/default branches requires `publisher` or `administrator`;
  `force` on the default branch requires `administrator`. Branches configured in `$publications` may
  grant branch-scoped write/publish rights to a specific participant key, capability scope
  (`scope:branch:<name>`), or host-attested `owner.accountId`.
- **Derivation input.** Each commit exposes `treeHash` (`cas:sha256-…` of its root tree), the
  input a build derivation names for the release built from that commit.

## 3. Local coding agent DX (`git-remote-tendril`, `tendril git` & `tendril source`)

`@tendriller/tools` installs `git-remote-tendril` onto `PATH` alongside `tendril` (and `tendril git <args...>` prepends `git-remote-tendril` to `PATH` automatically if it is not globally installed). The standalone **Node SEA binary** (`tendril-<os>-<arch>`) also bundles `git-remote-tendril` as a multi-call entrypoint (`ln -s tendril git-remote-tendril`, or via `tendril git <args...>`). On machines where `git` itself is not installed, use `tendril source export <slug> [dir]` (or `tendril source checkout <slug> --no-git`), `tendril source push`, and `tendril source publish` — zero Git binary required. The helper speaks full `gitremote-helpers(7)` (`fetch`, `push`, and `option` for `verbosity`, `progress`, `cloning`, `dry-run`, `cas`, and `push-option`), so any coding agent can use standard Git:

```sh
# Workspace pages (clean URL syntax; legacy tendril://page/<slug> also supported):
git clone tendril://notes ./work/notes         # or: tendril source checkout notes ./work/notes
cd ./work/notes
git checkout -b add-tags
git commit -am "Add tag filtering"
git push --dry-run origin add-tags             # validate without mutating the page
git push -o publish origin add-tags            # push AND build+publish branch release in one step
git push --force-with-lease origin add-tags    # atomic CAS lease check
git push origin --tags                         # lossless lightweight + annotated tags
git push origin --delete add-tags              # delete remote branch

# Zero-setup read-only clone of any public openRead page (no workspace or daemon needed):
git clone tendril::https://abc.pages.tendriller.dev/ ./public-copy

tendril source status|refs|tree|log|diff notes   # inspect, paginated with --cursor/--limit
tendril source read notes page.mjs --ref add-tags
tendril source publish notes --ref add-tags --branch add-tags --message "Release tag filtering"
```

- **Works outside the workspace:** Cloning or running `tendril source checkout` records `tendril.workspace` in the clone's local `.git/config`, so subsequent `git pull`, `git fetch`, and `git push` commands from `/tmp/...` or any other folder find the workspace automatically.
- **Commit-based publishing:** `tendril source publish <slug>` builds directly from the verified Git commit in `source` (and refuses dirty checkouts unless `--from-dir` is explicitly passed), ensuring the published `treeRoot` matches a committed SHA.
- **Conflict recovery:** If another device's push to the same branch is ordered first, your commits stay under `refs/conflicts/<branch>/<opId>`. Clones and checkouts automatically configure `+refs/conflicts/*:refs/remotes/origin/conflicts/*`, so `git fetch` brings conflict refs right into `origin/conflicts/<branch>/<opId>` for `git merge` or `git cherry-pick`.

### Release provenance and drift

> **On the page log** (every new page), a release does not name a derivation yet: `source publish`
> builds and publishes the commit, and `source_publication` reports the served tree with
> `reason: 'no_derivation'` and `drift: null`. What follows describes the provenance that
> returns once derivations are on the log.

`tendril source publish` builds the release from the commit it just pushed and publishes it with
that build's derivation and this agent's signed `publication` claim (`$publications`
`{ treeRoot, derivation, claim }`, see Chronolog `docs/DERIVATIONS.md`):

- **Pinned, re-derivable builds** (`verifiable: true`, `profile: 'wasi-cas-v1'`). A declarative
  `tendril.json` page, a template whose `build.mjs` exports `pageBuild = defineStandardBuild(...)` (the kit's
  standard build), or a page with no build step (a committed `index.html`: the release is a copy
  of the committed files). The build (`tools/cli/lib/page-derivation.mjs`, protocol
  `tendriller-page-build/v1`) runs the pinned esbuild-wasm from `@chronolog/pack` over a virtual
  file system holding only its inputs: `source` (the commit's tree), `deps` (every other file the
  bundler read: template, kit, `node_modules/…`), `lock` (each import's resolution) and `params`
  (entries and the page's public `configuration.json`). The same commit builds to the same
  `treeRoot` and `drvRef` on any machine, and anyone re-derives it from CAS alone
  (`tendril --page <slug> derive <drvRef>` registers the runner). A page file the build reads
  must be committed as it is on disk (`page_build_uncommitted`). It is the only build of such a
  page: `tendril page build` runs it too (with the workspace's native esbuild of the same
  version, which writes byte-identical output), so the local `dist/` is the release
  `source publish` derives. Standalone hot-swappable modules and copied files are declared
  (`defineStandardBuild({ modules: ['facets', 'slots'], copy: ['facets.json'] })`), not coded.
- **External builds** (`verifiable: false`, `tendriller/page-build@1`). A custom `build.mjs`
  exporting `buildPage` (no shipped template has one) is trusted on its claim only. `source publish` reports
  `build.reason: 'custom_build'`, and `source status` shows `publication.published.build` with
  `verifiable: false` and a note. `$builders.requireVerifiable.publications` refuses such
  releases.

On a private page the `source` input is salted under the source key group's current epoch, so
the public derivation node names no private tree; members re-derive it by passing the tree's
files to `createPageBuildRunner({ readSource })`. The other inputs (`deps`, `lock`) are public:
the built page code contains them anyway. Anyone who rebuilds the tree differently can challenge
the claim in `$builders` (`tendril --page <slug> builders challenge|attest|prove|pardon …`).

`tendril source status <slug>` (and the `source_publication` tool) compares the served release's
source tree with `ref` (default HEAD): `drift: true` means the branch moved since the last publish.
In code: `createSourceRepo(session).derivation({ ref, fn, params, inputs })` and
`.publication({ ref })`.

### Forks as Git remotes

- Branches are refs of the page repository (`refs/heads/*`, `refs/tags/*`, `refs/conflicts/*`).
- Separate pages (forks) map to **Git remotes**: `origin` → `tendril://<slug>`; `upstream` →
  real HTTPS URL with `remote.upstream.vcs = tendril` (added by `tendril source checkout` /
  `tendril source remotes` when the page is a fork; `tendril::https://...` also works anywhere on
  the command line). A remote URL resolves to a page of your workspace (including pages granted to
  your agent), or opens a public `openRead` page read-only with zero setup.

### Two-way GitHub mirroring

```sh
tendril source mirror notes --github org/notes-starter --direction both [--all]
```

Fast-forward only and never forced (divergent histories fail cleanly with `non_fast_forward`). Pass `--all` to mirror all branches and tags, omit the URL on later runs to reuse the recorded mirror, or pass `--clear` to remove it. The page records the mirror URL without credentials, query or fragment, and errors never echo a token embedded in the URL.

## 4. Published Branch Views (`P~<branch>/`), Participant Routing & Branch ACLs

A single Tendril page can publish **multiple built UIs from different Git branches over the exact same Chronolog state**: each branch's release (`release`), its read rule (`branch_policy`) and the participant routes (`route`) are page log authority facts.

- **Addressable branch URLs:** Every published branch is addressable at `P~<branch>/` (where `P` is `/` or `/s/<key>/`; `P~<branch>` without a trailing slash redirects `302` to `P~<branch>/`). Top-level paths starting with `_tendril`, `_publications`, or `~` are reserved across the build, contract, and `$publications` reducer. `window.tendril.identity.base` remains anchored at `P`, while `window.tendril.identity.branch` (`sessionBranch()` / `mountBranchSwitcher` in `@tendriller/kit`) exposes `{ id, base, defaultBranch, isPersonal, readable }`.
- **Automatic per-participant default routing at root `P` (the page log's `route` facts):** Opening root `P` resolves the signed-in viewer's branch deterministically from the page log's routes (`resolveBranchForPrincipal`, zero PII on the public log — bindings use opaque IDs, and zero host-side permission/route tables):
  1. `route['account:<accountId>']`
  2. `route['pk:<3904-hex>']` (for any attested device/agent key of the viewer)
  3. `route['invite:<32-hex-inviteId>']` (for any signed `$admission` invite redeemed by the viewer)
  4. `route['link:<linkId>']`
  5. Personal branch whose `policy.kind === 'personal'` and `policy.owner.accountId` matches the viewer
  6. The `default` route (the page's default branch, `main` unless set)
- **"Prepare & Invite by email" workflow (works even before the invitee has a Tendriller account; 100% on-log):**
  1. Prepare and publish the companion branch (for example `supervisor` with a high-level executive dashboard over the same Chronolog SQL/event topics):
     ```sh
     git checkout -b supervisor
     # edit UI over the same shared Chronolog topics/reducers
     git commit -am "Add supervisor executive dashboard"
     git push origin supervisor
     tendril source publish <slug> --ref supervisor --branch supervisor --publication public
     ```
  2. Issue a signed email invite routed on-log to `supervisor` (email is HMAC-hashed in `$admission`, `routes['invite:<inviteId>'] = 'supervisor'` is signed in `$publications` — zero PII and zero host-only permission tables — and the running agent auto-admits their device on first sign-in with no manual approval):
     ```sh
     tendril page invite <slug> --email boss@acme.com --role writer --branch supervisor
     # Returns { inviteId, branch: "supervisor", readLinkToken: "invite:<inviteId>", link }
     ```
  3. *(Optional, for a private/hidden branch restricted from other guests on the same page)* Lock the branch to the pre-redemption invite token before they even create an account:
     ```sh
     tendril source branch-policy <slug> supervisor --kind shared --read restricted --read-links invite:<inviteId> --hidden
     ```
  4. Send `link` (`/invite/<page>/<inviteId>#invite=...`) to `boss@acme.com`. When they open it and sign in (or sign up) with `boss@acme.com`, the host verifies their email against `$admission`, records the invite redemption, auto-admits their browser into the Chronolog log, and **root `P` opens straight into their prepared `supervisor` UI** backed by live shared data.
- **Branch-level access controls (single source of truth in `$publications`):**
  - **Write/publish ACL (enforced on-log by `$publications` and `chronolog/source` via Chronolog's shared `branchWriteAllowed`):** `admins`, `publishers`, or `restricted` (by explicit `keys`, `$admission` capability `scopes`, or host-attested `owner.accountId`; always requires active `writer` status so removed/demoted keys grant nothing). A participant or personal agent who is only a `writer` (not a global `publisher`) can still push and publish to their own personal branch while being denied writes to `main`.
  - **Read ACL (defined and queried in `$publications` via `canRead` / `evaluateBranchRead`; enforced by the blind host on `P~<branch>/`, `_publications/<v>/`, `_tendril/info`, `_tendril/publication-ready`, `peers/publication`, `_tendril/cas/*`, and `_tendril/trees/*`):** `all`, `members`, or `restricted` (`accounts`, `links` — including pre-redemption `invite:<inviteId>` tokens — `keys`, `groups`), with optional `hidden: true` (returns `404` instead of `403` to hide branch existence from unauthorized viewers). Administrators and the page owner can always read every branch.
  - **Org-group reads (`read.groups`, e.g. `github-team:acme/eng`, `github-org:acme`, `google-domain:acme.com`):** a viewer's groups come only from the host attestation recorded on its `$admission` member (`attested.attestation.payload.groups`), which the host signs from the account's verified org memberships (GitHub org/team sync and webhooks, Google Workspace `hd`), limited to the groups this page's signed policies name, so no other membership reaches the public log. Nothing a viewer, a query or an op says counts as a group. When membership changes, or a policy starts or stops naming a group (a new `read.groups` covers existing members without re-admission), the host signs a newer attestation and an online administrator (browser or `tendril agent run`) submits it as `$admission` `refreshAttestation`; the read follows on that op. **Staleness window:** a GitHub webhook or Google sign-in takes effect as soon as an administrator is online (seconds); a change seen only by the next GitHub org sync (sign-in or **Sync GitHub Orgs & Teams**, cached 30 minutes) waits for that sync. Until the refresh lands, the member keeps the groups of its recorded attestation, so restrict data, not only UI code, with key groups when a departure must be immediate.
  - **Branch retention & offline SW:** Version GC preserves every active branch head (never evicting another branch's live version), live branch updates notify only tabs watching that branch, and the Service Worker caches visited branches per branch (`latestByBranch`) for full offline reloads.

### When to use Published Branch Views vs. Confidential Encrypted Branches vs. Facets vs. Page Forks

| Situation | Recommended pattern |
| --- | --- |
| Small role-specific tabs inside one shared codebase | **Single branch + Facets** (`facets.json` / `?view=`) |
| Distinct UIs over the **same** Chronolog state where server-evaluated read ACLs (`P~<branch>/`) suffice | **Published Branch Views** (`P~<branch>/` + participant routing + `$publications` branch ACLs) |
| Private page where the **app HTML/JS/CSS, reducers, schemas, private params, or branch names/UIs themselves must stay hidden from the blind host** | **Private releases + Confidential Branches** (`chronolog.reducers.<group>` + `chronolog.publications.<group>`, ciphertext retained via `$publications` retain, client-side `#~<branch>`) |
| Distinct UIs **and** subsets of the underlying data must be hidden from other participants | **Confidential Encrypted Branches bound to Chronolog Key Groups** (`tendril source publish --group <groupId> --branch <name>`) + `privateGroups` / SQL RLS |
| Participants need independent, diverging application state (sandboxes, personal copies of a starter) | **Page Forks** (`tendril page fork` / `mountPublicStarterBar`) |

### Private releases & Confidential Branches

On private pages (`privateLog: true`), application reducers, schemas, and `source` bindings live in encrypted per-group `chronolog.reducers.<group>` (never in public `$reducers`), and you can publish a **two-layer encrypted UI**:

Source publishes of standard bundled builds default to encrypted on private logs. To create a host-routed `P~<branch>/` view, set `publication: 'public'` in the build declaration or use `tendril source publish --publication public`. The Git push option uses the commit's publication declaration.

- **Public layer (`$publications`):** Generic preloaded boot shell (`index.html`, `shell.mjs`), generic Worker (`worker.mjs` + QuickJS/SQLite WASM with **zero** `domain.mjs` / schemas), and preloaded shared runtime chunks (`@tendriller/kit`, `@chronolog/peer-session/browser`, `@tendriller/core/browser-owner`, plus optional `sharedDependencies`). Optionally add opt-in `publicBranding` (`{ title, icon, themeColor }`) and `publicAssets` (such as PWA icons/manifests); in **Paranoid Mode**, `publicBranding` and `publicDependencies` are forced off automatically.
- **Private release (encrypted `tendriller.releases[.<domain>]` topic):** `app.html`, compact `app.mjs` (externalizing shared chunks via `<script type="importmap">` and auto-registering `domain.definition`), private CSS and private template `params`, each stored as the key group's private content on the page log (sealed under the group's epoch key, `content.put(..., { visibility: 'private', group })`, published as ciphertext CAS nodes). The release record (entry, CSS, params, tree root and each file's content reference) lives in the group's encrypted releases topic (program `tendriller/releases`, administrators only); the log keeps the ciphertext as long as the log keeps it. Members list and open releases through the `privatePub.list|open|readFile` owner extensions and decrypt inside the browser Worker (epoch keys never touch the main thread). Files over 512 KiB load lazily.
- **Cryptographic branch confidentiality:** Publish a branch to a restricted Chronolog Key Group (`--group <groupId>`) without leaking the branch name or assets into public `$publications`:

```js
// build.mjs
import { defineStandardBuild } from '@tendriller/kit/page-build';

export const pageBuild = defineStandardBuild({
  label: 'Private App',
  copy: ['ui/app.css'],
  publication: {
    mode: 'encrypted',
    publicBranding: false, // or { title: 'My App', icon: './icon.svg', themeColor: '#123456' }
    publicAssets: ['icon.svg'],
    encryptedAssets: ['briefing.md'],
    encryptedBlobs: { handbook: 'assets/handbook.pdf' },
    branchGroups: { main: 'default', ops: '<owner-group-id>' },
  },
});
```

```sh
tendril page publish <slug> --publication encrypted
tendril source publish <slug> --branch ops --group <owner-group-id> --publication encrypted
# Switch confidential branches locally via fragment (never sent to the host): https://<page>/#~ops
```

Manage public `$publications` branches and policies from the CLI:

```sh
tendril source branches <slug>
tendril source branch-policy <slug> supervisor --kind shared --read restricted --read-links invite:<inviteId> --hidden
tendril source branch-policy <slug> alice --kind personal --owner-account <accountId> --read restricted
tendril source branch-policy <slug> eng --read restricted --read-groups github-team:acme/eng,google-domain:acme.com --hidden
tendril source route <slug> account:<accountId> supervisor
tendril source publish <slug> --ref supervisor --branch supervisor --publication public
tendril source default-branch <slug> main
tendril source delete-branch <slug> old-preview
```

## 5. Git-less / remote agent DX (MCP `source_*` tools)

Hosted MCP, `tendril mcp-stdio` and `tendril source` dispatch through one tool table
(`SOURCE_TOOLS` in `@tendriller/core/source-tools`), so names, schemas and behaviour match on every
surface:

| Tool | Purpose |
| --- | --- |
| `source_refs` | Branches, tags and `refs/conflicts/*`, paginated |
| `source_branches` | Combined view of Git branches and published `$publications` branches, policies, and routes |
| `source_tree` | Files (path, mode, Git blob SHA, size) at `ref`, paginated |
| `source_read` | One verified file at `ref` (UTF-8, or base64 for binary) |
| `source_log` | Commit history from `ref`, newest first, paginated |
| `source_diff` | Paths added, modified or deleted between `base` (default the first parent) and `head` |
| `source_publication` | A branch's served release source tree (from its signed derivation) and `drift` against `ref` |
| `source_commit` | Apply a `{ [path]: content \| null }` patch with a stable `operationId`; `expectedOldSha` names the commit you edited; `dryRunReducerPath` loads a changed reducer in QuickJS first |
| `source_delete_ref` | Delete a branch, tag, or resolved conflict ref |
| `source_default_branch` | Read or change the repository's default branch |
| `source_branch_policy` | Set a published branch's read policy, including `read.groups` |
| `source_route` | Route `account:` / `pk:` / `invite:` / `link:` targets to a branch at the page address, or clear the route |

On private pages the trees and files are encrypted content held by the page's devices. Use the
local tools there (`tendril mcp-stdio`, `tendril source`, `git-remote-tendril`); hosted MCP answers
`source_private_unavailable`, because a RAM-only participant can neither fetch nor keep those bytes.

## 6. Public starters and temporary forks

Any `openRead` Tendril can be tried and forked by **any** visitor into their own private encrypted Tendril:

Mount `mountPublicStarterBar` from `@tendriller/kit/starter-bar` with the
page configuration and browser session. Pass `pageId` and `serviceOrigin` for
the visitor sign-in link. Supply `onStartLocalSandbox` to offer an isolated
browser-only trial.

A signed-in visitor can copy source and application state into a closed,
encrypted page under their own account. A clean start retains source and
reducer bindings and starts application state from scratch. The fork transfers
verified reachable Git objects and refs, rebuilds the destination source index
under its own content keys, and preserves Git SHAs. Retried source initialization
reuses the retained import operation identities. Larger repositories beyond the
bounded handoff use a separate Git export/import; see [page forks](PAGE_FORKS.md).
Further source changes use the fork's Git remotes. Following parent application updates
keeps the destination log unencrypted and requires a peer to deliver future
parent operations. With **Try with agent**, the closed page expires after 24
hours unless the owner uses **Keep this Tendril** to make it resident. The
service's `/fork` confirmation also offers a standalone copy of the published
app files.


## Portable application blueprints

To share the executable application without its data, use `tendril blueprint export page-blueprint.json` or `exportPageBlueprint(session)` from `@tendriller/core/blueprint`. A v2 blueprint contains the exact selected application and interpretation programs, their dependency graph, runtime and execution limits, and optional empty SQL schemas with RLS policies. Hidden programs require an explicit choice: the Forks and branches panel has an unchecked **Include private source and configuration** option; the CLI accepts `--include-private-programs`, and the SDK accepts `includePrivatePrograms: true`. That choice shares source/configuration, which can contain secrets, while retaining their private placement in an imported page. Review the file before sharing it. `createGenesisFromBlueprint` and browser-first import validate the same canonical bytes and preserve the interpreter's module, named export, and configuration. Private custom interpretation runs independently inside each authorized application scope; public control and blind-host replay remain isolated from private facts. The importer preserves the chosen privacy.

The blueprint is distinct from a Git source export: it contains the code needed to execute the page, while the self-hosted repository retains the files, commits, and provenance used to develop it. Neither blueprint export nor a clean page fork copies application rows or encryption keys.
