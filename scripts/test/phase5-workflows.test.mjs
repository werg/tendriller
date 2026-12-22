import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approveSqlProposal,
  listPendingProposals,
  proposeSqlBranch,
  sqlProposals,
} from '../../docs/tutorial/shared/helpers/proposals.mjs';
import {
  listUnresolvedConflicts,
  resolveConflictEntry, confirmTransaction,
} from '../../docs/tutorial/shared/ui/finality.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

/**
 * These helpers name writes and reads `topic:name` (`session.command('ledger:post', …)`); a page
 * session writes a topic (`write(topic, command, input)`) and queries it (`query(topic, input)`).
 * This adapter maps the one form onto the other.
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

/** The owner's device and an agent's device on one public page log holding `topics`. */
async function pair(t, imports, topics) {
  const host = pageLogHost();
  t.after(() => host.close());
  const open = async account => topicSession(pageClient(await host.open({ account, imports, topics, privateLog: false })));
  const sAdmin = await open('acct:owner'), sAgent = await open('agent:machine');
  await host.syncAll();
  return { sAdmin, sAgent, sync: () => host.syncAll() };
}

test('Human + Agent Data PRs (proposals.mjs) and the conflict inbox (ui/finality.mjs)', async t => {
  const reviewedSql = sqlProposals();
  const { sAdmin, sAgent, sync } = await pair(t, reviewedSql.imports, reviewedSql.topics);
  // Set up SQL table with _last_op_id stamping + audit log
  const mig = await sAdmin.command('db:migrate', {
    statements: ['CREATE TABLE inventory (id TEXT PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL, _last_op_id TEXT)'],
    stampTables: ['inventory'],
    auditTables: ['inventory'],
  });
  assert.equal((await mig.materialized()).outcome, 'accepted');
  await (await sAdmin.command('db:exec', {
    sql: 'INSERT INTO inventory (id, name, qty) VALUES (?, ?, ?)',
    params: ['sku-1', 'Beans', 10],
  })).materialized();

  // Agent forks DB in O(1), proposes edits, human lists & approves
  await sync();
  const pr = await proposeSqlBranch(sAgent, {
    sqlTopic: 'db',
    workflowTopic: 'proposals',
    title: 'Restock espresso beans and add oat milk',
    mutate(branch) {
      branch.exec('UPDATE inventory SET qty = ? WHERE id = ?', [30, 'sku-1']);
      branch.exec('INSERT INTO inventory (id, name, qty) VALUES (?, ?, ?)', ['sku-2', 'Oat Milk', 12]);
    },
  });
  assert.ok(pr.empty === false);
  assert.equal(pr.outcome, 'accepted');

  await sync();
  const pending = await listPendingProposals(sAdmin, 'proposals');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].payload.summary.totalChanges, 2);

  const approved = await approveSqlProposal(sAdmin, { id: pr.id, workflowTopic: 'proposals' });
  assert.equal(approved.approved, true);
  assert.equal(approved.applied, true);

  // Race test: propose another change, human edits same row first -> conflict recorded cleanly in _chronolog_conflicts!
  await sync();
  const pr2 = await proposeSqlBranch(sAgent, {
    sqlTopic: 'db',
    workflowTopic: 'proposals',
    title: 'Adjust beans to 28',
    mutate(branch) {
      branch.exec('UPDATE inventory SET qty = ? WHERE id = ?', [28, 'sku-1']);
    },
  });
  await (await sAdmin.command('db:exec', {
    sql: 'UPDATE inventory SET qty = ? WHERE id = ?',
    params: [50, 'sku-1'],
  })).materialized();
  await sync();
  assert.ok(pr2.empty === false);
  const conflicted = await approveSqlProposal(sAdmin, { id: pr2.id, workflowTopic: 'proposals', recordConflictOnRace: true });
  assert.equal(conflicted.approved, true);
  assert.equal(conflicted.applied, false);
  assert.equal(conflicted.conflictRecorded, true);

  const conflicts = await listUnresolvedConflicts(sAdmin, 'db');
  assert.equal(conflicts.length, 1);
  const resolved = await resolveConflictEntry(sAdmin, { sqlTopic: 'db', opId: /** @type {{ opId: string }} */ (conflicts[0]).opId, resolution: 'kept-50' });
  assert.equal(resolved.ok, true);
  assert.equal((await listUnresolvedConflicts(sAdmin, 'db')).length, 0);
});

test('confirmTransaction shows the local outcome at once and resolves with the final one', async () => {
  const op = outcome => {
    let release;
    const final = new Promise(resolve => { release = resolve; });
    // A deliberately partial operation: confirming reads the two outcomes
    return { op: /** @type {import('@chronolog/peer-session').LogOperation} */ ({ materialized: async () => ({ outcome: 'accepted' }), finalized: () => final }), release: () => release({ outcome }) };
  };
  // Won: pending shown before anything is final, then confirmed
  const won = op('accepted');
  const pending = [];
  const confirming = confirmTransaction(won.op, { onPending: local => pending.push(local.outcome) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pending, ['accepted']);
  won.release();
  assert.equal((await confirming).confirmed, true);
  // Lost: accepted here, but an earlier claim won in the final order
  const lost = op('rejected');
  const losing = confirmTransaction(lost.op);
  lost.release();
  const result = await losing;
  assert.deepEqual([result.local.outcome, result.final.outcome, result.confirmed], ['accepted', 'rejected', false]);
});
