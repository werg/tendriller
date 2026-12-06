import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { approveSqlProposal, proposeSqlBranch, sqlProposals } from '../../docs/tutorial/shared/helpers/proposals.mjs';

async function fixture(requiredApprovals = 1) {
  const devices = await Promise.all([0, 1].map(() => openApplicationDevice({ store: new MemoryBytesStore(), create: true })));
  const review = sqlProposals({ workflowConfig: { definition: {
    initialState: 'proposed', states: ['proposed', 'approved', 'rejected'],
    transitions: [{ name: 'approve', from: 'proposed', to: 'approved', roles: ['administrator'], requiredApprovals }],
  } } });
  const genesis = await createLogGenesis({
    creator: { publicKey: devices[0].identity.publicKey, reader: true, writer: true, administrator: true },
    members: [{ publicKey: devices[1].identity.publicKey, reader: true, writer: true, administrator: true }],
    privateLog: false, imports: review.imports, topics: review.topics,
  });
  const sessions = await Promise.all(devices.map(device => createApplicationSession({
    device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes,
  })));
  const [first, second] = sessions;
  const migration = await first.command('db:migrate', {
    statements: ['CREATE TABLE stock (id TEXT PRIMARY KEY, qty INTEGER NOT NULL, _last_op_id TEXT)'],
    stampTables: ['stock'],
  });
  assert.equal((await migration.materialized()).outcome, 'accepted');
  await (await first.command('db:exec', { sql: "INSERT INTO stock(id,qty) VALUES ('one',1)" })).materialized();
  const proposal = () => proposeSqlBranch(first, { sqlTopic: 'db', title: 'Update reviewed stock',
    mutate(branch) { branch.exec("UPDATE stock SET qty = 2 WHERE id = 'one'"); } });
  const quantity = async session => (await session.query('db:sql', { sql: "SELECT qty FROM stock WHERE id='one'" })).value.rows[0][0];
  const item = async (session, id) => (await session.query('proposals:item', { id })).value;
  return { first, second, proposal, quantity, item, close: () => Promise.all(sessions.map(session => session.close())) };
}

test('SQL review records partial votes, then final approval and application share one operation', async () => {
  const f = await fixture(2);
  try {
    const proposal = await f.proposal();
    const partial = await approveSqlProposal(f.first, { id: proposal.id });
    assert.equal(partial.approvalPending, true);
    assert.equal(partial.approved, false);
    assert.equal(partial.applied, false);
    assert.equal(await f.quantity(f.first), 1);
    assert.equal((await f.item(f.first, proposal.id)).state, 'proposed');

    await f.second.mergeFacts(await f.first.exportFacts());
    const applied = await approveSqlProposal(f.second, { id: proposal.id });
    assert.equal(applied.applied, true);
    assert.equal(applied.approved, true);
    assert.equal(applied.approvalPending, false);
    assert.equal(await f.quantity(f.second), 2);
    const item = await f.item(f.second, proposal.id);
    assert.equal(item.state, 'approved');
    assert.equal(item.history.at(-1).opId, applied.opId);
    const view = await f.second.readView();
    try {
      const events = await view.readEvents({ topics: ['workflow.transitioned', 'sql_proposal.reviewed'] });
      assert.ok(events.events.some(event => event.topic === 'workflow.transitioned' && event.opId === applied.opId));
      assert.ok(events.events.some(event => event.topic === 'sql_proposal.reviewed' && event.opId === applied.opId));
    } finally { await view.release(); }

    const replay = await f.second.submit({ updates: [{ topic: 'db', input: {
      command: 'applyProposal', arguments: { id: proposal.id, reviewedPayload: item.payload },
    } }] });
    assert.equal((await replay.materialized()).rejectionCode, 'proposal:atomic_approval_required');
    assert.equal(await f.quantity(f.second), 2);
  } finally { await f.close(); }
});

test('a different reviewed payload rolls back its workflow approval and SQL together', async () => {
  const f = await fixture();
  try {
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
  } finally { await f.close(); }
});

test('a SQL row conflict is either a fully rejected approval or an explicit accepted alternative', async () => {
  const f = await fixture();
  try {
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
  } finally { await f.close(); }
});

test('the inventory starter composes reviewed SQL with its pinned domain and RLS', async () => {
  const { definition, imports, topics } = await import('../../test/fixtures/templates/inventory/domain.mjs');
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, reader: true, writer: true, administrator: true },
    privateLog: false, imports, topics,
  });
  const session = await createApplicationSession({ device, definition, genesis: genesis.genesisBytes, casNodes: genesis.casNodes });
  try {
    assert.equal((await (await session.command('initialize', null)).materialized()).outcome, 'accepted');
    assert.equal((await (await session.command('addBin', { id: 'reviewed', units: 5 })).materialized()).outcome, 'accepted');
    const proposed = await proposeSqlBranch(session, { sqlTopic: 'inventory', title: 'Review stock',
      mutate(branch) { branch.exec("UPDATE inventory SET units = 6 WHERE id = 'reviewed'"); } });
    const applied = await approveSqlProposal(session, { id: proposed.id });
    assert.equal(applied.applied, true);
    const inventory = (await session.query('inventory')).value;
    assert.equal(inventory.stock.find(row => row.id === 'reviewed').units, 6);
    assert.deepEqual((await session.query('inventory:conflicts', { unresolvedOnly: true })).value.conflicts, []);
  } finally { await session.close(); }
});
