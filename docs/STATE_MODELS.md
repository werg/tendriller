# State models: `chronolog/sql`, `defineReducer`, `$seals`, key groups & `$admission`

In Chronolog, every Tendriller application is a single global deterministic reducer whose state is a map of topics. One topic (`$reducers`) maps each topic name to a hash-pinned QuickJS-NG ES Module (`cas:sha256-...`) or pure WASM module stored in a Merkle-DAG Content-Addressed Store (CAS).

Every browser tab, Node 22.15+ agent, and opt-in Hosted MCP Worker (host-trusted: the server holds that grant's wrap key, so a host operator could unwrap it) runs the exact same unified QuickJS-NG + `sqlite-cas.wasm` runtime directly from `$reducers` with deep-frozen inputs (`state`, `tx`, `ctx.config`, `ctx.topic()`), `ctx.can()`, `ctx.reject()`, `chronolog:crypto` (`crypto@2`: SHA-256, HMAC-SHA256, Ed25519, WebAuthn P-256), and pre-flight `session.simulate()`.

| Requirement | Start with |
| --- | --- |
| Relational tables, FTS5 full-text search, `sqlite-vec` vectors, atomic preconditions + rollback, write RLS, row stamping & audit logs, zero-copy branching (`forkSql`) | Built-in `chronolog/sql` standard reducer (`templates/inventory/domain.mjs`) + `shared/helpers/proposals.mjs` |
| Topic-level confidentiality inside a shared private log | A declared key group (`tendril.json` `"groups": { "journal": { "members": ["owner"], "topics": ["journal"] } }`, members by person and role); the app keeps using the plain topic name ([Declared key groups](MEMBERSHIP.md#declared-key-groups-by-person-and-role)) |
| Fine-grained row/project encryption inside a shared private log | Private groups (`chronolog/groups` `privateGroups`, `session.groups.seal`/`unsealRows`) + `chronolog/rls` (`groupBoxPolicy`, `sealRecipientsPolicy`) or `session.sealFor()`/`unseal()` |
| Local-first encrypted AI memory & hybrid search (FTS5 BM25 + `sqlite-vec` k-NN + RRF) | Built-in `chronolog/sql` + `shared/helpers/hybrid-memory.mjs` (`templates/knowledge/domain.mjs`) |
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

## Model 1: First-class declarative SQL (`chronolog/sql`) + crypto RLS

Bind any topic (or multiple topics) directly to the audited built-in `chronolog/sql` reducer — **zero custom JS reducer code required** — and optionally pair it with a private-group registry (`chronolog/groups` `privateGroups`) for per-row cryptographic confidentiality:

```js
const created = await createLogGenesis({
  creator: {
    publicKey: identity.publicKey,
    wrapKey: wrapKey.publicKey,
    pqWrapKey: pqWrapKey?.publicKey,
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

1. **`action: 'migrate'`** (administrator only): run DDL statements in `mode: 'admin'` and optionally install Postgres-style write RLS triggers atomically (including `groupBoxPolicy` / `sealRecipientsPolicy` from `chronolog/rls` in custom SQL reducers, or SQL expressions using `actor()`, `chronolog_can()`, and `chronolog_topic_query()`):
   ```js
   await session.submit({
     updates: [{
       topic: 'inventory',
       input: {
         action: 'migrate',
         statements: [
           'CREATE TABLE IF NOT EXISTS inventory (id TEXT PRIMARY KEY, units INTEGER NOT NULL CHECK (units >= 0), owner TEXT NOT NULL)',
           'CREATE TABLE IF NOT EXISTS bin_grants (grantee TEXT PRIMARY KEY NOT NULL)',
         ],
         policies: {
           inventory: {
             insert: 'NEW.owner = actor()',
             update: 'OLD.owner = actor() OR EXISTS (SELECT 1 FROM bin_grants WHERE grantee = actor())',
             delete: 'OLD.owner = actor()',
           },
         },
       },
     }],
   });
   ```
2. **`action: 'exec'`** (default when `action` is omitted; any authorized writer): run declarative SQL statements with optional atomic **preconditions**. If any precondition, constraint, or RLS trigger fails, the entire transaction rolls back atomically:
   ```js
   await session.submit({
     updates: [{
       topic: 'inventory',
       input: {
         preconditions: [{
           sql: 'SELECT units >= ? FROM inventory WHERE id = ?',
           params: [3, 'source'],
           code: 'insufficient_stock',
         }],
         statements: [
           { sql: 'UPDATE inventory SET units = units - ? WHERE id = ?', params: [3, 'source'] },
           { sql: 'UPDATE inventory SET units = units + ? WHERE id = ?', params: [3, 'destination'] },
         ],
         events: [{ topic: 'inventory.transferred', payload: { units: 3 } }],
       },
     }],
   });
   ```
   Non-admin writers can also run `CREATE TABLE` / `CREATE INDEX` / `ALTER TABLE` / `DROP TABLE` on their own personal tables (when `allowUserDdl !== false`) — table ownership is enforced automatically via `_rls_table_owners`.
3. **`action: 'setRls'`** / **`action: 'setConfig'`** (administrator only): update RLS policies or toggle `allowUserDdl`.
4. **Queries & private-group hydration:** `view.query('inventory', { sql: 'SELECT * FROM inventory ORDER BY id', params: [], format: 'objects' })`, `{ kind: 'tables' }`, or `{ kind: 'schema' }`. When rows contain `chronolog-group-box/v1` or `chronolog-sealed/v1` columns, call `await session.groups.unsealRows(result)` to decrypt authorized cells (returning `null` for groups this device does not hold while leaving plain text untouched).

   Per-row privacy end to end:
   ```js
   const { groupId } = await session.groups.create({ registry: 'groups', members: [alice, bob] });
   const box = await session.groups.seal(groupId, { salary: 120000 }, { registry: 'groups' });
   await session.submit({ updates: [{ topic: 'inventory', input: { statements: [
     { sql: 'INSERT INTO private_notes (id, group_id, body) VALUES (?, ?, ?)', params: ['n1', groupId, JSON.stringify(box)] },
   ] } }] });
   const rows = await session.groups.unsealRows(await session.query('inventory', { sql: 'SELECT * FROM private_notes', format: 'objects' }));
   ```
   Enforce the shape at write time with `applyRls(db, { private_notes: { insert: groupBoxPolicy('body', 'group_id', 'groups') } })` in a custom SQL reducer.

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
      run(state, input) {
        const notes = { ...state.notes };
        delete notes[input.noteId];
        return { state: { notes }, events: [{ topic: 'note.changed', payload: { noteId: input.noteId } }] };
      },
    },
  },
  queries: {
    default: (state) => Object.values(state?.notes || {}).sort((a, b) => a.id.localeCompare(b.id)),
  },
});
`;
```

The example copies the whole collection (`{ ...state.notes }`) on every op. That is fine for small, bounded state, not for a collection that grows; see the next section.

### Growing collections belong in `chronolog:sqlite`

A topic's state crosses the QuickJS VM boundary whole on every operation and is re-hashed per op. A JSON reducer that copies a collection therefore costs O(collection) per op, and so does replay on a new device: the old JSON notes template went from 33 ms to 74 ms per op between 100 and 1,000 notes. An operation ordered before ones already applied (a peer's older timestamp, an offline device syncing, a skewed clock) replays every later operation, so with megabytes of JSON state each late operation costs that many full-state passes: measured natively, a 12 MB state took 0.1 s per in-order append but 0.4 s to 6 s per out-of-order one (8 appends, each earlier than the last), and a browser is slower still. Keep a growing collection in a SQLite table instead. The topic state is then only `{ dbRoot }`, a hash of the 4 KiB Merkle-paged database, and each op touches only the pages it changes. The notes template does this and stays at about 35–40 ms per op:

```js
import { withDb } from 'chronolog/sqlite-helpers';

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const input = tx.payload;
    const dbRoot = withDb(state?.dbRoot ?? null, db => {
      if (!state?.dbRoot) db.exec('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, text TEXT NOT NULL, author TEXT NOT NULL, author_ts INTEGER NOT NULL)', [], { mode: 'admin' });
      db.exec('INSERT OR REPLACE INTO notes VALUES (?, ?, ?, ?)', [input.noteId, input.text, tx.author, String(tx.authorTimestampMs)], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { dbRoot }, events: [{ topic: 'note.put', payload: input }] };
  },
  // One page, newest first by a keyset cursor (author time, then id): never the whole table.
  query(state, input) {
    if (!state?.dbRoot) return [];
    const limit = Math.min(Number.isSafeInteger(input?.limit) ? input.limit : 200, 500);
    const before = input?.before;
    const where = before ? ' WHERE author_ts < ? OR (author_ts = ? AND id < ?)' : '';
    const params = before ? [Number(before.authorTimestampMs), Number(before.authorTimestampMs), before.id] : [];
    return withDb(state.dbRoot, db => db.query('SELECT id, text, author, author_ts FROM notes' + where + ' ORDER BY author_ts DESC, id DESC LIMIT ' + limit, params).rows.reverse());
  },
};
```

Bound reads too. A query result crosses the VM boundary as one value of at most 16,384 JSON nodes, so a query that returns the whole collection fails once it grows past a few thousand rows (the full notes list broke at about 2,340 notes). Return a page with a keyset cursor (index the order columns: `CREATE INDEX IF NOT EXISTS notes_by_time ON notes (author_ts, id)`) and a separate count. The notes template's `readNotes(view, { limit })` reads the newest `limit` notes page by page from one coherent view, and its list grows with "Show older notes".

A page using it sets `executionProfile: 'chronolog-v2-sqlite'` in its setup and passes `sqliteWasmUrl` (from `@chronolog/peer-session/sqlite-cas.wasm`) to `servePageWorker`; see `templates/notes/`.

A page needs SQLite only when one of its topics binds a SQLite reducer. Genesis binds none by default: the page's Git source repository (`chronolog/source`, itself SQL-backed) is bound by its first write (`createSourceRepo(session).init()`, `tendril source init`). From then on every replica of that page loads `sqlite-cas.wasm`, so a page that keeps source passes `sqliteWasmUrl` like any other SQL page.

Custom SQL reducers can also import `{ openDb } from 'chronolog:sqlite'` and `{ applyRls, groupBoxPolicy, sealRecipientsPolicy, getOwnedTables, recordTableOwners } from 'chronolog/rls'` directly (or use `defineSqlReducer` from `chronolog/sqlite-helpers`), and verify signatures inside reducers via `chronolog:crypto` (`crypto@2`: SHA-256, HMAC-SHA256, Ed25519, and P-256 `verifyP256(pub, msg, sig, 'der' | 'compact')` for WebAuthn). Pack reducers and npm dependencies deterministically into `chronolog-pkg/v1` packages with `@chronolog/pack` (`tendril reducers publish <spec> <file> --pack`).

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
- **Per-topic trusted-authority upgrades (`$builders.topicPolicies` + `attestedReducers`)**: for the middle ground between admin-mutable and permanently frozen, configure `builders.topicPolicies` on `$builders` (or run `tendril builders set-topic-policy <topic|*> '<json>' --operation ID`). Any listed topic (or `'*'`) defaults to `allowAdminBypass: false`, requiring valid Ed25519 build (and optional audit) claims from that topic's `authorities` even when an administrator submits the upgrade, and blocking deletion (`protected_topic_cannot_delete`). Seal `$reducers` and path-seal `$builders.topicPolicies` (`'append-only'` or `'frozen'`) in `$seals` so not even log administrators can remove the authority requirement while still deciding when to apply signed upgrades.
- **Pre-flight dry runs (`session.simulate`)**: `await session.simulate({ updates })` returns `{ ok, outcome, rejectionCode, rejectionDetail?, events, changedTopics, stateRoot }` against live state without signing or writing to the log. Run it before a destructive command (`tendril simulate` on the CLI).

## Guarded operations & reactive views

Canonical order is solely `(signed authorTimestampMs, author, opId)`. A late earlier operation can revise later SQL outcomes, balances, or schema. Always render from coherent snapshots (`createLiveView` / `session.query`) and keep local drafts separate (`createViewStore`).

For optimistic concurrency, `createGuardedTx(session, options)` records what a command read and submits the operation with those assumptions: `readRow` / `readSql` / `readQuery` capture `row_matches` / `based_on_row` assumptions, `requireTopicUnchanged(topic)`, `requireOwnHistory()` and `requireOp(opId, kind)` add explicit ones, and `addSqlPrecondition` / `addSqlPostcondition` attach SQL checks. When a late earlier operation invalidates an assumption, the guarded op is rejected (or records a conflict with `onFailed: 'record_conflict'`) on every replica, instead of silently applying to changed data.
