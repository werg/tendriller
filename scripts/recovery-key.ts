// Run on the offline device. Only the public key and signature leave it.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '@chronolog/peer-session';
import { mldsa65PublicKeyFromSeedSync, signMLDSA65Sync } from '@chronolog/peer-session/signing';

export const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export interface RecoveryRequestBody {
  mode: 'dual' | 'server';
  topic: string;
  log: string;
  revision: string;
  owner: string;
  server: string;
  recovery: string;
  previous: string;
}

export interface RecoveryRequest {
  body: RecoveryRequestBody;
  message: string;
}

export interface RecoveryKeyHandle {
  publicKey: string;
  review(request: RecoveryRequest): string;
  authorize(request: RecoveryRequest, confirmed: string): string;
}

export function recoveryKey(file: string, create: boolean = false): RecoveryKeyHandle {
  if (create) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
  const stat = statSync(file);
  if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077)) throw Error('Use a private 32-byte key file with mode 0600.');
  const seed = readFileSync(file);
  const publicKey = Buffer.from(mldsa65PublicKeyFromSeedSync(seed)).toString('hex');
  return {
    publicKey,
    review({ body, message }: RecoveryRequest): string {
      if (!body || Object.keys(body).length !== 8 || !['dual', 'server'].includes(body.mode) ||
          typeof body.topic !== 'string' || !/^(source|repo\.[a-z][a-z0-9-]{0,47})$/u.test(body.topic) ||
          ![body.log, body.revision, body.owner, body.server, body.recovery].every(digest) ||
          body.previous !== fingerprint(publicKey) || new Set([body.previous, body.owner, body.server, body.recovery]).size !== 4 ||
          message !== 'chronolog/source/recover/v1:' + fingerprint(canonicalJson({ ...body }))) {
        throw Error('Invalid recovery request or wrong offline key.');
      }
      return message;
    },
    authorize(request: RecoveryRequest, confirmed: string): string {
      const message = this.review(request);
      if (confirmed !== message) throw Error('Review the request first and confirm the exact recovery message.');
      return Buffer.from(signMLDSA65Sync(seed, Buffer.from(message))).toString('hex');
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, file, input, confirmed] = process.argv.slice(2);
  if (!action || !file || !['init', 'public', 'review', 'sign'].includes(action)) {
    throw Error('Use init|public KEY or review|sign KEY REQUEST.json [MESSAGE]');
  }
  const key = recoveryKey(file, action === 'init');
  if (action === 'init' || action === 'public') {
    console.error('Public key SHA-256', fingerprint(key.publicKey));
    console.log(key.publicKey);
  } else {
    if (!input) throw Error('Use review|sign KEY REQUEST.json [MESSAGE]');
    const request = JSON.parse(readFileSync(input, 'utf8')) as RecoveryRequest;
    if (action === 'review') {
      key.review(request);
      console.log(JSON.stringify(request.body, null, 2), request.message);
    } else {
      if (!confirmed) throw Error('Review the request first and confirm the exact recovery message.');
      console.log(key.authorize(request, confirmed));
    }
  }
}
