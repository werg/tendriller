// Page copies, private releases, branch rules and public reading on the page log, against the
// in-process page host (helpers/log-page-host.ts).
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContentAddressedStore, MemoryBytesStore, createLogIdentity, createBuiltinRuntime, encodeLogWire } from '@chronolog/peer-session/log-service';
import { bytesToHex, domainLabel } from '@chronolog/peer-session';
import { registersOf } from '../../session/log-grants.ts';
import { groupPolicyOf } from '../../session/log-groups.ts';
import { deviceLogIdentity } from '../../session/log-page.ts';
import { forkExtensions, openForkSeed, type FamilyPlace, type ForkPrepareRequest } from '../../session/log-forks.ts';
import { openPublicLog } from '../../session/log-public-reader.ts';
import { admissionExtensions, type AccessLevel } from '../../session/log-admission.ts';
import { initialReleaseBindings, privateReleaseExtensions, releasesTopic, type OpenedPrivateRelease, type PrivateRelease } from '../../contract/private-publication.ts';
import { branchExtensions } from '../../session/publication.ts';
import { rollbackToRelease } from '../../session/upstream.ts';
import type { PageSession } from '../../session/page-session.ts';
import { BASE, RecordingStore, imports, openLogPage, pageHost, topics, handKeys, type TestPage } from './helpers/log-page-host.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

type OpenOptions = Parameters<typeof openLogPage>[0];
type PageHostInstance = ReturnType<typeof pageHost>;
type NoteItem = { text: string; by?: string };
type FamilyImportResult = { factId?: string; ok: boolean; code?: string; known?: boolean };
type FamilyFactItem = { factId: string; fact: unknown };
type WrittenEntry = [string, Uint8Array | null];

/** Every command the device holds is final or refused: its host has closed their windows. */
const windowsClosed = (app: TestPage['app']): Promise<unknown[]> =>
  Promise.all(['authority', ...app.session.domains.map((d: { domain: string }) => d.domain)].map((domain: string) => app.whenFinal(domain)));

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
  const open = (host: PageHostInstance, store: MemoryBytesStore, extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports: forkImports, topics: forkTopics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept in the copy' } })).finalized();
  for (const name of ['first', 'second']) await (await parent.app.write('table', 'add', { command: 'add', arguments: { name } })).finalized();
  const forks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-test-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed' };
  // A private page's copy cannot follow it
  await assert.rejects(forks['page.branch.prepare']({ ...request, mode: 'open', starter: 'follow' }), { code: 'PAGE_FORK_FOLLOW_PRIVATE' });
  const { sealed } = present(await forks['page.branch.prepare'](request));
  const other = createLogIdentity();
  await assert.rejects(openForkSeed(sealed, other, `${request.requestId}/${target.publicKeyHex}`), 'only the target device opens the copy');

  const child = await open(childHost, childStore, { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  assert.equal(child.created, true);
  assert.notEqual(child.app.logId, parent.app.logId);
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept in the copy']);
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second']);
  assert.equal(child.app.topic('table').label, 'items');
  // The app's own programs run on: the copy goes on independently of its parent
  await (await child.app.write('table', 'add', { command: 'add', arguments: { name: 'only in the copy' } })).finalized();
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual(await parent.app.query('table', {}), ['first', 'second']);

  // Another device of the account replays the copy's log to the same data
  const phone = await open(childHost, new MemoryBytesStore());
  assert.equal(phone.joined, true);
  await handKeys(child); // seals the copy's keys to the new device
  await phone.app.caughtUp();
  assert.deepEqual(await phone.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual((phone.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept in the copy']);
  await phone.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a copy of a public page follows its parent and merges back with the original signed commands; each page decides by its own rules', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host: PageHostInstance, store: MemoryBytesStore, account: string | null = 'acct:owner', extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const parentForks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-follow-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'open' };
  const { sealed } = present(await parentForks['page.branch.prepare'](request));
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  const childForks = forkExtensions(child.app).methods;
  const lineage = childForks['forks.describe']();
  assert.equal(lineage.parentLogId, parent.app.logId);
  assert.equal(lineage.familyRootLogId, parent.app.logId);
  assert.equal(lineage.canFollow, true);
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['before the copy']);

  // Where the parent stood when copied: following takes only what comes after
  const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
  const follow = async (
    from: TestPage,
    to: TestPage,
    after: FamilyPlace,
    options: { admitAuthors?: boolean } = {},
  ): Promise<{ results: FamilyImportResult[]; next: FamilyPlace }> => {
    const page = await forkExtensions(from.app).methods['forks.familyFacts']({ after });
    const { results } = await forkExtensions(to.app).methods['forks.importFamily']({ facts: page.facts.map(f => f.fact), ...options }) as { results: FamilyImportResult[] };
    await to.app.sync();
    return { results, next: page.next };
  };
  assert.deepEqual((await follow(parent, child, seed.familyPlace)).results, [], 'Nothing new since the copy');
  // The parent offers only final commands, a whole window old, so the copy takes them only while
  // its host has signed nothing past their windows. Its open's own commands close their windows
  // first: otherwise that closing (due just before the parent's next write's window ends) could
  // land past it and refuse the write as late (the next test)
  await windowsClosed(child.app);

  // The parent's owner and a guest writer go on; the copy follows. Only authors the copy lets
  // write get in, unless its owner admits the parent's writers it follows (--keep-parent-writers)
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, later' } })).finalized();
  const guest = await open(parentHost, new MemoryBytesStore(), 'acct:guest');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest, later' } })).finalized();
  await parent.app.sync();
  // Neither device writes on the copy (each page has its own device keys): the copy refuses both
  const first = await follow(parent, child, seed.familyPlace);
  assert.deepEqual(first.results.map(r => [r.ok, r.code]), [[false, 'UNAUTHORIZED'], [false, 'UNAUTHORIZED']]);
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['before the copy']);
  const again = await follow(parent, child, seed.familyPlace, { admitAuthors: true });
  assert.deepEqual(again.results.map(r => [r.ok, Boolean(r.known)]), [[true, false], [true, false]], JSON.stringify(again.results));
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text).sort(), ['before the copy', 'guest, later', 'owner, later']);
  // The imported commands are the authors' own: each import carries the parent's signed command,
  // one fact id on both pages (history() lists provisional commands too, before the copy anchors them)
  const ids = async (app: TestPage['app']): Promise<Set<string>> => {
    const history = await app.history({ limit: 500 }) as { commands: { factId: string; imported?: { factId?: string } }[] };
    return new Set(history.commands.map(c => c.imported?.factId ?? c.factId));
  };
  const later = (parent.app.familyFacts(seed.familyPlace).facts as FamilyFactItem[]).map(f => f.factId);
  assert.equal(later.length, 2);
  const childIds = await ids(child.app);
  for (const id of later) assert.ok(childIds.has(id), id);
  assert.deepEqual((await follow(parent, child, again.next)).results, []);

  // Merging back: the copy's own later work enters the parent with its signature; its seed never does
  await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'made in the copy' } })).finalized();
  // The copy's device is no writer of the parent: the parent refuses its work until its owner admits it
  const refusedMerge = await follow(child, parent, {});
  assert.ok(refusedMerge.results.some(r => !r.ok && r.code === 'UNAUTHORIZED'));
  assert.ok(!(parent.app.topic('notes') as NoteItem[]).some(n => n.text === 'made in the copy'));
  // Its owner admits the copy's writer where its facts are authored (an admission dated now would
  // not cover work authored before it), within the log's backdating window
  const merged = await follow(child, parent, {}, { admitAuthors: true });
  assert.ok(merged.results.some(r => r.ok && !r.known));
  assert.ok(merged.results.every(r => r.ok), JSON.stringify(merged.results));
  assert.deepEqual((parent.app.topic('notes') as NoteItem[]).map(n => n.text).sort(), ['before the copy', 'guest, later', 'made in the copy', 'owner, later']);

  // A reader of the parent cannot import into it
  await assert.rejects(Promise.resolve().then(() => forkExtensions(guest.app).methods['forks.importFamily']({ facts: [], admitAuthors: true })), { code: 'PAGE_FORK_ADMIT_REQUIRED' });
  await guest.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a copy that closed a window past its parent\'s write still keeps that write when it follows, once, after reopening too', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host: PageHostInstance, store: MemoryBytesStore, extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-follow-late', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'open' };
  const { sealed, familyPlace } = present(await forkExtensions(parent.app).methods['page.branch.prepare'](request));
  const child = await open(childHost, childStore, { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });

  // The parent writes, then the copy: the copy's host closes its write's window past the parent's
  const parentWrite = await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'parent, first' } });
  const copyWrite = await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'copy, after' } });
  await Promise.all([parentWrite.finalized(), copyWrite.finalized()]);
  const page = await forkExtensions(parent.app).methods['forks.familyFacts']({ after: familyPlace });
  assert.equal(page.facts.length, 1);
  const importing = () => forkExtensions(child.app).methods['forks.importFamily']({ facts: page.facts.map(f => f.fact), admitAuthors: true }) as Promise<{ results: FamilyImportResult[] }>;
  // The copy takes it in as an import dated now: its closed window cannot refuse it
  const { results } = await importing();
  assert.deepEqual(results.map(r => [r.factId, r.ok, r.known === true]), [[page.facts[0].factId, true, false]], JSON.stringify(results));
  await child.app.sync();
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text).sort(), ['copy, after', 'parent, first']);
  // Importing it again is known and folds nothing twice
  assert.deepEqual((await importing()).results.map(r => [r.ok, r.known === true]), [[true, true]]);
  await child.app.sync();
  assert.equal((child.app.topic('notes') as NoteItem[]).length, 2);
  // A reopened copy holds the same notes
  await child.app.close();
  const reopened = await open(childHost, childStore);
  await reopened.app.sync();
  assert.deepEqual((reopened.app.topic('notes') as NoteItem[]).map(n => n.text).sort(), ['copy, after', 'parent, first']);
  await reopened.app.close();
  assert.deepEqual((parent.app.topic('notes') as NoteItem[]).map(n => n.text), ['parent, first']);
  await parent.app.close();
});

test('a browser copy of a public page follows it from the parent\'s page log, read without signing in', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host: PageHostInstance, store: MemoryBytesStore, account: string | null = 'acct:owner', extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-browser-follow', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'follow', mode: 'open' };
  const { sealed } = present(await forkExtensions(parent.app).methods['page.branch.prepare'](request));
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  // The copy reads the parent's page log as anyone may on a public page: no account, no cookie
  const handoff = { requestId: request.requestId, mode: 'open' as const, starter: 'follow' as const, parentLogId: parent.app.logId, parentUrl: BASE, keepParentWriters: false, sourceOrigin: new URL(BASE).origin, label: 'copy', lifetime: 'ad_hoc' as const };
  const anyone = parentHost.fetchAs(null);
  const reads: (RequestCredentials | undefined)[] = [];
  const fetchParent: typeof fetch = (input, init) => { reads.push(init?.credentials); return anyone(input, init); };
  const copyOf = (store: MemoryBytesStore, keepParentWriters = false) => forkExtensions(child.app, { store, fetch: fetchParent,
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
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['before the copy']);
  assert.ok(reads.length > 0 && reads.every(c => c === 'omit'), 'The parent is read without credentials');

  // A copy that keeps the parent's writers admits them as their commands arrive
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, once more' } })).finalized();
  const kept = await copyOf(childStore, true).methods['forks.followParent']();
  assert.deepEqual(kept, { following: true, imported: 1, refused: 0 });
  await child.app.sync();
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text).sort(), ['before the copy', 'owner, once more']);
  assert.deepEqual(await copyOf(childStore, true).methods['forks.followParent'](), { following: true, imported: 0, refused: 0 });

  // The reader asks for one log and verifies it: an id the page does not hold is refused
  await assert.rejects(openPublicLog(BASE, '0'.repeat(64), { fetch: anyone }));
  // A host that stops answering after the genesis is not a page with nothing in it
  let answered = 0;
  const gone: typeof fetch = async (input, init) => {
    if (answered++ > 0) throw new TypeError('fetch failed');
    return anyone(input, init);
  };
  await assert.rejects(openPublicLog(BASE, parent.app.logId, { fetch: gone }), { code: 'PUBLIC_LOG_UNREAD' });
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

test('a new page that bound its releases topic with its own topics publishes its app in one write, which carries its files', { timeout: 180_000 }, async t => {
  const host = pageHost(), owned = host.fetchAs('acct:owner');
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = (url, init) => {
    calls.push(new URL(url instanceof Request ? url.url : url).pathname.split('/').at(-1) ?? '');
    return owned(url, init);
  };
  const { app, background } = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins: createBuiltinRuntime(), syncIntervalMs: 0, fetch });
  t.after(() => app.close());
  await background;
  const bindings = await initialReleaseBindings(app);
  assert.deepEqual(bindings.map(b => b.topic), [releasesTopic('/')]);
  assert.ok((await app.session.bindTopics(bindings)).every((res: { ok: boolean }) => res.ok));
  assert.deepEqual(await initialReleaseBindings(app), [], 'nothing to bind once it is');
  const publish = privateReleaseExtensions(app).methods['privatePub.publish'];
  const files = Array.from({ length: 9 }, (_, i) => ({ path: `part-${i}.mjs`, bytes: new TextEncoder().encode(`export default ${i};`) }));
  calls.length = 0;
  const published = await publish({ files, entry: 'part-0.mjs' });
  assert.equal(published.revision, 1);
  assert.deepEqual(calls.filter(method => method === 'putContent' || method.startsWith('submit')), ['submitEntries'], calls.join(' '));
  assert.equal(app.content.unpublished, 0);
  const opened = await privateReleaseExtensions(app).methods['privatePub.open']({ release: app.topic(releasesTopic('/')).branches.main.current }) as OpenedPrivateRelease;
  assert.deepEqual(opened.files.map(f => new TextDecoder().decode(f.bytes)).sort(), files.map(f => new TextDecoder().decode(f.bytes)));
});

test('private releases: the owner seals the app as the page group\'s content; members open it, a declared group\'s release stays with its members', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false } };
  const open = (account: string | null): Promise<TestPage> =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const ext = privateReleaseExtensions(owner.app);
  assert.deepEqual(ext.methods['privatePub.meta'](), { privateLog: true, paranoid: false, hasPublicShell: false });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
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
  assert.ok(owner.app.session.authority.latest().registers.bindings.has(releasesTopic('/')));
  assert.ok(host.serviceStore.seen.size > 0);
  for (const plain of ['SECRET_UI_MARKER', 'style.css', 'large.bin', 'main{color:red}', 'PARAM_MARKER_93']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  assert.equal(await host.serviceStore.names(published.treeRoot.slice('tree:sha256-'.length)), false, 'the host holds no tree node of the release');
  // The releases program refuses a record that spells its identity as a content reference
  const spelled = { ...owner.app.topic(releasesTopic('/')).branches.main.current, treeRoot: `cas:sha256-${published.treeRoot.slice('tree:sha256-'.length)}` };
  const refused = await (await owner.app.write(releasesTopic('/'), 'publish', { command: 'publish', branch: 'spelled', release: spelled })).finalized();
  assert.equal(refused.outcome, 'rejected');
  assert.equal(refused.rejectionCode, 'private_release_invalid');
  // A guest account's device (a writer in the page group) lists and opens the release
  const guest = await open('acct:guest');
  await handKeys(owner);
  await guest.app.caughtUp();
  const guestExt = privateReleaseExtensions(guest.app);
  const listed = guestExt.methods['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  const record = listed.default.branches.main.current as PrivateRelease;
  assert.equal(record.treeRoot, published.treeRoot);
  const opened = await guestExt.methods['privatePub.open']({ release: record }) as OpenedPrivateRelease;
  assert.deepEqual(opened.files.map(f => f.path).sort(), ['app.html', 'app.mjs', 'style.css']);
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html')?.bytes), '<main id="secret">SECRET_UI_MARKER</main>');
  assert.deepEqual(opened.lazy.map(f => f.path), ['large.bin']);
  assert.deepEqual(opened.params, { title: 'PARAM_MARKER_93' });
  const lazy = present(await guestExt.methods['privatePub.readFile']({ release: record, path: 'large.bin' }));
  assert.equal(lazy.bytes.byteLength, big.byteLength);
  // A reader cannot open a forged or malformed release, nor publish
  // A record the device does not hold must still rebuild its treeRoot from its files
  await assert.rejects(guestExt.methods['privatePub.open']({ release: { ...record, treeRoot: `tree:sha256-${'0'.repeat(64)}` } }), { code: 'private_release_tree_mismatch' });
  const invalidRelease = { treeRoot: 'x', files: [] } as unknown as PrivateRelease;
  await assert.rejects(guestExt.methods['privatePub.open']({ release: invalidRelease }), { code: 'private_release_unknown' });
  await assert.rejects(guestExt.methods['privatePub.publish']({ files: app, entry: 'app.mjs' }), { code: 'private_release_bind_required' });
  // A confidential branch for the owner-only group: the guest never sees it
  const secret = await ext.methods['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('ONLY_THE_OWNER') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  assert.equal(secret.group, owner.app.groupOfTopic('journal'));
  for (const plain of ['ONLY_THE_OWNER', 'supervisor']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  await handKeys(owner);
  await guest.app.caughtUp();
  assert.deepEqual(Object.keys(ext.methods['privatePub.list']().publicationsByGroup).sort(), ['default', secret.group].sort());
  assert.deepEqual(Object.keys(guestExt.methods['privatePub.list']().publicationsByGroup), ['default']);
  // A second device of the owner opens both
  const again = await open('acct:owner');
  await handKeys(owner);
  await again.app.caughtUp();
  const both = privateReleaseExtensions(again.app).methods['privatePub.list']().publicationsByGroup;
  const supervisor = both[secret.group].branches.supervisor.current;
  const read = await privateReleaseExtensions(again.app).methods['privatePub.open']({ release: supervisor }) as OpenedPrivateRelease;
  assert.equal(new TextDecoder().decode(read.files[0].bytes), 'ONLY_THE_OWNER');
  for (const s of [again, guest, owner]) await s.app.close();
});

test('a copy of a private page carries its sealed app: the forking member seals the release again for the copy\'s keys; a member who cannot read it cannot copy the app', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false } };
  const open = (host: PageHostInstance, account: string | null, store: MemoryBytesStore = new MemoryBytesStore(), extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account), ...extra });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const host = pageHost();
  const owner = await open(host, 'acct:owner');
  const ext = privateReleaseExtensions(owner.app).methods;
  const big = new Uint8Array(700 * 1024).map((_, i) => i % 251);
  const app = [
    { path: 'app.html', bytes: text('<main id="secret">FORKED_APP_MARKER</main>') },
    { path: 'app.mjs', bytes: text('export const marker = "FORKED_APP_MARKER";') },
    { path: 'large.bin', bytes: big },
  ];
  // The page's app is first a release sealed to an owner-only group
  await ext['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('ONLY_THE_OWNER') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'note kept in the copy' } })).finalized();
  const guest = await open(host, 'acct:guest');
  await handKeys(owner);
  await guest.app.caughtUp();
  assert.ok(guest.app.holdsGroup(guest.app.groupOfTopic('notes')));
  assert.equal(guest.app.holdsGroup(guest.app.groupOfTopic('journal')), false);
  const guestForks = forkExtensions(guest.app).methods;
  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-release-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed' };
  // A member who cannot read the page's app cannot copy it with the app, clean or with its data
  await assert.rejects(guestForks['page.branch.prepare'](request), { code: 'PAGE_FORK_RELEASE_UNREADABLE' });
  await assert.rejects(guestForks['page.branch.prepare']({ ...request, starter: 'clean' }), { code: 'PAGE_FORK_RELEASE_UNREADABLE' });
  // The owner seals the app for the whole page group
  const published = await ext['privatePub.publish']({ files: app, entry: 'app.mjs', params: { title: 'FORK_PARAM_MARKER' } });
  await handKeys(owner);
  await guest.app.caughtUp();

  // The member copies the page with the app it opens; the owner-only group's release stays behind
  const { sealed, skipped } = present(await guestForks['page.branch.prepare']({ ...request, requestId: 'page-fork-release-2' }));
  assert.ok(skipped.includes(releasesTopic('journal')), 'the release the member cannot read is not carried');
  const childHost = pageHost({ owner: 'acct:guest' });
  // The copy opens in the page's generic shell, which knows no topics, programs or groups: the
  // copy's genesis and programs come from the parent's log, through the seed
  const shell: Partial<OpenOptions> = { imports: {}, topics: {}, groups: undefined };
  const child = await open(childHost, 'acct:guest', childStore, { ...shell, forkSeed: () => openForkSeed(sealed, target, `page-fork-release-2/${target.publicKeyHex}`) });
  assert.equal(child.created, true);
  assert.deepEqual(Object.keys(child.app.genesis.settings).sort(), Object.keys(owner.app.genesis.settings).sort());
  assert.notEqual(child.app.groupOfTopic('journal'), owner.app.groupOfTopic('journal'));
  assert.deepEqual(groupPolicyOf(registersOf(child.app), child.app.groupOfTopic('journal')), groupPolicyOf(registersOf(owner.app), owner.app.groupOfTopic('journal')));
  assert.ok(child.app.holdsGroup(child.app.groupOfTopic('journal')), 'the copy\'s owner holds its own group');
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['note kept in the copy']);
  // The parent's program runs on in the copy
  const parentNotes = owner.app.session.authority.latest().registers.bindings.get('notes');
  assert.equal(child.app.session.authority.latest().registers.bindings.get('notes').module, parentNotes.module);
  await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'only in the copy' } })).finalized();
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['note kept in the copy', 'only in the copy']);
  const childExt = privateReleaseExtensions(child.app).methods;
  const listed = childExt['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  assert.deepEqual(Object.keys(listed.default.branches), ['main']);
  const record = listed.default.branches.main.current as PrivateRelease;
  // The same files, sealed under the copy's key as the copy's content: so a release identity of its own
  const parentRecord = owner.app.topic(releasesTopic('/')).branches.main.current as PrivateRelease;
  assert.deepEqual(record.files.map(f => [f.path, f.hash, f.size, f.type]), parentRecord.files.map(f => [f.path, f.hash, f.size, f.type]));
  assert.notDeepEqual(record.files.map(f => (f.content as { id?: string }).id), parentRecord.files.map(f => (f.content as { id?: string }).id));
  assert.notEqual(record.treeRoot, published.treeRoot);
  assert.equal(record.entry, 'app.mjs');
  const opened = await childExt['privatePub.open']({ release: record }) as OpenedPrivateRelease;
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html')?.bytes), '<main id="secret">FORKED_APP_MARKER</main>');
  assert.deepEqual(opened.params, { title: 'FORK_PARAM_MARKER' });
  assert.deepEqual(present(await childExt['privatePub.readFile']({ release: record, path: 'large.bin' })).bytes, big);
  // The copy's host holds only ciphertext of the app it now serves
  assert.ok(childHost.serviceStore.seen.size > 0);
  for (const plain of ['FORKED_APP_MARKER', 'FORK_PARAM_MARKER', 'large.bin', 'ONLY_THE_OWNER', 'supervisor']) assert.equal(await childHost.serviceStore.holds(plain), false, plain);
  // Its copy is the copy's alone: another device of the copy's owner opens it once the copy's keys reach it
  const phone = await open(childHost, 'acct:guest', new MemoryBytesStore(), shell);
  await handKeys(child);
  await phone.app.caughtUp();
  const phoneExt = privateReleaseExtensions(phone.app).methods;
  const phoneRecord = phoneExt['privatePub.list']().publicationsByGroup.default.branches.main.current;
  assert.equal(new TextDecoder().decode(((await phoneExt['privatePub.open']({ release: phoneRecord })) as OpenedPrivateRelease).files.find(f => f.path === 'app.html')?.bytes), '<main id="secret">FORKED_APP_MARKER</main>');
  assert.deepEqual((phone.app.topic('notes') as NoteItem[]).map(n => n.text), ['note kept in the copy', 'only in the copy']);
  // The parent's devices cannot decrypt the copy's content: its key is the copy's
  await assert.rejects(privateReleaseExtensions(owner.app).methods['privatePub.open']({ release: record }));
  for (const s of [phone, child, guest, owner]) await s.app.close();
});

test('a public copy of a private page publishes its app as public content a signed-out visitor opens; the parent\'s key group data and app stay out of it', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false } };
  const parentHost = pageHost();
  const parent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: parentHost.fetchAs('acct:owner') });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const parentExt = privateReleaseExtensions(parent.app).methods;
  await parentExt['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<main>PUBLIC_COPY_APP</main>'), type: 'text/html' }], entry: 'app.html', params: { title: 'Field' } });
  const groupRelease = await parentExt['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('GROUP_APP_SECRET') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept in the public copy' } })).finalized();
  await (await parent.app.write('journal', 'add', { command: 'add', arguments: { text: 'JOURNAL_SECRET' } })).finalized();

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore);
  const request: ForkPrepareRequest = { requestId: 'page-fork-public-copy', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed', publicRead: true };
  const { sealed, skipped } = present(await forkExtensions(parent.app).methods['page.branch.prepare'](request));
  const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
  // What stays encrypted: the key group's topic and its releases never enter the copy, though
  // the forking device holds the group; neither do its domain or programs
  assert.ok(parent.app.holdsGroup(parent.app.groupOfTopic('journal')));
  assert.deepEqual([...skipped].sort(), ['journal', releasesTopic('journal')].sort());
  assert.deepEqual(Object.keys(seed.seeds), ['notes']);
  const layout = present(seed.layout);
  const releases = present(seed.releases);
  assert.deepEqual(Object.keys(layout.bindings), ['notes']);
  assert.deepEqual(Object.keys(layout.groups), []);
  assert.deepEqual(releases.map(r => [r.domain, r.branch]), [['/', 'main']]);
  assert.deepEqual(seed.publicAccess, { openRead: true });
  for (const secret of ['JOURNAL_SECRET', 'GROUP_APP_SECRET', groupRelease.treeRoot]) assert.equal(encodeLogWire(seed).includes(secret), false, secret);
  // A private copy of the same page still takes what its member reads, sealed for the copy's keys
  const sealedCopy = present(await forkExtensions(parent.app).methods['page.branch.prepare']({ ...request, requestId: 'page-fork-private-copy', publicRead: undefined }));
  assert.deepEqual(sealedCopy.skipped, []);

  // The copy is a public page served by the generic Worker: no topics, programs or groups of its own
  const childHost = pageHost();
  const shell = { imports: {}, topics: {}, groups: undefined, privateLog: false, builtins, syncIntervalMs: 0 };
  const child = await openLogPage({ base: BASE, store: childStore, ...shell, fetch: childHost.fetchAs('acct:owner'), forkSeed: async () => seed });
  assert.equal(child.created, true);
  assert.deepEqual(child.app.session.domains.map((d: Parameters<typeof domainLabel>[0] & { domain: string }) => [d.domain, domainLabel(d)]), [['/', 'public']]);
  assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept in the public copy']);
  assert.equal(child.app.session.authority.latest().registers.bindings.has('journal'), false);
  const release = privateReleaseExtensions(child.app).methods['privatePub.list']().publicationsByGroup.default.branches.main.current as PrivateRelease;
  assert.ok(release.files.every(f => f.content.profile === 'chronolog-blob-v2' && (f.content as { visibility?: string }).visibility === 'public'));
  assert.equal(await childHost.serviceStore.holds('PUBLIC_COPY_APP'), true, 'the public app is unencrypted');
  for (const secret of ['JOURNAL_SECRET', 'GROUP_APP_SECRET']) assert.equal(await childHost.serviceStore.holds(secret), false, secret);
  // Listed as a public fork, the copy is open to readers: its host serves it to anyone
  assert.equal((await admissionExtensions(child.app).methods['admission.access']()).access, 'read');
  await child.app.sync();

  // A signed-out visitor opens the copy's app and its notes, as the generic shell does
  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), ...shell, fetch: childHost.fetchAs(null) });
  assert.equal(visitor.app.isMember(), false);
  const visitorExt = privateReleaseExtensions(visitor.app).methods;
  const listed = visitorExt['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  const opened = await visitorExt['privatePub.open']({ release: listed.default.branches.main.current }) as OpenedPrivateRelease;
  assert.equal(new TextDecoder().decode(opened.files[0].bytes), '<main>PUBLIC_COPY_APP</main>');
  assert.deepEqual(opened.params, { title: 'Field' });
  assert.deepEqual((visitor.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept in the public copy']);
  await assert.rejects(visitorExt['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('x') }], entry: 'app.html' }), { code: 'private_release_bind_required' });
  // The releases program takes a public file reference only in that shape: a file naming neither content is refused
  const bare = { ...release, files: release.files.map(({ content: _content, ...f }) => ({ ...f, content: { visibility: 'public' } })) };
  const refused = await (await child.app.write(releasesTopic('/'), 'publish', { command: 'publish', branch: 'bare', release: bare })).finalized();
  assert.equal(refused.rejectionCode, 'private_release_invalid');
  for (const s of [visitor, child, parent]) await s.app.close();
});

test('declared groups: a group named source keeps the source private from guests', { timeout: 60_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groups = { source: { members: ['owner'] } };
  const open = (account: string | null): Promise<TestPage> =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  assert.deepEqual(Object.keys(owner.app.genesis.settings).sort(), ['/', 'authority', 'source']);
  assert.notEqual(owner.app.groupOfTopic('source'), owner.app.groupOfTopic('notes'));
  await owner.app.close();
});

test('a copy of a private page carries every release branch and the parent\'s programs, clean or with its data, and reopens without binding again', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host: PageHostInstance, store: MemoryBytesStore, extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parent = await open(pageHost(), new MemoryBytesStore());
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const big = new Uint8Array(700 * 1024).fill(9); // opened on demand, past the eager size
  const files = [{ path: 'app.html', bytes: text('<main>COPIED_APP_MARKER</main>'), type: 'text/html' }, { path: 'large.bin', bytes: big }];
  const parentExt = privateReleaseExtensions(parent.app).methods;
  await parentExt['privatePub.publish']({ files, entry: 'app.html', params: { title: 'Copied' } });
  await parentExt['privatePub.publish']({ files: files.slice(0, 1), entry: 'app.html', branch: 'draft' });
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept with the app' } })).finalized();
  const parentBinding = parent.app.session.authority.latest().registers.bindings.get('notes');
  const parentContent = (parentExt['privatePub.list']().publicationsByGroup.default.branches.main.current as PrivateRelease).files[0].content as { id?: string };

  const forks = forkExtensions(parent.app).methods;
  for (const starter of ['state', 'clean'] as const) {
    const childStore = new MemoryBytesStore();
    const target = await deviceLogIdentity(childStore);
    const request: ForkPrepareRequest = { requestId: `page-fork-release-${starter}`, publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter, mode: 'closed' };
    const { sealed, skipped } = present(await forks['page.branch.prepare'](request));
    assert.deepEqual(skipped, []);
    const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
    assert.deepEqual(present(seed.releases).map(r => r.branch).sort(), ['draft', 'main']);
    assert.deepEqual(Object.keys(present(seed.layout).bindings), ['notes']);
    // The generic Worker of a private release names no topics or imports of its own
    const childHost = pageHost();
    const child = await open(childHost, childStore, { imports: undefined, topics: undefined, forkSeed: async () => seed });
    assert.equal(child.created, true);
    const binding = child.app.session.authority.latest().registers.bindings.get('notes');
    assert.equal(binding.module, parentBinding.module, `${starter}: the copy runs the parent's program`);
    assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), starter === 'state' ? ['kept with the app'] : []);
    await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'only in the copy' } })).finalized();
    assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(n => n.text), starter === 'state' ? ['kept with the app', 'only in the copy'] : ['only in the copy']);
    // The copy's release is its own content, under its own keys: it opens with the same bytes
    const childExt = privateReleaseExtensions(child.app).methods;
    const listed = childExt['privatePub.list']().publicationsByGroup.default.branches;
    assert.deepEqual(Object.keys(listed).sort(), ['draft', 'main']);
    assert.notEqual(((listed.main.current as PrivateRelease).files[0].content as { id?: string }).id, parentContent.id);
    // A private copy keeps its app encrypted: its host holds ciphertext only
    assert.equal(await childHost.serviceStore.holds('COPIED_APP_MARKER'), false);
    const opened = await childExt['privatePub.open']({ release: listed.main.current }) as OpenedPrivateRelease;
    assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html')?.bytes), '<main>COPIED_APP_MARKER</main>');
    assert.deepEqual(opened.params, { title: 'Copied' });
    const large = present(await childExt['privatePub.readFile']({ release: listed.main.current, path: 'large.bin' }));
    assert.deepEqual(large.bytes, big);
    // Reopened on the same device, the copy opens its log and binds nothing again
    await child.app.close();
    const again = await open(childHost, childStore, { imports: undefined, topics: undefined });
    assert.equal(again.created, false);
    assert.deepEqual((again.app.topic('notes') as NoteItem[]).map(n => n.text), starter === 'state' ? ['kept with the app', 'only in the copy'] : ['only in the copy']);
    await again.app.close();
  }
  await parent.app.close();
});

test('a copy carries the files a topic refers to from a device that lacks them, though one answer of the host holds only 2 MiB', { timeout: 60_000 }, async () => {
  const builtins = createBuiltinRuntime(), host = pageHost(), files = Array.from({ length: 40 }, () => crypto.getRandomValues(new Uint8Array(65_536)));
  const open = (extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, imports, ...extra });
  const store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store });
  const hashes = await Promise.all(files.map(bytes => cas.put(bytes, [], 'public')));
  const owner = await open({ store, topics: { ...topics, drive: { module: 'app/notes', initialState: { files: hashes.map(hash => `cas:sha256-${hash}`) } } } });
  const phone = await open({ imports: undefined });
  await handKeys(owner);
  await phone.app.caughtUp();
  const target = await deviceLogIdentity(new MemoryBytesStore()), requestId = 'page-fork-files';
  const { sealed } = present(await forkExtensions(phone.app).methods['page.branch.prepare']({ requestId, publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'clean', mode: 'closed' }));
  const { layout } = await openForkSeed(sealed, target, `${requestId}/${target.publicKeyHex}`);
  for (const [i, hash] of hashes.entries()) assert.deepEqual(present(layout).modules[hash], files[i]);
  await phone.app.close();
  await owner.app.close();
});

test('a private page rolls back to an earlier private release through the owner extensions, keeping its bytes', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const ext = privateReleaseExtensions(owner.app);
  const methods = ext.methods as Record<string, (...args: unknown[]) => unknown>;
  const session = { extensions: { call: async (name: string, args: readonly unknown[] = []) => methods[name](...args) } };
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>First</title>'), type: 'text/html' }], entry: 'app.html' });
  const original = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current as PrivateRelease;
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>Second</title>'), type: 'text/html' }], entry: 'app.html' });
  const restored = await rollbackToRelease(fake<PageSession>(session), original, { encrypted: true });
  assert.equal(restored.rolledBack, true);
  assert.equal(restored.revision, 3);
  assert.equal(restored.treeRoot, original.treeRoot);
  const current = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  const opened = await ext.methods['privatePub.open']({ release: current }) as OpenedPrivateRelease;
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html')?.bytes), '<title>First</title>');
  await owner.app.close();
});

test('branch rules on the log: an administrator restricts a branch to an invite and routes it there in one fact; a writer cannot', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const open = (account: string | null): Promise<TestPage> =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs(account) });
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
  assert.deepEqual((await ext.methods['branches.list']()).branches[0].policy?.read?.links, [`invite:${inviteId}`, `invite:${'b'.repeat(64)}`]);
  await ext.methods['branches.route']('default', 'supervisor');
  assert.equal((await ext.methods['branches.list']()).defaultBranch, 'supervisor');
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
  // What `@anyone` and `@signed-in` are granted on the page, and who writes as a guest
  const levels: [AccessLevel, string | null, string, string | null][] = [['read', 'reader', 'reader', null], ['write', 'reader', 'reader', 'signed-in'], ['write-anonymous', 'reader', 'reader', 'anyone'], ['private', null, 'writer', null]];
  for (const [level, openRole, signedInRole, guests] of levels) {
    const set = await access(level);
    assert.equal(set.access, level);
    assert.equal(set.openRole ?? null, openRole);
    assert.equal(set.signedInRole, signedInRole);
    assert.ok('state' in set, 'setting a level answers the guests and the new state');
    assert.equal(set.guests?.who ?? null, guests);
    assert.equal(set.state.access, level);
  }
  // Setting the level the log already reads writes nothing
  const before = page.app.session.authority.latestTimeMs;
  await access('private');
  assert.equal(page.app.session.authority.latestTimeMs, before);
  await assert.rejects(access('everyone' as unknown as AccessLevel), { code: 'ACCESS_INPUT_INVALID' });
  await page.app.close();

  const privateHost = pageHost();
  const secret = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, fetch: privateHost.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await assert.rejects(admissionExtensions(secret.app).methods['admission.access']('read'), { code: 'ACCESS_PRIVATE_LOG' });
  assert.equal((await admissionExtensions(secret.app).methods['admission.access']('private')).access, 'private');
  await secret.app.close();
});

test('a public page is another page\'s upstream: its release is read from its page log without signing in, its files checked by hash', { timeout: 180_000 }, async () => {
  const { fetchUpstreamDescriptor, normalizeUpstreamSpec } = await import('../../session/upstream.ts');
  const { preparePublication, releaseFileRecord } = await import('../../session/publication.ts');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const prepared = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><p>v1') }, { path: 'app.mjs', bytes: new TextEncoder().encode('export {}') }]);
  await page.app.publishRelease({ branch: 'main', treeRoot: prepared.treeRoot, entry: 'index.html', files: releaseFileRecord(prepared.files) });
  const anyone = host.fetchAs(null);
  const spec = present(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main' }));
  const remote = await fetchUpstreamDescriptor(spec, { fetcher: anyone });
  assert.equal(remote.kind, 'tendril');
  assert.equal(remote.verified, true);
  assert.deepEqual(remote.files.map(f => [f.path, f.hash]), prepared.files.map(f => [f.path, f.hash]).sort());
  assert.equal(remote.files.find(f => f.path === 'index.html')?.url, `${BASE}index.html`);
  // A branch the page never released, and a signer the follower does not trust, are refused
  await assert.rejects(fetchUpstreamDescriptor(present(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'beta' })), { fetcher: anyone }), { code: 'UPSTREAM_RELEASE_MISSING' });
  await assert.rejects(fetchUpstreamDescriptor(present(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main', trustedSigners: ['b'.repeat(64)] })), { fetcher: anyone }), { code: 'UPSTREAM_SIGNER_UNTRUSTED' });
  await page.app.close();
});

test('a public page\'s Git source is read without signing in (git clone tendril::https://…); writes are refused', { timeout: 180_000 }, async () => {
  const { openPublicSource } = await import('../../session/log-public-source.ts');
  const { createSourceRepo } = await import('../../contract/source.ts');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const opened = await openPublicSource(BASE, { fetch: host.fetchAs(null), builtins });
  assert.equal(opened.logId, page.app.logId);
  const meta = await opened.session.extensions.call('source.meta') as { privateLog: boolean; canPush: boolean };
  assert.equal(meta.privateLog, false);
  assert.equal(meta.canPush, false);
  const repo = createSourceRepo(fake(opened.session));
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
  // The service meters guests in fixed windows of wall time (`floor(now / windowMs)`) and a
  // refused write stays in its author's outbox, retried at every sync: past a window boundary it
  // is admitted. With the default minute window the test straddled one about once in ten runs.
  // A day window that the test never starts near the end of keeps every write in one window.
  const windowMs = 86_400_000;
  const leftMs = windowMs - (Date.now() % windowMs);
  if (leftMs < 200_000) await new Promise(r => setTimeout(r, leftMs + 10));
  await admission['admission.guests']({ limits: { perAccount: 2, windowMs } });

  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:visitor'), builtins, syncIntervalMs: 0 });
  assert.equal(visitor.joined, false);
  assert.equal(visitor.app.isMember(), false);
  const firstWrite = await (await visitor.app.write('book', 'sign', { text: 'hello' })).finalized();
  assert.equal(firstWrite.outcome, 'accepted', firstWrite.rejectionCode);
  await owner.app.sync();
  assert.deepEqual(await owner.app.query('book', null), [{ text: 'hello', by: 'acct:visitor' }]);
  // No device record for the visitor on the log
  assert.equal((owner.app.members() as { principalHex: string }[]).some(m => m.principalHex === visitor.identity.publicKeyHex), false);
  // Past the account's limit the service refuses it
  const secondWrite = await (await visitor.app.write('book', 'sign', { text: 'two' })).finalized();
  assert.equal(secondWrite.outcome, 'accepted', secondWrite.rejectionCode);
  const third = await visitor.app.write('book', 'sign', { text: 'three' });
  // Past the account's limit the client holds it provisional (not pushed in this window)
  await handKeys(visitor);
  await visitor.app.sync();
  const held = await third.inspect();
  assert.ok(held.status === 'refused' || held.status === 'provisional', held.status);
  assert.deepEqual(held.revisions, []);
  await owner.app.sync();
  assert.equal((await owner.app.query('book', null) as unknown[]).length, 2);

  // Banned: the account writes no more; withdrawn: its entries never happened
  await admission['admission.ban']({ subject: 'account:acct:visitor' });
  assert.deepEqual((await admission['admission.ban'](null)).banned, ['acct:acct:visitor']);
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

test('a remembered private release is sealed under its group\'s key on the device: its bytes name nothing, stay off the host, and open only with the key', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false } };
  const open = (account: string | null, store: MemoryBytesStore): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const ownerStore = new RecordingStore();
  const owner = await open('acct:owner', ownerStore);
  const ext = privateReleaseExtensions(owner.app).methods;
  await ext['privatePub.publish']({ files: [{ path: 'REMEMBER_PATH_MARKER.mjs', bytes: text('export const x = 1;') }], entry: 'REMEMBER_PATH_MARKER.mjs' });
  const secret = await ext['privatePub.publish']({ files: [{ path: 'SUPERVISOR_PATH_MARKER.html', bytes: text('ONLY_THE_OWNER') }], entry: 'SUPERVISOR_PATH_MARKER.html', group: 'journal', branch: 'supervisor' });
  const listed = ext['privatePub.list']().publicationsByGroup;
  const main = listed.default.branches.main.current as PrivateRelease;
  const supervisor = listed[secret.group].branches.supervisor.current as PrivateRelease;
  // What sealing writes on the device
  const sealed = async (options: Parameters<typeof ext['privatePub.remember']>[0]): Promise<{ ref: Awaited<ReturnType<typeof ext['privatePub.remember']>>; written: WrittenEntry[] }> => {
    const before = new Set(ownerStore.seen);
    const ref = await ext['privatePub.remember'](options);
    const written: WrittenEntry[] = [];
    for (const key of ownerStore.seen) if (!before.has(key)) written.push([key, await ownerStore.get(key)]);
    return { ref, written };
  };
  const mine = await sealed({ release: main });
  const theirs = await sealed({ release: supervisor, group: secret.group });
  for (const { ref, written } of [mine, theirs]) {
    assert.ok(written.length > 0);
    const plain = new TextDecoder('latin1').decode(Buffer.concat(written.map(([, value]) => Buffer.from(value ?? []))));
    for (const name of ['REMEMBER_PATH_MARKER', 'SUPERVISOR_PATH_MARKER', main.treeRoot.slice(-64), supervisor.treeRoot.slice(-64), main.files[0].hash])
      assert.equal(plain.includes(name), false, name);
    assert.equal(JSON.stringify(ref).includes('PATH_MARKER'), false);
  }
  // Kept on the device only: nothing waits for, or reached, the log service
  assert.equal(owner.app.content.unpublished, 0);
  await owner.app.sync();
  for (const name of ['REMEMBER_PATH_MARKER', 'SUPERVISOR_PATH_MARKER']) assert.equal(await host.serviceStore.holds(name), false, name);
  // The device opens what it sealed; the same release seals to the same reference
  assert.equal((await ext['privatePub.recall']({ ref: mine.ref }))?.treeRoot, main.treeRoot);
  assert.equal((await ext['privatePub.recall']({ ref: theirs.ref }))?.treeRoot, supervisor.treeRoot);
  assert.deepEqual(await ext['privatePub.remember']({ release: main }), mine.ref);
  // A member's device given the sealed bytes opens the page group's record, never the owner-only group's
  const guestStore = new MemoryBytesStore();
  const guest = await open('acct:guest', guestStore);
  await handKeys(owner);
  await guest.app.caughtUp();
  for (const [key, value] of [...mine.written, ...theirs.written]) if (value) await guestStore.put(key, value);
  const guestExt = privateReleaseExtensions(guest.app).methods;
  assert.equal((await guestExt['privatePub.recall']({ ref: mine.ref }))?.treeRoot, main.treeRoot);
  assert.equal(await guestExt['privatePub.recall']({ ref: theirs.ref }), null);
  await assert.rejects(guestExt['privatePub.remember']({ release: supervisor, group: secret.group }), { code: 'private_release_group_not_held' });
  for (const s of [guest, owner]) await s.app.close();
});

test('a copy of a page that has run processes opens: what only the family binding binds stays behind, clean or whole', { timeout: 120_000 }, async t => {
  const builtins = createBuiltinRuntime(), parentHost = pageHost();
  // As the process trees are bound: `add` makes a topic of the family on first use
  const withTrees = { ...topics, 'proc-tree/*': { module: 'app/notes', initialState: [], config: { instanceCommands: ['add'] } } };
  const open = (host: PageHostInstance, store: MemoryBytesStore, extra: Partial<OpenOptions> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports, topics: withTrees, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parent = await open(parentHost, new MemoryBytesStore());
  // A new copy reads its parent's public programs from the parent's address
  t.mock.method(globalThis, 'fetch', parentHost.fetchAs(null));
  const forks = forkExtensions(parent.app, { configuration: { page_url: `${BASE}/` } }).methods;
  const add = async (page: TestPage, topic: string, text: string) => {
    const done = await (await page.app.write(topic, 'add', { command: 'add', arguments: { text } })).finalized();
    assert.equal(done.outcome, 'accepted', `${topic}: ${done.rejectionCode}`);
  };
  await add(parent, 'notes', 'kept in the copy');
  // A warm template and a process, each a topic of its own under the family
  for (const topic of ['proc-tree/tpl-python', 'proc-tree/sh-1']) await add(parent, topic, 'ran here');

  for (const [n, cleanWindows] of [true, false].entries()) {
    const childStore = new MemoryBytesStore(), target = await deviceLogIdentity(childStore), requestId = `page-fork-trees-${n}`;
    const request = { requestId, publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state' as const, mode: 'closed' as const, cleanWindows };
    const { sealed, skipped } = present(await forks['page.branch.prepare'](request));
    const child = await open(pageHost(), childStore, { forkSeed: () => openForkSeed(sealed, target, `${requestId}/${target.publicKeyHex}`) });
    assert.deepEqual((child.app.topic('notes') as NoteItem[]).map(note => note.text), ['kept in the copy']);
    assert.deepEqual([...skipped].sort(), cleanWindows ? [] : ['proc-tree/sh-1', 'proc-tree/tpl-python']);
    // The copy runs processes of its own under the same family
    await add(child, 'proc-tree/sh-1', 'ran in the copy');
    assert.deepEqual((child.app.topic('proc-tree/sh-1') as NoteItem[]).map(note => note.text), ['ran in the copy']);
    await child.app.close();
  }
  await parent.app.close();
});
