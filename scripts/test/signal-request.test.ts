import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import {
  createSignalRequests,
  serveSignalRequests,
  whenConnected,
  createAgentRpc,
  serveAgentRpc,
  type ReceivedSignal,
  type RequestHandler,
  type SubscribeOptions,
} from '../../docs/tutorial/shared/helpers/signal-request.ts';
import { fake } from './helpers/fake.ts';

const recipientId = (key: string): string => createHash('sha256').update(key).digest('hex');

interface SentSignal {
  from: string;
  topic: string;
  payload: Record<string, unknown>;
}
interface BusFaults {
  send?: (message: SentSignal) => unknown;
}
interface BusSubscriber {
  from: string;
  topics: readonly string[];
  push(value: ReceivedSignal): void;
}

// Two sessions on one in-memory live-signal bus. `faults` lets a test drop or refuse
// individual sends, as a slow phone link or a stalled relay would.
function bus(faults: BusFaults = {}, browserId = 'browser', nativeId = 'native') {
  const subscribers = new Set<BusSubscriber>();
  const sent: SentSignal[] = [];
  const session = (deviceId: string, _peer: string) => ({
    // The public session identity is the signing public key; there is no separate device ID.
    identity: { publicKey: deviceId },
    // The current public session reports a connected-peer count; there is no nested participation object.
    status: { connectedPeers: 1, connectionRevision: 1 },
    onStatus(_listener?: (status: { connectedPeers: number; connectionRevision: number }) => void) { return () => {}; },
    signals: {
      async send(topic: string, payload: Record<string, unknown>) {
        sent.push({ from: deviceId, topic, payload });
        const fault = await faults.send?.({ from: deviceId, topic, payload });
        if (fault === 'refuse') throw Object.assign(Error('stalled'), { code: 'SIGNAL_SEND_TIMEOUT' });
        if (fault === 'drop') return; // accepted locally, lost on the way (live signals are unreliable)
        for (const subscriber of subscribers) {
          if (subscriber.from !== deviceId && subscriber.topics.includes(topic)) {
            subscriber.push({ authorId: deviceId, payload: structuredClone(payload) });
          }
        }
      },
      subscribe({ topics = [], signal = undefined }: SubscribeOptions = {}) {
        const queue: ReceivedSignal[] = [];
        const waiters: ((result: IteratorResult<ReceivedSignal>) => void)[] = [];
        const subscriber: BusSubscriber = {
          from: deviceId,
          topics,
          push(value) {
            const waiter = waiters.shift();
            if (waiter) waiter({ value, done: false });
            else queue.push(value);
          },
        };
        subscribers.add(subscriber);
        signal?.addEventListener('abort', () => {
          subscribers.delete(subscriber);
          for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true });
        }, { once: true });
        return {
          [Symbol.asyncIterator](): AsyncIterator<ReceivedSignal> {
            return {
              next: () => (queue.length
                ? Promise.resolve({ value: queue.shift()!, done: false })
                : signal?.aborted
                  ? Promise.resolve({ value: undefined, done: true })
                  : new Promise(resolve => waiters.push(resolve))),
            };
          },
        };
      },
    },
  });
  return { browser: session(browserId, nativeId), native: session(nativeId, browserId), other: session('other', 'native'), sent, subscribers };
}

async function roundTrip(faults: BusFaults) {
  const { browser, native, sent } = bus(faults);
  const stop = new AbortController();
  let computed = 0;
  void serveSignalRequests(native, {
    signal: stop.signal,
    handle: async () => {
      computed++;
      return { rows: Array.from({ length: 40 }, (_v, i) => 'row ' + i + ' ' + 'x'.repeat(900)) };
    },
  });
  const requests = createSignalRequests(browser, { peer: 'native', retryMs: 50 });
  try {
    const answer = await requests.request('rows', null, { timeoutMs: 10_000 }) as { rows: string[] };
    return { answer, computed, sent };
  } finally {
    requests.close();
    stop.abort();
  }
}

test('a multi-piece reply completes even when a middle piece is lost in transit', async () => {
  let dropped = false;
  const { answer, computed, sent } = await roundTrip({
    send: ({ topic, payload }) => (topic === 'app/reply' && payload.i === 2 && !dropped && (dropped = true) ? 'drop' : undefined),
  });
  assert.equal(answer.rows.length, 40);
  assert.equal(computed, 1, 'a repeat request is answered from the cache, not recomputed');
  assert.ok(sent.filter(item => item.topic === 'app/request').length >= 2, 'the page asked again for the incomplete reply');
});

test('agent RPC addresses full ML-DSA-65 identities using signed recipient fingerprints', async () => {
  const clientKey = 'a'.repeat(3904);
  const serverKey = 'b'.repeat(3904);
  const f = bus({}, clientKey, serverKey);
  const stop = new AbortController();
  const answer = { body: 'post-quantum '.repeat(4000) };
  const service = serveAgentRpc(f.native, {
    signal: stop.signal,
    handle: (_method, input, from) => {
      assert.equal(from.from, clientKey);
      assert.deepEqual(input, { query: 'example' });
      return answer;
    },
  });
  const client = createAgentRpc(f.browser, { retryMs: 20 });
  try {
    assert.deepEqual(await client.call(serverKey, 'rows', { query: 'example' }), answer);
    const request = f.sent.find(frame => frame.topic === 'agent/rpc/req');
    assert.ok(request);
    assert.equal(request.payload.to, recipientId(serverKey));
    const replies = f.sent.filter(frame => frame.topic === 'agent/rpc/res');
    assert.ok(replies.length > 1);
    assert.ok(replies.every(frame => frame.payload.r === recipientId(clientKey)));
    assert.ok(f.sent.every(frame => new TextEncoder().encode(JSON.stringify(frame.payload)).length <= 9 * 1024));
    await assert.rejects(client.call('a'.repeat(64), 'rows'), { code: 'REQUEST_TARGET_INVALID' });
  } finally {
    client.close();
    stop.abort();
    await service;
  }
});

const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
async function until(predicate: () => unknown): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('The expected protocol checkpoint was not reached');
}
async function fixture(t: TestContext, { faults, handle, cacheMs }: { faults?: BusFaults; handle?: RequestHandler; cacheMs?: number } = {}) {
  const f = bus(faults);
  const stop = new AbortController();
  const service = serveSignalRequests(f.native, {
    signal: stop.signal,
    handle: handle ?? (() => null),
    ...(cacheMs === undefined ? {} : { cacheMs }),
  });
  const requests = createSignalRequests(f.browser, { peer: 'native', retryMs: 10 });
  t.after(async () => {
    requests.close();
    stop.abort();
    await service;
  });
  return { ...f, service, requests };
}

test('complete JSON payloads fit the byte cap with Unicode, escaping and surrogate pairs', async t => {
  const answer = { value: '漢😀"\\\n'.repeat(6000) };
  const f = await fixture(t, {
    handle: () => answer,
    faults: {
      send({ topic, payload }) {
        assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length <= 9 * 1024, topic);
      },
    },
  });
  assert.deepEqual(await f.requests.request('unicode'), answer);
  assert.ok(f.sent.filter(v => v.topic === 'app/reply').length > 2);
});

test('oversized answers produce one bounded readable error before sending fragments', async t => {
  const f = await fixture(t, { handle: () => 'x'.repeat(12 * 1024 * 1024) });
  await assert.rejects(f.requests.request('large'), { code: 'REQUEST_REPLY_TOO_LARGE' });
  const replies = f.sent.filter(v => v.topic === 'app/reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].payload.code, 'REQUEST_REPLY_TOO_LARGE');
});

test('same cached reply has only one send in flight under repeated client retries', async t => {
  let release!: () => void;
  let blocked = 0;
  let computed = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, {
    handle: () => { computed++; return 'x'.repeat(40_000); },
    faults: {
      async send({ topic, payload }) {
        if (topic === 'app/reply' && payload.i === 0) { blocked++; await gate; }
      },
    },
  });
  const pending = f.requests.request('q');
  await until(() => f.sent.filter(v => v.topic === 'app/request').length >= 4);
  assert.equal(computed, 1);
  assert.equal(blocked, 1);
  release();
  assert.equal(((await pending) as string).length, 40_000);
});

test('cache expiry cannot combine fragments from different computations', async t => {
  let calls = 0;
  let firstGeneration: unknown;
  const f = await fixture(t, {
    cacheMs: 0,
    handle: () => ({ text: (calls++ === 0 ? 'A' : 'B').repeat(30_000) }),
    faults: {
      send({ topic, payload }) {
        if (topic !== 'app/reply') return;
        firstGeneration ??= payload.g;
        if (payload.g === firstGeneration && Number(payload.i) > 0) return 'drop';
      },
    },
  });
  assert.equal(((await f.requests.request('changing')) as { text: string }).text, 'B'.repeat(30_000));
  assert.ok(calls >= 2);
});

test('reply validation rejects huge indexes, changing counts and conflicting duplicates', async () => {
  for (const fragments of [
    [{ i: 0, n: Number.MAX_SAFE_INTEGER, z: '"x"' }],
    [{ i: 0, n: 2, z: '"x' }, { i: 1, n: 3, z: '"' }],
    [{ i: 0, n: 2, z: '"x' }, { i: 0, n: 2, z: '"y' }],
  ]) {
    const f = bus();
    const requests = createSignalRequests(f.browser, { peer: 'native' });
    try {
      const pending = requests.request('q');
      await until(() => f.sent.length);
      const id = f.sent[0].payload.id;
      for (const part of fragments) await f.native.signals.send('app/reply', { id, g: 'generation', r: recipientId('browser'), ...part });
      await assert.rejects(pending, { code: 'REQUEST_REPLY_INVALID' });
    } finally {
      requests.close();
    }
  }
});

test('cache identity includes author and preserves original question/input for a retained ID', async t => {
  const calls: { q: string; input: unknown; from: string }[] = [];
  const f = await fixture(t, { handle: (q, input, { from }) => { calls.push({ q, input, from }); return calls.at(-1); } });
  f.requests.close();
  const send = (session: ReturnType<typeof bus>['browser'], q: string, input: unknown) =>
    session.signals.send('app/request', { id: 'same-id', q, input });
  await send(f.browser, 'first', { value: 1 });
  await until(() => f.sent.some(v => v.topic === 'app/reply'));
  const initial = f.sent.find(v => v.topic === 'app/reply')!.payload;
  await turn();
  await send(f.browser, 'changed', { value: 2 });
  await until(() => f.sent.filter(v => v.topic === 'app/reply').length === 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(f.sent.filter(v => v.topic === 'app/reply')[1].payload, initial);
  await send(f.other, 'other-question', { value: 3 });
  await until(() => calls.length === 2);
  assert.deepEqual(calls[1], { q: 'other-question', input: { value: 3 }, from: 'other' });
});

test('pending handlers are bounded and cancellation settles even when providers ignore it', async () => {
  const f = bus();
  const stop = new AbortController();
  let handlers = 0;
  const service = serveSignalRequests(f.native, { signal: stop.signal, handle: () => { handlers++; return new Promise(() => {}); } });
  for (let i = 0; i < 40; i++) await f.browser.signals.send('app/request', { id: String(i), q: 'q' });
  await until(() => handlers === 32);
  await turn();
  assert.equal(handlers, 32);
  stop.abort();
  await service;
  assert.equal(f.subscribers.size, 0);
});

test('client pending-request bound is enforced and close settles every waiter', async () => {
  const f = bus();
  f.browser.status.connectedPeers = 0;
  const requests = createSignalRequests(f.browser, { peer: 'native' });
  const pending = Array.from({ length: 16 }, () => requests.request('q'));
  const results = Promise.allSettled(pending);
  await assert.rejects(requests.request('overflow'), { code: 'REQUEST_BUSY' });
  requests.close();
  assert.ok((await results).every(v => v.status === 'rejected' && (v.reason as { code?: string }).code === 'REQUEST_CLOSED'));
});

test('terminal send failure rejects the service instead of silently abandoning replies', async () => {
  const f = bus();
  f.native.signals.send = async () => { throw Object.assign(Error('broken'), { code: 'BROKEN_ROUTE' }); };
  const checked = assert.rejects(serveSignalRequests(f.native, { handle: () => 'answer' }), { code: 'BROKEN_ROUTE' });
  await f.browser.signals.send('app/request', { id: 'request', q: 'q' });
  await checked;
});

test('a piece refused with SIGNAL_SEND_TIMEOUT is retried and does not drop the rest of the reply', async () => {
  let refused = 0;
  const { answer, sent } = await roundTrip({
    send: ({ topic, payload }) => (topic === 'app/reply' && payload.i === 1 && refused++ < 2 ? 'refuse' : undefined),
  });
  assert.equal(answer.rows.length, 40);
  assert.equal(refused >= 3, true, 'the refused piece was attempted again');
  const pieces = new Set(sent.filter(item => item.topic === 'app/reply').map(item => Number(item.payload.i)));
  assert.equal(pieces.size, answer.rows.length ? Math.max(...pieces) + 1 : 0, 'every piece index was sent');
});

test('broadcast ID reuse cannot substitute another member answer or error', async t => {
  for (const attackerFails of [false, true]) {
    let release!: (value: unknown) => void;
    const f = await fixture(t, {
      handle: (_q, input, { from }) => {
        if (from === 'browser') return new Promise(resolve => { release = resolve; });
        if (attackerFails) throw Error('attacker failure');
        return input;
      },
    });
    let settled = false;
    const pending = f.requests.request('q', 'victim').finally(() => { settled = true; });
    await until(() => release);
    const id = f.sent.find(v => v.topic === 'app/request')!.payload.id;
    await f.other.signals.send('app/request', { id, q: 'q', input: 'attacker' });
    await until(() => f.sent.some(v => v.topic === 'app/reply' && v.payload.r === recipientId('other')));
    await turn();
    assert.equal(settled, false);
    release('victim');
    assert.equal(await pending, 'victim');
    assert.ok(f.sent.filter(v => v.topic === 'app/reply').every(v => ['browser', 'other'].map(recipientId).includes(String(v.payload.r))));
  }
});

test('delayed old generations do not retire a valid newer assembly', async () => {
  const f = bus();
  const requests = createSignalRequests(f.browser, { peer: 'native' });
  try {
    const pending = requests.request('q');
    await until(() => f.sent.length);
    const id = f.sent[0].payload.id;
    for (const part of [
      { g: 'new', i: 0, n: 2, z: '"new' },
      { g: 'old', i: 0, n: 2, z: '"old' },
      { g: 'new', i: 1, n: 2, z: ' answer"' },
    ]) await f.native.signals.send('app/reply', { id, r: recipientId('browser'), ...part });
    assert.equal(await pending, 'new answer');
  } finally {
    requests.close();
  }
});

test('generation metadata and aggregate assembly bytes have shared hard bounds', async () => {
  for (const kind of ['count', 'bytes'] as const) {
    const f = bus();
    const requests = createSignalRequests(f.browser, { peer: 'native' });
    try {
      const pending = requests.request('q');
      const checked = assert.rejects(pending, { code: kind === 'count' ? 'REQUEST_REPLY_INVALID' : 'REQUEST_REPLY_TOO_LARGE' });
      await until(() => f.sent.length);
      const id = f.sent[0].payload.id;
      const count = kind === 'count' ? 33 : 360;
      for (let i = 0; i < count; i++) {
        await f.native.signals.send('app/reply', {
          id,
          r: recipientId('browser'),
          g: kind === 'count' ? String(i) : String(i % 2),
          i: Math.floor(i / 2),
          n: 512,
          z: kind === 'count' ? 'x' : 'x'.repeat(12_000),
        });
      }
      await checked;
    } finally {
      requests.close();
    }
  }
});

test('arbitrary thrown values yield bounded request errors without killing service', async t => {
  const hostile = { get message(): string { throw Error('getter'); }, get code(): string { throw Error('getter'); } };
  for (const thrown of [null, undefined, hostile]) {
    const f = await fixture(t, { handle: q => { if (q === 'bad') throw thrown; return 'healthy'; } });
    await assert.rejects(f.requests.request('bad'), { code: 'REQUEST_FAILED' });
    assert.equal(await f.requests.request('good'), 'healthy');
  }
});

test('timed-out providers retain actual execution capacity until real settlement', async () => {
  const realTimeout = globalThis.setTimeout;
  // Scale only the service's fixed 30s deadlines, not caller waits or retry timers.
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realTimeout(callback, ms === 30_000 ? 5 : ms, ...args)) as typeof setTimeout;
  const f = bus();
  const stop = new AbortController();
  const providers: { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }[] = [];
  let calls = 0;
  const service = serveSignalRequests(f.native, {
    signal: stop.signal,
    cacheMs: 0,
    handle: () => {
      calls++;
      return new Promise((resolve, reject) => providers.push({ resolve, reject }));
    },
  });
  try {
    for (let i = 0; i < 32; i++) await f.browser.signals.send('app/request', { id: String(i), q: 'q' });
    await until(() => f.sent.filter(v => v.topic === 'app/reply').length === 32);
    assert.equal(calls, 32);
    for (let i = 32; i < 64; i++) await f.browser.signals.send('app/request', { id: String(i), q: 'q' });
    await until(() => f.sent.filter(v => v.topic === 'app/reply').length === 64);
    assert.equal(calls, 32);
    assert.ok(f.sent.filter(v => v.topic === 'app/reply').slice(32).every(v => v.payload.code === 'REQUEST_BUSY'));
    stop.abort();
    await service;
    const sent = f.sent.length;
    providers.forEach((p, i) => (i % 2 ? p.reject(null) : p.resolve('too late')));
    await turn();
    assert.equal(f.sent.length, sent);
  } finally {
    globalThis.setTimeout = realTimeout;
    stop.abort();
    await service;
  }
});

// A referenced deadline: AbortSignal.timeout() is unreferenced and cannot keep a test's event loop alive.
const deadlineSignal = (ms: number): AbortSignal => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(Object.assign(Error('deadline'), { name: 'TimeoutError' })), ms);
  return stop.signal;
};

test('whenConnected waits on the session peer count and status stream, and releases its subscription', async () => {
  await assert.rejects(whenConnected({ status: { connectedPeers: 0 }, onStatus: () => () => {} }, 'native', { signal: deadlineSignal(20) }), { name: 'TimeoutError' });
  const listeners = new Set<(status: { connectedPeers: number; connectionRevision: number }) => void>();
  const live = { status: { connectedPeers: 0 }, onStatus(listener: (status: { connectedPeers: number; connectionRevision: number }) => void) { listeners.add(listener); return () => listeners.delete(listener); } };
  const waiting = whenConnected(live, 'native');
  assert.equal(listeners.size, 1);
  for (const listener of listeners) listener({ connectedPeers: 0, connectionRevision: 2 });
  assert.equal(listeners.size, 1, 'a status without a peer keeps waiting');
  for (const listener of listeners) listener({ connectedPeers: 1, connectionRevision: 3 });
  await waiting;
  assert.equal(listeners.size, 0, 'the status subscription is released on success');
  // A count permits an attempt; replies still authenticate the named peer and request identity.
  await whenConnected({ status: { connectedPeers: 1 }, onStatus: () => () => {} }, 'native');
  // A nested participation controller is not part of the public session and is never consulted.
  const nested = {
    participation: { status: { connectedPeers: ['native'] }, onStatus: () => () => {} },
    status: { connectedPeers: 0 },
    onStatus: () => () => {},
  };
  await assert.rejects(whenConnected(nested, 'native', { signal: deadlineSignal(20) }), { name: 'TimeoutError' });
});

test('generated replies fit a page log\'s relayed signals and arrive whole', { timeout: 30_000 }, async t => {
  const [{ pageClient, pageLogHost }, { agentPipe }] = await Promise.all([
    import('./page-log-fixture.ts'),
    import('../../docs/tutorial/shared/helpers/agent-pipe.ts'),
  ]);
  const host = pageLogHost();
  const pipe = agentPipe();
  t.after(() => host.close());
  const open = async (account: string) => pageClient(await host.open({ account, imports: pipe.imports, topics: pipe.topics, syncIntervalMs: 50 }));
  const page = await open('acct:owner');
  const worker = await open('agent:worker');
  await host.syncAll();
  assert.match(worker.identity.publicKey, /^[a-f0-9]{3904}$/);
  // The log service refuses a signal over its bound; a reply piece is far below it
  await assert.rejects(worker.signals.send('app/reply', { z: 'x'.repeat(70_000) }), /SIGNAL_TOO_LARGE/);
  const f = bus({}, worker.identity.publicKey);
  const stop = new AbortController();
  const service = serveSignalRequests(f.native, { signal: stop.signal, handle: () => ({ rows: '漢😀"\\\n'.repeat(12_000) }) });
  const received: { payload: unknown; authorId: string }[] = [];
  const listening = new AbortController();
  t.after(() => listening.abort());
  const reading = (async () => {
    try {
      for await (const signal of page.signals.subscribe({ topics: ['app/reply'], signal: listening.signal })) received.push(signal);
    } catch {}
  })();
  try {
    await f.browser.signals.send('app/request', { id: crypto.randomUUID(), q: 'rows' });
    await until(() => f.sent.some(v => v.topic === 'app/reply' && v.payload.i === Number(v.payload.n) - 1));
    const replies = f.sent.filter(v => v.topic === 'app/reply');
    assert.ok(replies.length > 2);
    assert.ok(replies.every(v => v.payload.r === recipientId(worker.identity.publicKey)));
    for (const { payload } of replies) {
      assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length <= 9 * 1024);
      await worker.signals.send('app/reply', payload);
    }
    // Relayed through the log service: each device polls it
    for (const deadline = Date.now() + 15_000; received.length < replies.length && Date.now() < deadline;) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(received.map(signal => signal.payload), replies.map(reply => reply.payload), 'every piece arrives whole and in order');
    assert.ok(received.every(signal => signal.authorId === worker.identity.id));
  } finally {
    stop.abort();
    await service;
    listening.abort();
    await reading;
  }
});

test('a finished send never cancels delivery the session is still completing', async () => {
  const { sendPieces } = await import('../../docs/tutorial/shared/helpers/signal-request.ts');
  const owner = new AbortController();
  const handed: AbortSignal[] = [];
  // Sessions may resolve send() after local delivery while remote delivery continues on the given signal.
  const session = {
    signal: owner.signal,
    signals: {
      async send(_topic: string, _part: unknown, options?: { signal?: AbortSignal }) {
        if (options?.signal) handed.push(options.signal);
        return {};
      },
    },
  };
  // A session that only sends
  await sendPieces(fake<Parameters<typeof sendPieces>[0]>(session), 'reply', [{ piece: 1 }, { piece: 2 }]);
  assert.equal(handed.length, 2);
  assert.ok(handed.every(signal => !signal.aborted), 'closing the per-call deadline must not abort in-flight delivery');
  owner.abort();
  assert.ok(handed.every(signal => signal.aborted), 'delivery still ends with the session');
});
