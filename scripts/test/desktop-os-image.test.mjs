// A Desktop's OS from each OS image root the release admits (docs/design/SHARED_OS_IMAGE.md), set
// up as the Desktop's own setup does (templates/desktop/setup.mjs DESKTOP_SANDBOX through
// provisionDeclarativeSandbox, with a host that holds the root): every program it binds fits its
// descriptor, a shell command runs, and a job runs to its exit.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLog, createLogIdentity, JetRegistry, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.mjs';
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
const { provisionDeclarativeSandbox } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.mjs');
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
