import assert from 'node:assert/strict';
import test from 'node:test';
import { computerRoute, hostedComputerTools, validProcessInput } from '../../server/src/mcp-computer.ts';

const definition = {
  queries: { env: { topic: 'os/dev', query: 'environment' }, list: { topic: 'procs', query: 'tree' } },
  commands: {
    spawnDaemon: { topic: 'procs', command: 'spawn' },
    another: { topic: 'procs', command: 'spawn' },
    change: { topic: 'db', command: 'spawn' },
    send: { topic: 'procs', command: 'deliver' },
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
});

test('hosted process requests reject invisible default signal and PID fallbacks', () => {
  assert.ok(validProcessInput('signal', { pid: 'tool', signal: 'SIGTERM' }));
  assert.ok(!validProcessInput('signal', { pid: 'tool', signal: 'unknown' }));
  assert.ok(!validProcessInput('signal', { pid: 'tool' }));
  assert.ok(!validProcessInput('spawn', {}));
  assert.ok(!validProcessInput('fork', { pid: 'tool' }));
  assert.ok(validProcessInput('fork', { pid: 'tool', childPid: 'next' }));
});
