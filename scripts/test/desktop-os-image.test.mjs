// A Desktop's OS from each OS image root the release admits (docs/design/SHARED_OS_IMAGE.md), set
// up as the Desktop's own setup does (templates/desktop/setup.mjs DESKTOP_SANDBOX through
// provisionDeclarativeSandbox, with a host that holds the root): every program it binds fits its
// descriptor, a shell command runs, and a job runs to its exit.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLog, createLogIdentity, JetRegistry, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { importWasmOsModule, resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { OS_IMAGE_PROFILES, osImage } from '../lib/os-images.mjs';

// The setup helpers import `@tendriller/core/*` as a page's application does: from the built SDK
const SDK = join(import.meta.dirname, '../../dist/sdk');
const SDK_EXPORTS = JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')).exports;
registerHooks({
  resolve(specifier, context, next) {
    const sub = /^@tendriller\/core(\/.+)?$/u.exec(specifier);
    const target = sub && SDK_EXPORTS['.' + (sub[1] ?? '')];
    const file = typeof target === 'string' ? target : target?.import;
    return file ? { url: pathToFileURL(join(SDK, file)).href, shortCircuit: true } : next(specifier, context);
  },
});
const { provisionDeclarativeSandbox, upgradeWasmOsTopic } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.mjs');
const { DESKTOP_SANDBOX } = await import('../../docs/tutorial/templates/desktop/setup.mjs');

const DESKTOP_DIR = join(import.meta.dirname, '../../docs/tutorial/templates/desktop');

/** Run `fn` as the named step: a failure says which step it was. */
async function step(name, fn) {
  try { return await fn(); } catch (error) { throw new Error(`${name}: ${error?.message ?? error}`, { cause: error }); }
}
const TTY = { cols: 80, rows: 24 };

for (const exceptions of OS_IMAGE_PROFILES) {
  test(`a Desktop's OS from the ${exceptions ?? 'base'} image root binds programs that fit their descriptors, and runs a command and a job`, { timeout: 600_000 }, async () => {
    const image = await osImage({ exceptions });
    assert.ok(image, 'this checkout has the OS image');
    const root = image.ref.slice('cas:sha256-'.length);
    // The host holds the root whole: the setup names it and uploads nothing
    const host = {
      async request(path, { method = 'GET' } = {}) {
        assert.equal(method, 'GET', `the setup sent the host nothing: ${method} ${path}`);
        assert.equal(path, '/shared-images');
        return { images: [{ root, admitted: true, state: 'complete' }] };
      },
    };
    const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
    const owner = createLogIdentity({ accountId: 'owner' });
    const genesis = await createLog(service, { creator: owner, domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: [] }] });
    const app = await LogApplicationSession.open({ genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: true }, jetRegistry: new JetRegistry({ auditSampleRate: 0 }) });
    try {
      await app.sync();
      const spec = { ...DESKTOP_SANDBOX };
      if (exceptions === undefined) delete spec.exceptions;
      else spec.exceptions = exceptions;
      // The Desktop's own options: its tools, its process tree and its apps (pi)
      const { registeredApps } = await step('setup', () => provisionDeclarativeSandbox(app, spec, { callerDir: DESKTOP_DIR, host }));
      const config = app.session.authority.latest().registers.bindings.get('os/desktop').config;
      assert.equal(config.osImage, image.ref, 'the OS names the root');
      assert.ok(registeredApps.some(a => a.name === 'pi'), 'the Desktop\'s app is registered');

      const { runOnOs } = await importWasmOsModule('os.mjs');
      const run = await step('shell command', () => runOnOs(app, { name: 'desktop', cmd: 'echo image-root-ok | rg -c ok' }));
      assert.equal(run.result?.stdout?.trim(), '1', JSON.stringify(run.result));

      // A job, run as a process to its exit: a C program's job build
      const { execOnOs } = await importWasmOsModule('jobs.mjs');
      const proc = async pid => app.query('procs', { query: 'get', arguments: { pid } });
      const job = async (pid, argv) => {
        let cur = await step(`${argv[0]} start`, () => execOnOs(app, { name: 'desktop', argv, pid, tty: TTY, cwd: '/mnt' }));
        let out = cur?.stdoutDelta ?? '';
        for (let i = 0; i < 256 && (cur?.status === 'yielded' || cur?.status === 'ready'); i++) {
          const c = cur.pendingContinuation;
          const fence = { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId };
          const done = await step(`${argv[0]} slice ${i}`, async () => (await app.submit({ domain: 'os', attest: true,
            updates: [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: { pid, fence } } }] })).materialized());
          assert.equal(done.outcome, 'accepted', done.rejectionCode);
          await app.sync();
          cur = await proc(pid);
          out += cur?.stdoutDelta ?? '';
        }
        assert.equal(cur?.status, 'exited', JSON.stringify({ argv, status: cur?.status, exitCode: cur?.exitCode, out }));
        return out;
      };
      assert.match(await job('job-bc', ['bc', '--version']), /bc/u);
      // Not a CPython job here: at the pinned chronolog-os (4e3d521) its start takes over 14 GB and
      // fails "engine stack exhausted" in either profile when memory is short (filed upstream)
    } finally {
      await app.close?.();
    }
  });
}

/**
 * A workspace as a user's: @chronolog/wasm-os and every other package, but not the image
 * (@chronolog/wasm-os-nixpkgs). Returns the wasm-os directory, for TENDRIL_SANDBOX_ROOT.
 */
function workspaceWithoutImage(directory) {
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
  cpSync(join(source, 'src'), join(wasmOs, 'src'), { recursive: true });
  cpSync(join(source, 'package.json'), join(wasmOs, 'package.json'));
  symlinkSync(join(source, 'artifacts'), join(wasmOs, 'artifacts'));
  return wasmOs;
}

test('the Desktop agent\'s OS upgrade in a workspace without the image names the host\'s root, and with no image anywhere keeps the OS and says why', { timeout: 600_000 }, async () => {
  const exceptions = DESKTOP_SANDBOX.exceptions;
  const image = await osImage({ exceptions });
  const root = image.ref.slice('cas:sha256-'.length);
  const hostWith = images => ({ async request(path, { method = 'GET' } = {}) {
    assert.equal(`${method} ${path}`, 'GET /shared-images', 'the upgrade sends the host nothing');
    return { images };
  } });
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity({ accountId: 'owner' });
  const genesis = await createLog(service, { creator: owner, domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: [] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true }, jetRegistry: new JetRegistry({ auditSampleRate: 0 }) });
  const directory = mkdtempSync(join(tmpdir(), 'desktop-no-image-'));
  const saved = process.env.TENDRIL_SANDBOX_ROOT;
  try {
    await app.sync();
    // A page made before shared images: its OS pins this checkout's image in the page
    await step('setup', () => provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, { callerDir: DESKTOP_DIR }));
    const config = () => app.session.authority.latest().registers.bindings.get('os/desktop').config;
    const before = config();
    assert.equal(before.osImage, image.ref);

    // The agent's device: the user's workspace, without the image package
    process.env.TENDRIL_SANDBOX_ROOT = workspaceWithoutImage(directory);
    assert.equal(resolveWasmOsDir(), process.env.TENDRIL_SANDBOX_ROOT);
    const bare = await import(pathToFileURL(join(process.env.TENDRIL_SANDBOX_ROOT, 'src/os.mjs')).href);
    await assert.rejects(bare.osImageRoot(app.cas, { exceptions }), /PREINSTALLED_IMAGE_MISSING/u);

    // No image on the host, or no host: the OS keeps its binding, and the result says why
    for (const host of [hostWith([]), hostWith([{ root, admitted: true, state: 'filling' }]), null]) {
      const result = await step('upgrade without an image', () => upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host }));
      assert.equal(result.upgraded, false);
      assert.match(result.skipped, /^OS_IMAGE_UNAVAILABLE/u);
      assert.deepEqual(config(), before);
    }
    // The host holds the release's root of the Desktop's profile: the OS names it, once
    const held = hostWith([{ root, admitted: true, state: 'complete' }]);
    const result = await step('upgrade', () => upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host: held }));
    assert.equal(result.skipped, undefined);
    assert.equal(config().osImage, image.ref);
    assert.equal((await upgradeWasmOsTopic(app, DESKTOP_SANDBOX, { host: held })).upgraded, false, 'a current OS binds nothing');

    const { runOnOs } = await importWasmOsModule('os.mjs');
    const run = await step('shell command', () => runOnOs(app, { name: 'desktop', cmd: 'echo upgraded | rg -c up' }));
    assert.equal(run.result?.stdout?.trim(), '1', JSON.stringify(run.result));
  } finally {
    if (saved === undefined) delete process.env.TENDRIL_SANDBOX_ROOT; else process.env.TENDRIL_SANDBOX_ROOT = saved;
    rmSync(directory, { recursive: true, force: true });
    await app.close?.();
  }
});
