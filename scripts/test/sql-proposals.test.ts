import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { approveSqlProposal, proposeSqlBranch, sqlProposals } from '../../docs/tutorial/shared/helpers/proposals.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

/** The proposal of a branch that changed something. */
function made(result: Awaited<ReturnType<typeof proposeSqlBranch>>) {
  assert.ok(result.empty === false, 'the branch changed nothing');
  return result;
}

interface ProposalItem {
  state: string;
  payload: Record<string, unknown>;
  history: { opId: string }[];
}

interface SqlResult {
  value: { rows: unknown[][] };
}

interface ConflictsResult {
  value: { conflicts: { opId: string }[] };
}

interface CommandOutcome {
  outcome: string;
  rejectionCode?: string;
}

interface OpHandle {
  materialized: () => Promise<CommandOutcome>;
}

interface TopicSession {
  id: string;
  confirmDevice: (id: string) => Promise<unknown>;
  command: (name: string, input: unknown, options?: Record<string, unknown>) => Promise<OpHandle>;
  query: (name: string, input?: unknown) => Promise<unknown>;
  submit: (submission: { updates: { topic: string; input: Record<string, unknown> }[] }) => Promise<OpHandle>;
  sync: () => Promise<void>;
}

/**
 * A page session that writes and reads `topic:name` commands and queries, as the review helper
 * names them, through the page log's topic writes and queries.
 */
function topicSession(session: ReturnType<typeof pageClient>): TopicSession {
  const split = (name: string): [string, string] => { const at = name.indexOf(':'); return [name.slice(0, at), name.slice(at + 1)]; };
  return new Proxy(session, { get(target, key) {
    if (key === 'command') return (name: string, input: unknown, options: Record<string, unknown> = {}) => {
      const [topic, command] = split(name);
      return target.write(topic, command, { command, arguments: input }, options);
    };
    // `topic:query` for the test's own reads; the helpers query a page session directly (`query(topic, input)`)
    if (key === 'query') return async (name: string, input: unknown = null) => {
      if (!name.includes(':')) return target.query(name, input);
      const [topic, query] = split(name);
      return { value: await target.query(topic, { query, arguments: input }) };
    };
    const value = Reflect.get(target, key, target) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as unknown as TopicSession;
}

/** Two administrator devices (the owner's) of one public page log holding the review. */
async function fixture(t: TestContext, requiredApprovals = 1) {
  const review = sqlProposals({ workflowConfig: { definition: {
    initialState: 'proposed', states: ['proposed', 'approved', 'rejected'],
    transitions: [{ name: 'approve', from: 'proposed', to: 'approved', roles: ['administrator'], requiredApprovals }],
  } } });
  const host = pageLogHost();
  t.after(() => host.close());
  const open = async (): Promise<TopicSession> => topicSession(pageClient(await host.open({ imports: review.imports, topics: review.topics, privateLog: false })));
  const first = await open(), second = await open();
  await host.syncAll();
  await first.confirmDevice(second.id);
  await host.syncAll();
  const migration = await first.command('db:migrate', {
    statements: ['CREATE TABLE stock (id TEXT PRIMARY KEY, qty INTEGER NOT NULL, _last_op_id TEXT)'],
    stampTables: ['stock'],
  });
  const migrated = await migration.materialized();
  assert.equal(migrated.outcome, 'accepted', migrated.rejectionCode);
  await (await first.command('db:exec', { sql: "INSERT INTO stock(id,qty) VALUES ('one',1)" })).materialized();
  const proposal = async () => made(await proposeSqlBranch(first as unknown as Parameters<typeof proposeSqlBranch>[0], { sqlTopic: 'db', title: 'Update reviewed stock',
    mutate(branch) { branch.exec("UPDATE stock SET qty = 2 WHERE id = 'one'"); } }));
  const quantity = async (session: TopicSession): Promise<unknown> => (await session.query('db:sql', { sql: "SELECT qty FROM stock WHERE id='one'" }) as SqlResult).value.rows[0][0];
  const item = async (session: TopicSession, id: string): Promise<ProposalItem | null> => (await session.query('proposals:item', { id }) as { value: ProposalItem | null }).value;
  return { first, second, proposal, quantity, item, sync: () => host.syncAll() };
}

test('SQL review records partial votes, then final approval and application share one operation', async t => {
  const f = await fixture(t, 2);
  {
    const proposal = await f.proposal();
    const partial = await approveSqlProposal(f.first as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposal.id });
    assert.equal(partial.approvalPending, true);
    assert.equal(partial.approved, false);
    assert.equal(partial.applied, false);
    assert.equal(await f.quantity(f.first), 1);
    assert.equal((await f.item(f.first, proposal.id))?.state, 'proposed');

    await f.sync();
    const applied = await approveSqlProposal(f.second as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposal.id });
    assert.equal(applied.applied, true);
    assert.equal(applied.approved, true);
    assert.equal(applied.approvalPending, false);
    assert.equal(await f.quantity(f.second), 2);
    const item = await f.item(f.second, proposal.id);
    assert.ok(item);
    assert.equal(item.state, 'approved');
    assert.equal(item.history.at(-1)?.opId, applied.opId);
    // The workflow and review events the approval emitted are not retained by these programs (no
    // retained feed), so a page-log view cannot list them

    const replay = await f.second.submit({ updates: [{ topic: 'db', input: {
      command: 'applyProposal', arguments: { id: proposal.id, reviewedPayload: item.payload },
    } }] });
    assert.equal((await replay.materialized()).rejectionCode, 'proposal:atomic_approval_required');
    assert.equal(await f.quantity(f.second), 2);
  }
});

test('a different reviewed payload rolls back its workflow approval and SQL together', async t => {
  const f = await fixture(t);
  {
    const proposal = await f.proposal(), reviewed = await f.item(f.first, proposal.id);
    assert.ok(reviewed);
    const operation = await f.first.submit({ updates: [
      { topic: 'proposals', input: { command: 'transition', arguments: { id: proposal.id, transition: 'approve' } } },
      { topic: 'db', input: { command: 'applyProposal', arguments: {
        id: proposal.id, reviewedPayload: { ...reviewed.payload, title: 'unreviewed data' },
      } } },
    ] });
    assert.equal((await operation.materialized()).rejectionCode, 'proposal:review_changed');
    assert.equal((await f.item(f.first, proposal.id))?.state, 'proposed');
    assert.equal(await f.quantity(f.first), 1);
  }
});

test('a SQL row conflict is either a fully rejected approval or an explicit accepted alternative', async t => {
  const f = await fixture(t);
  {
    const proposal = await f.proposal();
    await (await f.first.command('db:exec', { sql: "UPDATE stock SET qty=9 WHERE id='one'" })).materialized();
    const rejected = await approveSqlProposal(f.first as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposal.id, recordConflictOnRace: false });
    assert.equal(rejected.approved, false);
    assert.equal(rejected.applied, false);
    assert.equal((await f.item(f.first, proposal.id))?.state, 'proposed');
    assert.equal(await f.quantity(f.first), 9);

    const conflicted = await approveSqlProposal(f.first as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposal.id, recordConflictOnRace: true });
    assert.equal(conflicted.approved, true);
    assert.equal(conflicted.applied, false);
    assert.equal(conflicted.conflictRecorded, true);
    assert.equal((await f.item(f.first, proposal.id))?.history.at(-1)?.opId, conflicted.opId);
    assert.equal(await f.quantity(f.first), 9);
    const conflicts = (await f.first.query('db:conflicts', { opId: conflicted.opId, unresolvedOnly: false }) as ConflictsResult).value.conflicts;
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].opId, conflicted.opId);
  }
});

test('the inventory starter composes reviewed SQL with its pinned domain and RLS', async t => {
  const { definition, imports, topics } = await import('../../test/fixtures/templates/inventory/domain.ts');
  const host = pageLogHost();
  t.after(() => host.close());
  const session = topicSession(pageClient(await host.open({ imports, topics, definition, privateLog: false })));
  const command = async (name: string, input: unknown) => (await session.command(`inventory:${name}`, input)).materialized();
  assert.equal((await command('initialize', null)).outcome, 'accepted');
  assert.equal((await command('addBin', { id: 'reviewed', units: 5 })).outcome, 'accepted');
  const proposed = made(await proposeSqlBranch(session as unknown as Parameters<typeof proposeSqlBranch>[0], { sqlTopic: 'inventory', title: 'Review stock',
    mutate(branch) { branch.exec("UPDATE inventory SET units = 6 WHERE id = 'reviewed'"); } }));
  const applied = await approveSqlProposal(session as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposed.id });
  assert.equal(applied.applied, true);
  const inventory = await session.query('inventory', { query: 'inventory', arguments: null }) as { stock: { id: string; units: number }[] };
  assert.equal(inventory.stock.find(row => row.id === 'reviewed')?.units, 6);
  assert.deepEqual((await session.query('inventory:conflicts', { unresolvedOnly: true }) as ConflictsResult).value.conflicts, []);
});

// An approval names the item it reviewed and the reducer checks that item (proposal:review_changed,
// the approval in the same fact, guarded SQL), so another proposal entering the queue after the
// reviewer's view never refuses it. It used to assume the whole queue's last write
// (ASSUMPTION_FAILED:proposals), so an agent posting a proposal while someone approved refused them.
test('an approval lands though another proposal entered the queue after the reviewer looked', async t => {
  const f = await fixture(t);
  const proposal = await f.proposal();
  await f.sync();
  // The other device posts a proposal of its own; the reviewer's device has not seen it
  const other = made(await proposeSqlBranch(f.second as unknown as Parameters<typeof proposeSqlBranch>[0], { sqlTopic: 'db', title: 'Another change',
    mutate(branch) { branch.exec("INSERT INTO stock(id,qty) VALUES ('two',1)"); } }));
  await f.second.sync();
  assert.equal(await f.item(f.first, other.id), null, 'the reviewer has not seen the other proposal');
  const applied = await approveSqlProposal(f.first as unknown as Parameters<typeof approveSqlProposal>[0], { id: proposal.id });
  assert.equal(applied.applied, true);
  await f.sync();
  for (const [name, session] of Object.entries({ first: f.first, second: f.second })) {
    assert.equal((await f.item(session, proposal.id))?.state, 'approved', `${name} holds the approval`);
    assert.equal(await f.quantity(session), 2, `${name} holds the reviewed change`);
    assert.equal((await f.item(session, other.id))?.state, 'proposed', `${name} still lists the other proposal`);
  }
});
