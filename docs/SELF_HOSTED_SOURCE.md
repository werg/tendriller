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
- **Lossless Git.** Commits travel as raw Git objects, so signatures (`gpgsig`), `mergetag` and any
  other header round-trip with the same commit ID. Readers verify every directory against its Git
  tree SHA and every file against its Git blob SHA, so a peer or mirror serving content cannot alter
  it. Unchanged directories are reused, never stored twice.
- **Commits are never dropped.** A push always stores its commits; only the ref moves. When the ref
  moved since you read it (for example a concurrent push from an offline device ordered earlier) and
  your push is not a fast-forward of the new tip, the push lands under `refs/conflicts/<opId>`. Fetch
  it, merge, and push again. A stale push that is still in your view is refused with
  `non_fast_forward` unless forced.
- **Retries are idempotent.** Every write takes an `operationId`; the reducer records each author's
  outcome per `operationId`, and a retry returns that record instead of building a new commit.
- **Bounded and paginated.** A push stores at most 256 commits per operation (longer pushes are
  split; only the last part moves the ref). `refs`, `log`, `tree` and `diff` are paginated with a
  `cursor`, so a long history never exceeds the reducer's output limits.
- **One path policy.** `sourcePathPolicy` rejects empty, `.`, `..` and `.git` segments (any case),
  `__proto__`, backslashes and control characters, for every writer and reader. Public pages also
  refuse `.env*`, `.tendriller/`, `node_modules/`, `wrap-key.json`, `*.pem` and `*.key` unless
  `allowUnignored` is set; review the diff for credentials stored under ordinary filenames.
- **Authorization.** Pushing requires `publisher` or `administrator`; `force` on the default branch
  requires `administrator`.
- **Derivation input.** Each commit exposes `treeHash` (`cas:sha256-…` of its root tree), the
  input a build derivation names for the release built from that commit.

## 3. Local coding agent DX (`git-remote-tendril` & `tendril source`)

`@tendriller/tools` installs `git-remote-tendril` onto `PATH` alongside `tendril`. The helper moves
exact Git objects between your local repository and the page (`fetch` and `push` capabilities), so
any coding agent can use standard Git:

```sh
tendril source checkout notes ./work/notes     # or: git clone tendril://page/notes ./work/notes
cd ./work/notes
git checkout -b add-tags
git commit -am "Add tag filtering"
git push origin add-tags

tendril source status|refs|tree|log|diff notes   # inspect, paginated with --cursor/--limit
tendril source read notes page.mjs --ref add-tags
tendril source publish notes ./work/notes --message "Release tag filtering"
```

`git push` answers `ok` once the push is stored on the page. If another device's push to the same
branch is ordered first, your commits stay under `refs/conflicts/<opId>` (visible with
`git ls-remote origin`).

### Release provenance and drift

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

- Branches are refs of the page repository (`refs/heads/*`, `refs/tags/*`).
- Separate pages (forks) map to **Git remotes**: `origin` → `tendril://page/<slug>`; `upstream` →
  `tendril://https/<parent-url>` (added by `tendril source checkout` / `tendril source remotes` when
  the page is a fork). A remote URL resolves to a page of your workspace (including pages granted to
  your agent); a page your agent cannot open must be forked or granted first.

### Two-way GitHub mirroring

```sh
tendril source mirror notes --github org/notes-starter --direction both
```

Fast-forward only and never forced. The page records the mirror URL without credentials, query or
fragment, and errors never echo a token embedded in the URL.

## 4. Git-less / remote agent DX (MCP `source_*` tools)

Hosted MCP, `tendril mcp-stdio` and `tendril source` dispatch through one tool table
(`SOURCE_TOOLS` in `@tendriller/core/source-tools`), so names, schemas and behaviour match on every
surface:

| Tool | Purpose |
| --- | --- |
| `source_refs` | Branches, tags and `refs/conflicts/*`, paginated |
| `source_tree` | Files (path, mode, Git blob SHA, size) at `ref`, paginated |
| `source_read` | One verified file at `ref` (UTF-8, or base64 for binary) |
| `source_log` | Commit history from `ref`, newest first, paginated |
| `source_diff` | Paths added, modified or deleted between `base` (default the first parent) and `head` |
| `source_publication` | The served release's source tree (from its signed derivation) and `drift` against `ref` |
| `source_commit` | Apply a `{ [path]: content \| null }` patch with a stable `operationId`; `expectedOldSha` names the commit you edited; `dryRunReducerPath` loads a changed reducer in QuickJS first |

On private pages the trees and files are encrypted content held by the page's devices. Use the
local tools there (`tendril mcp-stdio`, `tendril source`, `git-remote-tendril`); hosted MCP answers
`source_private_unavailable`, because a RAM-only participant can neither fetch nor keep those bytes.

## 5. Public starters and temporary forks

Any `openRead` Tendril can be tried and forked by **any** visitor into their own private encrypted Tendril:

Mount `mountPublicStarterBar` from `@tendriller/kit/starter-bar` with the
page configuration and browser session. Pass `pageId` and `serviceOrigin` for
the visitor sign-in link. Supply `onStartLocalSandbox` to offer an isolated
browser-only trial.

A signed-in visitor can copy source and application state into a closed,
encrypted page under their own account. A clean start retains source and
reducer bindings and starts application state from scratch. Following upstream
keeps the destination log unencrypted and requires a peer to deliver future
source operations. With **Try with agent**, the closed page expires after 24
hours unless the owner uses **Keep this Tendril** to make it resident. The
service's `/fork` confirmation also offers a standalone copy of the published
app files.
