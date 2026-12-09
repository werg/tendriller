import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportSigningPrivateKey } from '@chronolog/peer-session';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { openAgentWrapKeys, openSharedSigner } from '../lib/workspace.mjs';

test('the agent signing key is made once, kept private, and is the page-log identity every page opens', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-signer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'agent', 'signing-key.json');
  await assert.rejects(openSharedSigner(path), { code: 'agent_signer_missing' }, 'a missing key is never made silently');
  const signer = await openSharedSigner(path, { create: true });
  assert.match(signer.publicKey, /^[0-9a-f]{3904}$/u);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const again = await openSharedSigner(path);
  assert.equal(again.publicKey, signer.publicKey, 'the key is reread unchanged');
  // As docs/tutorial/shared/native-page.mjs `agentLogIdentity` opens each page's log
  const wrap = await openAgentWrapKeys(join(root, 'agent', 'wrap-key.json'), { create: true });
  const seed = await exportSigningPrivateKey(again.privateKey);
  const identity = createLogIdentity({ signingSeed: seed, wrapSeed: Uint8Array.from(Buffer.from(wrap.privateKey, 'hex')) });
  assert.equal(identity.publicKeyHex, signer.publicKey);
  assert.equal(Buffer.from(identity.wrapPublicKey).toString('hex'), wrap.publicKey);

  const other = join(root, 'other', 'signing-key.json');
  const { publicKey } = await openSharedSigner(other, { create: true });
  await writeFile(other, JSON.stringify({ publicKey, privateKey: '11'.repeat(32) }), { mode: 0o600 });
  await assert.rejects(openSharedSigner(other), { code: 'agent_signer_invalid' }, 'a seed that does not derive its public key is refused');
});

test('one ML-KEM-768 key pair is shared by every page', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'agent', 'wrap-key.json');
  const saved = await openAgentWrapKeys(path, { create: true });
  assert.match(saved.publicKey, /^[0-9a-f]{2368}$/u);
  assert.match(saved.privateKey, /^[0-9a-f]{128}$/u);
  assert.deepEqual(await openAgentWrapKeys(path), saved, 'the bundle is created once and reread unchanged');
});
