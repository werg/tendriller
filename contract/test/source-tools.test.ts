import assert from 'node:assert/strict';
import test from 'node:test';
import { runSourceTool } from '../source-tools.ts';
import type { SourceRepoLike } from '../source-tools.ts';

const repo = (calls: unknown[][]): SourceRepoLike => new Proxy({} as SourceRepoLike, {
  get: (_, method) => async (...args: unknown[]) => {
    calls.push([method, ...args]);
    return method === 'read'
      ? { path: args[1], commitSha: 'c'.repeat(40), mode: '100644', sha: 'b'.repeat(40), bytes: new TextEncoder().encode('hi') }
      : { ok: true };
  },
});

test('runSourceTool validates arguments before reaching the repository', async () => {
  const calls: unknown[][] = [];
  await assert.rejects(runSourceTool('source_read', repo(calls), {}), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: { a: 'x' }, message: 'm' }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: {}, message: 'm', operationId: 'o' }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_tree', repo(calls), { ref: 'main', extra: 1 }), { code: 'invalid_arguments' });
  await assert.rejects(runSourceTool('source_nope', repo(calls), {}), { code: 'unknown_tool' });
  assert.deepEqual(calls, []);
});

test('source_read returns text or base64, and source_commit passes its operationId through', async () => {
  const calls: unknown[][] = [];
  const read = await runSourceTool('source_read', repo(calls), { path: 'a.txt' });
  assert.deepEqual(read, { path: 'a.txt', commitSha: 'c'.repeat(40), mode: '100644', sha: 'b'.repeat(40), size: 2, encoding: 'utf-8', content: 'hi' });
  await runSourceTool('source_commit', repo(calls), { patch: { 'a.txt': 'x', 'b.txt': null }, message: 'm', operationId: 'op-1', ref: 'dev', expectedOldSha: 'a'.repeat(40) });
  const [, commit] = calls.find(([method]) => method === 'commit')!;
  assert.deepEqual(commit, { patch: { 'a.txt': 'x', 'b.txt': null }, message: 'm', operationId: 'op-1', ref: 'refs/heads/dev', expectedOldSha: 'a'.repeat(40) });
  await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: { 'r.mjs': 'x' }, message: 'm', operationId: 'op-2', dryRunReducerPath: 'r.mjs' }), { code: 'dry_run_unavailable' });
  let dry: [string, string] | undefined;
  await runSourceTool(
    'source_commit',
    repo(calls),
    { patch: { 'r.mjs': 'export {}' }, message: 'm', operationId: 'op-3', dryRunReducerPath: 'r.mjs' },
    { dryRunReducer: async (path, source) => { dry = [path, source]; } },
  );
  assert.deepEqual(dry, ['r.mjs', 'export {}']);
  await assert.rejects(runSourceTool(
    'source_commit',
    repo(calls),
    { patch: { 'r.ts': 'export {}' }, message: 'm', operationId: 'op-4', dryRunReducerPath: 'r.ts' },
    { dryRunReducer: async () => {} },
  ), { code: 'dry_run_unavailable', message: /TypeScript/u });
});

test('source_commit takes a binary file as base64', async () => {
  const calls: unknown[][] = [];
  await runSourceTool('source_commit', repo(calls), { patch: { 'a.png': { base64: 'iVBORwA=' } }, message: 'm', operationId: 'op-1' });
  assert.deepEqual((calls[0]![1] as { patch: unknown }).patch, { 'a.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0]) });
  for (const file of [{ base64: 'not base64' }, { base64: 'AA==', more: 1 }, {}]) {
    await assert.rejects(runSourceTool('source_commit', repo(calls), { patch: { 'a.png': file }, message: 'm', operationId: 'op-2' }), { code: 'invalid_arguments' });
  }
});
