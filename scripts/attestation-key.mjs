#!/usr/bin/env node
// Generate a host attestation signing identity for the HOST_ATTESTATION_KEY Worker secret.
// Prints the secret JSON on stdout and the public key on stderr. See docs/OPERATIONS.md.
import { signingPublicKey, bytesToHex } from '../contract/pq-crypto.mjs';
import { pathToFileURL } from 'node:url';

/** `{publicKey, privateKey}` as lowercase hex (raw ML-DSA-65 public key, 32-byte secret seed) — the @chronolog/authority exportSigningIdentity format. */
export function createAttestationKey() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  try { return { publicKey: bytesToHex(signingPublicKey(seed)), privateKey: bytesToHex(seed) }; }
  finally { seed.fill(0); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const key = createAttestationKey();
  process.stdout.write(JSON.stringify(key) + '\n');
  process.stderr.write(`HOST_ATTESTATION_KEY public key: ${key.publicKey}\n`);
}
