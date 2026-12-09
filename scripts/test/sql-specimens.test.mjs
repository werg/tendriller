import assert from 'node:assert/strict';
import test from 'node:test';
import * as log from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { deviceLogIdentity } from '../../session/log-page.mjs';
import { checklist, intake, CHECKLIST_TOPICS, intakeTopics, SQL_SPECIMEN_IMPORTS } from '../../test/e2e/specimens/sql-domains.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

// The specimen program reads its kind (and the intake's respondent) from its topic binding's config

/** A page-log rejection's code, without the detail after it (`claim_required: Precondition 0 …`). */
const codeOf = rejectionCode => rejectionCode?.split(':')[0];

/** One owner device of a page log holding the specimen, which can close and open again from its store. */
async function open(t, kind) {
  const host = pageLogHost();
  t.after(() => host.close());
  const store = new MemoryBytesStore();
  // The intake pins its respondent (this device) into the log's topics, so the device key comes first
  const respondent = (await deviceLogIdentity(store, { accountId: 'acct:owner' })).publicKeyHex;
  const definition = kind === 'intake' ? intake(log, respondent) : checklist(log);
  const topics = kind === 'intake' ? intakeTopics(respondent) : CHECKLIST_TOPICS;
  const create = async () => pageClient(await host.open({ imports: SQL_SPECIMEN_IMPORTS, topics, definition, store }), definition);
  let session = await create();
  return {
    get session() { return session; },
    async command(name, value = null) { return (await session.command(name, value)).materialized(); },
    async query(name, value = null) { return (await session.query(name, value)).value; },
    async reopen() { await session.close(); session = await create(); },
  };
}

test('pinned checklist commands preserve SQL preconditions, projections, and reopen', { timeout: 60_000 }, async t => {
  const f = await open(t, 'checklist');
  assert.equal((await f.command('initialize')).outcome, 'accepted');
  assert.equal((await f.command('add', { id: 1, title: 'Ship the pinned contract' })).outcome, 'accepted');
  assert.equal(codeOf((await f.command('finish', 1)).rejectionCode), 'claim_required');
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

test('pinned intake validates direct envelopes and keeps rejected optimistic updates atomic', { timeout: 60_000 }, async t => {
  const f = await open(t, 'intake');
  assert.equal((await f.command('initialize')).outcome, 'accepted');
  assert.equal((await f.command('submit', { body: 'Private answer', revision: 0 })).outcome, 'accepted');
  const rejected = await f.command('submit', { body: 'Stale answer', revision: 0 });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(codeOf(rejected.rejectionCode), 'revision_conflict');
  assert.deepEqual(await f.query('answer'), [['Private answer', 1]]);
  const invalid = await (await f.session.submit({ updates: [{ topic: 'intake', input: { command: 'submit', arguments: { body: 42, revision: 1 } } }] })).materialized();
  assert.equal(invalid.outcome, 'rejected');
  await f.reopen();
  assert.deepEqual(await f.query('summary'), [1, 1]);
});
