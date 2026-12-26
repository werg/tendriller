import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readLockedSessionArchive, readSessionPin } from '../session-pin.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

const root = resolve(import.meta.dirname, '../..');

function tar(entries: [string, string][]): Buffer {
  const buffers: Buffer[] = [];
  for (const [name, content] of entries) {
    const bytes = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name);
    h.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124);
    h.fill(32, 148, 156);
    h.write('0', 156);
    h.write('ustar\0', 257);
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    buffers.push(h, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  return Buffer.concat([...buffers, Buffer.alloc(1024)]);
}

interface SessionPinFixtureOptions {
  proof?: Record<string, unknown>;
  source?: string;
  pin?: string;
  native?: boolean;
  duplicate?: boolean;
  version?: string | null;
  transform?: (bytes: Buffer) => Buffer;
}

function fixture(t: TestContext, {
  proof = {},
  source = 'a'.repeat(40),
  pin = 'file:archives/session.tgz',
  native = true,
  duplicate = false,
  version = '0.2.5',
  transform = x => x,
}: SessionPinFixtureOptions = {}): string {
  const dir = tempDir(t, 'session-pin-');
  mkdirSync(join(dir, 'archives'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@chronolog/peer-session': pin } }));
  const provenance = {
    format: 'chronolog-peer-session-package/v3',
    repository: 'werg/chronolog',
    source,
    sourceTree: 'b'.repeat(40),
    dirty: false,
    profile: 'chronolog-interpretation-v1',
    zeroNativeBuild: true,
    ...proof,
  };
  const entries: [string, string][] = [
    ['package/package.json', JSON.stringify({ name: '@chronolog/peer-session', version, exports: { './webrtc-native': { types: './native.d.ts', import: './native.mjs' } } })],
    ['package/provenance.json', JSON.stringify(provenance)],
  ];
  if (native) entries.push(['package/native.mjs', 'export const rtc = true;']);
  if (duplicate) entries.push(entries[1]);
  writeFileSync(join(dir, 'archives/session.tgz'), transform(gzipSync(tar(entries))));
  return dir;
}

test('selected local archive determines outputs when the source changes', t => {
  for (const source of ['c'.repeat(40), 'd'.repeat(40)]) assert.deepEqual(readSessionPin(fixture(t, { source })), { source });
});

for (const [reason, proof] of [
  ['format', { format: 'other' }],
  ['repository', { repository: 'other/chronolog' }],
  ['short source', { source: 'abc12345' }],
  ['injected source', { source: 'a'.repeat(40) + '\nsql_archive=other' }],
  ['short tree', { sourceTree: 'abc12345' }],
  ['missing tree', { sourceTree: null }],
  ['dirty', { dirty: true }],
  ['unproven clean', { dirty: 'false' }],
  ['profile', { profile: 'custom' }],
  ['native build', { zeroNativeBuild: false }],
] as const) {
  test(`rejects invalid ${reason} provenance`, t => assert.throws(() => readSessionPin(fixture(t, { proof }))));
}

// CI's `npm ci` rejects a snapshot pin (ERESOLVE: @chronolog/wasm-os peers @chronolog/peer-session >=0.2.0, which a prerelease never satisfies)
test('a release pin passes and a snapshot or malformed version is rejected before installation', t => {
  assert.deepEqual(readSessionPin(fixture(t, { version: '0.2.4' })), { source: 'a'.repeat(40) });
  for (const version of ['0.2.3-g90278d57', '0.2.4-rc.1', '0.2.4+build', 'v0.2.4', '0.2', null]) {
    assert.throws(() => readSessionPin(fixture(t, { version })), /RELEASE_SESSION_VERSION_REQUIRED/);
  }
});

test('rejects missing native RTC export bytes, duplicate metadata and broken archives', t => {
  const cases: SessionPinFixtureOptions[] = [
    { native: false },
    { duplicate: true },
    { transform: () => Buffer.from('not gzip') },
    { transform: bytes => bytes.subarray(0, bytes.length - 10) },
  ];
  for (const options of cases) assert.throws(() => readSessionPin(fixture(t, options)));
});

test('rejects a bad tar checksum even when gzip is valid', t => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'archives/session.tgz'), gzipSync(Buffer.alloc(1024, 1)));
  assert.throws(() => readSessionPin(dir), /TAR/);
});

test('requires a local in-checkout tarball pin', t => {
  for (const pin of ['https://example.invalid/session.tgz', '^1.0.0', 'file:../outside.tgz', 'file:/tmp/outside.tgz', 'file:archives/session.zip']) {
    assert.throws(() => readSessionPin(fixture(t, { pin })));
  }
});

test('CLI appends only the exact safe source GitHub output before installation with no external commands', t => {
  const dir = tempDir(t, 'session-pin-output-');
  const output = join(dir, 'output');
  writeFileSync(output, 'existing=value\n');
  const result = spawnSync(process.execPath, [join(root, 'scripts/session-pin.ts')], {
    cwd: dir,
    env: { ...process.env, PATH: '', GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const pin = readSessionPin(root);
  assert.equal(readFileSync(output, 'utf8'), `existing=value\nsource=${pin.source}\n`);
});

const sri = (bytes: Uint8Array): string => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

test('the locked session archive derives from the one peer-session pin and rejects outside or changed archives', t => {
  const dir = tempDir(t, 'locked-session-pin-');
  mkdirSync(join(dir, 'artifacts'));
  const bytes = Buffer.from('exact session archive');
  const archive = 'artifacts/session.tgz';
  writeFileSync(join(dir, archive), bytes);
  const pin = (file: string, lock: { resolved: string; integrity?: string } = { resolved: 'file:' + file, integrity: sri(bytes) }) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@chronolog/peer-session': 'file:' + file } }));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@chronolog/peer-session': lock } }));
  };
  assert.throws(() => readLockedSessionArchive(dir), /ENOENT/);
  pin(archive);
  assert.deepEqual(readLockedSessionArchive(dir), { archive: join(dir, archive), sha256: hash(bytes) });
  pin('../outside.tgz');
  assert.throws(() => readLockedSessionArchive(dir), /IN_CHECKOUT/);
  pin(archive, { resolved: 'file:artifacts/other.tgz', integrity: sri(bytes) });
  assert.throws(() => readLockedSessionArchive(dir), /LOCK_REQUIRED/);
  pin(archive, fake({ resolved: 'file:' + archive }));
  assert.throws(() => readLockedSessionArchive(dir), /LOCK_REQUIRED/);
  pin(archive);
  writeFileSync(join(dir, archive), 'changed');
  assert.throws(() => readLockedSessionArchive(dir), /HASH_MISMATCH/);
});

test('accepts an exact npm version pin verified against package-lock.json and installed node_modules', t => {
  const dir = tempDir(t, 'npm-session-pin-');
  const pkgDir = join(dir, 'node_modules/@chronolog/peer-session');
  mkdirSync(pkgDir, { recursive: true });
  const version = '0.4.1';
  const source = 'c'.repeat(40);
  const integrity = sri(Buffer.from('published tarball'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@chronolog/peer-session': version } }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    packages: {
      'node_modules/@chronolog/peer-session': {
        version,
        resolved: `https://registry.npmjs.org/@chronolog/peer-session/-/peer-session-${version}.tgz`,
        integrity,
      },
    },
  }));
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: '@chronolog/peer-session',
    version,
    exports: { './webrtc-native': { import: './native.mjs' } },
  }));
  writeFileSync(join(pkgDir, 'provenance.json'), JSON.stringify({
    format: 'chronolog-peer-session-package/v3',
    repository: 'werg/chronolog',
    source,
    sourceTree: 'b'.repeat(40),
    dirty: false,
    profile: 'chronolog-interpretation-v1',
    zeroNativeBuild: true,
  }));
  writeFileSync(join(pkgDir, 'native.mjs'), 'export const rtc = true;');
  assert.deepEqual(readSessionPin(dir), { source });
  assert.equal(readLockedSessionArchive(dir).archive, pkgDir);
});
