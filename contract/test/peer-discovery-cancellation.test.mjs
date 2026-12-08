import test from 'node:test';
import assert from 'node:assert/strict';
import { createPeersClient } from '../peers.mjs';
const applicationId = 'ab'.repeat(32);
test('client construction and initial bootstrap inspection perform no eager host fetch', () => {
  let calls = 0; const peers = createPeersClient({ base: 'https://host.test', initialBootstrap: { version: 2, endpoints: [] }, request() { calls++; throw Error('unexpected host read'); } });
  assert.deepEqual(peers.initialBootstrap, { version: 2, endpoints: [] }); assert.equal(calls, 0);
});
test('introduction routing never triggers a hidden application-scope lookup', async () => {
  const calls = [], peers = createPeersClient({ base: 'https://host.test', request: async (path, options) => { calls.push({ path, options }); return path === 'peers/discovery' ? { applicationId, peers: [] } : { record: '00' }; } });
  await peers.discover(); assert.deepEqual(calls[0], { path: 'peers/discovery', options: { method: 'POST', body: { action: 'read' }, signal: undefined } });
  assert.equal(calls.some(call => call.path === 'application'), false);
});