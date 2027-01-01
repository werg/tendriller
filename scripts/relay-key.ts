#!/usr/bin/env node
// Makes the relay's secrets for one deployment and installs them (docs/RELAY.md), or new ones in place of the old:
//   node scripts/relay-key.ts <staging|production>
// RELAY_GATEWAY_KEY (the service Worker) signs the gateway's daily keys. RELAY_TAG_SECRET (the relay Worker) names the addresses it counts.
// Both go straight to Wrangler, never to disk or the terminal. The signing key's id is written to contract/relay-deployments.ts: commit it,
// since clients believe only the id in their release.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mldsa65PublicKeyFromSeedSync } from '@chronolog/peer-session/signing';

const ROOT = resolve(import.meta.dirname, '..'), LIST = resolve(ROOT, 'contract/relay-deployments.ts');

/** The source of the list with `signer` as the id of `stage`. */
export function withSigner(source: string, stage: string, signer: string): string {
  const line = new RegExp(`^(  ${stage}: )(?:null|'[0-9a-f]{64}')(,)$`, 'mu');
  if (!/^(?:staging|production)$/u.test(stage) || !/^[0-9a-f]{64}$/u.test(signer) || !line.test(source)) throw Error(`No signer of ${stage} to set`);
  return source.replace(line, `$1'${signer}'$2`);
}

export const signerId = (publicKey: Uint8Array): string => createHash('sha256').update(publicKey).digest('hex');

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stage = process.argv[2] ?? '';
  if (process.argv.length !== 3 || !['staging', 'production'].includes(stage)) throw Error('Usage: node scripts/relay-key.ts <staging|production>');
  const install = (name: string, value: string, config: string): void => {
    execFileSync('npx', ['wrangler', 'secret', 'put', name, '--config', config], { cwd: ROOT, input: `${value}\n`, stdio: ['pipe', 'inherit', 'inherit'] });
  };
  const seed = randomBytes(32), id = signerId(mldsa65PublicKeyFromSeedSync(seed)), list = withSigner(readFileSync(LIST, 'utf8'), stage, id);
  install('RELAY_TAG_SECRET', randomBytes(32).toString('hex'), `server/wrangler.relay.${stage}.jsonc`);
  install('RELAY_GATEWAY_KEY', seed.toString('hex'), `server/wrangler.${stage}.jsonc`);
  seed.fill(0);
  writeFileSync(LIST, list);
  console.log(`Installed the relay's secrets for ${stage}. Signer ${id}: commit contract/relay-deployments.ts and deploy`);
}
