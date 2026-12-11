import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transformSync } from 'esbuild';

// The minimum Node 22.15 (and distro builds without amaro) doesn't strip .ts natively.
const source = await readFile(new URL('../../server/src/mcp-computer.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const { computerRoute, hostedComputerTools, validComputerInput, validProcessInput } = await import(
  'data:text/javascript;charset=utf-8,' + encodeURIComponent(code));

const definition = {
  queries: {
    env: { topic: 'os/dev', query: 'environment' },
    list: { topic: 'procs', query: 'tree' },
    vfsRead: { topic: 'vfs', query: 'readRange' },
    vfsList: { topic: 'vfs', query: 'readdir' },
    wmState: { topic: 'wm', query: 'state' },
  },
  commands: {
    spawnDaemon: { topic: 'procs', command: 'spawn' },
    another: { topic: 'procs', command: 'spawn' },
    change: { topic: 'db', command: 'spawn' },
    send: { topic: 'procs', command: 'deliver' },
    vfsWrite: { topic: 'vfs', command: 'writeFile' },
    openProposal: { topic: 'wm', command: 'openProposal' },
    acceptProposal: { topic: 'wm', command: 'acceptProposal' },
    rejectProposal: { topic: 'wm', command: 'rejectProposal' },
  },
};
const resolve = (name, input = {}, caps = {}) => computerRoute(hostedComputerTools.find(t => t.name === name),
  definition, { queries: null, commands: null, ...caps }, input);

test('hosted sandbox routes enforce declared topic, operation and grant together', () => {
  assert.equal(resolve('page_env_inspect'), 'env');
  assert.equal(resolve('page_env_inspect', {}, { queries: ['list'] }), null);
  assert.equal(resolve('page_proc_list'), 'list');
  assert.equal(resolve('page_proc_spawn'), null);
  assert.equal(resolve('page_proc_spawn', { route: 'another' }), 'another');
  assert.equal(resolve('page_proc_spawn', {}, { commands: ['spawnDaemon'] }), 'spawnDaemon');
  assert.equal(resolve('page_proc_spawn', { route: 'another' }, { commands: ['spawnDaemon'] }), null);
  assert.equal(resolve('page_proc_spawn', { topic: 'db', route: 'change' }), null);
  assert.equal(resolve('page_proc_signal', { route: 'send' }), null);
  assert.equal(resolve('page_proc_deliver', { route: 'send' }, { commands: [] }), null);
  assert.equal(resolve('page_proc_deliver'), 'send');
  assert.equal(resolve('page_vfs_read'), 'vfsRead');
  assert.equal(resolve('page_vfs_tree'), 'vfsList');
  assert.equal(resolve('page_vfs_write'), 'vfsWrite');
  assert.equal(resolve('page_vfs_write', {}, { commands: ['openProposal'] }), null);
  assert.equal(resolve('page_proposal_list'), 'wmState');
  assert.equal(resolve('page_proposal_open'), 'openProposal');
  assert.equal(resolve('page_proposal_accept'), 'acceptProposal');
  assert.equal(resolve('page_proposal_reject'), 'rejectProposal');
});

test('hosted process, VFS, and proposal inputs validate strictly', () => {
  assert.ok(validProcessInput('signal', { pid: 'tool', signal: 'SIGTERM' }));
  assert.ok(!validProcessInput('signal', { pid: 'tool', signal: 'unknown' }));
  assert.ok(!validProcessInput('signal', { pid: 'tool' }));
  assert.ok(!validProcessInput('spawn', {}));
  assert.ok(!validProcessInput('fork', { pid: 'tool' }));
  assert.ok(validProcessInput('fork', { pid: 'tool', childPid: 'next' }));

  const tool = name => hostedComputerTools.find(t => t.name === name);
  assert.ok(validComputerInput(tool('page_vfs_read'), { path: '/shared/app/page.tsx' }));
  assert.ok(!validComputerInput(tool('page_vfs_read'), { path: '/shared/../etc/passwd' }));
  assert.ok(!validComputerInput(tool('page_vfs_read'), { path: 'relative/path' }));
  assert.ok(validComputerInput(tool('page_vfs_write'), { path: '/shared/a.txt', text: 'hi' }));
  assert.ok(!validComputerInput(tool('page_vfs_write'), { path: '/shared/a.txt' }));
  assert.ok(validComputerInput(tool('page_proposal_open'), { id: 'prop-123' }));
  assert.ok(!validComputerInput(tool('page_proposal_accept'), { id: '../bad' }));
});
