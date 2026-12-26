#!/usr/bin/env node
// Generate a host attestation signing identity for the HOST_ATTESTATION_KEY Worker secret.
// Prints the secret JSON on stdout and the public key on stderr. See docs/OPERATIONS.md.
import { randomBytes } from 'node:crypto';
import { mldsa65PublicKeyFromSeedSync } from '@chronolog/peer-session/signing';
import { pathToFileURL } from 'node:url';

export interface AttestationKey {
  publicKey: string;
  privateKey: string;
}

/** `{publicKey, privateKey}` as lowercase hex (ML-DSA-65 public key, compact 32-byte private seed) — the @chronolog/peer-session/signing exportSigningIdentity format. */
export function createAttestationKey(): AttestationKey {
  const seed = randomBytes(32);
  try {
    return {
      publicKey: Buffer.from(mldsa65PublicKeyFromSeedSync(seed)).toString('hex'),
      privateKey: seed.toString('hex'),
    };
  } finally {
    seed.fill(0);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const key = createAttestationKey();
  process.stdout.write(JSON.stringify(key) + '\n');
  process.stderr.write(`HOST_ATTESTATION_KEY public key: ${key.publicKey}\n`);
}
