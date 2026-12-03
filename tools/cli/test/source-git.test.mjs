import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createApplicationSession, createLogGenesis, MemoryBytesStore, openApplicationDevice } from '@chronolog/peer-session';
import { publicationProvenance } from '@chronolog/peer-session/kernel';
import { createSourceRepo } from '@tendriller/core/source';
import { checkoutSourceToDirectory, commitDirectoryToSource, exportSourceToDirectory, mirrorSourceWithGitRemote, runGitRemoteHelper } from '../lib/source-git.mjs';
import { listTools, serveStdioMcp } from '../lib/mcp-stdio.mjs';
import { runSessionCommand } from '../lib/session.mjs';

const env = { GIT_AUTHOR_NAME: 'Alice Dev', GIT_AUTHOR_EMAIL: 'alice@example.com', GIT_COMMITTER_NAME: 'Alice Dev', GIT_COMMITTER_EMAIL: 'alice@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() };
const git = (cwd, args, extra = {}, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env, ...extra } }).trim();
const at = seconds => ({ GIT_AUTHOR_DATE: `${seconds} +0100`, GIT_COMMITTER_DATE: `${seconds} +0100` });

async function openSourceLog({ privateLog = false, bound = true, builders } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog,
    ...(bound ? { topics: { source: { module: 'chronolog/source', export: 'sourceRepo' } } } : {}),
    ...(builders ? { builders } : {}),
  });
  const open = async (dev = device) => createApplicationSession({ device: dev, genesis: created.genesisBytes, casNodes: created.casNodes,
    ...(created.epoch0Key ? { epochKeys: new Map([[0, created.epoch0Key]]) } : {}) });
  return { session: await open(), open, created, device };
}

/** Drive the remote helper in-process, as git would through `git-remote-tendril`. */
async function helper(session, cwd, lines) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let out = '', err = '';
  stdout.on('data', chunk => { out += chunk; });
  stderr.on('data', chunk => { err += chunk; });
  const done = runGitRemoteHelper({ remoteName: 'origin', remoteUrl: 'tendril://page/notes', stdin, stdout, stderr, cwd, withTargetSession: (_target, fn) => fn(session) });
  stdin.end(lines.join('\n') + '\n\n');
  await done;
  return { out, err };
}

/** A repository with merges, a symlink, an executable, and a signed commit carrying a mergetag. */
function sampleRepo(root) {
  const dir = join(root, 'a');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'tendril.json'), '{"format":"tendriller-page/v1","name":"notes"}\n');
  writeFileSync(join(dir, 'page.mjs'), 'export const version = 1;\n');
  writeFileSync(join(dir, 'bin/check.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(join(dir, 'bin/check.sh'), 0o755);
  symlinkSync('page.mjs', join(dir, 'entry-link.mjs'));
  git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', 'Initial commit'], at(1_700_000_000));
  git(dir, ['checkout', '-q', '-b', 'feat']);
  writeFileSync(join(dir, 'extra.mjs'), 'export const extra = true;\n');
  git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', 'Add extra'], at(1_700_000_060));
  git(dir, ['checkout', '-q', 'main']);
  writeFileSync(join(dir, 'page.mjs'), 'export const version = 2;\n');
  git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', 'Bump'], at(1_700_000_120));
  git(dir, ['merge', '-q', '--no-ff', 'feat', '-m', 'Merge feat'], at(1_700_000_180));
  // A signed commit with a mergetag: written verbatim, its id must survive every hop.
  const head = git(dir, ['rev-parse', 'HEAD']), tree = git(dir, ['rev-parse', 'HEAD^{tree}']);
  const raw = `tree ${tree}\nparent ${head}\nauthor Alice Dev <alice@example.com> 1700000240 +0100\ncommitter Alice Dev <alice@example.com> 1700000240 +0100\n` +
    `mergetag object ${head}\n type commit\n tag v1\n tagger Alice Dev <alice@example.com> 1700000200 +0100\n \n v1\n` +
    'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEEexample\n =abcd\n -----END PGP SIGNATURE-----\n\nSigned release\n';
  const signed = git(dir, ['hash-object', '-t', 'commit', '-w', '--stdin'], {}, raw);
  git(dir, ['update-ref', 'refs/heads/main', signed]);
  git(dir, ['tag', 'v1', signed]);
  return { dir, signed };
}

test('git push and fetch through git-remote-tendril keep every commit id, signature, mergetag, mode and symlink', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-source-git-'));
  const { session } = await openSourceLog();
  try {
    const { dir, signed } = sampleRepo(root);
    const expected = git(dir, ['rev-list', 'main']).split('\n');
    const pushed = await helper(session, dir, ['list for-push', 'push refs/heads/main:refs/heads/main', 'push refs/tags/v1:refs/tags/v1']);
    assert.match(pushed.out, /ok refs\/heads\/main\nok refs\/tags\/v1\n/u, pushed.err);
    const repo = createSourceRepo(session);
    assert.equal(await repo.resolve('main'), signed);
    const head = await repo.getCommit('main');
    assert.equal(head.signed, true);
    assert.equal(head.message, 'Signed release\n');
    assert.match(head.treeHash, /^cas:sha256-[0-9a-f]{64}$/u);
    // A retried push is a no-op.
    assert.match((await helper(session, dir, ['list for-push', 'push refs/heads/main:refs/heads/main'])).out, /ok refs\/heads\/main/u);
    assert.equal((await repo.summary()).commitCount, expected.length);

    const clone = join(root, 'b');
    git(root, ['init', '-q', '-b', 'main', clone]);
    const listed = await helper(session, clone, ['list']);
    assert.match(listed.out, new RegExp(`${signed} refs/heads/main\\n`, 'u'));
    assert.match(listed.out, /@refs\/heads\/main HEAD/u);
    const fetched = await helper(session, clone, [`fetch ${signed} refs/heads/main`]);
    assert.equal(fetched.err, '');
    git(clone, ['update-ref', 'refs/heads/main', signed]);
    git(clone, ['fsck', '--strict', '--no-dangling']);
    assert.deepEqual(git(clone, ['rev-list', 'main']).split('\n'), expected);
    assert.equal(git(clone, ['cat-file', 'commit', signed]), git(dir, ['cat-file', 'commit', signed]));
    git(clone, ['checkout', '-q', 'main']);
    assert.equal(readlinkSync(join(clone, 'entry-link.mjs')), 'page.mjs');
    assert.notEqual(statSync(join(clone, 'bin/check.sh')).mode & 0o111, 0);

    // A fast-forward from the clone and an incremental fetch back.
    writeFileSync(join(clone, 'page.mjs'), 'export const version = 3;\n');
    git(clone, ['commit', '-q', '-am', 'From clone'], at(1_700_000_300));
    const next = git(clone, ['rev-parse', 'HEAD']);
    assert.match((await helper(session, clone, ['list for-push', 'push refs/heads/main:refs/heads/main'])).out, /ok refs\/heads\/main/u);
    await helper(session, dir, [`fetch ${next} refs/heads/main`]);
    assert.equal(git(dir, ['cat-file', '-t', next]), 'commit');

    // A stale push that is not a fast-forward is refused without force.
    writeFileSync(join(dir, 'page.mjs'), 'export const version = 99;\n');
    git(dir, ['commit', '-q', '-am', 'Stale'], at(1_700_000_400));
    const stale = await helper(session, dir, ['list for-push', 'push refs/heads/main:refs/heads/main']);
    assert.match(stale.out, /error refs\/heads\/main non_fast_forward/u);
    assert.equal(await repo.resolve('main'), next);

    // Checkout and a two-way fast-forward mirror.
    const checkout = join(root, 'c');
    const checked = await checkoutSourceToDirectory(session, checkout, { originUrl: 'tendril://page/notes', upstreamUrl: 'https://starters.example/notes' });
    assert.equal(checked.headSha, next);
    assert.equal(git(checkout, ['remote', 'get-url', 'upstream']), 'https://starters.example/notes');
    assert.equal(git(checkout, ['config', '--get', 'remote.upstream.vcs']), 'tendril');
    assert.equal(readFileSync(join(checkout, 'page.mjs'), 'utf8'), 'export const version = 3;\n');
    const bare = join(root, 'mirror.git');
    git(root, ['init', '-q', '--bare', bare]);
    assert.equal((await mirrorSourceWithGitRemote(session, bare, { direction: 'push' })).pushedSha, next);
    git(checkout, ['remote', 'add', 'github', bare]);
    writeFileSync(join(checkout, 'page.mjs'), 'export const version = 4;\n');
    git(checkout, ['commit', '-q', '-am', 'From GitHub'], at(1_700_000_500));
    git(checkout, ['push', '-q', 'github', 'main']);
    const pulled = await mirrorSourceWithGitRemote(session, bare, { direction: 'pull' });
    assert.equal(pulled.pulledSha, git(checkout, ['rev-parse', 'HEAD']));
    assert.equal((await repo.summary()).mirror.url, bare);
  } finally {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the recorded mirror URL never keeps credentials', async () => {
  const { session } = await openSourceLog();
  try {
    const repo = createSourceRepo(session);
    await repo.setMirror({ url: 'https://x-access-token:secret-token@github.com/o/r.git?token=abc#frag' });
    assert.deepEqual((await repo.summary()).mirror, { url: 'https://github.com/o/r.git' });
  } finally { await session.close(); }
});

test('a page binds its source repository on first write, so pages without source never need SQLite', async () => {
  const { session } = await openSourceLog({ bound: false });
  try {
    const repo = createSourceRepo(session);
    assert.equal(repo.initialized(), false);
    assert.deepEqual(await repo.summary(), { format: 'chronolog-source/v2', defaultBranch: 'main', head: null, refCount: 0, commitCount: 0, mirror: null, initialized: false });
    assert.deepEqual((await repo.tree()).files, []);
    assert.deepEqual((await repo.log()).commits, []);
    const first = await repo.commit({ files: { 'a.txt': 'a\n' }, message: 'First', operationId: 'first' });
    assert.equal(first.outcome, 'updated');
    assert.equal(repo.initialized(), true);
    assert.deepEqual(session.topic('$reducers').topics.source, { module: 'chronolog/source', export: 'sourceRepo' });
    assert.equal((await repo.init()).created, false);
  } finally { await session.close(); }
});

for (const privateLog of [false, true]) {
  test(`a release built from source names its derivation, and drift follows HEAD's tree (${privateLog ? 'private, salted' : 'public'})`, async () => {
    const { session, device } = await openSourceLog({ privateLog });
    try {
      const repo = createSourceRepo(session);
      assert.deepEqual(await repo.publication(), { branch: 'main', published: null, head: null, source: null, drift: false });
      const first = await repo.commit({ files: { 'index.html': '<p>v1</p>\n' }, message: 'v1', operationId: 'v1' });
      const { derivation, treeHash } = await repo.derivation();
      assert.equal(treeHash, first.treeHash);
      const node = await session.cas.get(derivation.slice('cas:sha256-'.length), 'public');
      const text = new TextDecoder().decode(node.bytes);
      assert.equal(text.includes(treeHash.slice('cas:sha256-'.length)), !privateLog, 'a private source tree is only named salted');
      const treeRoot = `cas:sha256-${'ab'.repeat(32)}`;
      const provenance = await publicationProvenance({ derivation, treeRoot, runtime: 'test' }, device.identity);
      const op = await session.submit({ operationId: 'publish-1', visibility: 'public', updates: [{ topic: '$publications', input: {
        action: 'publish', entry: 'index.html', files: [{ path: 'index.html', hash: 'cd'.repeat(32), size: 10, type: 'text/html' }], ...provenance } }] });
      assert.equal((await op.materialized()).outcome, 'accepted');
      const clean = await repo.publication();
      assert.equal(clean.drift, false);
      assert.equal(clean.source, first.treeHash);
      assert.equal(clean.published.derivation, derivation);
      assert.equal(clean.published.signer, device.identity.publicKey);
      await repo.commit({ files: { 'index.html': '<p>v2</p>\n' }, message: 'v2', operationId: 'v2' });
      const drifted = await repo.publication();
      assert.equal(drifted.drift, true);
      assert.equal(drifted.source, first.treeHash);
      assert.equal((await repo.publication({ ref: first.commitSha })).drift, false);
    } finally { await session.close(); }
  });
}

test('tendril builders drives every $builders action through one table', async () => {
  const { session } = await openSourceLog({ builders: { builders: [], threshold: 1 } });
  const builder = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  try {
    let n = 0;
    const run = (...args) => runSessionCommand({ session }, 'builders', args, { wait: 'materialized', operation: `builders-${n++}` });
    const key = builder.identity.publicKey;
    assert.equal((await run('add', key.slice(0, 64))).materialized.outcome, 'rejected');
    assert.deepEqual(session.topic('$builders').builders, []);
    await run('add', key);
    assert.deepEqual(session.topic('$builders').builders, [key]);
    await run('remove', key);
    assert.deepEqual(session.topic('$builders').builders, []);
    await run('set-policy', '{"quorum":3}');
    assert.equal(session.topic('$builders').quorum, 3);
    const pardon = await run('pardon', key);
    assert.equal(JSON.stringify(pardon).includes('not_distrusted'), true, JSON.stringify(pardon));
    assert.deepEqual((await run('sanctions')).sanctions, []);
    // `prove` reaches the reducer's one-step proof check: a claim that is not a signed claim is refused there.
    const proof = await run('prove', JSON.stringify({ claim: { payload: {} }, verify: { kind: 'replay-step', proof: {}, derivation: {} } }));
    assert.ok(JSON.stringify(proof).includes('invalid_claim'), JSON.stringify(proof));
    await assert.rejects(run('nope'), /builders inspect\|sanctions/u);
  } finally { await session.close(); await builder.close(); }
});

test('a concurrent push with an earlier timestamp keeps both commits and the refs converge', async () => {
  const { session: a, open } = await openSourceLog();
  const otherDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  try {
    await (await a.admitMember({ publicKey: otherDevice.identity.publicKey, wrapKey: otherDevice.wrapKey.publicKey, reader: true, writer: true, publisher: true })).materialized();
    const repoA = createSourceRepo(a);
    const base = await repoA.commit({ files: { 'a.txt': 'base\n' }, message: 'Base', operationId: 'base' });
    const b = await open(otherDevice);
    await b.mergeFacts(await a.exportFacts());
    const repoB = createSourceRepo(b);
    // B's clock runs behind: its later push orders first on every replica.
    const mine = await repoA.commit({ patch: { 'a.txt': 'mine\n' }, message: 'Mine', operationId: 'mine', expectedOldSha: base.commitSha });
    const theirs = await repoB.commit({ patch: { 'b.txt': 'theirs\n' }, message: 'Theirs', operationId: 'theirs', expectedOldSha: base.commitSha,
      author: { name: 'Bob', email: 'bob@example.com', timestampSec: 1, tzOffset: '+0000' } });
    assert.equal(mine.outcome, 'updated');
    assert.equal(theirs.outcome, 'updated');
    await a.mergeFacts(await b.exportFacts());
    await b.mergeFacts(await a.exportFacts());
    const heads = await Promise.all([repoA, repoB].map(r => r.resolve('main')));
    assert.equal(heads[0], heads[1]);
    const conflicts = await Promise.all([repoA, repoB].map(async r => (await r.refs({ prefix: 'refs/conflicts/' })).refs));
    assert.deepEqual(conflicts[0], conflicts[1]);
    assert.equal(conflicts[0].length, 1);
    assert.deepEqual(new Set([heads[0], conflicts[0][0].sha]), new Set([mine.commitSha, theirs.commitSha]));
    assert.deepEqual(await repoA.has([mine.commitSha, theirs.commitSha]), [mine.commitSha, theirs.commitSha]);
    await b.close();
  } finally { await a.close(); }
});

test('a retried commit with the same operationId yields one commit', async () => {
  const { session } = await openSourceLog();
  try {
    const repo = createSourceRepo(session);
    const first = await repo.commit({ files: { 'a.txt': 'one\n' }, message: 'One', operationId: 'same',
      author: { name: 'A', email: 'a@example.com', timestampSec: 100, tzOffset: '+0000' } });
    const retry = await repo.commit({ files: { 'a.txt': 'one\n' }, message: 'One', operationId: 'same',
      author: { name: 'A', email: 'a@example.com', timestampSec: 200, tzOffset: '+0000' } });
    assert.equal(retry.replayed, true);
    assert.equal(retry.sha, first.commitSha);
    assert.equal((await repo.summary()).commitCount, 1);
  } finally { await session.close(); }
});

test('a retried push replays its first outcome and never moves a ref someone advanced since', async () => {
  const { session } = await openSourceLog();
  try {
    const repo = createSourceRepo(session);
    const who = t => ({ name: 'A', email: 'a@example.com', timestampSec: t, tzOffset: '+0000' });
    const first = await repo.commit({ files: { 'a.txt': 'one\n' }, message: 'One', operationId: 'c1', author: who(100) });
    const second = await repo.commit({ files: { 'a.txt': 'two\n' }, message: 'Two', operationId: 'c2', author: who(200) });
    // Pushing `first` back with force under a fresh id moves main; a retry of that push after
    // `second` advances main again only replays.
    const back = await repo.push({ ref: 'refs/heads/main', newSha: first.commitSha, expectedOldSha: second.commitSha, force: true, operationId: 'rewind' });
    assert.equal(back.outcome, 'updated');
    const third = await repo.commit({ files: { 'a.txt': 'three\n' }, message: 'Three', operationId: 'c3', author: who(300) });
    const retry = await repo.push({ ref: 'refs/heads/main', newSha: first.commitSha, expectedOldSha: second.commitSha, force: true, operationId: 'rewind' });
    assert.equal(retry.replayed, true);
    assert.equal(await repo.resolve('main'), third.commitSha);
  } finally { await session.close(); }
});

test('paths outside the source path policy and secrets on public pages are refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tendril-source-secret-'));
  const { session } = await openSourceLog();
  try {
    const repo = createSourceRepo(session);
    for (const path of ['.git/config', 'a/../b', 'a//b', '__proto__', 'x\\y', '.GIT/hooks/pre-commit', 'a\nb']) {
      await assert.rejects(repo.commit({ files: { [path]: 'x' }, message: 'bad', operationId: `bad-${path}` }), { code: 'source_path_invalid' }, path);
    }
    await assert.rejects(repo.commit({ files: { 'keys/server.pem': 'x' }, message: 'secret', operationId: 'secret' }), { code: 'source_secret_blocked' });
    writeFileSync(join(dir, 'page.mjs'), 'export const ok = true;\n');
    writeFileSync(join(dir, '.env'), 'API_SECRET=do-not-leak\n');
    const res = await commitDirectoryToSource(session, dir, { message: 'Clean commit' });
    assert.equal(res.outcome, 'updated');
    assert.deepEqual((await repo.tree()).files.map(f => f.path), ['page.mjs']);
  } finally {
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a session that cannot tell whether its log is private never stores source as public content', async () => {
  const { session } = await openSourceLog({ privateLog: true });
  try {
    // An attached session: no genesis, no owner extensions, topic reads are async.
    const puts = [];
    let keysFail = true;
    const attached = new Proxy(session, {
      get(target, prop) {
        if (prop === 'genesis' || prop === 'extensions') return undefined;
        if (prop === 'topic') return async name => {
          if (name === '$keys' && keysFail) throw new Error('worker restarting');
          return target.topic(name);
        };
        if (prop === 'content') return { ...target.content, put: (bytes, options) => { puts.push(options.visibility); return target.content.put(bytes, options); } };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const repo = createSourceRepo(attached);
    await assert.rejects(repo.commit({ files: { 'page.mjs': 'export const secret = 1;\n' }, message: 'x', operationId: 'unknown-visibility' }), { code: 'source_visibility_unknown' });
    assert.deepEqual(puts, []);
    keysFail = false;
    const res = await repo.commit({ files: { 'page.mjs': 'export const secret = 1;\n' }, message: 'x', operationId: 'known-visibility' });
    assert.equal(res.outcome, 'updated');
    assert.ok(puts.length > 0 && puts.every(v => v === 'private'), String(puts));
  } finally {
    await session.close();
  }
});

test('a 10 MB private repository round-trips through encrypted content', async () => {
  const { session } = await openSourceLog({ privateLog: true });
  try {
    const repo = createSourceRepo(session);
    const files = {};
    for (let i = 0; i < 10; i++) files[`assets/blob-${i}.bin`] = Uint8Array.from({ length: 1024 * 1024 }, (_, j) => (i * 31 + j * 7) & 255);
    const committed = await repo.commit({ files, message: 'Large private', operationId: 'large' });
    assert.equal(committed.outcome, 'updated');
    const head = await repo.getCommit('main');
    assert.equal(head.treeRef.profile, 'authored-content-v1');
    assert.equal(head.bytes, 10 * 1024 * 1024);
    const read = await repo.read('main', 'assets/blob-7.bin');
    assert.deepEqual(read.bytes, files['assets/blob-7.bin']);
    const patched = await repo.commit({ patch: { 'assets/blob-0.bin': 'small now' }, message: 'Shrink', operationId: 'shrink' });
    const diff = await repo.diff(undefined, patched.commitSha);
    assert.deepEqual(diff.changes.map(c => [c.path, c.status]), [['assets/blob-0.bin', 'modified']]);
  } finally { await session.close(); }
});

test('1,000 commits of 100 files push in chunks, page through log and tree, and stay readable', { timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-source-scale-'));
  const { session } = await openSourceLog();
  try {
    const dir = join(root, 'big');
    git(root, ['init', '-q', '-b', 'main', dir]);
    // fast-import builds the history quickly: 100 files, each commit rewrites one of them.
    let stream = '';
    for (let c = 0; c < 1000; c++) {
      stream += `commit refs/heads/main\ncommitter Dev <dev@example.com> ${1_700_000_000 + c} +0000\ndata ${`c${c}\n`.length}\nc${c}\n`;
      const files = c === 0 ? Array.from({ length: 100 }, (_, i) => i) : [c % 100];
      for (const i of files) { const body = `file ${i} rev ${c}\n`; stream += `M 100644 inline src/d${i % 10}/f${i}.txt\ndata ${body.length}\n${body}`; }
      stream += '\n';
    }
    git(dir, ['fast-import', '--quiet'], {}, stream);
    const tip = git(dir, ['rev-parse', 'main']);
    const pushed = await helper(session, dir, ['list for-push', 'push refs/heads/main:refs/heads/main']);
    assert.match(pushed.out, /ok refs\/heads\/main/u, pushed.err);
    const repo = createSourceRepo(session);
    assert.equal((await repo.summary()).commitCount, 1000);
    let count = 0, cursor;
    do { const page = await repo.log({ limit: 256, cursor }); count += page.commits.length; cursor = page.cursor; } while (cursor);
    assert.equal(count, 1000);
    const first = await repo.tree('main', { limit: 60 });
    const rest = await repo.tree('main', { cursor: first.cursor, limit: 60 });
    assert.equal(first.files.length + rest.files.length, 100);
    assert.equal(rest.cursor, null);
    assert.equal(new TextDecoder().decode((await repo.read(tip, 'src/d9/f99.txt')).bytes), 'file 99 rev 999\n');
  } finally {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the stdio MCP server lists the contract source tools and commits idempotently', async () => {
  const { sourceToolDescriptors } = await import('@tendriller/core/source-tools');
  const page = { type: 'string', minLength: 1, maxLength: 64, description: 'Workspace page slug or page id (see pages_list).' };
  const listed = (await listTools()).filter(tool => tool.name.startsWith('source_'));
  assert.deepEqual(listed, sourceToolDescriptors({ page }));

  const { session } = await openSourceLog();
  const input = new PassThrough(), output = new PassThrough();
  const responses = [];
  let buf = '';
  output.on('data', chunk => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf('\n')) >= 0; buf = buf.slice(nl + 1)) if (buf.slice(0, nl).trim()) responses.push(JSON.parse(buf.slice(0, nl)));
  });
  const ac = new AbortController();
  const running = serveStdioMcp({ list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa' }], open: async () => ({ session }) }, { input, output, signal: ac.signal });
  let id = 0;
  const call = async (name, args) => {
    const before = responses.length;
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: { page: 'notes', ...args } } }) + '\n');
    while (responses.length === before) await new Promise(r => setTimeout(r, 10));
    return responses[before].result.structuredContent;
  };
  try {
    const commit = { patch: { 'page.mjs': 'export const hi = "mcp";\n' }, message: 'Via MCP', operationId: 'mcp-1' };
    const first = await call('source_commit', commit);
    assert.match(first.commitSha, /^[0-9a-f]{40}$/u);
    const retried = await call('source_commit', commit);
    assert.equal(retried.replayed, true);
    assert.equal(retried.sha, first.commitSha);
    assert.deepEqual((await call('source_tree', {})).files.map(f => f.path), ['page.mjs']);
    assert.equal((await call('source_read', { path: 'page.mjs' })).content, 'export const hi = "mcp";\n');
    assert.equal((await call('source_log', {})).commits.length, 1);
    assert.equal((await call('source_read', { path: '../etc/passwd' })).code, 'source_path_invalid');
  } finally {
    ac.abort();
    input.end();
    await running.catch(() => {});
    await session.close();
  }
});

test('exportSourceToDirectory materializes files without requiring git', async () => {
  const { session } = await openSourceLog();
  const outDir = mkdtempSync(join(tmpdir(), 'tendril-source-export-'));
  try {
    const repo = createSourceRepo(session);
    const committed = await repo.commit({
      files: { 'index.html': '<!doctype html><title>No Git</title>\n', 'src/app.mjs': 'export const ok = 1;\n' },
      message: 'Initial commit',
      operationId: 'export-1',
    });
    const res = await exportSourceToDirectory(session, outDir);
    assert.equal(res.git, false);
    assert.equal(res.commitSha, committed.commitSha);
    assert.equal(res.fileCount, 2);
    assert.equal(readFileSync(join(outDir, 'index.html'), 'utf8'), '<!doctype html><title>No Git</title>\n');
    assert.equal(readFileSync(join(outDir, 'src/app.mjs'), 'utf8'), 'export const ok = 1;\n');
    assert.equal(statSync(join(outDir, '.git'), { throwIfNoEntry: false }), undefined);
    await assert.rejects(exportSourceToDirectory(session, outDir), { code: 'source_export_nonempty' });
  } finally {
    await session.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});
