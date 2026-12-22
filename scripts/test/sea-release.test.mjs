import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packTarGz } from '../../contract/archive.mjs';
import { RELEASE_DOWNLOAD_LIMITS, createReleaseDownloader, isExecutableAsset } from '../../contract/release-verify.mjs';
import { SEA_PLATFORMS, SEA_NODE_PIN_FILE, fetchPinnedNode, pinnedNodeBinary, readSeaNodePin, sha256Hex } from '../sea-node-pin.mjs';
import { SEA_INPUT_PACKAGES, seaFile, seaPlatforms, seaRole, stageSeaRuntime } from '../sea.mjs';
import { verifySignature } from '../pin-sea-node.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const scratch = t => { const directory = tempDir(t, 'sea-test-'); return directory; };
const sha512 = bytes => createHash('sha512').update(bytes).digest('hex');
const srI = bytes => 'sha512-' + Buffer.from(sha512(bytes), 'hex').toString('base64');

test('the committed pin names one Node version, its signed checksums and every shipped platform', () => {
  const pin = readSeaNodePin();
  assert.deepEqual(Object.keys(pin.platforms).sort(), seaPlatforms().sort());
  assert.ok(pin.signers.includes(pin.shasums.signedBy), 'SHASUMS256.txt was signed by one of the committed Node release signers');
  assert.equal(pin.baseUrl, `https://nodejs.org/dist/v${pin.version}`);
  for (const [platform, spec] of Object.entries(SEA_PLATFORMS)) assert.equal(pin.platforms[platform].archive, spec.archive(pin.version));
  assert.equal(seaRole('linux-x64'), 'sea-linux-x64');
  assert.equal(seaFile('1.2.3', 'linux-x64'), 'tendriller-sea-linux-x64-1.2.3.tgz');
  assert.ok(isExecutableAsset(seaFile('1.2.3', 'win32-x64')) && !isExecutableAsset('tendriller-tools-1.2.3.tgz'));
});

test('a pin that does not cover the exact platform set, version or a SHA-256 is refused', t => {
  const directory = scratch(t), pin = JSON.parse(readFileSync(SEA_NODE_PIN_FILE, 'utf8'));
  const write = value => { const file = join(directory, 'pin.json'); writeFileSync(file, JSON.stringify(value)); return file; };
  assert.deepEqual(readSeaNodePin(write(pin)).version, pin.version);
  const { 'darwin-x64': _omitted, ...fewer } = pin.platforms;
  assert.throws(() => readSeaNodePin(write({ ...pin, platforms: fewer })), { code: 'sea_node_pin_invalid' });
  assert.throws(() => readSeaNodePin(write({ ...pin, platforms: { ...pin.platforms, 'linux-x64': { ...pin.platforms['linux-x64'], sha256: 'zz' } } })), { code: 'sea_node_pin_invalid' });
  assert.throws(() => readSeaNodePin(write({ ...pin, version: '22.0.0' })), { code: 'sea_node_pin_invalid' }, 'the version and archive names must agree');
  assert.throws(() => readSeaNodePin(write({ ...pin, shasums: { ...pin.shasums, signedBy: 'F'.repeat(40) } })), { code: 'sea_node_pin_invalid' }, 'the signer must be a committed one');
});

/** A pin whose linux-x64 download is `archive`, so the real code paths run on small bytes. */
function pinFor(archive) {
  const pin = readSeaNodePin(), entry = pin.platforms['linux-x64'];
  return { ...pin, platforms: { ...pin.platforms, 'linux-x64': { ...entry, sha256: sha256Hex(archive) } } };
}
const nodeArchive = (version, bytes = 'node binary') => Buffer.from(packTarGz([{ path: `node-v${version}-linux-x64/bin/node`, bytes, mode: 0o755 }]));

test('the pinned Node is enforced: only a download that hashes to the pin is accepted', _t => {
  const version = readSeaNodePin().version, archive = nodeArchive(version), pin = pinFor(archive);
  assert.equal(pinnedNodeBinary(pin, 'linux-x64', archive).toString(), 'node binary');
  const tampered = Buffer.from(archive); tampered[tampered.length - 20] ^= 1;
  assert.throws(() => pinnedNodeBinary(pin, 'linux-x64', tampered), { code: 'sea_node_mismatch' });
  // A different Node version served under the pinned name is a different archive, hence a different hash.
  assert.throws(() => pinnedNodeBinary(pin, 'linux-x64', nodeArchive('22.99.0', 'other node')), { code: 'sea_node_mismatch' });
  // Right hash, wrong layout: the member must be there.
  const empty = Buffer.from(packTarGz([{ path: 'elsewhere', bytes: 'x' }]));
  assert.throws(() => pinnedNodeBinary(pinFor(empty), 'linux-x64', empty), { code: 'sea_node_mismatch' });
  assert.throws(() => pinnedNodeBinary(pin, 'freebsd-x64', archive), { code: 'sea_platform_unknown' });
});

test('a Node download is verified before anything is cached, and a corrupted cache is refetched', async t => {
  const version = readSeaNodePin().version, archive = nodeArchive(version), pin = pinFor(archive), cacheDirectory = scratch(t);
  let calls = 0, body = archive;
  const fetcher = async url => { calls++; assert.equal(url, `${pin.baseUrl}/${pin.platforms['linux-x64'].archive}`); return new Response(body, { status: 200 }); };
  body = Buffer.from('not the pinned archive');
  await assert.rejects(fetchPinnedNode(pin, 'linux-x64', /** @type {any} */ ({ cacheDirectory, fetcher })), { code: 'sea_node_mismatch' });
  assert.deepEqual(readdirSync(cacheDirectory), [], 'nothing unverified is kept');
  body = archive;
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', /** @type {any} */ ({ cacheDirectory, fetcher }))).toString(), 'node binary');
  const before = calls;
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', /** @type {any} */ ({ cacheDirectory, fetcher }))).toString(), 'node binary');
  assert.equal(calls, before, 'a verified cache entry is reused');
  writeFileSync(join(cacheDirectory, pin.platforms['linux-x64'].sha256), 'corrupted');
  assert.equal((await fetchPinnedNode(pin, 'linux-x64', /** @type {any} */ ({ cacheDirectory, fetcher }))).toString(), 'node binary');
  assert.equal(calls, before + 1, 'a cache entry that no longer hashes to the pin is refetched');
});

test('a signature that does not verify against the release keys is refused', t => {
  const directory = scratch(t);
  writeFileSync(join(directory, 'SHASUMS256.txt'), 'abc  file\n'); writeFileSync(join(directory, 'SHASUMS256.txt.sig'), 'not a signature');
  assert.throws(() => verifySignature({ file: join(directory, 'SHASUMS256.txt'), signature: join(directory, 'SHASUMS256.txt.sig'), keys: [] }));
});

/** Release archives and a lock for the runtime stage: each role's package, and one third-party dependency. */
function stageFixture(t) {
  const dist = scratch(t), directory = scratch(t);
  const pack = (name, extra = {}, files = {}) => Buffer.from(packTarGz([{ path: 'package/package.json', bytes: JSON.stringify({ name, version: '1.0.0', ...extra }) }, ...Object.entries(files).map(([path, bytes]) => ({ path: `package/${path}`, bytes }))]));
  const archives = Object.fromEntries(Object.entries(SEA_INPUT_PACKAGES).map(([role, name]) =>
    [role, pack(name, role === 'tools' ? { dependencies: { dep: '2.0.0' } } : {}, { 'index.mjs': `export const ${role} = true;`, 'index.mjs.map': 'map', 'test/skip.mjs': 'x', ...(role === 'tools' ? { 'lib/preview.mjs': 'preview' } : {}) })]));
  const components = Object.entries(archives).map(([role, bytes]) => { const file = `${role}.tgz`; writeFileSync(join(dist, file), bytes); return { role, file, size: bytes.length, sha256: sha256Hex(bytes) }; });
  const dep = Buffer.from(packTarGz([{ path: 'package/package.json', bytes: JSON.stringify({ name: 'dep', version: '2.0.0' }) }, { path: 'package/index.js', bytes: 'module.exports = 1' }]));
  const lock = { packages: { 'node_modules/dep': { version: '2.0.0', resolved: 'https://registry.example/dep-2.0.0.tgz', integrity: srI(dep) } } };
  const fetcher = async () => new Response(dep, { status: 200 });
  return { dist, directory, components, lock, fetcher, dep, archives };
}

test('the executable runtime is staged only from release archives that hash to their records and lock-verified packages', async t => {
  const f = stageFixture(t), cacheDirectory = scratch(t);
  const staged = await stageSeaRuntime({ dist: f.dist, components: f.components, lock: f.lock, directory: f.directory, cacheDirectory, fetcher: f.fetcher });
  assert.deepEqual(staged.packages.sort(), [...Object.values(SEA_INPUT_PACKAGES), 'dep'].sort());
  assert.ok(existsSync(join(f.directory, 'node_modules/@tendriller/core/index.mjs')));
  assert.ok(!existsSync(join(f.directory, 'node_modules/@tendriller/core/index.mjs.map')) && !existsSync(join(f.directory, 'node_modules/@tendriller/core/test/skip.mjs')), 'maps and tests are stripped');
  assert.ok(!existsSync(join(f.directory, 'node_modules/@tendriller/tools/lib/preview.mjs')), 'the headless executable omits the browser preview');
  assert.equal(readFileSync(join(f.directory, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1');
});

test('the executable embeds Binaryen\'s library, not its command-line tools; any other package keeps its files', async t => {
  const f = stageFixture(t);
  const binaryen = Buffer.from(packTarGz([
    { path: 'package/package.json', bytes: JSON.stringify({ name: 'binaryen', version: '123.0.0', main: 'index.js' }) },
    { path: 'package/index.js', bytes: 'export default {};' }, { path: 'package/LICENSE', bytes: 'Apache-2.0' },
    { path: 'package/bin/wasm-opt', bytes: 'tool' }, { path: 'package/index.d.ts', bytes: 'types' },
  ]));
  // The session package declares it, as Chronolog's does for its continuation compiler
  const archives = { ...f.archives, session: Buffer.from(packTarGz([{ path: 'package/package.json', bytes: JSON.stringify({ name: '@chronolog/peer-session', version: '1.0.0', dependencies: { binaryen: '123.0.0' } }) }])) };
  const components = f.components.map(item => item.role !== 'session' ? item
    : (writeFileSync(join(f.dist, 'session.tgz'), archives.session), { ...item, size: archives.session.length, sha256: sha256Hex(archives.session) }));
  const lock = { packages: { ...f.lock.packages, 'node_modules/binaryen': { version: '123.0.0', resolved: 'https://registry.example/binaryen-123.0.0.tgz', integrity: srI(binaryen) } } };
  const fetcher = async url => new Response(String(url).includes('binaryen') ? binaryen : f.dep, { status: 200 });
  await stageSeaRuntime(/** @type {any} */ ({ dist: f.dist, components, lock, directory: f.directory, fetcher }));
  const staged = path => existsSync(join(f.directory, 'node_modules', path));
  assert.deepEqual(['binaryen/index.js', 'binaryen/LICENSE', 'binaryen/package.json'].filter(staged).length, 3, 'the library stays');
  assert.equal(staged('binaryen/bin/wasm-opt'), false, 'its tools do not');
  assert.equal(staged('dep/index.js'), true, 'another package keeps its files');
});

test('a tampered release archive, a lock that disagrees, or a package that fails its integrity stops the build', async t => {
  const f = stageFixture(t);
  writeFileSync(join(f.dist, 'sdk.tgz'), Buffer.concat([f.archives.sdk, Buffer.from([0])]));
  await assert.rejects(stageSeaRuntime(/** @type {any} */ ({ dist: f.dist, components: f.components, lock: f.lock, directory: scratch(t), fetcher: f.fetcher })), { code: 'sea_input_mismatch' });
  const g = stageFixture(t);
  await assert.rejects(stageSeaRuntime(/** @type {any} */ ({ dist: g.dist, components: g.components.filter(item => item.role !== 'kit'), lock: g.lock, directory: scratch(t), fetcher: g.fetcher })), { code: 'sea_input_missing' });
  await assert.rejects(stageSeaRuntime(/** @type {any} */ ({ dist: g.dist, components: g.components, lock: { packages: { 'node_modules/dep': { ...g.lock.packages['node_modules/dep'], version: '2.0.1' } } }, directory: scratch(t), fetcher: g.fetcher })), { code: 'sea_lock_mismatch' });
  await assert.rejects(stageSeaRuntime(/** @type {any} */ ({ dist: g.dist, components: g.components, lock: { packages: {} }, directory: scratch(t), fetcher: g.fetcher })), { code: 'sea_lock_missing' });
  await assert.rejects(stageSeaRuntime(/** @type {any} */ ({ dist: g.dist, components: g.components, lock: g.lock, directory: scratch(t), fetcher: async () => new Response(Buffer.from('other bytes'), { status: 200 }) })), { code: 'sea_npm_mismatch' });
});

test('executable assets have their own bounds, and only they do', async () => {
  const executable = 'tendriller-sea-linux-x64-1.2.3.tgz', ordinary = 'tendriller-tools-1.2.3.tgz';
  const bytes = Buffer.alloc(300, 1), hash = sha256Hex(bytes);
  const limits = { ...RELEASE_DOWNLOAD_LIMITS, artifactBytes: 100, totalBytes: 150, executableBytes: 400, executablesTotalBytes: 700 };
  const fetcher = async () => new Response(bytes, { status: 200 });
  const downloader = createReleaseDownloader('https://github.com/werg/tendriller/releases/download/source-' + 'a'.repeat(40), { fetcher, limits });
  await downloader.download(executable, hash, 300);
  await downloader.download(executable, hash, 300);   // 600 of the 700 aggregate executable bytes; nothing counts against totalBytes
  await assert.rejects(downloader.download(executable, hash, 300), { code: 'release_size_limit' });
  const ordinaryDownloader = createReleaseDownloader('https://github.com/werg/tendriller/releases/download/source-' + 'a'.repeat(40), { fetcher, limits });
  await assert.rejects(ordinaryDownloader.download(ordinary, hash, 300), { code: 'release_size_limit' }, 'an ordinary artifact keeps the ordinary bound');
  assert.ok(RELEASE_DOWNLOAD_LIMITS.executableBytes <= RELEASE_DOWNLOAD_LIMITS.artifactBytes, 'a gzipped executable fits the ordinary per-file bound; only the aggregate is separate');
});

test('the pinned ad-hoc signing tool is accepted only at its pinned SHA-256', async t => {
  const { readCodesignPin, fetchPinnedCodesign } = await import('../sea-codesign.mjs');
  const pin = readCodesignPin();
  assert.ok(pin.hosts['linux-x64'] && pin.hosts['linux-arm64']);
  const tool = Buffer.from('#!/bin/sh\necho rcodesign\n'), member = pin.hosts['linux-x64'].member;
  // `packTarGz` already gzips.
  const tgz = Buffer.from(packTarGz([{ path: member, bytes: tool, mode: 0o755 }]));
  const synthetic = { ...pin, hosts: { 'linux-x64': { ...pin.hosts['linux-x64'], sha256: sha256Hex(tgz) } } };
  const cacheDirectory = scratch(t);
  let calls = 0;
  const serve = body => async () => { calls++; return new Response(body, { status: 200 }); };
  await assert.rejects(fetchPinnedCodesign(synthetic, /** @type {any} */ ({ host: 'linux-x64', cacheDirectory, fetcher: serve(Buffer.from('a different download')) })), { code: 'sea_codesign_mismatch' });
  assert.deepEqual(readdirSync(cacheDirectory), [], 'nothing unverified is kept');
  const path = await fetchPinnedCodesign(synthetic, /** @type {any} */ ({ host: 'linux-x64', cacheDirectory, fetcher: serve(tgz) }));
  assert.equal(readFileSync(path, 'utf8'), tool.toString());
  const before = calls;
  assert.equal(await fetchPinnedCodesign(synthetic, /** @type {any} */ ({ host: 'linux-x64', cacheDirectory, fetcher: serve(tgz) })), path);
  assert.equal(calls, before, 'a verified cached tool is reused');
  await assert.rejects(fetchPinnedCodesign(synthetic, /** @type {any} */ ({ host: 'freebsd-x64', cacheDirectory, fetcher: serve(tgz) })), { code: 'sea_codesign_unavailable' });
  const file = join(scratch(t), 'pin.json');
  writeFileSync(file, JSON.stringify({ ...pin, hosts: { 'linux-x64': { ...pin.hosts['linux-x64'], sha256: 'nope' } } }));
  assert.throws(() => readCodesignPin(file), { code: 'sea_codesign_pin_invalid' });
});
