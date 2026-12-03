import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyForkSource, selectedOperationIds } from '../lib/page-branches.mjs';
import { runSessionCommand } from '../lib/session.mjs';
import { parseArgs } from '../lib/args.mjs';

test('fork flags are boolean and exact merge selections are validated and deduplicated', () => {
  const parsed = parseArgs(['page', 'fork', 'notes', 'experiment', '--follow-parent', '--announce', '--no-publish']);
  assert.deepEqual(parsed.args, ['fork', 'notes', 'experiment']);
  assert.deepEqual(parsed.flags, { 'follow-parent': true, announce: true, 'no-publish': true });
  assert.deepEqual(parseArgs(['page', 'fork', 'notes', 'fresh', '--clean']).flags, { clean: true });
  const hash = 'ab'.repeat(32);
  assert.deepEqual(selectedOperationIds(`${hash},${hash}`), [hash]);
  assert.throws(() => selectedOperationIds(''), { code: 'invalid_branch_selection' });
  assert.throws(() => selectedOperationIds('not-a-hash'), { code: 'invalid_branch_selection' });
});

test('source copying excludes private stores/builds, retries exact files and refuses to overwrite edited code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-fork-source-'));
  try {
    const source = join(root, 'pages', 'notes');
    await mkdir(join(source, 'dist'), { recursive: true });
    await mkdir(join(source, '.tendriller'), { recursive: true });
    await writeFile(join(source, 'agent.mjs'), 'export const source = true;');
    await writeFile(join(source, 'configuration.json'), 'private page URL');
    await writeFile(join(source, '.env'), 'TOKEN=secret');
    await writeFile(join(source, 'dist', 'old.js'), 'old build');
    await writeFile(join(source, '.tendriller', 'keys.json'), 'private key');
    const provenance = { parentLogId: 'a'.repeat(64), logId: 'b'.repeat(64), mode: 'closed' };
    await copyForkSource({ root }, 'notes', 'experiment', provenance);
    await copyForkSource({ root }, 'notes', 'experiment', provenance);
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'export const source = true;');
    for (const name of ['configuration.json', '.env', 'dist/old.js', '.tendriller/keys.json'])
      await assert.rejects(readFile(join(root, 'pages', 'experiment', name)), { code: 'ENOENT' });
    await writeFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'edited fork');
    await assert.rejects(copyForkSource({ root }, 'notes', 'experiment', provenance), { code: 'fork_source_changed' });
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'edited fork');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source copying refuses symlinks instead of following them into another workspace or private file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-fork-link-'));
  try {
    await mkdir(join(root, 'pages', 'notes'), { recursive: true });
    await writeFile(join(root, 'private.json'), 'secret');
    await symlink(join(root, 'private.json'), join(root, 'pages', 'notes', 'secrets.json'));
    await assert.rejects(copyForkSource({ root }, 'notes', 'experiment', {}), { code: 'fork_source_symlink' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('branch selection submits exact original hashes with a stable operation id and never includes the whole branch', async () => {
  const calls = [], logId = 'aa'.repeat(32), opId = 'bb'.repeat(32);
  const operation = { async inspect() { return { operationId: 'approve' }; } };
  const session = { async setBranchStatus(input, options) { calls.push({ input, options }); return operation; } };
  assert.deepEqual(await runSessionCommand({ session }, 'branches', ['select', logId], { operation: 'approve', operations: `${opId},${opId}` }), { operationId: 'approve' });
  assert.deepEqual(calls, [{ input: { action: 'select', logId, opIds: [opId] }, options: { operationId: 'approve' } }]);
  await assert.rejects(runSessionCommand({ session }, 'branches', ['select', logId], { operations: opId }), /stable operation/);
  assert.equal(calls.length, 1);
});

test('merge previews the real atomic outcome and retries its retained selection without importing later source edits', async () => {
  const { createApplicationSession, createLogGenesis, openApplicationDevice } = await import('@chronolog/peer-session');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { mergeWorkspacePages } = await import('../lib/page-branches.mjs');
  const root = await mkdtemp(join(tmpdir(), 'tendril-merge-retained-'));
  const owner = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({ creator: { publicKey: owner.identity.publicKey }, privateLog: false, enableBranches: true,
    imports: { '@test/counter': 'export default { reduce(s, tx) { return { ok: true, state: (s || 0) + tx.payload.add }; } };' },
    topics: { counter: { module: '@test/counter', initialState: 0 } } });
  const target = await createApplicationSession({ device: owner, genesis: genesis.genesisBytes, casNodes: genesis.casNodes });
  let source;
  try {
    const branch = await target.fork();
    const sourceDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true, managedSigner: owner.identity });
    source = await createApplicationSession({ device: sourceDevice, genesis: branch.genesisBytes, casNodes: branch.casNodes });
    const put = async (add, operationId) => (await source.submit({ operationId, updates: [{ topic: 'counter', input: { add } }], awaitMaterialized: true }));
    const one = await put(1, 'one'), two = await put(2, 'two');
    assert.equal((await (await target.registerBranch({ genesisBytes: branch.genesisBytes })).materialized()).outcome, 'accepted');
    const pages = { source: { id: 'source-page', slug: 'source' }, target: { id: 'target-page', slug: 'target' } };
    const workspace = { paths: { secret: join(root, 'private') }, async page(ref) { return pages[ref]; } };
    const attaches = [];
    const attach = async slug => { attaches.push(slug); return { session: slug === 'source' ? source : target, async detach() {} }; };
    const factsBefore = await target.exportFacts();
    const denied = await mergeWorkspacePages(workspace, 'source', 'target', { dryRun: true, attach });
    // A dry run writes no operation, envelope or retained intent.
    const factsAfter = await target.exportFacts();
    assert.equal(factsAfter.publicOps.length, factsBefore.publicOps.length);
    assert.equal(factsAfter.encryptedEnvelopes.length, factsBefore.encryptedEnvelopes.length);
    await assert.rejects(readFile(join(root, 'private', 'merge-intents')), { code: 'ENOENT' });
    assert.equal(denied.preview.simulation.ok, false);
    assert.equal(target.topic('counter'), 0);
    assert.equal((await (await target.setBranchStatus({ action: 'include', logId: source.logId })).materialized()).outcome, 'accepted');
    const reviewed = await mergeWorkspacePages(workspace, 'source', 'target', { dryRun: true, attach });
    assert.equal(reviewed.preview.simulation.ok, true, JSON.stringify(reviewed.preview.simulation));
    assert(reviewed.preview.simulation.changedTopics.includes('counter'));
    assert.equal(target.topic('counter'), 0);
    const merged = await mergeWorkspacePages(workspace, 'source', 'target', { operationId: 'same-selection', attach });
    assert.equal(merged.atomic, true);
    assert.deepEqual(merged.result.map(row => row.sourceOpId).sort(), [one.id, two.id].sort());
    assert.equal(new Set(merged.result.map(row => row.opId)).size, 1);
    assert(merged.result.every(row => row.outcome === 'accepted'));
    assert.equal(target.topic('counter'), 3);
    await put(10, 'later-source-edit');
    attaches.length = 0;
    const retried = await mergeWorkspacePages(workspace, 'source', 'target', { operationId: 'same-selection', attach });
    assert.deepEqual(retried.result, merged.result);
    assert.deepEqual(attaches, ['target']);
    assert.equal(target.topic('counter'), 3);
  } finally { await source?.close(); await target.close(); await rm(root, { recursive: true, force: true }); }
});
