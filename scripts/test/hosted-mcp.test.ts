import './helpers/public-sdk.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { openKeyEnvelope } from '../../contract/key-envelope.ts';
import {
  connectHostedMcpGrant,
  disconnectHostedMcpGrant,
  type HostedMcpRuntime,
} from '../../docs/tutorial/shared/helpers/hosted-mcp.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

function unbase64url(encoded: string): Uint8Array {
  const raw = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const runtimeFor = (refreshed = { n: 0 }): HostedMcpRuntime => fake<HostedMcpRuntime>({
  identity: { page: 'pg1234567890', base: 'https://page.example/p/' },
  // The runtime's application binding names its application under `selection` (contract/application.ts)
  application: { selection: { id: 'notes-app' } },
  agents: { async refresh() { refreshed.n++; return fake({}); } },
});

interface PostedGrant {
  grantId: string;
  handle: string;
  publicKey: string;
  capabilities: { write: boolean };
  wrappedKeysBase64: string;
}

test('connectHostedMcpGrant seals a fresh identity to the grant key; the host gets only the sealed seed', async () => {
  const wrapPair = await createWrapKeyPair();
  const refreshed = { n: 0 };
  const captured: { posted: PostedGrant | null } = { posted: null };
  const fetchImpl = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    assert.ok(String(url).endsWith('_tendril/mcp/connect'), `unexpected ${url}`);
    const body = JSON.parse(String(init.body)) as PostedGrant;
    captured.posted = body;
    return new Response(JSON.stringify({ connected: true, grant_id: body.grantId }), { status: 201 });
  };
  await connectHostedMcpGrant({
    runtime: runtimeFor(refreshed), grantId: 'og_test_grant', wrapPublicKey: wrapPair.publicKey,
    handle: 'chatgpt', bio: 'Hosted notes helper', label: 'Notes', writer: false, fetchImpl,
  });
  const sent = present(captured.posted);
  assert.equal(sent.grantId, 'og_test_grant');
  assert.equal(sent.handle, 'chatgpt');
  assert.match(sent.publicKey, /^[a-f0-9]{3904}$/u);
  assert.equal(sent.capabilities.write, false, 'a read-only connection says so (it is a reader on the log)');
  assert.equal(refreshed.n, 1);
  // Only the grant's ML-KEM-768 key opens it, under its exact purpose and context
  const envelope = JSON.parse(new TextDecoder().decode(unbase64url(sent.wrappedKeysBase64)));
  const material = await openKeyEnvelope(
    wrapPair.privateKey, wrapPair.publicKey, envelope,
    'tendriller-mcp-keys/v1', 'pg1234567890:notes-app:og_test_grant',
  ) as { signingPublicKey: string; signingSeedHex: string };
  assert.equal(material.signingPublicKey, sent.publicKey);
  assert.match(material.signingSeedHex, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.stringify(sent).includes(material.signingSeedHex), false, 'the seed never travels in the clear');
  await assert.rejects(openKeyEnvelope(wrapPair.privateKey, wrapPair.publicKey, envelope, 'tendriller-mcp-keys/v1', 'pg1234567890:notes-app:other'));
});

test('disconnectHostedMcpGrant deletes the sealed seed, then removes the account from the log', async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    calls.push(`${init.method ?? 'GET'} ${String(url).replace('https://page.example/p/', '')}`);
    return new Response(JSON.stringify({ disconnected: true }), { status: 200 });
  };
  // The arguments travel as one array, as a Chronolog owner client takes them
  const session = {
    extensions: {
      async call(name: string, args: readonly unknown[] = []) {
        assert.ok(Array.isArray(args));
        calls.push(`${name} ${args.join(' ')}`);
        return {};
      },
    },
  };
  await disconnectHostedMcpGrant({ runtime: runtimeFor(), session, grantId: 'og_test_grant', fetchImpl });
  assert.deepEqual(calls, ['DELETE _tendril/mcp/og_test_grant', 'admission.removeAccount mcp:og_test_grant']);
});
