# Design & Implementation Plan: Git Remote Source DX and Published Branch Views

> **Status:** Draft plan (pre-publication; breaking changes to `$publications`, `chronolog/source`, host storage schema, and remote URLs are in scope).
> **Scope:** Unify self-hosted page source (`chronolog/source`), `git-remote-tendril`, `tendril source`, and `$publications` into a cohesive Git-native authoring and multi-view publishing system—including per-branch built releases, per-participant default views, and branch-level access controls.

---

## Executive Summary

Today, Tendriller’s self-hosted Git source (`chronolog/source` + `createSourceRepo` + `git-remote-tendril`) has a strong cryptographic and storage foundation: exact Git commit objects in SQLite-CAS, verified Git-hashed trees and blobs in `session.content`, and never-drop `refs/conflicts/*`. However, real-world Git DX has sharp edges—especially around how `git push` interacts with `tendril source publish`, remote URL discovery, workspace binding, public upstream clones, protocol options, and incremental object transfer.

At the same time, treating a page’s source as a real Git repository unlocks a uniquely powerful Tendriller capability: **Published Branch Views**. Instead of one page serving only a single global UI release, a single Chronolog log (one shared state) can publish multiple named branches—a global default branch, role/companion branches (e.g. `supervisor`), and personal participant branches (e.g. `alice`)—with declarative read/write access controls, participant-aware default routing, and explicit URL addressing (`/~<branch>/`).

This plan covers both halves as one coherent architecture:
1. **Part 1 — First-Class Git Remote DX:** Fix all protocol, publish-flow, checkout, fork, performance, and mirror gaps so standard Git workflows work effortlessly.
2. **Part 2 — Published Branch Views & Branch Access Controls:** Extend `$publications`, `chronolog/source`, the Tendriller Worker/DO server, invites, and CLI/MCP so branches become live, access-controlled, participant-routed UIs over shared state.
3. **Part 3 — Agent & Platform Documentation:** Update agent guidance so coding agents naturally judge when to use a single UI, published branch views (with or without key groups/RLS), or full page forks.
4. **Part 4 — Testing & Phased Rollout:** End-to-end real-`git` qualification and clean sequencing across Chronolog and Tendriller.

---

## Part 1: Self-Hosted Source as a First-Class Git Remote

### 1.1 Remote URL Scheme, Discovery (`PATH`), and Workspace Binding

#### Canonical URL forms (native `gitremote-helpers(7)`)

Drop custom `tendril://https/...` and `tendril://page/...` URL mangling in favor of Git’s native `<transport>::<address>` and `remote.<name>.vcs` mechanisms:

| Use case | Command / Config | Arguments Git passes to `git-remote-tendril` |
| --- | --- | --- |
| Workspace page by slug or ID | `git clone tendril://notes` *(or `tendril::notes`)* | `origin`, `tendril://notes` *(or `notes`)* |
| Any page by real HTTPS/HTTP URL | `git clone tendril::https://notes.tendriller.dev` | `origin`, `https://notes.tendriller.dev` |
| Configured remote (`checkout`/`remotes`) | `remote.upstream.url = https://starter.tendriller.dev`<br>`remote.upstream.vcs = tendril` | `upstream`, `https://starter.tendriller.dev` |

Parser rules (`parseTendrilRemoteUrl` in `tools/cli/lib/source-git.mjs`):
- Support 1-argument invocation (`remoteUrl || remoteName`) per `gitremote-helpers(7)` when `remote.<name>.vcs = tendril` is configured without a URL.
- Strip optional trailing `/` and `.git` suffix (so `tendril://notes.git` resolves cleanly to `notes`).
- Match workspace pages against `page_url`, `bare_url`, `open_url` (stripped of query/fragment), and page ID extracted from `/t/<id>` or subdomain lookup—so adding or changing a page’s subdomain never breaks configured remotes.

#### Three-tier target resolution (including zero-setup public `openRead` clones)

```mermaid
flowchart TD
    A["git-remote-tendril invoked"] --> B{"Target kind?"}
    B -->|"slug / page ID"| C["Resolve workspace:\n1. TENDRIL_WORKSPACE\n2. findWorkspace(cwd)\n3. git config tendril.workspace"]
    B -->|"https://... / http://..."| D{"Matches page in\nresolved workspace?"}
    D -->|"Yes (page_url, bare_url,\nor /t/<id>)"| E["Attach to workspace page\nvia tendril agent run"]
    D -->|"No"| F{"Operation?"}
    F -->|"push (write)"| G["Fail cleanly:\npage not in workspace / not granted\n(print exact fork or grant command)"]
    F -->|"list / fetch (read)"| H["Ephemeral read-only public session:\nGET _tendril/application?bootstrap=1\n+ createHttpSyncClient\n+ casMirrorContentSource"]
    C --> E
    E --> I{"Agent running &\npage opened?"}
    I -->|"Yes"| J["Run gitremote-helpers loop"]
    I -->|"No"| K["Concise stderr error\n(no JS stack trace) + exit 1"]
    H -->|"openRead"| J
    H -->|"private / auth required"| G
```

Concrete fixes:
- **Zero-setup public `clone` and `git fetch upstream`:** For any `openRead` `https://...` page URL not in the local workspace, open an ephemeral in-memory session using `GET <url>/_tendril/application?bootstrap=1`, `createHttpSyncClient`, `createCasMirrorClient`, and `casMirrorContentSource` (`contract/source.mjs`). This makes `git clone tendril::https://starter.tendriller.dev` and `git fetch upstream` on forked public starters work with no workspace, no grant, and no `tendril agent run`.
- **Remove broken auto-registration in `git-remote-tendril.mjs`:** Stop silently calling `workspace.registerPage(page.id, page)` and immediately crashing inside `attachPage` with `OWNER_UNREACHABLE`. Either fail with clear instructions (`tendril page grant` + initialize) or fall through to the public read-only path for `openRead` reads.
- **Persistent workspace binding for external checkouts:** Write `git config tendril.workspace <workspace.root>` into `$GIT_DIR/config` during `tendril source checkout`, `tendril source remotes`, and `git-remote-tendril` (when `option cloning true` or when `$GIT_DIR` is outside `workspace.root`). Resolve the workspace in order: `TENDRIL_WORKSPACE` → `findWorkspace(cwd)` → `git config --get tendril.workspace`. Checkouts in `/tmp/...` or `~/src/...` now stay permanently functional.
- **`PATH` & local-install DX:**
  - Add `tendril git <args...>` as a passthrough command that prepends the workspace’s `node_modules/.bin` to `PATH` and sets `TENDRIL_WORKSPACE`.
  - Have `tendril source checkout` and `tendril source remotes` detect whether `git-remote-tendril` is on `PATH`; if not, print a concise hint (use `tendril git ...`, add `node_modules/.bin` to `PATH`, or run `tendril source install-git-helper` to symlink into `~/.local/bin`).
- **Actionable stderr output:** Wrap `git-remote-tendril.mjs` in a top-level `try/catch` (no raw stack traces). When `list` sees `!repo.initialized()`, print a `remote:` note to stderr explaining that the page has not initialized its self-hosted source repo yet (pushing commits initializes it).

---

### 1.2 Unified Git ↔ Publish Flow

Eliminate the fracture where `tendril source publish` creates synthetic commits that immediately diverge local Git checkouts.

#### Commit-based publishing (`publishFromCommit`)

1. **`tendril source publish <slug> [--branch NAME] [--ref REF]`** publishes an **already-pushed commit** directly from `repo` (defaulting to the target branch’s `HEAD` in `repo`, never synthesizing a new commit):
   - Reads the commit’s regular files directly from `repo` (`commitFiles: Map<path, Uint8Array>`).
   - Evaluates `pageBuildPlan` against **that commit’s own files** (fixing the bug in `tools/cli/lib/page-publish.mjs` (formerly `templates.mjs`) where `pageBuildPlan` read `tendril.json` / `instance.json` from `pages/<slug>/` instead of `pageDir` or the commit tree).
   - For a template instance (`instance.json` in the commit), resolves the referenced template from `workspace.root/templates/`.
   - Runs `pinnedPageBuild` → `repo.derivation({ ref: commitSha, ... })` → `publishWorkspacePage` targeting that branch in `$publications`.
2. **When a local checkout directory is supplied** (`tendril source publish <slug> ./work/notes`):
   - If the directory is a Git repo: verify the working tree is clean and `HEAD` matches the pushed commit on the target branch; fail clearly if there are uncommitted or unpushed changes (pointing the user to `git commit && git push`, or `--from-dir` for an explicit non-Git snapshot).
3. **One-step native Git publish via push options (`git push -o publish`):**
   - `git-remote-tendril` accepts `option push-option publish` (and `option push-option allow-unignored`).
   - When `-o publish` is set, after updating `refs/heads/<branch>`, the helper invokes `publishFromCommit` for `<branch>` and reports the resulting revision/URL via `remote:` stderr lines.
   - On a plain `git push` (without `-o publish`) to a published branch, print a one-line `remote:` hint if the live branch release is now behind the pushed commit (`drift: true`).
4. **Git-less directory snapshot (`tendril source push <slug> [dir]`):**
   - Reserved for non-Git `pages/<slug>/` folders (warns if `dir/.git` exists unless `--snapshot` is passed).
   - Normalizes short `--ref` names (`add-tags` → `refs/heads/add-tags`, matching `contract/source-tools.mjs`).
   - Detects no-op snapshots (identical root `treeSha` → returns `{ outcome: 'unchanged' }` instead of creating duplicate empty commits).
   - Defaults author identity to `git config user.name/email` if present, else `@<workspace.agent.handle> <<handle>@tendriller.local>`.
   - Honors `.gitignore` rules in addition to `sourcePathPolicy` secret filters.

---

### 1.3 Checkout Layout, Fork Remotes, and Conflict Ergonomics

#### Standard Git checkout layout (`tendril source checkout`)

Fix `checkoutSourceToDirectory` (`tools/cli/lib/source-git.mjs`) to match standard `git clone` semantics:
1. Strip `GIT_DIR`, `GIT_WORK_TREE`, and `GIT_INDEX_FILE` from child `git` process environments so running inside a Git hook never corrupts an outer repository.
2. `git init -q -b <defaultBranch>`
3. Configure `origin`:
   - `remote.origin.url = tendril://<slug>`
   - `remote.origin.fetch = +refs/heads/*:refs/remotes/origin/*`
   - `remote.origin.fetch = +refs/conflicts/*:refs/remotes/origin/conflicts/*`
   - `tendril.workspace = <workspace.root>`
4. Export objects and populate:
   - `refs/remotes/origin/<branch>` for `refs/heads/*`
   - `refs/remotes/origin/conflicts/<...>` for `refs/conflicts/*`
   - `refs/tags/<tag>` for `refs/tags/*`
5. Create local `refs/heads/<defaultBranch>` with `branch.<defaultBranch>.remote = origin` and `branch.<defaultBranch>.merge = refs/heads/<defaultBranch>`, then `git checkout -q <defaultBranch>`.
   - Immediately after checkout, `git status`, `git pull`, `git push`, `git diff origin/main`, and `git log origin/main..HEAD` all work without extra configuration.
6. **Avoid accidental nested `.git` inside Git-tracked workspaces:** If no `[dir]` is passed and `workspace.root` itself has a `.git` directory, warn and suggest an external path or explicit `tendril source checkout <slug> ./work/<slug>` (or `tendril source adopt <slug>` to intentionally init git in-place).

#### Fork remotes actually wired up

- Record `sourcePageUrl: sourcePage.page_url` in `fork.json` inside `forkWorkspacePage` (`tools/cli/lib/page-forks.mjs`).
- In `tendril source checkout` and `tendril source remotes`, read `upstreamUrl` from `fork.json` (`sourcePageUrl ?? parentUrl`) with fallback to `tendril.json`’s `upstreamUrl`.
- Query `describePageForks(session)` (`$forks`) and resolve known child forks (matching workspace pages by `logId` or metadata URLs) into `forkRemotes`, configured with `remote.<name>.vcs = tendril` + real HTTPS URL.

#### Branch-scoped, auto-fetched conflict refs

- Name conflict refs `refs/conflicts/<branch>/<opId.slice(0, 12)>` in `chronolog/source` (instead of an opaque `refs/conflicts/<64-hex>`).
- With `+refs/conflicts/*:refs/remotes/origin/conflicts/*` configured, `git fetch origin` automatically surfaces conflicts under `origin/conflicts/<branch>/<short-opId>`.
- When `git push` lands in a conflict, print copy-paste recovery steps to stderr (`git fetch origin`, `git merge origin/<branch>`, `git push origin <branch> :refs/conflicts/...`).

---

### 1.4 Full `gitremote-helpers(7)` Protocol, Idempotency, Tags, and Secret Hygiene

#### Protocol `option` support

| Option | Handling |
| --- | --- |
| `option verbosity <n>` | Record level (`0` quiet, `1` default, `>=2` verbose); reply `ok`. |
| `option progress true\|false` | Emit compact stderr progress updates on multi-object transfers when `true`; reply `ok`. |
| `option cloning true\|false` | Skip local tip scan during `fetch`; persist `tendril.workspace` in `$GIT_DIR/config`; reply `ok`. |
| `option dry-run true\|false` | Run full local hash/path/secret/fast-forward validation + `session.simulate()` on `push` without submitting; reply `ok`. |
| `option push-option <str>` | Support `publish` and `allow-unignored`; reply `error <msg>` on unknown options. |
| `option cas <ref>:<sha>` | Record per-ref expected SHA (`""` = expect absent) so `--force-with-lease` enforces true CAS on the log even with `+`; reply `ok`. |

Also parse protocol options arriving inside a `push` batch before the terminating blank line, and keep `remoteRefs` updated in memory after each ref update/delete in a batch.

#### Fix `pushOperationId` replay collision

- **Chronolog reducer:** Return `opId` (already a column in SQL table `refs`) from `query({ kind: 'refs' })` as `{ name, sha, opId }`. Compute `pushOperationId(ref, oldSha, oldRefOpId, newSha)` so retries against the same ref state are idempotent, while `A → B → A → B` and delete/recreate/delete cycles get fresh operation IDs.
- **Client guard:** In `repo.push` / `deleteRef`, only short-circuit on a previously recorded `request(operationId)` when the current ref state is consistent with that recorded outcome (`current === newSha` for `updated`, `current === null` for `deleted`).
- **Force-with-lease enforcement:** In `chronolog/source`, when `force: true` is paired with `cas: true`, still require `current === expectedOldSha` (refusing with `non_fast_forward` if a concurrent offline push moved the ref).

#### Annotated tags

- **Target (`chronolog/source`):** Add a `tags (sha TEXT PRIMARY KEY, raw TEXT NOT NULL, target_sha TEXT NOT NULL, target_type TEXT NOT NULL, op_id TEXT NOT NULL)` table verifying `tag <len>\0<raw>` SHA-1 and exporting/importing tag objects verbatim. Annotated and signed tags then round-trip bit-identically with GitHub and local Git.
- **Interim (before Chronolog revendor):** Inspect `git cat-file -t <src>`; if `tag`, fail closed with a clear error instead of silently dereferencing `${src}^{commit}` and breaking subsequent `git push --tags`.

#### Secret hygiene ergonomics

- Exclude `.env.example`, `.env.sample`, and `.env.template` from `SECRET_FILE_PATTERNS` (`contract/source.mjs`).
- Include the offending commit SHA in `source_secret_blocked` errors during `importGit` so multi-commit pushes identify the exact commit.
- Allow `-o allow-unignored` on `git push` for intentional publisher overrides.

---

### 1.5 Object Bridge Performance, Reliability, Mirroring, and CLI/MCP Parity

- **Truly incremental `git fetch`:** Keep a persistent `git cat-file --batch-check=%(objectname) %(objecttype)` child inside `openGitObjects`. Pass a batch `has(shas)` callback into `repo.exportGit` so parent walks stop at any locally present commit and `writeTree` skips any tree or blob already in `.git/objects` (loose or packed).
- **Truly incremental new-branch `git push`:** In `repo.importGit` (`contract/source.mjs`), seed known objects from every already-present parent commit of the incoming commit range (not only `expectedOldSha`, which is `null` for new branches).
- **Eliminate N+1 spawns:** Pass all remote ref SHAs to `objects.has(candidates)` once in `importFromLocal`.
- **Harden `openGitObjects`:** Replace per-chunk `Buffer.concat` with a chunk array + byte counter (eliminating $O(n^2)$ copying on large blobs), reject all pending `waiters` on child `error`/`close`/`end` (eliminating hangs), and resolve object storage via `git rev-parse --git-path objects`.
- **`tendril source mirror` improvements:**
  - Reuse stored `summary.mirror.url` when `--remote` / `--github` is omitted; make `--remote` the primary flag (keeping `--github` as alias) and add `--clear`.
  - Add `--all` to fast-forward mirror all `refs/heads/*` and `refs/tags/*`.
  - Check remote reachability via `git ls-remote` first in `direction: 'both'` so auth/network errors never get swallowed, and emit a clean `non_fast_forward` error naming both SHAs on divergence.
- **CLI & MCP parity:** Expose `source_delete_ref` / `tendril source delete-ref <slug> <ref>` and `source_default_branch` / `tendril source default-branch <slug> <branch>` in `SOURCE_TOOLS` (`contract/source-tools.mjs`) and `tools/cli/lib/cli.mjs`.

---

## Part 2: Published Branch Views & Branch Access Controls

### 2.1 Concept: Multiple Live UIs Over One Shared Chronolog State

Tendriller now clearly distinguishes two orthogonal concepts:

| Mechanism | Underlying Log / State | Purpose |
| --- | --- | --- |
| **Page Fork (`$forks`, `tendril page fork`)** | **Separate** Chronolog log & keys | Divergent data, independent copy, or sandboxed tryout |
| **Published Branch View (`source` + `$publications`)** | **Same** Chronolog log & state | Different UIs, role-tailored companions, or personal views over the exact same shared data |

Every branch in `source` (e.g. `main`, `supervisor`, `field`, `alice`) can have its own independently built, signed, verifiable `$publications` release served live by the Tendriller host.

#### Flagship Use Case: "Prepare & Invite" Companion Views

1. An owner and their agent build a working application on `main` (e.g. a detailed project tracker with granular tasks, raw notes, and agent tool controls).
2. In the **same repository**, the agent creates a `supervisor` branch (`git checkout -b supervisor`), builds a focused high-level progress & approval UI over the exact same Chronolog SQL/reducer state, and runs `git push -o publish origin supervisor`.
3. The owner configures branch access and creates an invite link pre-bound to `supervisor` (optionally restricted to their email before they even have a Tendriller account):
   ```sh
   tendril page invite tracker --role guest --branch supervisor --email boss@acme.com --label "Supervisor"
   ```
4. When the supervisor opens the invite link and signs in, **their tailored UI is already live and served automatically at the page URL**, backed by the live shared state—while the worker continues seeing `main` at the exact same root URL.
5. Later, if the supervisor attaches their own agent to the page, that agent can be scoped to `supervisor` (or a personal branch named after them) so it can customize *their* view without touching `main`.

---

### 2.2 Identity Binding, URL Scheme & Resolution Order

#### Identity model: separate the *branch name* from the *participant ID*

Human Tendriller accounts do not have global `@handle`s (only agents do); every authenticated page request already has `principal.accountId` (`page_sessions.account_id`), `principal.linkId`, `guest_accounts`, `member_accounts`, and `owner_account` locally in the Page Durable Object with zero extra D1 lookups. Emails are verified on D1 (`accounts.email`, `identity_emails`) and checked on email-targeted invite links (`link_email:<linkId>`), and are **never placed on the public Chronolog log**.

Accordingly:
- **Branch name (`^[a-z0-9][a-z0-9_-]{0,47}$`):** A human-readable URL & Git slug (`supervisor`, `alice`, `mobile`)—never a raw email address. (When creating a personal branch for a participant, the UI/CLI can suggest their page-local sanitized slug from `GET _tendril/agents`—e.g. `alice` from `alice@acme.com`—as a friendly default name.)
- **Steady-state participant association (`accountId`):** Personal branch ownership, default routing, and read ACLs bind to the opaque, stable **`accountId`**. Because `accountId` is present in `page_sessions`, `guest_accounts`, `owner_account`, `member_accounts`, and `chronolog/host-attestation/v2`, a participant gets their personal branch automatically across **all of their devices** (desktop, phone, new browser) with zero PII in public control ops.
- **Pre-invite association (`linkId` + optional `expected_email`):** Before an invitee signs in (or even creates a Tendriller account), their `accountId` isn't known yet. Pre-bind `default_branch` on the invite `linkId`—optionally paired with Tendriller’s existing `expected_email` check (`tendril page invite tracker --branch supervisor --email boss@acme.com`). Upon sign-in and email verification, the Page DO automatically records their resolved `accountId` → `supervisor` in `guest_accounts.default_branch` (and optionally in `$publications.routes`).
- **Write / Publish association (`publicKey`, `scope`, or attested `accountId`):** On-log reducers verify `tx.author` by ML-DSA-65 public key, so branch write ACLs check explicit `publicKey`s, `$admission` capability scopes (e.g. `scope:branch:alice`, granted to Alice’s devices and Alice’s agent), and/or any key host-attested for `ownerAccountId`.

#### URL forms

Under any page base `P` (bare `https://<sub-or-id>.<domain>/` or keyed `https://<sub-or-id>.<domain>/s/<key>/`):

| URL | Meaning |
| --- | --- |
| `P` (root, no branch prefix) | Serves the **resolved default branch** for the current participant (assigned/personal branch if set & readable, else global `defaultBranch`). |
| `P~<branch>/` | Explicitly loads branch `<branch>` (if the caller satisfies `<branch>`'s read policy). `P~<branch>` (without trailing slash) 302-redirects to `P~<branch>/`. |
| `P_publications/<version>/` | Immutable pinned host version (unchanged; enforces the version's branch read policy). |
| `P_tendril/...` | Page platform APIs (sync, auth, CAS mirror, management, agents, invites; unchanged and shared across all branches of the page). |

Why `~<branch>/`:
- `~` is an RFC 3986 unreserved character (no percent-encoding), readable when shared (`https://sprint.tendriller.dev/~supervisor/`), and avoids colliding with `_tendril/`, `_publications/`, or normal app directories.
- All relative paths in a branch’s HTML (`./page.mjs`, `./worker.mjs`, `./configuration.json`, `./chunks/...`) stay cleanly scoped under `P~<branch>/` while sharing the exact same origin, IndexedDB Chronolog database, and `_tendril/` sync/CAS endpoints.

#### Default branch resolution priority (when requesting `P` without `~<branch>`)

1. **Explicit participant route by `accountId` (or member `publicKey`):** `$publications.routes['account:<accountId>']` / `routes['pk:<3904-hex>']`, or host-side `guest_accounts.default_branch` for this `accountId`.
2. **Invite link binding by `linkId`:** `links.default_branch` for the invite link being opened (covers first-visit sign-in before `accountId` routing is recorded).
3. **Personal branch owned by `accountId`:** If a published `kind: 'personal'` branch has `owner.accountId === principal.accountId` and permits them to read it.
4. **Global default branch:** `$publications.defaultBranch` (typically `main`).

If an assigned branch is deleted, unpublished, or no longer readable by the participant, fall back cleanly to `defaultBranch` (if readable) or `403 branch_forbidden`.

---

### 2.3 Access Controls on Personal & Shared Branches

Branch access control is split into two orthogonal, cryptographically anchored policies—**Write/Publish** (enforced deterministically on-log) and **Read/Serve** (enforced by the host Worker & CAS mirror)—plus an explicit security boundary rule for state confidentiality.

#### Branch policy schema (`BranchPolicy`)

```ts
export interface BranchWritePolicy {
  /**
   * 'admins'     -> only $admission administrators
   * 'publishers' -> any $admission publisher or administrator (default for shared branches)
   * 'restricted' -> admins plus explicitly listed keys / scopes (default for personal branches)
   */
  mode: 'admins' | 'publishers' | 'restricted';
  /** Additional ML-DSA-65 public keys (hex) allowed to push source & publish this branch. */
  keys?: string[];
  /** Additional $admission capability scopes (e.g. 'scope:branch:alice') allowed to write/publish. */
  scopes?: string[];
}

export interface BranchReadPolicy {
  /**
   * 'all'        -> any reader of the page (including openRead visitors if page is openRead)
   * 'members'    -> any authenticated owner/guest/member (never anonymous public visitors)
   * 'restricted' -> owner/admins plus explicitly listed principals/links/groups
   */
  mode: 'all' | 'members' | 'restricted';
  /** Allowed ML-DSA-65 member public keys (3904-hex), account IDs, link IDs, or org group IDs. */
  keys?: string[];
  accounts?: string[];
  links?: string[];
  groups?: string[];
  /** If true, unauthorized requests receive 404 instead of 403 and branch is omitted from branch lists. */
  hidden?: boolean;
}

export interface BranchPolicy {
  kind: 'shared' | 'personal';
  /** Optional owner participant identifier (opaque Tendriller accountId and/or pubkey; never raw email) for personal branches. */
  owner?: { accountId?: string; publicKey?: string };
  label?: string;
  description?: string;
  write: BranchWritePolicy;
  read: BranchReadPolicy;
}
```

#### Enforcement across layers

1. **Write / Publish enforcement (cryptographic, on-log, deterministic):**
   - `$publications` (`chronolog/publications` v2) checks `canWriteBranch(ctx, tx.author, branchPolicy)` on `publish` and `rollback`.
   - `chronolog/source` (`sourceRepo`) inspects `ctx.topic('$publications')?.branches?.[branch]?.policy?.write` when pushing to or deleting `refs/heads/<branch>`.
   - Result: **A participant’s personal agent** granted `scope:branch:bob` (or listed in `branches.bob.policy.write.keys`) can push commits to `refs/heads/bob` and publish live updates to `~bob/`, while **every peer and the blind host** cryptographically reject any attempt by that agent to modify `main` or `alice`.
   - `$seals` can irreversibly seal `branches.main.policy.write` (e.g., locking `main` to `admins` or multisig) while leaving personal branches editable by their owners.
2. **Read / Serve enforcement (host Worker + CAS mirror):**
   - When serving `P~<branch>/`, `P_publications/<v>/`, or `/_tendril/trees/<treeRoot>/...`, the Worker checks `canReadBranch(t, principal, state, branch)`.
   - Only releases of branches the caller may read are exposed via `/_tendril/trees/` and `GET _tendril/application` branch listings.
   - Note on private logs: `$publications` is a public-control topic (so the blind host can serve HTML/JS assets and verify signatures). To avoid leaking sensitive participant metadata on private logs, `policy.read.accounts` / `links` / `keys` use opaque IDs and `label`/`description` should remain non-sensitive (or `hidden: true` hides restricted branches from non-authorized viewers).
3. **Critical Security Boundary: UI View vs. State Confidentiality:**
   - **A branch UI is a presentation/workflow boundary, NOT a cryptographic data boundary.** Any member holding the page’s default epoch key can still sync and inspect underlying log records outside the branch UI.
   - When a participant’s branch *also* needs true data confidentiality (e.g., supervisor sees only an aggregated summary topic while raw notes stay private to the worker) or write isolation, pair the branch with **Chronolog key groups (`chronolog/groups`)** and/or **SQL write RLS (`chronolog/rls`)**.

---

### 2.4 Breaking Format & Server Changes

#### A. Chronolog `$publications` v2 (`chronolog/publications`)

Replace the flat `{ revision, current, history }` state with a branch-keyed state (`format: 'chronolog-publications/v2'`):

```ts
interface PublicationsStateV2 {
  format: 'chronolog-publications/v2';
  defaultBranch: string;                         // default: 'main'
  branches: Record<string, {
    name: string;
    revision: number;
    current: Release | null;
    history: Release[];                          // bounded (e.g. max 32/branch, max 64 branches)
    policy: BranchPolicy;
  }>;
  /** Deterministic default-branch routing rules: 'account:<accountId>' | 'pk:<3904-hex>' -> branchName (PII-free). */
  routes: Record<string, string>;
}
```

Reducer actions:
- `publish`: `{ action: 'publish', branch?, entry, files, treeRoot?, derivation?, claim?, expectedRevision? }`
  - `branch` defaults to `state.defaultBranch`.
  - If `branch` does not yet exist, creating it on first publish requires `administrator` (or global `publisher` for non-personal branches, depending on page policy); subsequent publishes check `branch.policy.write`.
  - Verifies derivation & `$builders` claim identically to v1.
- `rollback`: `{ action: 'rollback', branch?, opId? | revision? }`
- `configureBranch`: `{ action: 'configureBranch', branch, policy }` (administrators; branch owner may update `label`/`description` and optionally delegate keys if permitted)
- `deleteBranch`: `{ action: 'deleteBranch', branch }` (administrators; refuses deleting `defaultBranch`)
- `setDefaultBranch`: `{ action: 'setDefaultBranch', branch }` (administrators; target branch must exist)
- `setRoute` / `deleteRoute`: `{ action: 'setRoute', target, branch }` (administrators)

Queries:
- `query('$publications', { branch?: string })` → `{ defaultBranch, branch, revision, current, history, policy }`
- `query('$publications', { kind: 'branches' })` → `{ defaultBranch, branches: [...], routes }`
- `query('$publications', { opId })` → finds release across all branches (returns `{ branch, release }`).

#### B. Tendriller Server (`server/src/`)

1. **Storage schema bump (`STORAGE_SCHEMA_REVISION = 18` in `server/src/db.ts`):**
   - `versions`: add `branch TEXT NOT NULL DEFAULT 'main'`.
   - New table `branch_versions (branch TEXT PRIMARY KEY, version INTEGER NOT NULL, op_id TEXT NOT NULL, finalized INTEGER NOT NULL DEFAULT 0)`.
   - `links`: add `default_branch TEXT`.
   - `guest_accounts`: add `default_branch TEXT`.
2. **Control reconciliation (`server/src/control/engine.ts`, `server/src/control/state.ts`, `server/src/peer-publications.ts`):**
   - `exchangePeerPublication` reads `payload.branch` (defaulting to `defaultBranch`), validates against `$publications` v2, and records `versions.branch` + updates `branch_versions` via `reconcileHostEffects`.
   - Under a finalizing `$admission` schedule, each branch tracks its own finalized release independently.
   - `reconcileWithdrawnVersions` checks live opIds across **all** branches.
3. **Version retention / GC (`server/src/files.ts`):**
   - `pruneOldestNonCurrentVersion` must **never** prune any version currently referenced in `branch_versions` (every active branch stays served). Retain rolling history per branch (e.g., active + recent history within plan storage quota).
4. **Routing & Serving (`server/src/urls.ts`, `server/src/page.ts`, `server/src/files.ts`, `server/src/inject.ts`):**
   - Recognize `~<branch>` as a branch path prefix under `P`:
     - `P~<branch>` → 302 redirect to `P~<branch>/`.
     - `P~<branch>/<rest>` → authorize `canReadBranch`, resolve `version` from `branch_versions[branch]`, serve file with `base = P~<branch>/` (while API endpoints remain at `P_tendril/...`).
   - When serving `P` (no `~<branch>`), resolve the participant’s effective branch using the 4-step priority order above and serve that branch’s version (with `Vary: Cookie` / `Cache-Control: private, no-cache` on HTML documents when per-participant routing is active!).
   - Inject branch metadata into `configuration.json` / runtime bootstrap (`{ branch: { id, defaultBranch, isPersonal, readableBranches } }`).
   - **Service Worker / Offline cache (`runtime/`):** Partition cached app-shell assets by `(branch, version)` so switching between `~main/` and `~supervisor/` offline never serves stale JS from the wrong branch while both share the same Chronolog IndexedDB store.
5. **Invites, Page Management UI, and Multi-Agent Routing (`server/src/management.ts`, `server/src/agent-grants.ts`, `server/src/page.ts`):**
   - Invite creation (`POST _tendril/links`, `tendril page invite`) accepts `--branch <name>` → stored in `links.default_branch` and copied to `guest_accounts.default_branch` upon acceptance/approval.
   - Management UI (`_tendril/manage`) shows a **Branches & Views** panel: list published branches, copy `~<branch>/` link, assign default branch per guest/invite, configure branch read/write ACLs, and set global default branch.
   - An agent's branch is its participant route (`$publications.routes['pk:<agent key>']`, `tendril source route <slug> pk:<key> <branch>`); what it may write is the branch's on-log `policy.write` (name its key in `write.keys`). Agent grants carry no branch fields: the host keeps no second branch ACL.

#### C. CLI, SDK, Kit, and MCP Surfaces

- **CLI (`tendril source` / `tendril page`):**
  - `tendril source branches <slug>` — list all source & published branches with drift, ACL summary, and live `~<branch>/` URL.
  - `tendril source branch-policy <slug> <branch> [--kind personal|shared] [--read ...] [--write ...] [--owner ...] [--hidden]`
  - `tendril source route <slug> <target> <branch>` / `route --clear <target>`
  - `tendril source publish <slug> [--branch NAME] [--ref REF]`
  - `tendril page invite <slug> [--branch NAME] [--role guest] [--label ...]`
  - `tendril page grant <slug> <agent> [--branch NAME]`
- **Agent default branch awareness:** When `agent_grants.default_branch` is set for this agent on a page, `tendril source checkout`, `tendril source status`, and `tendril source publish` automatically target that branch (unless overridden with `--branch`).
- **Browser Kit (`@tendriller/kit`):**
  - Expose `sessionBranch()` (current branch ID, whether it’s personal/default, and list of readable branches).
  - Optional `mountBranchSwitcher` UI helper so users authorized on multiple branches (e.g. an owner previewing `~supervisor/` vs `~main/`) can switch views with one click.
- **MCP (`SOURCE_TOOLS`):**
  - `source_publication` takes optional `branch` (and returns per-branch drift).
  - Add `source_branches`, `source_delete_ref`, `source_default_branch`.

---

### 2.5 `_tendril/` Integration Across Source, Builds, Runtime & CAS Mirror

Because every page mounts platform APIs under `P_tendril/...` (while published branch assets live under `P~<branch>/` and immutable pinned assets under `P_publications/<v>/`), four cross-layer `_tendril/` seams must be aligned:

1. **One reserved top-level path policy across all four layers (`_tendril`, `_publications`, `~*`):**
   - Today `contract/paths.mjs` (`assertFilePath`) and `tools/cli/lib/pack.mjs` block top-level `_tendril/` and `_publications/`, while `contract/source.mjs` (`sourcePathPolicy`), `tools/cli/lib/page-derivation.mjs` (`mode: 'copy'` / `copy: [...]`), and Chronolog’s `$publications` reducer (`validPublicationPath`) do **not**.
   - Unify all layers to reject top-level `_tendril`, `_publications`, and `~*` segments in publication outputs (and in `page-derivation.mjs` / `validPublicationPath`), so a derived `treeRoot` can never fail host path validation at upload time and peers never accept a `$publications` release that the host refuses.
2. **Keep `cfg.base = P` (page root) separate from `branch.base = P~<branch>/`:**
   - Pinned builds (`page-derivation.mjs`) already emit only relative `./...` asset URLs and bake `page_url = P` into `configuration.json`, so built trees are naturally relocatable across `P`, `P~<branch>/`, and `P_publications/<v>/`.
   - When `server/src/files.ts` and `server/src/inject.ts` serve `P~<branch>/index.html`, keep `cfg.base = P` so every runtime call (`cfg.base + "_tendril/..."`) continues hitting `P_tendril/...`, while passing `branch: { id, base: P + "~" + id + "/" }` separately.
   - Fix the relative `'./_tendril/lifecycle/keep'` fallback in `docs/tutorial/shared/ui/public-starter-bar.mjs` to resolve against `runtime.identity.base` (`P`) rather than `location.href`.
3. **Branch-aware `_tendril/info` and Service Worker (`runtime/src/sw.ts`):**
   - Extend `GET _tendril/info` (and optional `?branch=<id>`) to return `{ defaultBranch, branch, publication, branches }` for the branches the caller is allowed to read.
   - Replace single `registry.latest` in `runtime/src/sw.ts` with `latestByBranch: Record<string, string>` (plus `defaultBranch`) under the existing `SCOPE = P` registration, so offline navigations to `P` vs `P~supervisor/` serve their respective verified publication caches while sharing the same Chronolog IndexedDB log.
4. **Branch-aware `_tendril/cas` and `_tendril/trees/*`:**
   - Update `server/src/cas-mirror.ts` so `/_tendril/trees/<treeRoot>/...` authorizes against *any* active branch release in `branch_versions` whose read policy permits the caller (never leaking restricted branches' trees).
   - Wire `_tendril/cas` (via `createCasMirrorClient` + `casMirrorContentSource`) + `_tendril/application?bootstrap=1` into `git-remote-tendril` for zero-setup read-only public clones and `git fetch upstream` (Part 1.1).

---

## Part 3: Documentation & Agent Guidance Updates

Update `AGENTS.md`, `agent.md`, `docs/SELF_HOSTED_SOURCE.md`, `docs/BUILD_AN_APP.md`, `docs/MULTIPARTICIPANT.md`, `docs/APP_PATTERNS.md`, `docs/CAPABILITIES.md`, and `docs/SECURITY_SCENARIOS.md` with:

1. **Decision Rubric for Agents — Judging Shared State & Views:**
   - **One UI (`main`):** All participants perform the same workflow over the same data.
   - **Published Branch Views (`~<branch>`):** One shared state, distinct roles, workflows, or personalizations (e.g., operator vs. supervisor dashboard, desktop editor vs. mobile field logger, personal agent-tailored views `~alice` / `~bob`).
   - **Branch Views + Key Groups / RLS:** Distinct views *and* cryptographic data isolation or write restrictions over subsets of the shared log. Agents must explicitly warn users that a branch UI alone does not hide underlying log records from members holding the same key group.
   - **Page Fork (`tendril page fork`):** Separate state, independent copy, or experimental data divergence.
2. **The "Prepare & Invite" Playbook:** Step-by-step pattern for building `main`, branching `supervisor` (or a named companion), publishing via `git push -o publish origin supervisor`, configuring branch read/write ACLs, and generating a pre-bound invite (`tendril page invite --branch supervisor`) so the invited person lands directly in a ready-made view.
3. **Personal Agent Branch Pattern:** How a participant’s agent checks out and edits *their* branch without needing global publish rights over `main`, while keeping shared reducers/state schema compatible.
4. **Updated Git Remote Quickstart:** `tendril::` URLs, `tendril git`, `git push -o publish`, `refs/conflicts/*` auto-fetch and recovery, and zero-setup public `openRead` clones.
5. **Cookbooks sync:** Update any affected cookbooks in `../tendriller-contrib/cookbooks` whose `sources:` reference modified files.

---

## Part 4: Verification & Real-`git` E2E Test Plan

1. **Real-`git` Remote Helper E2E (`tools/cli/test/git-remote-e2e.test.mjs`):**
   - Spawns real `git` against `git-remote-tendril` on `PATH` and via `tendril git`.
   - Covers: `git clone tendril://...` inside and outside the workspace (`/tmp/...`, verifying `tendril.workspace` persists across subsequent `git pull`/`git push`); `git clone tendril::https://...` against a public `openRead` page with **no workspace and no `tendril agent run`**; `tendril source checkout` followed immediately by `git status`, `git pull`, `git push`, `git diff origin/main`; `git push --dry-run`, `--force-with-lease` (including concurrent-push rejection), `-o publish`, `--delete`, `--tags` (lightweight + annotated); `A → B → A → B` re-push and delete/recreate/delete; concurrent conflict → `git fetch` sees `origin/conflicts/<branch>/<id>` → merge → delete conflict ref; incremental fetch & new-branch push asserting only changed blobs transfer; `tendril source mirror` (stored URL reuse, `--all`, `--clear`, auth failure, divergence).
2. **Published Branch Views & ACL Server Tests (`server/test/branch-publications.test.ts`):**
   - Publishing independent releases to `main`, `supervisor`, and `alice` over one log; verifying `reconcileHostEffects` and GC never evict any active branch head.
   - URL routing: `P~supervisor/` serves `supervisor`; `P~supervisor` redirects to `P~supervisor/`; root `P` routes owner to `main`, invited supervisor to `supervisor`, and named participant to `alice`.
   - Access control enforcement: unauthorized guest gets `403` (or `404` when `hidden: true`) on `P~alice/`, `P_publications/<alice-v>/`, and `/_tendril/trees/<alice-tree>/`; branch-scoped agent can push & publish `bob` while `main` and `alice` reject with `branch_write_forbidden`.
   - Rollback, late revocation, and finalizing `$admission` schedules per branch.
3. **Browser E2E (Playwright, desktop & mobile widths):**
   - "Prepare & Invite" end-to-end: owner opens `P` (sees worker UI on `main`), switches to `P~supervisor/` (sees supervisor view over same live state), edits state on `main` and verifies live convergence on `~supervisor/`, invites supervisor via branch-bound link and confirms supervisor lands directly on `supervisor` UI at `P`, offline reload on both branches verifies isolated service-worker caches over the shared IndexedDB log.

---

## Part 5: Phased Rollout & Sequencing

| Phase | Deliverables | Repo(s) |
| --- | --- | --- |
| **Phase 1: Chronolog Reducer Upgrades** | (a) `chronolog/source`: return `opId` on `refs`, branch-scoped `refs/conflicts/<branch>/<short-opId>`, enforce `expectedOldSha` when `cas: true` with `force: true`, add `tags` table for lossless annotated tags, check `$publications` branch `write` policy on ref updates. (b) `chronolog/publications` v2: branch-keyed releases/history, `BranchPolicy` (`read`/`write`/`owner`), `configureBranch`, `deleteBranch`, `setDefaultBranch`, `routes`, branch-scoped `publish`/`rollback`, reject reserved top-level paths (`_tendril`, `_publications`, `~*`) in `validPublicationPath`. Revendor into Tendriller. | `chronolog` → revendor in `tendriller` |
| **Phase 2: Git Remote DX & Unified Publish** | `tendril::` / `vcs = tendril` URLs, `tendril.workspace` config, `tendril git` wrapper, public `openRead` read-only `list`/`fetch` via `_tendril/cas` (`casMirrorContentSource`), commit-based `publishFromCommit` (fix `pageBuildPlan` and reserved-path checks in `page-derivation.mjs`/`contract/paths.mjs`/`pack.mjs`), `git push -o publish` + `dry-run` + `cas` + `verbosity`/`progress`, proper `checkout` tracking refs + conflict refspec, `fork.json` `sourcePageUrl` + `$forks` remotes, incremental `exportGit`/`importGit`, `openGitObjects` hardening, mirror fixes, CLI/MCP `delete-ref`/`default-branch`, real-`git` E2E tests. | `tendriller` (`tools/cli/`, `session/`, `contract/`) |
| **Phase 3: Server Branch Serving, ACLs & Invites** | `STORAGE_SCHEMA_REVISION = 18` (`branch_versions`, `versions.branch`, `links.default_branch`, `guest_accounts.default_branch`, `agent_grants.default_branch`), `P~<branch>/` routing & participant default resolution (`cfg.base = P` + separate `branch.base`), branch read ACL checks across file/pinned/CAS-tree serving (`cas-mirror.ts`), branch-safe GC, branch-aware `_tendril/info` + `runtime/src/sw.ts` `latestByBranch`, fix `./_tendril/` fallback in `public-starter-bar.mjs`, `_tendril/manage` Branches UI, CLI/MCP branch policy/route/invite commands, server & Playwright E2E tests. | `tendriller` (`server/`, `runtime/`, `tools/cli/`, `contract/`) |
| **Phase 4: Docs, Kit, Contract & Cookbooks** | `@tendriller/kit` `sessionBranch` + `mountBranchSwitcher`, update `AGENTS.md`, `agent.md`, `docs/SELF_HOSTED_SOURCE.md`, `docs/BUILD_AN_APP.md`, `docs/MULTIPARTICIPANT.md`, `docs/APP_PATTERNS.md`, `docs/SECURITY_SCENARIOS.md`, `docs/CAPABILITIES.md`, run `npm run contract:generate`, `npm run check:release`, add release changelog entry, and update affected cookbooks in `../tendriller-contrib/cookbooks`. | `tendriller` + `tendriller-contrib` |
