import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationBinding } from '../application.mjs';
import { fake } from '../../scripts/test/helpers/fake.mjs';
/** @typedef {import('../application.mjs').ApplicationBackend} ApplicationBackend */
const id = '12'.repeat(32);
/** A member the test installs but never calls. @returns {never} */
const unused = () => { throw Error('unused'); };
/** @returns {ApplicationBackend} */
function application() {
  return fake({ applicationId: id, status: { canAuthor: true, phase: 'ready', database: 'opening', connectedPeers: 0, pendingOperations: 0, materializationError: null },
    onStatus() { return () => {}; }, submit: unused, readView: unused, changes: unused,
    operations: { get: unused, retry: unused, subscribe: unused } });
}
test('one owned session supplies durable submission, coherent views and independent journal facts', async () => {
  const selected = createApplicationBinding({ id }); assert.equal(selected.available, false); assert.throws(() => selected.backend, { code: 'backend_unavailable' });
  const backend = application();
  assert.throws(() => selected.install({ ...backend, applicationId: '34'.repeat(32) }), { code: 'invalid_backend' });
  const ready = selected.ready(); selected.install(backend); assert.equal(await ready, backend); assert.equal(selected.available, true);
  assert.equal(backend.status.canAuthor, true); assert.equal(backend.status.connectedPeers, 0); assert.throws(() => selected.install(backend), { code: 'backend_already_selected' });
});
