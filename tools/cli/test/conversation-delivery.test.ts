import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import {
  assessDotDeliveryStages,
  pageConversationPolicy,
  readConversationReport,
  recordConversationReport,
  recordConversationDeclaration,
  recordDotRehearsal,
  readPreparedConversationDeclaration,
  monitorConversationDelivery,
  validateDotRehearsal,
  type DotRehearsalEvidence,
  type WatchPresence,
} from '../lib/conversation-delivery.ts';
import type { LogSession } from '../../../session/page-session.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';

test('workspace diagnostics retain declaration but do not use receiver evidence from another page', async (t) => {
  const root = ownedTempDir('tendril-delivery-');
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'pages', 'review'), { recursive: true });
  const policyFile = join(root, 'pages', 'review', 'conversation-delivery.json');
  await writeFile(policyFile, '{"mode":"listen","route":"codex"}');
  await recordConversationDeclaration(root, 'review', { pageId: 'first', declared: true });
  await recordConversationReport(root, 'review', { pageId: 'first', observedAt: Date.now() });
  assert.equal((await readConversationReport(root, 'review', { pageId: 'first' })).conversationWake, 'listener-observed');
  const unrelated = await readConversationReport(root, 'review', { pageId: 'second' });
  assert.equal(unrelated.conversationWake, 'not-established');
  assert.ok(unrelated.finding);
  assert.match(unrelated.finding.nextAction, /codex-queue\.ts/);
  await writeFile(policyFile, '{"mode":"passive","secret":"not-valid-config"}');
  assert.equal((await pageConversationPolicy(root, 'review')).invalid, true);
  assert.match((await readConversationReport(root, 'review', { pageId: 'second' })).finding?.nextAction ?? '', /Fix pages/);
});

async function workspace(t: TestContext): Promise<string> {
  const root = ownedTempDir('tendril-delivery-');
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test('declaration update cannot replace newer monitor evidence or retain a stale chat diagnostic', async (t) => {
  const root = await workspace(t);
  const pageId = 'aaaaaaaaaaaa';
  const slug = 'review';
  await recordConversationDeclaration(root, slug, { pageId, declared: true });
  const before = await readConversationReport(root, slug, { pageId });
  assert.equal(before.conversationWake, 'not-established');
  const observedAt = Date.now();
  // Force the problematic interleaving: the monitor commits after the
  // publisher's read and before the publisher commits its declaration.
  await recordConversationReport(root, slug, { pageId, observedAt });
  await recordConversationDeclaration(root, slug, { pageId, declared: true });
  assert.equal((await readConversationReport(root, slug, { pageId })).observedAt, observedAt);
  await monitorConversationDelivery({}, {
    root,
    pageId,
    slug,
    declared: false,
    signal: new AbortController().signal,
    report: () => assert.fail('No watcher for a non-chat page'),
  });
  assert.equal((await readConversationReport(root, slug, { pageId })).conversationWake, 'not-applicable');
  assert.equal((await readConversationReport(root, slug, { pageId, declared: true })).conversationWake, 'listener-observed');
});

test('first workspace status can use the initialized local page description before a monitor has run', async (t) => {
  const root = await workspace(t);
  const pageId = 'aaaaaaaaaaaa';
  const slug = 'review';
  const pages = join(root, '.tendriller', 'pages');
  const directory = join(pages, pageId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'host-configuration.json'), JSON.stringify({ tools: { commands: [{ name: 'agentMessage' }] } }));
  const declared = await readPreparedConversationDeclaration(pages, { id: pageId, initialized: true });
  assert.equal(declared, true);
  assert.equal((await readConversationReport(root, slug, { pageId, preparedDeclaration: declared })).finding?.code,
    'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.equal(await readPreparedConversationDeclaration(pages, { id: pageId, initialized: false }), null);
  assert.equal((await readConversationReport(root, slug, { pageId })).conversationWake, 'unknown');
});

test('monitor reports a missing presence helper instead of calling the receiver absent', async (t) => {
  const root = await workspace(t);
  const pageId = 'aaaaaaaaaaaa';
  const slug = 'review';
  const events: { conversationDelivery: { conversationWake: string } }[] = [];
  await monitorConversationDelivery({ presence: { available: true } }, {
    root,
    pageId,
    slug,
    declared: true,
    signal: new AbortController().signal,
    report: (value) => events.push(value),
    loadPresence: async (path) => {
      assert.equal(path, root);
      throw new Error('test module missing');
    },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].conversationDelivery.conversationWake, 'check-unavailable');
  const status = await readConversationReport(root, slug, { pageId });
  assert.ok(status.finding);
  assert.equal(status.finding.code, 'CONVERSATION_RECEIVER_CHECK_UNAVAILABLE');
  assert.match(status.finding.nextAction, /@tendriller\/kit/);
});

test('monitor binds live evidence to the workspace signer and explains a closed stream', async (t) => {
  const root = await workspace(t);
  const pageId = 'aaaaaaaaaaaa';
  const slug = 'review';
  const events: { conversationWake: string; finding?: { nextAction: string } }[] = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let stopped!: () => void;
  const done = new Promise<void>((resolve) => { stopped = resolve; });
  let publish!: (live: Record<string, { chatReceiverActive?: boolean }>) => void;
  await monitorConversationDelivery({ identity: { publicKey: 'ours' }, presence: { available: true } }, {
    root,
    pageId,
    slug,
    declared: true,
    signal: lifetime.signal,
    report: (value) => events.push(value.conversationDelivery),
    loadPresence: async () => ({ watchAgentsPresence(_session, { onChange }) { publish = onChange; return { done }; } }),
  });
  const awaitEvents = async (count: number) => {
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
  assert.match(events[2].finding!.nextAction, /stream ended/);
});

test('tendril.json conversationDelivery and project-hub on-demand policy work without sidecar files', async (t) => {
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
  await recordConversationReport(root, 'hub', { pageId: 'bbbbbbbbbbbb', observedAt: Date.now() });
  assert.equal((await readConversationReport(root, 'hub', { pageId: 'bbbbbbbbbbbb', declared: true })).conversationWake, 'listener-observed');

  // 3. tendril.json "conversationDelivery": { mode: "listen", route: "codex" } still requires live confirmation
  await mkdir(join(root, 'pages', 'inbox'), { recursive: true });
  await writeFile(join(root, 'pages', 'inbox', 'tendril.json'), JSON.stringify({ name: 'Inbox', conversationDelivery: { mode: 'listen', route: 'codex' } }));
  const inbox = await readConversationReport(root, 'inbox', { pageId: 'cccccccccccc', declared: true });
  assert.equal(inbox.conversationWake, 'not-established');
  assert.ok(inbox.finding);
  assert.equal(inbox.finding.code, 'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.match(inbox.finding.nextAction, /codex-queue\.ts/);
});

test('monitor refreshes observedAt while a live receiver stays steady and stops refreshing once it stops', async (t) => {
  const root = await workspace(t);
  const pageId = 'dddddddddddd';
  const slug = 'steady';
  const events: unknown[] = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let publish!: (live: Record<string, { chatReceiverActive?: boolean }>) => void;
  await monitorConversationDelivery({ identity: { publicKey: 'ours' }, presence: { available: true } }, {
    root,
    pageId,
    slug,
    declared: true,
    signal: lifetime.signal,
    keepaliveMs: 25,
    report: (value) => events.push(value.conversationDelivery),
    loadPresence: async () => ({ watchAgentsPresence(_session, { onChange }) { publish = onChange; return { done: new Promise(() => {}) }; } }),
  });
  publish({ ours: { chatReceiverActive: true } });
  const report = () => readConversationReport(root, slug, { pageId });
  const first = await t.waitFor(async () => {
    const { observedAt } = await report();
    assert.ok(Number.isSafeInteger(observedAt));
    return observedAt as number;
  }, { interval: 5, timeout: 10_000 });
  // The keepalive refreshes it without extra presence churn
  await t.waitFor(async () => assert.ok(((await report()).observedAt ?? 0) > first), { interval: 5, timeout: 10_000 });
  publish({ ours: { chatReceiverActive: false } });
  await t.waitFor(async () => assert.equal((await report()).conversationWake, 'not-established'), { interval: 5, timeout: 10_000 });
  await sleep(45);
  assert.equal((await report()).conversationWake, 'not-established', 'keepalive stays stopped after receiver exits');
});

test('real IPC owner + attached client propagates agent presence into monitorConversationDelivery without clobbering sections', async (t) => {
  const { serveLogApplication, connectLogApplication } = await import('@chronolog/peer-session/log-service');
  const { pageSession } = await import('../../../session/page-session.ts');
  const { announceAgentPresence, watchAgentsPresence } = await import('../../../docs/tutorial/shared/helpers/agent-requests.ts');
  const root = await workspace(t);
  const pageId = 'eeeeeeeeeeee';
  const slug = 'ipc-live';
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());

  // Minimal owner app implementing the exact LogPresence local onChange + state contract over real MessageChannel IPC.
  const ownerKey = 'a'.repeat(64);
  let state: unknown = null;
  const presenceListeners = new Set<(entries: unknown[]) => void>();
  const statusListeners = new Set<(status: unknown) => void>();
  const ownerApp = {
    applicationId: pageId,
    logId: pageId,
    profileId: 'test',
    publicKeyHex: ownerKey,
    genesis: { settings: {} },
    session: { authority: null, topicNames: () => [] },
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
    onStatus: (fn: (status: unknown) => void) => { statusListeners.add(fn); return () => statusListeners.delete(fn); },
    onChange: () => () => {},
    onRefusal: () => () => {},
    operations: { get: async () => null, retry: async () => null, subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    peers: { list: () => [], onChange: () => () => {} },
    presence: {
      enabled: true,
      get state() { return state; },
      list: () => [],
      entries: () => [],
      online: () => [],
      members: () => [],
      set: async (next: unknown) => {
        state = next ?? null;
        for (const fn of presenceListeners) fn([]);
      },
      clear: async () => {
        state = null;
        for (const fn of presenceListeners) fn([]);
      },
      onChange: (fn: (entries: unknown[]) => void) => { presenceListeners.add(fn); return () => presenceListeners.delete(fn); },
    },
    close: async () => {},
  };

  type ServedApp = Parameters<typeof serveLogApplication>[0];
  const { port1, port2 } = new MessageChannel();
  const stopServe = serveLogApplication(ownerApp as unknown as ServedApp, port1, { access: 'admin' });
  t.after(() => {
    stopServe();
    port1.close();
    port2.close();
  });
  const remote = await connectLogApplication(port2, { timeoutMs: 5000 });
  t.after(async () => {
    await Promise.resolve(remote.close?.()).catch(() => {});
  });

  const ownerSession = pageSession(ownerApp as unknown as LogSession, { applicationId: pageId });
  const attachedSession = pageSession(remote, { applicationId: pageId });

  // Owner sets its `who` section first; attached consumer announces its `agent` card over real IPC.
  await ownerSession.presence.set('who', { label: 'OwnerHost', kind: 'agent' });

  const events: unknown[] = [];
  await monitorConversationDelivery(ownerSession, {
    root,
    pageId,
    slug,
    declared: true,
    signal: lifetime.signal,
    keepaliveMs: 40,
    report: (value) => events.push(value.conversationDelivery),
    // The CLI loads this module at run time and types only the part of the session it reads
    loadPresence: async () => ({ watchAgentsPresence: watchAgentsPresence as unknown as WatchPresence }),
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
  assert.equal((ownerSession.presence.section('agent') as { handle?: string } | undefined)?.handle, 'chronos', 'Owner observes attached consumer agent section');
  assert.deepEqual(attachedSession.presence.section('who'), { label: 'OwnerHost', kind: 'agent' }, 'Attached consumer observes owner who section');
});

test('Dot delivery stages stay separate and gate unattended delivery on a fresh two-request rehearsal (#182)', async (t) => {
  const root = await workspace(t);
  const pageId = 'dotpage00001';
  const slug = 'dot-inbox';
  await mkdir(join(root, 'pages', slug), { recursive: true });
  await writeFile(join(root, 'pages', slug, 'conversation-delivery.json'), JSON.stringify({ mode: 'listen', route: 'dot' }));

  // 1. Failing browserAuthorization emits browser sign-in nextAction only
  const browserBlocked = assessDotDeliveryStages({
    pageId,
    browserAuthorization: { status: 'failed', browser: 'Android WebView' },
    accountAccess: { status: 'pending' },
    pageGrant: { status: 'pending' },
    conversationDelivery: { status: 'pending' },
  });
  assert.equal(browserBlocked.connectRead, 'blocked');
  assert.equal(browserBlocked.unattendedDelivery, 'unqualified');
  assert.equal(browserBlocked.failedStage, 'browserAuthorization');
  assert.match(browserBlocked.nextAction ?? '', /Android WebView/);

  // 2. Passing browserAuthorization + failing accountAccess does not ask to re-authorize browser
  const accountBlocked = assessDotDeliveryStages({
    pageId,
    browserAuthorization: { status: 'verified' },
    accountAccess: { status: 'failed', origin: 'https://tendriller.dev' },
    pageGrant: { status: 'pending' },
    conversationDelivery: { status: 'pending' },
  });
  assert.equal(accountBlocked.connectRead, 'blocked');
  assert.equal(accountBlocked.failedStage, 'accountAccess');
  assert.match(accountBlocked.nextAction ?? '', /Browser authorization already succeeded/);
  assert.match(accountBlocked.nextAction ?? '', /Link or reconnect/);

  // 3. Passing browser + account + failing pageGrant does not ask to re-link account
  const grantBlocked = assessDotDeliveryStages({
    pageId,
    browserAuthorization: { status: 'verified' },
    accountAccess: { status: 'verified' },
    pageGrant: { status: 'failed', slug },
    conversationDelivery: { status: 'pending' },
  });
  assert.equal(grantBlocked.connectRead, 'blocked');
  assert.equal(grantBlocked.failedStage, 'pageGrant');
  assert.match(grantBlocked.nextAction ?? '', /Browser authorization and account access already succeeded/);
  assert.match(grantBlocked.nextAction ?? '', /Grant this exact page/);

  // 4. Passing connect/read without rehearsal reports connectRead=ready, unattendedDelivery=unqualified
  const deliveryUnqualified = assessDotDeliveryStages({
    pageId,
    browserAuthorization: { status: 'verified' },
    accountAccess: { status: 'verified' },
    pageGrant: { status: 'verified', slug },
    conversationDelivery: { status: 'verified' }, // even claiming verified without rehearsal evidence must fail gate
  });
  assert.equal(deliveryUnqualified.connectRead, 'ready');
  assert.equal(deliveryUnqualified.unattendedDelivery, 'unqualified');
  assert.equal(deliveryUnqualified.failedStage, 'conversationDelivery');
  assert.match(deliveryUnqualified.nextAction ?? '', /Connect\/read is ready/);
  assert.ok((deliveryUnqualified.rehearsalReasons ?? []).length > 0);

  // 5. CLI report distinguishes live listener (connect/read) from qualified unattended Dot delivery
  await recordConversationDeclaration(root, slug, { pageId, declared: true });
  await recordConversationReport(root, slug, { pageId, observedAt: Date.now() });
  const beforeRehearsal = await readConversationReport(root, slug, { pageId });
  assert.equal(beforeRehearsal.conversationWake, 'listener-observed');
  assert.equal(beforeRehearsal.connectRead, 'ready');
  assert.equal(beforeRehearsal.unattendedDelivery, 'unqualified');
  assert.match(beforeRehearsal.note ?? '', /unqualified/);

  const passingRehearsal: DotRehearsalEvidence = {
    pageId,
    freshSetup: true,
    browser: 'Chrome 137',
    conversationId: 'conv-dot-1',
    requestA: {
      requestId: 'a',
      receipt: 'a'.repeat(64),
      conversationId: 'conv-dot-1',
      turnId: 'turn-1',
      replyCount: 1,
      timings: { pageStorageMs: 12, receiverReadMs: 45, hostAdmissionMs: 120, responseMs: 900 },
    },
    requestB: {
      requestId: 'b',
      receipt: 'b'.repeat(64),
      conversationId: 'conv-dot-1',
      turnId: 'turn-2',
      replyCount: 1,
      timings: { pageStorageMs: 15, receiverReadMs: 50, hostAdmissionMs: 110, responseMs: 850 },
    },
    restartRecovery: {
      interruptedAfterRead: true,
      recoveredSameReceipt: true,
      duplicateReplies: 0,
      ownerUnavailableTested: true,
      idleTimeoutTested: true,
      reconnectedAfterFault: true,
    },
    privatePayloadIsolated: true,
  };

  // Incomplete rehearsal cannot be persisted
  await assert.rejects(
    () => recordDotRehearsal(root, slug, { ...passingRehearsal, freshSetup: false }),
    { code: 'DOT_REHEARSAL_INCOMPLETE' },
  );
  assert.equal(validateDotRehearsal(passingRehearsal, { pageId: 'otherpage999' }).qualified, false);

  await recordDotRehearsal(root, slug, passingRehearsal);
  const afterRehearsal = await readConversationReport(root, slug, { pageId });
  assert.equal(afterRehearsal.connectRead, 'ready');
  assert.equal(afterRehearsal.unattendedDelivery, 'qualified');

  // Rehearsal for pageId must not qualify a different page
  const otherPage = await readConversationReport(root, slug, { pageId: 'otherpage999' });
  assert.equal(otherPage.unattendedDelivery, 'unqualified');
});
