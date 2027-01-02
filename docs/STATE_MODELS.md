# State models: `chronolog/sql`, `defineReducer`, key groups & roles

In Chronolog, deterministic topic programs fold a log's signed facts: on the device as soon as a write is stored, in the authored order `(authorTime, factId)` every replica computes for itself. Each topic is bound on-log (a `bind` register in the log's authority, written by a holder of `bind`) to a hash-pinned QuickJS-NG ES Module (`cas:sha256-...`) or pure WASM module stored in a Merkle-DAG Content-Addressed Store (CAS).

Every browser tab, `tendril` agent, and opt-in Hosted MCP Worker (host-trusted: the server holds that grant's wrap key, so a host operator could unwrap it) runs the exact same unified QuickJS-NG + `sqlite-cas.wasm` runtime directly from the topic bindings on the page's log with deep-frozen inputs (`state`, `tx`, `ctx.config`, `ctx.topic()`), `ctx.can()`, `ctx.reject()`, `chronolog:crypto` (`crypto@4`: SHA-256, HMAC-SHA256, ML-DSA-65, WebAuthn P-256), and pre-flight `session.simulate()`.

| Requirement | Start with |
| --- | --- |
| Relational tables, FTS5 full-text search, `sqlite-vec` vectors, atomic preconditions + rollback, write RLS, row stamping & audit logs and [SQL branches](#review-a-sql-change) | Pinned inventory program composing `chronolog/sql` (`templates/inventory/program.ts`) + `shared/helpers/proposals.ts`; see the [template catalog](https://cookbooks.tendriller.dev/) for optional examples |
| Topic-level confidentiality inside a shared private log | A declared key group (`tendril.json` `"groups": { "journal": { "members": ["owner"] } }`, members by person and role); it holds the topic `journal` and all below it ([Declared key groups](MEMBERSHIP.md#key-groups--declared-groups)) |
| Fine-grained row/project encryption inside a shared private log | Not on the page log yet (private groups: `chronolog/groups` `privateGroups`, `session.groups.seal`/`unsealRows`, `chronolog/rls` `groupBoxPolicy`, `sealRecipientsPolicy`). Declare a key group per audience instead (the row above) |
| Local-first encrypted AI memory & hybrid search (FTS5 BM25 + `sqlite-vec` k-NN + RRF) | Built-in `chronolog/sql` + `shared/helpers/hybrid-memory.ts` |
| Collaborative prose/code co-editing, Kanban ordering, maps, sets, counters | Built-in `chronolog/text` (`collaborativeText`) and `chronolog/crdt` (`lwwMap`, `orSet`, `pnCounter`, `orderedList`) |
| Double-entry accounting, expiring holds & offline agent spending quotas (Escrow CRDTs) | Built-in `chronolog/accounts` (`doubleEntryAccounts`) |
| State machines, separation of duties, M-of-N approvals & AI Data PR queues | Built-in `chronolog/workflow` (`stateMachine`) + `shared/helpers/proposals.ts` |
| Content-addressed virtual filesystem with non-destructive conflict forks | Built-in `chronolog/vfs` (per-path `conflict-fork`, `strict-cas`, `append-only` or `lww` concurrency) over demand-paged CAS blobs; `createVfsBridge` (`@tendriller/kit`) to admit workspace writers |
| Independent copies of a page, with its current data or clean | `@tendriller/core/log-forks`, `@tendriller/kit/helpers/forks-view`, and [Copy a page](PAGE_FORKS.md) |
| Collections that grow (notes, messages, items, rows) with custom reducer logic | ES Module reducer over `chronolog:sqlite` (`withDb` from `chronolog/sqlite-helpers`), topic state only `{ dbRoot }` (`templates/notes/domain.ts`) |
| Small, bounded settings or document state, custom reducer logic | Declarative ES Module via `defineReducer` (`chronolog/reducer`) |
| Multiple independent SQL databases or a join across pages | Bind multiple topics to `{ module: 'chronolog/sql' }`; to use another page's data, bring it in as a view or relation import at a settled position |
| Governance and cross-topic invariants | The log's roles (`ctx.can`, owners and admins hold `bind`), invites, approvals and the optional M-of-N quorum ([Membership](MEMBERSHIP.md)); a reducer enforces its own invariants. Custom admission programs and history admission schedules are not on the page log yet |
| Irreversible rule locks or frozen/append-only JSON subtrees | Frozen or append-only subtrees: none on the page log. A rule lock: only a protected repository's program binding and an effects program (`bindLogEffects`) are sealed, until an owner of the page ends the rule ([protected merges](PROTECTED_MERGES.md)). Otherwise pin a rule by binding its topic to a module by content address (`tendril reducers inspect` shows the program hash and sealed actions); only a holder of `bind` changes it |
| Multi-participant tasks, claims, fan-in | An ordinary reducer on the page log that records `tx.author` and `tx.opId` ([Multi-participant composition](MULTIPARTICIPANT.md)) |
| Disposable presence, typing, telemetry | Ephemeral [signals](APPLICATION_SIGNALS.md) (relayed by the page's log service to the log's readers) |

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

## Access governance

Who may do what on a page is the log's roles and capabilities, held as facts on its authority (see [Membership](MEMBERSHIP.md)); a reducer reads them with `ctx.can`. Who decides what, and with whom, is the log's rules, each at a place (`app.rules()`, `app.whoDecides(word, at)`). An organization can require M of N approver accounts for access changes with `governance.setQuorum` (`session/log-governance.ts`): a held change becomes a proposal until enough approvers agree to it.

The controller-endorsement program (`createLogGenesis({authority})`, `session.authority.endorse`, `authorityPolicyOf`) is not on the page log, and neither is the Home controller panel built on it. Messages between domains and logs go by a program's `outbox` ([between domains and logs](INFORMATION_SHARING.md#between-domains-and-logs)).

## Model 1: First-class declarative SQL (`chronolog/sql`) + crypto RLS

Bind any topic (or multiple topics) directly to the audited built-in `chronolog/sql` reducer — **zero custom JS reducer code required**. Declare the bindings in the page's `domain.mjs`; `tendril page init` (or the page owner's first open) binds each topic on the page's log, and a holder of `bind` can change a binding later (`tendril reducers publish`):

```js
export const imports = Object.freeze({});
export const topics = Object.freeze({
  inventory: Object.freeze({ module: 'chronolog/sql' }),
  analytics: Object.freeze({ module: 'chronolog/sql' }),
});
```

A page log binding names a module, its export and imports. It can also
carry configuration and initial state. For an existing SQL topic, check
the current settings and use the administrator command `setConfig` to
change `allowUserDdl`. A changed initial state does not reset a live topic.

### Review a SQL change

A direct Chronolog `LogApplicationSession` or connected owner client can
open a local SQL branch on a topic importing `chronolog/sql` and supporting
its envelopes. Inspect the interface before assuming a scoped client
exposes this method. If the binding lacks the import, expect
`SQL_BRANCH_UNSUPPORTED`. Do not replace the page's program to bypass
a restriction.

```js
// app is a direct online session and inventory is an existing SQL topic.
await app.caughtUp();
const branch = await app.forkSql('inventory');
try {
  await branch.exec('UPDATE inventory SET units = ? WHERE id = ?', [20, 'beans']);
  const proposal = await branch.toProposal({ withRowGuards: true });
  console.log(proposal);
} finally {
  branch.close();
}
```

This example leaves the log unchanged. For an authorized direct merge,
keep the reviewed branch open and use `await branch.merge({ operationId })`
before closing. Inspect the returned operation's materialized outcome.
The default topic guard rejects a changed base. Refresh and review a new
diff if it moves. Where a workflow requires a vote, submit the proposal
through that workflow instead.

### Change a deployed page

1. Inspect the active program, imports and topic with `tendril --page <slug> reducers inspect`. Confirm the caller has the required authority and capture the starting data and version.
2. Test the change on isolated data. For SQL, run a declared administrator migration and check the materialized outcome. Include a rejected migration and confirm that the original rows and schema remain usable.
3. For a program change, use the [CLI binding tools](tools/CLI.md). On a page, binding a module, migrating SQL and publishing UI files are separate actions. Chronolog's lower-level kernel upgrade part does not turn these calls into one transaction.
4. Keep each intermediate state readable by existing clients. Add compatible fields first, update readers and writers, then retire obsolete fields only after checking saved clients and drafts. Reopen from a fresh device and compare the reported schema, rows and binding with the retained device.

### Supported operations on `chronolog/sql`

A direct session submits command envelopes to the SQL topic. Named
routes on a bound application use the names declared in its definition.
`migrate`, `setRls` and `setConfig` require an administrator. `exec` applies
the writer's row policies.

This example assumes a fresh inventory topic and a direct Chronolog
application session called `session`. Use an administrator who can also write. Supply
a unique `runId` for this initialization and keep it across retries.

```js
async function apply(action, input, step) {
  const operation = await session.submit({
    operationId: runId + '.' + step,
    updates: [{ topic: 'inventory', input: { command: action, arguments: input } }],
  });
  const result = await operation.materialized();
  if (result.outcome !== 'accepted') throw Error(result.rejectionCode ?? 'Inventory change refused');
}
await apply('migrate', {
  statements: [
    'CREATE TABLE inventory (id TEXT PRIMARY KEY, units INTEGER NOT NULL CHECK (units >= 0), owner TEXT NOT NULL)',
  ],
  policies: {
    inventory: {
      insert: 'NEW.owner = actor()',
      update: 'OLD.owner = actor() AND NEW.owner = OLD.owner',
      delete: 'OLD.owner = actor()',
    },
  },
}, 'schema');
await apply('exec', {
  statements: [{
    sql: 'INSERT INTO inventory (id, units, owner) VALUES (?, 10, actor()), (?, 0, actor())',
    params: ['source', 'destination'],
  }],
}, 'seed');
await apply('exec', {
  preconditions: [
    { sql: 'SELECT COUNT(*) = 1 FROM inventory WHERE id = ? AND units >= ?', params: ['source', 3], code: 'insufficient_stock' },
    { sql: 'SELECT COUNT(*) = 1 FROM inventory WHERE id = ?', params: ['destination'], code: 'missing_destination' },
  ],
  statements: [
    { sql: 'UPDATE inventory SET units = units - ? WHERE id = ?', params: [3, 'source'] },
    { sql: 'UPDATE inventory SET units = units + ? WHERE id = ?', params: [3, 'destination'] },
  ],
}, 'transfer');
const { rows } = await session.query('inventory', {
  query: 'sql',
  arguments: { sql: 'SELECT * FROM inventory ORDER BY id', params: [], format: 'objects' },
});
const schema = await session.query('inventory', { query: 'schema', arguments: {} });
```

Expect 3 units in `destination` and 7 in `source`. On isolated data, try a
second transfer with a new operation ID and a missing destination. Expect
`missing_destination` and the same balances.

An ordinary failed precondition, constraint, or RLS check rejects the operation and rolls back every update. A program may instead declare an explicit alternative such as recording a conflict; that is an accepted transition with its own outcome data. Writers may create and alter their own personal tables when `allowUserDdl` is enabled; `_rls_table_owners` enforces ownership. `tables`, `schema`, `audit`, and `conflicts` are named queries. Querying `conflicts` with an `opId` selects that operation's conflict records directly.

Captured views receive explicit invocations: `view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT * FROM inventory' } })`. Inside pinned composition code, import `sqlDatabaseComponent` for its explicit raw component ABI. The public `sqlDatabase` program uses named envelopes throughout.

Row-level confidentiality (sealing a JSON value to a private group before writing it, `session.groups.create|seal|unsealRows`, and enforcing the cell's shape with `groupBoxPolicy` or `sealRecipientsPolicy`) is not on the page log yet. For confidentiality on the page log, put the topic in a declared key group: every member the group's policy admits reads all of its rows, and everyone else reads none.

### Atomic reviewed SQL proposals

Install the shared pinned coordinator alongside the workflow queue:

```js
import { sqlProposals, proposeSqlBranch, approveSqlProposal } from '@tendriller/kit/helpers/proposals';
const review = sqlProposals({ sqlTopic: 'db', workflowTopic: 'proposals' });
// Include review.imports and review.topics in the application's domain.mjs imports and topics.
const proposed = await proposeSqlBranch(session, {
  sqlTopic: 'db', title: 'Reconcile reviewed stock',
  async mutate(branch) { await branch.exec('UPDATE stock SET units = ? WHERE id = ?', [20, 'beans']); },
});
const result = await approveSqlProposal(session, { id: proposed.id });
```

`proposeSqlBranch` captures an isolated SQL diff and row preconditions with `session.forkSql` on a compatible session. Approval submits the workflow transition and SQL application together, guarded by the workflow head read from one verified view. The pinned coordinator checks their signed ordering and exact reviewed payload. A partial M-of-N vote records approval without applying SQL; the final vote applies it. A SQL failure rejects the whole operation, including the workflow transition, unless the signed candidate selects `recordConflictOnRace: true` (the helper default). An accepted conflict has `conflictRecorded: true` and `applied: false`; acceptance alone never means that the proposed SQL ran.

To compose this with an existing application, pass `programModule` and `module` to `sqlProposals`. The inventory starter wraps its own pinned command program this way, retaining RLS, named commands, and its normal read projection. The coordinator adds the approval command and conflict review surface.

### Deterministic guarantees
Every SQLite invocation inside a page log's fold is 100% deterministic across browsers, Node, and Cloudflare Workers regardless of host OS or timezone:
- **Introspection:** **`actor()`**, **`op_id()`**, **`operation_id()`**, **`op_time()`**, **`tx_visibility()`**, **`chronolog_can(word[, actor[, place]])`**, **`chronolog_topic(name)`**, **`chronolog_topic_last_op(name)`**, **`chronolog_op(op_id)`**, **`chronolog_author_last_op([actor])`**, and **`chronolog_topic_query(topic, input_json)`** plus read-only virtual tables `chronolog_tx` and `chronolog_topics` are bound by the host kernel. Receipt and last-operation lookups read canonical execution state committed alongside topics. `chronolog_history` is available only as a local top-level query diagnostic; reductions, assumptions and nested queries see an empty table. Store any history needed by future transitions or durable UI feeds explicitly in topic state.
- **`datetime('now')`** and **`'localtime'`** are pinned to the operation's UTC `authorTimestampMs`.
- **`random()` / `randomblob()`** are disabled.
- **One fuel budget:** genesis `limits.maxFuel` (filled with defaults when omitted) meters QuickJS, nested `ctx.query`, host bridges (per byte) and SQLite (VDBE ops and page reads) together; exhaustion rejects deterministically as `vm:fuel_exhausted`. QuickJS has a deterministic stack limit (`vm:stack_exhausted`). Consensus calls get a fresh runtime and no wall clock; the watchdog applies only to local reads (`local: true`).
- **Pure WASM:** modules are instrumented with injected fuel and a call-depth cap of 1024, must declare a memory maximum, have NaNs canonicalized, and are rejected (`vm:module_rejected`) when they use SIMD, threads or similar features.
- **3-mode authorizer:** `readonly` (pure queries), `user` (DML under RLS triggers + optional scoped DDL `{ createTable, alterTable, dropTable, indexOn, createView, dropView }`), and `admin` (full DDL/DML + `applyRls()`).

### Built-in FTS5 + `sqlite-vec` hybrid search (`chronolog-db`)

`sqlite-cas.wasm` ships with both **FTS5** (`CREATE VIRTUAL TABLE ... USING fts5(...)`) and **`sqlite-vec`** (`CREATE VIRTUAL TABLE ... USING vec0(embedding float[D])`) deterministically over 4 KiB Merkle-paged CAS. Use `docs/tutorial/shared/helpers/hybrid-memory.ts` (or `--template knowledge`) for turnkey local-first encrypted AI memory with deterministic offline feature-hashing embeddings (`embedTextLocal`), pluggable agent-supplied embeddings (`upsertEmbedding`), and Reciprocal Rank Fusion (RRF) combining lexical BM25 + vector nearest neighbors.

## Model 2: Declarative ES Module reducers (`defineReducer`, `ctx.can`, `ctx.reject`)

When you want domain-specific reducer logic, use **`defineReducer` (`chronolog/reducer`)** for automatic JSON-schema input validation, `needs` (the word of the log that a command asks for besides `write`), `ctx.reject(code, detail)` (distinguished cleanly from unexpected `reducer:crash`), and auto-generated `describe()` schemas for MCP and CLI tools:

```js
export const NOTES_REDUCER_SOURCE = `
import { defineReducer } from 'chronolog/reducer';

export default defineReducer({
  initialState: { notes: {} },
  commands: {
    putNote: {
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
    if (tx.guest !== undefined || !ctx.can('write')) return { ok: false, code: 'writer_required' };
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

A page-log template uses SQL in three steps; `docs/tutorial/templates/notes/` is the reference, and the inventory template does the same with `chronolog/sql`:

1. `domain.mjs` exports the program in `imports` and binds the topic to it in `topics` (`{ notes: { module: 'app/notes' } }`, or `{ inventory: { module: 'chronolog/sql' } }` for the standard component). The creator's `initializePageData` (`tendril page init`) records the binding on the log, and every device folds the topic with exactly that program. There is no execution profile to choose.
2. A declarative page (`tendril.json` + `domain.mjs`) needs no `worker.mjs` for SQL: the build serves the standard page Worker (`servePageWorker({ definition, imports, topics })`) from the domain. SQLite-CAS is one of Chronolog's lazy builtins: every page Worker, the agent program (`tendril agent run`) and the hosted MCP session give their sandbox a builtin runtime (`createBuiltinRuntime` with `sqliteProvider()`), and the first program that imports `chronolog:sqlite` loads it.
3. The host can suggest `chronolog:sqlite` in the log boot answer after inspecting public bindings. The worker loads the module on demand if the page disables prefetch or if the hint is absent.

A page whose programs use no SQL never downloads `sqlite-cas.wasm`. The page's Git source repository (`chronolog/source`, itself SQL-backed) is bound by its first write (`createSourceRepo(session).init()`, `tendril source init`); its fold loads SQLite when a push arrives, and the device's own hint for declared bindings prefetches it at low priority. While a fold waits on SQL or the Linux machine, the page shows a small line at the top ("Preparing SQL…", "Loading the Linux machine · 34 of 52 MB"), and "Try again" if the download failed; a prefetch nobody waits on shows nothing.

Custom SQL reducers can also import `{ openDb } from 'chronolog:sqlite'` and `{ applyRls, groupBoxPolicy, sealRecipientsPolicy, getOwnedTables, recordTableOwners } from 'chronolog/rls'` directly (or use `defineSqlReducer` from `chronolog/sqlite-helpers`), and verify signatures inside reducers via `chronolog:crypto` (`crypto@4`: SHA-256, HMAC-SHA256, ML-DSA-65, and P-256 `verifyP256(pub, msg, sig, 'der' | 'compact')` for WebAuthn). Pack reducers and npm dependencies deterministically into `chronolog-pkg/v1` packages with `@chronolog/pack` (`tendril reducers publish <spec> <file> --pack`).

## Model 3: Log roles, `ctx.can` & `session.simulate()`

Neither Chronolog nor Tendriller forces a single governance model. On a page log, who may do what is the log's roles and capabilities, held as facts on its authority (see [Membership](MEMBERSHIP.md)):

- **Roles and admission on the page log:** `owner`, `admin`, `writer` and `reader`; owners and admins hold `bind`. A device joins with the host's join attestation (the default), an invite, or an approval (`--paranoid`). `--owner-grant` sets the role of the owner account's devices, `--access read|write|write-anonymous` (and later `tendril page access`) opens the page to everyone: anyone reads, signed-in visitors write as guests at `write` (no join; programs see `tx.guest`), anyone writes as a guest at `write-anonymous`, and an optional M-of-N quorum (`governance.setQuorum`) gates access changes.
- **Membership checks (`ctx.can`)**: reducers ask for a grant word at a place: `ctx.can('write')` or `ctx.can('bind', { who: pk })` about the running topic, `{ at: '/' }` for the whole page. SQL calls `chronolog_can('write')`. A role's name is no word: `capability:unknown`. Guests whom the log lets write hold `write` too; `tx.guest !== undefined` tells them apart.
- **Not on the page log:** admission presets and custom admission programs, history admission schedules, kernel-enforced path seals and per-topic trusted-authority upgrades. A binding names its module by content address and only a holder of `bind` changes it. Only a protected repository's program binding and an effects program (`bindLogEffects`) are sealed ([protected merges](PROTECTED_MERGES.md)).
- **Pre-flight dry runs (`session.simulate`)**: `await session.simulate({ updates })` returns `{ outcomes, states }` against live state without signing or writing to the log: for each update its `topic`, `command`, `outcome` (`accepted` or `rejected`), `reason` and `fuel`, and the resulting topic states. Run it before a destructive command (`tendril simulate` on the CLI).

Personal Home governs its pages by roles and access: its own `access` program refuses agents by `tx.agent`, and `homeGovernance` (controller keys and an approval threshold at setup) is gone. See `docs/design/HOME_KEYRING.md` in the repository.

## Pinned interpretation and portable blueprints

A pinned interpretation (a custom ordering or derivation program: `interpretation: { module, export, mode, primary, config }`, with its `order-key`, `append-only` and `derive` modes) is not on the page log yet. A page log orders its facts by `(authorTime, factId)`.

`tendril --page <slug> blueprint export [out.json]` writes `tendriller-log-blueprint/v1`: the application definition, the log's domains, and each topic's module, export and imports. It carries no application rows, signed facts, roster or keys. Importing a blueprint into a new log (**Import app template**, `createGenesisFromBlueprint`) is not restored yet; `exportPageBlueprint(session)` and the v2 `PageBlueprint` format are gone.

## Guarded operations & reactive views

A write's outcome stays revisable by late earlier writes until an anchor statement from the log's settlement signers makes it final, and a revision can change later SQL outcomes, balances, or schema. Always render from coherent snapshots (`createLiveView` / `session.query`) and keep local drafts separate (`createViewStore`).

For optimistic concurrency, a `chronolog/sql` transaction takes read-only `preconditions` (`based_on_row` against a row's `_last_op_id`, `row_matches`, or arbitrary SQL) and `postconditions`. When a late earlier operation changes what a precondition read, the transaction rejects without committing mutations, and every replica evaluates the same outcome.

## Finality and external effects

A write is final once an anchor statement from the log's settlement signers covers it (by default the page's host; see [time and finality](TIME_AND_FINALITY.md)). Local saves, ordinary views and process timers act on provisional state and never wait for finality. Only genuine transactions opt in to the [finality hook](APP_PATTERNS.md#finality-is-an-opt-in-hook).

Optional partition-scoped settlement is not on the page log yet: genesis `consensus` contracts, `session.admission.activateConsensus`, `session.settledReadView()`, Raft/BFT drivers and replayable query witnesses (`session.createWitness`).

Sealed external effects are. A page program names an irreversible action by `ctx.effectId(slot, generation)` (the request identity: a request retried under its operation ID names the same effect) and records the intention a query of its topic returns. The page owner binds the sealed effects program beside it (`bindLogEffects(app, { format: 'chronolog-effect-program/v1', source: { topic, query }, capability, destinations })` from `@chronolog/peer-session/effects`; the effect config is the binding's `ctx.config`). A member holding `capability` reviews and records the release (`app.effects().request({ effectId, payloadDigest, destination })`); `app.effects().release(effectId)` returns it only from the log's final prefix, and `app.deliverEffects({ sink })` delivers final releases once each, resuming after a crash from its records in the device store. The sink still needs a receipt lookup and a durable duplicate key (`createTransactionalEffectSink` is one), since a lost reply leaves the outcome unknown.
