// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyMLDSA65 } from '@chronolog/peer-session/signing';
import { hexToBytes, signingPublicKey, signBytes, verifyBytes } from '../../contract/signatures.ts';

test('a signature verifies here and with Chronolog, and not for other bytes, another key or a changed signature', async () => {
  const seed = new Uint8Array(32).fill(7);
  const publicKey = signingPublicKey(seed);
  const message = hexToBytes('00ff10');
  const signature = signBytes(seed, message);
  assert.equal(await verifyBytes(publicKey, message, signature), true);
  assert.equal(await verifyMLDSA65(publicKey, message, signature), true);
  assert.equal(await verifyBytes(publicKey, new Uint8Array([0]), signature), false);
  assert.equal(await verifyBytes(signingPublicKey(new Uint8Array(32).fill(8)), message, signature), false);
  assert.equal(await verifyBytes(publicKey, message, new Uint8Array(signature.length)), false);
  const changed = signature.slice();
  changed[100] ^= 1;
  assert.equal(await verifyBytes(publicKey, message, changed), false);
});
