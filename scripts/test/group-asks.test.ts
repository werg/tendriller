// An agent the page's group names asks to be let in (session/log-group-asks.ts), and the owner
// answers: from Home, as the page's Home keyring with no device of the page open, or on the page.
// The page is as an agent makes one for its owner: it administers the page, and holds neither the
// `source` group (the page's source and what stands below it) nor the `private` one (`agents: false`).
import { approvesNewcomers } from '../../contract/page-rules.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryBytesStore, createBuiltinRuntime, createLogIdentity } from '@chronolog/peer-session/log-service';
import { groupExtensions, pageOwnerExtensions } from '../../session/log-admission.ts';
import { homeExtensions, homePageRoutes } from '../../session/log-home.ts';
import { sourceExtensions } from '../../session/log-source.ts';
import { createSourceRepo } from '../../contract/source.ts';
import { privateReleaseExtensions } from '../../contract/private-publication.ts';
import { askToJoinGroup } from '../../tools/cli/lib/page-groups.ts';
import type { GroupAsk, GroupAnswer, GroupAskOutcome } from '../../session/log-group-asks.ts';
import { BASE, handKeys, imports as notesImports, openLogPage, pageHost, topics as notesTopics, type TestPage } from './helpers/log-page-host.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

const HOME = 'https://home.test/', PAGE_ID = 'abcdefghijkl';
const AGENT = 'agent:anchor';
const imports = { ...notesImports, 'app/settings': notesImports['app/notes'], 'app/private': notesImports['app/notes'] };
// A group holds the topic of its name and all below it
const topics = { ...notesTopics, 'source/settings': { module: 'app/settings', initialState: [] }, private: { module: 'app/private', initialState: [] } };
const groups = {
  source: { members: ['owner'] },
  private: { members: ['owner'], agents: false },
};
/** What the agent's workspace declares now: the `source` group names it. */
const wider = { label: 'source', members: ['owner', `account:${AGENT}`] };
const add = (text: string) => ({ command: 'add', arguments: { text } });
const texts = (page: TestPage, topic: string): string[] => ((page.app.topic(topic) ?? []) as Array<{ text: string }>).map(n => n.text);
const release = (group: string, text: string) => ({ group, branch: 'main', entry: 'app.mjs', files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(text) }] });

/** The page: made by the agent, opened by its owner, who writes to both groups and keeps its source there. */
async function agentMadePage() {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add(AGENT);
  host.managers.add(AGENT);
  host.claim('acct:owner');
  const open = async (options: Partial<Parameters<typeof openLogPage>[0]>): Promise<TestPage> => {
    const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, groups, builtins, syncIntervalMs: 0, ...options });
    await page.background;
    return page;
  };
  const agent = await open({ fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('anchor') });
  const openOwner = () => open({ fetch: host.fetchAs('acct:owner') });
  const settle = async (...pages: TestPage[]): Promise<void> => {
    for (const page of pages) await handKeys(page);
    for (const page of pages) await page.app.caughtUp();
  };
  return { host, builtins, agent, open, openOwner, settle };
}

/** The owner's device writes to both groups and commits `tendril.json` as the page was made. */
async function fill(owner: TestPage): Promise<void> {
  await (await owner.app.write('source/settings', 'add', add('dark mode'))).finalized();
  await (await owner.app.write('private', 'add', add('dear diary'))).finalized();
  const source = sourceExtensions(owner.app).methods;
  await source['source.init']('source');
  const repo = createSourceRepo({
    content: owner.app.content,
    operations: owner.app.operations,
    submit: (input: unknown) => owner.app.submit(input),
    query: (topic: string, input: unknown) => owner.app.query(topic, input),
    identity: { publicKey: owner.app.publicKeyHex },
    extensions: {
      call: async (name: keyof typeof source, args: unknown[]) =>
        (source[name] as (...callArgs: unknown[]) => unknown)(...args),
    },
  } as Parameters<typeof createSourceRepo>[0]);
  await repo.commit({ files: { 'tendril.json': new TextEncoder().encode(JSON.stringify({ format: 'tendriller-page/v1', name: 'anchor', groups })) }, ref: 'refs/heads/main', message: 'Page' });
}

/** The device's group methods, as the page's worker serves them by name. */
const groupsOn = (page: TestPage): Record<string, (...args: unknown[]) => Promise<unknown>> =>
  groupExtensions(page.app).methods as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
const publishOn = (page: TestPage) => (input: ReturnType<typeof release>): Promise<unknown> =>
  Promise.resolve(privateReleaseExtensions(page.app).methods['privatePub.publish'](input));
const groupOf = (page: TestPage, topic: string): string => page.app.groupOfTopic(topic) as string;
const asksOf = (page: TestPage): Promise<GroupAsk[]> => groupsOn(page)['groups.asks']() as Promise<GroupAsk[]>;
const askTo = (page: TestPage, decl: typeof wider & { agents?: boolean }): Promise<GroupAskOutcome> =>
  groupsOn(page)['groups.ask'](decl) as Promise<GroupAskOutcome>;

/** The owner's Home, with its inbox key at the account, reaching the page as its owner's Home. */
async function ownersHome(t: TestContext, host: ReturnType<typeof pageHost>, builtins: ReturnType<typeof createBuiltinRuntime>) {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const homeHost = pageHost();
  const homeDevice = await openLogPage({
    base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics,
    groups: home.groups, definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner'),
  });
  t.after(() => homeDevice.app.close());
  await homeDevice.background;
  // Home's origin reaches the page as its owner's Home (server/src/log-service.ts `handleOwnerLogProxy`)
  const pageFetch = host.fetchAs('acct:owner');
  const homeFetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const sub = url.pathname.split(`/_tendril/account/t/${PAGE_ID}/log/`)[1];
    if (sub === 'access') {
      const registers = await host.service.authorityRegisters(present(host.logId));
      return Response.json({ logId: host.logId, approvesNewcomers: approvesNewcomers(registers), homeLinked: host.homeSeal !== null });
    }
    if (sub === 'home-seal') return Response.json({ seal: host.homeSeal });
    return pageFetch(new URL(`_tendril/log/${sub}${url.search}`, BASE), { method: init.method, headers: init.headers, body: init.body });
  };
  let published: string | null = null;
  const homeMethods = homeExtensions(homeDevice.app, {
    identity: homeDevice.identity,
    backup: fake(async () => ({})),
    inbox: async (input?: { wrapKeyHex: string }) => {
      if (input) published = input.wrapKeyHex;
      return { wrapKeyHex: published };
    },
    pages: homePageRoutes(HOME, homeFetch as typeof fetch),
  }).methods;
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
  assert.equal(laptop.app.members().some((m: { keyringScope?: string }) => m.keyringScope === 'home'), true, 'the page is linked to Home');
  const [sourceGroup, privateGroup] = [groupOf(laptop, 'source/settings'), groupOf(laptop, 'private')];
  await laptop.app.close();

  // Refused, as it is today: to publish, and to let itself in
  const publish = publishOn(agent);
  await assert.rejects(publish(release(sourceGroup, 'v2')), { code: 'private_release_group_not_held' });
  await assert.rejects(groupsOn(agent)['groups.member'](sourceGroup, `account:${AGENT}`), /AUTHORITY_UNAUTHORIZED.*it takes admit on keys:/u);

  // It asks, once; a group whose declaration does not name it cannot be asked for
  assert.equal((await askTo(agent, wider)).status, 'asked');
  assert.equal((await askTo(agent, wider)).status, 'waiting');
  await assert.rejects(askTo(agent, { label: 'private', members: ['owner'], agents: false }), { code: 'GROUP_ASK_NOT_DECLARED' });
  // Even an agent that misstates the declaration is not offered `private`: the page's own source closes it
  assert.equal((await askTo(agent, { label: 'private', members: ['owner', `account:${AGENT}`] })).status, 'asked');
  // An agent cannot answer, for itself or anyone
  await assert.rejects(groupsOn(agent)['groups.answer'](sourceGroup, `account:${AGENT}`, { allow: true }), { code: 'GROUP_ASK_OWNER' });
  assert.equal(agent.app.holdsGroup(sourceGroup), false);

  const asks = await homeMethods['homePages.asks'](PAGE_ID) as GroupAsk[];
  assert.deepEqual(asks.map(a => ({ label: a.label, member: a.member, reads: [...a.reads].sort(), closed: a.closed, publishes: a.publishes, declined: a.declined, answerable: a.answerable, unchecked: a.unchecked })), [
    { label: 'source', member: `account:${AGENT}`, reads: ['source', 'source/settings'], closed: ['private'], publishes: true, declined: false, answerable: true, unchecked: false },
  ]);
  await assert.rejects(homeMethods['homePages.answerAsk'](PAGE_ID, privateGroup, `account:${AGENT}`, true), { code: 'GROUP_ASK_UNKNOWN' });

  // One answer in Home, with no device of the page open: the agent's next publish works
  const answer = await homeMethods['homePages.answerAsk'](PAGE_ID, sourceGroup, `account:${AGENT}`, true) as GroupAnswer;
  assert.deepEqual(answer, { allowed: true, group: sourceGroup, member: `account:${AGENT}` });
  await publish(release(sourceGroup, 'v2'));
  assert.equal(agent.app.holdsGroup(sourceGroup), true);
  assert.deepEqual(texts(agent, 'source/settings'), ['dark mode'], 'what was there before is readable too');
  assert.equal(agent.app.holdsGroup(privateGroup), false);
  assert.deepEqual(texts(agent, 'private'), []);
  assert.deepEqual(await homeMethods['homePages.asks'](PAGE_ID), []);
  // The owner's next device finds what the agent published
  const phone = await openOwner();
  t.after(() => phone.app.close());
  await settle(agent, phone);
  assert.equal(phone.app.topic('source/tendriller.releases')?.branches?.main?.current?.entry, 'app.mjs');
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
  const group = groupOf(owner, 'source/settings'), who = `account:${AGENT}`;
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
  assert.deepEqual(texts(agent, 'source/settings'), []);
  // Asking again does not bring the request back
  assert.equal((await askTo(agent, wider)).status, 'declined');
  await owner.app.sync();
  assert.deepEqual((await asksOf(owner)).map(a => [a.member, a.declined]), [[who, true]]);

  // The owner may still change their mind
  assert.deepEqual(await methods['groups.answer'](group, who, { allow: true }), { allowed: true, group, member: who });
  await publish(release(group, 'v2'));
  assert.deepEqual(texts(agent, 'source/settings'), ['dark mode']);
  assert.deepEqual(await asksOf(owner), []);
});

test('a page that saved no declaration: only the group its app is published to can be allowed', { timeout: 240_000 }, async t => {
  const { host, builtins, agent, openOwner, settle } = await agentMadePage();
  t.after(() => agent.app.close());
  const homeMethods = await ownersHome(t, host, builtins);
  const laptop = await openOwner();
  await settle(laptop, agent);
  const [sourceGroup, privateGroup] = [groupOf(laptop, 'source/settings'), groupOf(laptop, 'private')], who = `account:${AGENT}`;
  await publishOn(laptop)(release(sourceGroup, 'v1'));
  await settle(laptop, agent);
  // The laptop links the page to Home in the background
  for (let i = 0; host.homeSeal === null && i < 100; i += 1) { await new Promise(resolve => setTimeout(resolve, 50)); await laptop.app.sync(); }
  await settle(laptop, agent);
  await laptop.app.close();

  await askTo(agent, wider);
  await askTo(agent, { label: 'private', members: ['owner', who] });
  const asks = await homeMethods['homePages.asks'](PAGE_ID) as GroupAsk[];
  assert.deepEqual(Object.fromEntries(asks.map(a => [a.label, a.unchecked])), { source: false, private: true });
  await assert.rejects(homeMethods['homePages.answerAsk'](PAGE_ID, privateGroup, who, true), { code: 'GROUP_ASK_UNCHECKED' });
  assert.deepEqual(await homeMethods['homePages.answerAsk'](PAGE_ID, sourceGroup, who, true), { allowed: true, group: sourceGroup, member: who });
  await publishOn(agent)(release(sourceGroup, 'v2'));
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
  await writeFile(join(directory, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'anchor', groups: { source: named, private: groups.private } }));
  await writeFile(join(directory, 'domain.mjs'), `export const topics = ${JSON.stringify(topics)};\n`);
  const told: unknown[] = [];
  const workspace = {
    root,
    page: async () => ({ id: PAGE_ID, slug: 'anchor' }),
    client: async () => ({
      page: () => ({
        request: async (path: string, { body }: { body: unknown }) => { told.push([path, body]); return { notified: 1 }; },
      }),
    }),
  } as unknown as Parameters<typeof askToJoinGroup>[0];
  const methods = groupsOn(agent);
  const session = { extensions: { call: async (name: string, args: unknown[]) => methods[name](...args) } };
  const [sourceGroup, privateGroup] = [groupOf(agent, 'source/settings'), groupOf(agent, 'private')];
  const refusal = Object.assign(new Error('No key.'), { code: 'private_release_group_not_held' });
  const ask = (group: string) => askToJoinGroup(workspace, 'anchor', session, group, refusal);

  const first = await ask(sourceGroup);
  assert.deepEqual([first.code, first.request], ['private_release_group_not_held', 'asked']);
  assert.match(first.message, /^No key\. The page's owner has been asked to let this agent in/u);
  assert.equal((await ask('source')).request, 'waiting', 'by its label too');
  assert.deepEqual(told, [['/attention', { kind: 'ask' }]]);
  // tendril.json closes this one to agents: nothing is asked
  assert.equal(await ask(privateGroup), refusal);
  await owner.app.sync();
  assert.deepEqual((await asksOf(owner)).map(a => a.label), ['source']);
  await groupsOn(owner)['groups.answer'](sourceGroup, `account:${AGENT}`, { allow: false });
  await agent.app.sync();
  assert.equal((await ask(sourceGroup)).request, 'declined');
});
