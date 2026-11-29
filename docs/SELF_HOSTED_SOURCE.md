# Self-hosted Tendrils, Git remote DX, MCP source tools & forkable public starters

Every Tendril created by `createPageGenesis` binds the built-in `source` topic (`chronolog/source:sourceRepo`) by default, making every Tendril — private or public — **self-hosted, inspectable, and editable from any agent or browser** without requiring the original local workspace folder.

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
    "forkModes": ["clean", "sample-data", "follow"]
  }
}
```

## 2. How `chronolog/source` stores commits

- **One atomic Chronolog operation per push** (`action: 'push'`, carrying `commits: [C1..Ck]` and `{ ref, expectedOldSha, newSha, force? }`).
- **Bit-identical Git SHA-1 fidelity:** Each commit stores its `chronolog-tree/v1` CAS ref alongside canonical Git headers (`author`, `committer`, `parents`, `message`, `encoding`, `gpgsig`, `extraHeaders`) and special file modes (`100755`, `120000`). Re-exporting produces the exact same Git commit SHAs for lossless two-way GitHub mirroring.
- **Fast-forward optimistic guards:** Concurrent offline pushes to the same ref replay in canonical order; the earlier push advances the ref and the later push rejects atomically with `non_fast_forward`. Pull, merge/rebase locally, and push again.
- **Privacy partition & secret hygiene:**
  - On **private logs (`privateLog: true`)**, `source` is an encrypted application topic; source filenames and file bytes stay in private CAS / encrypted envelopes and never leak to the blind host.
  - On **public logs (`privateLog: false`)**, `source` is public and `assertPublicSourceSafe` blocks `.env*`, `.tendriller/`, `node_modules/`, `wrap-key.json`, and `*.pem` / `*.key` by default.
- **Authorization:** Pushing to `source` requires `publisher` or `administrator` (`force: true` on `defaultBranch` requires `administrator`).

## 3. Local coding agent DX (`git-remote-tendril` & `tendril source`)

`@tendriller/tools` installs `git-remote-tendril` onto `PATH` alongside `tendril`. Any local coding agent can work with standard Git commands:

```sh
# Clone or check out any page's self-hosted source (auto-configures origin & upstream fork remotes)
tendril source checkout notes ./work/notes
# or directly with git:
git clone tendril://page/notes ./work/notes

cd ./work/notes
git checkout -b add-tags
# edit page.mjs / domain.mjs (importing '@tendriller/kit')
git commit -am "Add tag filtering"
git push origin add-tags

# Push source, build, publish $publications, and stamp build-to-source provenance in one step
tendril source publish notes ./work/notes --message "Release tag filtering"
```

### Chronolog forks as Git remotes

- Lightweight Git branches map to refs inside the `source` topic (`refs/heads/*`).
- Separate Chronolog forks (`session.fork()` + `$branches`) map to **Git remotes**:
  - `origin` → `tendril://page/<slug>` (this Tendril)
  - `upstream` → `tendril://https/<parent-url>` (automatically added by `tendril source checkout` / `tendril source remotes` when this Tendril is a fork)
  - Pull upstream template fixes cleanly with `git fetch upstream && git merge upstream/main && git push origin main`.

### Lossless two-way GitHub mirroring

```sh
tendril source mirror notes --github org/notes-starter --direction both
```

Because `chronolog/source` preserves exact Git commit SHAs and file modes, commits authored in GitHub mirror into the Tendril and commits authored in the Tendril mirror back to GitHub with zero SHA drift (fast-forward only; never force-pushes).

## 4. Git-less / remote agent DX (MCP `source_*` tools)

Agents without local `git` or a shell (ChatGPT, Claude Web, Hosted MCP, or local `tendril mcp-stdio`) get the exact same self-hosted workflow through five tools:

| Tool | Purpose |
| --- | --- |
| `source_tree` | List files, modes, sizes, `HEAD`, and `published` commit SHA |
| `source_read` | Read a UTF-8 file at `ref` (default `HEAD`) |
| `source_log` | Inspect commit history and whether `HEAD` has drifted ahead of `published` |
| `source_diff` | List added, modified, and deleted files between `base` (default `published`) and `head` |
| `source_commit` | Apply a `{ [path]: content \| null }` patch and commit with bit-identical Git SHA-1 fidelity; pass `dryRunReducerPath` to verify a modified reducer in QuickJS before committing |

## 5. Ready-to-go public Chronologs & real ephemeral "Try" forks

Any `openRead` Tendril can be tried and forked by **any** visitor into their own private encrypted Tendril:

- **Mount `mountPublicStarterBar` from `@tendriller/kit/starter-bar`:**
  - **Signed-out visitors:** Instant **Try locally** creates a local-only in-browser fork (zero host allocation) plus an in-browser **Inspect source** file viewer.
  - **Signed-in visitors (or "Try with agent (24h)"):** Allocates a real, private **hosted ephemeral fork** (`GET /fork?from=<pageId>&ephemeral=1` or `POST /dashboard/t/:id/fork` with `{ ephemeral: true }`) under the visitor's own account with a 24-hour TTL. Visitors get a real private URL immediately so they can connect Claude Code, Codex, or Hosted MCP without being thrown into a shared room with strangers.
  - **Keep in place:** Clicking **Keep this Tendril** (`POST _tendril/page/keep` or `POST /dashboard/t/:id/keep`) promotes the temporary fork in place to a permanent resident page (`expiresAt() === null`) with zero migration.
  - **Three starter fork shapes:** **Start with sample data**, **Clean start** (`topics: ['source']`, empty app tables), and **Follow upstream updates** (`mode: 'open'`).
- **Public shared-state Tendrils (`openWrite: true`):** Visitors collaborate live in the shared public Chronolog and still get a **Fork my own copy** button in the bar.
