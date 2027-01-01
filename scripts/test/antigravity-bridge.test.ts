import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  checkAntigravitySupport,
  consumeAntigravityBroadcasts,
  consumeAntigravityRequests,
  createAntigravityConversationLiveness,
  createHeadlessStreamDriver,
  inspectPageRequestSupport,
  readAntigravityConversationMetadata,
  readAntigravityConversationState,
  resolveAgyBinary,
  runAntigravityBridge,
  runAntigravityDoctor,
  type AgyProcess,
  type BridgeStatus,
  type MessageReference,
} from '../../docs/tutorial/consumers/antigravity-bridge.ts';
import { shouldAnswerEvent } from '../../docs/tutorial/consumers/queue-core.ts';
import { openConsumerCheckpoint } from '../../docs/tutorial/shared/helpers/agent-consumer.ts';
import type { LogSignals } from '@chronolog/peer-session';
import type { AgentMessage, AgentReceipt } from '../../docs/tutorial/shared/helpers/agent-requests.ts';

type SignalEvent = ReturnType<LogSignals['subscribe']> extends AsyncIterable<infer S> ? S : never;
import { feedQuery } from './helpers/feed-view.ts';
import { presenceNetwork } from './presence-fixture.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { present, type Thrown } from './helpers/present.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const AGENT_KEY = 'a'.repeat(3904);
const USER_KEY = 'b'.repeat(3904);
const CONV_ID = '9e40855f-fb38-41db-b7c8-90512ee1320e';
const CREATED_CONV_ID = '11111111-2222-3333-4444-555555555555';

interface MessageEventRecord {
  id: string;
  author: string;
  operationId: string;
  topic: string;
  payload: {
    channel?: string;
    to?: string[];
    text?: string;
    [key: string]: unknown;
  };
}

interface FakeFeedState {
  messages: Partial<AgentMessage>[];
  activity: Partial<AgentMessage>[];
  receipts: Record<string, AgentReceipt[]>;
}

interface SignalFrame {
  topic: string;
  payload: Record<string, unknown>;
  opts: unknown;
}

interface BridgeStateEvent {
  state?: string;
  source?: string;
  workerReceipt?: boolean;
  wakeVerified?: boolean;
  createdConversationId?: string;
  broadcastAcknowledged?: boolean;
  reason?: string;
  coalescedCount?: number;
  durableReplyVerified?: boolean;
  softDenials?: unknown[];
  [key: string]: unknown;
}

interface PresenceSetState {
  agent?: {
    workers?: Array<{ state?: string }>;
  };
}

interface FakeSessionOptions {
  events?: MessageEventRecord[];
  feed?: FakeFeedState;
  supported?: boolean;
  topic?: string;
}

function makeFakeSession({
  events = [],
  feed = { messages: [], activity: [], receipts: {} },
  supported = true,
  topic = 'agent/message',
}: FakeSessionOptions = {}) {
  let revision = 1;
  const currentEvents: MessageEventRecord[] = [...events];
  const currentFeed: FakeFeedState = structuredClone(feed);
  const listeners = new Set<() => void>();
  const signalFrames: SignalFrame[] = [];
  const signalListeners = new Set<(event: SignalEvent) => void>();
  // The page's one presence (session.presence), where the bridge publishes its agent card
  const network = presenceNetwork();
  const presenceRaw = network.raw(AGENT_KEY);
  const presence = network.presence(AGENT_KEY);
  const statusListeners = new Set<(status: BridgeStatus) => void>();
  const stop = new AbortController();

  const notify = (): void => {
    revision += 1;
    for (const fn of [...listeners]) fn();
  };

  const session = {
    identity: { publicKey: AGENT_KEY },
    signal: stop.signal,
    status: { connectedPeers: 1, connectionRevision: 1 },
    presence,
    describe() {
      return supported
        ? { queries: ['agentFeed'], commands: ['agentMessage', 'agentReceipt'] }
        : { queries: ['notes'], commands: ['putNote'] };
    },
    async query(name: string) {
      if (!supported || name !== 'agentFeed') {
        throw Object.assign(Error('APPLICATION_QUERY_UNKNOWN'), { code: 'APPLICATION_QUERY_UNKNOWN' });
      }
      return { value: structuredClone(currentFeed) };
    },
    extensions: {
      async call(method: string) {
        assert.equal(method, 'log.bindings');
        return { topics: { notes: { config: {} }, [topic]: { config: { agentTopic: topic } } } };
      },
    },
    async readView() {
      // The topic's retained feed at this revision; later writes append to it
      return { query: feedQuery(currentEvents.filter((e) => e.topic === 'agent/message'), { topic }), async release() {} };
    },
    changes({ signal }: { signal?: AbortSignal } = {}) {
      return {
        [Symbol.asyncIterator]() {
          const queue: number[] = [];
          let wake: ((result: IteratorResult<number>) => void) | null = null;
          const onChange = (): void => {
            if (wake) {
              const fn = wake;
              wake = null;
              fn({ value: revision, done: false });
            } else {
              queue.push(revision);
            }
          };
          listeners.add(onChange);
          const onAbort = (): void => {
            listeners.delete(onChange);
            if (wake) {
              const fn = wake;
              wake = null;
              fn({ value: undefined, done: true });
            }
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          return {
            next(): Promise<IteratorResult<number>> {
              if (signal?.aborted) return Promise.resolve({ value: undefined, done: true });
              if (queue.length) return Promise.resolve({ value: queue.shift() as number, done: false });
              return new Promise((resolvePromise) => { wake = resolvePromise; });
            },
            return(): Promise<IteratorResult<number>> {
              listeners.delete(onChange);
              return Promise.resolve({ value: undefined, done: true });
            },
          };
        },
      };
    },
    onStatus(fn: (status: BridgeStatus) => void) {
      statusListeners.add(fn);
      return () => { statusListeners.delete(fn); };
    },
    signals: {
      async send(signalTopic: string, payload: unknown, opts?: unknown) {
        return { seq: signalFrames.push({ topic: signalTopic, payload: structuredClone(payload) as Record<string, unknown>, opts }) };
      },
      async *subscribe({ topics = [], signal }: { readonly topics?: readonly string[]; readonly signal?: AbortSignal } = {}): AsyncIterable<SignalEvent> {
        const queue: SignalEvent[] = [];
        let wake = (): void => {};
        const heard = (event: SignalEvent): void => { if (topics.includes(event.topic)) { queue.push(event); wake(); } };
        signalListeners.add(heard);
        signal?.addEventListener('abort', () => wake(), { once: true });
        try {
          while (!signal?.aborted) {
            const next = queue.shift();
            if (next) yield next;
            else await new Promise<void>((resolvePromise) => { wake = resolvePromise; });
          }
        } finally { signalListeners.delete(heard); }
      },
    },
  };

  return {
    session,
    signalFrames,
    /** A signal from the person on the page. */
    hear(signalTopic: string, payload: Record<string, unknown>): void {
      for (const fn of [...signalListeners]) fn({ topic: signalTopic, authorId: USER_KEY, payload } as unknown as SignalEvent);
    },
    /** Whether a published presence lists one of this device's agent workers as stopped. */
    agentStopped: (): boolean =>
      (presenceRaw.sets as PresenceSetState[]).some((state) => state?.agent?.workers?.some((worker) => worker.state === 'stopped')),
    pushEvent(event: MessageEventRecord): void {
      currentEvents.push(event);
      currentFeed.messages.push({
        author: event.author,
        operationId: event.operationId,
        channel: event.payload?.channel === 'agents' ? 'agents' : 'chat',
        to: event.payload?.to ?? [],
        text: event.payload?.text ?? '',
      });
      notify();
    },
    markAnswered(author: string, operationId: string): void {
      currentFeed.messages.push({
        author: AGENT_KEY,
        operationId: `reply-${operationId}`,
        channel: 'chat',
        inReplyTo: { author, operationId },
        text: 'Done',
      });
      notify();
    },
    close(): void { stop.abort(); },
  };
}

const signatureOf = (signed: unknown): string | undefined => (signed as { signature?: string }).signature;

function makeRoster() {
  return async () => ({
    primary_agent_id: 'ag_1',
    is_primary: true,
    agents: [{ id: 'ag_1', handle: 'atlas', public_key: AGENT_KEY, is_primary: true }],
  });
}

function makeMessageEvent(opId: string, text = 'Hello agent', extra: Record<string, unknown> = {}): MessageEventRecord {
  return {
    id: `ev-${opId}`,
    author: USER_KEY,
    operationId: opId,
    topic: 'agent/message',
    payload: { channel: 'chat', to: [], text, ...extra },
  };
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  kill(): boolean {
    this.exitCode = 0;
    this.emit('exit', 0);
    return true;
  }
}

test('checkAntigravitySupport and readAntigravityConversationMetadata verify workspace binding', async () => {
  const dir = ownedTempDir('agy-meta-');
  try {
    const calls: Array<[string, string[]]> = [];
    const execute = async (bin: string, argv: string[]) => {
      calls.push([bin, argv]);
      if (argv[0] === 'send-message' && argv[1] === '--help') {
        return { stdout: 'Usage: agentapi send-message [--title=<title>] <recipient_id> <content>', stderr: '' };
      }
      if (argv[0] === 'get-conversation-metadata') {
        return {
          stdout: JSON.stringify({
            response: {
              conversationMetadata: {
                metadata: {
                  projectId: 'default-cli-project',
                  rootConversationId: CONV_ID,
                  workspaceUris: [pathToFileURL(dir).href],
                },
              },
            },
          }),
          stderr: '',
        };
      }
      throw Error(`unexpected command: ${argv.join(' ')}`);
    };

    const support = await checkAntigravitySupport({ mode: 'agentapi', conversationId: CONV_ID, cwd: dir, execute });
    assert.equal(support.supported, true);

    const meta = await readAntigravityConversationMetadata({ mode: 'agentapi', conversationId: CONV_ID, cwd: dir, execute });
    assert.equal(meta.conversationId, CONV_ID);
    assert.equal(meta.projectId, 'default-cli-project');
    assert.deepEqual(meta.workspacePaths, [dir]);

    // Subdirectory app workspace under parent --conversation-cwd succeeds.
    const sub = join(dir, 'apps', 'notes');
    const metaSub = await readAntigravityConversationMetadata({
      mode: 'agentapi',
      conversationId: CONV_ID,
      cwd: sub,
      conversationCwd: dir,
      execute,
    });
    assert.equal(metaSub.conversationId, CONV_ID);

    // Mismatched conversation workspace fails closed.
    await assert.rejects(
      () => readAntigravityConversationMetadata({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: '/tmp/unrelated-workspace',
        execute,
      }),
      (error: Thrown) => error.code === 'ANTIGRAVITY_CONVERSATION_UNAVAILABLE',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readAntigravityConversationState and liveness probe map live runState and stop on LS loss', async () => {
  let runState = 'RUN_STATE_IDLE';
  let alive = true;
  let seenHeaders: IncomingHttpHeaders | null = null;
  const server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    if (!alive) {
      res.writeHead(503);
      res.end('down');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: CONV_ID,
      metadata: { projectId: 'default-cli-project' },
      state: { runState },
    }));
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const addr = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = ownedTempDir('agy-live-');
  try {
    const state = present(await readAntigravityConversationState({
      mode: 'agentapi',
      conversationId: CONV_ID,
      cwd: dir,
      lsAddress: addr,
      csrfToken: 'tok-123',
    }));
    assert.equal(state.runState, 'RUN_STATE_IDLE');
    assert.equal((seenHeaders as IncomingHttpHeaders | null)?.['connect-protocol-version'], '1');
    assert.equal((seenHeaders as IncomingHttpHeaders | null)?.['x-antigravity-csrf-token'], 'tok-123');

    const fakeSession = makeFakeSession();
    const events: BridgeStateEvent[] = [];
    const liveness = createAntigravityConversationLiveness({
      mode: 'agentapi',
      conversationId: CONV_ID,
      cwd: dir,
      lsAddress: addr,
      csrfToken: 'tok-123',
      sessions: [{ page: { id: 'p1', slug: 'notes' }, session: fakeSession.session }],
      probeIntervalMs: 60_000,
      onState: (e: BridgeStateEvent) => events.push(e),
    });
    try {
      await liveness.probe();
      assert.equal(liveness.snapshot().state, 'listening');
      assert.equal(liveness.snapshot().routeReachable, true);

      runState = 'RUN_STATE_RUNNING';
      await liveness.probe();
      assert.equal(liveness.snapshot().state, 'busy');

      runState = 'RUN_STATE_CANCELLING';
      await liveness.probe();
      assert.equal(liveness.snapshot().state, 'stopped');
      assert.equal(liveness.snapshot().routeReachable, false);

      alive = false;
      await liveness.probe();
      assert.equal(liveness.snapshot().state, 'unavailable');
      assert.ok(events.some((e) => e.state === 'conversation_liveness_lost'));
      assert.ok(fakeSession.agentStopped());
    } finally {
      await liveness.close();
    }
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentapi mode delivers safe references, skips answered/duplicate messages, and stops on uncertain outcome', async () => {
  const dir = ownedTempDir('agy-send-');
  try {
    const sent: string[][] = [];
    let failNext = false;
    const execute = async (_bin: string, argv: string[]) => {
      if (argv[0] === 'send-message') {
        if (failNext) throw Error('transport timeout');
        sent.push(argv);
        return {
          stdout: JSON.stringify({ response: { sendMessage: { recipientId: CONV_ID, content: argv.at(-1) } } }),
          stderr: '',
        };
      }
      throw Error(`unexpected: ${argv.join(' ')}`);
    };

    const ev1 = makeMessageEvent('op-1', 'SENSITIVE_USER_TEXT_MUST_NOT_LEAK');
    const fakeSession = makeFakeSession({
      events: [ev1],
      feed: { messages: [{ author: USER_KEY, operationId: 'op-1', text: 'SENSITIVE_USER_TEXT_MUST_NOT_LEAK' }], activity: [], receipts: {} },
    });
    const cp = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'test-agentapi' });
    const states: BridgeStateEvent[] = [];
    const ac = new AbortController();

    try {
      const task = consumeAntigravityRequests({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: dir,
        requestTopics: ['chat'],
        execute,
        page: { id: 'p1', slug: 'notes' },
        session: fakeSession.session,
        checkpoint: cp,
        roster: makeRoster(),
        signal: ac.signal,
        onState: (s: BridgeStateEvent) => {
          states.push(s);
          if (s.state === 'sent') ac.abort();
        },
      });
      await assert.rejects(() => task);
    } finally {
      await cp.close();
    }

    assert.equal(sent.length, 1);
    const notice = sent[0].at(-1) ?? '';
    assert.ok(notice.includes('op-1'));
    assert.ok(notice.includes(USER_KEY));
    assert.ok(!notice.includes('SENSITIVE_USER_TEXT_MUST_NOT_LEAK'), 'Raw user message text must never be copied into wake notice');
    assert.equal(states[0].source, 'agentapi/send-message');
    assert.equal(states[0].workerReceipt, false);
    assert.equal(states[0].wakeVerified, false);

    // Re-running after a stale cursor must not re-deliver already-delivered op-1;
    // failing on op-2 must retain `uncertain` and refuse blind retry on next run.
    failNext = true;
    fakeSession.pushEvent(makeMessageEvent('op-2', 'Second message'));
    const cp2 = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'test-agentapi' });
    try {
      await assert.rejects(
        () => consumeAntigravityRequests({
          mode: 'agentapi',
          conversationId: CONV_ID,
          cwd: dir,
          requestTopics: ['chat'],
          execute,
          page: { id: 'p1', slug: 'notes' },
          session: fakeSession.session,
          checkpoint: cp2,
          roster: makeRoster(),
        }),
        (error: Thrown) => error.code === 'ANTIGRAVITY_DELIVERY_UNCERTAIN',
      );
      assert.equal(sent.length, 1, 'op-1 was already delivered and op-2 failed before confirmation');

      // Re-opening with uncertain pending row stops for review instead of blindly resending.
      failNext = false;
      await assert.rejects(
        () => consumeAntigravityRequests({
          mode: 'agentapi',
          conversationId: CONV_ID,
          cwd: dir,
          requestTopics: ['chat'],
          execute,
          page: { id: 'p1', slug: 'notes' },
          session: fakeSession.session,
          checkpoint: cp2,
          roster: makeRoster(),
        }),
        (error: Thrown) => error.code === 'ANTIGRAVITY_REVIEW_REQUIRED',
      );
      assert.equal(sent.length, 1);
    } finally {
      await cp2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wait mode returns immediately on pending work, persists delivered set, and wakes on new events when re-armed', async () => {
  const dir = ownedTempDir('agy-wait-');
  try {
    const fakeSession = makeFakeSession();
    const page = {
      id: 'p-wait',
      slug: 'tracker',
      attach: async () => ({ session: fakeSession.session, detach: async () => {} }),
      roster: makeRoster(),
    };

    // Push event while waiter is armed.
    const states1: BridgeStateEvent[] = [];
    const waitPromise = runAntigravityBridge({
      mode: 'wait',
      cwd: dir,
      requestTopics: ['chat'],
      pages: [page],
      stateDirectory: join(dir, 'state'),
      announceLiveness: true,
      onState: (s: BridgeStateEvent) => states1.push(s),
    });
    setTimeout(() => fakeSession.pushEvent(makeMessageEvent('op-wait-1', 'Update chart')), 40);
    const res1 = await waitPromise;
    assert.equal(res1.matched.length, 1);
    assert.equal((res1.matched[0].request as MessageReference).messageOperationId, 'op-wait-1');
    assert.equal(res1.notice?.kind, 'antigravity_wake_notice');
    assert.ok(fakeSession.agentStopped(), 'Presence closes on waiter exit');

    // Re-arming before op-wait-1 is answered must NOT re-trigger op-wait-1; it waits for op-wait-2.
    const waitPromise2 = runAntigravityBridge({
      mode: 'wait',
      cwd: dir,
      requestTopics: ['chat'],
      pages: [page],
      stateDirectory: join(dir, 'state'),
      onState: () => {},
    });
    setTimeout(() => fakeSession.pushEvent(makeMessageEvent('op-wait-2', 'Second request')), 40);
    const res2 = await waitPromise2;
    assert.equal(res2.matched.length, 1);
    assert.equal((res2.matched[0].request as MessageReference).messageOperationId, 'op-wait-2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a page that keeps its messages in its own topic, like a project hub, is answered too', async () => {
  const dir = ownedTempDir('agy-hub-');
  try {
    const fakeSession = makeFakeSession({ topic: 'hub', events: [makeMessageEvent('op-hub-1', 'What is open?')] });
    const { matched } = await runAntigravityBridge({
      mode: 'wait',
      cwd: dir,
      requestTopics: ['chat'],
      stateDirectory: join(dir, 'state'),
      onState: () => {},
      pages: [{ id: 'p-hub', slug: 'hub', attach: async () => ({ session: fakeSession.session, detach: async () => {} }), roster: makeRoster() }],
    });
    assert.deepEqual(matched.map((item) => (item.request as MessageReference).messageOperationId), ['op-hub-1']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new-conversation mode dispatches via agentapi new-conversation with model/profile flags', async () => {
  const dir = ownedTempDir('agy-spawn-');
  try {
    const calls: string[][] = [];
    const execute = async (_bin: string, argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'new-conversation' && argv[1] === '--help') {
        return { stdout: 'Usage: agentapi new-conversation [--model=...] [--title=...] <prompt>', stderr: '' };
      }
      if (argv[0] === 'new-conversation') {
        return { stdout: JSON.stringify({ response: { conversationId: CREATED_CONV_ID } }), stderr: '' };
      }
      throw Error(`unexpected: ${argv.join(' ')}`);
    };

    const fakeSession = makeFakeSession({
      events: [makeMessageEvent('op-spawn-1', 'Triage')],
      feed: { messages: [{ author: USER_KEY, operationId: 'op-spawn-1', text: 'Triage' }], activity: [], receipts: {} },
    });
    const ac = new AbortController();
    const states: BridgeStateEvent[] = [];
    const page = {
      id: 'p-spawn',
      slug: 'triage',
      attach: async () => ({ session: fakeSession.session, detach: async () => {} }),
      roster: makeRoster(),
    };
    await assert.rejects(() => runAntigravityBridge({
      mode: 'new-conversation',
      cwd: dir,
      requestTopics: ['chat'],
      model: 'pro',
      profile: 'reviewer',
      execute,
      pages: [page],
      stateDirectory: join(dir, 'state'),
      signal: ac.signal,
      onState: (s: BridgeStateEvent) => {
        states.push(s);
        if (s.state === 'spawned') ac.abort();
      },
    }));

    const spawnCall = calls.find((c) => c[0] === 'new-conversation' && c[1] !== '--help');
    assert.ok(spawnCall);
    assert.ok(spawnCall.includes('--model=pro'));
    assert.ok(spawnCall.includes('--profile=reviewer'));
    assert.ok(spawnCall.includes('--'));
    const spawnedState = states.find((s) => s.state === 'spawned');
    assert.equal(spawnedState?.createdConversationId, CREATED_CONV_ID);
    assert.equal(spawnedState?.source, 'agentapi/new-conversation');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('consumeAntigravityBroadcasts verifies signatures, deduplicates, and never auto-acknowledges', async () => {
  const dir = ownedTempDir('agy-bc-');
  try {
    const sent: string[][] = [];
    const execute = async (_bin: string, argv: string[]) => {
      sent.push(argv);
      return { stdout: JSON.stringify({ response: { sendMessage: { recipientId: CONV_ID } } }), stderr: '' };
    };
    const cp = await openConsumerCheckpoint(join(dir, 'broadcasts.json'), { scope: 'bc' });
    const states: BridgeStateEvent[] = [];
    try {
      const source = {
        async read() {
          return {
            issuer: 'https://tendriller.dev',
            keys: [{ id: 'k1' }],
            versions: {},
            acknowledged: [],
            broadcasts: [
              { id: 'bc_aaaaaaaaaaaaaaaaaaaaaaaaaa', signed: { payload: { id: 'bc_aaaaaaaaaaaaaaaaaaaaaaaaaa', seq: 1, kind: 'security', severity: 'urgent', title: 'Patch now', summary: 'Upgrade' }, signature: 'valid' } },
              { id: 'bc_bbbbbbbbbbbbbbbbbbbbbbbbbb', signed: { payload: { id: 'bc_bbbbbbbbbbbbbbbbbbbbbbbbbb', seq: 2, kind: 'info', severity: 'info', title: 'Forged', summary: 'Bad' }, signature: 'forged' } },
            ],
          };
        },
      };
      await consumeAntigravityBroadcasts({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: dir,
        execute,
        broadcastSource: source,
        checkpoint: cp,
        verifySignature: async (signed: unknown) => (signatureOf(signed) === 'valid' ? { valid: true } : { valid: false, reason: 'bad_sig' }),
        evaluateMatch: () => ({ matched: true, reasons: [] }),
        onState: (s: BridgeStateEvent) => states.push(s),
      });
      // Second pass must deduplicate already-delivered broadcast.
      await consumeAntigravityBroadcasts({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: dir,
        execute,
        broadcastSource: source,
        checkpoint: cp,
        verifySignature: async (signed: unknown) => ({ valid: signatureOf(signed) === 'valid' }),
        evaluateMatch: () => ({ matched: true, reasons: [] }),
        onState: (s: BridgeStateEvent) => states.push(s),
      });
    } finally {
      await cp.close();
    }
    assert.equal(sent.length, 1);
    assert.ok(states.some((s) => s.state === 'sent' && s.broadcastAcknowledged === false));
    assert.ok(states.some((s) => s.state === 'broadcast_rejected' && s.reason === 'bad_sig'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('inspectPageRequestSupport reports missing request-feed interface cleanly', async () => {
  const unsupported = makeFakeSession({ supported: false });
  const result = await inspectPageRequestSupport({ id: 'p-plain', slug: 'plain' }, unsupported.session);
  assert.equal(result.supported, false);
  assert.ok(result.missing.includes('query:agentFeed'));
});

test('agentapi mode defers while RUN_STATE_CANCELLING and delivers once IDLE', async () => {
  let polls = 0;
  const server = http.createServer((_req, res) => {
    polls += 1;
    const runState = polls < 2 ? 'RUN_STATE_CANCELLING' : 'RUN_STATE_IDLE';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: CONV_ID, metadata: { projectId: 'p' }, state: { runState } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = ownedTempDir('agy-cancel-');
  try {
    const sent: string[][] = [];
    const execute = async (_bin: string, argv: string[]) => {
      if (argv[0] === 'send-message') {
        sent.push(argv);
        return { stdout: JSON.stringify({ response: { sendMessage: { recipientId: CONV_ID } } }), stderr: '' };
      }
      throw Error(`unexpected: ${argv.join(' ')}`);
    };
    const ev = makeMessageEvent('op-cancel-1', 'After cancel');
    const fakeSession = makeFakeSession({
      events: [ev],
      feed: { messages: [{ author: USER_KEY, operationId: 'op-cancel-1', text: 'After cancel' }], activity: [], receipts: {} },
    });
    const cp = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'cancel-test' });
    const states: BridgeStateEvent[] = [];
    const ac = new AbortController();
    try {
      await assert.rejects(() => consumeAntigravityRequests({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: dir,
        lsAddress: addr,
        csrfToken: 'tok',
        cancellingPollMs: 15,
        cancellingWaitMs: 2000,
        execute,
        page: { id: 'p1', slug: 'notes' },
        session: fakeSession.session,
        checkpoint: cp,
        roster: makeRoster(),
        signal: ac.signal,
        onState: (s: BridgeStateEvent) => {
          states.push(s);
          if (s.state === 'sent') ac.abort();
        },
      }));
    } finally {
      await cp.close();
    }
    assert.ok(polls >= 2);
    assert.ok(states.some((s) => s.state === 'deferred_cancelling'));
    assert.equal(sent.length, 1);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('coalesceMs batches multiple rapid unhandled requests into one agentapi send-message', async () => {
  const dir = ownedTempDir('agy-coalesce-');
  try {
    const sent: string[][] = [];
    const execute = async (_bin: string, argv: string[]) => {
      if (argv[0] === 'send-message') {
        sent.push(argv);
        return { stdout: JSON.stringify({ response: { sendMessage: { recipientId: CONV_ID } } }), stderr: '' };
      }
      throw Error(`unexpected: ${argv.join(' ')}`);
    };
    const ev1 = makeMessageEvent('op-c1', 'First');
    const ev2 = makeMessageEvent('op-c2', 'Second');
    const fakeSession = makeFakeSession({
      events: [ev1, ev2],
      feed: {
        messages: [
          { author: USER_KEY, operationId: 'op-c1', text: 'First' },
          { author: USER_KEY, operationId: 'op-c2', text: 'Second' },
        ],
        activity: [],
        receipts: {},
      },
    });
    const cp = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'coalesce-test' });
    const states: BridgeStateEvent[] = [];
    const ac = new AbortController();
    try {
      await assert.rejects(() => consumeAntigravityRequests({
        mode: 'agentapi',
        conversationId: CONV_ID,
        cwd: dir,
        coalesceMs: 20,
        execute,
        page: { id: 'p1', slug: 'notes' },
        session: fakeSession.session,
        checkpoint: cp,
        roster: makeRoster(),
        signal: ac.signal,
        onState: (s: BridgeStateEvent) => {
          states.push(s);
          if (states.filter((x) => x.state === 'sent').length === 2) ac.abort();
        },
      }));
    } finally {
      await cp.close();
    }
    assert.equal(sent.length, 1, 'Expected one coalesced send-message call for two rapid requests');
    const lastArg = sent[0].at(-1) ?? '';
    assert.ok(lastArg.includes('op-c1') && lastArg.includes('op-c2'));
    assert.ok(states.every((s) => s.coalescedCount === 2));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('liveness triggers ANTIGRAVITY_LS_GONE after lsLossThreshold consecutive failures to release lock cleanly', async () => {
  const dir = ownedTempDir('agy-ls-gone-');
  try {
    let permanentErr: Thrown | null = null;
    const events: BridgeStateEvent[] = [];
    const fakeSession = makeFakeSession();
    const liveness = createAntigravityConversationLiveness({
      mode: 'agentapi',
      conversationId: CONV_ID,
      cwd: dir,
      lsAddress: '127.0.0.1:1',
      csrfToken: 'tok',
      lsLossThreshold: 2,
      probeIntervalMs: 60_000,
      sessions: [{ page: { id: 'p1', slug: 'notes' }, session: fakeSession.session }],
      onState: (e: BridgeStateEvent) => events.push(e),
      onPermanentLoss: (err: Thrown) => { permanentErr = err; },
    });
    try {
      await liveness.probe(); // failure 1 (initial constructor probe)
      await liveness.probe(); // failure 2 -> triggers permanent loss
      assert.equal((permanentErr as Thrown | null)?.code, 'ANTIGRAVITY_LS_GONE');
      assert.ok(events.some((e) => e.state === 'antigravity_ls_gone'));
    } finally {
      await liveness.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('headless-stream driver streams deltas to streamAgentReply, detects soft-denies, and rejects interactive conversation ID', async () => {
  const dir = ownedTempDir('agy-headless-');
  try {
    assert.equal(resolveAgyBinary({ ANTIGRAVITY_AGENTAPI_EXE: '/home/u/.local/bin/agy' }), '/home/u/.local/bin/agy');
    // Refuse concurrent attachment to currently open interactive conversation.
    assert.throws(
      () => createHeadlessStreamDriver({
        cwd: dir,
        conversationId: CONV_ID,
        interactiveConversationId: CONV_ID,
      }),
      (err: Thrown) => err.code === 'ANTIGRAVITY_HEADLESS_CONCURRENT_CONVERSATION',
    );

    const fakeProc = new FakeChildProcess();
    const written: Array<Record<string, unknown>> = [];
    fakeProc.stdin.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (!line) return;
      written.push(JSON.parse(line) as Record<string, unknown>);
      setTimeout(() => {
        fakeProc.stdout.write(JSON.stringify({ event: 'init', conversation_id: CREATED_CONV_ID, init: { permission_mode: 'auto' } }) + '\n');
        fakeProc.stderr.write('Notice: tool run_command was soft-denied in headless mode\n');
        fakeProc.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: CREATED_CONV_ID, step_type: 'agent_response', text_delta: 'Working on it...' } }) + '\n');
        fakeProc.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: CREATED_CONV_ID, status: 'SUCCESS', response: 'Working on it...', num_turns: 1 } }) + '\n');
      }, 10);
    });

    const states: BridgeStateEvent[] = [];
    const driver = createHeadlessStreamDriver({
      cwd: dir,
      spawnProcess: () => fakeProc as unknown as AgyProcess,
    }, { onState: (s: BridgeStateEvent) => states.push(s) });

    const ev = makeMessageEvent('op-hs-1', 'Run check');
    const fakeSession = makeFakeSession({
      events: [ev],
      feed: { messages: [{ author: USER_KEY, operationId: 'op-hs-1', text: 'Run check' }], activity: [], receipts: {} },
    });
    const cp = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'hs-test' });
    const ac = new AbortController();
    try {
      await assert.rejects(() => consumeAntigravityRequests({
        mode: 'headless-stream',
        cwd: dir,
        headlessDriver: driver,
        handle: 'atlas',
        page: { id: 'p1', slug: 'notes' },
        session: fakeSession.session,
        checkpoint: cp,
        roster: makeRoster(),
        signal: ac.signal,
        onState: (s: BridgeStateEvent) => {
          states.push(s);
          if (s.state === 'headless-done') ac.abort();
        },
      }));
    } finally {
      await driver.close();
      await cp.close();
    }

    assert.equal(written.length, 1);
    assert.equal(written[0].event, 'user');
    assert.ok(fakeSession.signalFrames.some((f) => f.topic === 'agent/stream' && f.payload.text === 'Working on it...'));
    assert.ok(fakeSession.signalFrames.some((f) => f.topic === 'agent/stream' && f.payload.done === true));
    const doneState = states.find((s) => s.state === 'headless-done');
    assert.equal(doneState?.source, 'agy/headless-stream');
    assert.equal(doneState?.durableReplyVerified, false);
    assert.ok((doneState?.softDenials?.length ?? 0) >= 1);
    assert.ok(states.some((s) => s.state === 'headless_soft_deny_detected'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a headless reply previews in the message\'s room, and only an interrupt from that room stops it', async () => {
  const dir = ownedTempDir('agy-room-');
  const proc = new FakeChildProcess();
  const settle = () => new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  const fakeSession = makeFakeSession({ events: [makeMessageEvent('op-room', 'Draw it', { room: 'design' })] });
  let survivedOtherRoom = false;
  proc.stdin.on('data', () => {
    void (async () => {
      proc.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Drawing' } }) + '\n');
      await settle();
      fakeSession.hear('agent/interrupt', { room: 'main', reason: 'user_speech' });
      await settle();
      survivedOtherRoom = driver.isBusy();
      fakeSession.hear('agent/interrupt', { room: 'design', reason: 'user_stop' });
    })();
  });
  const driver = createHeadlessStreamDriver({ cwd: dir, spawnProcess: () => proc as unknown as AgyProcess });
  const cp = await openConsumerCheckpoint(join(dir, 'page.json'), { scope: 'room-test' });
  const ac = new AbortController();
  try {
    await assert.rejects(() => consumeAntigravityRequests({
      mode: 'headless-stream', cwd: dir, headlessDriver: driver, handle: 'atlas',
      page: { id: 'p1', slug: 'notes' }, session: fakeSession.session, checkpoint: cp, roster: makeRoster(), signal: ac.signal,
      onState: (s: BridgeStateEvent) => { if (s.state === 'headless-done') ac.abort(); },
    }));
  } finally {
    await driver.close();
    await cp.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.equal(survivedOtherRoom, true);
  const frames = fakeSession.signalFrames.filter((f) => f.topic === 'agent/stream').map((f) => f.payload);
  assert.equal(frames[0]?.text, 'Drawing');
  assert.ok(frames.every((frame) => frame.room === 'design'));
  assert.equal(frames.at(-1)?.done, true);
  assert.equal(frames.at(-1)?.interrupted, true);
});

test('a message to another handle on the same key, or a question for people, wakes nobody here', async () => {
  const roster = await makeRoster()();
  const answers = (extra: Record<string, unknown>) =>
    shouldAnswerEvent(makeMessageEvent('op', 'Hello', extra), { selfPublicKey: AGENT_KEY, roster });
  assert.equal(answers({}), true);
  assert.equal(answers({ toHandles: ['atlas'], to: [AGENT_KEY] }), true);
  assert.equal(answers({ toHandles: ['atlas'] }), true);
  assert.equal(answers({ toHandles: ['scout'], to: [AGENT_KEY] }), false);
  assert.equal(answers({ toHandles: ['scout'] }), false);
  assert.equal(answers({ ask: { kind: 'question', options: ['Yes', 'No'] } }), false);
});

test('a headless turn after an interrupted one gets a new process on the same conversation', async () => {
  const dir = ownedTempDir('agy-interrupt-');
  const spawned: Array<{ argv: readonly string[]; proc: FakeChildProcess }> = [];
  const driver = createHeadlessStreamDriver({
    cwd: dir,
    spawnProcess: ((_bin: string, argv: readonly string[]) => {
      const proc = new FakeChildProcess();
      proc.kill = () => true; // it takes its time to exit
      spawned.push({ argv, proc });
      const first = spawned.length === 1;
      proc.stdin.on('data', () => {
        proc.stdout.write(JSON.stringify({ event: 'init', conversation_id: CREATED_CONV_ID }) + '\n');
        proc.stdout.write(JSON.stringify(first
          ? { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Well' } }
          : { event: 'result', result: { conversation_id: CREATED_CONV_ID, status: 'SUCCESS', response: 'Second' } }) + '\n');
      });
      return proc as unknown as AgyProcess;
    }) as never,
  });
  try {
    const stop = new AbortController();
    await assert.rejects(driver.sendTurn('one', { signal: stop.signal, onTextDelta: () => stop.abort(Error('Interrupted')) }), /Interrupted/);
    const second = driver.sendTurn('two');
    spawned[0]!.proc.emit('exit', null);
    assert.equal((await second).response, 'Second');
    assert.equal(spawned.length, 2);
    assert.deepEqual(spawned[1]!.argv.slice(-2), ['--conversation', CREATED_CONV_ID]);
    assert.equal(driver.isAlive(), true);
  } finally {
    spawned[1]?.proc.emit('exit', 0);
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAntigravityDoctor detects sandbox network block and outputs exact permissions.allow snippet', async () => {
  const dir = ownedTempDir('agy-doctor-');
  try {
    await writeFile(join(dir, 'tendriller.json'), JSON.stringify({ service: 'https://tendriller.dev' }));
    const report = await runAntigravityDoctor({
      cwd: dir,
      conversationId: CONV_ID,
      execute: async (_bin: string, argv: string[]) => {
        if (argv[0] === 'send-message') return { stdout: 'Usage: agentapi send-message --title', stderr: '' };
        if (argv[0] === '--version') return { stdout: 'agy 1.5.18', stderr: '' };
        if (argv[0] === 'get-conversation-metadata') {
          return { stdout: JSON.stringify({ response: { conversationMetadata: { metadata: { projectId: 'p', workspaceUris: [pathToFileURL(dir).href] } } } }), stderr: '' };
        }
        throw Error('unexpected');
      },
      fetchImpl: async () => { throw Error('connect EACCES sandbox'); },
    });
    assert.equal(report.ok, false);
    assert.equal(report.recommendedMode, 'agentapi');
    assert.ok(report.checks.some((c: { name: string; sandboxLikelyBlocked?: boolean }) => c.name === 'service_readiness' && c.sandboxLikelyBlocked === true));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('native Antigravity plugin hooks (SessionStart & Stop) inspect bridge status cleanly and never loop', async () => {
  const dir = ownedTempDir('agy-hooks-');
  try {
    const logId = 'c'.repeat(64);
    await writeFile(join(dir, 'tendriller.json'), JSON.stringify({
      service: 'https://tendriller.dev',
      releaseChannel: { logId, logUrl: 'https://releases.example/_tendril/log' },
    }));
    const agentDir = join(dir, '.tendriller', 'agent');
    await mkdir(agentDir, { recursive: true });
    const advicePath = join(agentDir, 'channel-advisories.json');
    const advice = {
      source: { logId, viewName: 'channel/production', authPolicy: 'quorum' },
      advisories: [
        { id: 'release-notice', kind: 'security', title: 'Update Tendriller' },
        { id: 'expired', kind: 'security', title: 'Expired notice', expiresAtMs: 1 },
      ],
    };
    await writeFile(advicePath, JSON.stringify(advice));
    const statusDir = join(dir, '.tendriller', 'consumers', 'antigravity', CONV_ID);
    await mkdir(statusDir, { recursive: true });
    await writeFile(join(statusDir, 'bridge-status.json'), JSON.stringify({
      version: 1,
      pid: process.pid,
      mode: 'agentapi',
      state: 'running',
      conversationId: CONV_ID,
      lsAddress: 'localhost:11111',
      pages: ['notes'],
      pendingByPage: { notes: 2 },
      pendingCount: 2,
    }));

    interface HookOutput {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      decision?: string;
      reason?: string;
    }

    const runHook = (script: string, stdinObj: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<HookOutput> =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = execFile(process.execPath, [join(REPO_ROOT, 'plugin/antigravity/hooks', script)], {
          env: { ...process.env, ...extraEnv },
        }, (err, stdout) => {
          if (err) rejectPromise(err);
          else resolvePromise(JSON.parse(stdout.trim()) as HookOutput);
        });
        child.stdin?.end(JSON.stringify(stdinObj));
      });

    // SessionStart detects LS address mismatch on resume and injects guidance.
    const startOut = await runHook('session-start.ts', {
      conversationId: CONV_ID,
      cwd: dir,
      workspacePaths: [dir],
    }, { ANTIGRAVITY_LS_ADDRESS: 'localhost:22222', TENDRIL_RELEASE_CHANNEL_LOG_ID: '', TENDRIL_RELEASE_CHANNEL_URL: '' });
    const startMessage = startOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(startMessage.includes('earlier CLI Language Server'));
    assert.ok(startMessage.includes('1 verified release-channel advisory'));
    assert.ok(startMessage.includes('Update Tendriller'));
    assert.ok(!startMessage.includes('Expired notice'));

    advice.source.logId = 'd'.repeat(64);
    await writeFile(advicePath, JSON.stringify(advice));
    const otherLog = await runHook('session-start.ts', { conversationId: CONV_ID, cwd: dir },
      { ANTIGRAVITY_LS_ADDRESS: 'localhost:22222', TENDRIL_RELEASE_CHANNEL_LOG_ID: '', TENDRIL_RELEASE_CHANNEL_URL: '' });
    assert.ok(!(otherLog.injectSteps?.[0]?.systemMessage?.systemMessage ?? '').includes('Update Tendriller'));

    // Stop hook requests continuation when pendingCount > 0 and continuationActive is false.
    const stopContinue = await runHook('stop-check.ts', {
      conversationId: CONV_ID,
      cwd: dir,
      workspacePaths: [dir],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopContinue.decision, 'continue');
    assert.ok(stopContinue.reason?.includes('notes (2)'));

    // Stop hook stays silent when continuationActive is already true (no loop!).
    const stopOnce = await runHook('stop-check.ts', {
      conversationId: CONV_ID,
      cwd: dir,
      workspacePaths: [dir],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: true,
    });
    assert.deepEqual(stopOnce, {});

    // Stop hook respects USER_CANCELED.
    const stopCanceled = await runHook('stop-check.ts', {
      conversationId: CONV_ID,
      cwd: dir,
      workspacePaths: [dir],
      terminationReason: 'USER_CANCELED',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.deepEqual(stopCanceled, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
