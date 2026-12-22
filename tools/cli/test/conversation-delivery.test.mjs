import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { assessConversationDelivery, declaresConversation, pageConversationPolicy,
  readConversationReport, recordConversationReport, recordConversationDeclaration,
  readPreparedConversationDeclaration, monitorConversationDelivery } from '../lib/conversation-delivery.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('interactive pages fail loudly until a receiver is observed, but explicit passive pages do not', () => {
  assert.equal(declaresConversation({ commands: { agentMessage: {} } }), true);
  assert.equal(declaresConversation({ queries: [{ name: 'agentFeed' }] }), true);
  assert.equal(declaresConversation({ commands: [{ name: 'putNote' }] }), false);
  assert.equal(declaresConversation(null), null);
  const title = assessConversationDelivery({ declared: true, policy: { route: 'signed-webhook' } });
  assert.equal(title.conversationWake, 'not-established');
  assert.equal(title.finding.severity, 'error');
  assert.match(title.finding.nextAction, /signed-webhook\.mjs/);
  assert.equal(assessConversationDelivery({ declared: true, policy: { passive: true } }).conversationWake, 'opted-out');
  assert.equal(assessConversationDelivery({ declared: false }).conversationWake, 'not-applicable');
  assert.equal(assessConversationDelivery({ declared: true, observedAt: 100, now: 100_000 }).conversationWake, 'not-established');
  assert.equal(assessConversationDelivery({ declared: true, observedAt: 100, now: 200 }).conversationWake, 'listener-observed');
});

test('workspace diagnostics retain declaration but do not use receiver evidence from another page', async t => {
  const root = ownedTempDir('tendril-delivery-');
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'pages', 'review'), { recursive: true });
  const policyFile = join(root, 'pages', 'review', 'conversation-delivery.json');
  await writeFile(policyFile, '{"mode":"listen","route":"codex"}');
  await recordConversationDeclaration(root, 'review', { pageId: 'first', declared: true });
  await recordConversationReport(root, 'review', ({ pageId: 'first', observedAt: Date.now() }));
  assert.equal((await readConversationReport(root, 'review', { pageId: 'first' })).conversationWake, 'listener-observed');
  const unrelated = await readConversationReport(root, 'review', { pageId: 'second' });
  assert.equal(unrelated.conversationWake, 'not-established');
  assert.match(unrelated.finding.nextAction, /codex-queue\.mjs/);
  await writeFile(policyFile, '{"mode":"passive","secret":"not-valid-config"}');
  assert.equal((await pageConversationPolicy(root, 'review')).invalid, true);
  assert.match((await readConversationReport(root, 'review', { pageId: 'second' })).finding.nextAction, /Fix pages/);
});

async function workspace(t) {
  const root = ownedTempDir('tendril-delivery-');
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test('declaration update cannot replace newer monitor evidence or retain a stale chat diagnostic', async t => {
  const root = await workspace(t), pageId = 'aaaaaaaaaaaa', slug = 'review';
  await recordConversationDeclaration(root, slug, { pageId, declared: true });
  const before = await readConversationReport(root, slug, { pageId });
  assert.equal(before.conversationWake, 'not-established');
  const observedAt = Date.now();
  // Force the problematic interleaving: the monitor commits after the
  // publisher's read and before the publisher commits its declaration.
  await recordConversationReport(root, slug, ({ pageId, observedAt }));
  await recordConversationDeclaration(root, slug, { pageId, declared: true });
  assert.equal((await readConversationReport(root, slug, { pageId })).observedAt, observedAt);
  await monitorConversationDelivery({}, { root, pageId, slug, declared: false,
    signal: new AbortController().signal, report: () => assert.fail('No watcher for a non-chat page') });
  assert.equal((await readConversationReport(root, slug, { pageId })).conversationWake, 'not-applicable');
  assert.equal((await readConversationReport(root, slug, { pageId, declared: true })).conversationWake, 'listener-observed');
});

test('first workspace status can use the initialized local page description before a monitor has run', async t => {
  const root = await workspace(t), pageId = 'aaaaaaaaaaaa', slug = 'review';
  const pages = join(root, '.tendriller', 'pages'), directory = join(pages, pageId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'host-configuration.json'), JSON.stringify({ tools: { commands: [{ name: 'agentMessage' }] } }));
  const declared = await readPreparedConversationDeclaration(pages, { id: pageId, initialized: true });
  assert.equal(declared, true);
  assert.equal((await readConversationReport(root, slug, { pageId, preparedDeclaration: declared })).finding.code,
    'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.equal(await readPreparedConversationDeclaration(pages, { id: pageId, initialized: false }), null);
  assert.equal((await readConversationReport(root, slug, { pageId })).conversationWake, 'unknown');
});

test('monitor reports a missing presence helper instead of calling the receiver absent', async t => {
  const root = await workspace(t), pageId = 'aaaaaaaaaaaa', slug = 'review', events = [];
  await monitorConversationDelivery({ presence: { available: true } }, {
    root, pageId, slug, declared: true, signal: new AbortController().signal, report: value => events.push(value),
    loadPresence: async path => {
      assert.equal(path, root);
      throw new Error('test module missing');
    },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].conversationDelivery.conversationWake, 'check-unavailable');
  const status = await readConversationReport(root, slug, { pageId });
  assert.equal(status.finding.code, 'CONVERSATION_RECEIVER_CHECK_UNAVAILABLE');
  assert.match(status.finding.nextAction, /@tendriller\/kit/);
});

test('monitor binds live evidence to the workspace signer and explains a closed stream', async t => {
  const root = await workspace(t), pageId = 'aaaaaaaaaaaa', slug = 'review', events = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let stopped;
  const done = new Promise(resolve => { stopped = resolve; });
  let publish;
  await monitorConversationDelivery({ identity: { publicKey: 'ours' }, presence: { available: true } }, {
    root, pageId, slug, declared: true, signal: lifetime.signal, report: value => events.push(value.conversationDelivery),
    loadPresence: async () => ({ watchAgentsPresence(_session, { onChange }) { publish = onChange; return { done }; } }),
  });
  const awaitEvents = async count => {
    const expiry = Date.now() + 2000;
    while (events.length < count) {
      assert(Date.now() < expiry, 'expected receiver update not observed');
      await sleep(5);
    }
  };
  publish({ other: { chatReceiverActive: true } });
  await awaitEvents(1);
  assert.equal(events[0].conversationWake, 'not-established');
  publish({ ours: { chatReceiverActive: true } });
  await awaitEvents(2);
  assert.equal(events[1].conversationWake, 'listener-observed');
  stopped();
  await awaitEvents(3);
  assert.equal(events[2].conversationWake, 'check-unavailable');
  assert.match(events[2].finding.nextAction, /stream ended/);
});

test('tendril.json conversationDelivery and project-hub on-demand policy work without sidecar files', async t => {
  const root = await workspace(t);
  // 1. tendril.json "conversationDelivery": "passive"
  await mkdir(join(root, 'pages', 'anchor'), { recursive: true });
  await writeFile(join(root, 'pages', 'anchor', 'tendril.json'), JSON.stringify({ name: 'Daily Anchor', conversationDelivery: 'passive' }));
  assert.equal((await pageConversationPolicy(root, 'anchor')).passive, true);
  assert.equal((await readConversationReport(root, 'anchor', { pageId: 'aaaaaaaaaaaa', declared: true })).conversationWake, 'opted-out');

  // 2. project-hub instance defaults to on-demand without error finding when idle, and upgrades to listener-observed when attached
  await mkdir(join(root, 'pages', 'hub'), { recursive: true });
  await writeFile(join(root, 'pages', 'hub', 'instance.json'), JSON.stringify({ template: 'project-hub', templateVersion: '1.0.0' }));
  const hubIdle = await readConversationReport(root, 'hub', { pageId: 'bbbbbbbbbbbb', declared: true });
  assert.equal(hubIdle.conversationWake, 'on-demand');
  assert.equal(hubIdle.finding, undefined);
  await recordConversationReport(root, 'hub', ({ pageId: 'bbbbbbbbbbbb', observedAt: Date.now() }));
  assert.equal((await readConversationReport(root, 'hub', { pageId: 'bbbbbbbbbbbb', declared: true })).conversationWake, 'listener-observed');

  // 3. tendril.json "conversationDelivery": { mode: "listen", route: "codex" } still requires live confirmation
  await mkdir(join(root, 'pages', 'inbox'), { recursive: true });
  await writeFile(join(root, 'pages', 'inbox', 'tendril.json'), JSON.stringify({ name: 'Inbox', conversationDelivery: { mode: 'listen', route: 'codex' } }));
  const inbox = await readConversationReport(root, 'inbox', { pageId: 'cccccccccccc', declared: true });
  assert.equal(inbox.conversationWake, 'not-established');
  assert.equal(inbox.finding.code, 'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.match(inbox.finding.nextAction, /codex-queue\.mjs/);
});

test('monitor refreshes observedAt while a live receiver stays steady and stops refreshing once it stops', async t => {
  const root = await workspace(t), pageId = 'dddddddddddd', slug = 'steady', events = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let publish;
  await monitorConversationDelivery({ identity: { publicKey: 'ours' }, presence: { available: true } }, {
    root, pageId, slug, declared: true, signal: lifetime.signal, keepaliveMs: 25,
    report: value => events.push(value.conversationDelivery),
    loadPresence: async () => ({ watchAgentsPresence(_session, { onChange }) { publish = onChange; return { done: new Promise(() => {}) }; } }),
  });
  publish({ ours: { chatReceiverActive: true } });
  await sleep(15);
  const first = (await readConversationReport(root, slug, { pageId })).observedAt;
  assert.ok(Number.isSafeInteger(first));
  await sleep(45);
  const refreshed = (await readConversationReport(root, slug, { pageId })).observedAt;
  assert.ok(Number.isSafeInteger(refreshed) && refreshed > first, 'keepalive refreshed observedAt without extra presence churn');
  publish({ ours: { chatReceiverActive: false } });
  await sleep(15);
  const stopped = await readConversationReport(root, slug, { pageId });
  assert.equal(stopped.conversationWake, 'not-established');
  await sleep(45);
  assert.equal((await readConversationReport(root, slug, { pageId })).conversationWake, 'not-established', 'keepalive stays stopped after receiver exits');
});

test('real IPC owner + attached client propagates agent presence into monitorConversationDelivery without clobbering sections', async t => {
  const { serveLogApplication, connectLogApplication } = await import('@chronolog/peer-session/log-service');
  const { pageSession } = await import('../../../session/page-session.mjs');
  const { announceAgentPresence, watchAgentsPresence } = await import('../../../docs/tutorial/shared/helpers/agent-requests.mjs');
  const root = await workspace(t), pageId = 'eeeeeeeeeeee', slug = 'ipc-live';
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());

  // Minimal owner app implementing the exact LogPresence local onChange + state contract over real MessageChannel IPC.
  const ownerKey = 'a'.repeat(64);
  let state = null;
  const presenceListeners = new Set();
  const statusListeners = new Set();
  const ownerApp = {
    applicationId: pageId,
    logId: pageId,
    profileId: 'test',
    publicKeyHex: ownerKey,
    genesis: { domains: [] },
    session: { topicNames: () => [] },
    status: { online: true, canAuthor: true, awaitingKeys: false, lastSyncAtMs: Date.now() },
    isMember: () => true,
    can: () => true,
    roles: () => [{ name: 'admin' }],
    groups: () => [],
    holdsGroup: () => true,
    groupOfTopic: () => null,
    topic: () => undefined,
    topics: () => [],
    members: () => [{ principalHex: ownerKey, role: 'admin' }],
    onStatus: fn => { statusListeners.add(fn); return () => statusListeners.delete(fn); },
    onChange: () => () => {},
    operations: { get: async () => null, retry: async () => null, subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    peers: { list: () => [], onChange: () => () => {} },
    presence: {
      enabled: true,
      get state() { return state; },
      list: () => [],
      entries: () => [],
      online: () => [],
      members: () => [],
      set: async next => {
        state = next ?? null;
        for (const fn of presenceListeners) fn([]);
      },
      clear: async () => {
        state = null;
        for (const fn of presenceListeners) fn([]);
      },
      onChange: fn => { presenceListeners.add(fn); return () => presenceListeners.delete(fn); },
    },
    close: async () => {},
  };

  const { port1, port2 } = new MessageChannel();
  const stopServe = serveLogApplication(fake(ownerApp), port1, { access: 'admin' });
  t.after(() => {
    stopServe();
    port1.close();
    port2.close();
  });
  const remote = await connectLogApplication(port2, { timeoutMs: 5000 });
  t.after(async () => {
    await Promise.resolve(remote.close?.()).catch(() => {});
  });

  const ownerSession = pageSession(/** @type {import('../../../session/page-session.mjs').LogSession} */ (fake(ownerApp)), { applicationId: pageId });
  const attachedSession = pageSession(remote, { applicationId: pageId });

  // Owner sets its `who` section first; attached consumer announces its `agent` card over real IPC.
  await ownerSession.presence.set('who', { label: 'OwnerHost', kind: 'agent' });

  const events = [];
  await monitorConversationDelivery(ownerSession, {
    root,
    pageId,
    slug,
    declared: true,
    signal: lifetime.signal,
    keepaliveMs: 40,
    report: value => events.push(value.conversationDelivery),
    // The CLI loads this module at run time and types only the part of the session it reads
    loadPresence: async () => ({ watchAgentsPresence: /** @type {import('../lib/conversation-delivery.mjs').WatchPresence} */ (/** @type {unknown} */ (watchAgentsPresence)) }),
  });

  const announcement = announceAgentPresence(attachedSession, {
    consumerId: 'chat-bridge-test',
    role: 'conversation',
    topics: ['chat'],
    handle: 'chronos',
    signal: lifetime.signal,
  });
  t.after(() => announcement.close());

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const snap = await readConversationReport(root, slug, { pageId });
    if (snap.conversationWake === 'listener-observed') break;
    await sleep(15);
  }
  const live = await readConversationReport(root, slug, { pageId });
  assert.equal(live.conversationWake, 'listener-observed', `Expected listener-observed over real IPC, got: ${JSON.stringify(live)}`);
  assert.deepEqual(ownerSession.presence.section('who'), { label: 'OwnerHost', kind: 'agent' }, 'Attached consumer must not clobber owner who section');
  assert.equal(/** @type {{ handle?: string } | undefined} */ (ownerSession.presence.section('agent'))?.handle, 'chronos', 'Owner observes attached consumer agent section');
  assert.deepEqual(attachedSession.presence.section('who'), { label: 'OwnerHost', kind: 'agent' }, 'Attached consumer observes owner who section');
});
