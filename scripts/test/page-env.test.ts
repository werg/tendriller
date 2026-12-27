// `page_env` and `tendril os env` (contract/page-env.ts) on a real log and OS: what a page has installed
// changes in one write, by an administrator or by the members' vote, and nothing else changes.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session';
import { contentInStore } from '@chronolog/peer-session/log-service';
import { casRef, MemoryBytesStore, putBlobDag } from '@chronolog/peer-session/kernel';
import { bindOsServices, claimOsAccount, createOs, runOnOs } from '@chronolog/wasm-os';
import { putNixCatalogueMount } from '@chronolog/wasm-os/nix-catalogue';
import { loadNixCatalogue } from '@chronolog/wasm-os/nix-catalogue-node';
import { pageEnv } from '../../contract/page-env.ts';
import { localPageEnvKit } from '../../tools/cli/lib/page-env-kit.ts';
import { stubPypi } from './helpers/python-wheel.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

/** A WASI command that does nothing: `memory` and an empty `_start`. */
const PROGRAM = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00,
  0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
]);

/** A page whose host holds the catalogue (its packages are nowhere on this machine), an administrator and a member. */
async function openPage(t: TestContext) {
  const { catalogue } = await loadNixCatalogue();
  const held = new Set(catalogue.packages.flatMap(p => p.commands.map(c => c.ref.slice('cas:sha256-'.length))));
  const host = new LogService({
    identity: createLogIdentity(),
    store: new MemoryBytesStore(),
    content: [contentInStore({ store: new MemoryBytesStore(), whole: async hashes => hashes.map(h => held.has(h)) })],
  });
  const creator = createLogIdentity();
  const other = createLogIdentity();
  const genesis = await createLog(host, {
    finality: notaryPolicy(host.info().issuerPublicKeyHex, { quietMs: 60_000, intervalMs: 0 }),
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs', 'os/desktop', 'sudo'] }],
  });
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: other.publicKeyHex, role: 'writer' });
  const open = async (identity: typeof creator) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const admin = await open(creator);
  await createOs(admin, { name: 'desktop', sudoTopic: 'sudo', packages: { catalogue: await putNixCatalogueMount(admin.cas, catalogue) } });
  await bindOsServices(admin, { name: 'desktop', mail: null });
  await claimOsAccount(admin, { name: 'desktop', accountName: 'ann' });
  const member = await open(other);
  await claimOsAccount(member, { name: 'desktop', accountName: 'bob' });
  await admin.sync();
  return { admin, member, catalogue };
}

const names = (result: Awaited<ReturnType<typeof pageEnv>>) => {
  assert.ok('packages' in result);
  return result.packages.map(p => p.spec ?? p.name);
};

test('an administrator adds, lists and removes packages by name, each in one write', { timeout: 120_000 }, async t => {
  const { admin, catalogue } = await openPage(t);
  const kit = await localPageEnvKit(admin, { app: admin });
  const figlet = catalogue.packages.find(p => p.attr === 'figlet');
  assert.ok(figlet);

  const plan = await pageEnv(admin, kit, { add: ['nixpkgs:figlet'], preview: true });
  assert.ok('installed' in plan && plan.changed && plan.preview);
  assert.deepEqual(plan.installed.map(p => p.name), figlet.commands.map(c => c.name).sort());
  assert.deepEqual(names(await pageEnv(admin, kit)), [], 'a plan installs nothing');

  const dir = ownedTempDir('page-env-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'idle.wasm'), PROGRAM);
  const done = await pageEnv(admin, kit, { add: ['figlet', join(dir, 'idle.wasm')] });
  assert.ok('installed' in done && done.changed);
  assert.deepEqual(done.writes, ['os/desktop:applyEnv'], 'one write, whatever the number of packages');
  assert.deepEqual([...new Set(names(await pageEnv(admin, kit)))].sort(), ['idle', 'nixpkgs:figlet']);

  // Installed where the runtime was newer: this one says that it cannot start it
  const newer = { ...figlet, imports: ['wasi_ext.from_the_future'] };
  const listed = await pageEnv(admin, { ...kit, catalogue: async () => ({ packages: [newer] }) });
  assert.ok('packages' in listed);
  assert.deepEqual(listed.packages.map(p => [p.name, p.unavailable]), [['chkfont', 'needs a newer page version'], ['figlet', 'needs a newer page version'], ['idle', undefined]]);

  const again = await pageEnv(admin, kit, { add: ['nixpkgs:figlet'] });
  assert.ok('changed' in again && !again.changed, 'what is there is not installed again');
  await assert.rejects(pageEnv(admin, kit, { remove: ['cowsay'] }), { code: 'env_not_installed' });
  await pageEnv(admin, kit, { remove: ['nixpkgs:figlet'] });
  assert.deepEqual(names(await pageEnv(admin, kit)), ['idle'], 'a package goes with all its commands');
});

test('a program the OS cannot start is refused before anything is written', { timeout: 120_000 }, async t => {
  const { admin } = await openPage(t);
  const kit = await localPageEnvKit(admin, { app: admin });
  const dir = ownedTempDir('page-env-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'library.wasm'), PROGRAM.subarray(0, 8));
  await assert.rejects(pageEnv(admin, kit, { add: ['nixpkgs:figlet', join(dir, 'library.wasm')] }), { code: 'wasi_program_required' });
  assert.deepEqual(names(await pageEnv(admin, kit)), []);
});

test('a manifest adds to the page, and with prune becomes all of it; library paths follow their packages', { timeout: 120_000 }, async t => {
  const { admin } = await openPage(t);
  const kit = await localPageEnvKit(admin, { app: admin });
  const figlet = (await kit.catalogue()).packages.find(p => p.attr === 'figlet');
  assert.ok(figlet);
  const [{ ref }] = figlet.commands;
  /** A lock of one Python library (any package stands in for it). */
  const library = (name: string) => ({
    format: 'chronolog-env-lock/v1',
    packages: { [name]: { ref, catalogue: 'cas:sha256-' + '0'.repeat(64) } },
    policy: { env: { CHRONOLOG_PYTHON_LIBDIRS: `/pkg/${name}/lib` } },
    mergePolicy: true,
  });
  const paths = async () => {
    const now = await pageEnv(admin, kit);
    assert.ok('policy' in now);
    return now.policy.env?.CHRONOLOG_PYTHON_LIBDIRS;
  };
  await pageEnv(admin, kit, { manifest: library('rich') });
  await pageEnv(admin, kit, { manifest: library('attrs') });
  assert.equal(await paths(), '/pkg/attrs/lib:/pkg/rich/lib', 'a second library does not hide the first');
  await pageEnv(admin, kit, { remove: ['pypi:rich'] });
  assert.equal(await paths(), '/pkg/attrs/lib');
  await pageEnv(admin, kit, { manifest: { format: 'chronolog-env/v1', packages: { banner: 'nixpkgs:figlet' } }, prune: true });
  assert.deepEqual([...new Set(names(await pageEnv(admin, kit)))], ['nixpkgs:figlet']);
  assert.equal(await paths(), undefined);
  await assert.rejects(pageEnv(admin, kit, { manifest: { format: 'something/v1' } }), { code: 'invalid_manifest' });
});

/** PyPI as these tests know it: `rich` brings two packages, `other` needs one of them. */
const PYPI = { rich: { '14.0.0': [], '15.0.0': ['markdown-it-py>=2.2'] }, 'markdown-it-py': { '4.4.0': ['mdurl~=0.1'] }, mdurl: { '0.1.2': [] }, other: { '1.0': ['mdurl'] } };

/** An administrator's page, with that PyPI in place of the network. */
async function openPythonPage(t: TestContext) {
  const { admin } = await openPage(t);
  const { fetchFn, asked } = stubPypi(PYPI);
  t.mock.method(globalThis, 'fetch', fetchFn);
  const kit = await localPageEnvKit(admin, { app: admin });
  return {
    change: (request: Parameters<typeof pageEnv>[2]) => pageEnv(admin, kit, request),
    asked,
    installed: async () => names(await pageEnv(admin, kit)),
  };
}

test('a manifest without versions gets the newest and what they require, once', { timeout: 120_000 }, async t => {
  const { change, asked } = await openPythonPage(t);
  const manifest = { format: 'chronolog-env/v1', packages: { rich: 'pypi:rich' } };
  const done = await change({ manifest });
  assert.ok('installed' in done);
  assert.deepEqual(done.installed.map(p => p.spec), ['pypi:markdown-it-py==4.4.0', 'pypi:mdurl==0.1.2', 'pypi:rich==15.0.0']);
  assert.ok(asked.some(url => url.startsWith('https://files.pythonhosted.org/rich/15.0.0/')));
  const again = await change({ manifest });
  assert.ok('changed' in again && !again.changed, 'the same manifest changes nothing');
  // A version it names is kept, and one nobody published is refused
  const pinned = await change({ manifest: { ...manifest, packages: { rich: 'pypi:rich==14.0.0' } }, prune: true });
  assert.ok('installed' in pinned);
  assert.deepEqual([pinned.installed.map(p => p.spec), pinned.removed], [['pypi:rich==14.0.0'], ['markdown-it-py', 'mdurl']]);
  await assert.rejects(change({ manifest: { ...manifest, packages: { gone: 'pypi:nobody-made-this' } } }), { code: 'PYPI_PACKAGE_UNKNOWN' });
});

test('a removed package takes along what came only with it', { timeout: 120_000 }, async t => {
  const { change, installed } = await openPythonPage(t);
  await change({ add: ['pypi:rich'] });
  await assert.rejects(change({ remove: ['mdurl'] }), { code: 'env_package_needed' });
  const gone = await change({ remove: ['rich'] });
  assert.ok('removed' in gone);
  assert.deepEqual(gone.removed, ['markdown-it-py', 'mdurl', 'rich']);
  assert.equal(gone.note, 'markdown-it-py and mdurl went with rich: nothing else needs them');
  assert.deepEqual(await installed(), []);

  // Added by name too, whether before, with or after, or needed by another: it stays
  await change({ add: ['pypi:rich'] });
  const kept = await change({ add: ['pypi:mdurl'] });
  assert.ok('installed' in kept && kept.changed && !kept.installed.length);
  await change({ remove: ['rich'] });
  assert.deepEqual(await installed(), ['mdurl']);
  await change({ remove: ['mdurl'] });
  await change({ add: ['pypi:rich', 'pypi:other'] });
  await change({ remove: ['rich'] });
  assert.deepEqual(await installed(), ['mdurl', 'other']);
});

test('a member who is no administrator installs from the terminal, and by a vote where the name is taken', { timeout: 180_000 }, async t => {
  const { admin, member } = await openPage(t);
  const kit = await localPageEnvKit(member, { app: member });
  const add = () => pageEnv(member, kit, { add: ['nixpkgs:figlet'] });
  await assert.rejects(add(), (error: { code?: string }) => error.code === 'os:admin_only' && /`pkg add figlet`/u.test(String(error)));
  // An administrator has the name
  const { hash } = await putBlobDag(admin.cas, PROGRAM, 'public');
  await (await admin.submit({ updates: [{ topic: 'os/desktop', command: 'installPackage', input: { name: 'figlet', ref: casRef(hash) } }], content: [String(hash)] })).materialized();
  await admin.sync();
  await member.sync();

  const asked = await runOnOs(member, { name: 'desktop', cmd: 'pkg add figlet', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '2' } });
  assert.equal(asked.result?.exitCode, 0, asked.result?.stderr);
  await member.sync();
  await assert.rejects(add(), { code: 'os:vote_pending' });

  await admin.sync();
  const [{ id }] = await admin.query('sudo', { query: 'recent', arguments: {} }) as { id: string }[];
  await (await admin.submit({ operationId: 'vote', updates: [{ topic: 'sudo', command: 'vote', input: { command: 'vote', arguments: { id, approve: true } } }] })).materialized();
  await admin.sync();
  await member.sync();
  const done = await add();
  assert.ok('approvedBy' in done && done.approvedBy === id);
  assert.deepEqual([...new Set(names(await pageEnv(member, kit)))].sort(), ['nixpkgs:figlet']);
});
