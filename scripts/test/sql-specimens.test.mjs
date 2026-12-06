import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as log from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import { genesisForDevices } from '../../collaboration/test/physical-fixture.mjs';
import { checklist, intake, CHECKLIST_TOPICS, intakeTopics, SQL_SPECIMEN_IMPORTS } from '../../test/e2e/specimens/sql-domains.mjs';

async function open(t, kind) {
  const directory = await mkdtemp(join(tmpdir(), 'pinned-sql-specimen-'));
  const path = join(directory, 'device.sqlite');
  let device = await openNativeDevice({ path, create: true }), session;
  t.after(async () => {
    try { if (session) await session.close(); else await device.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const definition = kind === 'intake' ? intake(log, device.identity.publicKey) : checklist(log);
  const topics = kind === 'intake' ? intakeTopics(device.identity.publicKey) : CHECKLIST_TOPICS;
  const { genesisBytes, casNodes, key } = await genesisForDevices([device], { imports: SQL_SPECIMEN_IMPORTS, topics });
  const create = () => log.createApplicationSession({ device, definition, genesis: genesisBytes, casNodes, epochKeys: new Map([[0, key]]) });
  session = await create();
  return {
    get session() { return session; },
    async command(name, value = null) { return (await session.command(name, value)).materialized(); },
    async query(name, value = null) { return (await session.query(name, value)).value; },
    async reopen() { await session.close(); session = undefined; device = await openNativeDevice({ path }); session = await create(); },
  };
}

test('pinned checklist commands preserve SQL preconditions, projections, and native reopen', { timeout: 20_000 }, async t => {
  const f = await open(t, 'checklist');
  assert.equal((await f.command('initialize')).outcome, 'accepted');
  assert.equal((await f.command('add', { id: 1, title: 'Ship the pinned contract' })).outcome, 'accepted');
  assert.equal((await f.command('finish', 1)).rejectionCode, 'claim_required');
  assert.equal((await f.command('claim', 1)).outcome, 'accepted');
  assert.equal((await f.command('finish', 1)).outcome, 'accepted');
  assert.equal((await f.command('reserve', 'release')).outcome, 'accepted');
  assert.equal((await f.query('reservations')).length, 1);
  assert.equal((await f.command('cancel', 'release')).outcome, 'accepted');
  await f.reopen();
  const board = await f.query('board');
  assert.equal(board[0][1], 'Ship the pinned contract');
  assert.equal(board[0][3], 1);
  assert.deepEqual(await f.query('reservations'), []);
});

test('pinned intake validates direct envelopes and keeps rejected optimistic updates atomic', { timeout: 20_000 }, async t => {
  const f = await open(t, 'intake');
  assert.equal((await f.command('initialize')).outcome, 'accepted');
  assert.equal((await f.command('submit', { body: 'Private answer', revision: 0 })).outcome, 'accepted');
  const rejected = await f.command('submit', { body: 'Stale answer', revision: 0 });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.rejectionCode, 'revision_conflict');
  assert.deepEqual(await f.query('answer'), [['Private answer', 1]]);
  const invalid = await (await f.session.submit({ updates: [{ topic: 'intake', input: { command: 'submit', arguments: { body: 42, revision: 1 } } }] })).materialized();
  assert.equal(invalid.outcome, 'rejected');
  await f.reopen();
  assert.deepEqual(await f.query('summary'), [1, 1]);
});
