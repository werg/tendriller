// SPDX-License-Identifier: MIT
import test, { type TestContext } from 'node:test';
import { joinRequiredBy, planRemoval, removalNote, removalRefusal } from '@chronolog/wasm-os/converge';
import { fake } from './helpers/fake.ts';
import assert from 'node:assert/strict';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, MemoryBytesStore, notaryPolicy } from '@chronolog/peer-session/log-service';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs } from '@chronolog/wasm-os';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { runSpeculativeMachineForks } from '../../contract/machine-fork-compare.ts';
import { replayProcFromFrame } from '../../contract/proc-debugger.ts';
import { runSandboxTestSuite } from '../../contract/sandbox-test-runner.ts';
import { pageEnv } from '../../contract/page-env.ts';
import { createIncrementalHmrSession } from '../../contract/sandbox-tools.ts';
import { checkReducerModule } from '../../contract/source-tools.ts';
import type { PageEnvKit } from '../../contract/sandbox-tools-types.mjs';

const refOf = (digit: string): string => `cas:sha256-${digit.repeat(64)}`;

type CreateLogDomains = Parameters<typeof createLog>[1]['domains'];

/** A page log, executing its own runs. */
async function openLog(t: TestContext, domains: CreateLogDomains) {
  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 60_000, intervalMs: 50 }),
    domains,
  });
  const app = await LogApplicationSession.open({
    host,
    genesis,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
    derive: { policy: { mode: 'execute' }, attest: 'own' },
  });
  t.after(() => app.close());
  await app.sync();
  return app;
}

interface FakeUpdate {
  command?: string;
}
interface FakeSessionOptions {
  files?: Record<string, string>;
  run?: (update: FakeUpdate) => { exitCode: number; stdout: string; stderr: string };
  refuse?: ((updates: FakeUpdate[]) => string | false) | null;
  topic?: string;
}

/** A session whose branch answers `run` and drive reads from `files`; `submit` may refuse. */
function fakeSession({
  files = {},
  run = () => ({ exitCode: 0, stdout: '', stderr: '' }),
  refuse = null,
  topic = 'os/dev',
}: FakeSessionOptions = {}) {
  const ran: FakeUpdate[] = [];
  const reader = {
    genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['vfs', topic] }] },
    async query(_topic: string, input?: unknown) {
      const request = input as { query?: string; arguments?: { path?: string } } | undefined;
      const path = request?.arguments?.path;
      if (path !== undefined && request?.query === 'stat') {
        return Object.hasOwn(files, path) ? { kind: 'file', path, size: files[path].length } : null;
      }
      if (path !== undefined && request?.query === 'readRange') {
        return Object.hasOwn(files, path) ? { base64: Buffer.from(files[path]).toString('base64') } : null;
      }
      return null;
    },
  };
  const submit = async ({ updates }: { updates: FakeUpdate[] }) => {
    ran.push(...updates);
    const reason = refuse?.(updates);
    if (reason) {
      return {
        accepted: false,
        outcomes: [{ outcome: 'rejected' as const, reason: 'ATOMIC_FACT_ROLLED_BACK' }, { outcome: 'rejected' as const, reason }],
        states: {},
      };
    }
    return {
      accepted: true,
      outcomes: updates.map(update => ({
        outcome: 'accepted' as const,
        ...(update.command === 'run' ? { result: { result: run(update) } } : {}),
      })),
      states: {},
    };
  };
  // As a real branch: it cannot branch again, and does not name its page's topics
  const session = {
    ...reader,
    async simulate(submission: { updates: readonly FakeUpdate[] }) {
      const { outcomes, states } = await submit(submission as { updates: FakeUpdate[] });
      return { outcomes, states };
    },
    async branch() {
      return { query: reader.query, submit, async close() {} };
    },
  };
  return { session: fake<Parameters<typeof runSandboxTestSuite>[0]>(session), ran };
}

test('on a Desktop page: tests by path run, forks compare with a page build, and refusals keep their reason', async t => {
  const app = await openLog(t, [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/desktop'] }]);
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true);
  await app.sync();
  await createOs(app, { name: 'desktop', domain: 'app', drive: 'vfs' });
  const write = (path: string, text: string) => ({ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path, text, parents: true } } });
  const seeded = await app.submit({
    operationId: 'seed.tests',
    updates: [
      write('/shared/lib.mjs', 'export const double = x => x * 2;\n'),
      write('/shared/tests/lib.test.mjs', `import test from 'node:test'; import assert from 'node:assert/strict'; import { double } from '../lib.mjs';
      test('double', () => assert.equal(double(5), 10)); test('wrong on purpose', () => assert.equal(double(5), 11));`),
    ],
  });
  assert.equal((await seeded.materialized()).outcome, 'accepted');

  // No topic is named: the page's OS is os/desktop
  const byPath = await runSandboxTestSuite(app, { kind: 'js', testFiles: [{ path: 'tests/lib.test.mjs' }] });
  assert.deepEqual(
    byPath.lanes[0].cases?.map(c => [c.name, c.ok]),
    [['double', true], ['wrong on purpose', false]],
    byPath.lanes[0].stderr ?? byPath.lanes[0].error ?? '',
  );
  assert.deepEqual([byPath.ok, byPath.passed, byPath.failed], [false, 1, 1]);

  const compared = await runSpeculativeMachineForks(app, {
    candidates: [
      { label: 'refused', edits: [{ path: '/shared/lib.mjs', text: '' }, { path: '/', text: 'x' }] },
      { label: 'built', edits: [{ path: '/shared/app/index.html', text: '<p>hi</p>' }], buildPageDir: '/mnt/shared/app' },
      { label: 'tested', testKind: 'js', testFiles: [{ path: '/shared/a.test.mjs', text: `import test from 'node:test'; test('runs', () => {});` }] },
    ],
  });
  const [refused, built, tested] = compared.candidates;
  assert.deepEqual([refused.stage, refused.error], ['edit', 'vfs:invalid_path']);
  assert.equal(built.build?.ok, false, 'no tendril-build is installed here: the candidate failed, not the comparison');
  assert.equal(tested.tests?.passed, 1);
  assert.equal(compared.winner, 'tested');
});

test('a process replays from a step of its history on the real proc-tree reducer', async t => {
  const app = await openLog(t, [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['procs'] }]);
  const owner = app.publicKeyHex;
  const first = `cas:sha256-${await app.cas.put(new TextEncoder().encode('checkpoint 1'), [], 'public')}`;
  const second = `cas:sha256-${await app.cas.put(new TextEncoder().encode('checkpoint 2'), [], 'public')}`;
  const at = (step: number, checkpointRoot: string, stdout: string) => ({ step, checkpointRoot, ramRoot: null, frame: null, stdout });
  const proc = {
    ...at(2, second, 'one two'),
    pid: 'job',
    status: 'exited',
    exitCode: 1,
    owner,
    ownerKey: owner,
    incarnation: 1,
    children: [],
    consumedSteps: {},
    inbox: [],
    openFds: [],
    capabilities: {},
    permissions: { compute: 'writers', deliver: 'writers', signal: 'owner', fork: 'writers' },
    stepHistory: [at(1, first, 'one'), at(2, second, 'one two')],
  };
  const bound = await app.session.bindTopic({
    domain: 'app',
    topic: 'procs',
    module: await putProcTreeProgram(app.cas),
    imports: await seedStandardModules(app.cas),
    config: { derive: { descriptors: [first] } },
    initialState: { format: 'chronolog-proc-tree/v1', drive: 'vfs', procs: { job: proc }, order: ['job'], driveOutput: null },
  });
  assert.equal(bound.ok, true);
  await app.sync();
  assert.equal((await app.query('procs', { query: 'get', arguments: { pid: 'job' } }) as { status?: string }).status, 'exited');

  const replay = await replayProcFromFrame(app, { pid: 'job', fromFrame: { step: 1, checkpointRoot: first } });
  assert.equal(replay.ok, true, replay.reason);
  assert.equal(replay.stdout, 'one', 'it starts from step 1, not from where the process ended');
  const missing = await replayProcFromFrame(app, { pid: 'job', fromFrame: { step: 1, checkpointRoot: second } });
  assert.deepEqual([missing.ok, missing.reason], [false, 'proc:unknown_checkpoint']);
});

test('a suite that runs no test fails as no_tests_run in every lane', async () => {
  const reasonOf = async (
    options: NonNullable<Parameters<typeof runSandboxTestSuite>[1]>,
    run?: (update: FakeUpdate) => { exitCode: number; stdout: string; stderr: string },
  ) => {
    const { session } = fakeSession({ run });
    const receipt = await runSandboxTestSuite(session, { topic: 'os/dev', domain: 'app', ...options });
    return [receipt.ok, receipt.reason, receipt.total];
  };
  const none = [false, 'no_tests_run', 0];
  const report = (cases: number) => () => ({
    exitCode: 0,
    stdout: `__CHRONOLOG_TEST_JSON__${JSON.stringify({ passed: cases, failed: 0, total: cases, cases: [] })}\n`,
    stderr: '',
  });
  const files = [{ path: 'a.test.mjs', text: '// no test' }];
  assert.deepEqual(await reasonOf({ kind: 'auto' }), none, 'no lane applies');
  assert.deepEqual(await reasonOf({ kind: 'js' }), none, 'no file given');
  assert.deepEqual(await reasonOf({ kind: 'js', testFiles: files }, report(0)), none, 'the files registered nothing');
  assert.deepEqual(await reasonOf({ kind: 'js', testFiles: files }, () => ({ exitCode: 0, stdout: '', stderr: '' })), none, 'a file ended the program before the tests');
  assert.deepEqual(await reasonOf({ kind: 'typecheck' }), none, 'neither a page nor a domain to check');
  assert.deepEqual(await reasonOf({ kind: 'python' }, () => ({ exitCode: 0, stdout: '', stderr: 'Ran 0 tests in 0.000s\n\nOK\n' })), none);
  assert.deepEqual(await reasonOf({ kind: 'python' }, () => ({ exitCode: 5, stdout: '', stderr: 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n' })), none);
  assert.deepEqual(await reasonOf({ kind: 'python' }, () => ({ exitCode: 0, stdout: '', stderr: 'Ran 2 tests in 0.001s\n\nOK (skipped=2)\n' })), none);
  assert.deepEqual(await reasonOf({ kind: 'c' }, () => ({ exitCode: 0, stdout: "make: Nothing to be done for 'test'.\n", stderr: '' })), none);
  // The nearest suites that do run something pass
  assert.deepEqual(await reasonOf({ kind: 'js', testFiles: files }, report(1)), [true, undefined, 1]);
  assert.deepEqual(await reasonOf({ kind: 'python' }, () => ({ exitCode: 0, stdout: '', stderr: 'Ran 2 tests in 0.001s\n\nOK (skipped=1)\n' })), [true, undefined, 1]);
  assert.deepEqual(await reasonOf({ kind: 'c' }, () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })), [true, undefined, 1]);
});

test('a test file that cannot be read, and a refused staging write, fail the run by name before anything runs', async () => {
  const missing = fakeSession();
  const unread = await runSandboxTestSuite(missing.session, { topic: 'os/dev', kind: 'js', testFiles: ['/shared/gone.test.mjs'] });
  assert.deepEqual([unread.ok, unread.reason], [false, 'test_file_unreadable']);
  assert.match(String(unread.lanes[0].error), /gone\.test\.mjs/u);
  assert.deepEqual(missing.ran, []);

  const refused = fakeSession({ files: { '/shared/a.test.mjs': 'x' }, refuse: updates => updates.some(u => u.command === 'writeFile') && 'WRITE_DENIED' });
  const stage = await runSandboxTestSuite(refused.session, { topic: 'os/dev', kind: 'js', testFiles: ['a.test.mjs'] });
  assert.deepEqual([stage.ok, stage.reason], [false, 'WRITE_DENIED']);
  assert.equal(refused.ran.some(u => u.command === 'run'), false, 'the tests did not run on a drive without them');
});

test('an incremental rebuild drops what a writeTree changed from its cache, and only that', async () => {
  const { createHash } = await import('node:crypto');
  const blobs = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const put = (text: string): string => {
    const hash = createHash('sha256').update(text).digest('hex');
    blobs.set(hash, new TextEncoder().encode(text));
    return hash;
  };
  const drive: Record<string, string> = {}; // path -> text
  let commands: { command: string; arguments: { path: string; tree: string } }[] = [];
  const state = () => ({
    results: [{
      unsaved: commands,
      result: { exitCode: 0, stdout: JSON.stringify({ ok: true, files: Object.fromEntries(Object.keys(drive).map(p => [p.slice('/shared/dist/'.length), {}])) }) },
    }],
  });
  const tree = (path: string, files: Record<string, string>) => ({
    command: 'writeTree',
    arguments: {
      path,
      tree: `cas:sha256-${put(JSON.stringify({ format: 'chronolog-file-list/v1', files: Object.entries(files).map(([p, text]) => [p, `cas:sha256-${put(text)}`, text.length]) }))}`,
    },
  });
  const session = fake<Parameters<typeof createIncrementalHmrSession>[0] & { readonly extensions: object }>({
    genesis: { domains: [{ domain: 'app', topics: ['vfs', 'os/dev'] }] },
    content: { async get(target: string | object) { const hash = typeof target === 'string' ? target : (target as { hash?: string }).hash ?? ''; reads.push(hash); return blobs.get(hash) ?? null; } },
    // The owner reads a drive write's content list (`list.read`)
    extensions: { async call(_name: string, [treeRef]: string[]) { const hash = treeRef.slice('cas:sha256-'.length); reads.push(hash); return blobs.get(hash) ?? null; } },
    async query(topic: string, input: unknown) {
      const request = input as { query?: string; arguments: { path: string } } | null;
      if (topic === 'os/dev') return request === null ? state() : request.query === 'result' ? state().results[0] : null;
      const path = request!.arguments.path;
      if (request!.query === 'stat') return Object.hasOwn(drive, path) ? { kind: 'file', path, size: drive[path].length } : null;
      reads.push(path);
      return { base64: Buffer.from(drive[path]).toString('base64'), eof: true };
    },
    async submit() { return { materialized: async () => ({ outcome: 'accepted' }) }; },
  });
  const hmr = createIncrementalHmrSession(session, { topic: 'os/dev', importmapPath: '' });
  const rebuild = async (next: Record<string, string>, ran: { command: string; arguments: Record<string, unknown> }[]) => {
    Object.assign(drive, next);
    commands = ran as typeof commands;
    reads.length = 0;
    const out = await hmr.rebuild();
    assert.ok('changedFiles' in out);
    return {
      changed: out.changedFiles,
      reused: out.reusedCount,
      held: Object.fromEntries(out.entries.map(e => [e.path, new TextDecoder().decode(e.bytes)])),
      reads: [...reads],
    };
  };
  await rebuild({ '/shared/dist/page.mjs': 'v1', '/shared/dist/lib/a.mjs': 'a1', '/shared/dist/lib/b.mjs': 'b1' }, []);

  // The tree names a changed file, an unchanged one, and leaves page.mjs alone
  const listed = tree('/shared/dist/lib', { 'a.mjs': 'a2', 'b.mjs': 'b1' });
  const second = await rebuild({ '/shared/dist/lib/a.mjs': 'a2' }, [listed]);
  assert.deepEqual(second.changed, ['lib/a.mjs']);
  assert.deepEqual(second.held, { 'page.mjs': 'v1', 'lib/a.mjs': 'a2', 'lib/b.mjs': 'b1' });
  assert.equal(second.reused, 2);
  assert.deepEqual(second.reads, [listed.arguments.tree.slice('cas:sha256-'.length), put('a2')], 'only the list and the changed file were read');

  // The last write of a file wins, whichever command made it
  const third = await rebuild({ '/shared/dist/lib/a.mjs': 'a4' }, [
    tree('/shared', { 'dist/lib/a.mjs': 'a3', 'other.mjs': 'x' }),
    { command: 'writeFile', arguments: { path: '/shared/dist/lib/a.mjs', text: 'a4' } },
  ]);
  assert.deepEqual([third.changed, third.held['lib/a.mjs']], [['lib/a.mjs'], 'a4']);

  // A list nobody can read: every file below its path is read again, and page.mjs still is not
  const fourth = await rebuild({ '/shared/dist/lib/b.mjs': 'b5' }, [{ command: 'writeTree', arguments: { path: '/shared/dist/lib', tree: refOf('0') } }]);
  assert.deepEqual([fourth.changed, fourth.held['lib/b.mjs'], fourth.reused], [['lib/a.mjs', 'lib/b.mjs'], 'b5', 1]);
  // Nothing written: everything comes from the cache
  assert.deepEqual((await rebuild({}, [])).reads, []);
});

test('an own program is not installed on a page whose content is encrypted', async t => {
  const app = await openLog(t, [{ domain: 'app', privacy: { content: { group: 'c'.repeat(64) } }, isDefaultDomain: true, topics: ['vfs', 'os/desktop'] }]);
  const submitted: unknown[] = [];
  const session = {
    genesis: app.genesis,
    query: async () => ({ packages: {}, envRevision: 0 }),
    content: app.content,
    async submit(submission: unknown) { submitted.push(submission); return { materialized: async () => ({ outcome: 'accepted' }) }; },
  };
  // Exports `memory` and `_start`, as a WASI command does
  const bytes = new Uint8Array(Buffer.from('0061736d01000000010401600000030201000503010001071302066d656d6f72790200065f737461727400000a040102000b', 'hex'));
  const kit: PageEnvKit = {
    catalogue: async () => ({ packages: [] }),
    search: async () => [],
    lockSpecs: async () => assert.fail('nothing to resolve'),
    lockManifest: async () => assert.fail('no manifest'),
    program: async () => ({ name: 'tool', bytes }),
    joinRequiredBy,
    planRemoval,
    removalNote,
    removalRefusal,
    unavailable: () => ({}),
    diffEnv: async (_app, { lock }) => ({ changed: true, packages: lock.packages, remove: [], updates: [] }),
  };
  const request = { add: ['./tool.wasm'], topic: 'os/desktop', domain: 'app' };
  const plan = await pageEnv(session, kit, { ...request, preview: true });
  assert.ok('installed' in plan && plan.installed[0].name === 'tool');
  await assert.rejects(pageEnv(session, kit, request), { code: 'content_unsupported' });
  assert.deepEqual(submitted, []);
});

test('checkReducerModule holds a module to the memory a page log gives it', async () => {
  const program = (mib: number) => `const held = new ArrayBuffer(${mib} * 1024 * 1024); export default { reduce(state) { return { ok: true, state: held.byteLength } } };`;
  assert.deepEqual(await checkReducerModule({ specifier: 'app/x', source: program(64) }), { ok: true });
  assert.equal((await checkReducerModule({ specifier: 'app/x', source: program(300) })).ok, false);
});
