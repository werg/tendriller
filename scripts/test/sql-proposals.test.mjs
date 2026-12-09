import assert from 'node:assert/strict';
import test from 'node:test';
import { approveSqlProposal, proposeSqlBranch, sqlProposals } from '../../docs/tutorial/shared/helpers/proposals.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

// The review drafts a SQL branch (`session.forkSql`), which a page-log session does not offer; its
// workflow program also reads its topic binding's config, which page-log topics do not carry.
const PAGE_LOG_GAPS = 'Chronolog page log: no SQL branch (session.forkSql) and no topic config (ctx.config)';

/**
 * A page session that writes and reads `topic:name` commands and queries, as the review helper
 * names them, through the page log's topic writes and queries.
 */
function topicSession(session) {
  const split = name => { const at = name.indexOf(':'); return [name.slice(0, at), name.slice(at + 1)]; };
  return new Proxy(session, { get(target, key) {
    if (key === 'command') return (name, input, options = {}) => { const [topic, command] = split(name); return target.write(topic, command, { command, arguments: input }, options); };
    // `topic:query` for the test's own reads; the helpers query a page session directly (`query(topic, input)`)
    if (key === 'query') return async (name, input = null) => { if (!name.includes(':')) return target.query(name, input); const [topic, query] = split(name); return { value: await target.query(topic, { query, arguments: input }) }; };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/** Two administrator devices (the owner's) of one public page log holding the review. */
async function fixture(t, requiredApprovals = 1) {
  const review = sqlProposals({ workflowConfig: { definition: {
    initialState: 'proposed', states: ['proposed', 'approved', 'rejected'],
    transitions: [{ name: 'approve', from: 'proposed', to: 'approved', roles: ['administrator'], requiredApprovals }],
  } } });
  const host = pageLogHost();
  t.after(() => host.close());
  const open = async () => topicSession(pageClient(await host.open({ imports: review.imports, topics: review.topics, privateLog: false })));
  const first = await open(), second = await open();
  await host.syncAll();
  const migration = await first.command('db:migrate', {
    statements: ['CREATE TABLE stock (id TEXT PRIMARY KEY, qty INTEGER NOT NULL, _last_op_id TEXT)'],
    stampTables: ['stock'],
  });
  const migrated = await migration.materialized();
  assert.equal(migrated.outcome, 'accepted', migrated.rejectionCode);
  await (await first.command('db:exec', { sql: "INSERT INTO stock(id,qty) VALUES ('one',1)" })).materialized();
  const proposal = () => proposeSqlBranch(first, { sqlTopic: 'db', title: 'Update reviewed stock',
    mutate(branch) { branch.exec("UPDATE stock SET qty = 2 WHERE id = 'one'"); } });
  const quantity = async session => (await session.query('db:sql', { sql: "SELECT qty FROM stock WHERE id='one'" })).value.rows[0][0];
  const item = async (session, id) => (await session.query('proposals:item', { id })).value;
  return { first, second, proposal, quantity, item, sync: () => host.syncAll() };
}

test('SQL review records partial votes, then final approval and application share one operation', { todo: PAGE_LOG_GAPS }, async t => {
  const f = await fixture(t, 2);
  {
    const proposal = await f.proposal();
    const partial = await approveSqlProposal(f.first, { id: proposal.id });
    assert.equal(partial.approvalPending, true);
    assert.equal(partial.approved, false);
    assert.equal(partial.applied, false);
    assert.equal(await f.quantity(f.first), 1);
    assert.equal((await f.item(f.first, proposal.id)).state, 'proposed');

    await f.sync();
    const applied = await approveSqlProposal(f.second, { id: proposal.id });
    assert.equal(applied.applied, true);
    assert.equal(applied.approved, true);
    assert.equal(applied.approvalPending, false);
    assert.equal(await f.quantity(f.second), 2);
    const item = await f.item(f.second, proposal.id);
    assert.equal(item.state, 'approved');
    assert.equal(item.history.at(-1).opId, applied.opId);
    // The workflow and review events the approval emitted are not retained by these programs (no
    // retained feed), so a page-log view cannot list them

    const replay = await f.second.submit({ updates: [{ topic: 'db', input: {
      command: 'applyProposal', arguments: { id: proposal.id, reviewedPayload: item.payload },
    } }] });
    assert.equal((await replay.materialized()).rejectionCode, 'proposal:atomic_approval_required');
    assert.equal(await f.quantity(f.second), 2);
  }
});

test('a different reviewed payload rolls back its workflow approval and SQL together', { todo: PAGE_LOG_GAPS }, async t => {
  const f = await fixture(t);
  {
    const proposal = await f.proposal(), reviewed = await f.item(f.first, proposal.id);
    const operation = await f.first.submit({ updates: [
      { topic: 'proposals', input: { command: 'transition', arguments: { id: proposal.id, transition: 'approve' } } },
      { topic: 'db', input: { command: 'applyProposal', arguments: {
        id: proposal.id, reviewedPayload: { ...reviewed.payload, title: 'unreviewed data' },
      } } },
    ] });
    assert.equal((await operation.materialized()).rejectionCode, 'proposal:review_changed');
    assert.equal((await f.item(f.first, proposal.id)).state, 'proposed');
    assert.equal(await f.quantity(f.first), 1);
  }
});

test('a SQL row conflict is either a fully rejected approval or an explicit accepted alternative', { todo: PAGE_LOG_GAPS }, async t => {
  const f = await fixture(t);
  {
    const proposal = await f.proposal();
    await (await f.first.command('db:exec', { sql: "UPDATE stock SET qty=9 WHERE id='one'" })).materialized();
    const rejected = await approveSqlProposal(f.first, { id: proposal.id, recordConflictOnRace: false });
    assert.equal(rejected.approved, false);
    assert.equal(rejected.applied, false);
    assert.equal((await f.item(f.first, proposal.id)).state, 'proposed');
    assert.equal(await f.quantity(f.first), 9);

    const conflicted = await approveSqlProposal(f.first, { id: proposal.id, recordConflictOnRace: true });
    assert.equal(conflicted.approved, true);
    assert.equal(conflicted.applied, false);
    assert.equal(conflicted.conflictRecorded, true);
    assert.equal((await f.item(f.first, proposal.id)).history.at(-1).opId, conflicted.opId);
    assert.equal(await f.quantity(f.first), 9);
    const conflicts = (await f.first.query('db:conflicts', { opId: conflicted.opId, unresolvedOnly: false })).value.conflicts;
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].opId, conflicted.opId);
  }
});

test('the inventory starter composes reviewed SQL with its pinned domain and RLS', { todo: PAGE_LOG_GAPS }, async t => {
  const { definition, imports, topics } = await import('../../test/fixtures/templates/inventory/domain.mjs');
  const host = pageLogHost();
  t.after(() => host.close());
  const session = topicSession(pageClient(await host.open({ imports, topics, definition, privateLog: false })));
  const command = async (name, input) => (await session.command(`inventory:${name}`, input)).materialized();
  assert.equal((await command('initialize', null)).outcome, 'accepted');
  assert.equal((await command('addBin', { id: 'reviewed', units: 5 })).outcome, 'accepted');
  const proposed = await proposeSqlBranch(session, { sqlTopic: 'inventory', title: 'Review stock',
    mutate(branch) { branch.exec("UPDATE inventory SET units = 6 WHERE id = 'reviewed'"); } });
  const applied = await approveSqlProposal(session, { id: proposed.id });
  assert.equal(applied.applied, true);
  const inventory = await session.query('inventory', { query: 'inventory', arguments: null });
  assert.equal(inventory.stock.find(row => row.id === 'reviewed').units, 6);
  assert.deepEqual((await session.query('inventory:conflicts', { unresolvedOnly: true })).value.conflicts, []);
});
