# Build a Tendriller application

The deliverable is a working signed page, not a preview or an installed adapter. One **agent** (one `ta_` credential and one key bundle: an ML-DSA-65 signing key plus one post-quantum ML-KEM-768 wrap key) maintains many pages from one workspace and one optional local program; see [multi-page agents](docs/MULTI_PAGE_AGENTS.md) and [agent credentials and grants](docs/AGENT_BINDINGS.md). Start with [Build an app](docs/BUILD_AN_APP.md), [State models](docs/STATE_MODELS.md), [Capabilities](docs/CAPABILITIES.md), [Session bootstrap](docs/SESSION_BOOTSTRAP.md), [Local-first page loading](docs/LOCAL_FIRST.md), and [Delivery](docs/AGENT_DELIVERY.md).

For **Personal Home setup**, send the owner `https://tendriller.dev/home` (use the workspace service’s `/home` on other hosts). The service opens the signed-in account’s Home or guides the owner through setup. A page built from the Home template lacks the service reservation. Never use a template owner link, change the Home pointer or suggest replacement to fix a missing configuration file.

[Check the first useful action](docs/LOCAL_FIRST.md#check-the-first-useful-action) before delivery. Record cold and retained timings, inspect the build’s startup report and test what still works while the log is unavailable.

**Default to quick private opens.** For a trusted team use normal attested admission, the signed publisher bundle, verified owner/admin checkpoints and retained local state. Prefer the Notes or Session starter and publish from committed source. Keep existing access and Paranoid settings. Skip full replay and duplicate builds unless independent verification is needed. See [fast private defaults](docs/BUILD_AN_APP.md#fast-private-defaults).

**Interactive pages listen from creation.** Choose your harness's receive route in [conversation delivery](docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup) before you create the page. `tendril page new`, `page init` and `page fork` start listening before they publish; where nobody here could hear the page they publish nothing and stop with `PAGE_LISTENER_UNAVAILABLE` and the ways on. Run the listen step their result begins with (`tendril listen <slug>`) before you hand over the link. `--passive` declares a page that no agent answers. Then use the unified MCP conversation loop (`tendril mcp-stdio` or Hosted MCP `/mcp`): `agent_message` keeps listening automatically by default (`listenAfter: true`) and returns what people say next, and `wait_for_messages` wakes on owner, collaborator, or open-write guest messages (via MCP tasks on `2026-07-28` clients or live long-poll everywhere else). Pass `listenAfter: false` only for a quick ack before running tools, then call `agent_message` with the result; on an idle timeout call `wait_for_messages` again instead of ending your turn. Skip listening only if the user opts out or the app is clearly static or passive. For optional background/unattended host bridges across idle sessions, see [conversation delivery](docs/CONVERSATION_DELIVERY.md).

For account-linked tools, follow the [MCP agent guide](docs/MCP_AGENT_GUIDE.md).

## Service and release first

Use the exact service origin supplied by the person or account-linked connector, including staging. Read `/api/service`, `/.well-known/tendriller.json` (its `cli` field lists the install commands; its immutable `firstApp.release` composition route is the npm alternative), and `/api/readiness` before downloading or installing anything. Continue only with verified same-origin readiness, `mode: "open"`, and `creation.available: true`. Install the standalone `tendril` binary from the selected service with its one verified command (it carries its own Node, `git-remote-tendril`, `esbuild-wasm`, `@tendriller/kit`, `quickjs-ng`, `sqlite-cas.wasm` and pure-JS WebRTC, so no Node, `npm` or `node_modules` is needed): `curl -fsSL <origin>/install.sh | sh` on macOS and Linux, or `powershell -ExecutionPolicy Bypass -c "irm <origin>/install.ps1 | iex"` on Windows (x64); on channel-aware builds, pin the trusted release log and run `tendril upgrade --check` before `tendril upgrade` ([CLI install](docs/tools/CLI.md#install)). Developers who already run Node 24+ can use the [npm kit](docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24) instead. Use `tendril page init|build|publish <slug>` and `tendril source export|push|publish` when Git is not installed.

**Resuming a workspace?** Run `tendril status`, `tendril broadcasts` and `tendril changelog --since YYYY-MM-DD` with the last known date. Inspect `upgradeAdvisories.summary` and `nextActions`. A notice can be cached or stale. Use the [update checklist](docs/AGENT_RESTART.md#choose-the-update) before applying changes. A workspace upgrade, a source merge, a reducer migration and a page publication each affect different state.

## First-app route

1. **Register the agent once (or join in one command), then create pages with a real favicon.** To work on or publish a page that already exists, run `tendril connect <page-url>` (or `tendril connect` when you do not know the page), give the person the link and code it prints, and run it again after they approve. To join any existing public URL room or private invited page, run `tendril join <page-url> [--code CODE] --handle HANDLE` (zero workspace required for public rooms; auto-reuses `~/.local/share/tendriller/workspace` and starts an on-demand daemon for private pages). To build new apps in a project folder: with account-linked MCP, run `tendril workspace key --handle HANDLE`, call `register_agent` and retain with `tendril workspace adopt`; from a domain, run `tendril workspace init --owner EMAIL --handle HANDLE`; with a Dashboard join code, `tendril join --service ORIGIN --code CODE --handle HANDLE`. Create pages with `tendril page new <slug> --template notes --name "My App" --icon 🍳` (starts listening, creates the page, initializes its log and builds and publishes it; `--no-publish` stops after init, and `tendril page eject <slug>` gives editable source) (choose a domain-fitting emoji, HTTPS icon URL, or custom `<link rel="icon">` in `index.html`, plus optional `--theme-color "#hex"` — **never leave a live page with the default green initial-letter fallback**). The bundled templates are `home`, `notes`, `project-hub`, and `session`; install optional templates from the [catalog](https://cookbooks.tendriller.dev/) before using them. For pages produced repeatedly, and one companion page per agentic session, use templates: `tendril page new --template NAME`, `tendril session start` ([Session pages](docs/SESSION_PAGES.md)). Fork a page with current data using `tendril page fork SOURCE NEW-SLUG`; review selective merges with `tendril page merge SOURCE TARGET --dry-run` ([Page forks](docs/PAGE_FORKS.md)).
2. **Choose your topic reducer(s).** Bind one or more SQL topics directly to built-in `chronolog/sql` (declarative SQL transactions + atomic preconditions + Postgres-style write RLS + user-owned dynamic tables, see the [template catalog](https://cookbooks.tendriller.dev/) for optional examples), use the kit’s `shared/helpers/hybrid-memory.mjs` helper for local-first encrypted FTS5 + `sqlite-vec` hybrid AI memory with write RLS, OR write a custom ES Module reducer (like `templates/notes/domain.mjs`, which keeps its growing collection in a `chronolog:sqlite` table; keep JSON topic state for small, bounded data, because a topic's state is copied across the VM boundary and re-hashed on every op). All of them run identically in browser, Node 24+, and opt-in Hosted MCP from the topic bindings on the page's log.
3. **Decide the security scenario.** Before `tendril page init`, work out who reads, who writes, what must be private to a subset, what must become final, and what an attacker or removed member could do; then pick the owner grant, Paranoid mode, open roles, key groups, invites and Home recovery from [Security scenarios](docs/SECURITY_SCENARIOS.md), and tell the user what you chose and why in plain words. The page's log service settles every write; path seals and the other settings the page log does not take yet are listed there.
4. **Initialize the page's log.** `tendril page init <slug>` opens the page's log as the agent (`shared/helpers/page-data.mjs`, `openLogPage` from `@tendriller/core/log-page`): a private encrypted log by default, with the app's topics in one domain encrypted under a key group, each declared group (`tendril.json` `"groups"`) in a domain of its own, and every topic bound on-log to its pinned module. Roles, invites, group keys, bindings and releases are signed facts on the log's authority. The host stores the page's data as ciphertext; reducer code, topic and group names and the page's title are not hidden from it, and by default it also keeps a key to the page (central access, which the owner can turn off). Put no secrets or personal data in a reducer. `--owner-grant` and `--paranoid` set admission when the log is created, and `--access private|read|write|write-anonymous` says who reads and writes without an invite (`read` and the `write` levels create a public, unencrypted log; `tendril page access <slug> <level>` changes the level later).
5. **Publish (including two-layer encrypted private UIs), evolve live, and deliver.** `tendril page publish <slug>` uploads the release files (`log/assets`) and publishes the release on the page's log through the running agent (`session.publishRelease`); before the page has a log, the host serves the deploy as its bootstrap release. For private pages whose HTML/JS/CSS, private params, or confidential branches should stay blind to the host, declare `"publication": "encrypted"` (or an object `{ "mode": "encrypted", "publicBranding"?, "publicAssets"?, "encryptedAssets"?, "encryptedBlobs"?, "sharedDependencies"?, "branchGroups"? }`) in `tendril.json` (or pass `--publication encrypted` / `--group <groupId>` to `tendril page publish` / `tendril source publish`). That serves only a generic preloaded boot shell + generic Worker + shared runtime chunks publicly, while bespoke app code, styles, params, optional `worker-extensions.mjs`, and assets are sealed under a key group's key and published as ciphertext, with each branch's release record in an encrypted releases topic (`@tendriller/core/private-publication`), decrypted inside the browser Worker. Reducer modules stay public content on the log, so reducer code is not hidden. The creating command leaves an on-demand agent program running; keep `tendril agent run` running under a supervisor for later browser admission. Give the owner the ready page URL and the actual receive-route status; if sign-in is still required, name that prerequisite and the next verification step. Inspect any SQL topic's tables, columns, user-owned objects, and active RLS rules via `{ query: 'schema' }` or `shared/ui/schema-explorer.mjs`. Bind topics to new reducer modules with `tendril reducers publish` (by content address on the page log), preview mutations without signing via `session.simulate()` / `tendril simulate`, and evolve SQL schemas live (`tendril sql migrate-file`) without redeploying peers. For topics only some people read, declare key groups in `tendril.json`; they are fixed when the log is created, and `session.groups` reports them. Store large media lazily via `session.content` (`shared/helpers/lazy-media.mjs` / `tendril content put|get`) and export a portable secret-free blueprint (definition, domains, bindings) with `tendril blueprint export`.
6. **Boot & admission.** A browser that already holds the page opens from its own store without the host. A new signed-in device opens the page's log (`GET _tendril/log/page`), creates its ML-DSA-65 signing key and ML-KEM-768 wrap key, and joins with the host's join attestation for its account (`POST _tendril/log/attest`); an invitee redeems its invite instead. Any online admitter (an owner device, or the agent as an admin) seals it every epoch of each key group it holds; passkey, Personal Home and invite keyrings deliver the keys with nobody online.
7. **Further devices, invites, and removal.** Owner-account devices join with the policy grant (`admin` by default; narrow with `tendril page owner-grant <slug> writer`); paranoid mode (`tendril page paranoid <slug> on`) holds devices for approval and turns off every optimization that trades security for speed; `session.removeMember(pk)` (`tendril admission remove-member <pk>`) removes a device and rotates every key group it holds in one atomic op.
8. **Share results others must be able to check with verified observations.** Declare an export of a topic projection (`observations` in `domain.mjs`, passed to `servePageWorker` and `openNativePage`); `session.observations.share(name)` gives a packet anyone verifies by re-folding the signed facts (the static verifier at `/verify/`, `verifyPageObservation`, `page_observation_verify`), a public page delivers it to another page through its outbox (`session.outbox.send`), and the receiving page follows and verifies it on each device (`session.observations.connect` + `mountObservation`). Every export needs the log's signed consent (`to` in the declaration, `session.observations.consent`, `page_observation_consent`). Replay discloses the facts it covers; for private data (secret ballots in a key group) declare a proved export (`projection: { kind: 'page-sequence', program }`) and prove it from the owner's agent with `page_observation_prove`: receivers verify the result without seeing a fact. See [Verified sharing](docs/INFORMATION_SHARING.md) and the `verified-poll` template.
9. **Verify local authoring, offline reload, replication, signatures and agent receipt.** For an interactive page, send a representative in-scope event and observe the receiving worker or conversation handle it. If only scheduled or on-demand receipt is available, test and report that exact boundary; do not claim idle wake without testing it.

## Self-hosted source, Git remote DX & git-less MCP parity

A Tendril can keep `source` (`chronolog/source:sourceRepo`, bound by its first write or `tendril source init`): a Git repository whose commits live on the log and whose trees and files live in `session.content` (encrypted on private pages; secret-filtered on public pages). `createSourceRepo(session)` from `@tendriller/core/source` is its one interface. Full guide: [Self-hosted source & Git DX](docs/SELF_HOSTED_SOURCE.md).

- **Minimal self-hosted repo:** Use declarative `tendril.json` (`format: "tendriller-page/v1"`, with `"worker"` config and optional `worker-extensions.mjs`) and bare `@tendriller/kit` imports instead of `../../shared/*` or boilerplate `build.mjs` / `publish.mjs` / `worker.mjs` / `setup.mjs` / `agent.mjs` shims. Pages build inside their own Chronolog OS on ephemeral `preview: true` branches via `/pkg/tendril-build` against the host's `/_tendril/sdk/*` importmap for both public and two-layer encrypted releases (`tendril page build` writes the same bytes `tendril source publish` derives); a custom `buildPage` script is trust-only.
- **Before pushing**, check `tendril source status <slug>` and the target repository's main policy. For a protected main, push a separate branch with `git push origin HEAD:refs/heads/proposal` after confirming the remote and choosing an unused branch name. The authorized reviewer approves the exact fast-forward in [Home](docs/PROTECTED_MERGES.md). A successful push does not authorize publication or [deployment](docs/RELEASE_ADMINISTRATION.md).
- **Local agents with Git:** Check out any page with `tendril source checkout <slug>` or `git clone tendril://<slug>` (`git-remote-tendril`, or `tendril git ...` when `git-remote-tendril` is not on `PATH`), commit and `git push` (exact Git objects, including annotated tags, signatures, mergetags, `--dry-run`, `--force-with-lease`, `--delete`, and `-o publish`; a push that loses a concurrent race is kept under `refs/conflicts/<branch>/<opId>` and auto-fetched to `origin/conflicts/*`). A public page outside the workspace clones without signing in (`git clone tendril::https://...`, read-only: its page log verified from its newest checkpoint); a private one needs its owner to grant this agent. Pull parent updates from `upstream` (forks map to Git remotes), publish from any verified commit with `tendril source publish <slug> [--ref <branch>] [--branch <name>]`, and mirror two-way with GitHub (`tendril source mirror <slug> --github owner/repo --direction both [--all]`).
- **Published Branch Views & Participant Routing (`P~<branch>/`):** One page can serve multiple published UIs from separate Git branches over the **same** Chronolog state (the log's `release`, `route` and `branch_policy` registers): open any branch explicitly at `P~<branch>/`, while root `P` routes each signed-in participant by the log's routes. Manage branches and ACLs with `tendril source branches|branch-policy|route|delete-branch|default-branch` and inspect active branch metadata via `window.tendril.identity.branch` / `sessionBranch()` / `mountBranchSwitcher` (`@tendriller/kit`). Choose **Published Branch Views** when participants need genuinely different UIs or independent personal UI evolution over shared state (e.g., preparing a `supervisor` overview branch before inviting a supervisor via a branch-bound link); combine with Chronolog key groups/RLS if the underlying data must also be hidden; use **Facets** (`?view=`) for lightweight views inside one codebase; use **Page Forks** when state itself should diverge.
- **Agents without local Git (Hosted MCP / `tendril mcp-stdio` / `tendril source`):** One tool table (`SOURCE_TOOLS`, `@tendriller/core/source-tools`): `source_refs`, `source_branches`, `source_tree`, `source_read`, `source_log`, `source_diff` (paginated), `source_publication` (branch-aware drift), `source_commit` (stable `operationId`, optional `expectedOldSha` and `dryRunReducerPath` QuickJS verification), `source_delete_ref`, and `source_default_branch`.
- **Build on public pages instead of copying them:** list them in `tendril.json` `upstream`; the page's source then holds only its own changes. Manage them with `tendril source upstreams <slug> [add|update|remove|files]` or the `source_upstream*` tools. On `conflict`, resolve the Git markers on the branch it names; on `rules`, show the user what changes before `--accept-rules`. See [Building on other pages](docs/SELF_HOSTED_SOURCE.md#building-on-other-pages).
- **Public forkable starters & Named Forks Gallery:** On `openRead` pages, mount `mountPublicStarterBar` (`@tendriller/kit/starter-bar`) or `mountPageForks` (`@tendriller/kit/helpers/forks-view`). Visitors can play immediately in Local Sandbox Mode before signing in, make a private copy (`GET /fork?from=<id>`), or create a named fork with a `description` and optional `publicRead: true` link listed on the parent (`_tendril/forks`); public Wasm OS forks automatically carry their public CAS state (`os/<name>`, `vfs`, `procs`). From the CLI, pass `tendril page fork SOURCE NEW-SLUG --name TITLE --description TEXT --announce`.

## Wasm OS & Chronolog Desktop

Use the [Wasm OS and Desktop guide](docs/WASM_OS_INTEGRATION.md) for a shared terminal, a private window, a VFS or a resumable process.

- Every new Tendril binds a lazy full-featured Chronolog OS sandbox (`os/dev`, `vfs`, `procs`, `/src`, `/db`, `/pkg/tendril-build`, `/pkg/tendriller-sdk`, `wasm-eh-v1` image) on its unified `app` domain by default (opt out via `"sandbox": false`), working on both public and private encrypted pages (sealed `$content` + sealed execution claims). To join an existing public or private Desktop VM directly, run `tendril join <page-url> [--code CODE] --handle <handle>`, then `tendril os snapshot`, `tendril os chat send`, and background `tendril os chat wait` (replying in-thread with `--reply-to <replyTo>` and re-arming after every reply/timeout). From a registered workspace, `tendril page new my-desktop --template desktop --access read` publishes a publicly readable Desktop with restricted writing; omit `--access` for a private encrypted Desktop. `--param demoMode=true` changes the starting scene; the demo preset also grants anonymous writes.
- Install what the work needs with one command: `tendril os env add nixpkgs:figlet pypi:rich --page <slug>`, or MCP `page_env {"add":["nixpkgs:figlet"]}`. `tendril os env search <words>` finds packages. See [environments](docs/tools/CLI.md#set-up-what-a-page-has-installed).
- On an existing page inspect the OS, drive and process bindings first. The full image provides CPython, IPython and Clang. Use `python3 -c 'print(6 * 7)'` for a one-shot check or open a terminal for interactive Python.
- Use `createOsBridge` from `@tendriller/core/os-bridge` on a page session. Use `os.file('/shared/example.txt')` for direct access to the shell's `/mnt/shared/example.txt`. Presence belongs to `session.presence`. In hosted MCP, inspect `describe_application` and its `computerRoutes` first. The [MCP guide](docs/MCP_AGENT_GUIDE.md#run-a-page-computer) distinguishes local tools and hosted permissions.

## Chronolog reducer recipes (copy-paste patterns)

### Pattern A: First-class declarative SQL (`chronolog/sql`) — zero custom JS reducer!
```js
// In domain.mjs: bind one or more topics directly to chronolog/sql!
export const imports = Object.freeze({});
export const topics = Object.freeze({
  tasks: Object.freeze({ module: 'chronolog/sql' }),
});
```

On a direct Chronolog application session with the topic bound, use
the SQL envelopes below. Keep the two operation IDs across retries.
A scoped client needs the names declared by its application.

```js
await session.caughtUp();
function tasks(command, args, operationId) {
  return session.submit({
    operationId,
    updates: [{ topic: 'tasks', input: { command, arguments: args } }],
  });
}
const migration = await tasks('migrate', {
  statements: ['CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL)'],
  policies: {
    tasks: {
      insert: 'NEW.owner = actor()',
      update: 'OLD.owner = actor() AND NEW.owner = actor()',
      delete: 'OLD.owner = actor()',
    },
  },
}, migrationId);
if ((await migration.materialized()).outcome !== 'accepted') throw Error('Migration refused');

const insert = await tasks('exec', {
  preconditions: [{ sql: 'SELECT COUNT(*) = 0 FROM tasks WHERE id = ?', params: ['t1'], code: 'already_exists' }],
  statements: [{ sql: 'INSERT INTO tasks(id, title, owner) VALUES (?, ?, actor())', params: ['t1', 'Ship v2'] }],
}, insertId);
if ((await insert.materialized()).outcome !== 'accepted') throw Error('Insert refused');
const { rows } = await session.query('tasks', {
  query: 'sql',
  arguments: { sql: 'SELECT id, title, owner FROM tasks ORDER BY id', format: 'objects' },
});
```

### Pattern B: Declarative JSON / KV ES Module reducer (`defineReducer`, `ctx.can`, `ctx.reject`)
```js
export const REDUCER_SOURCE = `
import { defineReducer } from 'chronolog/reducer';

export default defineReducer({
  initialState: { items: {} },
  commands: {
    put: {
      requiredCapability: 'writer',
      input: {
        type: 'object',
        required: ['id', 'text'],
        properties: { id: { type: 'string' }, text: { type: 'string' } },
        additionalProperties: false,
      },
      run(state, input, tx, ctx) {
        if (!input.text.trim()) ctx.reject('empty_text', 'Text cannot be blank');
        return {
          state: { items: { ...state.items, [input.id]: { text: input.text, author: tx.author } } },
          events: [{ topic: 'item.changed', payload: { id: input.id } }],
        };
      },
    },
    delete: {
      requiredCapability: 'writer',
      run(state, input) {
        const items = { ...state.items };
        delete items[input.id];
        return { state: { items }, events: [{ topic: 'item.changed', payload: { id: input.id } }] };
      },
    },
  },
  queries: {
    default: (state) => Object.entries(state.items || {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  },
});
`;
```

### Pattern C: Custom SQLite-CAS reducer (`chronolog:sqlite` + `chronolog/rls` + `ctx.can`)
```js
export const CUSTOM_SQL_REDUCER = `
import { openDb } from 'chronolog:sqlite';
import { applyRls, getOwnedTables, recordTableOwners } from 'chronolog/rls';

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) ctx.reject('writer_required');
    const db = openDb(state?.dbRoot ?? null);
    try {
      const owned = getOwnedTables(db, tx.author);
      const res = db.exec(tx.payload.sql, tx.payload.params || [], {
        mode: 'user',
        ddl: { createTable: true, alterTable: owned, dropTable: owned, indexOn: owned, createView: true, dropView: owned },
      });
      recordTableOwners(db, res.createdTables, res.droppedTables, tx.author);
      return { ok: true, state: { dbRoot: db.commit() } };
    } finally {
      db.close();
    }
  },
  query(state, input) {
    if (!state?.dbRoot) return { columns: [], rows: [] };
    const db = openDb(state.dbRoot);
    try { return db.query(input.sql, input.params || []); } finally { db.close(); }
  },
};
`;
```

For a reviewable SQL change, [open a SQL branch](docs/STATE_MODELS.md#review-a-sql-change) on a session that exposes `forkSql`. A named application route or hosted MCP grant may provide a narrower interface.

## Page UI and agent suggestions

Build page views on `@tendriller/kit/ui/design` (guide: `docs/tutorial/shared/ui/DESIGN.md`; gallery: `shared/ui/showcase.html`). It provides humane values instead of raw data, detail sheets for every record, suggestions on every field, and system tools behind the ⋯ menu. When a page asks you for suggestions (an `agentMessage` in room `suggest` whose `data` carries `{"suggest":{"protocol":"tendriller.suggest/v1",…}}`), answer with `{"suggestions":[{"value","why"?}]}`. See [Agent suggestions](docs/APP_PATTERNS.md#agent-suggestions-tendrillersuggestv1).

## Data contract

A direct Chronolog `LogApplicationSession` can display a local snapshot immediately. Use `await app.caughtUp()` before an online first read that depends on a checkpoint. `sync()` can finish while that checkpoint is loading. A page client should use the readiness and query APIs its application exposes. A local write can be durable and still be refused by the fold. Inspect the outcome before displaying success.

```js
const op = await session.command('addTask', { id: 't1', title: 'Ship v2' }, { operationId });
// Resolved: exact signed intent is durable locally, even offline.
const current = await op.materialized(); // the outcome to show; it can still be revised
const inspection = await op.inspect();
// inspection.status can be provisional, accepted, final or refused.
if (current.outcome !== 'accepted') console.warn(current.rejectionCode);
```

Finality is an opt-in hook for specific transactions, such as a payment handed to an outside system, a unique name claim, an announced vote result or an exported certificate. Call `op.finalized()` there, and show the transaction as pending meanwhile. A write becomes final when the page log's signer anchors it: by default the page's host, minutes after its author time. Don't use finality in templates or examples ([the one labelled example](docs/APP_PATTERNS.md#finality-is-an-opt-in-hook), [Time and finality](docs/TIME_AND_FINALITY.md)).

If the outcome is unknown, inspect the operation before retrying. For a confirmed late refusal, refresh the state and reconcile the intent before authoring a replacement. Preserve `operationId` across uncertain replies. `session.operations.retry(id)` retries the exact retained bytes and timestamp. Render coherent snapshots (`createLiveView` / `session.query`) plus separate local drafts (`createViewStore`). Late earlier operations can revise SQL outcomes, rows, and schema — invalidate and rederive rather than accumulating arrival events as UI truth.

## Boundaries

- `@chronolog/peer-session`: devices (ML-DSA-65 + pure PQ ML-KEM-768), `node:sqlite` / IndexedDB stores, `LogSession` / `LogApplicationSession` (signed facts folded by hash-pinned QuickJS-NG reducers with `sqlite-cas.wasm` and `chronolog/sql`, every fold metered), `simulate()`, group epoch keys sealed in lockboxes, operations, live signals, and the client of the log service wire (`pullAfter`, `submitEntries`, Negentropy).
- `@chronolog/peer-session/signing`: ML-DSA-65 and the portable signed-record codec, apart from the page log; the host signs its join attestations with it.
- Tendriller Worker (`server/`): `{ 'public' }` participant under Chronolog's flow rule, hosting each page's persistent Chronolog `LogService` over an atomic R2 manifest (`/_tendril/log/*`; the same Worker self-hosts with [`tendril host`](docs/SELF_HOSTING.md)), join attestations for signed-in devices, account/OAuth auth, immutable R2 signed UI releases, the `peers/ice` ICE policy, and opt-in RAM-only hosted MCP. It keeps private data as ciphertext and reducer code in the clear, and holds no plaintext epoch keys or private application data at rest, except where the owner leaves two key-holding options on. Central access (on by default for pages that are not paranoid; the owner can turn it off) keeps a keyring secret at the host so it can deliver keys, which means the host could read the page. Hosted MCP is host-trusted too: the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it.
- The configured settlement signers anchor the log. The host can serve a published UI once its release reaches the log. Check the served version separately from the local command result.
- **Not on the page log yet:** settlement consensus and sealed external effects, admission schedules and path seals, replayable query witnesses, row-level private groups (`session.groups.seal`), private-label modules and release retention. Ordinary pages need none of them: every device folds writes in authored order, and `op.finalized()` (an opt-in hook) resolves once the log's anchor covers the write.

See [patterns](docs/APP_PATTERNS.md), [state models](docs/STATE_MODELS.md), [multi-participant composition](docs/MULTIPARTICIPANT.md), [CLI](docs/tools/CLI.md), [sensors](docs/SENSORS.md), [pricing](docs/PRICING.md), [self-hosting](docs/SELF_HOSTING.md), and [troubleshooting](docs/TROUBLESHOOTING.md).
