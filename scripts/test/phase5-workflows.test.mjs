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
  resolveConflictEntry,
} from '../../docs/tutorial/shared/helpers/finality-ux.mjs';
import {
  grantAgentAllowance,
  listAgentAllowances,
  reclaimAgentAllowance,
  spendAgentAllowance,
} from '../../docs/tutorial/shared/helpers/allowances.mjs';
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

test('Human + Agent Data PRs (proposals.mjs) and the conflict inbox (finality-ux.mjs)',
  { todo: 'Chronolog page log: no SQL branch (session.forkSql) for an agent to draft a proposal on' }, async t => {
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
  assert.equal(pr.empty, false);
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
  const conflicted = await approveSqlProposal(sAdmin, { id: pr2.id, workflowTopic: 'proposals', recordConflictOnRace: true });
  assert.equal(conflicted.approved, true);
  assert.equal(conflicted.applied, false);
  assert.equal(conflicted.conflictRecorded, true);

  const conflicts = await listUnresolvedConflicts(sAdmin, 'db');
  assert.equal(conflicts.length, 1);
  const resolved = await resolveConflictEntry(sAdmin, { sqlTopic: 'db', opId: conflicts[0].opId, resolution: 'kept-50' });
  assert.equal(resolved.ok, true);
  assert.equal((await listUnresolvedConflicts(sAdmin, 'db')).length, 0);
});

test('offline agent allowances (allowances.mjs) over chronolog/ledger', async t => {
  const { sAdmin, sAgent, sync } = await pair(t, {}, { ledger: { module: 'chronolog/ledger', export: 'doubleEntryLedger' } });
  // Offline Agent Allowances (Escrow CRDT)
  await (await sAdmin.command('ledger:createAccount', { id: 'equity', allowNegative: true })).materialized();
  await (await sAdmin.command('ledger:createAccount', { id: 'budget' })).materialized();
  await (await sAdmin.command('ledger:createAccount', { id: 'tools' })).materialized();
  await (await sAdmin.command('ledger:post', {
    postings: [{ account: 'equity', delta: -5000 }, { account: 'budget', delta: 5000 }],
  })).materialized();

  const grant = await grantAgentAllowance(sAdmin, {
    fromAccount: 'budget',
    grantee: sAgent.identity.publicKey,
    amount: 2000,
  });
  assert.equal(grant.ok, true);

  await sync();
  const spendOk = await spendAgentAllowance(sAgent, {
    allowanceId: grant.allowanceId,
    toAccount: 'tools',
    amount: 800,
    memo: 'API credits',
  });
  assert.equal(spendOk.ok, true);
  const spendOver = await spendAgentAllowance(sAgent, {
    allowanceId: grant.allowanceId,
    toAccount: 'tools',
    amount: 1500,
  });
  assert.equal(spendOver.ok, false);
  assert.equal(spendOver.reason, 'ledger:allowance_exceeded');

  await sync();
  const allowances = await listAgentAllowances(sAdmin, { grantee: sAgent.identity.publicKey });
  assert.equal(allowances[0].remaining, 1200);
  const reclaimed = await reclaimAgentAllowance(sAdmin, { allowanceId: grant.allowanceId });
  assert.equal(reclaimed.ok, true);
});
