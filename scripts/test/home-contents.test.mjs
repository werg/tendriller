// Home's contents as a file (docs/tutorial/templates/home/home-contents.mjs), against real page logs:
// saved from one Home and added to another, twice, after changes, half-way, and from damaged and
// hostile files; and that no secret of Home is in it.
import './helpers/public-sdk.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime, createLogIdentity } from '@chronolog/peer-session/log-service';
import { bytesToHex } from '@chronolog/peer-session';
import { homeExtensions } from '../../session/log-home.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { BASE, openLogPage, pageHost, handKeys } from './helpers/log-page-host.mjs';
import { fake } from './helpers/fake.mjs';

const { countContents, readHome, readHomeFile, takeIn, withoutAccess, writeHomeFile } = await import('../../docs/tutorial/templates/home/home-contents.mjs');
const { leftOut } = await import('../../docs/tutorial/templates/home/home-contents-view.mjs');
const template = await import('../../docs/tutorial/templates/home/domain.mjs');
const builtins = createBuiltinRuntime();

/** A Home of its own, as `home-contents.mjs` uses one. @param {import('node:test').TestContext} t */
async function newHome(t, host = pageHost()) {
  const opened = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: template.imports, topics: template.topics, groups: template.groups,
    definition: template.definition, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  t.after(() => opened.app.close());
  let writes = 0;
  const home = {
    links: input => opened.app.query('home', { query: 'links', arguments: input }),
    upsert: async (input, options) => { writes++; return opened.app.write('home', 'upsert_link', { command: 'upsert_link', arguments: input }, options); },
  };
  const put = async (id, fields = {}) => {
    const origin = `https://${id}.example.test`;
    const done = await (await home.upsert({ id, slug: '', title: `Page ${id}`, url: `${origin}/`, origin, folder: 'General', notes: '', pinned: false, ...fields }, { operationId: `put.${crypto.randomUUID()}` })).materialized();
    assert.equal(done.outcome, 'accepted');
  };
  const links = async () => (await readHome(home)).links;
  const plain = async () => (await links()).map(({ updated_at: _at, ...link }) => link);
  return { ...opened, host, home, put, links, plain, writes: () => writes };
}

test('a saved Home is added to a new one whole; the same file again changes nothing', { timeout: 120_000 }, async t => {
  const old = await newHome(t), fresh = await newHome(t);
  await old.put('roadmap', { folder: 'Work', notes: 'ask Ada\nabout Q4', pinned: true, slug: 'road' });
  await old.put('recipes', { folder: 'Family', url: 'https://recipes.example.test/soups?sort=new#latest' });
  await old.put('trip');
  const source = writeHomeFile({ links: await old.links() });
  assert.match(source.slice(0, 200), /"format": "tendriller-home-contents\/v1",\n {2}"private": "Private:/u, 'the file says first what it is');
  const file = readHomeFile(source);
  assert.deepEqual(countContents(file.links), { links: 3, folders: 3 });

  const first = await takeIn(fresh.home, file);
  assert.deepEqual([first.stopped, first.added, first.missing, first.holds], [null, 3, 0, { links: 3, folders: 3 }]);
  assert.deepEqual(await fresh.plain(), await old.plain());

  const writes = fresh.writes(), before = await fresh.links();
  const again = await takeIn(fresh.home, file);
  assert.deepEqual([again.added, again.updated, again.same, again.newer.length], [0, 0, 3, 0]);
  assert.equal(fresh.writes(), writes, 'nothing is written');
  assert.deepEqual(await fresh.links(), before);
});

test('a link changed here since the file was saved stays; an older one is brought up to date', { timeout: 120_000 }, async t => {
  const { home, put, links } = await newHome(t);
  await put('stays', { notes: 'saved' });
  await put('follows', { notes: 'old' });
  const saved = await links();
  const file = readHomeFile(writeHomeFile({ links: saved.map(link => (link.id === 'follows' ? { ...link, notes: 'new', updated_at: link.updated_at + 1 } : link)) }));
  await new Promise(done => setTimeout(done, 5));
  await put('stays', { notes: 'changed here' });
  const result = await takeIn(home, file);
  assert.deepEqual([result.added, result.updated, result.newer.map(link => link.id)], [0, 1, ['stays']]);
  assert.deepEqual((await links()).map(link => [link.id, link.notes]), [['follows', 'new'], ['stays', 'changed here']]);
});

test('an interruption is said with what is missing, and the same file goes on from there', { timeout: 120_000 }, async t => {
  const { home, links } = await newHome(t);
  const many = Array.from({ length: 120 }, (_, i) => ({ id: `link-${String(i).padStart(3, '0')}`, slug: '', title: `Page ${i}`, url: `https://p${i}.example.test/`, folder: `Folder ${i % 14}`, notes: '', pinned: false, updated_at: 1_000 + i }));
  const file = readHomeFile(writeHomeFile({ links: many }));
  let sent = 0;
  const lost = { ...home, upsert: (input, options) => { if (++sent > 70) throw Error('The connection to this tab was lost.'); return home.upsert(input, options); } };
  const half = await takeIn(lost, file);
  assert.equal(half.stopped?.message, 'The connection to this tab was lost.');
  assert.equal(half.added, 70);
  assert.equal(half.missing, 50);
  const rest = await takeIn(home, file);
  assert.deepEqual([rest.stopped, rest.added, rest.same, rest.missing, rest.holds], [null, 50, 70, 0, { links: 120, folders: 14 }]);
  assert.equal((await links()).length, 120);
});

test('what a Home has no room for is named, not lost in silence', async () => {
  const link = (id, updated_at, pinned = false) => ({ id, slug: '', title: id, url: `https://${id}.example.test/`, folder: 'General', notes: '', pinned, updated_at });
  const held = [link('here', 1)];
  const home = {
    links: async ({ after = '' }) => { const sorted = [...held].sort((a, b) => (a.id < b.id ? -1 : 1)); return { links: sorted.filter(l => l.id > after), total: held.length, limit: 3 }; },
    upsert: async input => { held.push({ ...input, updated_at: 9 }); return { materialized: async () => ({ outcome: 'accepted' }) }; },
  };
  const result = await takeIn(home, readHomeFile(writeHomeFile({ links: [link('oldest', 1), link('pinned', 2, true), link('newest', 5)] })));
  assert.deepEqual([result.stopped, result.added, result.missing, result.noRoom.map(l => l.id), result.holds?.links], [null, 2, 0, ['oldest'], 3]);
});

test('a damaged file or one of another kind adds nothing; a hostile one adds only what is a link', { timeout: 120_000 }, async t => {
  const { home, put, links } = await newHome(t);
  await put('mine', { notes: 'keep' });
  const good = writeHomeFile({ links: await links() });
  assert.throws(() => readHomeFile(good.slice(0, -40)), { code: 'HOME_FILE_DAMAGED' });
  assert.throws(() => readHomeFile(JSON.stringify({ ...JSON.parse(good), links: [] })), { code: 'HOME_FILE_DAMAGED' });
  for (const other of ['null', '[]', '{"format":"tendriller-home-contents/v0","links":[]}', '{"account":{}}']) assert.throws(() => readHomeFile(other), { code: 'HOME_FILE_FORMAT' });

  const entry = (id, fields) => ({ id, slug: '', title: id, url: `https://${id}.example.test/`, folder: 'General', notes: '', pinned: false, updatedAt: 5, ...fields });
  const hostile = [
    entry('good', { origin: 'https://elsewhere.test', logId: 'a'.repeat(64), created_by: 'x', secret: 's' }),
    entry('script', { url: 'javascript:alert(1)//' }), entry('data', { url: 'data:text/html,<script>1</script>' }), entry('plain', { url: 'http://plain.example.test/' }),
    entry('login', { url: 'https://user:pass@login.example.test/' }), entry('slash', { url: 'https://good.example.test\\@evil.test/' }), entry('space', { url: 'https://space.example.test/ x' }),
    entry('long', { notes: 'n'.repeat(2001) }), entry('typed', { pinned: 'yes' }), entry('', {}), entry('x'.repeat(65), {}), entry('title', { title: { toString: 'x' } }),
    // A time ahead would win over what is here
    entry('mine', { notes: 'overwritten', updatedAt: Date.now() + 10 * 24 * 60 * 60 * 1000 }), entry('good', { title: 'twice' }), null, 7, [],
  ];
  const file = readHomeFile(JSON.stringify({ format: 'tendriller-home-contents/v1', contents: { links: hostile.length }, links: hostile, notIncluded: [{ what: 5 }, null] }));
  assert.deepEqual([file.links.map(link => link.id), file.unreadable, file.notIncluded], [['good'], hostile.length - 1, []]);
  const result = await takeIn(home, file);
  assert.deepEqual([result.added, result.unreadable], [1, hostile.length - 1]);
  const directory = await openedDirectory(home);
  assert.deepEqual(directory.map(link => [link.id, link.title, link.notes]), [['good', 'good', ''], ['mine', 'Page mine', 'keep']]);
});
const openedDirectory = async home => (await readHome(home)).links;

test('nothing secret of a Home is in its file, and what it cannot carry is named in the order a new Home needs it', { timeout: 120_000 }, async t => {
  const host = pageHost();
  const { app, identity, put, links } = await newHome(t, host);
  const code = 'ef'.repeat(32), invitation = 'ab'.repeat(32);
  const backup = async input => (input ? { saved: true } : { accountStorage: true, passkeyStorage: true, hosted: true, passkey: false, enrollment: null });
  const contacts = { contacts: [{ id: 'g1', label: 'Grace', email: 'grace@example.test', state: /** @type {const} */ ('accepted'), createdAt: 1, expiresAt: 2, acceptedAt: 1 }], incoming: [], guarding: [{ homeId: 'h', owner: 'linus@example.test' }], key: null };
  const owner = homeExtensions(app, { identity, backup: fake(backup), inbox: async () => ({ ok: true }), guardians: fake({ json: async () => /** @type {any} */ (contacts) }) }).methods;
  const admission = admissionExtensions(app).methods;
  await owner['homeRecovery.enable'](code, { hosted: true });
  const { secret } = await owner['homeLink.prepare']({ logId: 'cd'.repeat(32), origin: 'https://roadmap.example.test', pageId: 'roadmap' });
  await owner['homeInbox.ensure']();
  await owner['homeGuardian.accept']({ id: 'g1' });
  host.agents.add('agent:helper');
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: template.imports, topics: template.topics, groups: template.groups, definition: template.definition, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  t.after(() => agent.app.close());
  await app.sync(); await handKeys({ app });
  await put('roadmap', { url: `https://roadmap.example.test/#invite=${invitation}`, notes: 'my note' });

  const call = async (name, args = []) => { const method = owner[name] ?? admission[name]; if (!method) throw Error(name); return method(...args); };
  const notIncluded = await leftOut(call, { organization: false, pages: [{ title: 'Roadmap', origin: 'https://roadmap.example.test' }], agents: [{ name: 'helper', pages: ['Roadmap'] }] });
  const source = writeHomeFile({ links: await links(), notIncluded });
  assert.deepEqual(readHomeFile(source).notIncluded.map(entry => entry.what), ['Recovery', 'Trusted contacts', 'People you are a trusted contact for', 'Your devices', 'Access to your pages', 'Agents']);
  assert.match(source, /my note/u);
  assert.match(source, /grace@example\.test/u);

  const entries = Object.values(app.topic('homeAccess')).map(entry => entry.secret);
  assert.ok(entries.length >= 3 && entries.includes(secret), 'the page, Home\'s inbox key and its trusted-contact key are held');
  /** @type {string[]} */
  const keys = [];
  const collect = (value, depth = 0) => {
    if (value instanceof Uint8Array) keys.push(bytesToHex(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'));
    else if (value && typeof value === 'object' && depth < 4) for (const inner of Object.values(value)) collect(inner, depth + 1);
  };
  collect(identity);
  assert.ok(keys.length > 0);
  for (const held of [code, invitation, ...entries, ...keys]) assert.equal(source.includes(held), false);
});

test('an ordinary address stays byte for byte the same; what opens a page is left out, and said', async () => {
  for (const url of [
    'https://shop.test/?keyword=shoes&postcode=10115&author=x&keyboard=de', 'https://a.test/?country_code=DE&sort-key=title&code=7&key=', 'https://a.test/?q=a%20b&&x=1#', 'https://a.test/?',
    'https://a.test/docs#how-to-configure-the-environment-for-an-agent-in-a-new-workspace', 'https://a.test/docs/#~draft', 'https://a.test/#/board?tab=2&monkey=1', 'https://a.test/x?token',
    'https://docs.test/document/d/1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvWxYz_0123456789/edit#gid=0', 'https://a.test/s/summer/plan', 'https://a.test/?tokens=5&secretary=Ada&invited=no', 'https://a.test/?signature_date=2026-12-01T10:00:00Z&token_type=page&author_key=how-to-set-up-agent-2',
  ]) assert.equal(withoutAccess(url), url);
  for (const [url, kept] of [
    ['https://a.test/x?tab=2&access_token=abc#section', 'https://a.test/x?tab=2#section'], ['https://a.test/?inviteKey=abc', 'https://a.test/'],
    [`https://a.test/#invite=${'0'.repeat(64)}`, 'https://a.test/'], ['https://a.test/home#guardian-invite=t0ken', 'https://a.test/home'], ['https://a.test/#tendril-connection=eyJhIjoxLCJiIjoyfQ', 'https://a.test/'],
    ['https://a.test/?key=9f8e7d6c5b4a39281706&lang=de', 'https://a.test/?lang=de'], ['https://a.test/s/abcdefghijklmnopqrstuvwx23/notes?x=1', 'https://a.test/notes?x=1'],
  ]) assert.equal(withoutAccess(url), kept);

  const link = (id, url, more = {}) => ({ id, slug: '', title: `Title ${id}`, url, folder: 'General', notes: '', pinned: false, updated_at: 5, ...more });
  const file = readHomeFile(writeHomeFile({ links: [link('plain', 'https://plain.test/'), link('invited', 'https://invited.test/?invite=abc')] }));
  assert.deepEqual(file.links.filter(l => l.accessLeftOut).map(l => l.title), ['Title invited']);
  /** @type {any[]} */
  let held = [];
  const home = { links: async ({ after = '' }) => ({ links: held.filter(l => l.id > after), total: held.length, limit: 9 }),
    upsert: async input => { held = [...held.filter(l => l.id !== input.id), { ...input, updated_at: 9 }].sort((a, b) => (a.id < b.id ? -1 : 1)); return { materialized: async () => ({ outcome: 'accepted' }) }; } };
  assert.deepEqual((await takeIn(home, file)).withoutAccess.map(l => l.title), ['Title invited'], 'a Home that takes it in says so too');
  // A Home that still has the access keeps it when the file brings a newer note
  held = [link('invited', 'https://invited.test/?invite=abc', { updated_at: 1 })];
  const newer = readHomeFile(writeHomeFile({ links: [link('invited', 'https://invited.test/?invite=abc', { notes: 'later' })] }));
  assert.equal((await takeIn(home, newer)).updated, 1);
  assert.deepEqual([held[0].url, held[0].notes], ['https://invited.test/?invite=abc', 'later']);
});
