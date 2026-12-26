import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packTarGz } from '../../contract/archive.ts';
import { SEA_NODE_PIN_FILE, fetchPinnedNode, pinnedNodeBinary, readSeaNodePin, sha256Hex } from '../sea-node-pin.ts';
import { SEA_INPUT_PACKAGES, stageSeaRuntime } from '../sea.ts';
import { verifySignature } from '../pin-sea-node.ts';
import { tempDir } from './helpers/temp-dir.ts';

const scratch = (t: TestContext): string => tempDir(t, 'sea-test-');
const sha512 = (bytes: Uint8Array): string => createHash('sha512').update(bytes).digest('hex');
const srI = (bytes: Uint8Array): string => 'sha512-' + Buffer.from(sha512(bytes), 'hex').toString('base64');

test('a pin that does not cover the exact platform set, version or a SHA-256 is refused', t => {
  const directory = scratch(t);
  const pin = JSON.parse(readFileSync(SEA_NODE_PIN_FILE, 'utf8')) as {
    version: string;
    platforms: Record<string, Record<string, unknown>>;
    shasums: Record<string, unknown>;
  };
  const write = (value: unknown): string => {
    const file = join(directory, 'pin.json');
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  assert.deepEqual(readSeaNodePin(write(pin)).version, pin.version);
  const { 'darwin-x64': _omitted, ...fewer } = pin.platforms;
  assert.throws(() => readSeaNodePin(write({ ...pin, platforms: fewer })), { code: 'sea_node_pin_invalid' });
  assert.throws(() => readSeaNodePin(write({
    ...pin,
    platforms: { ...pin.platforms, 'linux-x64': { ...pin.platforms['linux-x64'], sha256: 'zz' } },
  })), { code: 'sea_node_pin_invalid' });
  assert.throws(() => readSeaNodePin(write({ ...pin, version: '22.0.0' })), { code: 'sea_node_pin_invalid' }, 'the version and archive names must agree');
  assert.throws(() => readSeaNodePin(write({ ...pin, shasums: { ...pin.shasums, signedBy: 'F'.repeat(40) } })), { code: 'sea_node_pin_invalid' }, 'the signer must be a committed one');
});

/** A pin whose linux-x64 download is `archive`, so the real code paths run on small bytes. */
function pinFor(archive: Uint8Array) {
  const pin = readSeaNodePin();
  const entry = pin.platforms['linux-x64'];
  return { ...pin, platforms: { ...pin.platforms, 'linux-x64': { ...entry, sha256: sha256Hex(archive) } } };
}
const nodeArchive = (version: string, bytes = 'node binary'): Buffer =>
  Buffer.from(packTarGz([{ path: `node-v${version}-linux-x64/bin/node`, bytes, mode: 0o755 }]));

test('the pinned Node is enforced: only a download that hashes to the pin is accepted', _t => {
  const version = readSeaNodePin().version;
  const archive = nodeArchive(version);
  const pin = pinFor(archive);
  assert.equal(pinnedNodeBinary(pin, 'linux-x64', archive).toString(), 'node binary');
  const tampered = Buffer.from(archive);
  tampered[tampered.length - 20] ^= 1;
  assert.throws(() => pinnedNodeBinary(pin, 'linux-x64', tampered), { code: 'sea_node_mismatch' });
  // A different Node version served under the pinned name is a different archive, hence a different hash.
  assert.throws(() => pinnedNodeBinary(pin, 'linux-x64', nodeArchive('22.99.0', 'other node')), { code: 'sea_node_mismatch' });
  // Right hash, wrong layout: the member must be there.
  const empty = Buffer.from(packTarGz([{ path: 'elsewhere', bytes: 'x' }]));
  assert.throws(() => pinnedNodeBinary(pinFor(empty), 'linux-x64', empty), { code: 'sea_node_mismatch' });
  assert.throws(() => pinnedNodeBinary(pin, 'freebsd-x64', archive), { code: 'sea_platform_unknown' });
});

test('a Node download is verified before anything is cached, and a corrupted cache is refetched', async t => {
  const version = readSeaNodePin().version;
  const archive = nodeArchive(version);
  const pin = pinFor(archive);
  const cacheDirectory = scratch(t);
  let calls = 0;
  let body: Uint8Array = archive;
  const fetcher: typeof fetch = async url => {
    calls++;
    assert.equal(url, `${pin.baseUrl}/${pin.platforms['linux-x64'].archive}`);
    return new Response(new Uint8Array(body), { status: 200 });
  };
  body = Buffer.from('not the pinned archive');
  await assert.rejects(fetchPinnedNode(pin, 'linux-x64', { cacheDirectory, fetcher }), { code: 'sea_node_mismatch' });
  assert.deepEqual(readdirSync(cacheDirectory), [], 'nothing unverified is kept');
  body = archive;
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', { cacheDirectory, fetcher })).toString(), 'node binary');
  const before = calls;
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', { cacheDirectory, fetcher })).toString(), 'node binary');
  assert.equal(calls, before, 'a verified cache entry is reused');
  writeFileSync(join(cacheDirectory, pin.platforms['linux-x64'].sha256), 'corrupted');
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', { cacheDirectory, fetcher })).toString(), 'node binary');
  assert.equal(calls, before + 1, 'a cache entry that no longer hashes to the pin is refetched');
});

test('a signature that does not verify against the release keys is refused', t => {
  const directory = scratch(t);
  writeFileSync(join(directory, 'SHASUMS256.txt'), 'abc  file\n');
  writeFileSync(join(directory, 'SHASUMS256.txt.sig'), 'not a signature');
  assert.throws(() => verifySignature({ file: join(directory, 'SHASUMS256.txt'), signature: join(directory, 'SHASUMS256.txt.sig'), keys: [] }));
});

/** Release archives and a lock for the runtime stage: each role's package, and one third-party dependency. */
function stageFixture(t: TestContext) {
  const dist = scratch(t);
  const directory = scratch(t);
  const pack = (name: string, extra: Record<string, unknown> = {}, files: Record<string, string> = {}) =>
    Buffer.from(packTarGz([
      { path: 'package/package.json', bytes: JSON.stringify({ name, version: '1.0.0', ...extra }) },
      ...Object.entries(files).map(([path, bytes]) => ({ path: `package/${path}`, bytes })),
    ]));
  const archives = Object.fromEntries(Object.entries(SEA_INPUT_PACKAGES).map(([role, name]) => [
    role,
    pack(name, role === 'tools' ? { dependencies: { dep: '2.0.0' } } : {}, {
      'index.mjs': `export const ${role} = true;`,
      'index.mjs.map': 'map',
      'test/skip.mjs': 'x',
      ...(role === 'tools' ? { 'lib/preview.mjs': 'preview' } : {}),
    }),
  ]));
  const components = Object.entries(archives).map(([role, bytes]) => {
    const file = `${role}.tgz`;
    writeFileSync(join(dist, file), bytes);
    return { role, file, size: bytes.length, sha256: sha256Hex(bytes) };
  });
  const dep = Buffer.from(packTarGz([
    { path: 'package/package.json', bytes: JSON.stringify({ name: 'dep', version: '2.0.0' }) },
    { path: 'package/index.js', bytes: 'module.exports = 1' },
  ]));
  const lock = { packages: { 'node_modules/dep': { version: '2.0.0', resolved: 'https://registry.example/dep-2.0.0.tgz', integrity: srI(dep) } } };
  const fetcher: typeof fetch = async () => new Response(dep, { status: 200 });
  return { dist, directory, components, lock, fetcher, dep, archives };
}

test('the executable runtime is staged only from release archives that hash to their records and lock-verified packages', async t => {
  const f = stageFixture(t);
  const cacheDirectory = scratch(t);
  const staged = await stageSeaRuntime({ dist: f.dist, components: f.components, lock: f.lock, directory: f.directory, cacheDirectory, fetcher: f.fetcher });
  assert.deepEqual(staged.packages.sort(), [...Object.values(SEA_INPUT_PACKAGES), 'dep'].sort());
  assert.ok(existsSync(join(f.directory, 'node_modules/@tendriller/core/index.mjs')));
  assert.ok(!existsSync(join(f.directory, 'node_modules/@tendriller/core/index.mjs.map')) && !existsSync(join(f.directory, 'node_modules/@tendriller/core/test/skip.mjs')), 'maps and tests are stripped');
  assert.ok(!existsSync(join(f.directory, 'node_modules/@tendriller/tools/lib/preview.mjs')), 'the headless executable omits the browser preview');
  assert.equal(readFileSync(join(f.directory, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1');
});

test('a tampered release archive, a lock that disagrees, or a package that fails its integrity stops the build', async t => {
  const f = stageFixture(t);
  writeFileSync(join(f.dist, 'sdk.tgz'), Buffer.concat([f.archives.sdk, Buffer.from([0])]));
  await assert.rejects(stageSeaRuntime({ dist: f.dist, components: f.components, lock: f.lock, directory: scratch(t), fetcher: f.fetcher }), { code: 'sea_input_mismatch' });
  const g = stageFixture(t);
  await assert.rejects(stageSeaRuntime({ dist: g.dist, components: g.components.filter(item => item.role !== 'kit'), lock: g.lock, directory: scratch(t), fetcher: g.fetcher }), { code: 'sea_input_missing' });
  await assert.rejects(stageSeaRuntime({ dist: g.dist, components: g.components, lock: { packages: { 'node_modules/dep': { ...g.lock.packages['node_modules/dep'], version: '2.0.1' } } }, directory: scratch(t), fetcher: g.fetcher }), { code: 'sea_lock_mismatch' });
  await assert.rejects(stageSeaRuntime({ dist: g.dist, components: g.components, lock: { packages: {} }, directory: scratch(t), fetcher: g.fetcher }), { code: 'sea_lock_missing' });
  await assert.rejects(stageSeaRuntime({ dist: g.dist, components: g.components, lock: g.lock, directory: scratch(t), fetcher: async () => new Response(Buffer.from('other bytes'), { status: 200 }) }), { code: 'sea_npm_mismatch' });
});

test('the pinned ad-hoc signing tool is accepted only at its pinned SHA-256', async t => {
  const { readCodesignPin, fetchPinnedCodesign } = await import('../sea-codesign.ts');
  const pin = readCodesignPin();
  assert.ok(pin.hosts['linux-x64'] && pin.hosts['linux-arm64']);
  const tool = Buffer.from('#!/bin/sh\necho rcodesign\n');
  const member = pin.hosts['linux-x64'].member;
  // `packTarGz` already gzips.
  const tgz = Buffer.from(packTarGz([{ path: member, bytes: tool, mode: 0o755 }]));
  const synthetic = { ...pin, hosts: { 'linux-x64': { ...pin.hosts['linux-x64'], sha256: sha256Hex(tgz) } } };
  const cacheDirectory = scratch(t);
  let calls = 0;
  const serve = (body: Uint8Array): typeof fetch => async () => { calls++; return new Response(new Uint8Array(body), { status: 200 }); };
  await assert.rejects(fetchPinnedCodesign(synthetic, { host: 'linux-x64', cacheDirectory, fetcher: serve(Buffer.from('a different download')) }), { code: 'sea_codesign_mismatch' });
  assert.deepEqual(readdirSync(cacheDirectory), [], 'nothing unverified is kept');
  const path = await fetchPinnedCodesign(synthetic, { host: 'linux-x64', cacheDirectory, fetcher: serve(tgz) });
  assert.equal(readFileSync(path, 'utf8'), tool.toString());
  const before = calls;
  assert.equal(await fetchPinnedCodesign(synthetic, { host: 'linux-x64', cacheDirectory, fetcher: serve(tgz) }), path);
  assert.equal(calls, before, 'a verified cached tool is reused');
  await assert.rejects(fetchPinnedCodesign(synthetic, { host: 'freebsd-x64', cacheDirectory, fetcher: serve(tgz) }), { code: 'sea_codesign_unavailable' });
  const file = join(scratch(t), 'pin.json');
  writeFileSync(file, JSON.stringify({ ...pin, hosts: { 'linux-x64': { ...pin.hosts['linux-x64'], sha256: 'nope' } } }));
  assert.throws(() => readCodesignPin(file), { code: 'sea_codesign_pin_invalid' });
});
