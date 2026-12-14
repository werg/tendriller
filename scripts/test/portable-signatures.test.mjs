import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { mldsa65PublicKeyFromSeedSync, signMLDSA65Sync, verifyMLDSA65, SIGNING_CONTEXT as CHRONOLOG_CONTEXT } from '@chronolog/peer-session/signing';
import { SIGNING_CONTEXT, signingPublicKey, signBytes, verifyBytes } from '../../contract/signatures.mjs';

test('portable signing is interoperable with Chronolog and binds the fixed FIPS context', async () => {
  const message = new TextEncoder().encode('A system notice bound to its intended purpose');
  const seed = new Uint8Array(32).fill(7), publicKey = signingPublicKey(seed);
  const signature = signBytes(seed, message);
  assert.equal(SIGNING_CONTEXT, CHRONOLOG_CONTEXT);
  assert.equal(publicKey.length, 1952);
  assert.equal(signature.length, 3309);
  assert.deepEqual(publicKey, mldsa65PublicKeyFromSeedSync(seed));
  assert.equal(await verifyMLDSA65(publicKey, message, signature), true);
  assert.equal(verifyBytes(publicKey, message, signMLDSA65Sync(seed, message)), true);
  assert.notDeepEqual(signBytes(seed, message), signature, 'signatures use fresh randomness');
  assert.deepEqual(seed, new Uint8Array(32).fill(7), 'caller-owned seeds survive signing');
  assert.equal(verifyBytes(publicKey, new Uint8Array([0]), signature), false);
  assert.equal(verifyBytes(signingPublicKey(new Uint8Array(32).fill(8)), message, signature), false);
  for (const n of [0, 32, 1951, 1953]) assert.equal(verifyBytes(new Uint8Array(n), message, signature), false);
  for (const n of [0, 64, 3308, 3310]) assert.equal(verifyBytes(publicKey, message, new Uint8Array(n)), false);
  const changed = signature.slice(); changed[100] ^= 1;
  assert.equal(verifyBytes(publicKey, message, changed), false);
  for (const n of [0, 31, 33, 48]) assert.throws(() => signBytes(new Uint8Array(n), message), /32 bytes/u);
  const pair = ml_dsa65.keygen(seed);
  try {
    const wrongContext = ml_dsa65.sign(message, pair.secretKey, { context: new TextEncoder().encode('another-purpose') });
    assert.equal(verifyBytes(publicKey, message, wrongContext), false);
    assert.equal(verifyBytes(publicKey, message, ml_dsa65.sign(message, pair.secretKey)), false);
  } finally { pair.secretKey.fill(0); seed.fill(0); }
});

test('browser broadcast imports remain inert without browser globals or the Chronolog runtime', async () => {
  const result = await build({ entryPoints: [new URL('../../contract/broadcasts.mjs', import.meta.url).pathname], bundle: true, format: 'iife', globalName: 'broadcasts', platform: 'browser', write: false, metafile: true });
  const context = {};
  vm.runInNewContext(result.outputFiles[0].text, context);
  assert.equal(typeof context.broadcasts.verifyBroadcastSignature, 'function');
  assert.ok(Object.keys(result.metafile.inputs).every(path => !path.includes('@chronolog/')));
});
