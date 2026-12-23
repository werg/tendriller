import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT_VERSION } from '../index.mjs';
import { createAgentClient, describeService, requireService } from '../client.mjs';
const credential = { service: 'https://host.test', token: 'ta_' + 'a'.repeat(32) };
test('service metadata and structured failures are checked without inventing application capabilities', async () => {
  const descriptor = { contract: CONTRACT_VERSION, core_release: 'test', limits: {}, attestationKey: null };
  assert.deepEqual(await describeService('https://host.test', { fetch: async () => Response.json(descriptor) }), descriptor);
  assert.equal(requireService(descriptor), descriptor);
  assert.throws(() => requireService({ ...descriptor, contract: -1 }), { code: 'contract_mismatch' });
  const denied = createAgentClient(credential, { fetch: async () => Response.json({ error: { code: 'forbidden', message: 'No access' } }, { status: 403 }) }).page('aaaaaaaaaaaa');
  await assert.rejects(denied.info(), { status: 403, code: 'forbidden', message: 'No access' });
  const broken = createAgentClient(credential, { fetch: async () => new Response('not json') }).page('aaaaaaaaaaaa');
  await assert.rejects(broken.info(), { code: 'invalid_response' });
});
