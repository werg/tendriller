import assert from 'node:assert/strict';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import test, { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, createBuiltinRuntime, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner } from '@tendriller/core/native-owner';
import { createSourceRepo } from '@tendriller/core/source';
import { checkoutSourceToDirectory, commitDirectoryToSource, exportSourceToDirectory, mirrorSourceWithGitRemote, runGitRemoteHelper, stageGitRelease } from '../lib/source-git.mjs';
import { listTools, serveStdioMcp } from '../lib/mcp-stdio.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

/** A worker port, which the log owner protocol takes. @typedef {import('node:worker_threads').MessagePort & import('@chronolog/peer-session/log-service').LogOwnerPort} OwnerPort */

const env = { GIT_AUTHOR_NAME: 'Alice Dev', GIT_AUTHOR_EMAIL: 'alice@example.com', GIT_COMMITTER_NAME: 'Alice Dev', GIT_COMMITTER_EMAIL: 'alice@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() };
const git = (cwd, args, extra = {}, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env, ...extra } }).trim();
const at = seconds => ({ GIT_AUTHOR_DATE: `${seconds} +0100`, GIT_COMMITTER_DATE: `${seconds} +0100` });

const cleanups = [];
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {}); });

/** The page owner's port over one member's log session, as the agent program serves it. */
async function ownerPort(app) {
  const { port1, port2 } = /** @type {{ port1: OwnerPort, port2: OwnerPort }} */ (new MessageChannel());
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app) });
  const session = await connectPageOwner(port2, { applicationId: 'source-app' });
  cleanups.push(async () => { session.close?.(); stop(); port1.close(); port2.close(); });
  return session;
}

/**
 * A page log with a `source` topic (bound by the first commit), on a log service in memory, and
 * the page owner's port to it. `open(identity)` opens another member's session on the same log.
 */
async function openSourceLog({ privateLog = false } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const content = privateLog ? { group: Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('') } : 'public';
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', privacy: { content }, isDefaultDomain: true, topics: ['notes', 'source'] }] });
  const builtins = createBuiltinRuntime();
  const openApp = async identity => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), builtins, syncIntervalMs: 0 });
    cleanups.push(() => app.close());
    await app.sync();
    return app;
  };
  const app = await openApp(owner);
  return { session: await ownerPort(app), app, open: async identity => { const other = await openApp(identity); return { app: other, session: await ownerPort(other) }; } };
}

/** Drive the remote helper in-process, as git would through `git-remote-tendril`. */
async function helper(session, cwd, lines, options = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let out = '', err = '';
  stdout.on('data', chunk => { out += chunk; });
  stderr.on('data', chunk => { err += chunk; });
  const done = runGitRemoteHelper(fake({ remoteUrl: 'tendril://page/notes', stdin, stdout, stderr, cwd, withTargetSession: (_target, fn) => fn(session), ...options }));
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

test('unsupported release options leave the ref untouched and propose records the pushed commit', async () => {
  const { session } = await openSourceLog();
  const root = ownedTempDir('tendril-git-release-');
  cleanups.push(async () => rmSync(root, { force: true, recursive: true }));
  const { dir, signed } = sampleRepo(root);
  const repo = createSourceRepo(session);
  const push = 'push refs/heads/main:refs/heads/feature';
  const refused = await helper(session, dir, ['option push-option ci', 'list for-push', push]);
  assert.match(refused.out, /error refs\/heads\/feature release_ci_unavailable/u);
  for (const option of ['publish', 'stage=staging']) {
    const conflicting = await helper(session, dir, ['option push-option propose', `option push-option ${option}`, 'list for-push', push]);
    assert.match(conflicting.out, /error refs\/heads\/feature release_push_option_conflict/u);
  }
  const streams = await helper(session, dir, ['option push-option stage=staging', 'option push-option stage=dev', 'list for-push', push]);
  assert.match(streams.out, /error refs\/heads\/feature release_stream_conflict/u);
  assert.equal(await repo.resolve('refs/heads/feature'), null);
  const proposal = await helper(session, dir, ['option push-option propose', 'list for-push', push]);
  assert.match(proposal.out, /ok refs\/heads\/feature/u);
  assert.equal(await repo.resolve('refs/heads/feature'), signed);
  assert.equal(await repo.resolve('refs/proposals/feature'), signed);
});

test('staging a pushed manifest updates the release stream and both staging refs', async () => {
  const { ReleaseChannelClient, createReleaseChannelLog } = await import('@chronolog/pack');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createReleaseChannelLog(host, { creator: identity });
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  cleanups.push(() => app.close());
  await app.sync();
  const releases = await ReleaseChannelClient.bind(app);
  const session = await ownerPort(app);
  const root = ownedTempDir('tendril-git-stage-');
  cleanups.push(async () => rmSync(root, { force: true, recursive: true }));
  const moduleHash = await app.cas.put(new TextEncoder().encode('export default { reduce(state) { return { state }; } };'), [], 'public');
  await app.session.publishContent([moduleHash]);
  git(root, ['init', '-q', '-b', 'main']);
  mkdirSync(join(root, '.chronolog'));
  const manifestPath = join(root, '.chronolog', 'release.json');
  const manifest = { format: 'chronolog-release-manifest/v1', entries: [{ key: 'std/notes', version: '1.0.0', pkgRef: 'cas:sha256-' + moduleHash }] };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  git(root, ['add', '.chronolog/release.json']);
  git(root, ['commit', '-qm', 'Pin release artifacts']);
  const sha = git(root, ['rev-parse', 'HEAD']);
  // The working copy differs from the pushed commit. Stage uses the commit's bytes.
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, entries: [{ ...manifest.entries[0], version: '9.9.9' }] }));
  const repo = createSourceRepo(session);
  const push = 'push refs/heads/main:refs/heads/main';
  const run = (stream, options = []) =>
    helper(session, root, [`option push-option stage=${stream}`, ...options, 'list for-push', push], {
      onStage: ({ session: remote, stream: dest, entries }) => stageGitRelease(remote, dest, entries),
    });
  assert.match((await run('production')).out, /error refs\/heads\/main release_production_requires_quorum/u);
  assert.equal(await repo.resolve('refs/heads/main'), null);
  assert.match((await run('staging', ['option dry-run true'])).out, /ok refs\/heads\/main/u);
  assert.equal(await repo.resolve('refs/heads/staging'), null);
  const result = await run('staging');
  assert.match(result.out, /ok refs\/heads\/main/u, result.err);
  await app.sync();
  const staged = Object.fromEntries(await releases.streamEntries('channel/staging'));
  assert.equal(await repo.resolve('refs/heads/staging'), sha);
  assert.equal(await repo.resolve('refs/releases/staging'), sha);
  assert.equal(staged['std/notes'].commitSha, sha);
  assert.equal(staged['std/notes'].version, '1.0.0');
  assert.deepEqual(await releases.streamEntries('channel/production'), []);
});

test('git push and fetch through git-remote-tendril keep every commit id, signature, mergetag, mode and symlink', async () => {
  const root = ownedTempDir('tendril-source-git-');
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
  const { session } = await openSourceLog();
  try {
    const repo = createSourceRepo(session);
    assert.equal(await repo.isInitialized(), false);
    assert.deepEqual(await repo.summary(), { format: 'chronolog-source/v2', defaultBranch: 'main', head: null, refCount: 0, commitCount: 0, mirror: null, initialized: false });
    assert.deepEqual((await repo.tree()).files, []);
    assert.deepEqual((await repo.log()).commits, []);
    const first = await repo.commit({ files: { 'a.txt': 'a\n' }, message: 'First', operationId: 'first' });
    assert.equal(first.outcome, 'updated');
    assert.equal(await repo.isInitialized(), true);
    assert.equal(/** @type {{ topics: { source: { export: string } } }} */ (await session.extensions.call('log.bindings', [])).topics.source.export, 'sourceRepo');
    assert.equal((await repo.init()).created, false);
  } finally { await session.close(); }
});

test('two writers pushing from the same base keep both commits: the later push is kept as a conflict and the refs converge', async () => {
  const { session: a, app: appA, open } = await openSourceLog();
  const other = createLogIdentity();
  try {
    await appA.admitMember({ principalHex: other.publicKeyHex, role: 'writer' });
    const repoA = createSourceRepo(a);
    const base = await repoA.commit({ files: { 'a.txt': 'base\n' }, message: 'Base', operationId: 'base' });
    // A writer of the page (not an administrator) opens it at `base` and pushes concurrently
    const { app: appB, session: b } = await open(other);
    // B starts from `base`: opening may answer before the base commit reaches B's replica
    await appB.sync();
    const repoB = createSourceRepo(b);
    const mine = await repoA.commit({ patch: { 'a.txt': 'mine\n' }, message: 'Mine', operationId: 'mine', expectedOldSha: base.commitSha });
    const theirs = await repoB.commit({ patch: { 'b.txt': 'theirs\n' }, message: 'Theirs', operationId: 'theirs', expectedOldSha: base.commitSha,
      author: { name: 'Bob', email: 'bob@example.com', timestampSec: 1, tzOffset: '+0000' } });
    assert.equal(mine.outcome, 'updated');
    // B answers from its own view: before or after it learned of A's push
    assert.ok(['updated', 'conflict'].includes(theirs.outcome), theirs.outcome);
    await appB.sync();
    await appA.sync();
    // Settled, A's push ordered first: B's is the conflict, which a retry of it reports
    const settled = await repoB.commit({ patch: { 'b.txt': 'theirs\n' }, message: 'Theirs', operationId: 'theirs', expectedOldSha: base.commitSha });
    assert.equal(settled.replayed, true);
    assert.equal(settled.outcome, 'conflict');
    const heads = await Promise.all([repoA, repoB].map(r => r.resolve('main')));
    assert.equal(heads[0], heads[1]);
    assert.equal(heads[0], mine.commitSha);
    const conflicts = await Promise.all([repoA, repoB].map(async r => (await r.refs({ prefix: 'refs/conflicts/' })).refs));
    assert.deepEqual(conflicts[0], conflicts[1]);
    assert.equal(conflicts[0].length, 1);
    assert.equal(conflicts[0][0].name, settled.conflictRef);
    assert.equal(conflicts[0][0].sha, theirs.commitSha);
    assert.deepEqual(await repoA.has([mine.commitSha, theirs.commitSha]), [mine.commitSha, theirs.commitSha]);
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
  const dir = ownedTempDir('tendril-source-secret-');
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
    // The owner cannot answer whether the log is private (it is restarting)
    const asked = [], stored = [];
    let keysFail = true;
    const attached = new Proxy(session, {
      get(target, prop) {
        // The owner stores a repository's objects (`source.put`) and answers with their references
        if (prop === 'extensions') return { ...target.extensions, call: async (name, args) => {
          if (name === 'source.meta' && keysFail) throw new Error('worker restarting');
          if (name === 'source.put') asked.push(name);
          const result = await target.extensions.call(name, args);
          if (name === 'source.put') stored.push(.../** @type {unknown[]} */ (result));
          return result;
        } };
        // Nothing of the repository goes around the owner
        if (prop === 'content') return { ...target.content, put: (bytes, options) => { asked.push('content.put'); return target.content.put(bytes, options); } };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const repo = createSourceRepo(attached);
    await assert.rejects(repo.commit({ files: { 'page.mjs': 'export const secret = 1;\n' }, message: 'x', operationId: 'unknown-visibility' }), /worker restarting/);
    assert.deepEqual(asked, [], 'nothing is handed to be stored while the visibility is unknown');
    keysFail = false;
    const res = await repo.commit({ files: { 'page.mjs': 'export const secret = 1;\n' }, message: 'x', operationId: 'known-visibility' });
    assert.equal(res.outcome, 'updated');
    assert.ok(asked.every(name => name === 'source.put'), String(asked));
    // Private content is encrypted under the log's group; a public reference says visibility: 'public' and names none
    // The directory comes back as its content list, a node in clear; its text is sealed like the blob
    const sealed = stored.filter(ref => typeof ref !== 'string');
    assert.ok(stored.length >= 2 && sealed.every(ref => ref.profile === 'authored-content-v1' && /^[0-9a-f]{64}$/u.test(ref.group) && ref.visibility !== 'public'), `the blob is private: ${JSON.stringify(stored)}`);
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
    assert.match(head.treeRef, /^cas:sha256-[0-9a-f]{64}$/u);
    assert.equal(head.bytes, 10 * 1024 * 1024);
    const read = await repo.read('main', 'assets/blob-7.bin');
    assert.deepEqual(read.bytes, files['assets/blob-7.bin']);
    const patched = await repo.commit({ patch: { 'assets/blob-0.bin': 'small now' }, message: 'Shrink', operationId: 'shrink' });
    const diff = await repo.diff(undefined, patched.commitSha);
    assert.deepEqual(diff.changes.map(c => [c.path, c.status]), [['assets/blob-0.bin', 'modified']]);
  } finally { await session.close(); }
});

test('1,000 commits of 100 files push in chunks, page through log and tree, and stay readable', { timeout: 600_000 }, async () => {
  const root = ownedTempDir('tendril-source-scale-');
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
  const page = { type: 'string', minLength: 1, maxLength: 256, description: 'Workspace page slug, page id, saved URL context name, or public https:// room URL (see pages_list).' };
  const allTools = await listTools();
  assert.ok(allTools.some(tool => tool.name === 'source_check'), 'sandbox CI tool source_check is exposed');
  const listed = allTools.filter(tool => tool.name.startsWith('source_') && tool.name !== 'source_check');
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
  const running = serveStdioMcp({ list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa' }], // a page owner's session, without a native attachment's operation scoping
    open: async () => /** @type {import('../lib/mcp-stdio.mjs').McpPage} */ (/** @type {unknown} */ ({ session, async detach() {} })) }, { input, output, signal: ac.signal });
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
  const outDir = ownedTempDir('tendril-source-export-');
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
