import assert from 'node:assert/strict';
import test from 'node:test';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { KEY_ENVELOPE_ALGORITHM, openKeyEnvelope, sealKeyEnvelope } from '../../contract/key-envelope.mjs';

test('X-Wing handoffs authenticate the recipient, purpose, full context and ciphertext', async () => {
  const recipient = await createWrapKeyPair(), other = await createWrapKeyPair();
  const material = { signingSeedHex: 'a3'.repeat(32), signingPublicKey: 'b4'.repeat(1952) };
  const domain = 'tendriller-mcp-keys/v1', context = 'page:application:grant';
  try {
    const sealed = await sealKeyEnvelope(recipient.publicKey, material, domain, context);
    assert.deepEqual(Object.keys(sealed).sort(), ['alg', 'ct', 'enc', 'v']);
    assert.equal(sealed.alg, KEY_ENVELOPE_ALGORITHM);
    assert.equal(sealed.enc.length, 2240);
    const open = (value = sealed, purpose = domain, target = context) =>
      openKeyEnvelope(recipient.privateKey, recipient.publicKey, value, purpose, target);
    assert.deepEqual(await open(), material);
    await assert.rejects(open(sealed, 'tendriller-agent-oauth/v1'));
    await assert.rejects(open(sealed, domain, context + ':another-grant'));
    await assert.rejects(openKeyEnvelope(other.privateKey, other.publicKey, sealed, domain, context));
    await assert.rejects(openKeyEnvelope(recipient.privateKey, other.publicKey, sealed, domain, context));
    const bytes = Buffer.from(sealed.ct, 'base64url'); bytes[0] ^= 1;
    await assert.rejects(open({ ...sealed, ct: bytes.toString('base64url') }));
    await assert.rejects(open({ ...sealed, enc: (sealed.enc[0] === '0' ? '1' : '0') + sealed.enc.slice(1) }));
    for (const invalid of [
      { ...sealed, alg: 'X25519/HKDF-SHA256/AES-256-GCM' },
      { ...sealed, enc: '00'.repeat(32) },
      { ...sealed, ct: sealed.ct + '=' },
      { ...sealed, ct: 'AA' },
      { ...sealed, v: 2 },
      { ...sealed, iv: 'extra' },
    ]) await assert.rejects(open(invalid));
  } finally { recipient.privateKey.fill(0); other.privateKey.fill(0); }
});

test('X-Wing handoff sealing requires the complete wrapping key and a purpose', async () => {
  const recipient = await createWrapKeyPair();
  try {
    for (const publicKey of [recipient.publicKey.slice(0, 64), recipient.publicKey.toUpperCase(), recipient.publicKey + '00']) {
      await assert.rejects(sealKeyEnvelope(publicKey, {}, 'purpose', 'context'));
    }
    await assert.rejects(sealKeyEnvelope(recipient.publicKey, {}, '', 'context'));
    await assert.rejects(sealKeyEnvelope(recipient.publicKey, {}, 'purpose', ''));
  } finally { recipient.privateKey.fill(0); }
});
