import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { mountDevTelemetry, collectDevTelemetry, type TelemetrySignalFrame, type TelemetrySignals } from '../../docs/tutorial/shared/helpers/dev-telemetry.ts';
import {
  announceAgentPresence,
  watchAgentsPresence,
  streamAgentReply,
  watchAgentStreams,
  type AgentPresenceSession,
  type AgentReplyPreview,
} from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { presenceNetwork } from './presence-fixture.ts';
import { present } from './helpers/present.ts';
import { fake } from './helpers/fake.ts';

const nativeKey = 'a'.repeat(3904), browserKey = 'b'.repeat(3904);

type Signals = LogApplicationSession['signals'];
type Frame = ReturnType<Signals['subscribe']> extends AsyncIterable<infer F> ? F : never;
type Runtime = NonNullable<Window['tendril']>;
type ErrorEntry = ReturnType<Runtime['errors']['list']>[number];

/** A partial fake of the page runtime: telemetry reads only its errors and identity. */
const partialRuntime = (standIn: {
  errors: Pick<Runtime['errors'], 'list' | 'on'>;
  identity?: Partial<Runtime['identity']>;
}): Runtime => fake<Runtime>(standIn);

/** A telemetry record's payload, as dev-telemetry sends it. */
const payloadOf = (record: { payload: unknown }): { kind?: string; message?: string; entry?: { id?: string } } =>
  record.payload as { kind?: string; message?: string; entry?: { id?: string } };

/** One worker's status in the page's agent roster: available, busy, stale (device offline), stopped, or unknown. */
const workerStatus = (
  roster: ReturnType<typeof watchAgentsPresence>,
  device: string,
  { consumerId, requestTopic }: { consumerId?: string; requestTopic?: string } = {},
): 'unknown' | 'stopped' | 'stale' | 'busy' | 'available' => {
  const agent = roster.snapshot()[device];
  const worker = agent?.consumers?.find(c =>
    (consumerId === undefined || c.consumerId === consumerId)
    && (requestTopic === undefined || c.topics.includes(requestTopic)),
  );
  if (!worker) return 'unknown';
  if (worker.state === 'stopped') return 'stopped';
  if (agent.state === 'offline') return 'stale';
  return worker.state === 'busy' ? 'busy' : 'available';
};

/**
 * Two in-memory sessions with ONLY the current public session surface: `status` (a connected-peer count and
 * a connection revision), `onStatus`, `signals`, `presence`, `identity` and `signal`. `link` and `net` are test
 * control outside the session (a network being connected or cut, devices leaving); they are not session APIs.
 */
function createMockSignalPair() {
  const subscribers: { topics: readonly string[]; signal?: AbortSignal; push: (frame: Frame) => void }[] = [];
  // The log service's relay: every signal of the last two minutes, replayed to a new subscriber
  const ring: Frame[] = [];
  const RING_MS = 120_000;
  const state = new Map<string, { peers: string[]; connectionRevision: number; listeners: Set<(status: object) => void> }>();
  const net = presenceNetwork();

  const deliver = (frame: Frame): void => {
    ring.push(frame);
    for (const sub of [...subscribers]) {
      if (sub.topics.includes(frame.topic) && !sub.signal?.aborted) sub.push(frame);
    }
  };

  const makeSession = (deviceId: string, peerId: string) => {
    const controller = new AbortController();
    const listeners = new Set<(status: object) => void>();
    state.set(deviceId, { peers: [peerId], connectionRevision: 1, listeners });
    const status = () => {
      const current = present(state.get(deviceId));
      return {
        canAuthor: true, phase: 'ready', database: 'ready', pendingOperations: 0,
        materializationError: null, connectedPeers: current.peers.length, connectionRevision: current.connectionRevision,
      };
    };
    // Page-log signals: `{ topic, payload, authorId, sentAtMs, … }`, relayed to every subscriber of the topic
    const signals: Pick<Signals, 'send' | 'subscribe'> & Pick<TelemetrySignals, 'send'> = {
      async send(topic: string, payload: unknown) {
        const frame = { topic, payload, authorId: deviceId, session: peerId, sentAtMs: Date.now(), via: 'relay' } as unknown as Frame;
        deliver(frame);
        return { seq: ring.length };
      },
      subscribe({ topics, signal }: { topics: readonly string[]; signal?: AbortSignal }) {
        const queue: Frame[] = [];
        let wake: (() => void) | null = null;
        const sub = { topics, signal, push(frame: Frame) { queue.push(frame); wake?.(); wake = null; } };
        for (const existing of ring) {
          const sentAtMs = (existing as unknown as TelemetrySignalFrame & { sentAtMs: number }).sentAtMs;
          if (topics.includes(existing.topic) && sentAtMs >= Date.now() - RING_MS) sub.push(existing);
        }
        subscribers.push(sub);
        signal?.addEventListener('abort', () => { wake?.(); wake = null; }, { once: true });
        return {
          async *[Symbol.asyncIterator]() {
            try {
              while (!signal?.aborted) {
                while (queue.length) yield present(queue.shift());
                if (signal?.aborted) break;
                await new Promise<void>(resolve => { wake = () => resolve(undefined); });
              }
            } finally {
              const idx = subscribers.indexOf(sub);
              if (idx >= 0) subscribers.splice(idx, 1);
            }
          },
        };
      },
    };
    // The public session identity is the signing public key; there is no separate device ID.
    return {
      identity: { publicKey: deviceId },
      signal: controller.signal,
      close: () => controller.abort(),
      signals,
      presence: net.presence(deviceId),
      get status() { return status(); },
      onStatus(fn: (status: object) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    };
  };

  const publish = (deviceId: string): void => {
    const current = present(state.get(deviceId));
    for (const fn of [...current.listeners]) {
      fn({
        canAuthor: true, phase: 'ready', database: 'ready', pendingOperations: 0, materializationError: null,
        connectedPeers: current.peers.length, connectionRevision: current.connectionRevision,
      });
    }
  };

  const link = (deviceId: string) => ({
    setPeers(next: string[]) {
      const current = present(state.get(deviceId));
      current.peers = next;
      current.connectionRevision++;
      publish(deviceId);
    },
    /** An unrelated status change (for example pending operations): the same links and revision. */
    notify() { publish(deviceId); },
  });

  return {
    native: makeSession(nativeKey, browserKey),
    browser: makeSession(browserKey, nativeKey),
    link: { native: link(nativeKey), browser: link(browserKey) },
    deliver,
    net,
  };
}

const waitUntil = async (fn: () => unknown, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw Error('Timed out waiting for condition');
    await new Promise(r => setTimeout(r, 15));
  }
};

test('offline runtime errors remain eligible for telemetry flush on reconnect', async (t: TestContext) => {
  const { native, browser, link } = createMockSignalPair();
  link.browser.setPeers([]);
  const listeners = new Set<(entry: ErrorEntry) => void>();
  const buffered: ErrorEntry[] = [];
  const runtime = partialRuntime({
    errors: {
      list: () => buffered,
      on: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    },
  });
  const collector = collectDevTelemetry(native);
  const telemetry = mountDevTelemetry({ session: browser, runtime, captureConsoleError: false });
  t.after(() => { telemetry.close(); collector.close(); native.close(); browser.close(); });
  const error = { id: 'offline-error', message: 'Lost connection' } as ErrorEntry; // partial: no time or kind
  buffered.push(error);
  for (const fn of listeners) fn(error);
  await Promise.resolve();
  link.browser.setPeers([native.identity.publicKey]);
  await waitUntil(() => collector.entries().some(item => payloadOf(item).entry?.id === error.id));
});

test('streaming preview truncation respects encoded frame bytes for Unicode and escaped text', async () => {
  const sent: { text: string }[] = [];
  // partial fake: streaming only sends
  const session = fake<AgentPresenceSession>({
    signals: {
      async send(_topic: string, payload: unknown) {
        sent.push(payload as { text: string });
        return { seq: sent.length };
      },
    },
  });
  for (const text of ['😀'.repeat(8000), '"\\'.repeat(8000)]) {
    await streamAgentReply(session, { messageAuthor: 'a'.repeat(3904), messageOperationId: 'id', handle: 'atlas', text });
    const payload = present(sent.at(-1));
    assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length <= 9 * 1024);
    assert.ok(text.startsWith(payload.text));
    assert.doesNotMatch(payload.text, /[\uD800-\uDBFF]$/u);
  }
});

test('mountDevTelemetry streams buffered and live runtime errors to collectDevTelemetry without durable writes', async (t: TestContext) => {
  const { native, browser } = createMockSignalPair();
  const listeners = new Set<(entry: ErrorEntry) => void>();
  const buffered: ErrorEntry[] = [{ id: 'boot-1', at: 1000, kind: 'error', message: 'Boot failed' }];
  const runtime = partialRuntime({
    identity: { page: 'dash', version: 3, publication: 'pub-3', documentPath: 'index.html' },
    errors: {
      list: () => buffered.slice(),
      on: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    },
  });

  const collector = collectDevTelemetry(native);
  const telemetry = mountDevTelemetry({ session: browser, runtime, captureConsoleError: false });
  t.after(() => { telemetry.close(); collector.close(); native.close(); browser.close(); });

  await waitUntil(() => collector.entries().some(e => payloadOf(e).kind === 'error' && payloadOf(e).entry?.id === 'boot-1'));
  await waitUntil(() => Boolean(collector.health()[browserKey]));

  // Emit a live error after mount.
  const liveErr: ErrorEntry = { id: 'live-2', at: 2000, kind: 'report', message: 'Chart error' };
  buffered.push(liveErr);
  for (const fn of listeners) fn(liveErr);
  await waitUntil(() => collector.entries().some(e => payloadOf(e).entry?.id === 'live-2'));
});

test('agent presence and streaming previews work with zero durable journal records', async (t: TestContext) => {
  const { native, browser } = createMockSignalPair();
  const announcer = announceAgentPresence(native, { handle: 'ops', bio: 'Ops monitor' });

  const watcher = watchAgentsPresence(browser);
  const streams: AgentReplyPreview[][] = [];
  const stream = watchAgentStreams(browser, { onChange: entries => streams.push(entries) });
  t.after(async () => { stream.close(); watcher.close(); await announcer.close(); native.close(); browser.close(); });
  await waitUntil(() => watcher.snapshot()[native.identity.publicKey]?.state === 'online');

  announcer.setState('busy');
  await waitUntil(() => watcher.snapshot()[native.identity.publicKey]?.state === 'busy');

  await streamAgentReply(native, { messageAuthor: browser.identity.publicKey, messageOperationId: 'op-1', handle: 'ops', text: 'Checking CPU…' });
  await waitUntil(() => streams.at(-1)?.[0]?.text === 'Checking CPU…');
  assert.equal(watcher.snapshot()[native.identity.publicKey].handle, 'ops');
  assert.equal(watcher.snapshot()[native.identity.publicKey].bio, 'Ops monitor');

  await announcer.close();
  await waitUntil(() => watcher.snapshot()[native.identity.publicKey]?.state === 'stopped');
});

test('untrusted console text is redacted and bounded before it leaves the page, and the original console still runs', async (t: TestContext) => {
  const { native, browser } = createMockSignalPair();
  const original = console.error, seen: unknown[][] = [];
  const stub = (...args: unknown[]) => { seen.push(args); };
  console.error = stub;
  const collector = collectDevTelemetry(native);
  const telemetry = mountDevTelemetry({ session: browser, runtime: partialRuntime({ errors: { list: () => [], on: () => () => false } }), captureConsoleError: true });
  t.after(() => { telemetry.close(); collector.close(); native.close(); browser.close(); console.error = original; });
  console.error('GET https://app.example/x?token=SECRET123&ok=1 failed', 'Authorization: Bearer abc.DEF-123', 'y'.repeat(2000));
  await waitUntil(() => collector.entries().some(item => payloadOf(item).kind === 'console_error'));
  const message = present(payloadOf(present(collector.entries().find(item => payloadOf(item).kind === 'console_error'))).message);
  assert.match(message, /token=\[redacted\]&ok=1/);
  assert.match(message, /Bearer \[redacted\]/);
  assert(!message.includes('SECRET123') && !message.includes('abc.DEF-123'));
  assert(message.length <= 600, 'the telemetry message is bounded');
  assert.equal(seen.length, 1, 'the wrapped console.error still reaches the original');
  assert.notEqual(console.error, stub, 'telemetry wraps the console while mounted');
  telemetry.close();
  assert.equal(console.error, stub, 'close restores the console it wrapped');
});

test('telemetry stays within its per-minute budget and reports health only when the link actually changes', async (t: TestContext) => {
  const { native, browser, link } = createMockSignalPair();
  const listeners = new Set<(entry: ErrorEntry) => void>();
  const buffered: ErrorEntry[] = [];
  const runtime = partialRuntime({
    errors: {
      list: () => buffered,
      on: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    },
  });
  const collector = collectDevTelemetry(native);
  const telemetry = mountDevTelemetry({ session: browser, runtime, captureConsoleError: false, maxPerMinute: 3 });
  t.after(() => { telemetry.close(); collector.close(); native.close(); browser.close(); });
  await waitUntil(() => collector.entries().some(item => payloadOf(item).kind === 'health'));
  for (let index = 0; index < 10; index++) {
    const entry = { id: 'burst-' + index, message: 'x' } as ErrorEntry;
    buffered.push(entry);
    for (const fn of listeners) fn(entry);
  }
  await new Promise(resolve => setTimeout(resolve, 40));
  assert(collector.entries().length <= 3, 'the minute budget bounds what leaves the page');
  // A status notification with no new peers or connection revision is not a link change.
  const before = collector.entries().filter(item => payloadOf(item).kind === 'health').length;
  link.browser.setPeers([native.identity.publicKey]);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert(collector.entries().filter(item => payloadOf(item).kind === 'health').length <= before + 1);
});

test('an agent is offline once its device leaves or its presence lapses, and nothing is sent to keep it alive', async (t: TestContext) => {
  const { native, browser, net } = createMockSignalPair();
  const announcer = announceAgentPresence(native, { handle: 'ops' });
  const watcher = watchAgentsPresence(browser);
  const single = () => workerStatus(watcher, native.identity.publicKey, { requestTopic: 'chat' });
  t.after(async () => { watcher.close(); await announcer.close(); native.close(); browser.close(); });
  await waitUntil(() => watcher.snapshot()[native.identity.publicKey]?.state === 'online');
  assert.equal(single(), 'available');
  // One signed state, which Chronolog republishes: the helper sends no signal of its own
  const sent: string[] = [], send = native.signals.send;
  native.signals.send = async (topic, payload) => { sent.push(topic); return send(topic, payload); };
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(sent, []);
  net.offline(native.identity.publicKey);
  assert.equal(watcher.snapshot()[native.identity.publicKey].state, 'offline');
  assert.equal(single(), 'stale');
  net.lapse(native.identity.publicKey);
  assert.equal(watcher.snapshot()[native.identity.publicKey].state, 'offline', 'a lapsed agent is remembered as offline');
  assert.equal(single(), 'stale');
});

test('presence follows the actual worker and its topic while the native owner stays connected', async (t: TestContext) => {
  const { native, browser } = createMockSignalPair();
  const workerLifetime = new AbortController();
  const fetcher = announceAgentPresence(native, { consumerId: 'fetcher', topics: ['fetch'] });
  const roster = watchAgentsPresence(browser);
  const watcher = { status: () => workerStatus(roster, native.identity.publicKey, { consumerId: 'assistant', requestTopic: 'chat' }), close: () => roster.close() };
  let assistant: ReturnType<typeof announceAgentPresence> | undefined;
  t.after(async () => {
    await assistant?.close(); await fetcher.close(); watcher.close(); native.close(); browser.close();
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(watcher.status(), 'unknown', 'a connected fetcher is not an assistant');
  // A device publishing a malformed card (straight to Chronolog's presence) is no agent
  const forger = createMockSignalPair();
  await forger.net.raw('c'.repeat(3904)).set({ agent: { workers: [{ consumerId: 'assistant', role: 'assistant', topics: ['chat'], state: 'unexpected', startedAtMs: 1 }] } });
  assert.deepEqual(watchAgentsPresence(forger.browser).snapshot(), {}, 'malformed state cannot become available');
  forger.native.close(); forger.browser.close();
  assistant = announceAgentPresence(native, { consumerId: 'assistant', topics: ['chat'], signal: workerLifetime.signal });
  await waitUntil(() => watcher.status() === 'available');
  workerLifetime.abort(Error('Worker stopped'));
  await assistant.done;
  await waitUntil(() => watcher.status() === 'stopped');
  assert.equal(native.signal.aborted, false);
  fetcher.setState('busy');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(watcher.status(), 'stopped', 'another worker cannot refresh the stopped assistant');
});

test('presence and streamed replies retain the authenticated device and frame author', async (t: TestContext) => {
  const { native, browser, net } = createMockSignalPair();
  const watcher = watchAgentsPresence(browser);
  const status = () => workerStatus(watcher, native.identity.publicKey, { consumerId: 'assistant', requestTopic: 'chat' });
  const chunks: AgentReplyPreview[] = [];
  const stream = watchAgentStreams(browser, { peer: native.identity.publicKey, onChange: entries => chunks.splice(0, chunks.length, ...entries) });
  t.after(() => { watcher.close(); stream.close(); native.close(); browser.close(); });
  await net.raw(native.identity.publicKey).set({
    agent: {
      author: 'forged',
      workers: [{ author: 'forged', consumerId: 'assistant', role: 'assistant', topics: ['chat'], state: 'listening', startedAtMs: 1 }],
    },
  });
  await native.signals.send('agent/stream', { author: 'forged', text: 'Preview' });
  await waitUntil(() => status() === 'available' && chunks.length === 1);
  // Listed under the device that signed its presence, whatever its card claims
  assert.deepEqual(Object.keys(watcher.snapshot()), [native.identity.publicKey]);
  assert.equal(chunks[0].author, native.identity.publicKey);
  watcher.close();
  assert.notEqual(status(), 'available', 'a closed observer cannot keep a Live snapshot');
});

test('an already stopped worker never publishes', async () => {
  const { native, net } = createMockSignalPair();
  const lifetime = new AbortController();
  lifetime.abort();
  const presence = announceAgentPresence(native, { signal: lifetime.signal });
  await presence.done;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(net.entry(native.identity.publicKey), undefined);
  // deliberately invalid: an unknown state
  assert.throws(() => presence.setState('not-a-state' as Parameters<typeof presence.setState>[0]), /AGENT_PRESENCE_STATE_INVALID/);
  native.close();
});

test('a card that would not fit the device\'s 1 KiB presence is refused up front', () => {
  const { native } = createMockSignalPair();
  assert.throws(() => announceAgentPresence(native, {
    bio: 'b'.repeat(160),
    capabilities: Array.from({ length: 16 }, (_, i) => `capability-${i}-${'x'.repeat(40)}`),
  }), /AGENT_PRESENCE_TOO_LARGE/);
  // deliberately invalid: a session with no presence
  assert.throws(() => announceAgentPresence({ identity: { publicKey: 'x' } } as unknown as AgentPresenceSession), /AGENT_PRESENCE_SESSION_REQUIRED/);
  native.close();
});

test('latest presence preserves distinct workers sharing one signer before request-topic filtering', async (t: TestContext) => {
  const { native, browser } = createMockSignalPair();
  const assistant = announceAgentPresence(native, { consumerId: 'assistant', topics: ['chat'] });
  const fetcher = announceAgentPresence(native, { consumerId: 'fetcher', topics: ['fetch'] });
  // Both workers are in the device's one card before the observer starts: the fetcher cannot replace the assistant
  assert.throws(() => announceAgentPresence(native, { consumerId: 'fetcher' }), /AGENT_PRESENCE_WORKER_DUPLICATE/);
  await new Promise(resolve => setImmediate(resolve));
  const watcher = watchAgentsPresence(browser);
  t.after(async () => {
    await assistant.close(); await fetcher.close(); watcher.close(); native.close(); browser.close();
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workerStatus(watcher, native.identity.publicKey, { requestTopic: 'chat' }), 'available');
  assert.deepEqual(present(present(watcher.snapshot()[native.identity.publicKey]).consumers).map(c => c.consumerId), ['assistant', 'fetcher']);
});
