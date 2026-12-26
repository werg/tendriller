// Pin the Node.js the single-file executable (SEA) is built on: one version and the SHA-256 of each platform's official
// download, in the committed scripts/sea-node.json. The checksums are taken from nodejs.org's SHASUMS256.txt only after its
// detached OpenPGP signature verifies against Node's release keys, whose primary fingerprints are committed in the same file
// (so a swapped key list is a visible diff, not a silent change). The build trusts only the committed file.
//
//   node scripts/pin-sea-node.ts 24.24.0                 re-pin (or bump) the version; signers stay as committed
//   node scripts/pin-sea-node.ts 24.24.0 --refresh-signers   also replace the signer list from nodejs/release-keys (review the diff)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEA_NODE_PIN_FILE, SEA_PLATFORMS, type SeaNodePin, type SeaNodePlatformPin } from './sea-node-pin.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const get = async (url: string): Promise<Buffer> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw Error(`${url} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};

/** The primary-key fingerprint of the good signature on `file`, verified with only `keyFiles` imported. */
export function verifySignature({ file, signature, keys }: { file: string; signature: string; keys: Buffer[] }): string {
  const home = ownedTempDir('sea-gnupg-');
  try {
    const env = { ...process.env, GNUPGHOME: home };
    for (const key of keys) execFileSync('gpg', ['--batch', '--quiet', '--import'], { env, input: key, stdio: ['pipe', 'ignore', 'ignore'] });
    const status = execFileSync('gpg', ['--batch', '--status-fd', '1', '--verify', signature, file], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const valid = status.split('\n').find(line => line.startsWith('[GNUPG:] VALIDSIG '));
    if (!valid) throw Error('No valid signature on SHASUMS256.txt');
    const fields = valid.split(' ');
    const fingerprint = fields[fields.length - 1];
    if (!fingerprint) throw Error('No signer fingerprint on VALIDSIG line');
    return fingerprint;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [version, ...flags] = process.argv.slice(2);
  if (!version || !/^\d+\.\d+\.\d+$/u.test(version)) throw Error('Usage: node scripts/pin-sea-node.ts <node version, for example 24.24.0> [--refresh-signers]');
  let previous: Partial<SeaNodePin> = {};
  try { previous = JSON.parse(readFileSync(SEA_NODE_PIN_FILE, 'utf8')) as Partial<SeaNodePin>; } catch { /* first pin */ }
  let signers = previous.signers;
  if (flags.includes('--refresh-signers') || !signers?.length) {
    signers = (await get('https://raw.githubusercontent.com/nodejs/release-keys/main/keys.list'))
      .toString('utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^[0-9A-F]{40}$/u.test(line));
  }
  if (!signers.length) throw Error('No Node release signer fingerprints.');
  const base = `https://nodejs.org/dist/v${version}`;
  const sums = await get(`${base}/SHASUMS256.txt`);
  const signature = await get(`${base}/SHASUMS256.txt.sig`);
  const keys = await Promise.all(signers.map(fingerprint => get(`https://raw.githubusercontent.com/nodejs/release-keys/main/keys/${fingerprint}.asc`).catch(() => null)));
  const directory = ownedTempDir('sea-pin-');
  let signedBy: string;
  try {
    writeFileSync(join(directory, 'SHASUMS256.txt'), sums);
    writeFileSync(join(directory, 'SHASUMS256.txt.sig'), signature);
    signedBy = verifySignature({
      file: join(directory, 'SHASUMS256.txt'),
      signature: join(directory, 'SHASUMS256.txt.sig'),
      keys: keys.filter((key): key is Buffer => key !== null),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  if (!signers.includes(signedBy)) throw Error(`SHASUMS256.txt is signed by ${signedBy}, which is not one of the committed Node release signers.`);
  const lines = new Map<string, string>();
  for (const line of sums.toString('utf8').split('\n')) {
    const [hash, name] = line.trim().split(/\s+/u);
    if (hash && name) lines.set(name, hash);
  }
  const platforms: Record<string, SeaNodePlatformPin> = {};
  for (const [platform, spec] of Object.entries(SEA_PLATFORMS)) {
    const archive = spec.archive(version);
    const sha = lines.get(archive);
    if (!sha) throw Error(`SHASUMS256.txt does not list ${archive}`);
    platforms[platform] = { archive, sha256: sha, member: spec.member(version) };
  }
  const pin: SeaNodePin = { format: 'tendriller-sea-node/v1', version, baseUrl: base, signers, shasums: { sha256: sha256(sums), signedBy }, platforms };
  writeFileSync(SEA_NODE_PIN_FILE, JSON.stringify(pin, null, 2) + '\n');
  console.log(`Pinned Node v${version} for ${Object.keys(platforms).join(', ')}; SHASUMS256.txt signed by ${signedBy}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
