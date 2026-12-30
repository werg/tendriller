// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { replayProcFromFrame } from '../../contract/proc-debugger.ts';
import { createIncrementalHmrSession } from '../../contract/sandbox-tools.ts';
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
