import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64url, bytesToHex, generateWrapKeys, openWrapBytes, openWrapPayload,
  sealWrapBytes, sealWrapPayload, signingPublicKey, signBytes, unbase64url,
  verifyBytes, WRAP_ALGORITHM,
} from '../pq-crypto.mjs';

const message = new TextEncoder().encode('A service record bound to its intended purpose');
const seed = new Uint8Array(32).fill(7);

test('ML-DSA-65 seed identities and hedged signatures bind message and FIPS context', () => {
  const publicKey = signingPublicKey(seed);
  const signature = signBytes(seed, message, 'tendriller/test/v1');
  assert.equal(publicKey.length, 1952);
  assert.equal(signature.length, 3309);
  assert.deepEqual(signingPublicKey(seed.slice()), publicKey);
  assert.deepEqual(seed, new Uint8Array(32).fill(7), 'derivation never destroys caller-owned seed');
  assert.notDeepEqual(signBytes(seed, message, 'tendriller/test/v1'), signature, 'signing uses fresh randomness');
  assert.equal(verifyBytes(publicKey, message, signature, 'tendriller/test/v1'), true);
  assert.equal(verifyBytes(publicKey, message, signature, 'tendriller/other/v1'), false);
  assert.equal(verifyBytes(publicKey, new Uint8Array([0]), signature, 'tendriller/test/v1'), false);
  assert.equal(verifyBytes(signingPublicKey(new Uint8Array(32).fill(8)), message, signature, 'tendriller/test/v1'), false);
  for (const n of [0, 32, 1951, 1953]) assert.equal(verifyBytes(new Uint8Array(n), message, signature, 'tendriller/test/v1'), false);
  for (const n of [0, 64, 3308, 3310]) assert.equal(verifyBytes(publicKey, message, new Uint8Array(n), 'tendriller/test/v1'), false);
  const changed = signature.slice(); changed[100] ^= 1;
  assert.equal(verifyBytes(publicKey, message, changed, 'tendriller/test/v1'), false);
  assert.throws(() => signBytes(new Uint8Array(48), message, 'tendriller/test/v1'), /32 bytes/u);
  for (const context of [undefined, '', 1, 'a'.repeat(256), '漢'.repeat(86)]) {
    assert.throws(() => signBytes(seed, message, context), /context/u);
    assert.equal(verifyBytes(publicKey, message, signature, context), false);
  }
});

test('X-Wing envelopes roundtrip exact JSON and binary bytes with independent encapsulations', async () => {
  const pair = generateWrapKeys(seed), savedSeed = pair.privateKey.slice();
  assert.equal(pair.publicKey.length, 2432);
  assert.deepEqual(pair.privateKey, seed);
  const material = { signingSeedHex: bytesToHex(seed), signingPublicKey: bytesToHex(signingPublicKey(seed)) };
  const envelope = await sealWrapPayload(pair.publicKey, material, 'mcp-keys:page:application:grant');
  assert.equal(envelope.alg, WRAP_ALGORITHM);
  assert.equal(envelope.enc.length, 2240);
  assert.deepEqual(await openWrapPayload(pair.privateKey, pair.publicKey, envelope, 'mcp-keys:page:application:grant'), material);
  const repeated = await sealWrapPayload(pair.publicKey, material, 'mcp-keys:page:application:grant');
  assert.notEqual(repeated.enc, envelope.enc);
  assert.notEqual(repeated.ct, envelope.ct);
  const raw = Uint8Array.from({ length: 4097 }, (_, i) => i % 256);
  const sealed = await sealWrapBytes(pair.publicKey, raw, 'tunnel:page:endpoints');
  assert.deepEqual(await openWrapBytes(pair.privateKey, pair.publicKey, sealed, 'tunnel:page:endpoints'), raw);
  assert.deepEqual(pair.privateKey, savedSeed, 'opening does not destroy retained key material');
  assert.deepEqual(seed, new Uint8Array(32).fill(7));
});

test('X-Wing rejects tampering, wrong recipient, wrong purpose, and obsolete envelopes', async () => {
  const recipient = generateWrapKeys(), stranger = generateWrapKeys();
  const context = 'agent-oauth:account:connection';
  const envelope = await sealWrapPayload(recipient.publicKey, { access_token: 'test-secret' }, context);
  for (const [privateKey, publicKey, scope] of [
    [stranger.privateKey, stranger.publicKey, context],
    [stranger.privateKey, recipient.publicKey, context],
    [recipient.privateKey, stranger.publicKey, context],
    [recipient.privateKey, recipient.publicKey, 'agent-oauth:other:connection'],
    [recipient.privateKey, recipient.publicKey, 'mcp-keys:account:connection'],
  ]) await assert.rejects(() => openWrapPayload(privateKey, publicKey, envelope, scope));
  const editHex = value => (value[0] === '0' ? '1' : '0') + value.slice(1);
  const editBase64 = value => { const bytes = unbase64url(value); bytes[0] ^= 1; return base64url(bytes); };
  for (const mutated of [
    { ...envelope, enc: editHex(envelope.enc) },
    { ...envelope, ct: editBase64(envelope.ct) },
    { ...envelope, iv: editBase64(envelope.iv) },
    { ...envelope, enc: envelope.enc.slice(2) },
    { ...envelope, enc: envelope.enc + '00' },
    { ...envelope, ct: envelope.ct + '=' },
    { ...envelope, alg: 'X25519-HKDF-SHA256-A256GCM' },
    { ...envelope, v: 2 },
    { ...envelope, extra: true },
    { v: 1, epk: '00'.repeat(32), iv: envelope.iv, ct: envelope.ct },
  ]) await assert.rejects(() => openWrapPayload(recipient.privateKey, recipient.publicKey, mutated, context));
  await assert.rejects(() => sealWrapPayload('00'.repeat(32), {}, context), /1216 bytes/u);
  for (const invalid of [undefined, '', 1, 'a'.repeat(8193)]) {
    await assert.rejects(() => sealWrapPayload(recipient.publicKey, {}, invalid), /context/u);
    await assert.rejects(() => openWrapPayload(recipient.privateKey, recipient.publicKey, envelope, invalid), /context/u);
  }
});
