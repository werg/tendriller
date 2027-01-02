# Self-hosted Tendril source

Any Tendril — private or public — can keep its own Git source repository (`chronolog/source:sourceRepo`), making it **self-hosted, inspectable, and editable from any agent or browser** without the original workspace folder. Every new page log has a `source` topic in its default domain (public on a public page, under the page key on a private one). It is bound to `chronolog/source` on the log by the first push (or `tendril source init`) from a device that may `bind`, so pages without source never load SQLite; once bound, every replica of the page loads `sqlite-cas.wasm`. A log created before this has no `source` topic and answers `source_unavailable`.

## Independent repositories and protected merges

Use `source` for the page's own Git repository and `repo.NAME` for additional
repositories in the same log. A named remote such as `tendril://work/repo.admin`
selects one repository for Git reads and writes. With main protected, use
`git push review HEAD:refs/heads/proposal` and confirm the exact fast-forward
in Home → Repositories. See [protected merges](PROTECTED_MERGES.md) for
enrollment and the difference between merge and deployment authority.
Check that the installed Home panel and source program both support
offline recovery before sealing a binding. Only public keys belong in
enrollment. Keep the offline signer separate from the workspace and
retain a second administrator device.

## 1. The minimal self-hosted Tendril (`tendril.json` + `@tendriller/kit`)

Promote shared UI, worker, media, and build helpers into bare imports from `@tendriller/kit` and its files instead of relative `../../shared/*` paths, and use declarative `tendril.json` (`format: "tendriller-page/v1"`) so per-page `build.mjs`, `publish.mjs`, `setup.mjs`, and `agent.mjs` shims are optional:

```text
tendril.json   # name, entry, reducers, starter metadata
domain.mjs     # Chronolog reducer, bound to a topic on the page log
page.mjs       # Browser UI importing from '@tendriller/kit'
index.html     # Page shell (worker.mjs is generated automatically if omitted)
README.md      # Human & agent instructions
```

`@tendriller/kit` itself has only what every page needs before it shows anything. Everything else is imported
from its own file: [What is in the kit](KIT.md).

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
  every directory is one `session.content` blob (`chronolog-source-tree/v2`) and every file one blob.
  Public pages store public blobs and private pages store private content under the page key
  (`content.put`). A directory is named by its content list, a node in clear that links the text and
  everything the text names (Chronolog `docs/WASI_PROCESSES.md`, "Content lists"): the log takes a
  push only when the service holds all of it. The host holds only ciphertext on a private page, so it
  sees no filename and no byte, only how many pieces a folder has.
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
- **Bounded and paginated.** A push stores at most 64 commits per operation (longer pushes are
  split; only the last part moves the ref). `refs`, `log`, `tree` and `diff` are paginated with a
  `cursor`, so a long history never exceeds the reducer's output limits.
- **One path policy.** `sourcePathPolicy` rejects empty, `.`, `..` and `.git` segments (any case),
  `__proto__`, backslashes and control characters, for every writer and reader. Public pages also
  refuse `.env*` (except `.env.example`/`.env.sample`/`.env.template`), `.tendriller/`,
  `node_modules/`, `wrap-key.json`, `*.pem` and `*.key` unless `allowUnignored` is set; review the
  diff for credentials stored under ordinary filenames.
- **Authorization.** Pushing requires the module's `writer`, which the log answers for whoever
  holds `write` (writers, key couriers, admins and owners); the first push binds the `source` topic,
  which needs `bind` (owners and admins). `force` on the default branch requires `administrator`.
  There are no branch-scoped write rights: publishing a branch needs the log's `bind` capability.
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

tendril source status notes                      # what the page serves, and whether its source moved on
tendril --page notes source log                  # also refs, tree and diff; paginated with --cursor/--limit
tendril --page notes source read page.mjs add-tags
tendril source publish notes --ref add-tags --branch add-tags --message "Release tag filtering"
```

- **Pages outside the workspace:** `git clone tendril::<url>` of a public page that is not one of your workspace's pages reads its page log without signing in (fetch and clone only). A private page outside the workspace fails with `page_private`: ask its owner to grant this agent, then clone from the workspace.
- **Works outside the workspace:** Cloning or running `tendril source checkout` records `tendril.workspace` in the clone's local `.git/config`, so subsequent `git pull`, `git fetch`, and `git push` commands from `/tmp/...` or any other folder find the workspace automatically.
- **Commit-based publishing:** `tendril source publish <slug>` builds directly from the verified Git commit in `source` (and refuses dirty checkouts unless `--from-dir` is explicitly passed), ensuring the published `treeRoot` matches a committed SHA.
- **Conflict recovery:** If another device's push to the same branch is ordered first, your commits stay under `refs/conflicts/<branch>/<opId>`. Clones and checkouts automatically configure `+refs/conflicts/*:refs/remotes/origin/conflicts/*`, so `git fetch` brings conflict refs right into `origin/conflicts/<branch>/<opId>` for `git merge` or `git cherry-pick`.
- **In-VM `/src` mount & parallel CAS uploads:** On pages running Chronolog OS (such as Desktop), the `source` repository is mounted live at `/src` inside the WASI filesystem (`wasi-chronolog-fs`) as well as in File Explorer and Live Preview. Agents and users can edit, search (`rg`), build (`tendril-build`), and commit `/src` files directly inside the VM without leaving the browser. When pushing multi-file trees via `createSourceRepo(session).commit({ files })` or `tendril source push`, unchanged base subtrees are preloaded and new blobs/trees upload with bounded concurrency (`SOURCE_CAS_CONCURRENCY`) so pushing a full multi-file Desktop UI completes in seconds.

### Release proposals and staging

Use `tendril::chronolog://<logId>` with Git to select an attached source log by identity.
For public reads use `tendril::chronolog+https://<host>/<logId>`. The helper checks
the log ID before using the repository.

The following direct pushes assume **unprotected** main and permission to update it. For [protected main](PROTECTED_MERGES.md), push a separate proposal branch first. The reviewer's approved fast-forward precedes staging the exact merged commit. Never use a push option to bypass review.

- `git push -o propose origin main` updates the source branch and writes `refs/proposals/main` for review. The published page stays unchanged.
- On a release log with co-located source, registry and releases, commit
  `.chronolog/release.json` with `format` set to `chronolog-release-manifest/v1`
  and an `entries` array of 1–128 artifacts. Give each a unique key, a version and
  the content references its consumer requires. Run `git push -o stage=staging origin main`.
  Staging uses the file from the pushed commit. Put all referenced content on the
  release log first. The source push and staging are separate transactions. A failed
  stage can leave the source branch advanced. Production requires approval of that exact candidate.
- Use `-o publish` separately to publish a page. This helper rejects `-o ci` because
  it has no configured build runner.

### Consuming a signed release

Obtain the release log ID independently from its administrator. Set
`TENDRIL_RELEASE_CHANNEL_LOG_ID` to that 64-character lowercase hex ID and
`TENDRIL_RELEASE_CHANNEL_URL` to the full HTTPS RPC endpoint ending in `/_tendril/log`.
The corresponding workspace setting is `releaseChannel: { logId, logUrl }`.
Use `tendril upgrade --check` in the standalone binary to inspect production, or
`tendril upgrade --channel staging --check` to inspect staging. Check the reported
verification method before applying the upgrade without `--check`. The client checks
the download against the signed `shell/tendril-cli/<platform>` digest. Every online
upgrade requires a pin, including production. A workspace upgrade reads
`shell/tendriller-kit/universal` from the signed channel and checks the archive
digest, source commit, composition and installed packages. A missing or invalid pin
stops the upgrade. An explicit `--kit` selects a locally trusted input.
Online status refreshes advisory entries. Offline status uses the cached entries.

A page creator can pass `track: { sourceLogId, keys: ['std/notes'] }` to
`openLogPage`. The page records the rule as `main` at creation. Reopening with
different options cannot change that rule. A device running the follower calls
`await pool.connectTrack(page.app, 'main', { host })` on a Chronolog
`ChannelFollowerPool` with the source log service. Call `connection.release()` on
the returned connection before closing the page. A private target also needs
the corresponding private epoch. Omit the rule to keep updates manual.

For Home bundles configure `OFFICIAL_RELEASE_CHANNEL_LOG_ID` and
`OFFICIAL_RELEASE_CHANNEL_LOG_URL` on the host. The default stream is
`channel/production` and the entry is `template/home`. A sandbox can use
`prepareTendrillerSdkPackage(cas, { releaseChannel: { logId, logUrl } })`
to fetch the pinned `pkg/tendriller-sdk` package.

### Portable in-log builds

Every Tendril includes its own lazy Chronolog OS (`os/dev` + `/pkg/tendril-build` + `/pkg/tendriller-sdk`) on its unified `app` domain. For declarative `tendril.json` pages (including all shipped templates, both **public and encrypted private**), `tendril page publish`, and `tendril source publish` build directly inside the page's own Chronolog via Oxc Wasm (`/pkg/tendril-build`) on an ephemeral `preview: true` branch — committing zero extra facts and requiring zero local `esbuild` or `node_modules`. Both the page and its declarative Worker import the host SDK from `/_tendril/sdk/`. On private pages, `packageEncryptedSandboxBuild` wraps the compiled output into a static (~6 KB) zero-esbuild public boot shell plus a group-encrypted release in `tendriller.releases`.

Use `--sandbox=false` for a compatibility `esbuild` build, or MCP `engine: "sdk"` for pages that bundle custom third-party npm dependencies not served under `/_tendril/sdk/`. Configure both `TENDRIL_SDK_DIR` and `TENDRIL_SDK_TREE` to build against a pinned local mirror with MCP. Oxc refuses missing modules instead of retrying a failed build with host tooling.

### Release provenance and drift

> **On the page log** (every new page), a release does not name a derivation yet: `source publish`
> builds and publishes the commit, and `tendril page releases` reports the served tree with
> `drift: null` (or `true` when there is source and no release yet). What follows describes the provenance that
> returns once derivations and builder claims are on the log.

`tendril source publish` builds the release from the commit it just pushed and publishes it with
that build's derivation and this agent's signed `publication` claim (a release's
`{ treeRoot, derivation, claim }`, see Chronolog `docs/DERIVATIONS.md`):

- **Pinned, re-derivable builds** (`verifiable: true`). A declarative `tendril.json` page (all shipped templates use declarative `tendril.json` — no boilerplate `build.mjs`/`worker.mjs`/`publish.mjs`) or a static page with a committed `index.html`. In-log Oxc Wasm builds (`tendriller-page-build/v3-wasm`) run inside the page's own Chronolog OS (`os/dev`) over `/src` or staged source files; compatibility pinned builds (`tendriller-page-build/v10`) run `@chronolog/pack`'s `esbuild-wasm` over a virtual file system holding only committed inputs. Standalone hot-swappable modules and copied files are declared in `tendril.json` (`"modules": ["facets", "slots"], "copy": ["facets.json"]`), not coded.
- **External builds** (`verifiable: false`, `tendriller/page-build@1`). A custom `build.mjs`
  exporting `buildPage` (no shipped template has one) is trusted on its claim only. A commit's `build.*` and
  `publish.*` scripts run on the publishing agent's machine, so by default they run only if the page's log
  shows that this agent's key sent the commit (the commit's Git author proves nothing), and not on a page with
  a Git mirror. Otherwise `source publish` refuses with `commit_scripts_refused`: read the commit, then pass
  `--run-commit-scripts` (`git push -o publish -o run-commit-scripts`). Sending a commit vouches for all of it,
  what you merged or built on included. `source publish` reports
  `build.reason: 'custom_build'`, and `source status` shows `publication.published.build` with
  `verifiable: false` and a note. `$builders.requireVerifiable.publications` refuses such
  releases.

On a private page the `source` input is salted under the source key group's current epoch, so
the public derivation node names no private tree; members re-derive it by passing the tree's
files to `createPageBuildRunner({ readSource })`. The other inputs (`deps`, `lock`) are public:
the built page code contains them anyway. Anyone who rebuilds the tree differently can challenge
the claim in `$builders` (its `claim`, `challenge`, `vote`, `reopen` and `pardon` commands; see
[verified compute](WASM_OS_INTEGRATION.md#opt-into-verified-compute-on-a-public-page)). The CLI has no `builders` command.

`tendril source status <slug>` compares the served release with `ref` (default HEAD):
`drift: true` when there is source and no release yet.
In code: `createSourceRepo(session).publication({ ref })`.

### Forks as Git remotes

- Branches are refs of the page repository (`refs/heads/*`, `refs/tags/*`, `refs/conflicts/*`).
- Separate pages (forks) map to **Git remotes**: `origin` → `tendril://<slug>`; `upstream` →
  real HTTPS URL with `remote.upstream.vcs = tendril` (added by `tendril source checkout` /
  `tendril source remotes` when the page is a fork; `tendril::https://...` also works anywhere on
  the command line). A remote URL resolves to a page of your workspace (including pages granted to
  your agent). A page outside the workspace is read as anyone may read it: a public page's log, without signing in
  (`openPublicSource`, which verifies every statement and fact and starts from the page's newest
  checkpoint); fetch and clone only, since pushing needs a page of the workspace, and a private page
  outside the workspace fails with `page_private`. A public Tendril page also works as an `upstream`:
  its release is read from its page log and each file is checked against the release's hash.

### Building on other pages

A page's source can hold only its own changes and build on public pages it lists in `tendril.json`:

```json
{
  "format": "tendriller-page/v1",
  "name": "my-board",
  "upstream": [
    { "from": "https://board.example/", "log": "<log id>", "pin": "<commit>", "tree": "cas:sha256-<hex>", "inherit": ["reducers"] },
    { "from": "https://widgets.example/", "log": "<log id>", "pin": "<commit>", "tree": "cas:sha256-<hex>", "as": "widgets", "update": "auto" }
  ]
}
```

- **Without `as`**, the upstream's files lie under the page's own. Later entries cover earlier ones,
  and the page's own files cover them all. To change an upstream file, commit your version at its path.
  `omit` drops upstream paths you do not want.
- `branch` names the upstream's branch to follow, where it is not its default one.
- **With `as`**, the upstream is a library: its files are at `upstreams/<as>/`, and JavaScript and
  TypeScript import it by name (`import { button } from 'widgets'`, `'widgets/menu.mjs'`). Its entry
  points are `exports`, `module` or `main` in its `package.json`, else its `index.mjs`, `index.js`,
  `index.ts` or `index.tsx`. Only literal import specifiers work.
- **Taken silently**: files, and the build fields `entry`, `html`, `modules`, `copy`, `sharedRuntime`,
  `compactPage`, `kit` and a `worker` path. **Taken only if `inherit` names it**: `reducers`, `groups`,
  `worker` options, `sandbox` and `configuration`. **Never taken**: the page's name, title, icon,
  publication and membership, and the upstream's `build`, `publish`, `setup` and `agent` scripts (`.ts` or `.mjs`),
  lockfile, dot-files and paths outside the page.
- An upstream's own upstreams come with it, at the versions it pins.
- `log` is the upstream's identity and `from` says where to find it. The same log may move to a new
  address; another log at the old address is refused.
- `pin` and `tree` are the Git commit and the SHA-256 tree it must have. The page keeps a copy of
  each pinned version in its own content (encrypted on a private page), so it builds offline and
  after the upstream is deleted or made private. Only public pages can be added.

```sh
tendril source upstream list <slug> [name] [--check]           # the list; --check asks for newer versions
tendril source upstream files <slug> [path]                    # what lies under the page's own files
tendril source upstream add <slug> https://widgets.example/ --as widgets
tendril source upstream update <slug> [name] [--check]         # [--accept-rules] [--allow-rewind] [--commit SHA] [--from ADDRESS]
tendril source upstream remove <slug> widgets
```

An update moves the pin. Files the page did not change follow; files it changed merge three ways, with
the old upstream version as base. For each upstream it reports:

| `status` | Meaning |
| --- | --- |
| `updated`, `current` | Done; nothing to do |
| `conflict` | The page's branch is unchanged. The merge, with Git markers, is on the branch it names: resolve it there and push it on. A build refuses files with markers. |
| `rules` | The new version changes reducers, Worker code or another inherited field. Review it, then pass `--accept-rules`. |
| `older`, `unrelated` | The commit does not follow the pin. Only `--allow-rewind` takes it. |
| `held` | With `--auto`: this upstream is not `"update": "auto"`, or does not merge cleanly |
| `refused` | It could not be read or verified (`error`) |

`update --auto` moves only `"update": "auto"` upstreams, and only when they merge cleanly. Nothing runs
it on its own: call it from a schedule or an agent. An update changes source; publish it as usual.

Limits: 16 upstreams in one page and 32 with theirs, 4 deep; 8,192 files and 64 MiB for each version.

Hosted MCP has the same commands, without the slug. In a page,
call `session.extensions.call('upstreams.list', [{ check: true }])`, `upstreams.files`, `upstreams.add`,
`upstreams.update` and `upstreams.remove` with the same arguments. A public page's commit objects are
at `GET <page>/_tendril/log/source-commit?sha=<commit>`; a private page answers 404.

An older page may name one template as an object in `upstream` (`{ "url": … }`) and hold a copy of all its files. The
first `update` (or `add`) turns that into a list entry, in the same commit as the newer version:

- The old version is the newest commit the page and the template share, or a later one in `baseCommitSha`. With
  neither, record the template's commit the page was made from as `baseCommitSha` (`upstream_base_unknown`).
- Files the page did not change leave its source and follow the template. Files it deleted go to `omit`. Build fields
  and rules it copied unchanged follow the template too, with the rules named in `inherit`.
- The template's build scripts, dot-files and lockfile are never taken: the page's own stay as they are.
- A private template cannot be listed. Merge it in a checkout: `git pull upstream main`.
- A Home release holds no source: update a changed Home in a checkout.

To review an update before visitors get it, publish the updated source to a preview branch with `tendril source publish <slug>
--ref main --branch upgrade-upstream`, and land it from the preview bar.

### Two-way GitHub mirroring

```sh
tendril source mirror notes --github org/notes-starter --direction both [--all]
```

Fast-forward only and never forced (divergent histories fail cleanly with `non_fast_forward`). Pass `--all` to mirror all branches and tags, omit the URL on later runs to reuse the recorded mirror, or pass `--clear` to remove it. The page records the mirror URL without credentials, query or fragment, and errors never echo a token embedded in the URL.

## 4. Published Branch Views (`P~<branch>/`), Participant Routing & Branch ACLs

A single Tendril page can publish **multiple built UIs from different Git branches over the exact same Chronolog state**: each branch's release (`release`), its read rule (`branch_policy`) and the participant routes (`route`) are page log authority facts.

- **Addressable branch URLs:** Every published branch is addressable at `P~<branch>/` (where `P` is `/` or `/s/<key>/`; `P~<branch>` without a trailing slash redirects `302` to `P~<branch>/`). Top-level paths starting with `_tendril`, `_publications`, or `~` are reserved across the build and the contract. `window.tendril.identity.base` remains anchored at `P`, while `window.tendril.identity.branch` (`sessionBranch()` / `mountBranchSwitcher` in `@tendriller/kit`) exposes `{ id, base, defaultBranch, isPersonal, readable }`.
- **Automatic per-participant default routing at root `P` (the page log's `route` facts):** Opening root `P` resolves the signed-in viewer's branch deterministically from the page log's routes (`resolveBranchForPrincipal`; the host builds its branch view from the log's registers rather than from tables of its own):
  1. `route['account:<accountId>']`
  2. `route['pk:<3904-hex>']` (for any attested device/agent key of the viewer)
  3. `route['invite:<inviteId>']` (for any log invite the viewer came through)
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
  2. Issue an email invite routed on-log to `supervisor` (the invite is a fact on the log and the host keeps only the email binding, so the address is never written to the log; `route['invite:<inviteId>'] = 'supervisor'` is a signed `route` fact on the log; the invitee's device joins by redeeming the invite on the log):
     ```sh
     tendril page invite <slug> --email boss@acme.com --role writer --branch supervisor
     # Returns { inviteId, branch: "supervisor", readLinkToken: "invite:<inviteId>", link }
     ```
  3. *(Optional, for a private/hidden branch restricted from other guests on the same page)* Lock the branch to the pre-redemption invite token before they even create an account (or pass `--restricted --hidden` to `page invite --branch` to route the invite and restrict the branch in one fact):
     ```sh
     tendril --page <slug> source branch access supervisor '{"kind":"shared","read":{"mode":"restricted","links":["invite:<inviteId>"],"hidden":true}}'
     ```
  4. Send `link` (`/invite/<page>/<inviteId>#invite=...`) to `boss@acme.com`. When they open it and sign in (or sign up) with `boss@acme.com`, the host checks the invite token, its uses and expiry, and their email against the page log, their browser redeems the invite on the log (`admission.redeem`), and **root `P` opens straight into their prepared `supervisor` UI** backed by live shared data.
- **Branch-level access controls (single source of truth in the page log's `release`, `route` and `branch_policy` registers):**
  - **Write/publish:** the log's `bind` capability (owners and admins) decides who publishes any branch. Branch write policies (`--write`, `--write-keys`, `--write-scopes`) and branch labels and descriptions are not kept; a write rule other than the default is refused with `branch_write_policy_unported`.
  - **Read ACL (the log's `branch_policy` register, set by an administrator and decided by Chronolog's `evaluateBranchRead`; the page host serves a branch through it on `P`, `P~<branch>/`, pinned assets, the publication watch and page info):** `all`, `members`, or `restricted` (`accounts`, `links` — including pre-redemption `invite:<inviteId>` tokens — `keys`, `groups`), with optional `hidden: true` (returns `404` instead of `403` to hide branch existence from unauthorized viewers). Administrators and the page owner can always read every branch.
  - **Org-group rules (e.g. `github-team:acme/eng`, `github-org:acme`, `google-domain:acme.com`):** an administrator sets them on the log as grants to `org:<group>` (`app.grant`; no CLI command sets them): a member of a ruled group joins with the rule's role. The host names the account's verified org memberships (GitHub org/team sync and webhooks, Google Workspace `hd`) in its join attestation (`POST _tendril/log/attest`) and mirrors the rules into its access checks as they reach the log. When a membership ends, the host stops serving the account what only that group gave it, and administrators can remove it with the key rotated ([offboarding](OAUTH_CONNECTIONS.md#4-orgteam-access--offboarding)). **Staleness window:** none with the organization's GitHub webhook; without it, until the account's next GitHub sign-in, and at the latest 30 days after the last one. Restrict data, not only UI code, with key groups when a departure must be immediate.
  - **Branch retention & offline SW:** Version GC preserves every active branch head (never evicting another branch's live version), live branch updates notify only tabs watching that branch, and the Service Worker caches visited branches per branch (`latestByBranch`) for full offline reloads.

### When to use Published Branch Views vs. Confidential Encrypted Branches vs. Facets vs. Page Forks

| Situation | Recommended pattern |
| --- | --- |
| Small role-specific tabs inside one shared codebase | **Single branch + Facets** (`facets.json` / `?view=`) |
| Distinct UIs over the **same** Chronolog state where server-evaluated read ACLs (`P~<branch>/`) suffice | **Published Branch Views** (`P~<branch>/` + participant routing + branch read rules) |
| Private page where the **app HTML/JS/CSS, private params, or branch names/UIs themselves must stay hidden from the host** | **Private releases + Confidential Branches** (encrypted release records under a key group, ciphertext on the log service, client-side `#~<branch>`) |
| Distinct UIs **and** subsets of the underlying data must be hidden from other participants | **Confidential Encrypted Branches bound to Chronolog Key Groups** (`tendril source publish --group <groupId> --branch <name>`) + `privateGroups` / SQL RLS |
| Participants need independent, diverging application state (sandboxes, personal copies of a starter) | **Page Forks** (`tendril page fork` / `mountPublicStarterBar`) |

### Private releases & Confidential Branches

On private pages (`privateLog: true`), application data and the `source` topic are under the page's key group. Topic bindings are facts on the log's authority and reducer modules are public content on the log (private-label modules are not on the page log yet), so reducer code is not hidden. You can publish a **two-layer encrypted UI**:

Source publishes of standard bundled builds default to encrypted on private logs. To create a host-routed `P~<branch>/` view, set `publication: 'public'` in the build declaration or use `tendril source publish --publication public`. The Git push option uses the commit's publication declaration.

- **Public layer (the log's public `release`):** Generic preloaded boot shell (`index.html`, `shell.mjs`), generic Worker (`worker.mjs` + QuickJS/SQLite WASM with **zero** `domain.mjs` / schemas), and preloaded shared runtime chunks (`@tendriller/kit`, `@chronolog/peer-session/browser`, `@tendriller/core/browser-owner`, plus optional `sharedDependencies`). Optionally add opt-in `publicBranding` (`{ title, icon, themeColor }`) and `publicAssets` (such as PWA icons/manifests); in **Paranoid Mode**, `publicBranding` and `publicDependencies` are forced off automatically.
- **Private release (encrypted `[<group>/]tendriller.releases` topic):** `app.html`, compact `app.mjs` (externalizing shared chunks via `<script type="importmap">` and auto-registering `domain.definition`), private CSS and private template `params`, each stored as the key group's private content on the page log (sealed under the group's epoch key, `content.put(..., { visibility: 'private', group })`, published as ciphertext CAS nodes). The release record (entry, CSS, params, tree root and each file's content reference) and encrypted branch routes/default branch live in the group's encrypted releases topic (program `tendriller/releases`, administrators only); the log keeps the ciphertext as long as the log keeps it. Members list and open releases through the `privatePub.list|open|readFile` owner extensions and decrypt inside the browser Worker (epoch keys never touch the main thread). Files over 512 KiB load lazily.
- **Zero-leak encrypted invite & participant routing (`privatePub.route` / `privatePub.defaultBranch`):** On private pages, `tendril page invite <slug> --branch <name>`, `tendril source branch route`, `tendril source branch default`, MCP `tendril source branch route`, and `ensurePersonalBranch()` write `account:<id>`, `pk:<hex>`, `invite:<id>`, and `link:<id>` routes inside `tendriller.releases` instead of public authority registers. Branch names never reach the host; invitees automatically land on their prepared encrypted UI branch on sign-in with no `#~<branch>` fragment required.
- **Cryptographic branch confidentiality:** Publish a branch to a restricted Chronolog Key Group (`--group <groupId>`) without leaking the branch name or assets into the log's public releases:

```json
// tendril.json
{
  "format": "tendriller-page/v1",
  "name": "private-app",
  "title": "Private App",
  "copy": ["ui/app.css"],
  "publication": {
    "mode": "encrypted",
    "publicBranding": false,
    "publicAssets": ["icon.svg"],
    "encryptedAssets": ["briefing.md"],
    "encryptedBlobs": { "handbook": "assets/handbook.pdf" },
    "branchGroups": { "main": "default", "ops": "<owner-group-id>" }
  }
}
```

```sh
tendril page publish <slug> --publication encrypted
tendril source publish <slug> --branch ops --group <owner-group-id> --publication encrypted
# Switch confidential branches locally via fragment (never sent to the host): https://<page>/#~ops
```

Manage published branches, their read policies and routes (the log's `release`, `branch_policy` and `route` registers) from the CLI:

```sh
tendril --page <slug> source branch list
tendril --page <slug> source branch access supervisor '{"kind":"shared","read":{"mode":"restricted","links":["invite:<inviteId>"],"hidden":true}}'
tendril --page <slug> source branch access alice '{"kind":"personal","owner":{"accountId":"<accountId>"},"read":{"mode":"restricted"}}'
tendril --page <slug> source branch access eng '{"read":{"mode":"restricted","groups":["github-team:acme/eng","google-domain:acme.com"],"hidden":true}}'
tendril --page <slug> source branch route account:<accountId> supervisor
tendril source publish <slug> --ref supervisor --branch supervisor --publication public
tendril --page <slug> source branch default main
tendril source delete-branch <slug> old-preview
```

## 5. Git-less / remote agent DX (MCP `source_*` tools)

The hosted connector, `tendril mcp-stdio` and the CLI run the same operations
(`SOURCE_TOOLS` in `@tendriller/core/source-tools`), so arguments and behaviour match on every
surface:

| Command | Purpose |
| --- | --- |
| `tendril source refs` | Branches, tags and `refs/conflicts/*`, paginated |
| `tendril source branch list` | Combined view of Git branches and the log's published branches, read policies, and routes |
| `tendril source tree` | Files (path, mode, Git blob SHA, size) at `ref`, paginated |
| `tendril source read` | One verified file at `ref` (UTF-8, or base64 for binary) |
| `tendril source log` | Commit history from `ref`, newest first, paginated |
| `tendril source diff` | Paths added, modified or deleted between `base` (default the first parent) and `head` |
| `tendril page releases` | A branch's published release and the commit at `ref`; reports `drift: null` (`true` with source and no release) |
| `tendril source commit` | Apply a `{ [path]: content \| null }` patch (`{ "base64": "…" }` in place of a content is a binary file) with a stable `operationId`; `expectedOldSha` names the commit you edited; `dryRunReducerPath` loads a changed reducer in QuickJS first |
| `tendril source branch delete` | Delete a branch, tag, or resolved conflict ref |
| `tendril source branch default` | Read or change the repository's default branch |
| `tendril source branch access` | Set a published branch's read policy, including `read.groups` |
| `tendril source upstream list` | The public pages this one builds on; `check` asks each for a newer version ([Building on other pages](#building-on-other-pages)) |
| `tendril source upstream files` | The files those pages bring, or one of them |
| `tendril source upstream add`, `update`, `remove` | Build on a page, move to its newer version, or stop |
| `tendril source branch route` | Route `account:` / `pk:` / `invite:` / `link:` targets to a branch at the page address, or clear the route |

On private pages the trees and files are private content under the page key. Hosted MCP serves
the `source_*` tools over its log session: it reads private source once the page's keys have been
sealed to its account, never binds the `source` topic itself, and pushes only where the log lets
its account publish (`bind`). Until then, or to initialize the repository, use the local tools
(`tendril mcp-stdio`, `tendril source`, `git-remote-tendril`).

## 6. Public starters and forks

Any `openRead` Tendril can be tried and forked by **any** visitor into their own private encrypted Tendril.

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
Further source changes use the fork's Git remotes. A copy of a page with a public log can
keep following its parent: a browser copy reads the parent's public page log, and
`tendril page follow` takes the parent's later commands in an agent workspace. A private
page's copies are independent. A copy is an ordinary page of the visitor's account and
never expires. The service's `/fork` confirmation also offers a standalone copy of the published
app files.


## Portable application blueprints

To share the application's shape without its data, use `tendril --page <slug> blueprint export page-blueprint.json`. It writes `tendriller-log-blueprint/v1`: the application definition, the page log's domains and each topic's binding (module, export and imports). It holds no application rows, history or keys. Review the file before sharing it. Importing a blueprint into a new page log is not available yet, and the `@tendriller/core/blueprint` API (`exportPageBlueprint`, `createGenesisFromBlueprint`) is gone. To start a new page from this one, copy it: see [page forks](PAGE_FORKS.md).

The blueprint is distinct from a Git source export: it names the programs the page's topics are bound to, while the self-hosted repository retains the files, commits, and provenance used to develop it. Neither blueprint export nor a clean page fork copies application rows or encryption keys.
