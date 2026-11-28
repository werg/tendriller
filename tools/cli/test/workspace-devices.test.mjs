import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { openAgentWrapKeys, openPageDevice, openSharedSigner } from '../lib/workspace.mjs';

test('page devices share the agent signer and one pooled store worker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-devices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signer = await openSharedSigner(join(root, 'agent', 'identity.sqlite'), { create: true });
  const before = NativeBytesStore.poolStatus().stores;
  const devices = [];
  for (const id of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc'])
    devices.push(await openPageDevice({ path: join(root, 'pages', id, 'device.sqlite'), signer, create: true }));
  for (const device of devices) assert.equal(device.identity.publicKey, signer.publicKey);
  const pool = NativeBytesStore.poolStatus();
  assert.equal(pool.stores, before + 3, 'every page store is served by the one pooled worker');
  assert.notEqual(pool.threadId, null);
  for (const device of devices) await device.close();
  assert.equal(NativeBytesStore.poolStatus().stores, before);

  const other = await openSharedSigner(join(root, 'other', 'identity.sqlite'), { create: true });
  await assert.rejects(openPageDevice({ path: join(root, 'pages', 'aaaaaaaaaaaa', 'device.sqlite'), signer: other }),
    'a page device resumes only with the agent signer it was created with');
  const resumed = await openPageDevice({ path: join(root, 'pages', 'aaaaaaaaaaaa', 'device.sqlite'), signer });
  assert.equal(resumed.identity.publicKey, signer.publicKey);
  await resumed.close();
});

// The vendored Chronolog tarball's openNativeDevice does not yet forward managedPqWrapKey
// (Chronolog source does); this turns green once that tarball is revendored.
test('one agent key bundle (Ed25519 + X25519 + X-Wing) is created once and shared by every page device', { todo: 'revendor Chronolog with native managedPqWrapKey forwarding' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signer = await openSharedSigner(join(root, 'agent', 'identity.sqlite'), { create: true });
  const path = join(root, 'agent', 'wrap-key.json');
  const saved = await openAgentWrapKeys(path, { create: true });
  assert.match(saved.publicKey, /^[0-9a-f]{64}$/u);
  assert.match(saved.pqPublicKey, /^[0-9a-f]{2432}$/u);
  assert.deepEqual(await openAgentWrapKeys(path), saved, 'the bundle is created once and reread unchanged');
  const { importWrapPrivateKey } = await import('@chronolog/peer-session');
  const wrapKey = { publicKey: saved.publicKey, privateKey: await importWrapPrivateKey(Uint8Array.from(Buffer.from(saved.privateKey, 'hex'))) };
  const pqWrapKey = { publicKey: saved.pqPublicKey, secretKey: Uint8Array.from(Buffer.from(saved.pqSecretKey, 'hex')) };
  const devices = [];
  for (const id of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'])
    devices.push(await openPageDevice({ path: join(root, 'pages', id, 'device.sqlite'), signer, wrapKey, pqWrapKey, create: true }));
  try {
    for (const device of devices) {
      assert.equal(device.identity.publicKey, signer.publicKey);
      assert.equal(device.wrapKey.publicKey, saved.publicKey);
      assert.equal(device.pqWrapKey?.publicKey, saved.pqPublicKey, 'every page uses the agent X-Wing key, not a per-page key');
    }
  } finally { for (const device of devices) await device.close(); }
});
