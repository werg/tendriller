// An agent the page's group names asks to be let in (session/log-group-asks.mjs), and the owner
// answers: from Home, as the page's Home keyring with no device of the page open, or on the page.
// The page is as an agent makes one for its owner: it administers the page, and holds neither the
// `owner` group nor the `private` one (`agents: false`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryBytesStore, createBuiltinRuntime, createLogIdentity } from '@chronolog/peer-session/log-service';
import { groupExtensions, pageOwnerExtensions } from '../../session/log-admission.mjs';
import { homeExtensions, homePageRoutes } from '../../session/log-home.mjs';
import { sourceExtensions } from '../../session/log-source.mjs';
import { createSourceRepo } from '../../contract/source.mjs';
import { privateReleaseExtensions } from '../../contract/private-publication.mjs';
import { askToJoinGroup } from '../../tools/cli/lib/page-groups.mjs';
import { BASE, handKeys, imports as notesImports, openLogPage, pageHost, topics as notesTopics } from './helpers/log-page-host.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('./helpers/log-page-host.mjs').TestPage} TestPage */
/** @typedef {import('../../session/log-group-asks.mjs').GroupAsk} GroupAsk */
/** @typedef {import('../../session/log-group-asks.mjs').GroupAnswer} GroupAnswer */
/** @typedef {import('../../session/log-group-asks.mjs').GroupAskOutcome} GroupAskOutcome */

const HOME = 'https://home.test/', PAGE_ID = 'abcdefghijkl';
const AGENT = 'agent:anchor';
const imports = { ...notesImports, 'app/settings': notesImports['app/notes'], 'app/private': notesImports['app/notes'] };
const topics = { ...notesTopics, settings: { module: 'app/settings', initialState: [] }, private: { module: 'app/private', initialState: [] } };
const groups = {
  owner: { members: ['owner'], topics: ['settings', 'source'] },
  private: { members: ['owner'], agents: false, topics: ['private'] },
};
/** What the agent's workspace declares now: the `owner` group names it. */
const wider = { label: 'owner', members: ['owner', `account:${AGENT}`], topics: ['settings', 'source'] };
const add = (/** @type {string} */ text) => ({ command: 'add', arguments: { text } });
const texts = (/** @type {TestPage} */ page, /** @type {string} */ topic) => (page.app.topic(topic) ?? []).map((/** @type {{ text: string }} */ n) => n.text);
const release = (/** @type {string} */ group, /** @type {string} */ text) => ({ group, branch: 'main', entry: 'app.mjs', files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(text) }] });

/** The page: made by the agent, opened by its owner, who writes to both groups and keeps its source there. */
async function agentMadePage() {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add(AGENT);
  host.managers.add(AGENT);
  host.claim('acct:owner');
  /** @returns {Promise<TestPage>} */
  const open = async (/** @type {Partial<Parameters<typeof openLogPage>[0]>} */ options) => {
    const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, groups, builtins, syncIntervalMs: 0, ...options });
    await page.background;
    return page;
  };
  const agent = await open(/** @type {Partial<Parameters<typeof openLogPage>[0]>} */ ({ fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('anchor') }));
  const openOwner = () => open({ fetch: host.fetchAs('acct:owner') });
  const settle = async (/** @type {TestPage[]} */ ...pages) => { for (const page of pages) await handKeys(page); for (const page of pages) await page.app.caughtUp(); };
  return { host, builtins, agent, open, openOwner, settle };
}

/** The owner's device writes to both groups and commits `tendril.json` as the page was made. */
async function fill(/** @type {TestPage} */ owner) {
  await (await owner.app.write('settings', 'add', add('dark mode'))).finalized();
  await (await owner.app.write('private', 'add', add('dear diary'))).finalized();
  const source = sourceExtensions(owner.app).methods;
  await source['source.init']('source');
  const repo = createSourceRepo(/** @type {Parameters<typeof createSourceRepo>[0]} */ ({
    content: owner.app.content, operations: owner.app.operations,
    submit: (/** @type {unknown} */ input) => owner.app.submit(input),
    query: (/** @type {string} */ topic, /** @type {unknown} */ input) => owner.app.query(topic, input),
    identity: { publicKey: owner.app.publicKeyHex },
    extensions: { call: async (/** @type {keyof typeof source} */ name, /** @type {unknown[]} */ args) => /** @type {(...args: unknown[]) => unknown} */ (source[name])(...args) },
  }));
  await repo.commit({ files: { 'tendril.json': new TextEncoder().encode(JSON.stringify({ format: 'tendriller-page/v1', name: 'anchor', groups })) }, ref: 'refs/heads/main', message: 'Page' });
}

/** The device's group methods, as the page's worker serves them by name. */
const groupsOn = (/** @type {TestPage} */ page) => /** @type {Record<string, (...args: unknown[]) => Promise<unknown>>} */ (/** @type {unknown} */ (groupExtensions(page.app).methods));
/** @returns {(input: ReturnType<typeof release>) => Promise<unknown>} */
const publishOn = (/** @type {TestPage} */ page) => input => Promise.resolve(privateReleaseExtensions(page.app).methods['privatePub.publish'](input));
const groupOf = (/** @type {TestPage} */ page, /** @type {string} */ topic) => /** @type {string} */ (page.app.groupOfTopic(topic));
const asksOf = (/** @type {TestPage} */ page) => /** @type {Promise<GroupAsk[]>} */ (groupsOn(page)['groups.asks']());
const askTo = (/** @type {TestPage} */ page, /** @type {typeof wider & { agents?: boolean }} */ decl) => /** @type {Promise<GroupAskOutcome>} */ (groupsOn(page)['groups.ask'](decl));

/**
 * The owner's Home, with its inbox key at the account, reaching the page as its owner's Home.
 * @param {import('node:test').TestContext} t
 * @param {ReturnType<typeof pageHost>} host
 * @param {ReturnType<typeof createBuiltinRuntime>} builtins
 */
async function ownersHome(t, host, builtins) {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const homeHost = pageHost();
  const homeDevice = await openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups, definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner') });
  t.after(() => homeDevice.app.close());
  await homeDevice.background;
  // Home's origin reaches the page as its owner's Home (server/src/log-service.ts `handleOwnerLogProxy`)
  const pageFetch = host.fetchAs('acct:owner');
  const homeFetch = async (/** @type {string} */ input, /** @type {RequestInit} */ init = {}) => {
    const url = new URL(input);
    const sub = url.pathname.split(`/_tendril/account/t/${PAGE_ID}/log/`)[1];
    if (sub === 'access') {
      const registers = await host.service.authorityRegisters(host.logId);
      return Response.json({ logId: host.logId, admissionMode: registers.admissionMode, homeLinked: host.homeSeal !== null });
    }
    if (sub === 'home-seal') return Response.json({ seal: host.homeSeal });
    return pageFetch(new URL(`_tendril/log/${sub}${url.search}`, BASE), { method: init.method, headers: init.headers, body: init.body });
  };
  let published = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})),
    inbox: async (/** @type {{ wrapKeyHex: string } | undefined} */ input) => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; },
    pages: homePageRoutes(HOME, /** @type {typeof fetch} */ (homeFetch)) }).methods;
  host.setHomeInbox((await homeMethods['homeInbox.ensure']()).inbox);
  return homeMethods;
}

test('Home lets an agent that was refused into the group that names it; the agent then publishes and reads', { timeout: 300_000 }, async t => {
  const { host, builtins, agent, openOwner, settle } = await agentMadePage();
  t.after(() => agent.app.close());
  const homeMethods = await ownersHome(t, host, builtins);
  const laptop = await openOwner();
  await settle(laptop, agent);
  await fill(laptop);
  await settle(laptop, agent);
  assert.equal(laptop.app.members().some((/** @type {{ keyringScope?: string }} */ m) => m.keyringScope === 'home'), true, 'the page is linked to Home');
  const [ownerGroup, privateGroup] = [groupOf(laptop, 'settings'), groupOf(laptop, 'private')];
  await laptop.app.close();

  // Refused, as it is today: to publish, and to let itself in
  const publish = publishOn(agent);
  await assert.rejects(publish(release(ownerGroup, 'v2')), { code: 'private_release_group_not_held' });
  await assert.rejects(groupsOn(agent)['groups.member'](ownerGroup, `account:${AGENT}`), /AUTHORITY_UNAUTHORIZED.*needs admit there/u);

  // It asks, once; a group whose declaration does not name it cannot be asked for
  assert.equal((await askTo(agent, wider)).status, 'asked');
  assert.equal((await askTo(agent, wider)).status, 'waiting');
  await assert.rejects(askTo(agent, { label: 'private', members: ['owner'], agents: false, topics: ['private'] }), { code: 'GROUP_ASK_NOT_DECLARED' });
  // Even an agent that misstates the declaration is not offered `private`: the page's own source closes it
  assert.equal((await askTo(agent, { label: 'private', members: ['owner', `account:${AGENT}`], topics: ['private'] })).status, 'asked');
  // An agent cannot answer, for itself or anyone
  await assert.rejects(groupsOn(agent)['groups.answer'](ownerGroup, `account:${AGENT}`, { allow: true }), { code: 'GROUP_ASK_OWNER' });
  assert.equal(agent.app.holdsGroup(ownerGroup), false);

  const asks = /** @type {GroupAsk[]} */ (await homeMethods['homePages.asks'](PAGE_ID));
  assert.deepEqual(asks.map(a => ({ label: a.label, member: a.member, reads: [...a.reads].sort(), closed: a.closed, publishes: a.publishes, declined: a.declined, answerable: a.answerable, unchecked: a.unchecked })), [
    { label: 'owner', member: `account:${AGENT}`, reads: ['settings', 'source'], closed: ['private'], publishes: true, declined: false, answerable: true, unchecked: false },
  ]);
  await assert.rejects(homeMethods['homePages.answerAsk'](PAGE_ID, privateGroup, `account:${AGENT}`, true), { code: 'GROUP_ASK_UNKNOWN' });

  // One answer in Home, with no device of the page open: the agent's next publish works
  const answer = /** @type {GroupAnswer} */ (await homeMethods['homePages.answerAsk'](PAGE_ID, ownerGroup, `account:${AGENT}`, true));
  assert.deepEqual(answer, { allowed: true, group: ownerGroup, member: `account:${AGENT}` });
  await publish(release(ownerGroup, 'v2'));
  assert.equal(agent.app.holdsGroup(ownerGroup), true);
  assert.deepEqual(texts(agent, 'settings'), ['dark mode'], 'what was there before is readable too');
  assert.equal(agent.app.holdsGroup(privateGroup), false);
  assert.deepEqual(texts(agent, 'private'), []);
  assert.deepEqual(await homeMethods['homePages.asks'](PAGE_ID), []);
  // The owner's next device finds what the agent published
  const phone = await openOwner();
  t.after(() => phone.app.close());
  await settle(agent, phone);
  assert.equal(phone.app.topic('tendriller.releases.g-owner')?.branches?.main?.current?.entry, 'app.mjs');
  // The agent has no key to `private` to pass on; Home does
  assert.deepEqual(texts(phone, 'private'), []);
  await homeMethods['homePages.asks'](PAGE_ID);
  await phone.app.caughtUp();
  assert.deepEqual(texts(phone, 'private'), ['dear diary']);
});

test('on the page itself: declining leaves the agent out and is remembered; someone who does not govern the page cannot answer; allowing later works', { timeout: 240_000 }, async t => {
  const { host, agent, open, openOwner, settle } = await agentMadePage();
  const owner = await openOwner();
  const guest = await open({ fetch: host.fetchAs('acct:guest') });
  t.after(async () => { for (const page of [guest, owner, agent]) await page.app.close(); });
  await settle(owner, agent, guest);
  await fill(owner);
  await settle(owner, agent, guest);
  const group = groupOf(owner, 'settings'), who = `account:${AGENT}`;
  await assert.rejects(askTo(guest, { ...wider, members: ['owner', 'account:acct:guest'] }), { code: 'GROUP_ASK_AGENTS_ONLY' });
  await askTo(agent, wider);
  await settle(owner, guest);

  // Another member sees no way to answer, and is refused
  assert.deepEqual((await asksOf(guest)).map(a => a.answerable), [false]);
  await assert.rejects(groupsOn(guest)['groups.answer'](group, who, { allow: true }), { code: 'GROUP_ASK_OWNER' });

  // The owner's page serves the same methods to its devices view
  const methods = pageOwnerExtensions(owner.app).methods;
  assert.deepEqual(await methods['groups.answer'](group, who, { allow: false }), { allowed: false, group, member: who });
  await settle(owner, agent);
  const publish = publishOn(agent);
  await assert.rejects(publish(release(group, 'v2')), { code: 'private_release_group_not_held' });
  assert.deepEqual(texts(agent, 'settings'), []);
  // Asking again does not bring the request back
  assert.equal((await askTo(agent, wider)).status, 'declined');
  await owner.app.sync();
  assert.deepEqual((await asksOf(owner)).map(a => [a.member, a.declined]), [[who, true]]);

  // The owner may still change their mind
  assert.deepEqual(await methods['groups.answer'](group, who, { allow: true }), { allowed: true, group, member: who });
  await publish(release(group, 'v2'));
  assert.deepEqual(texts(agent, 'settings'), ['dark mode']);
  assert.deepEqual(await asksOf(owner), []);
});

test('a page that saved no declaration: only the group its app is published to can be allowed', { timeout: 240_000 }, async t => {
  const { host, builtins, agent, openOwner, settle } = await agentMadePage();
  t.after(() => agent.app.close());
  const homeMethods = await ownersHome(t, host, builtins);
  const laptop = await openOwner();
  await settle(laptop, agent);
  const [ownerGroup, privateGroup] = [groupOf(laptop, 'settings'), groupOf(laptop, 'private')], who = `account:${AGENT}`;
  await publishOn(laptop)(release(ownerGroup, 'v1'));
  await settle(laptop, agent);
  // The laptop links the page to Home in the background
  for (let i = 0; host.homeSeal === null && i < 100; i += 1) { await new Promise(resolve => setTimeout(resolve, 50)); await laptop.app.sync(); }
  await settle(laptop, agent);
  await laptop.app.close();

  await askTo(agent, wider);
  await askTo(agent, { label: 'private', members: ['owner', who], topics: ['private'] });
  const asks = /** @type {GroupAsk[]} */ (await homeMethods['homePages.asks'](PAGE_ID));
  assert.deepEqual(Object.fromEntries(asks.map(a => [a.label, a.unchecked])), { owner: false, private: true });
  await assert.rejects(homeMethods['homePages.answerAsk'](PAGE_ID, privateGroup, who, true), { code: 'GROUP_ASK_UNCHECKED' });
  assert.deepEqual(await homeMethods['homePages.answerAsk'](PAGE_ID, ownerGroup, who, true), { allowed: true, group: ownerGroup, member: who });
  await publishOn(agent)(release(ownerGroup, 'v2'));
  assert.equal(agent.app.holdsGroup(privateGroup), false);
});

test('the tendril CLI turns the refusal into one request, tells the owner once, and keeps the refusal', { timeout: 240_000 }, async t => {
  const { agent, openOwner, settle } = await agentMadePage();
  const owner = await openOwner();
  const root = ownedTempDir('group-asks-');
  t.after(async () => { await owner.app.close(); await agent.app.close(); });
  await settle(owner, agent);
  const directory = join(root, 'pages/anchor');
  await mkdir(directory, { recursive: true });
  const { label: _label, ...named } = wider;
  await writeFile(join(directory, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'anchor', groups: { owner: named, private: groups.private } }));
  await writeFile(join(directory, 'domain.mjs'), `export const topics = ${JSON.stringify(topics)};\n`);
  /** @type {unknown[]} */
  const told = [];
  const workspace = /** @type {Parameters<typeof askToJoinGroup>[0]} */ (/** @type {unknown} */ ({
    root, page: async () => ({ id: PAGE_ID, slug: 'anchor' }),
    client: async () => ({ page: () => ({ request: async (/** @type {string} */ path, /** @type {{ body: unknown }} */ { body }) => { told.push([path, body]); return { notified: 1 }; } }) }),
  }));
  const methods = groupsOn(agent);
  const session = { extensions: { call: async (/** @type {string} */ name, /** @type {unknown[]} */ args) => methods[name](...args) } };
  const [ownerGroup, privateGroup] = [groupOf(agent, 'settings'), groupOf(agent, 'private')];
  const refusal = Object.assign(new Error('No key.'), { code: 'private_release_group_not_held' });
  const ask = (/** @type {string} */ group) => askToJoinGroup(workspace, 'anchor', session, group, refusal);

  const first = await ask(ownerGroup);
  assert.deepEqual([first.code, first.request], ['private_release_group_not_held', 'asked']);
  assert.match(first.message, /^No key\. The page's owner has been asked to let this agent in/u);
  assert.equal((await ask('owner')).request, 'waiting', 'by its label too');
  assert.deepEqual(told, [['/attention', { kind: 'ask' }]]);
  // tendril.json closes this one to agents: nothing is asked
  assert.equal(await ask(privateGroup), refusal);
  await owner.app.sync();
  assert.deepEqual((await asksOf(owner)).map(a => a.label), ['owner']);
  await groupsOn(owner)['groups.answer'](ownerGroup, `account:${AGENT}`, { allow: false });
  await agent.app.sync();
  assert.equal((await ask(ownerGroup)).request, 'declined');
});
