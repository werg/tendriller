import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.mjs';
import assert from 'node:assert/strict';
import { authorityRecord, authorityRecordBytes } from '../authority.mjs';
import { createApplicationBinding } from '../application.mjs';
const applicationId = 'ab'.repeat(32);
test('control record hex round trips without JSON number narrowing', () => {
  const bytes = new TextEncoder().encode('{"authorTimeAfterMs":{"$integer":"9223372036854775807"}}');
  assert.deepEqual(authorityRecordBytes(authorityRecord(bytes)), bytes);
  for (const value of [{ record: 'AA' }, { record: '0' }, { record: '00', keys: 'private' }, { record: '00'.repeat(4) }]) {
    assert.throws(() => authorityRecordBytes(value, 2));
  }
});
/** A member the test installs but never calls. @returns {never} */
const unused = () => { throw Error('unused'); };
test('runtime accepts the owned operation-set facade without ordering or recovery capabilities', async () => {
  const session = /** @type {import('../application.mjs').ApplicationBackend} */ (fake({ applicationId, status: { phase: 'ready', database: 'ready', connectedPeers: 0 },
    onStatus: unused, submit: unused, readView: unused, changes: unused, operations: { get: unused, retry: unused, subscribe: unused } }));
  const binding = createApplicationBinding({ id: applicationId });
  binding.install(session);
  assert.equal(await binding.ready(), session);
  assert.throws(() => binding.install(session), /cannot change/);
  assert.throws(() => createApplicationBinding({ id: applicationId }, { ...session, applicationId: '00'.repeat(32) }), /selected owned/);
});
