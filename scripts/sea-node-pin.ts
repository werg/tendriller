// The Node.js every single-file executable (SEA) is built on: one committed version and the SHA-256 of each platform's
// official download (scripts/sea-node.json, written by scripts/pin-sea-node.ts after verifying Node's signed SHASUMS256.txt).
// Nothing here trusts the network: a download is accepted only when its bytes hash to the committed value.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export interface SeaPlatformSpec {
  archive: (version: string) => string;
  member: (version: string) => string | null;
  executable: string;
}

export interface SeaNodePlatformPin {
  archive: string;
  sha256: string;
  member: string | null;
}

export interface SeaNodePin {
  format: string;
  version: string;
  baseUrl: string;
  signers: string[];
  shasums: { sha256: string; signedBy: string };
  platforms: Record<string, SeaNodePlatformPin>;
}

export const SEA_NODE_PIN_FILE = fileURLToPath(new URL('./sea-node.json', import.meta.url));
/** Platforms the release ships an executable for, and where Node publishes each one's official binary. */
export const SEA_PLATFORMS: Readonly<Record<string, SeaPlatformSpec>> = Object.freeze({
  'linux-x64': { archive: v => `node-v${v}-linux-x64.tar.gz`, member: v => `node-v${v}-linux-x64/bin/node`, executable: 'tendril-linux-x64' },
  'linux-arm64': { archive: v => `node-v${v}-linux-arm64.tar.gz`, member: v => `node-v${v}-linux-arm64/bin/node`, executable: 'tendril-linux-arm64' },
  'darwin-x64': { archive: v => `node-v${v}-darwin-x64.tar.gz`, member: v => `node-v${v}-darwin-x64/bin/node`, executable: 'tendril-darwin-x64' },
  'darwin-arm64': { archive: v => `node-v${v}-darwin-arm64.tar.gz`, member: v => `node-v${v}-darwin-arm64/bin/node`, executable: 'tendril-darwin-arm64' },
  'win32-x64': { archive: () => 'win-x64/node.exe', member: () => null, executable: 'tendril-win32-x64.exe' },
});

const SHA256 = /^[0-9a-f]{64}$/u;
const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The committed pin, checked for shape: exact platform set, a SHA-256 for each, and the signed-checksums provenance. */
export function readSeaNodePin(file: string = SEA_NODE_PIN_FILE): Readonly<SeaNodePin> {
  const pin = JSON.parse(readFileSync(file, 'utf8')) as SeaNodePin;
  if (pin.format !== 'tendriller-sea-node/v1' || !/^\d+\.\d+\.\d+$/u.test(pin.version ?? '') || pin.baseUrl !== `https://nodejs.org/dist/v${pin.version}` ||
      !Array.isArray(pin.signers) || !pin.signers.length || pin.signers.some(item => !/^[0-9A-F]{40}$/u.test(item)) ||
      !SHA256.test(pin.shasums?.sha256 ?? '') || !pin.signers.includes(pin.shasums?.signedBy) ||
      JSON.stringify(Object.keys(pin.platforms ?? {}).sort()) !== JSON.stringify(Object.keys(SEA_PLATFORMS).sort())) {
    throw fail('sea_node_pin_invalid', 'scripts/sea-node.json must pin one Node version, its signed-checksums provenance and every shipped platform.');
  }
  for (const [platform, spec] of Object.entries(SEA_PLATFORMS)) {
    const entry = pin.platforms[platform];
    if (!entry || entry.archive !== spec.archive(pin.version) || entry.member !== spec.member(pin.version) || !SHA256.test(entry.sha256 ?? '')) {
      throw fail('sea_node_pin_invalid', `scripts/sea-node.json does not pin the official ${platform} download for Node v${pin.version}.`);
    }
  }
  return Object.freeze(pin);
}

/** One regular file of an (uncompressed) tar, by exact path; Node's archives hold symlinks that a strict extractor refuses, so only the member is read. */
export function tarMember(tar: Uint8Array | Buffer, member: string): Buffer | null {
  const buf = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength);
  const text = (header: Buffer, start: number, end: number): string => header.subarray(start, end).toString('utf8').replace(/\0.*$/su, '');
  for (let offset = 0, longName: string | null = null; offset + 512 <= buf.length;) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = parseInt(text(header, 124, 136).trim() || '0', 8);
    const type = text(header, 156, 157);
    const data = buf.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = text(data, 0, data.length); continue; }
    if (type === 'x' || type === 'g') {
      const line = data.toString('utf8').split('\n').find(item => item.includes(' path='));
      if (line) longName = line.slice(line.indexOf(' path=') + 6);
      continue;
    }
    const name = (longName ?? [text(header, 345, 500), text(header, 0, 100)].filter(Boolean).join('/')).replace(/^\.\//u, '');
    longName = null;
    if (name === member && (type === '' || type === '0')) return data;
  }
  return null;
}

/** The Node binary bytes for `platform`, from the pinned official download once its SHA-256 matches the pin. */
export function pinnedNodeBinary(pin: Readonly<SeaNodePin>, platform: string, archiveBytes: Uint8Array | ArrayBuffer): Buffer {
  const entry = pin.platforms[platform];
  if (!entry) throw fail('sea_platform_unknown', `No pinned Node for ${platform}.`);
  const bytes = archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes);
  if (sha256Hex(bytes) !== entry.sha256) {
    throw fail('sea_node_mismatch', `The Node download for ${platform} does not match the pinned SHA-256 (${entry.archive}); refusing to build on it.`);
  }
  if (entry.member === null) return Buffer.from(bytes);
  const binary = tarMember(gunzipSync(bytes, { maxOutputLength: 1024 * 1024 * 1024 }), entry.member);
  if (!binary) throw fail('sea_node_mismatch', `${entry.archive} does not contain ${entry.member}.`);
  return Buffer.from(binary);
}

/** Download (or read from `cacheDirectory`) the pinned archive for `platform`; the cache is verified on every use. */
export async function fetchPinnedNode(
  pin: Readonly<SeaNodePin>,
  platform: string,
  { cacheDirectory, fetcher = globalThis.fetch }: { cacheDirectory?: string; fetcher?: typeof fetch } = {},
): Promise<Buffer> {
  const entry = pin.platforms[platform];
  if (!entry) throw fail('sea_platform_unknown', `No pinned Node for ${platform}.`);
  const cached = cacheDirectory ? join(cacheDirectory, entry.sha256) : null;
  if (cached && existsSync(cached)) {
    const bytes = readFileSync(cached);
    if (sha256Hex(bytes) === entry.sha256) return pinnedNodeBinary(pin, platform, bytes);
  }
  const response = await fetcher(`${pin.baseUrl}/${entry.archive}`, { signal: AbortSignal.timeout(300_000), redirect: 'error' });
  if (!response.ok) throw fail('sea_node_unavailable', `Could not download ${entry.archive} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const binary = pinnedNodeBinary(pin, platform, bytes);   // verified before anything is kept
  if (cached) { mkdirSync(dirname(cached), { recursive: true }); writeFileSync(`${cached}.tmp`, bytes); renameSync(`${cached}.tmp`, cached); }
  return binary;
}
