// Page copies, private releases, branch rules and public reading on the page log, against the
// in-process page host (helpers/log-page-host.mjs).
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createLogIdentity, createBuiltinRuntime, encodeLogWire } from '@chronolog/peer-session/log-service';
import { bytesToHex } from '@chronolog/peer-session';
import { deviceLogIdentity } from '../../session/log-page.mjs';
import { forkExtensions, openForkSeed } from '../../session/log-forks.mjs';
import { openPublicLog } from '../../session/log-public-reader.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { privateReleaseExtensions, releasesTopic } from '../../session/private-publication.mjs';
import { branchExtensions } from '../../session/publication.mjs';
import { rollbackToRelease } from '../../session/upstream.mjs';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';

test('a copy of a page starts its own log with the parent\'s data: JSON and SQLite topics, sealed to the target device, replayed alike on another device', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const forkImports = { ...imports, 'app/table': `import { withDb } from 'chronolog/sqlite-helpers';
export default {
  reduce(state, tx, ctx) {
    const cur = state && typeof state === 'object' ? state : {};
    const dbRoot = withDb(cur.dbRoot ?? null, db => {
      if (!cur.dbRoot) db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)', [], { mode: 'admin' });
      db.exec('INSERT INTO items (name) VALUES (?)', [String(tx.payload.arguments.name)], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { dbRoot, label: 'items' } };
  },
  query(state) { return state && state.dbRoot ? withDb(state.dbRoot, db => db.query('SELECT name FROM items ORDER BY id', []).rows.map(r => r[0])) : []; },
};` };
  const forkTopics = { ...topics, table: { module: 'app/table', initialState: {} } };
  const open = (host, store, extra = {}) => openLogPage({ base: BASE, store, imports: forkImports, topics: forkTopics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept in the copy' } })).finalized();
  for (const name of ['first', 'second']) await (await parent.app.write('table', 'add', { command: 'add', arguments: { name } })).finalized();
  const forks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-test-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed' };
  // A private page's copy cannot follow it
  await assert.rejects(forks['page.branch.prepare']({ ...request, mode: 'open', starter: 'follow' }), { code: 'PAGE_FORK_FOLLOW_PRIVATE' });
  const { sealed } = await forks['page.branch.prepare'](request);
  const other = createLogIdentity();
  await assert.rejects(openForkSeed(sealed, other, `${request.requestId}/${target.publicKeyHex}`), 'only the target device opens the copy');

  const child = await open(childHost, childStore, { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  assert.equal(child.created, true);
  assert.notEqual(child.app.logId, parent.app.logId);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['kept in the copy']);
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second']);
  assert.equal(child.app.topic('table').label, 'items');
  // The app's own programs run on: the copy goes on independently of its parent
  await (await child.app.write('table', 'add', { command: 'add', arguments: { name: 'only in the copy' } })).finalized();
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual(await parent.app.query('table', {}), ['first', 'second']);

  // Another device of the account replays the copy's log to the same data
  const phone = await open(childHost, new MemoryBytesStore());
  assert.equal(phone.joined, true);
  await child.app.sync(); // seals the copy's keys to the new device
  await phone.app.sync();
  assert.deepEqual(await phone.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['kept in the copy']);
  await phone.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a copy of a public page follows its parent and merges back with the original signed commands; each page decides by its own rules', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host, store, account = 'acct:owner', extra = {}) => openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const parentForks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-follow-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'open' };
  const { sealed } = await parentForks['page.branch.prepare'](request);
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  const childForks = forkExtensions(child.app).methods;
  const lineage = childForks['forks.describe']();
  assert.equal(lineage.parentLogId, parent.app.logId);
  assert.equal(lineage.familyRootLogId, parent.app.logId);
  assert.equal(lineage.canFollow, true);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);

  // Where the parent stood when copied: following takes only what comes after
  const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
  const follow = async (from, to, after, options = {}) => {
    const page = await forkExtensions(from.app).methods['forks.familyFacts']({ after });
    const { results } = await forkExtensions(to.app).methods['forks.importFamily']({ facts: page.facts.map(f => f.fact), ...options });
    await to.app.sync();
    return { results, next: page.next };
  };
  assert.deepEqual((await follow(parent, child, seed.familyPlace)).results, [], 'Nothing new since the copy');

  // The parent's owner and a guest writer go on; the copy follows. Only authors the copy lets
  // write get in, unless its owner admits the parent's writers it follows (--keep-parent-writers)
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, later' } })).finalized();
  const guest = await open(parentHost, new MemoryBytesStore(), 'acct:guest');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest, later' } })).finalized();
  await parent.app.sync();
  // Neither device writes on the copy (each page has its own device keys): the copy refuses both
  const first = await follow(parent, child, seed.familyPlace);
  assert.deepEqual(first.results.map(r => [r.ok, r.code]), [[false, 'UNAUTHORIZED'], [false, 'UNAUTHORIZED']]);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);
  const again = await follow(parent, child, seed.familyPlace, { admitAuthors: true });
  assert.deepEqual(again.results.map(r => [r.ok, Boolean(r.known)]), [[true, false], [true, false]]);
  assert.deepEqual(child.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'guest, later', 'owner, later']);
  // The imported commands are the authors' own: one fact id on both pages
  const ids = app => new Set(app.session.settledCommands('app').map(c => c.factId));
  const later = parent.app.familyFacts(seed.familyPlace).facts.map(f => f.factId);
  assert.equal(later.length, 2);
  for (const id of later) assert.ok(ids(child.app).has(id), id);
  assert.deepEqual((await follow(parent, child, again.next)).results, []);

  // Merging back: the copy's own later work enters the parent with its signature; its seed never does
  await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'made in the copy' } })).finalized();
  // The copy's device is no writer of the parent: the parent refuses its work until its owner admits it
  const refusedMerge = await follow(child, parent, {});
  assert.ok(refusedMerge.results.some(r => !r.ok && r.code === 'UNAUTHORIZED'));
  assert.ok(!parent.app.topic('notes').some(n => n.text === 'made in the copy'));
  await parent.app.admitMember({ principalHex: child.app.publicKeyHex, role: 'writer' });
  const merged = await follow(child, parent, {});
  assert.ok(merged.results.some(r => r.ok && !r.known));
  assert.ok(merged.results.every(r => r.ok), JSON.stringify(merged.results));
  assert.deepEqual(parent.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'guest, later', 'made in the copy', 'owner, later']);

  // A reader of the parent cannot import into it
  await assert.rejects(Promise.resolve().then(() => forkExtensions(guest.app).methods['forks.importFamily']({ facts: [], admitAuthors: true })), { code: 'PAGE_FORK_ADMIT_REQUIRED' });
  await guest.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a browser copy of a public page follows it from the parent\'s page log, read without signing in', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host, store, account = 'acct:owner', extra = {}) => openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-browser-follow', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'follow', mode: 'open' };
  const { sealed } = await forkExtensions(parent.app).methods['page.branch.prepare'](request);
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  // The copy reads the parent's page log as anyone may on a public page: no account, no cookie
  const handoff = { requestId: request.requestId, mode: 'open', starter: 'follow', parentLogId: parent.app.logId, parentUrl: BASE, keepParentWriters: false };
  const anyone = parentHost.fetchAs(null);
  const reads = [];
  const fetchParent = (input, init) => { reads.push(init?.credentials); return anyone(input, init); };
  const copyOf = (store, keepParentWriters = false) => forkExtensions(child.app, { store, fetch: fetchParent,
    configuration: { privateLog: false, forkHandoff: { ...handoff, keepParentWriters } } });
  const forks = copyOf(childStore);
  assert.equal(forks.methods['forks.describe']().follows, true);
  assert.deepEqual(await forks.methods['forks.followParent'](), { following: true, imported: 0, refused: 0 }, 'Nothing new since the copy');

  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, later' } })).finalized();
  const guest = await open(parentHost, new MemoryBytesStore(), 'acct:guest');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest, later' } })).finalized();
  // The copy lets neither author write: both are refused, and the place moves on past them
  const refusedRound = await forks.methods['forks.followParent']();
  assert.deepEqual(refusedRound, { following: true, imported: 0, refused: 2, codes: { UNAUTHORIZED: 2 } });
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);
  assert.ok(reads.length > 0 && reads.every(c => c === 'omit'), 'The parent is read without credentials');

  // A copy that keeps the parent's writers admits them as their commands arrive
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, once more' } })).finalized();
  const kept = await copyOf(childStore, true).methods['forks.followParent']();
  assert.deepEqual(kept, { following: true, imported: 1, refused: 0 });
  await child.app.sync();
  assert.deepEqual(child.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'owner, once more']);
  assert.deepEqual(await copyOf(childStore, true).methods['forks.followParent'](), { following: true, imported: 0, refused: 0 });

  // The reader asks for one log and verifies it: an id the page does not hold is refused
  await assert.rejects(openPublicLog(BASE, '0'.repeat(64), { fetch: anyone }));
  const reader = await openPublicLog(BASE, parent.app.logId, { fetch: anyone });
  assert.equal(reader.app.isMember(), false);
  assert.equal((await reader.familyFacts({})).facts.length, 4, 'Every family command of the parent, verified');
  await reader.close();

  // Another device of the copy has no place in the parent: it does not follow
  assert.equal((await copyOf(new MemoryBytesStore()).methods['forks.followParent']()).following, false);
  // A page that is not a following copy refuses
  await assert.rejects(Promise.resolve().then(() => forkExtensions(parent.app, { store: new MemoryBytesStore() }).methods['forks.followParent']()), { code: 'PAGE_FORK_NOT_FOLLOWING' });
  await guest.app.close();
  await child.app.close();
  await parent.app.close();
});

test('private releases: the owner seals the app as the page group\'s content; members open it, a declared group\'s release stays with its members', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const ext = privateReleaseExtensions(owner.app);
  assert.deepEqual(ext.methods['privatePub.meta'](), { privateLog: true, paranoid: false, hasPublicShell: false });
  const text = value => new TextEncoder().encode(value);
  const big = new Uint8Array(700 * 1024).fill(7);
  const app = [
    { path: 'app.html', bytes: text('<main id="secret">SECRET_UI_MARKER</main>') },
    { path: 'app.mjs', bytes: text('export const marker = "SECRET_UI_MARKER";') },
    { path: 'style.css', bytes: text('main{color:red}') },
    { path: 'large.bin', bytes: big },
  ];
  const published = await ext.methods['privatePub.publish']({ files: app, entry: 'app.mjs', css: ['style.css'], params: { title: 'PARAM_MARKER_93' } });
  assert.equal(published.group, 'default');
  assert.equal(published.revision, 1);
  // The release's identity names no content: the tree node (its entries are the private paths) is never stored
  assert.match(published.treeRoot, /^tree:sha256-[0-9a-f]{64}$/u);
  // Publishing the same files again changes nothing
  assert.equal((await ext.methods['privatePub.publish']({ files: app, entry: 'app.mjs', css: ['style.css'], params: { title: 'PARAM_MARKER_93' } })).unchanged, true);
  // The host holds ciphertext only: no file, path or param of the release in anything it stores
  assert.ok(owner.app.session.authority.latest().registers.bindings.has(releasesTopic('app')));
  assert.ok(host.serviceStore.seen.size > 0);
  for (const plain of ['SECRET_UI_MARKER', 'style.css', 'large.bin', 'main{color:red}', 'PARAM_MARKER_93']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  assert.equal(await host.serviceStore.names(published.treeRoot.slice('tree:sha256-'.length)), false, 'the host holds no tree node of the release');
  // The releases program refuses a record that spells its identity as a content reference
  const spelled = { ...owner.app.topic(releasesTopic('app')).branches.main.current, treeRoot: `cas:sha256-${published.treeRoot.slice('tree:sha256-'.length)}` };
  const refused = await (await owner.app.write(releasesTopic('app'), 'publish', { command: 'publish', branch: 'spelled', release: spelled })).finalized();
  assert.equal(refused.outcome, 'rejected');
  assert.equal(refused.rejectionCode, 'private_release_invalid');
  // A guest account's device (a writer in the page group) lists and opens the release
  const guest = await open('acct:guest');
  await owner.app.sync();
  await guest.app.sync();
  const guestExt = privateReleaseExtensions(guest.app);
  const listed = guestExt.methods['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  const record = listed.default.branches.main.current;
  assert.equal(record.treeRoot, published.treeRoot);
  const opened = await guestExt.methods['privatePub.open']({ release: record });
  assert.deepEqual(opened.files.map(f => f.path).sort(), ['app.html', 'app.mjs', 'style.css']);
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes), '<main id="secret">SECRET_UI_MARKER</main>');
  assert.deepEqual(opened.lazy.map(f => f.path), ['large.bin']);
  assert.deepEqual(opened.params, { title: 'PARAM_MARKER_93' });
  const lazy = await guestExt.methods['privatePub.readFile']({ release: record, path: 'large.bin' });
  assert.equal(lazy.bytes.byteLength, big.byteLength);
  // A reader cannot open a forged or malformed release, nor publish
  // A record the device does not hold must still rebuild its treeRoot from its files
  await assert.rejects(guestExt.methods['privatePub.open']({ release: { ...record, treeRoot: `tree:sha256-${'0'.repeat(64)}` } }), { code: 'private_release_tree_mismatch' });
  await assert.rejects(guestExt.methods['privatePub.open']({ release: { treeRoot: 'x', files: [] } }), { code: 'private_release_unknown' });
  await assert.rejects(guestExt.methods['privatePub.publish']({ files: app, entry: 'app.mjs' }), { code: 'private_release_bind_required' });
  // A confidential branch for the owner-only group: the guest never sees it
  const secret = await ext.methods['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('ONLY_THE_OWNER') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  assert.equal(secret.group, owner.app.groupOfTopic('journal'));
  for (const plain of ['ONLY_THE_OWNER', 'supervisor']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  await owner.app.sync();
  await guest.app.sync();
  assert.deepEqual(Object.keys(ext.methods['privatePub.list']().publicationsByGroup).sort(), ['default', secret.group].sort());
  assert.deepEqual(Object.keys(guestExt.methods['privatePub.list']().publicationsByGroup), ['default']);
  // A second device of the owner opens both
  const again = await open('acct:owner');
  await owner.app.sync();
  await again.app.sync();
  const both = privateReleaseExtensions(again.app).methods['privatePub.list']().publicationsByGroup;
  const supervisor = both[secret.group].branches.supervisor.current;
  const read = await privateReleaseExtensions(again.app).methods['privatePub.open']({ release: supervisor });
  assert.equal(new TextDecoder().decode(read.files[0].bytes), 'ONLY_THE_OWNER');
  for (const s of [again, guest, owner]) await s.app.close();
});

test('declared groups: placing source in a declared group keeps it out of app and private from guests', { timeout: 60_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/settings': imports['app/notes'] };
  const groupTopics = { ...topics, settings: { module: 'app/settings', initialState: [] } };
  const groups = { owner: { members: ['owner'], topics: ['settings', 'source'] } };
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const appDomain = owner.app.genesis.domains.find(d => d.domain === 'app');
  const ownerDomain = owner.app.genesis.domains.find(d => d.domain === 'g-owner');
  assert.equal(appDomain.topics.includes('source'), false, 'source is not duplicated in default app domain');
  assert.equal(ownerDomain.topics.includes('source'), true, 'source lives exclusively in g-owner');
  assert.equal(owner.app.groupOfTopic('source'), owner.app.groupOfTopic('settings'));
  assert.notEqual(owner.app.groupOfTopic('source'), owner.app.groupOfTopic('notes'));
  await owner.app.close();
});

test('a copy of a private page carries its app and programs: a Worker that names no topics creates the copy with the parent\'s, and publishes its release as its own', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host, store, extra = {}) => openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parent = await open(pageHost(), new MemoryBytesStore());
  const text = value => new TextEncoder().encode(value);
  const big = new Uint8Array(700 * 1024).fill(9); // opened on demand, past the eager size
  const files = [{ path: 'app.html', bytes: text('<main>COPIED_APP_MARKER</main>'), type: 'text/html' }, { path: 'large.bin', bytes: big }];
  const parentExt = privateReleaseExtensions(parent.app).methods;
  await parentExt['privatePub.publish']({ files, entry: 'app.html', params: { title: 'Copied' } });
  await parentExt['privatePub.publish']({ files: files.slice(0, 1), entry: 'app.html', branch: 'draft' });
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept with the app' } })).finalized();
  const parentBinding = parent.app.session.authority.latest().registers.bindings.get('notes');
  const parentContent = parentExt['privatePub.list']().publicationsByGroup.default.branches.main.current.files[0].content;

  const forks = forkExtensions(parent.app).methods;
  for (const starter of ['state', 'clean']) {
    const childStore = new MemoryBytesStore();
    const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
    const request = { requestId: `page-fork-release-${starter}`, publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter, mode: 'closed' };
    const { sealed, skipped } = await forks['page.branch.prepare'](request);
    assert.deepEqual(skipped, []);
    const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
    assert.deepEqual(seed.releases.map(r => r.branch), ['draft', 'main']);
    assert.deepEqual(Object.keys(seed.layout.topics), ['notes']);
    // The generic Worker of a private release names no topics or imports of its own
    const childHost = pageHost();
    const child = await open(childHost, childStore, { imports: undefined, topics: undefined, forkSeed: async () => seed });
    assert.equal(child.created, true);
    const binding = child.app.session.authority.latest().registers.bindings.get('notes');
    assert.equal(binding.module, parentBinding.module, `${starter}: the copy runs the parent's program`);
    assert.deepEqual(child.app.topic('notes').map(n => n.text), starter === 'state' ? ['kept with the app'] : []);
    await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'only in the copy' } })).finalized();
    assert.deepEqual(child.app.topic('notes').map(n => n.text), starter === 'state' ? ['kept with the app', 'only in the copy'] : ['only in the copy']);
    // The copy's release is its own content, under its own keys: it opens with the same bytes
    const childExt = privateReleaseExtensions(child.app).methods;
    const listed = childExt['privatePub.list']().publicationsByGroup.default.branches;
    assert.deepEqual(Object.keys(listed).sort(), ['draft', 'main']);
    assert.notEqual(listed.main.current.files[0].content.applicationId, parentContent.applicationId);
    // A private copy keeps its app encrypted: its host holds ciphertext only
    assert.ok(listed.main.current.files.every(f => f.content.profile === 'authored-content-v1'));
    assert.equal(await childHost.serviceStore.holds('COPIED_APP_MARKER'), false);
    const opened = await childExt['privatePub.open']({ release: listed.main.current });
    assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes), '<main>COPIED_APP_MARKER</main>');
    assert.deepEqual(opened.params, { title: 'Copied' });
    const large = await childExt['privatePub.readFile']({ release: listed.main.current, path: 'large.bin' });
    assert.deepEqual(large.bytes, big);
    // Reopened on the same device, the copy opens its log and binds nothing again
    await child.app.close();
    const again = await open(childHost, childStore, { imports: undefined, topics: undefined });
    assert.equal(again.created, false);
    assert.deepEqual(again.app.topic('notes').map(n => n.text), starter === 'state' ? ['kept with the app', 'only in the copy'] : ['only in the copy']);
    await again.app.close();
  }
  await parent.app.close();
});

test('a public copy of a private page publishes its app as public content a signed-out visitor opens; the parent\'s key group data and app stay out of it', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const parentHost = pageHost();
  const parent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: parentHost.fetchAs('acct:owner') });
  const text = value => new TextEncoder().encode(value);
  const parentExt = privateReleaseExtensions(parent.app).methods;
  await parentExt['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<main>PUBLIC_COPY_APP</main>'), type: 'text/html' }], entry: 'app.html', params: { title: 'Field' } });
  const groupRelease = await parentExt['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('GROUP_APP_SECRET') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept in the public copy' } })).finalized();
  await (await parent.app.write('journal', 'add', { command: 'add', arguments: { text: 'JOURNAL_SECRET' } })).finalized();

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-public-copy', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed', publicRead: true };
  const { sealed, skipped } = await forkExtensions(parent.app).methods['page.branch.prepare'](request);
  const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
  // What stays encrypted: the key group's topic and its releases never enter the copy
  const groupReleases = Object.keys(Object.fromEntries(parent.app.session.authority.latest().registers.bindings)).find(t => t.startsWith('tendriller.releases.'));
  assert.deepEqual(skipped.sort(), ['journal', groupReleases].sort());
  assert.deepEqual(Object.keys(seed.layout.topics), ['notes']);
  assert.deepEqual(seed.releases.map(r => r.branch), ['main']);
  for (const secret of ['JOURNAL_SECRET', 'GROUP_APP_SECRET', groupRelease.treeRoot]) assert.equal(encodeLogWire(seed).includes(secret), false, secret);

  // The copy is a public page served by the generic Worker: no topics of its own
  const childHost = pageHost();
  const child = await openLogPage({ base: BASE, store: childStore, privateLog: false, fetch: childHost.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, forkSeed: async () => seed });
  assert.equal(child.created, true);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['kept in the public copy']);
  const release = privateReleaseExtensions(child.app).methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  assert.ok(release.files.every(f => f.content.profile === 'chronolog-blob-v2' && f.content.visibility === 'public'));
  assert.equal(await childHost.serviceStore.holds('PUBLIC_COPY_APP'), true, 'the public app is unencrypted');
  for (const secret of ['JOURNAL_SECRET', 'GROUP_APP_SECRET']) assert.equal(await childHost.serviceStore.holds(secret), false, secret);
  // Listed as a public fork, the copy is open to readers: its host serves it to anyone
  assert.equal((await admissionExtensions(child.app).methods['admission.access']()).access, 'read');
  await child.app.sync();

  // A signed-out visitor opens the copy's app and its notes, as the generic shell does
  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), privateLog: false, fetch: childHost.fetchAs(null), builtins, syncIntervalMs: 0 });
  assert.equal(visitor.app.isMember(), false);
  const visitorExt = privateReleaseExtensions(visitor.app).methods;
  const listed = visitorExt['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  const opened = await visitorExt['privatePub.open']({ release: listed.default.branches.main.current });
  assert.equal(new TextDecoder().decode(opened.files[0].bytes), '<main>PUBLIC_COPY_APP</main>');
  assert.deepEqual(opened.params, { title: 'Field' });
  assert.deepEqual(visitor.app.topic('notes').map(n => n.text), ['kept in the public copy']);
  await assert.rejects(visitorExt['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('x') }], entry: 'app.html' }), { code: 'private_release_bind_required' });
  for (const s of [visitor, child, parent]) await s.app.close();
});

test('a private page rolls back to an earlier private release through the owner extensions, keeping its bytes', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const ext = privateReleaseExtensions(owner.app);
  const session = { extensions: { call: async (name, args) => ext.methods[name](...args) } };
  const text = value => new TextEncoder().encode(value);
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>First</title>'), type: 'text/html' }], entry: 'app.html' });
  const original = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>Second</title>'), type: 'text/html' }], entry: 'app.html' });
  const restored = await rollbackToRelease(session, original, { encrypted: true });
  assert.equal(restored.rolledBack, true);
  assert.equal(restored.revision, 3);
  assert.equal(restored.treeRoot, original.treeRoot);
  const current = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  const opened = await ext.methods['privatePub.open']({ release: current });
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes), '<title>First</title>');
  await owner.app.close();
});

test('branch rules on the log: an administrator restricts a branch to an invite and routes it there in one fact; a writer cannot', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const ext = branchExtensions(owner.app);
  const inviteId = 'a'.repeat(64);
  const routed = await ext.methods['branches.inviteRoute']({ branch: 'supervisor', inviteId, restricted: true, hidden: true });
  assert.deepEqual(routed, { branch: 'supervisor', readLinkToken: `invite:${inviteId}`, restricted: true, hidden: true });
  const listed = await ext.methods['branches.list']();
  assert.equal(listed.defaultBranch, 'main');
  assert.deepEqual(listed.routes, { [`invite:${inviteId}`]: 'supervisor' });
  assert.deepEqual(listed.branches, [{ name: 'supervisor', policy: { read: { mode: 'restricted', links: [`invite:${inviteId}`], hidden: true } } }]);
  // A second invite adds to the readers; the default route and a policy's removal
  await ext.methods['branches.inviteRoute']({ branch: 'supervisor', inviteId: 'b'.repeat(64), restricted: true });
  assert.deepEqual((await ext.methods['branches.list']()).branches[0].policy.read.links, [`invite:${inviteId}`, `invite:${'b'.repeat(64)}`]);
  await ext.methods['branches.route']('default', 'supervisor');
  assert.equal((await ext.methods['branches.list']()).defaultBranch, 'supervisor');
  await assert.rejects(ext.methods['branches.setPolicy']('eng', { kind: 'shared', write: { mode: 'restricted' }, read: { mode: 'all' } }), { code: 'branch_write_policy_unported' });
  await assert.rejects(ext.methods['branches.route']('nobody', 'eng'), { code: 'route_key_invalid' });
  // A writer reads the rules and cannot change them
  const guest = await open('acct:guest');
  await guest.app.sync();
  const guestExt = branchExtensions(guest.app);
  assert.equal((await guestExt.methods['branches.list']()).branches[0].name, 'supervisor');
  await assert.rejects(guestExt.methods['branches.setPolicy']('supervisor', null), { code: 'branch_admin_required' });
  await ext.methods['branches.setPolicy']('supervisor', null);
  assert.deepEqual((await ext.methods['branches.list']()).branches, []);
  for (const s of [owner, guest]) await s.app.close();
});

test('page access: the owner opens a public page to readers, to signed-in guests, to anyone, and closes it again; a private page refuses', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const access = admissionExtensions(page.app).methods['admission.access'];
  assert.equal((await access(null)).access, 'private');
  for (const [level, openRoles, defaultJoinRole, guests] of [['read', ['reader'], 'reader', null], ['write', ['reader'], 'reader', 'signed-in'], ['write-anonymous', ['reader'], 'reader', 'anyone'], ['private', [], 'writer', null]]) {
    const set = await access(level);
    assert.equal(set.access, level);
    assert.deepEqual([...set.openRoles].sort(), openRoles);
    assert.equal(set.defaultJoinRole, defaultJoinRole);
    assert.equal(set.guests?.who ?? null, guests);
    assert.equal(set.state.access, level);
  }
  // Setting the level the log already reads writes nothing
  const before = page.app.session.watermarkOf('authority').count;
  await access('private');
  assert.equal(page.app.session.watermarkOf('authority').count, before);
  await assert.rejects(access('everyone'), { code: 'ACCESS_INPUT_INVALID' });
  await page.app.close();

  const privateHost = pageHost();
  const secret = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, fetch: privateHost.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await assert.rejects(admissionExtensions(secret.app).methods['admission.access']('read'), { code: 'ACCESS_PRIVATE_LOG' });
  assert.equal((await admissionExtensions(secret.app).methods['admission.access']('private')).access, 'private');
  await secret.app.close();
});

test('a public page is another page\'s upstream: its release is read from its page log without signing in, its files checked by hash', { timeout: 180_000 }, async () => {
  const { fetchUpstreamDescriptor, normalizeUpstreamSpec } = await import('../../session/upstream.mjs');
  const { preparePublication, releaseFileRecord } = await import('../../session/publication.mjs');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const prepared = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><p>v1') }, { path: 'app.mjs', bytes: new TextEncoder().encode('export {}') }]);
  await page.app.publishRelease({ branch: 'main', treeRoot: prepared.treeRoot, entry: 'index.html', files: releaseFileRecord(prepared.files) });
  const anyone = host.fetchAs(null);
  const spec = normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main' });
  const remote = await fetchUpstreamDescriptor(spec, { fetcher: anyone });
  assert.equal(remote.kind, 'tendril');
  assert.equal(remote.verified, true);
  assert.deepEqual(remote.files.map(f => [f.path, f.hash]), prepared.files.map(f => [f.path, f.hash]).sort());
  assert.equal(remote.files.find(f => f.path === 'index.html').url, `${BASE}index.html`);
  // A branch the page never released, and a signer the follower does not trust, are refused
  await assert.rejects(fetchUpstreamDescriptor(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'beta' }), { fetcher: anyone }), { code: 'UPSTREAM_RELEASE_MISSING' });
  await assert.rejects(fetchUpstreamDescriptor(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main', trustedSigners: ['b'.repeat(64)] }), { fetcher: anyone }), { code: 'UPSTREAM_SIGNER_UNTRUSTED' });
  await page.app.close();
});

test('a public page\'s Git source is read without signing in (git clone tendril::https://…); writes are refused', { timeout: 180_000 }, async () => {
  const { openPublicSource } = await import('../../session/log-public-source.mjs');
  const { createSourceRepo } = await import('../../contract/source.mjs');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const opened = await openPublicSource(BASE, { fetch: host.fetchAs(null), builtins });
  assert.equal(opened.logId, page.app.logId);
  const meta = await opened.session.extensions.call('source.meta');
  assert.equal(meta.privateLog, false);
  assert.equal(meta.canPush, false);
  const repo = createSourceRepo(opened.session);
  assert.equal((await repo.summary()).defaultBranch, 'main');
  await assert.rejects(opened.session.extensions.call('source.init'), { code: 'PUBLIC_SOURCE_READ_ONLY' });
  await assert.rejects(opened.session.content.put(new Uint8Array(1)), { code: 'PUBLIC_SOURCE_READ_ONLY' });
  await opened.close();
  await page.app.close();
});

test('a signed-in visitor of a write page writes as a guest under its account without joining; limits, bans and withdrawals hold', { timeout: 180_000 }, async () => {
  const guestImports = { 'app/book': `export default {
    reduce(state, tx) {
      const entries = Array.isArray(state) ? state : [];
      return { ok: true, state: [...entries, { text: String(tx.payload.text), by: tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone') }] };
    },
    query(state) { return state; },
  };` };
  const guestTopics = { book: { module: 'app/book', initialState: [] } };
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const admission = admissionExtensions(owner.app).methods;
  await admission['admission.access']('write');
  await new Promise(r => setTimeout(r, 2));
  await admission['admission.guests']({ limits: { perAccount: 2 } });

  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:visitor'), builtins, syncIntervalMs: 0 });
  assert.equal(visitor.joined, false);
  assert.equal(visitor.app.isMember(), false);
  const firstWrite = await (await visitor.app.write('book', 'sign', { text: 'hello' })).finalized();
  assert.equal(firstWrite.outcome, 'accepted', firstWrite.rejectionCode);
  await owner.app.sync();
  assert.deepEqual(await owner.app.query('book', null), [{ text: 'hello', by: 'acct:visitor' }]);
  // No device record for the visitor on the log
  assert.equal((await owner.app.members()).some(m => m.principalHex === visitor.identity.publicKeyHex), false);
  // Past the account's limit the service refuses it
  await (await visitor.app.write('book', 'sign', { text: 'two' })).finalized();
  await visitor.app.write('book', 'sign', { text: 'three' });
  await visitor.app.sync();
  await owner.app.sync();
  assert.equal((await owner.app.query('book', null)).length, 2);

  // Banned: the account writes no more; withdrawn: its entries never happened
  await admission['admission.ban']({ subject: 'account:acct:visitor' });
  assert.deepEqual((await admission['admission.ban'](null)).banned, ['account:acct:visitor']);
  const withdrawn = await admission['admission.withdraw']({ by: 'account:acct:visitor' });
  assert.equal(withdrawn.withdrawn, 2);
  assert.deepEqual(await owner.app.query('book', null), []);
  assert.equal((await admission['admission.withdraw']({ by: 'account:acct:visitor' })).withdrawn, 0);
  // How much history the service keeps: auto by default, all on request
  assert.deepEqual((await admission['admission.history'](null)).history, { keep: 'auto', minAgeDays: 30, minEntries: 10_000 });
  assert.deepEqual((await admission['admission.history']({ keep: 'auto', minAgeDays: 7 })).history, { keep: 'auto', minAgeDays: 7, minEntries: 10_000 });
  assert.deepEqual((await admission['admission.history']('all')).history.keep, 'all');
  await assert.rejects(admission['admission.history']({ keep: 'auto', minEntries: 10 }), /HISTORY_INPUT_INVALID|minEntries/u);
  await Promise.all([visitor.app.close(), owner.app.close()]);
});
