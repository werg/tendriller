# Build a Tendriller application

The deliverable is a working signed page, not a preview or an installed adapter. One **agent** (one `ta_` credential and one key bundle: an ML-DSA-65 signing key plus one post-quantum ML-KEM-768 wrap key) maintains many pages from one workspace and one optional local program; see [multi-page agents](docs/MULTI_PAGE_AGENTS.md) and [agent credentials and grants](docs/AGENT_BINDINGS.md). Start with [Build an app](docs/BUILD_AN_APP.md), [State models](docs/STATE_MODELS.md), [Capabilities](docs/CAPABILITIES.md), [Session bootstrap](docs/SESSION_BOOTSTRAP.md), [Local-first page loading](docs/LOCAL_FIRST.md), and [Delivery](docs/AGENT_DELIVERY.md).

**Interactive pages listen by default.** connect a real agent receive route by default unless the user opts out or the app is clearly static or passive. Use [conversation delivery](docs/CONVERSATION_DELIVERY.md) to connect the narrowest authorized route for addressed requests and app-defined, user-relevant updates, not every edit. Verify a real event through that route and report its coverage (live, scheduled, on-demand, pending, or not connected). Browser-first changes which device creates the data; it is not an opt-out. Page publication, admission and sync do not prove that the agent receives updates.

**Choose the harness-specific setup first.** Identify your current harness, then open its guide in the [listening route selector](docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup) before choosing a listener. It links to Codex, Claude Code, Antigravity, ChatGPT Dot, MCP, and supervised-worker routes. If yours is unlisted, check its own integration docs and use only capabilities actually available. Prepare the authorized route before handoff; after owner sign-in and receiver admission, test a fresh event in the intended destination.

For account-linked tools, follow the [MCP agent guide](docs/MCP_AGENT_GUIDE.md).

## Service and release first

Use the exact service origin supplied by the person or account-linked connector, including staging. Read `/api/service`, `/.well-known/tendriller.json` (using its immutable `firstApp.release` composition route), and `/api/readiness` before downloading or installing packages. Continue only with verified same-origin readiness, `mode: "open"`, and `creation.available: true`. Run the standalone **Node SEA binary** (`tendril-<os>-<arch>` — zero Node/`npm`/`node_modules`, bundles CLI, `git-remote-tendril`, `esbuild-wasm`, `@tendriller/kit`, `quickjs-ng`, `sqlite-cas.wasm`, and pure-JS WebRTC) or install the universal kit with `npm ci --ignore-scripts` on Node 22.15+. Use `tendril page init|build|publish <slug>` (wired to `npm run init|build|deploy` in the kit) and `tendril source export|push|publish` when Git is not installed.

**Resuming an existing or fallow workspace:** run `tendril status`, `tendril broadcasts`, and `tendril changelog --since YYYY-MM-DD` before modifying or redeploying. `tendril status`, `tendril session start`, `tendril hub join`, `SessionStart` hooks, and `tendril agent run` proactively attach structured `upgradeAdvisories` (`workspaceUpgrade`, `clientUpgrades` from `$admission.minClientVersion`, `templatesBehind`, `upstreamPages`, `activeBroadcasts`, and ordered `nextActions`) whenever updates are available; report them to the user and apply the recommended upgrade (`tendril workspace upgrade`, `tendril page sync-template --std-modules`, or `tendril source merge-upstream <slug> --preview-branch upgrade-upstream --publish-preview`).

## First-app route

1. **Register the agent once, then create the page with a real favicon.** With account-linked MCP, run `tendril workspace key --handle HANDLE`, call `register_agent` and retain with `tendril workspace adopt`. From a domain, run `tendril workspace init --owner EMAIL --handle HANDLE`; with a join code, `tendril workspace join`. Create pages with `npm run page:new -- <slug> --template notes --name "My App" --icon 🍳` (choose a domain-fitting emoji, HTTPS icon URL, or custom `<link rel="icon">` in `index.html`, plus optional `--theme-color "#hex"` — **never leave a live page with the default green initial-letter fallback**). (Owners can also remix an existing page or import a portable `PageBlueprint` directly from `/dashboard`.) The bundled templates are `home`, `notes`, `project-hub`, and `session`; install optional templates from the [catalog](https://cookbooks.tendriller.dev/) before using them. For pages produced repeatedly, and one companion page per agentic session, use templates: `tendril page new --template NAME`, `tendril session start` ([Session pages](docs/SESSION_PAGES.md)). Fork a page with current data using `tendril page fork SOURCE NEW-SLUG`; review selective merges with `tendril page merge SOURCE TARGET --dry-run` ([Page forks](docs/PAGE_FORKS.md)).
2. **Choose your topic reducer(s).** Bind one or more SQL topics directly to built-in `chronolog/sql` (declarative SQL transactions + atomic preconditions + Postgres-style write RLS + user-owned dynamic tables, see the [template catalog](https://cookbooks.tendriller.dev/) for optional examples), use the kit’s `shared/helpers/hybrid-memory.mjs` helper for local-first encrypted FTS5 + `sqlite-vec` hybrid AI memory with write RLS, OR write a custom ES Module reducer (like `templates/notes/domain.mjs`, which keeps its growing collection in a `chronolog:sqlite` table; keep JSON topic state for small, bounded data, because a topic's state is copied across the VM boundary and re-hashed on every op). All of them run identically in browser, Node 22.15+, and opt-in Hosted MCP directly from `$reducers`.
3. **Decide the security scenario.** Before `npm run init`, work out who reads, who writes, what must be private to a subset, what must become final, and what an attacker or removed member could do; then pick the admission preset, key policy, groups, seals, history schedule, signal policy and recovery from [Security scenarios](docs/SECURITY_SCENARIOS.md), and tell the user what you chose and why in plain words.
4. **Choose your authority model and initialize genesis.** By default, `npm run init -- <slug>` creates a private E2EE Chronolog `LogGenesis` with strictly control-only public `$reducers`, `$admission` (`attestedAdmission`), `$seals`, `$keys` (key groups via `chronolog/groups:keyGroups`: pure PQ ML-KEM-768 lockboxes, flat or Key-Tagged TreeKEM `distribution: 'tree'`, per-group padding and anonymous envelopes), and `$publications`, while installing your application reducers and topic bindings into encrypted `chronolog.reducers.default` (and private reducer/path seals into `chronolog.seals.<group>`). Pass `--authority multisig --signers <hex,hex> --threshold 2` for M-of-N quorum governance or `--authority open --open-read` / `--open-write` for zero-OAuth public pages (always pair non-private governance with `shared/helpers/governance.mjs` `mountGovernanceBanner` so users understand the privacy boundary!), or supply a custom `$admission` reducer via `createAdmission({ authorize, verify, admit })` — Tendriller's blind host evaluates `$admission` deterministically and only enforces host attestation when `admission !== null`!
5. **Publish (including two-layer encrypted private UIs), evolve live, seal invariants, and deliver.** `npm run deploy -- <slug>` signs a `$publications` release; for private pages whose HTML/JS/CSS, private params, or confidential branches should stay blind to the host, declare `publication: { mode: 'encrypted', publicBranding?, publicAssets?, encryptedAssets?, encryptedBlobs?, sharedDependencies?, branchGroups? }` in `defineStandardBuild` (or pass `--publication encrypted` / `--group <groupId>` to `tendril page publish` / `tendril source publish`). That serves only a generic preloaded boot shell + generic Worker + shared runtime chunks publicly while bespoke app code, styles, params, and assets become a key group's private release (`chronolog.publications.<group>`; the host keeps its ciphertext while public `$publications` retains it; decrypted inside the browser Worker, with confidential branches switched locally via `#~<branch>`). For agent-created data, keep `npm run agent` running for browser admission. Give the owner the ready page URL and the actual receive-route status; if sign-in is still required, name that prerequisite and the next verification step. Inspect any SQL topic's tables, columns, user-owned objects, and active RLS rules via `{ query: 'schema' }` or `shared/ui/schema-explorer.mjs`. Hot-publish new app reducers into encrypted `chronolog.reducers.<group>` (after local QuickJS-NG dry-run via `shared/helpers/live-evolution.mjs` or `tendril reducers publish`), preview mutations without signing via `session.simulate()` / `tendril simulate`, irreversibly lock rules or JSON paths via `$seals` / `chronolog.seals.<group>` (`session.seal()` / `tendril seals seal`), and evolve SQL schemas live (`tendril sql migrate-file`) without redeploying peers. For fine-grained per-row/project confidentiality inside a shared private log, bind an encrypted `groups: { module: 'chronolog/groups', export: 'privateGroups' }` topic and use `session.groups.create({ registry: 'groups', members })`, `session.groups.seal(group, payload, { registry: 'groups' })` / `unsealRows(result)` with `chronolog/rls` (`groupBoxPolicy`, `sealRecipientsPolicy`); to give whole topics their own key, create an envelope group with `session.groups.create({ members, topics })`. Store large media lazily over P2P via `session.content` (`shared/helpers/lazy-media.mjs` / `tendril content put|get`) and export portable secret-free blueprints via `@tendriller/core/blueprint` (`tendril blueprint export`) or one-click Remix on `/dashboard`.
6. **1-RTT boot & admission.** Browsers load genesis + control state in 1 RTT (`GET _tendril/application?bootstrap=1`) and enroll in 1 RTT with a fresh timestamped proof carrying their mandatory ML-KEM-768 `wrapKey`. Any online key-holding member verifies the host-signed attestation (`chronolog/host-attestation/v2`, bound to the log id and an expiry) and calls `session.admitMember(...)`, which atomically updates `$admission` AND seals historical + current epoch lockboxes into `$keys` in one public-control operation. Org-group auto-admission rules (Team plan) live only on-log in `$admission.admission.groupPolicy.rules`.
7. **Further devices, invites, and removal.** Owner-account devices join with the policy grant (`admin` by default; narrow with `tendril page owner-grant <slug> writer`); paranoid mode (`tendril page paranoid <slug> on`) holds devices for approval and turns off every optimization that trades security for speed; `session.removeMember(pk)` (`tendril admission remove-member <pk>`) removes a device and rotates every key group it holds in one atomic op.
8. **Verify local authoring, offline reload, replication, signatures and agent receipt.** For an interactive page, send a representative in-scope event and observe the receiving worker or conversation handle it. If only scheduled or on-demand receipt is available, test and report that exact boundary; do not claim idle wake without testing it.

## Self-hosted source, Git remote DX & git-less MCP parity

A Tendril can keep `source` (`chronolog/source:sourceRepo`, bound by its first write or `tendril source init`): a Git repository whose commits live on the log and whose trees and files live in `session.content` (encrypted on private pages; secret-filtered on public pages). `createSourceRepo(session)` from `@tendriller/core/source` is its one interface. Full guide: [Self-hosted source & Git DX](docs/SELF_HOSTED_SOURCE.md).

- **Minimal self-hosted repo:** Use declarative `tendril.json` (`format: "tendriller-page/v1"`) and bare `@tendriller/kit` imports instead of `../../shared/*` or boilerplate `build.mjs` / `publish.mjs` / `agent.mjs` shims. A template's `build.mjs` declares its build: `export const pageBuild = defineStandardBuild({ label, configuration?, modules?, copy? })` (kit `page-build.mjs`). Every such page builds with the one pinned page build (`tendril page build` writes the same bytes `tendril source publish` derives and anyone can re-derive); a custom `buildPage` is trust-only.
- **Local agents with Git:** Check out any page with `tendril source checkout <slug>` or `git clone tendril://<slug>` (`git-remote-tendril`, or `tendril git ...` when `git-remote-tendril` is not on `PATH`), commit and `git push` (exact Git objects, including annotated tags, signatures, mergetags, `--dry-run`, `--force-with-lease`, `--delete`, and `-o publish`; a push that loses a concurrent race is kept under `refs/conflicts/<branch>/<opId>` and auto-fetched to `origin/conflicts/*`). Public `openRead` pages can be cloned read-only with zero setup (`git clone tendril::https://...`). Pull parent updates from `upstream` (forks map to Git remotes), publish from any verified commit with `tendril source publish <slug> [--ref <branch>] [--branch <name>]`, and mirror two-way with GitHub (`tendril source mirror <slug> --github owner/repo --direction both [--all]`).
- **Published Branch Views & Participant Routing (`P~<branch>/`):** One page can serve multiple published UIs from separate Git branches over the **same** Chronolog state (`$publications` v2): open any branch explicitly at `P~<branch>/`, while root `P` routes each signed-in participant to their personal or invited default branch (`$publications.routes` → invite link `branch` → personal branch owned by `accountId` → `defaultBranch`). Manage branches and ACLs with `tendril source branches|branch-policy|route|delete-branch|default-branch` and inspect active branch metadata via `window.tendril.identity.branch` / `sessionBranch()` / `mountBranchSwitcher` (`@tendriller/kit`). Choose **Published Branch Views** when participants need genuinely different UIs or independent personal UI evolution over shared state (e.g., preparing a `supervisor` overview branch before inviting a supervisor via a branch-bound link); combine with Chronolog key groups/RLS if the underlying data must also be hidden; use **Facets** (`?view=`) for lightweight views inside one codebase; use **Page Forks** when state itself should diverge.
- **Agents without local Git (Hosted MCP / `tendril mcp-stdio` / `tendril source`):** One tool table (`SOURCE_TOOLS`, `@tendriller/core/source-tools`): `source_refs`, `source_branches`, `source_tree`, `source_read`, `source_log`, `source_diff` (paginated), `source_publication` (branch-aware drift), `source_commit` (stable `operationId`, optional `expectedOldSha` and `dryRunReducerPath` QuickJS verification), `source_delete_ref`, and `source_default_branch`.
- **Public forkable starters:** On `openRead` pages, mount `mountPublicStarterBar` (`@tendriller/kit/starter-bar`). Visitors can try locally before signing in, launch a real 24h private agent-ready tryout (`GET /fork?from=<id>&lifetime=ephemeral`), keep it in place (lifecycle `keep`: `POST _tendril/lifecycle/keep`, `POST /api/agent/pages/<id>/keep`, or pin it), or fork permanently (starter `state`, `clean`, or `follow`).

## Chronolog reducer recipes (copy-paste patterns)

### Pattern A: First-class declarative SQL (`chronolog/sql`) — zero custom JS reducer!
```js
// In domain.mjs: bind one or more topics directly to chronolog/sql!
export const imports = Object.freeze({});
export const topics = Object.freeze({
  tasks: Object.freeze({ module: 'chronolog/sql' }),
});

// 1. Admin initializes schema + Postgres-style write RLS atomically:
await session.submit({
  updates: [{
    topic: 'tasks',
    input: {
      action: 'migrate',
      statements: ['CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL)'],
      policies: {
        tasks: {
          insert: 'NEW.owner = actor()',
          update: 'OLD.owner = actor() AND NEW.owner = actor()',
          delete: 'OLD.owner = actor()',
        },
      },
    },
  }],
});

// 2. Any writer submits SQL transactions with atomic preconditions (rolls back on failure):
await session.submit({
  updates: [{
    topic: 'tasks',
    input: {
      preconditions: [{ sql: 'SELECT COUNT(*) = 0 FROM tasks WHERE id = ?', params: ['t1'], code: 'already_exists' }],
      statements: [{ sql: 'INSERT INTO tasks(id, title, owner) VALUES (?, ?, actor())', params: ['t1', 'Ship v2'] }],
    },
  }],
});

// 3. Query read-only snapshots:
const { value } = await session.query('tasks', { sql: 'SELECT id, title, owner FROM tasks ORDER BY id', format: 'objects' });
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

## Page UI and agent suggestions

Build page views on `@tendriller/kit/ui/design` (guide: `docs/tutorial/shared/ui/DESIGN.md`; gallery: `shared/ui/showcase.html`). It provides humane values instead of raw data, detail sheets for every record, suggestions on every field, and system tools behind the ⋯ menu. When a page asks you for suggestions (an `agentMessage` in room `suggest` whose `data` carries `{"suggest":{"protocol":"tendriller.suggest/v1",…}}`), answer with `{"suggestions":[{"value","why"?}]}`. See [Agent suggestions](docs/APP_PATTERNS.md#agent-suggestions-tendrillersuggestv1).

## Data contract

Chronolog merges flat, immutable, ML-DSA-65-signed operation sets. Canonical order is solely `(signed authorTimestampMs, author public key, stable opId)`. No host, peer, checkpoint signer, or history-admission policy assigns operation order.

```js
const op = await session.command('addTask', { id: 't1', title: 'Ship v2' }, { operationId });
// Resolved: exact signed intent is durable locally, even offline.
const current = await op.materialized(); // coherent, revisable local outcome
const inspection = await op.inspect();
// inspection.stored / materialized / retained / finalized / excluded are independent facts.
```

Preserve `operationId` across uncertain replies; `session.operations.retry(id)` retries the exact retained bytes and timestamp. Render coherent snapshots (`createLiveView` / `session.query`) plus separate local drafts (`createViewStore`). Late earlier operations can revise SQL outcomes, rows, and schema — invalidate and rederive rather than accumulating arrival events as UI truth.

## Boundaries

- `@chronolog/peer-session`: devices (ML-DSA-65 + pure PQ ML-KEM-768), `node:sqlite` / IndexedDB CAS, `TopicKernel` (QuickJS-NG + `sqlite-cas.wasm` + `chronolog/sql` + `$admission` + `$seals` + `chronolog/groups`, deterministic fuel), `simulate()`, Key-Tagged TreeKEM, operations, signals, and WebRTC/WS replication.
- `@chronolog/authority`: portable CBOR/hash codecs, input schema validation, protocol-agnostic `$admission` evidence evaluation, and `signHostAttestationV2`.
- Tendriller Worker (`server/`): zero-key `{ 'public' }` participant under Chronolog's flow rule (no `blindHostMode`), hosting each page's persistent Chronolog `LogService` over DO SQLite (`/_tendril/log/*`; identical to self-hosted Node 22+ `server/node-service.mjs`), unified `$admission` & `$seals` evaluation, `mailboxVerifyKeys` verification for anonymous padded envelopes, account/OAuth auth, immutable R2 signed UI releases, introductions/relay, and opt-in RAM-only hosted MCP. Never holds plaintext epoch keys or private application data at rest. Hosted MCP is the exception: it is host-trusted, because the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it.
- History admission is optional (`$admission.schedule`, default `open`). Missing checkpoints never block local authoring. On active admission policies (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`), hosted code releases wait for admission; on `open`, a late revocation immediately rolls back an invalidated provisional release.
- **Optional on-log settlement consensus, sealed effects, witnesses & multi-owner spaces:** Leave ordinary pages without consensus (eventual consistency, zero overhead). Use `$admission.schedule` for periodic author-time checkpoints; opt into `consensus` + `executionEnvironment: 'on-log'` (at genesis via `--consensus` / `--execution-environment on-log`, or monotonically post-genesis via `session.admission.activateConsensus()`) when you need `session.settledReadView()`, Raft/BFT settlement drivers (`attachConsensusDriver`), or sealed external effects (`effectReleaseProgram`, `createSessionEffects`, `createEffectDispatcher` from `@tendriller/core/collaboration/effects` — `createPageGenesis` keeps sealed effect topics public even with `privateReducers: true`). Use `session.createWitness()` + `verifyExecutionWitness()` (`@chronolog/peer-session/proofs`) for replayable query audits, and `defineApplicationSpace()` (`@chronolog/peer-session/space`) when an application spans multiple independent logs with an on-log directory.

See [patterns](docs/APP_PATTERNS.md), [state models](docs/STATE_MODELS.md), [multi-participant composition](docs/MULTIPARTICIPANT.md), [CLI](docs/tools/CLI.md), [sensors](docs/SENSORS.md), [pricing](docs/PRICING.md), [self-hosting](docs/SELF_HOSTING.md), and [troubleshooting](docs/TROUBLESHOOTING.md).
