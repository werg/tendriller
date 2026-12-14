import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { build } from '../lib/esbuild.mjs';
import { mldsa65PublicKeyFromSeedSync, signMLDSA65Sync, verifyMLDSA65, SIGNING_CONTEXT as CHRONOLOG_CONTEXT } from '@chronolog/peer-session/signing';
import { SIGNING_CONTEXT, hexToBytes, signingPublicKey, signBytes, verifyBytes } from '../../contract/signatures.mjs';
import { verifyBroadcastSignature } from '../../contract/broadcasts.mjs';
import { SIGNING_ALGORITHM as CODEC_ALGORITHM, SIGNING_PUBLIC_KEY_BYTES as CODEC_KEY_BYTES } from '../../contract/broadcast-codec.mjs';

// Signatures the old path made (@noble/post-quantum 0.7.1, before broadcasts moved to Chronolog's
// mldsa65.wasm): FIPS 204 with the same context, so they verify unchanged
const old = JSON.parse(readFileSync(new URL('../../test/fixtures/signatures/noble-mldsa65.json', import.meta.url), 'utf8'));

test('broadcast signatures are Chronolog\'s ML-DSA-65: byte-compatible with the old path, bound to the fixed FIPS context', async () => {
  const message = hexToBytes(old.messageHex);
  const seed = hexToBytes(old.seedHex), publicKey = signingPublicKey(seed);
  assert.equal(SIGNING_CONTEXT, CHRONOLOG_CONTEXT);
  assert.equal(SIGNING_CONTEXT, old.context);
  assert.equal(CODEC_ALGORITHM, 'ML-DSA-65');
  assert.equal(CODEC_KEY_BYTES, publicKey.length);
  // The same key from the same seed, and the old path's signature verifies on the new one
  assert.equal(publicKey.length, 1952);
  assert.equal(Buffer.from(publicKey).toString('hex'), old.publicKeyHex);
  assert.deepEqual(publicKey, mldsa65PublicKeyFromSeedSync(seed));
  assert.equal(await verifyBytes(publicKey, message, hexToBytes(old.signatureHex)), true);
  // A new signature verifies, with Chronolog's verifier too
  const signature = signBytes(seed, message);
  assert.equal(signature.length, 3309);
  assert.equal(await verifyMLDSA65(publicKey, message, signature), true);
  assert.equal(await verifyBytes(publicKey, message, signature), true);
  assert.equal(await verifyBytes(publicKey, message, signMLDSA65Sync(seed, message)), true);
  assert.notDeepEqual(signBytes(seed, message), signature, 'signatures use fresh randomness');
  assert.deepEqual(seed, new Uint8Array(32).fill(7), 'caller-owned seeds survive signing');
  // Another context, or none, never verifies
  assert.equal(await verifyBytes(publicKey, message, hexToBytes(old.wrongContextSignatureHex)), false);
  assert.equal(await verifyBytes(publicKey, message, hexToBytes(old.noContextSignatureHex)), false);
  assert.equal(await verifyBytes(publicKey, new Uint8Array([0]), signature), false);
  assert.equal(await verifyBytes(signingPublicKey(new Uint8Array(32).fill(8)), message, signature), false);
  for (const n of [0, 32, 1951, 1953]) assert.equal(await verifyBytes(new Uint8Array(n), message, signature), false);
  for (const n of [0, 64, 3308, 3310]) assert.equal(await verifyBytes(publicKey, message, new Uint8Array(n)), false);
  const changed = signature.slice(); changed[100] ^= 1;
  assert.equal(await verifyBytes(publicKey, message, changed), false);
  for (const n of [0, 31, 33, 48]) assert.throws(() => signBytes(new Uint8Array(n), message), /32 bytes/u);
});

test('a broadcast the old path signed still verifies; a tampered one does not', async () => {
  const issuer = old.broadcast.payload.issuer;
  assert.deepEqual(await verifyBroadcastSignature(old.broadcast, [old.broadcastKey], { issuer }), { valid: true, kid: old.broadcastKey.kid });
  const tampered = { ...old.broadcast, payload: { ...old.broadcast.payload, title: 'Changed' } };
  assert.equal((await verifyBroadcastSignature(tampered, [old.broadcastKey], { issuer })).reason, 'signature_mismatch');
});

test('the browser runtime\'s broadcast codec carries no ML-DSA implementation and stays inert', async () => {
  const result = await build({ entryPoints: [new URL('../../contract/broadcast-codec.mjs', import.meta.url).pathname], bundle: true, format: 'iife', globalName: 'broadcasts', platform: 'browser', write: false, metafile: true });
  const context = {};
  vm.runInNewContext(result.outputFiles[0].text, context);
  assert.equal(typeof context.broadcasts.evaluateBroadcastMatch, 'function');
  assert.deepEqual(Object.keys(result.metafile.inputs).filter(path => /@chronolog\/|@noble\//u.test(path)), []);
});
