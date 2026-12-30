// SPDX-License-Identifier: MIT
import test, { type TestContext } from 'node:test';
import { joinRequiredBy, planRemoval, removalNote, removalRefusal } from '@chronolog/wasm-os/converge';
import { fake } from './helpers/fake.ts';
import assert from 'node:assert/strict';
import { createLog, createLogIdentity, LogApplicationSession, LogService, MemoryBytesStore, notaryPolicy } from '@chronolog/peer-session/log-service';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { replayProcFromFrame } from '../../contract/proc-debugger.ts';
import { pageEnv } from '../../contract/page-env.ts';
import { createIncrementalHmrSession } from '../../contract/sandbox-tools.ts';
import { checkReducerModule } from '../../contract/source-tools.ts';
import type { PageEnvKit } from '../../contract/sandbox-tools-types.mjs';

const refOf = (digit: string): string => `cas:sha256-${digit.repeat(64)}`;

type CreateLogSettings = Parameters<typeof createLog>[1]['settings'];

/** A page log, executing its own runs. */
async function openLog(t: TestContext, settings?: CreateLogSettings) {
  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 60_000, intervalMs: 50 }),
    settings,
  });
  const app = await LogApplicationSession.open({
    host,
    genesis,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });
  t.after(() => app.close());
  await app.sync();
  return app;
}

test('a process replays from a step of its history on the real proc-tree reducer', async t => {
  const app = await openLog(t);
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
    genesis: { settings: {} },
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
    async readView() { return { topics: [] as string[], query: async () => null, release() {} }; },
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
  const app = await openLog(t, { '/': { readers: { group: 'c'.repeat(64) } } });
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
  const request = { add: ['./tool.wasm'], topic: 'os/desktop' };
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
