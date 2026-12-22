// A page's Git source repository on its page log: the page owner's port serves `source.*`
// (session/log-source.mjs), and `createSourceRepo` stores commits through the log's `source` topic
// (the standard `chronolog/source` module) and trees and files as the page's content.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner } from '@tendriller/core/native-owner';
import { branchExtensions } from '@tendriller/core/publication';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import { createSourceRepo } from '@tendriller/core/source';

/** A worker port, which the log owner protocol takes. @typedef {import('node:worker_threads').MessagePort & import('@chronolog/peer-session/log-service').LogOwnerPort} OwnerPort */

async function page(t, { topics = ['notes', 'source'], content = /** @type {'public' | { group: string }} */ ('public') } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', privacy: { content }, isDefaultDomain: true, topics }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = /** @type {{ port1: OwnerPort, port2: OwnerPort }} */ (new MessageChannel());
  // As the page Worker and the agent program compose them
  const owned = pageOwnerExtensions(app), branches = branchExtensions(app), releases = privateReleaseExtensions(app);
  const extensions = { ...owned, methods: { ...owned.methods, ...branches.methods, ...releases.methods }, access: { ...owned.access, ...branches.access, ...releases.access } };
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions });
  const session = await connectPageOwner(port2, { applicationId: 'source-app' });
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { session, app };
}

const text = bytes => new TextDecoder().decode(bytes);

test('the source repository on the page log: bound on first use, commits and reads back verified files', { timeout: 120_000 }, async t => {
  const { session } = await page(t);
  const repo = createSourceRepo(session);
  assert.equal(await repo.isInitialized(), false);
  assert.equal(await repo.isPrivateLog(), false);

  const first = await repo.commit({ files: { 'index.html': '<h1>Hello</h1>\n', 'src/app.mjs': 'export const answer = 42;\n' }, message: 'First', ref: 'refs/heads/main' });
  assert.match(first.commitSha, /^[0-9a-f]{40}$/u);
  assert.equal(await repo.isInitialized(), true, 'The first commit binds the source topic');
  const second = await repo.commit({ patch: { 'src/app.mjs': 'export const answer = 43;\n', 'notes.md': '# Notes\n' }, message: 'Second', ref: 'refs/heads/main' });

  assert.equal(await repo.resolve('refs/heads/main'), second.commitSha);
  const tree = await repo.tree('refs/heads/main');
  assert.deepEqual(tree.files.map(f => f.path), ['index.html', 'notes.md', 'src/app.mjs']);
  assert.equal(text((await repo.read('refs/heads/main', 'src/app.mjs')).bytes), 'export const answer = 43;\n');
  assert.equal(text((await repo.read(first.commitSha, 'src/app.mjs')).bytes), 'export const answer = 42;\n');
  const log = await repo.log({ ref: 'refs/heads/main' });
  // Newest first by commit time (commits in the same second fall back to SHA order)
  assert.deepEqual(log.commits.map(c => c.message.trim()).sort(), ['First', 'Second']);
  const diff = await repo.diff(first.commitSha, second.commitSha);
  assert.deepEqual(diff.changes.map(c => `${c.status} ${c.path}`), ['added notes.md', 'modified src/app.mjs']);

  // Branches: the source's heads beside the log's releases (none yet)
  await repo.commit({ patch: { 'index.html': '<h1>Preview</h1>\n' }, message: 'Preview', ref: 'refs/heads/preview' });
  const branches = await repo.branches();
  assert.equal(branches.defaultBranch, 'main');
  assert.deepEqual(branches.branches.map(b => [b.name, Boolean(b.sourceSha), b.published]), [['main', true, null], ['preview', true, null]]);
  const status = await repo.publication({ branch: 'main' });
  assert.equal(status.published, null);
  assert.equal(status.head.commitSha, second.commitSha);
  // On the page log a release names no derivation
  assert.deepEqual(await repo.derivation({ ref: 'refs/heads/main' }), { commitSha: second.commitSha, treeHash: tree.treeHash, derivation: null, verifiable: false });
  assert.equal(await repo.buildCas(), null);
  // What `tendril source publish` reads before it builds
  const summary = await repo.summary();
  assert.equal(summary.commitCount > 0, true);
  const all = await repo.readAllFiles('refs/heads/main');
  assert.equal(all.commit.sha, second.commitSha);
  assert.deepEqual([...all.files.keys()].sort(), ['index.html', 'notes.md', 'src/app.mjs']);
});

test('a page log created without a source topic says so', { timeout: 60_000 }, async t => {
  const { session } = await page(t, { topics: ['notes'] });
  const repo = createSourceRepo(session);
  await assert.rejects(repo.commit({ files: { 'a.txt': 'a' }, ref: 'refs/heads/main' }), { code: 'source_unavailable' });
});

test("on a private page the source is the page's private content: commits and reads work under the page key", { timeout: 120_000 }, async t => {
  const group = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const { session } = await page(t, { content: { group } });
  const repo = createSourceRepo(session);
  assert.equal(await repo.isPrivateLog(), true);
  const done = await repo.commit({ files: { 'secret.md': 'launch codes\n' }, ref: 'refs/heads/main', message: 'Private' });
  assert.equal(text((await repo.read('refs/heads/main', 'secret.md')).bytes), 'launch codes\n');
  assert.equal((await repo.publication({ branch: 'main' })).head.commitSha, done.commitSha);
});
