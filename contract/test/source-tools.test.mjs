import assert from 'node:assert/strict';
import test from 'node:test';
import { SOURCE_TOOLS, runSourceTool, sourceToolDescriptors } from '../source-tools.mjs';

const repo = calls => new Proxy(/** @type {import('../source-tools.mjs').SourceRepoLike} */ ({}), { get: (_, method) => async (...args) => {
  calls.push([method, ...args]);
  return method === 'read' ? { path: args[1], commitSha: 'c'.repeat(40), mode: '100644', sha: 'b'.repeat(40), bytes: new TextEncoder().encode('hi') } : { ok: true };
} });

test('each source tool has a closed object schema and a scope', () => {
  for (const tool of SOURCE_TOOLS) {
    assert.match(tool.name, /^source_[a-z][a-z_]+$/u);
    assert.ok(tool.scope === 'read' || tool.scope === 'write', tool.name);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const [described] = sourceToolDescriptors({ page: { type: 'string' } });
  assert.deepEqual(described.inputSchema.required, ['page']);
  assert.ok(Object.hasOwn(described.inputSchema.properties, 'page'));
});

test('runSourceTool validates arguments before reaching the repository', async () => {
  const calls = [];
  await assert.rejects(runSourceTool('source_read', repo(calls), {}), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: { a: 'x' }, message: 'm' }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: {}, message: 'm', operationId: 'o' }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_tree', repo(calls), { ref: 'main', extra: 1 }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_nope', repo(calls), {}), { code: 'unknown_tool' });
  assert.deepEqual(calls, []);
});

test('source_read returns text or base64, and source_commit passes its operationId through', async () => {
  const calls = [];
  const read = await runSourceTool('source_read', repo(calls), { path: 'a.txt' });
  assert.deepEqual(read, { path: 'a.txt', commitSha: 'c'.repeat(40), mode: '100644', sha: 'b'.repeat(40), size: 2, encoding: 'utf-8', content: 'hi' });
  await runSourceTool('source_commit', repo(calls), { patch: { 'a.txt': 'x', 'b.txt': null }, message: 'm', operationId: 'op-1', ref: 'dev', expectedOldSha: 'a'.repeat(40) });
  const [, commit] = calls.find(([method]) => method === 'commit');
  assert.deepEqual(commit, { patch: { 'a.txt': 'x', 'b.txt': null }, message: 'm', operationId: 'op-1', ref: 'refs/heads/dev', expectedOldSha: 'a'.repeat(40) });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: { 'r.mjs': 'x' }, message: 'm', operationId: 'op-2', dryRunReducerPath: 'r.mjs' }), { code: 'dry_run_unavailable' });
  let dry;
  await runSourceTool('source_commit', repo(calls), { patch: { 'r.mjs': 'export {}' }, message: 'm', operationId: 'op-3', dryRunReducerPath: 'r.mjs' },
    { dryRunReducer: async (path, source) => { dry = [path, source]; } });
  assert.deepEqual(dry, ['r.mjs', 'export {}']);
});
