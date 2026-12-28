// Node built-ins only.
import assert from 'node:assert/strict';
import { readFileSync, appendFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/u;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const NPM_TARBALL_URL = /^https:\/\/registry\.npmjs\.org\/@chronolog\/peer-session\/-\/peer-session-[^/]+\.tgz$/u;

type SessionPinSpec =
  | { kind: 'file'; pin: string; archive: string; bytes: Buffer }
  | { kind: 'npm'; pin: string; dir: string };

interface SessionProvenance {
  format?: string;
  repository?: string;
  source?: string;
  sourceTree?: string;
  dirty?: boolean;
  profile?: string;
  zeroNativeBuild?: boolean;
}

// The one Chronolog pin: package.json's @chronolog/peer-session spec — either an
// exact npm version (verified via package-lock.json + installed node_modules) or
// an in-checkout `file:*.tgz` archive (for local tarball testing).
function sessionPinSpec(root: string): SessionPinSpec {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const pin = pkg.devDependencies?.['@chronolog/peer-session'] ?? pkg.dependencies?.['@chronolog/peer-session'];
  if (typeof pin === 'string' && pin.startsWith('file:') && pin.endsWith('.tgz')) {
    const archive = resolve(root, pin.slice(5));
    const within = relative(root, archive);
    assert(within && !within.startsWith('..') && !isAbsolute(within), 'SESSION_ARCHIVE_MUST_BE_IN_CHECKOUT');
    const actualWithin = relative(realpathSync(root), realpathSync(archive));
    assert(actualWithin && !actualWithin.startsWith('..') && !isAbsolute(actualWithin), 'SESSION_ARCHIVE_MUST_BE_IN_CHECKOUT');
    return { kind: 'file', pin, archive, bytes: readFileSync(archive) };
  }
  if (typeof pin === 'string' && EXACT_VERSION.test(pin)) {
    return { kind: 'npm', pin, dir: resolve(root, 'node_modules/@chronolog/peer-session') };
  }
  assert.fail('LOCAL_SESSION_ARCHIVE_PIN_REQUIRED');
}

// Verify that package-lock.json locks the pinned @chronolog/peer-session entry
// with SHA-512 integrity (matching bytes on disk for `file:` or the npm registry URL for npm).
export function readLockedSessionArchive(root: string = resolve(import.meta.dirname, '..')): Readonly<{ archive: string; sha256: string }> {
  const spec = sessionPinSpec(root);
  const lockfile = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string; resolved?: string; integrity?: string }>;
  };
  const lock = lockfile.packages?.['node_modules/@chronolog/peer-session'];
  if (spec.kind === 'file') {
    assert(lock?.resolved === spec.pin && typeof lock.integrity === 'string', 'SESSION_ARCHIVE_LOCK_REQUIRED');
    assert.equal('sha512-' + createHash('sha512').update(spec.bytes).digest('base64'), lock.integrity, 'SESSION_ARCHIVE_HASH_MISMATCH');
    return Object.freeze({ archive: spec.archive, sha256: createHash('sha256').update(spec.bytes).digest('hex') });
  }
  assert(
    lock?.version === spec.pin &&
    typeof lock.resolved === 'string' && NPM_TARBALL_URL.test(lock.resolved) &&
    typeof lock.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(lock.integrity),
    'SESSION_ARCHIVE_LOCK_REQUIRED',
  );
  return Object.freeze({
    archive: spec.dir,
    sha256: createHash('sha256').update(lock.integrity).digest('hex'),
  });
}

function archiveFiles(bytes: Uint8Array): Map<string, Buffer> {
  const tar = gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 });
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return files;
    const text = (start: number, end: number): string => header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
    const octal = (value: string): number => { assert(/^[0-7]+$/.test(value.trim()), 'INVALID_SESSION_TAR_NUMBER'); return parseInt(value.trim(), 8); };
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(sum, octal(text(148, 156)), 'INVALID_SESSION_TAR_CHECKSUM');
    const size = octal(text(124, 136));
    const name = [text(345, 500), text(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    const type = text(156, 157);
    offset += 512;
    assert(offset + size <= tar.length, 'TRUNCATED_SESSION_TAR');
    if (type === '' || type === '0') { assert(!files.has(name), 'DUPLICATE_SESSION_TAR_ENTRY'); files.set(name, tar.subarray(offset, offset + size)); }
    offset += Math.ceil(size / 512) * 512;
  }
  throw Error('TRUNCATED_SESSION_TAR');
}

export function validateSessionProvenance(proof: SessionProvenance): Readonly<{ source: string }> {
  assert.equal(proof.format, 'chronolog-peer-session-package/v3', 'INVALID_SESSION_PROVENANCE_FORMAT');
  assert.equal(proof.repository, 'werg/chronolog', 'INVALID_SESSION_REPOSITORY');
  assert.match(proof.source ?? '', /^[a-f0-9]{40}$/, 'EXACT_SESSION_SOURCE_REQUIRED');
  assert.match(proof.sourceTree ?? '', /^[a-f0-9]{40}$/, 'EXACT_SESSION_TREE_REQUIRED');
  assert.equal(proof.dirty, false, 'CLEAN_SESSION_SOURCE_REQUIRED');
  assert.equal(proof.profile, 'chronolog-interpretation-v1', 'STANDARD_SESSION_PROFILE_REQUIRED');
  assert.equal(proof.zeroNativeBuild, true, 'ZERO_NATIVE_BUILD_SESSION_REQUIRED');
  return Object.freeze({ source: proof.source as string });
}

export function readSessionPin(
  root: string = resolve(import.meta.dirname, '..'),
  { allowCanary = process.env.TENDRILLER_ALLOW_CANARY === '1' }: { allowCanary?: boolean } = {},
): Readonly<{ source: string }> {
  const spec = sessionPinSpec(root);
  let metadata: { name?: string; version?: string; exports?: Record<string, string | { import?: string; default?: string }> };
  let proof: SessionProvenance;
  let hasFile: (rel: string) => boolean;
  if (spec.kind === 'file') {
    const files = archiveFiles(spec.bytes);
    const json = <T>(name: string): T => {
      const entry = files.get('package/' + name);
      assert(entry, 'SESSION_ARCHIVE_METADATA_MISSING');
      return JSON.parse(entry.toString('utf8')) as T;
    };
    metadata = json('package.json');
    proof = json('provenance.json');
    hasFile = rel => files.has('package/' + rel);
  } else {
    readLockedSessionArchive(root);
    const pkgPath = resolve(spec.dir, 'package.json');
    const provPath = resolve(spec.dir, 'provenance.json');
    assert(existsSync(pkgPath) && existsSync(provPath), 'SESSION_ARCHIVE_METADATA_MISSING');
    metadata = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof metadata;
    proof = JSON.parse(readFileSync(provPath, 'utf8')) as SessionProvenance;
    assert.equal(metadata.version, spec.pin, 'SESSION_VERSION_MISMATCH');
    hasFile = rel => existsSync(resolve(spec.dir, rel));
  }
  const result = validateSessionProvenance(proof);
  assert.equal(metadata.name, '@chronolog/peer-session', 'INVALID_SESSION_PACKAGE');
  // A snapshot (`0.2.3-g<sha>`) is a prerelease that @chronolog/wasm-os's peer range rejects unless allowCanary is set
  assert((allowCanary ? EXACT_VERSION : RELEASE_VERSION).test(metadata.version ?? ''), 'RELEASE_SESSION_VERSION_REQUIRED');
  const entry = metadata.exports?.['./webrtc-native'];
  const native = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
  assert(typeof native === 'string' && native.startsWith('./') && !native.split('/').includes('..') && hasFile(native.slice(2)), 'NATIVE_RTC_EXPORT_REQUIRED');
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert.equal(process.argv.length, 2, 'Use session-pin.ts');
  const output = `source=${readSessionPin().source}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  else process.stdout.write(output);
}
