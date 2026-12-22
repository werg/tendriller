import assert from 'node:assert/strict';
import test from 'node:test';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { KEY_ENVELOPE_ALGORITHM, openKeyBytes, openKeyEnvelope, sealKeyBytes, sealKeyEnvelope } from '../../contract/key-envelope.mjs';

test('ML-KEM-768 handoffs authenticate the recipient, purpose, full context and ciphertext', async () => {
  const recipient = await createWrapKeyPair(), other = await createWrapKeyPair();
  const material = { signingSeedHex: 'a3'.repeat(32), signingPublicKey: 'b4'.repeat(1952) };
  const domain = 'tendriller-mcp-keys/v1', context = 'page:application:grant';
  try {
    const sealed = await sealKeyEnvelope(recipient.publicKey, material, domain, context);
    assert.deepEqual(Object.keys(sealed).sort(), ['alg', 'ct', 'enc', 'v']);
    assert.equal(sealed.alg, KEY_ENVELOPE_ALGORITHM);
    assert.equal(sealed.enc.length, 2176);
    const open = (value = sealed, purpose = domain, target = context) =>
      openKeyEnvelope(recipient.privateKey, recipient.publicKey, value, purpose, target);
    assert.deepEqual(await open(), material);
    await assert.rejects(open(sealed, 'tendriller-agent-oauth/v1'));
    await assert.rejects(open(sealed, domain, context + ':another-grant'));
    await assert.rejects(openKeyEnvelope(other.privateKey, other.publicKey, sealed, domain, context));
    await assert.rejects(openKeyEnvelope(other.privateKey, recipient.publicKey, sealed, domain, context));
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
    ]) await assert.rejects(open(/** @type {any} any: each envelope here is deliberately invalid */ (invalid)));
  } finally { recipient.privateKey.fill(0); other.privateKey.fill(0); }
});

test('ML-KEM-768 handoff sealing requires the complete wrapping key and a purpose', async () => {
  const recipient = await createWrapKeyPair();
  try {
    for (const publicKey of [recipient.publicKey.slice(0, 64), recipient.publicKey.toUpperCase(), recipient.publicKey + '00']) {
      await assert.rejects(sealKeyEnvelope(publicKey, {}, 'purpose', 'context'));
    }
    await assert.rejects(sealKeyEnvelope(recipient.publicKey, {}, '', 'context'));
    await assert.rejects(sealKeyEnvelope(recipient.publicKey, {}, 'purpose', ''));
    for (const [domain, context] of [
      [undefined, 'context'], [1, 'context'], ['a'.repeat(257), 'context'], ['漢'.repeat(86), 'context'],
      ['purpose', undefined], ['purpose', 1], ['purpose', 'a'.repeat(16385)], ['purpose', '漢'.repeat(5462)],
    ]) await assert.rejects(sealKeyEnvelope(recipient.publicKey, {}, /** @type {any} any: deliberately invalid, a domain or context of the wrong type */ (domain), /** @type {any} any: deliberately invalid, likewise */ (context)));
  } finally { recipient.privateKey.fill(0); }
});

test('ML-KEM-768 binary handoffs preserve caller-owned inputs and bound allocation before encryption', async () => {
  const pair = await createWrapKeyPair(), savedSeed = pair.privateKey.slice();
  const raw = Uint8Array.from({ length: 4097 }, (_, i) => i % 256), saved = raw.slice();
  const domain = 'tendriller-tunnel/v1', context = 'page:recipient:sender';
  try {
    const pending = sealKeyBytes(pair.publicKey, raw, domain, context);
    raw.fill(0);
    const sealed = await pending;
    assert.deepEqual(await openKeyBytes(pair.privateKey, pair.publicKey, JSON.stringify(sealed), domain, context), saved);
    const repeated = await sealKeyBytes(pair.publicKey, saved, domain, context);
    assert.notEqual(repeated.enc, sealed.enc);
    assert.notEqual(repeated.ct, sealed.ct);
    assert.deepEqual(pair.privateKey, savedSeed, 'opening does not destroy a retained caller key');
    await assert.rejects(sealKeyBytes(pair.publicKey, new Uint8Array(2 * 1024 * 1024), domain, context), /bounded plaintext/u);
    await assert.rejects(openKeyBytes(pair.privateKey, pair.publicKey, ' '.repeat(2 * 1024 * 1024 + 4097), domain, context), /envelope/u);
    await assert.rejects(openKeyBytes(pair.privateKey, pair.publicKey, { ...sealed, ct: 'a'.repeat(2 * 1024 * 1024 + 1) }, domain, context), /envelope/u);
    await assert.rejects(sealKeyEnvelope(pair.publicKey, undefined, domain, context), /JSON payload/u);
  } finally { pair.privateKey.fill(0); savedSeed.fill(0); }
});
