import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { base64ToBytes, bytesToBase64 } from '../codec.ts';
import { createSourceRepo, encodeGitTree, gitObjectSha, parseGitCommit, sourcePathPolicy, type SourceSession } from '../source.ts';

interface PushInput {
  readonly action: string;
  readonly ref?: string;
  readonly newSha?: string;
  readonly commits?: readonly { readonly sha: string; readonly raw: string; readonly treeRef: string; readonly files: number; readonly bytes: number }[];
  readonly tags?: readonly { readonly sha: string; readonly raw: string }[];
}

const enc = new TextEncoder();
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A page whose `source` topic keeps commits, tags and refs as the reducer does, without a log. */
function page() {
  const held = new Map<string, Uint8Array>(), refs = new Map<string, string>(), tags = new Set<string>(), pushes: PushInput[] = [];
  const commits = new Map<string, NonNullable<PushInput['commits']>[number]>();
  const state = { failTree: null as string | null };
  const parentsOf = (sha: string) => parseGitCommit(base64ToBytes(commits.get(sha)!.raw)).parents;
  const reaches = (from: string, to: string): boolean => from === to || commits.has(from) && parentsOf(from).some(sha => reaches(sha, to));
  const at = (ref: unknown) => typeof ref === 'string' && /^[0-9a-f]{40}$/u.test(ref) ? ref : refs.get(String(ref ?? 'refs/heads/main')) ?? null;
  const answers: Record<string, (q: Record<string, unknown>) => unknown> = {
    summary: () => ({ defaultBranch: 'main', head: at(null) }),
    resolve: q => ({ sha: at(q.ref) }),
    refs: () => ({ defaultBranch: 'main', refs: [], cursor: null }),
    has: q => ({ present: (q.shas as string[]).filter(sha => commits.has(sha) || tags.has(sha)) }),
    commits: q => ({ commits: (q.shas as string[]).filter(sha => commits.has(sha)).map(sha => {
      const { treeSha, parents } = parseGitCommit(base64ToBytes(commits.get(sha)!.raw));
      return { ...commits.get(sha)!, parents, treeSha, treeHash: commits.get(sha)!.treeRef.slice('cas:sha256-'.length) };
    }) }),
    ancestry: q => ({ isAncestor: reaches(String(q.descendant), String(q.ancestor)) }),
    request: () => null,
  };
  const session = {
    id: 'a'.repeat(64),
    query: async (_topic: string, q: { kind: string }) => answers[q.kind]!(q),
    content: { get: async ({ hash }: { hash: string }) => held.get(hash) ?? null },
    extensions: {
      async call(name: string, [, input]: [string, unknown]) {
        if (name === 'source.meta') return { log: true, privateLog: false, bound: true };
        if (name === 'source.tree') {
          if (input === state.failTree) throw new Error('offline');
          return held.get(String(input).slice('cas:sha256-'.length));
        }
        return (input as { bytes: Uint8Array; names?: unknown }[]).map(({ bytes, names }) => {
          const hash = sha256(bytes);
          held.set(hash, bytes);
          return names ? `cas:sha256-${hash}` : { visibility: 'public', hash, bytes: bytes.byteLength };
        });
      },
    },
    async submit({ updates: [{ input }] }: { updates: [{ input: PushInput }] }) {
      pushes.push(input);
      for (const commit of input.commits ?? []) commits.set(commit.sha, commit);
      let refused = false;
      for (const { sha, raw } of input.tags ?? []) {
        if (commits.has(/^object ([0-9a-f]{40})$/mu.exec(Buffer.from(raw, 'base64').toString())![1]!)) tags.add(sha); else refused = true;
      }
      if (!refused && input.ref && input.newSha) refs.set(input.ref, input.newSha);
      return { id: 'op', materialized: async () => refused ? { outcome: 'rejected', rejectionCode: 'source:missing_tag_target' } : { outcome: 'accepted' } };
    },
  };
  const open = () => createSourceRepo(session as unknown as SourceSession);
  return { open, pushes, refs, state, treeRefOf: (sha: string) => commits.get(sha)!.treeRef };
}

const rawCommit = (treeSha: string, parents: readonly string[], message: string) =>
  enc.encode(`tree ${treeSha}\n${parents.map(sha => `parent ${sha}\n`).join('')}author A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\n${message}\n`);

test('a patch keeps the submodules and old file modes of the commit it is made on', async () => {
  const { open } = page(), repo = open(), file = enc.encode('one\n');
  const blob = gitObjectSha('blob', file), entries = [
    { name: 'a.txt', mode: '100644', sha: blob }, { name: 'old.txt', mode: '100664', sha: blob }, { name: 'sub', mode: '160000', sha: 'c'.repeat(40) },
  ];
  const treeSha = gitObjectSha('tree', encodeGitTree(entries)), raw = rawCommit(treeSha, [], 'base');
  await repo.importGit({ ref: 'refs/heads/main', newSha: gitObjectSha('commit', raw), commits: [{ raw }], loadTree: async () => entries, loadBlob: async () => file });
  await repo.commit({ patch: { 'a.txt': 'two\n' }, message: 'edit' });
  const modes = async () => Object.fromEntries((await repo.tree()).files.map(({ path, mode }) => [path, mode]));
  assert.deepEqual(await modes(), { 'a.txt': '100644', 'old.txt': '100664', sub: '160000' });
  // What replaces a submodule is a file
  await repo.commit({ patch: { sub: 'text\n' }, message: 'replace' });
  assert.equal((await modes()).sub, '100644');
  await assert.rejects(repo.commit({ patch: { 'a.txt': 'x' }, fileModes: { 'a.txt': '160000' as '100644' } }), { code: 'source_mode_invalid' });
});

test('a file that becomes a folder of its name is listed in path order, page after page', async () => {
  const repo = page().open();
  const { commitSha: base } = await repo.commit({ files: { a: 'file', 'a.txt': 'one' } });
  const { commitSha: head } = await repo.commit({ files: { 'a/b': 'inside', 'a.txt': 'two' } });
  const expected = ['deleted a', 'modified a.txt', 'added a/b'];
  const say = ({ changes }: Awaited<ReturnType<typeof repo.diff>>) => changes.map(({ status, path }) => `${status} ${path}`);
  assert.deepEqual(say(await repo.diff(base, head)), expected);
  const paged: string[] = [];
  let cursor: string | undefined;
  do {
    const found = await repo.diff(base, head, { limit: 1, ...(cursor ? { cursor } : {}) });
    paged.push(...say(found));
    cursor = found.cursor ?? undefined;
  } while (cursor);
  assert.deepEqual(paged, expected);
});

test('tags that need operations of their own follow every commit they name', async () => {
  const { open, pushes, refs } = page(), treeSha = gitObjectSha('tree', new Uint8Array());
  const raw = rawCommit(treeSha, [], 'base'), sha = gitObjectSha('commit', raw);
  const tags = Array.from({ length: 70 }, (_, i) => ({ raw: enc.encode(`object ${sha}\ntype commit\ntag v${i}\ntagger A <a@b> 1 +0000\n\nv\n`) }));
  await open().importGit({ ref: 'refs/heads/main', newSha: sha, commits: [{ raw }], tags, loadTree: async () => [], loadBlob: async () => new Uint8Array() });
  assert.deepEqual(pushes.map(({ commits = [], tags: sent = [], ref }) => [commits.length, sent.length, ref ?? null]), [[1, 0, null], [0, 64, null], [0, 6, 'refs/heads/main']]);
  assert.equal(refs.get('refs/heads/main'), sha);
});

test('a dry run answers as the push would, reads no file and stores nothing', async () => {
  const { open, pushes } = page(), repo = open(), main = 'refs/heads/main';
  const blob = gitObjectSha('blob', enc.encode('one')), entries = (name: string) => [{ name, mode: '100644', sha: blob }];
  const commitOf = (name: string, parents: readonly string[], message: string) => {
    const raw = rawCommit(gitObjectSha('tree', encodeGitTree(entries(name))), parents, message);
    return { sha: gitObjectSha('commit', raw), raw };
  };
  const first = commitOf('a.txt', [], 'first'), second = commitOf('b.txt', [first.sha], 'second'), third = commitOf('b.txt', [second.sha], 'third');
  await repo.importGit({ ref: main, newSha: first.sha, commits: [first], loadTree: async () => entries('a.txt'), loadBlob: async () => enc.encode('one') });
  const stored = pushes.length;
  const ask = async (commits: readonly { sha: string; raw: Uint8Array }[], options: object = {}, name = 'b.txt') => {
    const { outcome, rejectionCode, dryRun } = await repo.importGit({ ref: main, newSha: commits.at(-1)!.sha, commits, expectedOldSha: first.sha, dryRun: true, loadTree: async () => entries(name), ...options });
    assert.equal(dryRun, true);
    return rejectionCode ?? outcome;
  };
  assert.equal(await ask([second, third]), 'updated');
  assert.equal(await ask([first], {}, 'a.txt'), 'unchanged');
  const apart = commitOf('b.txt', [], 'apart');
  assert.equal(await ask([apart]), 'non_fast_forward');
  assert.equal(await ask([apart], { force: true }), 'updated');
  assert.equal(await ask([apart], { force: true, cas: true, expectedOldSha: second.sha }), 'non_fast_forward');
  assert.equal(await ask([apart], { ref: 'refs/heads/new', expectedOldSha: null }), 'updated');
  await assert.rejects(ask([commitOf('.env', [first.sha], 'secret')], {}, '.env'), { code: 'source_secret_blocked' });
  await assert.rejects(repo.deleteRef({ ref: main, dryRun: true }), { code: 'source:cannot_delete_default_branch' });
  await assert.rejects(repo.deleteRef({ ref: 'refs/heads/none', dryRun: true }), { code: 'source:ref_not_found' });
  assert.equal(pushes.length, stored);
});

test('a branch beside its upstream: how far it went, and whether it left it', async () => {
  const repo = page().open(), at: string[] = [];
  for (const text of ['1', '2', '3']) at.push((await repo.commit({ files: { 'a.txt': text } })).commitSha!);
  const [base, , head] = at as [string, string, string], moved = 'd'.repeat(40);
  const say = async (options: Parameters<typeof repo.divergence>[0]) => { const { status, ahead, behind } = await repo.divergence(options); return [status, ahead, behind]; };
  assert.deepEqual(await say({ baseSha: head, upstreamSha: moved }), ['fast-forward', 0, 1]);
  assert.deepEqual(await say({ baseSha: base, upstreamSha: base }), ['up-to-date', 2, 0]);
  assert.deepEqual(await say({ baseSha: base, upstreamSha: moved }), ['diverged', 2, 1]);
  assert.deepEqual(await say({ baseSha: moved, upstreamSha: moved }), ['diverged', 3, 1]);
  assert.deepEqual(await say({ baseSha: base, upstreamSha: head }), ['up-to-date', 0, 0]);
  assert.deepEqual(await say({ branch: 'other', upstreamSha: moved }), ['untracked', 0, 1]);
});

test('an approval reads a commit again after a folder of it could not be read', async () => {
  const { open, state, treeRefOf } = page();
  const { commitSha } = await open().commit({ files: { 'a.txt': 'one' } });
  const repo = open(), review = { base: null, head: commitSha } as unknown as Parameters<typeof repo.approvalObject>[1];
  const blob = { git: 'blob', sha: gitObjectSha('blob', enc.encode('one')) } as Parameters<typeof repo.approvalObject>[0];
  state.failTree = treeRefOf(commitSha!);
  await assert.rejects(repo.approvalObject(blob, review), { code: 'source_object_unavailable' });
  state.failTree = null;
  const [first, second] = await Promise.all([repo.approvalObject(blob, review), repo.approvalObject(blob, review)]);
  assert.equal(bytesToBase64(first!), bytesToBase64(enc.encode('one')));
  assert.deepEqual(second, first);
});

test('no name that a file system may open as .git is a source path', () => {
  for (const name of ['.git', '.GIT', '.git. ', 'git~1', 'GIT~2 ', '.git::$INDEX_ALLOCATION', '.g\u200cit', '\ufeff.git']) assert.equal(sourcePathPolicy.validSegment(name), false, name);
  for (const name of ['.gitignore', '.github', 'git', 'git~', 'a:b', 'caf\u00e9']) assert.equal(sourcePathPolicy.validSegment(name), true, name);
});
