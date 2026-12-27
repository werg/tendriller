// A Desktop's OS from each OS image root the release admits (docs/design/SHARED_OS_IMAGE.md), set
// up as the Desktop's own setup does (templates/desktop/setup.ts DESKTOP_SANDBOX through
// provisionDeclarativeSandbox, with a host that holds the root): every program it binds fits its
// descriptor, a shell command runs, and a job runs to its exit.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { generateEpochKey, groupEpoch, createLog, createLogIdentity, JetRegistry, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { contentInStore } from '@chronolog/peer-session/log-service';
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { importWasmOsModule, resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { osImage, releaseOsImageDigest } from '../lib/os-images.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';
import { exportFile } from '../lib/package-exports.ts';

// The setup helpers import `@tendriller/core/*` as a page's application does: this checkout's
// session module of that name (what the SDK ships), else the built SDK's export
const ROOT = join(import.meta.dirname, '../..');
const SDK = join(ROOT, 'dist/sdk');
let sdkExports: Record<string, unknown> | undefined;
registerHooks({
  resolve(specifier, context, next) {
    const sub = /^@tendriller\/core(\/.+)?$/u.exec(specifier);
    if (!sub) return next(specifier, context);
    const source = sub[1] ? join(ROOT, 'session', sub[1].slice(1) + '.ts') : null;
    if (source !== null && existsSync(source)) return { url: pathToFileURL(source).href, shortCircuit: true };
    sdkExports ??= (JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports;
    const target = sdkExports['.' + (sub[1] ?? '')];
    const file = exportFile(target as Parameters<typeof exportFile>[0]);
    return file ? { url: pathToFileURL(join(SDK, file)).href, shortCircuit: true } : next(specifier, context);
  },
});
const { provisionDeclarativeSandbox, upgradeWasmOsTopic } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.ts');
const { DESKTOP_SANDBOX } = await import('../../docs/tutorial/templates/desktop/setup.ts');
const { kitContentRoot } = await import('../../docs/tutorial/shared/helpers/kit-content.ts');

const DESKTOP_DIR = join(import.meta.dirname, '../../docs/tutorial/templates/desktop');

/** Run `fn` as the named step: a failure says which step it was. */
async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new Error(`${name}: ${(error as { message?: unknown } | null | undefined)?.message ?? error}`, { cause: error });
  }
}
const TTY = { cols: 80, rows: 24 };

/** What these tests read of the `os/desktop` topic's binding and state. */
interface OsBinding {
  config: { osImage: string; sudo?: string };
}

interface ProcState {
  status?: string;
  exitCode?: number;
  stdoutDelta?: string;
  pendingContinuation?: { incarnation: number; checkpointRoot: string; stepId: string };
}

const desktop = async (app: LogApplicationSession): Promise<{ packages?: Record<string, unknown> }> =>
  (await app.query('os/desktop', null)) as { packages?: Record<string, unknown> };

test("a Desktop's OS from the image root binds programs that fit their descriptors, and runs a command and a job", { timeout: 600_000 }, async () => {
  const image = await osImage();
  assert.ok(image, 'this checkout has the OS image');
  const root = image.ref.slice('cas:sha256-'.length);
  // The host holds the root whole: the setup names it and uploads nothing
  const host = {
    async request(path: string, { method = 'GET' } = {}) {
      assert.equal(method, 'GET', `the setup sent the host nothing: ${method} ${path}`);
      assert.equal(path, '/shared-images');
      return { images: [{ root, admitted: true, state: 'complete' }] };
    },
  };
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(service, { creator: owner, creatorAccountId: 'owner', domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: [] }] });
  const app = await LogApplicationSession.open({
    genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'own' }, jetRegistry: new JetRegistry({ auditSampleRate: 0 }),
  });
  try {
    await app.sync();
    const spec = { ...DESKTOP_SANDBOX };
    // The Desktop's own options: its tools, its process tree and its apps (pi)
    const installs: string[][] = [];
    const batches: string[][] = [];
    let rejectInstall = true;
    const submit = app.submit.bind(app);
    app.submit = async request => {
      const names = request.updates?.filter(u => u.command === 'installPackage').map(u => (u.input as { name: string }).name);
      if (names?.length && rejectInstall) {
        rejectInstall = false;
        return fake({ materialized: async () => ({ outcome: 'rejected' as const, rejectionCode: 'test_refusal' }) });
      }
      if (names?.length) installs.push(names);
      batches.push(request.updates.map(u => u.command ?? ''));
      return submit(request);
    };
    const options = {
      callerDir: DESKTOP_DIR, host,
      setupUpdates: (apps: Array<{ name: string; descriptorRef: string }>) => {
        assert.ok(apps.some(a => a.name === 'pi'));
        return {
          updates: [{ topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: '/registered' } } }],
          content: apps.map(a => a.descriptorRef.slice('cas:sha256-'.length)),
        };
      },
    };
    await assert.rejects(provisionDeclarativeSandbox(app, spec, options), /SANDBOX_PACKAGES_FAILED:test_refusal/);
    assert.equal((await desktop(app)).packages?.['tendril-build'], undefined);
    assert.ok(!await app.query('vfs', { query: 'stat', arguments: { path: spec.seed[0].path } }), 'a refused Desktop setup leaves no starter files');
    const provisioned = await step('setup', () => provisionDeclarativeSandbox(app, spec, options));
    assert.ok(provisioned);
    const { registeredApps } = provisioned;
    assert.deepEqual(installs, [['tendril-build', 'tendriller-sdk', ...spec.tools.map(t => t.name)]]);
    assert.ok(batches.some(commands => commands.includes('mkdir') && commands.includes('writeFile')), 'seed directories and files together');
    assert.ok(batches.some(commands => commands.includes('installPackage') && commands.includes('applyEnv') && commands.includes('mkdir') && commands.includes('writeFile')), 'install packages, policy and app updates together');
    await provisionDeclarativeSandbox(app, spec, { callerDir: DESKTOP_DIR, host });
    assert.equal(installs.length, 1, 'a repeated setup installs nothing');
    const config = (present(app.session.authority?.latest().registers.bindings.get('os/desktop')) as OsBinding).config;
    assert.equal(await releaseOsImageDigest(ROOT), await app.query('os/desktop', { query: 'image' }),
      'the advertised release digest must match the shared image bound at setup');
    assert.equal(config.osImage, image.ref, 'the OS names the root');
    assert.ok(registeredApps.some(a => a.name === 'pi'), "the Desktop's app is registered");

    const { runOnOs } = await importWasmOsModule('os.mjs');
    const run = (await step('shell command', () => runOnOs(app, { name: 'desktop', cmd: 'echo image-root-ok | rg -c ok' }))) as { result?: { stdout?: string } };
    assert.equal(run.result?.stdout?.trim(), '1', JSON.stringify(run.result));

    // A job, run as a process to its exit: the job build of a C program in the image
    const { execOnOs, processTreeTopic } = await importWasmOsModule('jobs.mjs');
    const proc = async (pid: string): Promise<ProcState | null> =>
      (await app.query(processTreeTopic(pid), { query: 'get', arguments: { pid } })) as ProcState | null;
    const job = async (pid: string, argv: string[]): Promise<string> => {
      const procTopic = processTreeTopic(pid);
      let cur: ProcState | null = await step(`${argv[0]} start`, () => execOnOs(app, { name: 'desktop', argv, pid, tty: TTY, cwd: '/mnt', procs: procTopic }));
      let out = cur?.stdoutDelta ?? '';
      for (let i = 0; i < 256 && (cur?.status === 'yielded' || cur?.status === 'ready'); i++) {
        const c = cur.pendingContinuation;
        assert.ok(c);
        const fence = { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId };
        const done = await step(`${argv[0]} slice ${i}`, async () => (await app.submit({
          attest: true,
          updates: [{ topic: procTopic, command: 'step', input: { command: 'step', arguments: { pid, fence } } }],
        })).materialized());
        assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined);
        await app.sync();
        cur = await proc(pid);
        out += cur?.stdoutDelta ?? '';
      }
      assert.equal(cur?.status, 'exited', JSON.stringify({ argv, status: cur?.status, exitCode: cur?.exitCode, out }));
      return out;
    };
    assert.match(await job('job-sqlite', ['sqlite3', '--version']), /^3\./u);
  } finally {
    await app.close?.();
  }
});

/**
 * A workspace as a user's: @chronolog/wasm-os and every other package, but not the image
 * (@chronolog/wasm-os-nixpkgs). Returns the wasm-os directory, for TENDRIL_SANDBOX_ROOT.
 */
function workspaceWithoutImage(directory: string): string {
  const modules = join(import.meta.dirname, '../../node_modules');
  const target = join(directory, 'node_modules');
  mkdirSync(join(target, '@chronolog'), { recursive: true });
  for (const name of readdirSync(modules)) if (name !== '@chronolog' && name !== '.bin') symlinkSync(join(modules, name), join(target, name));
  for (const name of readdirSync(join(modules, '@chronolog'))) {
    if (name === 'wasm-os-nixpkgs' || name === 'wasm-os') continue;
    symlinkSync(join(modules, '@chronolog', name), join(target, '@chronolog', name));
  }
  // wasm-os's own files are copied, so it resolves packages from this workspace, not the checkout's
  const source = resolveWasmOsDir(), wasmOs = join(target, '@chronolog/wasm-os');
  mkdirSync(wasmOs);
  const codeDir = existsSync(join(source, 'dist')) ? 'dist' : 'src';
  cpSync(join(source, codeDir), join(wasmOs, codeDir), { recursive: true });
  cpSync(join(source, 'package.json'), join(wasmOs, 'package.json'));
  symlinkSync(join(source, 'artifacts'), join(wasmOs, 'artifacts'));
  return wasmOs;
}

test("the Desktop agent's OS upgrade in a workspace without the image names the host's root, and with no image anywhere keeps the OS and says why", { timeout: 600_000 }, async () => {
  const image = await osImage();
  assert.ok(image, 'this checkout has the OS image');
  const root = image.ref.slice('cas:sha256-'.length);
  const hostWith = (images: Array<{ root: string; admitted: boolean; state: string }>) => ({
    async request(path: string, { method = 'GET' } = {}) {
      assert.equal(`${method} ${path}`, 'GET /shared-images', 'the upgrade sends the host nothing');
      return { images };
    },
  });
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(service, { creator: owner, creatorAccountId: 'owner', domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['sudo'] }] });
  const app = await LogApplicationSession.open({
    genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'own' }, jetRegistry: new JetRegistry({ auditSampleRate: 0 }),
  });
  const directory = ownedTempDir('desktop-no-image-');
  const saved = process.env.TENDRIL_SANDBOX_ROOT;
  try {
    await app.sync();
    // Set up without a host: the OS pins this checkout's image in the page
    await step('setup', () => provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, { callerDir: DESKTOP_DIR }));
    const config = () => (present(app.session.authority?.latest().registers.bindings.get('os/desktop')) as OsBinding).config;
    const before = config();
    assert.equal(before.osImage, image.ref);

    // The agent's device: the user's workspace, without the image package
    process.env.TENDRIL_SANDBOX_ROOT = workspaceWithoutImage(directory);
    assert.equal(resolveWasmOsDir(), process.env.TENDRIL_SANDBOX_ROOT);
    const bare = await importWasmOsModule('os', { root: process.env.TENDRIL_SANDBOX_ROOT }) as { osImageRoot(cas: unknown): Promise<unknown> };
    await assert.rejects(bare.osImageRoot(app.cas), /PREINSTALLED_IMAGE_MISSING/u);

    // No image on the host, or no host: the OS keeps its binding, and the result says why
    for (const host of [hostWith([]), hostWith([{ root, admitted: true, state: 'filling' }]), null]) {
      const result = await step('upgrade without an image', () => upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host }));
      assert.equal(result.upgraded, false);
      assert.match(result.skipped ?? '', /^OS_IMAGE_UNAVAILABLE/u);
      assert.deepEqual(config(), before);
    }
    // The host holds the release's root of the Desktop's profile: the OS names it, once
    const held = hostWith([{ root, admitted: true, state: 'complete' }]);
    const result = await step('upgrade', () => upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host: held }));
    assert.equal(result.skipped, undefined);
    assert.equal(config().osImage, image.ref);
    assert.equal((await upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host: held })).upgraded, false, 'a current OS binds nothing');

    const { runOnOs } = await importWasmOsModule('os.mjs');
    const run = (await step('shell command', () => runOnOs(app, { name: 'desktop', cmd: 'echo upgraded | rg -c up' }))) as { result?: { stdout?: string } };
    assert.equal(run.result?.stdout?.trim(), '1', JSON.stringify(run.result));
  } finally {
    if (saved === undefined) delete process.env.TENDRIL_SANDBOX_ROOT; else process.env.TENDRIL_SANDBOX_ROOT = saved;
    rmSync(directory, { recursive: true, force: true });
    await app.close?.();
  }
});

/** The nodes under `root` in `cas`, `root` included. */
async function graph(cas: ContentAddressedStore, root: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const todo = [root];
  while (todo.length > 0) {
    const hash = todo.pop();
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    for (const link of (await cas.get(hash))?.links ?? []) todo.push(link);
  }
  return seen;
}

for (const encrypted of [true, false]) test((encrypted ? 'Private' : 'Public') + ' Desktop uses shared packages without uploading them and enforces the machine execution policy', { timeout: 600_000 }, async () => {
  // The host's shared store: the release's image root and kit root, held whole
  const store = new MemoryBytesStore(), shared = new ContentAddressedStore({ store });
  const os = await importWasmOsModule('os.mjs');
  const image = (await os.osImageRoot(shared)).ref.slice('cas:sha256-'.length);
  const kit = await kitContentRoot(shared, { wasmOsDir: resolveWasmOsDir() });
  assert.ok(kit, "this checkout has the kit's tools and apps");
  const kitNodes = await graph(shared, kit.ref.slice('cas:sha256-'.length));
  const held = new Set([...await graph(shared, image), ...kitNodes]);
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content: [contentInStore({ store, whole: async hashes => hashes.map(h => held.has(h)) })] });
  const sent: Array<{ hash: string; encoded: Uint8Array }> = [];
  const putContent = service.putContent.bind(service);
  service.putContent = async request => { sent.push(...request.body.nodes); return putContent(request); };
  const owner = createLogIdentity();
  const group = 'a'.repeat(64), key = generateEpochKey();
  const genesis = await createLog(service, {
    creator: owner, creatorAccountId: 'owner',
    ...(encrypted ? { initialGroups: [groupEpoch(group, key)] } : {}),
    domains: [{ domain: 'os', privacy: { content: encrypted ? { group } : 'public' }, isDefaultDomain: true, topics: encrypted ? ['vfs', 'db'] : [] }],
  });
  const app = await LogApplicationSession.open({
    genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'own' }, jetRegistry: new JetRegistry({ auditSampleRate: 0 }),
  });
  try {
    if (encrypted) app.session.setGroupKey(group, key);
    await app.sync();
    const groups: string[][] = [];
    const kitProbes: number[] = [];
    const initialBindings: Array<{ topic: string; domain: string; imports: Record<string, string>; module: string }> = [];
    const holds = service.holdsContent.bind(service);
    service.holdsContent = (logId, hashes) => {
      if (hashes.filter(hash => kitNodes.has(hash)).length > 1) kitProbes.push(groups.length);
      return holds(logId, hashes);
    };
    if (encrypted) {
      // The creator supplies the drive and database for the first binding batch.
      const std = await seedStandardModules(app.cas);
      initialBindings.push(...['vfs', 'db'].map(topic => ({
        topic, domain: 'os', imports: std, module: std[topic === 'db' ? 'chronolog/sql' : 'chronolog/vfs'],
      })));
      const bind = app.session.bindTopics.bind(app.session);
      app.session.bindTopics = params => { groups.push(params.flatMap(p => (Array.isArray(p.topic) ? p.topic : [p.topic]))); return bind(params); };
    }
    const host = { async request() { return { images: [{ root: image, admitted: true, state: 'complete' }] }; } };
    const provisioned = await step('setup', () => provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, { callerDir: DESKTOP_DIR, host, initialBindings }));
    assert.ok(provisioned);
    const { registeredApps } = provisioned;
    if (encrypted) assert.equal(kitProbes[0], 0, 'start preparing the shared tools before waiting for OS binding');
    if (encrypted) {
      assert.equal(groups.length, 1, 'one binding batch for the whole Desktop');
      for (const topic of ['os/desktop', 'source', 'vfs', 'db', 'proc-tree/*']) {
        assert.equal(groups[0].filter(t => t === topic).length, 1, topic);
      }
    }
    assert.ok(registeredApps.some(a => a.name === 'pi'), "the Desktop's app is registered");
    const kitSent = sent.filter(node => kitNodes.has(node.hash));
    assert.deepEqual(kitSent.map(node => node.hash), [], "no node of the kit's content is sent");

    // The tools run from the host's copy on both public and private encrypted pages!
    const sentBeforeRun = sent.length;
    const run = (await step('shell command', () => os.runOnOs(app, { name: 'desktop', cmd: 'echo kit-content-ok | rg -c ok' }))) as { result?: { stdout?: string } };
    assert.equal(run.result?.stdout?.trim(), '1', JSON.stringify(run));
    if (encrypted) {
      const runNodes = sent.slice(sentBeforeRun);
      for (const node of runNodes) {
        const text = Buffer.from(node.encoded).toString('utf8');
        assert.equal(text.includes('kit-content-ok'), false, 'private encrypted OS run must not leak plaintext command/output in uploaded CAS nodes');
        assert.equal(text.includes('chronolog-drv/v2'), false, 'private encrypted OS run must not publish unsealed derivation nodes to host');
        assert.equal(text.includes('chronolog-tree/v1'), false, 'private encrypted OS run must not publish unsealed tree nodes to host');
      }
    }
    const packages = present((await desktop(app)).packages);
    for (const name of ['tendril-build', 'rg', 'jq', 'wcc']) assert.ok(packages[name], `/pkg/${name} is installed`);
  } finally {
    await app.close?.();
  }
});

test('a new page\'s declared sandbox binds the drive, the OS and the app\'s own topics in one authority fact, with its directories in the package write', { timeout: 600_000 }, async t => {
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(service, { creator: identity, domains: [{ domain: 'app', isDefaultDomain: true, topics: ['files', 'os/dev', 'procs', 'vfs'] }] });
  const app = await LogApplicationSession.open({ genesis, identity, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => app.close());
  await app.sync();
  const std = await seedStandardModules(app.cas);
  const facts: string[][] = [];
  const bind = app.session.bindTopics.bind(app.session);
  app.session.bindTopics = params => { facts.push(params.flatMap(p => (Array.isArray(p.topic) ? p.topic : [p.topic]))); return bind(params); };
  const spec = { name: 'dev', topics: ['vfs', 'procs'], dirs: ['/shared', '/shared/work'], installSdk: false };
  const own = { domain: 'app', topic: 'files', module: std['chronolog/vfs'], imports: std };
  assert.ok(await step('setup', () => provisionDeclarativeSandbox(app, spec, { initialBindings: [own] })));
  assert.equal(facts.length, 1, JSON.stringify(facts));
  for (const topic of ['files', 'vfs', 'os/dev']) assert.equal(facts[0].filter(x => x === topic).length, 1, topic);
  for (const path of spec.dirs) assert.ok(await app.query('vfs', { query: 'stat', arguments: { path } }), path);
  // Setting it up again changes nothing
  await provisionDeclarativeSandbox(app, spec);
  assert.equal(facts.length, 1);
});

test('the standalone kit accepts guarded terminal launches and refuses an unstaged write', async () => {
  const { ensureProcTreeTopic } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.ts');
  const { terminalJobUpdates } = await import('../../docs/tutorial/shared/helpers/proc-operation.ts');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['procs'] }] });
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  try {
    await app.caughtUp();
    await ensureProcTreeTopic(app, { domain: 'os', apps: [{ name: 'pi', kind: 'tui' }], wasmOsDir: join(ROOT, 'dist/kit/wasm-os') });
    await app.caughtUp();
    const [, apply] = terminalJobUpdates({ topic: 'os/desktop', pid: 'guard', argv: ['nano', 'file.txt'], cwd: '/mnt/shared', tty: TTY });
    assert.equal((apply.input as { arguments: { protectFile?: string } }).arguments.protectFile, '/shared/file.txt');
    // Without a staged OS launch the reducer must refuse. A stale package
    // rejects the guard in schema validation before reaching the reducer.
    const op = await app.submit({ updates: [apply] });
    assert.equal((await op.materialized()).rejectionCode, 'proc:nothing_to_start');

    // A page bound when Chronolog's process tree was older gets today's on its next setup, and only then
    const binding = () => present(app.session.authority?.latest().registers.bindings?.get('procs'));
    const now = binding();
    const tree = 'chronolog/proc-tree';
    const today = present(present(now.imports)[tree]);
    const source = present(await app.cas.get(today.replace('cas:sha256-', '')));
    const release = async (name: string): Promise<string> =>
      'cas:sha256-' + (await app.cas.put(new Uint8Array([...source.bytes, ...new TextEncoder().encode(`\n// ${name}\n`)]), source.links, 'public'));
    const older = await release('older'), newer = await release('newer');
    const bindTree = async (ref: string, config = now.config): Promise<void> => {
      assert.notEqual((await app.session.bindTopic({ domain: 'os', topic: 'procs', module: now.module, imports: { ...now.imports, [tree]: ref }, config })).ok, false);
      await app.caughtUp();
    };
    await bindTree(older);
    const setup = {
      domain: 'os', apps: [{ name: 'pi', kind: 'tui' }], wasmOsDir: join(ROOT, 'dist/kit/wasm-os'),
      superseded: (name: string, ref: string) => name === tree && ref === older,
    };
    assert.equal(present(binding().imports)[tree], older);
    await ensureProcTreeTopic(app, setup);
    await app.caughtUp();
    assert.equal(present(binding().imports)[tree], today);
    const bound = binding();
    await ensureProcTreeTopic(app, setup);
    await app.caughtUp();
    assert.equal(binding(), bound, 'nothing is bound again when nothing changed');

    // One this build does not know is a newer build's: an older page only adds what it runs
    await bindTree(newer);
    const kept = binding();
    await ensureProcTreeTopic(app, setup);
    await app.caughtUp();
    assert.equal(binding(), kept);
    await bindTree(newer, { ...(now.config as object), derive: { descriptors: [] } });
    await ensureProcTreeTopic(app, setup);
    await app.caughtUp();
    assert.equal(present(binding().imports)[tree], newer);
    assert.deepEqual(binding().config, now.config, 'its app is allowed again');
  } finally { await app.close(); }
});
