import './helpers/public-sdk.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { openKeyEnvelope } from '../../contract/key-envelope.mjs';
import {
  connectHostedMcpGrant as connectHostedMcpGrantImpl,
  disconnectHostedMcpGrant,
  enableHostedMcp,
} from '../../docs/tutorial/shared/helpers/hosted-mcp.mjs';
// `capabilities` may be left out.
const connectHostedMcpGrant = /** @type {(...args: any[]) => ReturnType<typeof connectHostedMcpGrantImpl>} */ (connectHostedMcpGrantImpl);

function unbase64url(encoded) {
  const raw = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** @type {(refreshed?: { n: number }) => any} */
const runtimeFor = (refreshed = { n: 0 }) => ({
  identity: { page: 'pg1234567890', base: 'https://page.example/p/' },
  // The runtime's application binding names its application under `selection` (contract/application.d.mts)
  application: { selection: { id: 'notes-app' } },
  agents: { async refresh() { refreshed.n++; } },
});

test('connectHostedMcpGrant seals a fresh identity to the grant key; the host gets only the sealed seed', async () => {
  const wrapPair = await createWrapKeyPair();
  const refreshed = { n: 0 };
  let posted = null;
  const fetchImpl = async (url, init = {}) => {
    assert.ok(String(url).endsWith('_tendril/mcp/connect'), `unexpected ${url}`);
    posted = JSON.parse(init.body);
    return new Response(JSON.stringify({ connected: true, grant_id: posted.grantId }), { status: 201 });
  };
  await connectHostedMcpGrant({
    runtime: runtimeFor(refreshed), grantId: 'og_test_grant', wrapPublicKey: wrapPair.publicKey,
    handle: 'chatgpt', bio: 'Hosted notes helper', label: 'Notes', writer: false, fetchImpl,
  });
  assert.equal(posted.grantId, 'og_test_grant');
  assert.equal(posted.handle, 'chatgpt');
  assert.match(posted.publicKey, /^[a-f0-9]{3904}$/u);
  assert.equal(posted.capabilities.write, false, 'a read-only connection says so (it is a reader on the log)');
  assert.equal(refreshed.n, 1);
  // Only the grant's ML-KEM-768 key opens it, under its exact purpose and context
  const envelope = JSON.parse(new TextDecoder().decode(unbase64url(posted.wrappedKeysBase64)));
  const material = /** @type {any} */ (await openKeyEnvelope(wrapPair.privateKey, wrapPair.publicKey, envelope,
    'tendriller-mcp-keys/v1', 'pg1234567890:notes-app:og_test_grant'));
  assert.equal(material.signingPublicKey, posted.publicKey);
  assert.match(material.signingSeedHex, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.stringify(posted).includes(material.signingSeedHex), false, 'the seed never travels in the clear');
  await assert.rejects(openKeyEnvelope(wrapPair.privateKey, wrapPair.publicKey, envelope, 'tendriller-mcp-keys/v1', 'pg1234567890:notes-app:other'));
});

test('disconnectHostedMcpGrant deletes the sealed seed, then removes the account from the log', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${String(url).replace('https://page.example/p/', '')}`);
    return new Response(JSON.stringify({ disconnected: true }), { status: 200 });
  };
  // The arguments travel as one array, as a Chronolog owner client takes them
  const session = { extensions: { async call(name, args) { assert.ok(Array.isArray(args)); calls.push(`${name} ${args.join(' ')}`); return {}; } } };
  await disconnectHostedMcpGrant({ runtime: runtimeFor(), session, grantId: 'og_test_grant', fetchImpl });
  assert.deepEqual(calls, ['DELETE _tendril/mcp/og_test_grant', 'admission.removeAccount mcp:og_test_grant']);
});

test('enableHostedMcp registers the agents panel connector and disconnector until closed', async () => {
  const registered = { connect: null, disconnect: null };
  const runtime = {
    ...runtimeFor(),
    agents: {
      async refresh() {},
      registerMcpConnector(fn) { registered.connect = fn; return () => { registered.connect = null; }; },
      registerMcpDisconnector(fn) { registered.disconnect = fn; return () => { registered.disconnect = null; }; },
    },
  };
  const stop = new AbortController();
  enableHostedMcp({ runtime, label: 'Notes', signal: stop.signal, fetchImpl: async () => new Response('{}') });
  assert.equal(typeof registered.connect, 'function');
  assert.equal(typeof registered.disconnect, 'function');
  stop.abort();
  assert.equal(registered.connect, null);
  assert.equal(registered.disconnect, null);
});
