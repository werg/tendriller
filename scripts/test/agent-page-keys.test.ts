// An agent's page keys when the owner's device leaves right after admitting it (the chaos
// membership failure, seed 31: the setup closed the owner tab as soon as the agent could author,
// the restarted agent held no key of the page's group, so its writes stayed pending with
// MISSING_GROUP_KEY, it could deliver nothing to the owner's next device, and its key state said
// `ready` throughout). The page logs here keep a real settlement window (the helper's 3 s slack), so
// a delivery that waited for the admission to settle would not have happened by the time the owner
// leaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createLogIdentity, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { pageStatus } from '../../session/page-session.ts';
import { admissionExtensions } from '../../session/log-admission.ts';
import { BASE, handKeys, imports, openLogPage, pageHost, topics, type TestPage } from './helpers/log-page-host.ts';
import { fake } from './helpers/fake.ts';

const add = (text: string) => ({ command: 'add', arguments: { text } });

async function world() {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add('agent:a1');
  host.managers.add('agent:a1');
  const ownerStore = new MemoryBytesStore();
  const openOwner = (store: MemoryBytesStore = ownerStore) =>
    openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const agentStore = new MemoryBytesStore();
  const agentIdentity = createLogIdentity();
  const openAgent = () => openLogPage({
    base: BASE,
    store: agentStore,
    imports,
    topics,
    fetch: host.fetchAs(null),
    builtins,
    syncIntervalMs: 0,
    identity: agentIdentity,
    ...host.agentRoutes('a1'),
  });
  return { host, openOwner, openAgent };
}

/** Sync until nothing waits (a pass that opens a key leaves the writes it held for the next one). */
async function settle(page: TestPage, passes = 4): Promise<void> {
  for (let i = 0; i < passes && (page.app.status.pendingOperations > 0 || page.app.status.syncError); i++) {
    await page.app.sync();
  }
  await page.app.sync();
}

test('an agent the owner admits holds the page key before the owner leaves; restarted, it writes and keys the owner\'s next device', { timeout: 60_000 }, async () => {
  const { openOwner, openAgent } = await world();
  const owner = await openOwner();
  const agent = await openAgent();
  assert.equal(agent.joined, true);
  assert.equal(agent.app.status.canAuthor, true, 'the attested join lets the agent author at once');
  assert.equal(pageStatus(agent.app).keyState, 'missing-keys', 'joined, but no member sealed it the page key yet');
  // The owner's device folds the join, gives the agent its role, confirms its device (Line 15) and seals it the key; then it leaves
  await owner.app.sync();
  await owner.refreshRoles();
  await owner.app.confirmDevice(agent.app.id);
  await owner.app.close();
  await agent.app.sync();
  assert.ok(agent.app.can('deliver_keys'), 'the agent keys new devices');
  assert.equal(pageStatus(agent.app).keyState, 'ready', 'the owner sealed the key without waiting for the admission to settle');
  await agent.app.close();

  // The agent restarts on its own store with nobody else online and writes
  const restarted = await openAgent();
  await restarted.app.write('notes', 'add', add('from the agent'));
  await settle(restarted);
  assert.equal(restarted.app.status.syncError, null);
  assert.equal(restarted.app.status.pendingOperations, 0, 'the write reached the service');
  assert.equal(pageStatus(restarted.app).keyState, 'ready');
  // A new device of the owner's account joins; the agent seals it the key
  const laptop = await openOwner(new MemoryBytesStore());
  assert.equal(laptop.joined, true);
  await restarted.app.sync();
  await laptop.app.sync();
  assert.equal(pageStatus(laptop.app).keyState, 'ready');
  assert.deepEqual(laptop.app.topic('notes').map((n: { text: string }) => n.text), ['from the agent']);
  for (const s of [restarted, laptop]) await s.app.close();
});

test('an agent the owner left before keying it says missing-keys while its writes wait, and sends them once the owner returns', { timeout: 60_000 }, async () => {
  const { openOwner, openAgent } = await world();
  const owner = await openOwner();
  await owner.app.close();
  const agent = await openAgent();
  assert.equal(agent.joined, true);
  await agent.app.write('notes', 'add', add('waits for a key'));
  await agent.app.sync();
  assert.match(agent.app.status.syncError ?? '', /^MISSING_GROUP_KEY/u, 'nobody online holds the key');
  assert.equal(agent.app.status.pendingOperations, 1);
  // Chronolog names the key the queued write needs (`missingKeys`), so `awaitingKeys` says it too
  assert.equal(agent.app.status.awaitingKeys, true, 'the queued write waits for a key');
  assert.equal(agent.app.status.missingKeys.length, 1);
  assert.equal(pageStatus(agent.app).keyState, 'missing-keys', 'the device needs a group key it does not hold');
  // A remote session (a tab, an attached terminal) sees only the status: the sync error says it too
  assert.equal(pageStatus(fake<Parameters<typeof pageStatus>[0]>({ isMember: () => true }), agent.app.status).keyState, 'missing-keys');
  // The owner's device comes back and seals the agent the key: the write goes out
  const back = await openOwner();
  await back.app.sync();
  await settle(agent);
  assert.equal(agent.app.status.syncError, null);
  assert.equal(agent.app.status.pendingOperations, 0);
  assert.equal(pageStatus(agent.app).keyState, 'ready');
  await back.app.sync();
  assert.deepEqual(back.app.topic('notes').map((n: { text: string }) => n.text), ['waits for a key']);
  for (const s of [agent, back]) await s.app.close();
});

test('waiting for keys counts only the groups a device is entitled to: an agent left out of an owner-only journal is ready, a new owner device waits until keyed', { timeout: 60_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const open = (fetch: typeof globalThis.fetch, extra: Partial<Parameters<typeof openLogPage>[0]> = {}) =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch, ...extra });
  const waiting = async (page: TestPage): Promise<boolean> =>
    (await admissionExtensions(page.app).methods['admission.state']()).waitingForKeys;
  host.agents.add('agent:a1');
  const owner = await open(host.fetchAs('acct:owner'));
  const agent = await open(host.fetchAs(null), { identity: createLogIdentity(), ...host.agentRoutes('a1') });
  await handKeys(owner);
  await agent.app.sync();
  const journal = agent.app.groupOfTopic('journal');
  assert.equal(owner.app.holdsGroup(journal), true);
  assert.ok(owner.app.session.authority.latest().registers.groups.get(journal)?.currentEpoch, 'the owner keyed the journal');
  assert.equal(agent.app.holdsGroup(journal), false);
  assert.equal(await waiting(agent), false, 'the agent holds the page key; the journal is not its to wait for');
  // A new device of the owner's account is entitled to the journal: it waits until a member keys it
  const laptop = await open(host.fetchAs('acct:owner'));
  assert.equal(laptop.app.holdsGroup(journal), true);
  assert.equal(await waiting(laptop), true, 'joined, with no key yet');
  await handKeys(owner);
  await laptop.app.sync();
  assert.equal(await waiting(laptop), false);
  assert.equal(await waiting(agent), false);
  for (const s of [owner, agent, laptop]) await s.app.close();
});
