import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSharedSigner, openAgentWrapKeys, reenrollWorkspace } from '../lib/workspace.mjs';

test('reenrollWorkspace preserves existing signing/wrap keys, keeps the replaced credential, releases page refs and never deletes local device stores', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ws-reenroll-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agentDir = join(dir, '.tendriller/agent');
  const pageDir = join(dir, '.tendriller/pages/aaaaaaaaaaaa');
  await mkdir(agentDir, { recursive: true });
  await mkdir(pageDir, { recursive: true });
  const signer = await openSharedSigner(join(agentDir, 'identity.sqlite'), { create: true });
  const wrap = await openAgentWrapKeys(join(agentDir, 'wrap-key.json'), { create: true });

  await writeFile(join(dir, 'tendriller.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.example',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: 'Old bio' },
    pages: { notes: { id: 'aaaaaaaaaaaa' } },
  }, null, 2));
  await writeFile(join(agentDir, 'credential.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.example',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: 'Old bio' },
    token: 'ta_' + 'a'.repeat(32),
    publicKey: signer.publicKey,
    wrapKey: wrap.publicKey,
    pqWrapKey: wrap.pqPublicKey,
  }, null, 2));
  await writeFile(join(pageDir, 'device.sqlite'), 'retained-local-v1-bytes');

  const newCredFile = join(dir, '.tendriller/new-cred.json');
  const newAgentId = 'ag_' + 'b'.repeat(26);
  const newToken = 'ta_' + 'b'.repeat(32);
  await writeFile(newCredFile, JSON.stringify({
    id: newAgentId,
    handle: 'atlas',
    bio: 'New bio',
    token: newToken,
  }));

  const fakeFetch = async (url, init) => {
    if (String(url).endsWith('/api/agent') && init?.headers?.Authorization === `Bearer ${newToken}`) {
      return new Response(JSON.stringify({ id: newAgentId, handle: 'atlas', bio: 'New bio' }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 });
  };

  const result = await reenrollWorkspace(dir, {
    service: 'https://service.example',
    credential: newCredFile,
    fetch: fakeFetch,
  });

  assert.equal(result.reenrolled, true);
  assert.equal(result.publicKey, signer.publicKey, 'Ed25519 signing key must be preserved');
  assert.equal(result.wrapKey, wrap.publicKey, 'X25519 wrap key must be preserved');
  assert.equal(result.pqWrapKey, wrap.pqPublicKey, 'X-Wing wrap key must be preserved');
  assert.deepEqual(result.releasedPageSlugs, ['notes']);
  assert.ok(result.archivedCredential);
  assert.equal(result.archivedPagesFile, undefined, 'no migration archive is written');

  // Local device store must remain untouched and never silently deleted or replaced.
  assert.equal(await readFile(join(pageDir, 'device.sqlite'), 'utf8'), 'retained-local-v1-bytes');

  // New credential and cleared page map saved cleanly.
  const nextCfg = JSON.parse(await readFile(join(dir, 'tendriller.json'), 'utf8'));
  assert.equal(nextCfg.agent.id, newAgentId);
  assert.deepEqual(nextCfg.pages, {});
  const nextCred = JSON.parse(await readFile(join(agentDir, 'credential.json'), 'utf8'));
  assert.equal(nextCred.pqWrapKey, wrap.pqPublicKey);
});

// #160: a previous release wrote wrap-key.json as { publicKey, privateKey } (X25519 only).
async function preQuantumWorkspace(t, wrapRecord) {
  const dir = await mkdtemp(join(tmpdir(), 'ws-reenroll-prepq-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, '.tendriller/agent');
  await mkdir(agentDir, { recursive: true });
  const signer = await openSharedSigner(join(agentDir, 'identity.sqlite'), { create: true });
  await writeFile(join(agentDir, 'wrap-key.json'), JSON.stringify(wrapRecord, null, 2) + '\n', { mode: 0o600 });
  await writeFile(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  await writeFile(join(agentDir, 'credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'a'.repeat(32), publicKey: signer.publicKey, wrapKey: wrapRecord.publicKey }));
  return { dir, agentDir, signer };
}
const ownerReenroll = (dir, registered) => reenrollWorkspace(dir, {
  service: 'https://service.example', owner: 'owner@example.com',
  fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/readiness') return Response.json({ schemaVersion: 1, serviceOrigin: 'https://service.example', mode: 'open',
      environment: { id: 'https://service.example', label: 'Test', kind: 'deployment' },
      creation: { available: true, code: null, message: 'Open', nextAction: 'Proceed' }, writes: { available: true, code: null, message: 'Open', nextAction: 'Proceed' },
      checkedAt: new Date().toISOString(), readinessUrl: 'https://service.example/api/readiness', statusUrl: 'https://service.example/status',
      build: { coreRelease: '0.3.0-rc.17', sourceCommit: '4'.repeat(40), compositionId: 'f'.repeat(64), runtimeId: 'd'.repeat(64) } });
    if (path === '/api/service') return Response.json({ contract: 3, core_release: '0.3.0-rc.17', limits: {}, attestationKey: 'ab'.repeat(32) });
    if (path === '/api/agents' && init?.method === 'POST') {
      registered.push(JSON.parse(init.body));
      return Response.json({ id: 'ag_' + 'c'.repeat(26), handle: 'atlas', token: 'ta_' + 'c'.repeat(32), account_state: 'unclaimed' }, { status: 201 });
    }
    return Response.json({ error: { code: 'not_found', message: path } }, { status: 404 });
  },
});

test('reenroll keeps a valid pre-PQ X25519 wrap key and signer and adds a persisted X-Wing pair (#160)', async t => {
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const pair = await createWrapKeyPair();
  const old = { publicKey: pair.publicKey, privateKey: Buffer.from(pair.privateKey).toString('hex') };
  const { dir, agentDir, signer } = await preQuantumWorkspace(t, old);
  await assert.rejects(openAgentWrapKeys(join(agentDir, 'wrap-key.json')), { code: 'agent_wrap_key_invalid' });

  const registered = [];
  const result = await ownerReenroll(dir, registered);
  assert.equal(result.reenrolled, true);
  assert.equal(result.pqWrapKeyAdded, true);
  assert.equal(result.publicKey, signer.publicKey, 'the signer is unchanged');
  assert.equal(result.wrapKey, old.publicKey, 'the X25519 key is unchanged');
  assert.match(result.pqWrapKey, /^[0-9a-f]{2432}$/);

  const saved = JSON.parse(await readFile(join(agentDir, 'wrap-key.json'), 'utf8'));
  assert.equal(saved.publicKey, old.publicKey);
  assert.equal(saved.privateKey, old.privateKey);
  assert.equal(saved.pqPublicKey, result.pqWrapKey);
  assert.equal((await stat(join(agentDir, 'wrap-key.json'))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(agentDir)).filter(name => name.endsWith('.tmp')), [], 'written atomically');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].wrapKey, old.publicKey);
  assert.equal(registered[0].pqWrapKey, result.pqWrapKey);
  const credential = JSON.parse(await readFile(join(agentDir, 'credential.json'), 'utf8'));
  assert.equal(credential.pqWrapKey, result.pqWrapKey);
  // The upgraded record opens normally afterwards and a second reenroll keeps the same X-Wing key.
  assert.equal((await openAgentWrapKeys(join(agentDir, 'wrap-key.json'))).pqPublicKey, result.pqWrapKey);
  const again = await ownerReenroll(dir, registered);
  assert.equal(again.pqWrapKey, result.pqWrapKey);
  assert.equal(again.pqWrapKeyAdded, undefined);
});

test('reenroll still refuses a damaged classical wrap key without modifying it (#160)', async t => {
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const pair = await createWrapKeyPair(), other = await createWrapKeyPair();
  const damaged = { publicKey: other.publicKey, privateKey: Buffer.from(pair.privateKey).toString('hex') };
  const { dir, agentDir } = await preQuantumWorkspace(t, damaged);
  const before = await readFile(join(agentDir, 'wrap-key.json'), 'utf8');
  await assert.rejects(ownerReenroll(dir, []), { code: 'agent_wrap_key_invalid' });
  assert.equal(await readFile(join(agentDir, 'wrap-key.json'), 'utf8'), before);
});
