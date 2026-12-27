// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { replayProcFromFrame } from '../../contract/proc-debugger.ts';
import { runSandboxTestSuite } from '../../contract/sandbox-test-runner.ts';
import { createIncrementalHmrSession, forkAndTestSandbox } from '../../contract/sandbox-tools.ts';
import type { DriveCommand, SandboxSession } from '../../contract/sandbox-tools-types.mjs';

interface Update {
  topic: string;
  command: string;
  input: { command?: string | { cmd?: string }; arguments?: Record<string, unknown> };
}

/** Deliberately partial: the members the tool under test reaches. */
const view = async () => ({ topics: ['vfs', 'os/dev'], query: async () => null, release() {} });
const sessionOf = (value: object): SandboxSession => ({ readView: view, ...value }) as unknown as SandboxSession;
const genesis = { settings: {} };

/** A drive's reads over a map of path to text. */
const drive = (files: Record<string, string>) => (query: string, path: string) => {
  const held = Object.keys(files);
  const below = held.filter(p => p.startsWith(`${path}/`));
  if (query === 'stat') return Object.hasOwn(files, path) ? { kind: 'file', path, size: files[path].length } : below.length ? { kind: 'dir', path } : null;
  if (query === 'readdir') return [...new Set(below.map(p => `${path}/${p.slice(path.length + 1).split('/')[0]}`))].map(p => ({ path: p }));
  if (query === 'readRange') return { base64: Buffer.from(files[path]).toString('base64'), eof: true };
  return null;
};

test('an incremental rebuild reads again what a move put into the output folder', async () => {
  const files: Record<string, string> = { '/shared/dist/page.mjs': 'v1', '/shared/dist/lib/a.mjs': 'a1', '/shared/dist/lib/b.mjs': 'b1' };
  let commands: DriveCommand[] = [];
  const state = () => ({
    results: [{
      unsaved: commands,
      result: {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, files: Object.fromEntries(Object.keys(files).filter(p => p.startsWith('/shared/dist/')).map(p => [p.slice('/shared/dist/'.length), {}])) }),
      },
    }],
  });
  const read = drive(files);
  const hmr = createIncrementalHmrSession(sessionOf({
    genesis,
    query: async (topic: string, request: { query: string; arguments: { path: string } } | null) =>
      topic === 'os/dev' ? (request?.query === 'result' ? state().results[0] : request === null ? state() : null) : request && read(request.query, request.arguments.path),
    submit: async () => ({ materialized: async () => ({ outcome: 'accepted' }) }),
  }), { topic: 'os/dev', importmapPath: '' });
  await hmr.rebuild();

  files['/shared/dist/page.mjs'] = 'v2'; // moved over from a staging file
  files['/shared/dist/lib/a.mjs'] = 'a2';
  commands = [
    { command: 'move', arguments: { from: '/shared/stage/page.mjs', to: '/shared/dist/page.mjs' } },
    { command: 'move', arguments: { from: '/shared/stage/lib', to: '/shared/dist/lib' } },
  ];
  const moved = await hmr.rebuild();
  assert.ok('changedModules' in moved);
  assert.deepEqual(moved.changedModules, [{ path: 'lib/a.mjs', text: 'a2' }, { path: 'lib/b.mjs', text: 'b1' }, { path: 'page.mjs', text: 'v2' }]);

  commands = [{ command: 'move', arguments: { from: '/shared/x', to: '/shared/dist2' } }];
  const elsewhere = await hmr.rebuild();
  assert.ok('changedFiles' in elsewhere);
  assert.deepEqual(elsewhere.changedFiles, [], 'a move elsewhere leaves the cache alone');
});

test('a fork shows the files its command moved', async () => {
  const files = { '/work/d/one.txt': '1', '/work/d/two.txt': '2', '/work/keep.txt': 'k' };
  const read = drive(files);
  const commands = [
    { command: 'move', arguments: { from: '/work/d', to: '/work/e' } },
    { command: 'move', arguments: { from: '/work/e/one.txt', to: '/work/uno.txt' } },
  ];
  const query = async (_topic: string, request: { query: string; arguments: { path: string } }) => read(request.query, request.arguments.path);
  const out = await forkAndTestSandbox(sessionOf({
    genesis,
    query,
    branch: async () => ({ readView: view,
      query,
      close: async () => {},
      submit: async () => ({
        accepted: true,
        outcomes: [{ outcome: 'accepted', result: { result: { exitCode: 0 }, unsaved: commands } }],
        states: { 'os/dev': {} },
      }),
    }),
  }), { topic: 'os/dev', cmd: 'mv d e && mv e/one.txt uno.txt' });
  assert.deepEqual(out.diff.map(({ path, change }) => [path, change]), [
    ['/work/d/one.txt', 'deleted'],
    ['/work/d/two.txt', 'deleted'],
    ['/work/e/two.txt', 'added'],
    ['/work/uno.txt', 'added'],
  ]);
});

/** Runs a suite and answers its receipt, the OS commands it ran and the files it staged. */
async function suite(options: NonNullable<Parameters<typeof runSandboxTestSuite>[1]>) {
  const ran: string[] = [];
  const staged: unknown[] = [];
  const submit = async ({ updates }: { updates: Update[] }) => {
    let cmd = '';
    for (const { command, input } of updates) {
      if (command === 'writeFile') staged.push(input.arguments?.path);
      if (command === 'run' && typeof input.command === 'object') ran.push(cmd = String(input.command.cmd));
    }
    const result = {
      exitCode: 0,
      stdout: '__CHRONOLOG_TEST_JSON__{"passed":1,"failed":0,"total":1,"cases":[]}\n',
      stderr: cmd.includes('unittest') ? 'Ran 2 tests in 0.001s\n\nOK\nRan 1 test in 0.001s\n\nOK (skipped=1)\n' : '',
    };
    return {
      accepted: true,
      outcomes: updates.map(({ command }) => ({ outcome: 'accepted', ...(command === 'run' ? { result: { result } } : {}) })),
      states: { 'os/dev': {} },
    };
  };
  const query = async () => null;
  const receipt = await runSandboxTestSuite(
    sessionOf({ genesis, query, simulate: submit, branch: async () => ({ readView: view, query, submit, close: async () => {} }) }),
    { topic: 'os/dev', ...options },
  );
  return { receipt, ran, staged };
}

test('the Python lane runs the files it was given, and none beside them', async () => {
  const { receipt, ran } = await suite({ kind: 'python', testFiles: ['tests/test_a.py', '/mnt/other/test_b.py'] });
  assert.equal(receipt.ok, true);
  assert.deepEqual(ran, ["cd '/mnt/shared' && python3 -m unittest 'tests/test_a.py' && cd '/mnt/other' && python3 -m unittest 'test_b.py'"]);
  const inline = await suite({ kind: 'python', testFiles: [{ path: 'test_c.py', text: 'import unittest' }] });
  assert.deepEqual([inline.receipt.ok, inline.staged, inline.ran], [true, ['/shared/test_c.py'], ["cd '/mnt/shared' && python3 -m unittest 'test_c.py'"]]);
});

test('auto runs every file in the lane of its extension and refuses one that has no lane', async () => {
  const { receipt } = await suite({ testFiles: [{ path: 'a.test.mjs', text: '' }, 'test_b.py', 'c.c'] });
  assert.deepEqual([receipt.ok, receipt.lanes.map(lane => lane.lane)], [true, ['js', 'python', 'c']]);
  const odd = await suite({ testFiles: [{ path: 'a.test.mjs', text: '' }, 'b.test.rb'] });
  assert.deepEqual([odd.receipt.ok, odd.receipt.reason], [false, 'test_file_unsupported']);
  const other = await suite({ kind: 'js', testFiles: [{ path: 'a.test.mjs', text: '' }, 'test_b.py'] });
  assert.deepEqual([other.receipt.ok, other.receipt.reason], [false, 'test_file_unsupported']);
});

test('a replay whose input is refused says so instead of answering with the frame it started from', async () => {
  const replay = (takes: boolean) => replayProcFromFrame(sessionOf({
    genesis,
    branch: async () => ({ readView: view,
      query: async () => ({ pid: 'dbg', status: 'waiting', stdout: '> ' }),
      close: async () => {},
      simulate: async () => ({ accepted: true, outcomes: [], states: {} }),
      submit: async ({ updates }: { updates: Update[] }) => (takes || updates[0].command !== 'deliver'
        ? { accepted: true, outcomes: [] }
        : { accepted: false, outcomes: [{ outcome: 'rejected', reason: 'proc:permission_denied' }] }),
    }),
  }), { pid: 'job', stdin: 'yes\n' });
  const refused = await replay(false);
  assert.deepEqual([refused.ok, refused.reason], [false, 'proc:permission_denied']);
  assert.equal((await replay(true)).ok, true);
});
