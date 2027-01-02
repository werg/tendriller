// Pages that build on other pages' source, over real page logs and the in-process host
// (helpers/log-page-host.ts): pins fetched by hash, copies kept, updates merged, refusals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { base64ToBytes, bytesToBase64 } from '../../contract/codec.ts';
import { decodeGitTree } from '../../contract/source.ts';
import { addUpstream, fetchPinnedSource, listUpstreams, readBuildFiles, removeUpstream, startOnUpstream, updateUpstreams } from '../../contract/source-upstreams.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import type { SourceSession } from '../../contract/source-types.d.mts';
import { inspectUpstream } from '../../session/upstream.ts';
import { network, type NetworkPage } from './helpers/page-network.ts';
import type { Thrown } from './helpers/present.ts';

const decoder = new TextDecoder();
const manifest = (name: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ format: 'tendriller-page/v1', name, ...extra });
const texts = (files: ReadonlyMap<string, { bytes: Uint8Array }>): Record<string, string> =>
  Object.fromEntries([...files].map(([path, file]) => [path, decoder.decode(file.bytes)]));

const RULES = 'export default { reduce(state) { return { ok: true, state }; } };\n';
const APP: Record<string, string> = { 'tendril.json': manifest('app', { title: 'App', entry: 'page.mjs', reducers: { board: './rules.mjs' } }), 'page.mjs': 'one\ntwo\nthree\nfour\nfive\n', 'style.css': 'body {}\n', 'rules.mjs': RULES, 'docs/a.md': 'a\n' };

/** `to` starts with the commits of `from`, as a page cloned from a template does. */
async function clonePage(from: NetworkPage, to: NetworkPage): Promise<string> {
  const head = await from.repo.getCommit();
  assert.ok(head);
  const objects = new Map<string, Uint8Array>(), commits: { sha: string; raw: Uint8Array }[] = [];
  await from.repo.exportGit({ tips: [head.sha], write: (type, sha, body) => { if (type === 'commit') commits.push({ sha, raw: body }); else objects.set(sha, body); } });
  const object = (sha: string) => { const body = objects.get(sha); assert.ok(body); return body; };
  await to.repo.importGit({ ref: 'refs/heads/main', newSha: head.sha, commits, loadTree: async sha => decodeGitTree(object(sha)), loadBlob: async sha => object(sha) });
  await to.page.app.sync();
  return head.sha;
}
const manifestOf = async (page: NetworkPage, ref?: string) =>
  JSON.parse(texts((await page.repo.readAllFiles(ref)).files)['tendril.json']) as Record<string, unknown> & { upstream?: Record<string, unknown>[] };

test('a page that holds a copy of its template lists it with the first newer version it takes', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine');
  await app.push(APP);
  const base = await clonePage(app, mine);
  const fields = { title: 'Mine', entry: 'page.mjs', reducers: { board: './rules.mjs' } };
  await mine.push({ 'tendril.json': manifest('mine', { ...fields, upstream: { url: app.address, name: 'starter' } }), 'page.mjs': 'ONE\ntwo\nthree\nfour\nfive\n', 'docs/a.md': null });
  const before = await listUpstreams(mine.repo, {}, net.context);
  assert.deepEqual(before.upstreams, []);
  assert.match(before.template ?? '', /source upstream update <slug>/u);
  // Nothing newer: the page stays as it is
  assert.deepEqual((await updateUpstreams(mine.repo, {}, net.context)).upstreams.map(u => [u.status, u.previous]), [['current', base]]);
  assert.ok(!Array.isArray((await manifestOf(mine)).upstream));

  await app.push({ 'page.mjs': 'one\ntwo\nthree\nfour\nFIVE\n', 'style.css': 'body { color: red }\n', 'docs/b.md': 'b\n' });
  const checked = await listUpstreams(mine.repo, { check: true, name: 'starter' }, net.context);
  assert.deepEqual(checked.upstreams.map(u => [u.name, u.status, u.pin]), [['base', 'available', base]]);
  const updated = await updateUpstreams(mine.repo, {}, net.context);
  assert.equal(updated.adopted, true);
  assert.deepEqual(updated.upstreams.map(u => [u.status, u.merged, [...u.dropped ?? []].sort()]), [['updated', ['page.mjs'], ['rules.mjs', 'style.css']]]);
  assert.deepEqual([...(await mine.repo.readAllFiles()).files.keys()].sort(), ['page.mjs', 'tendril.json'], 'the page holds its own files only');
  const { upstream, ...own } = await manifestOf(mine);
  assert.deepEqual(own, { format: 'tendriller-page/v1', name: 'mine', title: 'Mine' });
  const head = await app.repo.getCommit();
  assert.ok(head);
  assert.deepEqual(upstream, [{ from: app.address, log: app.log, pin: head.sha, tree: head.treeHash, inherit: ['reducers'], omit: ['docs/a.md'] }]);
  const built = await readBuildFiles(mine.repo), { 'tendril.json': _, ...files } = texts(built.files);
  assert.deepEqual(files, { 'docs/b.md': 'b\n', 'page.mjs': 'ONE\ntwo\nthree\nfour\nFIVE\n', 'rules.mjs': RULES, 'style.css': 'body { color: red }\n' });
  assert.deepEqual([built.manifest?.entry, built.manifest?.reducers], [fields.entry, fields.reducers]);
  // From here on it is a page with a list
  assert.equal((await listUpstreams(mine.repo, {}, net.context)).template, undefined);
  assert.equal((await updateUpstreams(mine.repo, {}, net.context)).upstreams[0].status, 'current');
});

test('a template: a conflict leaves the page as it was, a base must be known, a Home has no source, adding and removing', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine'), apart = await net.page('apart'), kit = await net.page('kit');
  await app.push(APP);
  const base = await clonePage(app, mine);
  await mine.push({ 'tendril.json': manifest('mine', { upstream: { url: app.address } }), 'page.mjs': 'one\nmine\nthree\nfour\nfive\n' });
  await apart.push({ ...APP, 'tendril.json': manifest('apart', { upstream: { url: app.address } }) });
  await app.push({ 'page.mjs': 'one\ntheirs\nthree\nfour\nfive\n' });

  const { upstreams: [conflict], adopted } = await updateUpstreams(mine.repo, {}, net.context);
  assert.deepEqual([conflict.status, conflict.conflicts?.map(c => c.path), adopted], ['conflict', ['page.mjs'], undefined]);
  assert.ok(!Array.isArray((await manifestOf(mine)).upstream));
  const merged = await mine.repo.resolve(`refs/heads/${conflict.branch}`);
  assert.ok(merged);
  assert.equal((await manifestOf(mine, merged)).upstream?.length, 1);

  // A library beside the template: the template is listed too, at the version the page has
  await kit.push({ 'index.mjs': 'kit\n' });
  await addUpstream(mine.repo, { from: kit.address, as: 'kit' }, net.context);
  assert.deepEqual((await listUpstreams(mine.repo)).upstreams.map(u => [u.name, u.kept]), [['base', true], ['kit', true]]);
  assert.equal((await manifestOf(mine)).upstream?.[0].pin, base);

  // A wrong copy of a pin stops the build, and an update fetches the right one
  const kitPin = (await kit.repo.getCommit())!.sha, wrong = (await mine.repo.getCommit())!.sha;
  await mine.repo.importGit({ ref: `refs/notes/upstreams/${kitPin}`, newSha: wrong, force: true, operationId: 'wrong-copy' });
  await assert.rejects(readBuildFiles(mine.repo), { code: 'upstream_copy_invalid' });
  await updateUpstreams(mine.repo, { name: 'kit' }, net.context);
  await readBuildFiles(mine.repo);

  // No commit in common: only what tendril.json records says what changed
  await assert.rejects(updateUpstreams(apart.repo, {}, net.context), { code: 'upstream_base_unknown' });
  assert.equal((await listUpstreams(apart.repo, { check: true }, net.context)).problem?.code, 'upstream_base_unknown');
  await apart.push({ 'tendril.json': manifest('apart', { upstream: { url: app.address, baseCommitSha: base } }) });
  assert.equal((await updateUpstreams(apart.repo, { name: 'base' }, net.context)).upstreams[0].status, 'updated');

  await apart.push({ 'tendril.json': manifest('apart', { upstream: { url: 'https://host.test/_tendril/home-bundle/manifest.json', kind: 'home-bundle' } }) });
  await assert.rejects(updateUpstreams(apart.repo, {}, net.context), { code: 'upstream_without_source' });
  await removeUpstream(apart.repo, { name: 'base' });
  assert.equal((await manifestOf(apart)).upstream, undefined);
});

for (const privateLog of [false, true]) test(`"use this app", an override, updates and a gone upstream on a ${privateLog ? 'private, encrypted' : 'public'} page`, { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app');
  await app.push(APP);
  const mine = await net.page('mine', { privateLog });

  // A new page is a tendril.json and nothing else; the app's rules are named, its config carried
  const started = await startOnUpstream(mine.repo, { from: app.address, title: 'My App!', config: 'space=42' }, net.context);
  assert.equal(started.started, true);
  assert.deepEqual((await startOnUpstream(mine.repo, { from: app.address }, net.context)), { started: false });
  const { files: own } = await mine.repo.readAllFiles();
  assert.deepEqual([...own.keys()], ['tendril.json']);
  const written = JSON.parse(texts(own)['tendril.json']) as {
    name: string;
    title: string;
    configuration: Record<string, unknown>;
    upstream: { from: string; log: string; inherit: string[] }[];
  };
  assert.deepEqual({ name: written.name, title: written.title, configuration: written.configuration }, { name: 'my-app', title: 'My App!', configuration: { config: 'space=42' } });
  assert.deepEqual(written.upstream.map(({ from, log, inherit }) => ({ from, log, inherit })), [{ from: app.address, log: app.log, inherit: ['reducers'] }]);
  const built = await readBuildFiles(mine.repo);
  assert.deepEqual(texts(built.files), { ...APP, 'tendril.json': texts(built.files)['tendril.json'] });
  assert.ok(built.manifest);
  assert.equal(built.manifest.name, 'my-app');
  assert.deepEqual(built.manifest.reducers, { board: './rules.mjs' });
  if (privateLog) assert.equal(await mine.host.serviceStore.holds('three\nfour'), false, 'the copy on a private page is encrypted');

  // One file changed here, that file and others changed there
  await mine.push({ 'page.mjs': 'ONE\ntwo\nthree\nfour\nfive\n' });
  await app.push({ 'page.mjs': 'one\ntwo\nthree\nfour\nFIVE\n', 'style.css': 'body { color: red }\n', 'docs/a.md': null, 'new.mjs': 'new\n' });
  const listed = await listUpstreams(mine.repo, { check: true }, net.context);
  assert.equal(listed.upstreams[0].status, 'available');
  assert.equal(listed.upstreams[0].name, 'base');
  const updated = await updateUpstreams(mine.repo, {}, net.context);
  assert.deepEqual(updated.upstreams.map(u => [u.status, u.merged]), [['updated', ['page.mjs']]]);
  const after = await readBuildFiles(mine.repo), { 'tendril.json': _, ...files } = texts(after.files);
  assert.deepEqual(files, { 'new.mjs': 'new\n', 'page.mjs': 'ONE\ntwo\nthree\nfour\nFIVE\n', 'rules.mjs': RULES, 'style.css': 'body { color: red }\n' });
  assert.deepEqual([...(await mine.repo.readAllFiles()).files.keys()], ['page.mjs', 'tendril.json'], 'the page holds its own files only');
  assert.equal((await updateUpstreams(mine.repo, {}, net.context)).upstreams[0].status, 'current');

  // The page builds from what it keeps: the upstream may be deleted, or this device offline
  net.hosts.delete('app.pages.test');
  net.requests.length = 0;
  assert.deepEqual(texts((await readBuildFiles(mine.repo)).files), texts(after.files));
  assert.deepEqual(net.requests, []);
  assert.equal((await listUpstreams(mine.repo, { check: true }, net.context)).upstreams[0].status, 'unreachable');
});

test('a conflict waits on a branch with Git markers; the page\'s own branch stands, and a build of the branch is refused', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine');
  await app.push(APP);
  await addUpstream(mine.repo, { from: app.address, create: { name: 'mine' }, update: 'auto' }, net.context);
  await mine.push({ 'page.mjs': 'one\nmine\nthree\nfour\nfive\n', 'style.css': 'mine\n' });
  const headCommit = await mine.repo.getCommit();
  assert.ok(headCommit);
  const { sha: head } = headCommit;
  await app.push({ 'page.mjs': 'one\ntheirs\nthree\nfour\nfive\n', 'style.css': null });
  // Unattended, nothing is committed
  const held = await updateUpstreams(mine.repo, { auto: true }, net.context);
  assert.equal(held.upstreams[0].status, 'held');
  assert.equal((await mine.repo.getCommit())?.sha, head);
  const update = () => updateUpstreams(mine.repo, { name: 'base', operationId: 'update-1' }, net.context);
  const { upstreams: [result] } = await update();
  assert.equal(result.status, 'conflict');
  assert.ok(result.conflicts);
  assert.deepEqual(result.conflicts.map(c => [c.path, c.kind]), [['page.mjs', 'content'], ['style.css', 'deleted-upstream']]);
  assert.equal((await mine.repo.getCommit())?.sha, head);
  const branch = await mine.repo.getCommit(`refs/heads/${result.branch}`);
  assert.ok(branch);
  assert.deepEqual(branch.parents, [head]);
  assert.match(branch.message, /Conflicts:\n\tpage\.mjs \(content\)/u);
  const text = decoder.decode((await mine.repo.read(branch.sha, 'page.mjs')).bytes);
  assert.match(text, /<<<<<<< yours\nmine\n\|\|\|\|\|\|\| base [0-9a-f]{12}\ntwo\n=======\ntheirs\n>>>>>>> base [0-9a-f]{12}\n/u);
  await assert.rejects(readBuildFiles(mine.repo, branch.sha), { code: 'source_conflict_unresolved' });
  // Asking again finds the same branch
  assert.equal((await update()).upstreams[0].branch, result.branch);
  // Resolved there and moved on, it is an ordinary commit of the page
  const resolved = await mine.push({ 'page.mjs': 'one\nboth\nthree\nfour\nfive\n', 'style.css': null }, { ref: `refs/heads/${result.branch}` }) as { commitSha: string };
  await mine.repo.push({ ref: 'refs/heads/main', newSha: resolved.commitSha, expectedOldSha: head });
  assert.equal(texts((await readBuildFiles(mine.repo)).files)['page.mjs'], 'one\nboth\nthree\nfour\nfive\n');
  assert.equal((await updateUpstreams(mine.repo, {}, net.context)).upstreams[0].status, 'current');
});

test('rules wait for a yes: a new version that changes a reducer is not taken silently', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine');
  await app.push(APP);
  await startOnUpstream(mine.repo, { from: app.address, name: 'mine' }, net.context);
  await app.push({ 'rules.mjs': `${RULES}// lets anyone in\n`, 'tendril.json': manifest('taken-over', { title: 'Taken', groups: { all: { agents: true } }, reducers: { board: './rules.mjs' } }) });
  const { upstreams: [stopped], outcome } = await updateUpstreams(mine.repo, {}, net.context);
  assert.deepEqual([stopped.status, stopped.rules, outcome], ['rules', { fields: [], files: ['rules.mjs'] }, 'unchanged']);
  const { upstreams: [taken] } = await updateUpstreams(mine.repo, { acceptRules: true }, net.context);
  assert.equal(taken.status, 'updated');
  const { manifest: effective, layers } = await readBuildFiles(mine.repo);
  assert.ok(effective);
  assert.equal(effective.name, 'mine');
  assert.equal(effective.title, undefined);
  assert.equal(effective.groups, undefined);
  assert.deepEqual(layers[0].offers, ['groups']);
});

test('several upstreams: a library by name beside the base, an upstream\'s own upstream, removal', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const [deep, app, kit, mine] = [await net.page('deep'), await net.page('app'), await net.page('kit'), await net.page('mine')];
  await deep.push({ 'deep.mjs': 'deep\n' });
  await addUpstream(app.repo, { from: deep.address, create: { name: 'app' } }, net.context);
  await app.push({ 'page.mjs': "import 'kit/button.mjs';\n" });
  await kit.push({ 'button.mjs': 'button\n', 'index.mjs': 'kit\n' });
  await addUpstream(mine.repo, { from: app.address, create: { name: 'mine' } }, net.context);
  // The upstream's own upstream went away before this page had a copy of it: its keeper serves it
  const other = await net.page('other');
  net.hosts.delete('deep.pages.test');
  await addUpstream(other.repo, { from: app.address, create: { name: 'other' } }, net.context);
  assert.equal(texts((await readBuildFiles(other.repo)).files)['deep.mjs'], 'deep\n');

  await addUpstream(mine.repo, { from: kit.address, as: 'kit' }, net.context);
  await assert.rejects(addUpstream(mine.repo, { from: kit.address, as: 'kit' }, net.context), { code: 'upstream_entry_invalid' });
  await mine.push({ 'main.mjs': "import 'kit';\n" });
  const built = texts((await readBuildFiles(mine.repo)).files);
  assert.equal(built['main.mjs'], "import './upstreams/kit/index.mjs';\n");
  assert.equal(built['page.mjs'], "import './upstreams/kit/button.mjs';\n");
  assert.equal(built['deep.mjs'], 'deep\n');
  // Each moves on its own
  await kit.push({ 'button.mjs': 'button 2\n' });
  assert.deepEqual((await updateUpstreams(mine.repo, {}, net.context)).upstreams.map(u => [u.name, u.status]), [['base', 'current'], ['kit', 'updated']]);
  const removed = await removeUpstream(mine.repo, { name: 'base' });
  assert.equal(removed.removed.from, app.address);
  assert.deepEqual(Object.keys(texts((await readBuildFiles(mine.repo)).files)), ['main.mjs', 'tendril.json', 'upstreams/kit/button.mjs', 'upstreams/kit/index.mjs']);
});

test('refused: another log at the address, an older or unrelated version, a private page, this page itself', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine'), secret = await net.page('secret', { privateLog: true });
  const first = await app.push(APP) as { commitSha: string }, second = await app.push({ 'page.mjs': 'second\n' }) as { commitSha: string };
  await secret.push({ 'secret.mjs': 'secret\n' });
  await assert.rejects(addUpstream(mine.repo, { from: secret.address, create: { name: 'mine' } }, net.context), { code: 'upstream_private' });
  const hidden = await secret.repo.getCommit();
  assert.ok(hidden);
  await assert.rejects(fetchPinnedSource({ from: secret.address, log: secret.log, pin: hidden.sha, tree: hidden.treeHash }, net.context), { code: 'upstream_private' });
  // Nor through its commit's own address, whoever asks
  assert.equal((await net.fetch(new URL(`_tendril/log/source-commit?sha=${hidden.sha}`, secret.address))).status, 404);

  await addUpstream(mine.repo, { from: app.address, create: { name: 'mine' } }, net.context);
  await assert.rejects(addUpstream(mine.repo, { from: mine.address, as: 'self' }, net.context), { code: 'upstream_self' });
  await assert.rejects(updateUpstreams(mine.repo, { name: 'base', commit: first.commitSha }, net.context), { code: 'upstream_rewind_refused' });
  await app.repo.commit({ ref: 'refs/heads/other', files: { 'x.mjs': 'x' }, expectedOldSha: null }); await app.page.app.sync();
  const unrelated = await app.repo.getCommit('refs/heads/other');
  assert.ok(unrelated);
  await assert.rejects(updateUpstreams(mine.repo, { name: 'base', commit: unrelated.sha }, net.context), { code: 'upstream_rewind_refused' });
  assert.equal((JSON.parse(texts((await mine.repo.readAllFiles()).files)['tendril.json']) as { upstream: { pin: string }[] }).upstream[0].pin, second.commitSha);
  const back = await updateUpstreams(mine.repo, { name: 'base', commit: first.commitSha, allowRewind: true }, net.context);
  assert.equal(back.upstreams[0].status, 'updated');
  // The rewind stays until told otherwise; moving on is an ordinary update

  // The same log at a new address is the same upstream
  net.hosts.set('moved.pages.test', app.host);
  net.hosts.delete('app.pages.test');
  const moved = await updateUpstreams(mine.repo, { name: 'base', from: 'https://moved.pages.test/' }, net.context);
  assert.deepEqual([moved.upstreams[0].status, moved.upstreams[0].pin], ['updated', second.commitSha]);
  assert.equal((await listUpstreams(mine.repo)).upstreams[0].from, 'https://moved.pages.test/');
  // Another page at that address is not
  const impostor = await net.page('moved');
  await impostor.push(APP);
  await assert.rejects(updateUpstreams(mine.repo, { name: 'base' }, net.context), { code: 'upstream_log_changed' });
  await assert.rejects(updateUpstreams(mine.repo, { name: 'base', from: impostor.address }, net.context), { code: 'upstream_log_changed' });
  assert.equal((await updateUpstreams(mine.repo, {}, net.context)).upstreams[0].error?.code, 'upstream_log_changed');
});

test('a pin is fetched by hash without its log, and nothing tampered with gets in', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app');
  for (let i = 0; i < 6; i++) await app.push(i ? { 'n.txt': `${i}` } : APP);
  const commit = await app.repo.getCommit();
  assert.ok(commit);
  const pin = { from: app.address, log: app.log, pin: commit.sha, tree: commit.treeHash };
  const fetched = await fetchPinnedSource(pin, net.context);
  assert.equal(texts(fetched.files)['page.mjs'], APP['page.mjs']);
  assert.deepEqual([...new Set(net.requests)].sort(), ['app.pages.test getContent', 'app.pages.test source-commit'], 'no log opened');
  await assert.rejects(fetchPinnedSource({ ...pin, tree: `cas:sha256-${'0'.repeat(64)}` }, net.context), { code: 'upstream_content_missing' });
  // A real tree of another commit does not pass for this one
  const older = (await app.repo.log({ limit: 6 })).commits.find(one => one.sha !== commit.sha);
  assert.ok(older);
  await assert.rejects(fetchPinnedSource({ ...pin, tree: older.treeHash }, net.context), { code: 'upstream_tree_mismatch' });
  net.tamper = async (url, response) => {
    if (!url.pathname.endsWith('source-commit')) return response;
    const body = await response.json() as { raw: string };
    return Response.json({ ...body, raw: bytesToBase64(new TextEncoder().encode(decoder.decode(base64ToBytes(body.raw)).replace('change', 'chance'))) });
  };
  await assert.rejects(fetchPinnedSource(pin, net.context), { code: 'upstream_commit_mismatch' });
  net.tamper = async (url, response) => {
    if (!url.pathname.endsWith('getContent')) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[bytes.length - 40] ^= 1;
    return new Response(bytes, { headers: response.headers });
  };
  await assert.rejects(fetchPinnedSource(pin, net.context), (error: Thrown) => /^upstream_/u.test(String(error.code)));
});

test('the page session starts, lists and updates upstreams (`upstreams.*`), as a page made by "Use this app" does on open', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine', { privateLog: true });
  const owner = pageOwnerExtensions(mine.page.app, { upstreams: net.context }), { access } = owner;
  const methods = owner.methods as unknown as Record<string, (...args: unknown[]) => Promise<Record<string, unknown>>>;
  const start = { from: app.address, log: app.log, title: 'Mine', config: 'space=42' };
  // The app has no source yet, or another log answers at its address: nothing is written, and the next open tries again
  await assert.rejects(methods['upstreams.start'](start), (error: Thrown) => typeof error.code === 'string');
  await app.push(APP);
  await assert.rejects(methods['upstreams.start']({ ...start, log: mine.log }), { code: 'upstream_log_changed' });
  assert.equal(await mine.repo.isInitialized() && Boolean(await mine.repo.resolve(null, { peel: true })), false);
  // Two tabs at once start it once
  const both = await Promise.all([methods['upstreams.start'](start), methods['upstreams.start'](start)]);
  assert.equal(both[0].started, true);
  assert.deepEqual(await methods['upstreams.start'](start), { started: false });
  assert.deepEqual([...(await mine.repo.readAllFiles()).files.keys()], ['tendril.json']);
  await app.push({ 'style.css': 'body { color: red }\n' });
  const listResult = await methods['upstreams.list']({ check: true }) as { upstreams: { status: string }[] };
  assert.equal(listResult.upstreams[0].status, 'available');
  // What the update banner asks: a listed upstream is merged, never fast-forwarded
  const session = { ...mine.session, extensions: { call: async (name: string, args: unknown[] = []) => methods[name](...args) } } as unknown as SourceSession;
  const inspected = await inspectUpstream(session);
  assert.deepEqual([inspected.status, inspected.fastForwardEligible, inspected.behind, inspected.upstream?.logId], ['diverged', false, 1, app.log]);
  const updateResult = await methods['upstreams.update']() as { upstreams: { status: string }[] };
  assert.equal(updateResult.upstreams[0].status, 'updated');
  assert.equal((await inspectUpstream(session)).status, 'up-to-date');
  assert.equal(texts((await readBuildFiles(mine.repo)).files)['style.css'], 'body { color: red }\n');
  const accessMap = access as Record<string, string>;
  assert.deepEqual([accessMap['upstreams.list'], accessMap['upstreams.update'], accessMap['upstreams.start']], ['read', 'write', 'write']);
});
