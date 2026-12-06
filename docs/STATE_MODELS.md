# State models: `chronolog/sql`, `defineReducer`, `$seals`, key groups & `$admission`

In Chronolog, a pinned interpretation derives an execution plan from an authenticated exact input cut; deterministic topic programs evaluate that plan. One topic (`$reducers`) maps each topic name to a hash-pinned QuickJS-NG ES Module (`cas:sha256-...`) or pure WASM module stored in a Merkle-DAG Content-Addressed Store (CAS).

Every browser tab, Node 22.15+ agent, and opt-in Hosted MCP Worker (host-trusted: the server holds that grant's wrap key, so a host operator could unwrap it) runs the exact same unified QuickJS-NG + `sqlite-cas.wasm` runtime directly from `$reducers` with deep-frozen inputs (`state`, `tx`, `ctx.config`, `ctx.topic()`), `ctx.can()`, `ctx.reject()`, `chronolog:crypto` (`crypto@4`: SHA-256, HMAC-SHA256, ML-DSA-65, WebAuthn P-256), and pre-flight `session.simulate()`.

| Requirement | Start with |
| --- | --- |
| Relational tables, FTS5 full-text search, `sqlite-vec` vectors, atomic preconditions + rollback, write RLS, row stamping & audit logs, zero-copy branching (`forkSql`) | Pinned inventory program composing `chronolog/sql` (`templates/inventory/program.mjs`) + `shared/helpers/proposals.mjs`; see the [template catalog](https://cookbooks.tendriller.dev/) for optional examples |
| Topic-level confidentiality inside a shared private log | A declared key group (`tendril.json` `"groups": { "journal": { "members": ["owner"], "topics": ["journal"] } }`, members by person and role); the app keeps using the plain topic name ([Declared key groups](MEMBERSHIP.md#declared-key-groups-by-person-and-role)) |
| Fine-grained row/project encryption inside a shared private log | Private groups (`chronolog/groups` `privateGroups`, `session.groups.seal`/`unsealRows`) + `chronolog/rls` (`groupBoxPolicy`, `sealRecipientsPolicy`) or `session.sealFor()`/`unseal()` |
| Local-first encrypted AI memory & hybrid search (FTS5 BM25 + `sqlite-vec` k-NN + RRF) | Built-in `chronolog/sql` + `shared/helpers/hybrid-memory.mjs` |
| Collaborative prose/code co-editing, Kanban ordering, maps, sets, counters | Built-in `chronolog/text` (`collaborativeText`) and `chronolog/crdt` (`lwwMap`, `orSet`, `pnCounter`, `orderedList`) |
| Double-entry accounting, expiring holds & offline agent spending quotas (Escrow CRDTs) | Built-in `chronolog/ledger` (`doubleEntryLedger`) + `shared/helpers/allowances.mjs` |
| State machines, separation of duties, M-of-N approvals & AI Data PR queues | Built-in `chronolog/workflow` (`stateMachine`) + `shared/helpers/proposals.mjs` |
| Content-addressed virtual filesystem with non-destructive conflict forks | Built-in `chronolog/fs` (`virtualFs`) backed by lazy `session.content` blobs |
| Stateful page forks, parent/child lineage, signed cherry-picks and selected merges | Chronolog branch origins, `@tendriller/core/branches`, and [Page branches](PAGE_BRANCHES.md) |
| Collections that grow (notes, messages, items, rows) with custom reducer logic | ES Module reducer over `chronolog:sqlite` (`withDb` from `chronolog/sqlite-helpers`), topic state only `{ dbRoot }` (`templates/notes/domain.mjs`) |
| Small, bounded settings or document state, custom reducer logic | Declarative ES Module via `defineReducer` (`chronolog/reducer`) |
| Multiple independent SQL databases or zero-trust cross-page SQL `JOIN`s | Bind multiple topics to `{ module: 'chronolog/sql' }`; join across separately encrypted local pages with `queryFederatedSql` |
| Custom governance, cross-topic invariants, or history admission | Configure `$admission` (`attestedAdmission`, `multisigAdmission`, `openAdmission`, or `createAdmission({ authorize, verify, admit })`) |
| Irreversible rule locks or frozen/append-only JSON subtrees | Kernel-enforced `$seals` (`chronolog/seals` `monotonicSeals`, `session.seal()`) |
| Multi-participant tasks, claims, fan-in | Built-in collaboration reducer (`@tendriller/core/collaboration`) |
| Disposable presence, typing, telemetry | Ephemeral [signals](APPLICATION_SIGNALS.md) (governed by `$admission` signal policy) |

## Declare the interface and pin its meaning

Application routes are data, and the invoked program owns their behavior:

```js
const putNote = defineCommand({
  description: 'Store a note', topic: 'notes', command: 'putNote',
  input: { type: 'object', properties: { noteId: { type: 'string' }, text: { type: 'string' } }, required: ['noteId', 'text'] },
});
const notes = defineQuery({ description: 'Read notes', topic: 'notes', query: 'notes', input: { type: 'null' } });
```

The signed command carries `{ command: 'putNote', arguments: ... }`. Its pinned reducer validates it and applies the complete transition. Named queries carry `{ query: 'notes', arguments: null }` and execute in that same runtime at a captured revision. Keep SQL construction and read projection in pinned source; local `prepare` and `read` callbacks are not part of this contract. For simulation, `applicationCommand(putNote, input)` returns the exact update used by `session.command`.

The standard `chronolog/sql` component below also exposes a low-level SQL interface for tools and composition. Named application commands wrap that component inside pinned code, as the inventory template does; callers do not compile business commands into SQL independently.

## Controller authority and message delivery

`createLogGenesis({authority, outbox})` installs sealed, closed programs for controller endorsements and grant-authorized message delivery. `session.authority.endorse`, `session.authority.query`, and `session.outbox.send` remain the convenient interfaces; their canonical command/query envelopes execute inside those pinned programs. Policies live in binding configuration, and `authorityPolicyOf(genesis)` / `outboxPolicyOf(genesis)` validate the exact standard compositions for tools that inspect an origin.

The `authorityChronological` interpretation supplies the verified controller projection. Its command selection and history admission follow the same declared rules as the application. An authority that must keep evolving independently belongs in a separate source log. Code, configuration and runtime are sealed without freezing unrelated application imports. A custom admission program must compose these capabilities explicitly; the factory rejects conflicting helper options instead of replacing that program.

A fresh blueprint excludes controller governance. Authority-enabled pages therefore require a participant fork to preserve it, or a separate template page with explicitly configured new governance. Ordinary application templates retain their existing blueprint flow.

## Model 1: First-class declarative SQL (`chronolog/sql`) + crypto RLS

Bind any topic (or multiple topics) directly to the audited built-in `chronolog/sql` reducer — **zero custom JS reducer code required** — and optionally pair it with a private-group registry (`chronolog/groups` `privateGroups`) for per-row cryptographic confidentiality:

```js
const created = await createLogGenesis({
  creator: {
    publicKey: identity.publicKey,
    wrapKey: wrapKey.publicKey,
    administrator: true,
    publisher: true,
  },
  topics: {
    inventory: { module: 'chronolog/sql' },
    groups: { module: 'chronolog/groups', export: 'privateGroups' },
    analytics: { module: 'chronolog/sql', config: { allowUserDdl: false } },
  },
});
```

### Supported operations on `chronolog/sql`

Named standard programs use the same command/query envelopes as application programs. Use `session.command('inventory:migrate', arguments)` for administrator migrations; `exec` applies SQL under the writer's RLS policy. `setRls` and `setConfig` are administrator operations.

```js
await session.command('inventory:migrate', {
  statements: [
    'CREATE TABLE inventory (id TEXT PRIMARY KEY, units INTEGER NOT NULL CHECK (units >= 0), owner TEXT NOT NULL)',
    'CREATE TABLE bin_grants (grantee TEXT PRIMARY KEY NOT NULL)',
  ],
  policies: {
    inventory: {
      insert: 'NEW.owner = actor()',
      update: 'OLD.owner = actor() OR EXISTS (SELECT 1 FROM bin_grants WHERE grantee = actor())',
      delete: 'OLD.owner = actor()',
    },
  },
});
await session.command('inventory:exec', {
  preconditions: [{
    sql: 'SELECT units >= ? FROM inventory WHERE id = ?',
    params: [3, 'source'], code: 'insufficient_stock',
  }],
  statements: [
    { sql: 'UPDATE inventory SET units = units - ? WHERE id = ?', params: [3, 'source'] },
    { sql: 'UPDATE inventory SET units = units + ? WHERE id = ?', params: [3, 'destination'] },
  ],
  events: [{ topic: 'inventory.transferred', payload: { units: 3 } }],
});
const rows = await session.query('inventory:sql', {
  sql: 'SELECT * FROM inventory ORDER BY id', params: [], format: 'objects',
});
const schema = await session.query('inventory:schema', {});
```

An ordinary failed precondition, constraint, or RLS check rejects the operation and rolls back every update. A program may instead declare an explicit alternative such as recording a conflict; that is an accepted transition with its own outcome data. Writers may create and alter their own personal tables when `allowUserDdl` is enabled; `_rls_table_owners` enforces ownership. `tables`, `schema`, `audit`, and `conflicts` are named queries. Querying `conflicts` with an `opId` selects that operation's conflict records directly.

Captured views receive explicit invocations: `view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT * FROM inventory' } })`. Inside pinned composition code, import `sqlDatabaseComponent` for its explicit raw component ABI. The public `sqlDatabase` program uses named envelopes throughout.

For row confidentiality, seal a JSON value to a private group before writing and hydrate only the cells the reader can open:

```js
const { groupId } = await session.groups.create({ registry: 'groups', members: [alice, bob] });
const box = await session.groups.seal(groupId, { salary: 120000 }, { registry: 'groups' });
await session.command('inventory:exec', { statements: [
  { sql: 'INSERT INTO private_notes(id, group_id, body) VALUES (?, ?, ?)', params: ['n1', groupId, JSON.stringify(box)] },
] });
const result = await session.query('inventory:sql', { sql: 'SELECT * FROM private_notes', format: 'objects' });
const privateRows = await session.groups.unsealRows(result.value);
```

Enforce the encrypted cell's shape with `groupBoxPolicy` or `sealRecipientsPolicy` in the pinned SQL program. A reader without the relevant key sees `null` for that cell; ordinary columns remain readable.

### Atomic reviewed SQL proposals

Install the shared pinned coordinator alongside the workflow queue:

```js
import { sqlProposals, proposeSqlBranch, approveSqlProposal } from '@tendriller/kit/helpers/proposals';
const review = sqlProposals({ sqlTopic: 'db', workflowTopic: 'proposals' });
// Include review.imports and review.topics in the application's genesis.
const proposed = await proposeSqlBranch(session, {
  sqlTopic: 'db', title: 'Reconcile reviewed stock',
  mutate(branch) { branch.exec('UPDATE stock SET units = ? WHERE id = ?', [20, 'beans']); },
});
const result = await approveSqlProposal(session, { id: proposed.id });
```

`proposeSqlBranch` captures an isolated SQL diff and row preconditions. Approval submits the workflow transition and SQL application together, guarded by the workflow head read from one verified view. The pinned coordinator checks their signed ordering and exact reviewed payload. A partial M-of-N vote records approval without applying SQL; the final vote applies it. A SQL failure rejects the whole operation, including the workflow transition, unless the signed candidate selects `recordConflictOnRace: true` (the helper default). An accepted conflict has `conflictRecorded: true` and `applied: false`; acceptance alone never means that the proposed SQL ran.

To compose this with an existing application, pass `programModule` and `module` to `sqlProposals`. The inventory starter wraps its own pinned command program this way, retaining RLS, named commands, and its normal read projection. The coordinator adds the approval command and conflict review surface.

### Deterministic guarantees
Every SQLite invocation inside `TopicKernel` is 100% deterministic across browsers, Node, and Cloudflare Workers regardless of host OS or timezone:
- **Introspection:** **`actor()`**, **`op_id()`**, **`operation_id()`**, **`op_time()`**, **`tx_visibility()`**, **`chronolog_can(cap[, actor])`**, **`chronolog_topic(name)`**, **`chronolog_topic_last_op(name)`**, **`chronolog_op(op_id)`**, **`chronolog_author_last_op([actor])`**, and **`chronolog_topic_query(topic, input_json)`** plus read-only virtual tables `chronolog_tx` and `chronolog_topics` are bound by the host kernel. Receipt and last-operation lookups read canonical execution state committed alongside topics. `chronolog_history` is available only as a local top-level query diagnostic; reductions, assumptions and nested queries see an empty table. Store any history needed by future transitions or durable UI feeds explicitly in topic state.
- **`datetime('now')`** and **`'localtime'`** are pinned to the operation's UTC `authorTimestampMs`.
- **`random()` / `randomblob()`** are disabled.
- **One fuel budget:** genesis `limits.maxFuel` (filled with defaults when omitted) meters QuickJS, nested `ctx.query`, host bridges (per byte) and SQLite (VDBE ops and page reads) together; exhaustion rejects deterministically as `vm:fuel_exhausted`. QuickJS has a deterministic stack limit (`vm:stack_exhausted`). Consensus calls get a fresh runtime and no wall clock; the watchdog applies only to local reads (`local: true`).
- **Pure WASM:** modules are instrumented with injected fuel and a call-depth cap of 1024, must declare a memory maximum, have NaNs canonicalized, and are rejected (`vm:module_rejected`) when they use SIMD, threads or similar features.
- **3-mode authorizer:** `readonly` (pure queries), `user` (DML under RLS triggers + optional scoped DDL `{ createTable, alterTable, dropTable, indexOn, createView, dropView }`), and `admin` (full DDL/DML + `applyRls()`).

### Built-in FTS5 + `sqlite-vec` hybrid search (`chronolog-db`)

`sqlite-cas.wasm` ships with both **FTS5** (`CREATE VIRTUAL TABLE ... USING fts5(...)`) and **`sqlite-vec`** (`CREATE VIRTUAL TABLE ... USING vec0(embedding float[D])`) deterministically over 4 KiB Merkle-paged CAS. Use `docs/tutorial/shared/helpers/hybrid-memory.mjs` (or `--template knowledge`) for turnkey local-first encrypted AI memory with deterministic offline feature-hashing embeddings (`embedTextLocal`), pluggable agent-supplied embeddings (`upsertEmbedding`), and Reciprocal Rank Fusion (RRF) combining lexical BM25 + vector nearest neighbors.

## Model 2: Declarative ES Module reducers (`defineReducer`, `ctx.can`, `ctx.reject`)

When you want domain-specific reducer logic, use **`defineReducer` (`chronolog/reducer`)** for automatic JSON-schema input validation, capability/scope checks, `ctx.reject(code, detail)` (distinguished cleanly from unexpected `reducer:crash`), and auto-generated `describe()` schemas for MCP and CLI tools:

```js
export const NOTES_REDUCER_SOURCE = `
import { defineReducer } from 'chronolog/reducer';

export default defineReducer({
  initialState: { notes: {} },
  commands: {
    putNote: {
      requiredCapability: 'writer',
      input: {
        type: 'object',
        required: ['noteId', 'text'],
        properties: { noteId: { type: 'string' }, text: { type: 'string' } },
        additionalProperties: false,
      },
      run(state, input, tx, ctx) {
        if (!input.text.trim()) ctx.reject('empty_note', 'Note text is required');
        return {
          state: {
            notes: {
              ...state.notes,
              [input.noteId]: { id: input.noteId, text: input.text, author: tx.author, at: tx.authorTimestampMs },
            },
          },
          events: [{ topic: 'note.changed', payload: { noteId: input.noteId } }],
        };
      },
    },
    deleteNote: {
      requiredCapability: 'writer',
      input: { type: 'object', properties: { noteId: { type: 'string' } }, required: ['noteId'] },
      run(state, input) {
        const notes = { ...state.notes };
        delete notes[input.noteId];
        return { state: { notes }, events: [{ topic: 'note.changed', payload: { noteId: input.noteId } }] };
      },
    },
  },
  queries: {
    notes: { input: { type: 'null' }, run: state => Object.values(state?.notes || {}).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) },
  },
});
`;
```

The example copies the whole collection (`{ ...state.notes }`) on every op. That is fine for small, bounded state, not for a collection that grows; see the next section.

### Growing collections belong in `chronolog:sqlite`

A topic's state crosses the QuickJS boundary and contributes to the state digest on every operation. Copying an ever-growing JSON collection therefore increases both write and replay work. Keep growing collections in SQLite tables: topic state then holds an explicit `cas:sha256-...` database root, and a write changes only the Merkle pages it touches.

```js
import { withDb } from 'chronolog/sqlite-helpers';

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    if (tx.payload?.command !== 'putNote') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    const dbRoot = withDb(state?.dbRoot ?? null, db => {
      if (!state?.dbRoot) db.exec('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, text TEXT NOT NULL, author TEXT NOT NULL, author_ts INTEGER NOT NULL)', [], { mode: 'admin' });
      db.exec('INSERT OR REPLACE INTO notes VALUES (?, ?, ?, ?)', [input.noteId, input.text, tx.author, String(tx.authorTimestampMs)], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { dbRoot }, events: [{ topic: 'note.put', payload: input }] };
  },
  // One page, newest first by a keyset cursor (author time, then id): never the whole table.
  query(state, request) {
    if (request?.query !== 'notes') throw Error('unknown_query');
    const input = request.arguments;
    if (!state?.dbRoot) return [];
    const limit = Math.min(Number.isSafeInteger(input?.limit) ? input.limit : 200, 500);
    const before = input?.before;
    const where = before ? ' WHERE author_ts < ? OR (author_ts = ? AND id < ?)' : '';
    const params = before ? [Number(before.authorTimestampMs), Number(before.authorTimestampMs), before.id] : [];
    return withDb(state.dbRoot, db => db.query('SELECT id, text, author, author_ts FROM notes' + where + ' ORDER BY author_ts DESC, id DESC LIMIT ' + limit, params).rows.reverse());
  },
};
```

Bound reads too. Arguments and results are finite JSON values with explicit traversal and byte budgets; event payloads have a separate, smaller budget. A query should return a page with a keyset cursor and a separate count. Index the order columns (`CREATE INDEX IF NOT EXISTS notes_by_time ON notes (author_ts, id)`). The notes template reads pages from one coherent view, and its list grows with “Show older notes.”

A page using it sets `executionProfile: 'chronolog-v2-sqlite'` in its setup and passes `sqliteWasmUrl` (from `@chronolog/peer-session/sqlite-cas.wasm`) to `servePageWorker`; see `templates/notes/`.

A session loads SQLite when a pinned local program or an independently replayed source declares that builtin. The loader is shared and cached: merely opening a session does not load it. The page's Git source repository (`chronolog/source`, itself SQL-backed) is bound by its first write (`createSourceRepo(session).init()`, `tendril source init`). Pages that keep source, send through the pinned outbox, or verify those source programs provide `sqliteWasmUrl` to the browser owner.

Custom SQL reducers can also import `{ openDb } from 'chronolog:sqlite'` and `{ applyRls, groupBoxPolicy, sealRecipientsPolicy, getOwnedTables, recordTableOwners } from 'chronolog/rls'` directly (or use `defineSqlReducer` from `chronolog/sqlite-helpers`), and verify signatures inside reducers via `chronolog:crypto` (`crypto@4`: SHA-256, HMAC-SHA256, ML-DSA-65, and P-256 `verifyP256(pub, msg, sig, 'der' | 'compact')` for WebAuthn). Pack reducers and npm dependencies deterministically into `chronolog-pkg/v1` packages with `@chronolog/pack` (`tendril reducers publish <spec> <file> --pack`).

## Model 3: Unified `$admission`, kernel-enforced `$seals`, & `session.simulate()`

Neither Chronolog nor Tendriller forces a single governance model. `TopicKernel` automatically runs fail-closed `$admission.authorize(state, tx, ctx)` before every topic reducer (local reducers can only monotonically tighten), optional cross-topic `$admission.verify(before, after, tx, ctx)` post-conditions, and kernel-enforced `$seals` before every commit:

- **`attestedAdmission`** (default for Tendriller pages): host-attested device admission + on-log `groupPolicy` + admin role management + M-of-N social recovery.
- **`multisigAdmission`**: M-of-N threshold quorum governance (`{ threshold, signers, members, proposals }`) with zero host attestation (`admission: null`).
- **`openAdmission`**: open public writers/readers with moderation (`blockAuthor`, `vouchAuthor`, `setAntiSpam`) and administrator governance over `$reducers` and `$publications` (`admission: null`).
- **`createAdmission({ base, authorize, verify, admit, query })`** / **`defineAdmission(model)`**: custom admission (an overlay `authorize` can only tighten its base), cross-topic invariant verification, and history admission policies (`open` default, `signed-frontier`, `threshold-quorum`, `member-quorum { threshold, scope? }`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`).
- **Membership checks (`ctx.can`)**: reducers call `ctx.can('writer')`, `ctx.can('administrator', pk)` or `ctx.can('scope:drafts:write', tx.author)`; SQL calls `chronolog_can(...)`.
- **Kernel-enforced `$seals` (`chronolog/seals` `monotonicSeals`)**: irreversibly pin resolved `$reducers` CAS hashes (+ transitive imports) for individual topics (`reducers[topic] = true`) and lock JSON subtrees as `frozen` or `append-only` (`paths[topic][dotPath]`) — e.g. freezing `$admission.schedule` while keeping `$admission.members` mutable. Sealing a reducer freezes its whole import map; upgrade unsealed topics with direct `cas:` refs in `$reducers.topics`. On private logs `$seals.paths` names only `$*` topics; application path seals live in the encrypted `chronolog.seals.<group>` topic (`session.privateSeals(group)`).
  ```js
  await session.seal({ reducers: ['inventory'], paths: [{ topic: '$admission', path: 'schedule', mode: 'frozen' }] });
  ```
- **Per-topic trusted-authority upgrades (`$builders.topicPolicies` + `attestedReducers`)**: for the middle ground between admin-mutable and permanently frozen, configure `builders.topicPolicies` on `$builders` (or run `tendril builders set-topic-policy <topic|*> '<json>' --operation ID`). Any listed topic (or `'*'`) defaults to `allowAdminBypass: false`, requiring valid ML-DSA-65 build (and optional audit) claims from that topic's `authorities` even when an administrator submits the upgrade, and blocking deletion (`protected_topic_cannot_delete`). Seal `$reducers` and path-seal `$builders.topicPolicies` (`'append-only'` or `'frozen'`) in `$seals` so not even log administrators can remove the authority requirement while still deciding when to apply signed upgrades.
- **Pre-flight dry runs (`session.simulate`)**: `await session.simulate({ updates })` returns `{ ok, outcome, rejectionCode, rejectionDetail?, events, changedTopics, stateRoot }` against live state without signing or writing to the log. Run it before a destructive command (`tendril simulate` on the CLI).

Home declares `homeGovernance` alongside its domain bindings. Browser and CLI initialization compile the selected controller policy, self-authorized outbox, and Home admission guards into one genesis. The admission program composes the standard pinned programs and imports them by immutable references; its closed binding is sealed alongside `$authority` and `$outbox`. Generic helpers reject a custom admission program combined with implicit governance. Stewardship limits membership, application writes, and messaging. Explicitly appointing the same key as a controller grants governance endorsement power without granting writer or administrator privileges; the outer authority wrapper ensures its accepted endorsements match the pinned interpretation. Home's private `homeAccess` component exposes the same named `prepare`, `activate`, `abort`, `entry`, and `list` contract through its friendly command/query aliases; descriptor versions use stable logical effect identity so a retry cannot strand a prepared bridge.

## Pinned interpretation, fast-path modes and portable blueprints

Pages may choose a pinned interpretation with `createPageGenesis({ privateLog: false, interpretation: { module, export, mode, primary, config }, imports })`; `openPageGenesis`, agent initialization, and browser configuration pass the same contract through. Three algebraic modes share the same `TopicKernel`:
- **`mode: 'order-key'`** (default for `chronological`): pure per-fact `orderKey(fact, ctx)` returns a canonical sort-key tuple (or `null` to omit), cached O(1) per `opId` with incremental insertion, suffix-only rewinds, and checkpoint folding. Setting `primary: 'authorTimestampMs'` prepends `fact.authorTimestampMs` and qualifies for `stability: 'prefix'`.
- **`mode: 'append-only'`** (built-in `chronolog/interpretation:settlementOrder` or custom `orderBatch(facts, ctx)`): height-monotonic SMR batch ordering where each settled height strictly appends after earlier heights with zero settled rewinds, O(1) incremental batching, checkpoint folding, and `stability: 'prefix'`.
- **`mode: 'derive'`**: general full-cut retrospective interpreter (`stability: 'membership'`).

Its code, named export, mode, configuration, and genesis import bindings are part of the page's identity. On private pages, the interpreter receives only facts for its authorized application scope. Its context remains isolated from other private groups and from public control; blind hosts execute the public control view without learning private application history.

`exportPageBlueprint(session)` captures public application code, the interpreter's complete static dependency graph, runtime manifest, execution limits, and optional empty SQL schema/RLS at one verified revision. The v2 format retains canonical CAS nodes, including reached standard modules and package dependencies. It carries no application rows, signed operations, admission roster, or encryption keys. A page with hidden program bindings refuses export by default. Choose **Include private source and configuration** in the Forks and branches panel, pass `includePrivatePrograms: true` to the SDK, or use CLI `--include-private-programs` to intentionally share those programs. Source and configuration can themselves contain secrets; review the resulting file before sharing it. Import preserves the original public/private placement of code, bindings, and imports. An imported blueprint creates a fresh log with a new creator and keys while preserving the pinned program bindings. An interpreter and current application that bind the same alias to different code must first use separately packaged dependencies; the exporter reports that conflict instead of choosing one version.

Browser-first creation and `createGenesisFromBlueprint` use the same `preparePageBlueprint` compiler and canonical command envelopes for schema initialization. Unsupported runtime manifests, missing dependencies, altered CAS bytes, and custom private interpreters fail explicitly. The host retains the complete validated blueprint in the new page configuration. Independently scoped groups and state-bound private seals require a participant fork or a separately governed template; blueprint export refuses to flatten their policies.

## Guarded operations & reactive views

The default local-first interpretation orders by `(signed authorTimestampMs, author, opId)`; other interpretations pin their own selection and ordering rules. A new exact input cut can revise later SQL outcomes, balances, or schema. Always render from coherent snapshots (`createLiveView` / `session.query`) and keep local drafts separate (`createViewStore`).

For optimistic concurrency, `createGuardedTx(session, options)` records what a command read and submits the operation with those assumptions: `readRow` / `readSql` / `readQuery` capture `row_matches` / `based_on_row` assumptions, `requireTopicUnchanged(topic)`, `requireOwnHistory()` and `requireOp(opId, kind)` add explicit ones, and `addSqlPrecondition` / `addSqlPostcondition` attach SQL checks. When a late earlier operation invalidates an assumption, the guarded operation rejects without committing mutations, or accepts an explicit conflict-recording alternative with `onFailed: 'record_conflict'`. Every replica evaluates the same chosen alternative.

## Optional partition-scoped settlement and external effects

Pages remain eventually consistent unless their creator explicitly supplies one or more disjoint
`consensus` contracts at genesis (`--consensus <json>`) or activates them monotonically
after genesis via `session.admission.activateConsensus(seed)` (write-once per scope in `$admission`;
cannot overlap, downgrade, or be removed once active). Scopes can cover `'public'`, `'log'`, a
public topic partition (`{ kind: 'topics', topics: ['ledger', 'effects'] }` with kernel-enforced
read/write isolation so open topics like `notes` keep collaborating freely), or an encrypted key
group on a private log (`{ kind: 'group', group }`). It does not create another application owner
or another history. Local saves and ordinary views do not wait for settlement.

Use **`$admission.schedule`** when you only want periodic author-time checkpoints
(`signed-frontier`, `member-quorum`, `optimistic-challenge`, etc.). Use **`consensus` +
`executionEnvironment: 'on-log'`** when you need continuous input settlement (via a
Raft/BFT driver or quorum certificates), `session.settledReadView({ partition })`, or prefix-stable
irreversible external effects (`effectReleaseProgram` + `createSessionEffects(session, { scope })` +
`createEffectDispatcher` from `@tendriller/core/collaboration/effects`).

```js
// 1. Sealed external effect release (works with privateLog: true, privateReducers: true):
import { effectReleaseProgram, createSessionEffects, createEffectDispatcher } from '@tendriller/core/collaboration/effects';
const fx = effectReleaseProgram({
  format: 'chronolog-effect-program/v1',
  source: { topic: 'orders', query: 'approvedPayout' },
  capability: 'administrator',
  destinations: ['provider'],
});
// Pass { ...fx, executionEnvironment: 'on-log', consensus } to createPageGenesis / domain.mjs.
// At runtime, read only after prefix-stable settlement:
const settled = await session.settledReadView();
if (settled.kind === 'settled') {
  try {
    if (settled.capture.stability === 'prefix') {
      const check = await createSessionEffects(session).release(effectId);
      if (check.kind === 'released') await dispatcher.execute({ release: check.release });
    }
  } finally {
    await settled.capture.close();
  }
}

// 2. Post-genesis consensus activation (monotonic, write-once in $admission):
await (await session.admission.activateConsensus({
  partition: 'log',
  members: [validatorA, validatorB, validatorC],
  threshold: 2,
})).materialized();

// 3. Replayable query witness & multi-owner ApplicationSpace:
// const witness = await session.createWitness({ queries: [{ topic: 'orders', input: { sql: 'SELECT ...' } }] });
// await verifyExecutionWitness(witness, { genesis: session.genesisBytes, queries });
// const space = defineApplicationSpace({ directory: ..., owners: { orders, billing } });
```

A settled input set alone does not make arbitrary retrospective application meaning
irreversible. External effects use a normal pinned release command and then the
source's qualified settled view. The optional effects helper requires immutable
`executionEnvironment: 'on-log'`, its sealed program and runtime (which `createPageGenesis`
keeps in public genesis automatically even when `privateReducers: true`), a reviewed payload,
and the accepted release operation. That genesis restriction permanently prevents
foreign observations or key-exposure context from changing a settled old command.
Dependency-capable logs remain supported and report membership settlement only.
A custom interpreter that can reinterpret an old effect remains unsupported for
this release mode. Provider receipt lookup and a durable duplicate key are still
necessary after process or network loss.

Blueprints carry the current consensus verifier, configuration and complete public
code closure, while leaving its certificates and past decisions behind. A standard
quorum policy can initialize a fresh owner at epoch zero; old signatures bind the
old log and cannot settle the new one. Pass an explicit `consensus` override when
choosing a new committee. A custom verifier may encode assumptions about its old
owner or epoch, so importing it requires an explicit new-owner policy (or use a
participant fork to preserve the original governance).

Blueprints also preserve the immutable execution environment and portable public
program/runtime seals. They refuse state-dependent or control-governance seals
that an empty new owner cannot reproduce; use a participant fork or an explicitly
governed template for those cases.
