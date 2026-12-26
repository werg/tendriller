import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrincipalId } from '@chronolog/peer-session';
import { createObservationSource, type SourceOptions } from '../../docs/tutorial/shared/observation/browser.ts';
import { mountObservations, type ObservationPageSession as PageSession } from '../../docs/tutorial/shared/observation/panel.ts';
type PageStatus = Parameters<Parameters<NonNullable<PageSession['onStatus']>>[0]>[0];
import { serveObservations } from '../../docs/tutorial/shared/observation/receiver.ts';
import { TOPICS, fresh, type Fix, type Reply, type Sample } from '../../docs/tutorial/shared/observation/protocol.ts';
import { fake } from './helpers/fake.ts';

interface ObservationEnvelope {
  scope: string;
  authorId: PrincipalId;
  topic: string;
  payload: unknown;
  sentAtMs: number;
}

interface SignalListener {
  device: string;
  topics: readonly string[];
  queue: ObservationEnvelope[];
  wake: (() => void) | null;
}

interface FactEntry {
  operationId: string;
  queue: unknown[];
  wake: (() => void) | null;
  closed: boolean;
}

interface FakeDomElement {
  value: string;
  textContent: string;
  disabled: boolean;
  readOnly: boolean;
  addEventListener(type: string, callback: (event: { isTrusted: boolean }) => void): void;
  removeEventListener(_type: string, callback: (event: { isTrusted: boolean }) => void): void;
  click(): void;
}

// The fakes below are partial: each holds what the observation helpers use.
const asDocument = (value: unknown): Document => value as Document;
const asElement = (value: unknown): Element => value as Element;
const asStorage = (value: unknown): Storage => value as Storage;
const asNavigator = (value: unknown): Pick<Navigator, 'geolocation'> => value as Pick<Navigator, 'geolocation'>;
const app = 'a'.repeat(64), browser = 'b'.repeat(3904), native = 'c'.repeat(3904);
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean): Promise<void> { const end = Date.now() + 1500; while (!predicate()) { assert(Date.now() < end); await sleep(5); } }
// Page sessions on one page log: the log service relays each signal as `{ topic, payload, authorId,
// sentAtMs }` (a page session adds `scope`), to the device named by `to` or to every subscriber.
function network() {
  const listeners = new Set<SignalListener>(), sent: ObservationEnvelope[] = [], statusListeners = new Set<(status: PageStatus) => void>(); let online = true;
  const currentStatus = () => ({ connectedPeers: online ? 1 : 0, canAuthor: true });
  const deliver = (value: ObservationEnvelope, to: string | null = null): void => {
    sent.push(structuredClone(value));
    for (const listener of listeners) {
      if (listener.topics.includes(value.topic) && (to === null || listener.device === to)) {
        listener.queue.push(structuredClone(value));
        listener.wake?.();
      }
    }
  };
  const endpoint = (deviceId: string): PageSession => fake<PageSession>({
    identity: { publicKey: deviceId }, applicationId: app, signal: new AbortController().signal,
    get status() { return currentStatus(); },
    onChange: () => () => {},
    onStatus(fn: (status: PageStatus) => void) { statusListeners.add(fn); return () => { statusListeners.delete(fn); }; },
    signals: {
      async send(topic: string, payload: unknown, { signal, to = null }: { signal?: AbortSignal; to?: string | null } = {}) {
        signal?.throwIfAborted();
        deliver({ scope: app, authorId: deviceId as PrincipalId, topic, payload, sentAtMs: Date.now() }, to);
        return { seq: 0 };
      },
      subscribe({ topics = [], signal }: { readonly topics?: readonly string[]; readonly signal?: AbortSignal; readonly mode?: string } = {}) {
        return { async *[Symbol.asyncIterator]() {
          const entry: SignalListener = { device: deviceId, topics, queue: [], wake: null }; listeners.add(entry);
          const wake = () => entry.wake?.(); signal?.addEventListener('abort', wake);
          try { while (!signal?.aborted) { if (entry.queue.length) yield entry.queue.shift()!; else await new Promise<void>(resolve => { entry.wake = resolve; if (signal?.aborted || entry.queue.length) resolve(); }); } }
          finally { listeners.delete(entry); signal?.removeEventListener('abort', wake); }
        } };
      },
    },
  });
  return { endpoint, sent, deliver, disconnect() { online = false; const st = currentStatus() as PageStatus; for (const fn of statusListeners) fn(st); }, reconnect() { online = true; const st = currentStatus() as PageStatus; for (const fn of statusListeners) fn(st); } };
}
function runtime() {
  const handles = new Set<{ signal: AbortSignal; setState(state: string): void; readonly phase: string; unregister(): void }>();
  const standIn = { on: () => () => {}, sensors: {
    register(options: { state: string; stop(): void }) {
      const owner = new AbortController(); let phase = options.state;
      const handle = { signal: owner.signal, setState(state: string) { if (!owner.signal.aborted) phase = state; }, get phase() { return phase; },
        unregister() { if (owner.signal.aborted) return; owner.abort(); handles.delete(handle); options.stop(); } };
      handles.add(handle); return handle;
    }, stopAll() { for (const handle of [...handles]) handle.unregister(); }, status: () => [...handles].map(handle => handle.phase),
  } };
  return fake<SourceOptions['runtime'] & typeof standIn>(standIn);
}
const fix = (time = Date.now()): Fix => ({ source: 'location', sampledAtMs: time, latitude: 52.52, longitude: 13.405, accuracyM: 3 });
const sample = (time = Date.now()): Sample => ({ recipient: native, streamId: 'capture-one', sequence: 1, requestId: null, fix: fix(time) });

test('receiver validates authenticated identity, exact sample schema and sample age independently of transport issue time', async t => {
  const net = network(); let clock = Date.now();
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser], maxAgeMs: 200, now: () => clock });
  t.after(() => receiver.close());
  const payload = sample(clock);
  for (const envelope of [
    { authorId: 'd'.repeat(3904) as PrincipalId, payload }, { scope: 'e'.repeat(64), payload },
    { payload: { ...payload, fix: { ...payload.fix, accuracyM: 101 } } },
    { payload: { ...payload, fix: { ...payload.fix, sampledAtMs: clock - 1000 } } },
    { payload: { ...payload, fix: { ...payload.fix, sampledAtMs: clock + 2000 } } },
  ]) net.deliver({ scope: app, authorId: browser as PrincipalId, topic: TOPICS.sample, sentAtMs: clock, ...envelope }, native);
  await sleep(10); assert.notEqual(receiver.snapshot()[browser].phase, 'fresh');
  net.deliver({ scope: app, authorId: browser as PrincipalId, topic: TOPICS.sample, sentAtMs: clock, payload }, native);
  await until(() => receiver.snapshot()[browser].phase === 'fresh');
  const replies = net.sent.filter(value => value.topic === TOPICS.reply && (value.payload as Reply).status === 'accepted');
  assert.equal(replies.length, 1); assert.equal((replies[0].payload as Reply).streamId, payload.streamId); assert.equal((replies[0].payload as Reply).sequence, 1);
  net.deliver({ scope: app, authorId: browser as PrincipalId, topic: TOPICS.sample, sentAtMs: clock, payload }, native);
  await sleep(10); assert.equal(net.sent.filter(value => value.topic === TOPICS.reply && (value.payload as Reply).status === 'accepted').length, 1);
  clock += 300;
  await until(() => receiver.snapshot()[browser].phase === 'stale');
  net.disconnect(); assert.equal(receiver.snapshot()[browser].phase, 'disconnected');
  assert.equal(fresh(fix(clock + 1001), clock), false);
});

test('pending location registers before permission, and Stop invalidates late callbacks and prevents auto-restart', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success!: (position: GeolocationPosition) => void;
  let acquired = 0; const cleared: number[] = [];
  const navigator = { geolocation: { watchPosition(fn: (position: GeolocationPosition) => void) { acquired++; assert.deepEqual(track.sensors.status(), ['pending']); success = fn; return 4; }, clearWatch(id: number) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close());
  await net.endpoint(native).signals.send(TOPICS.request, { recipient: browser, requestId: 'request-one', source: 'location', expiresAtMs: Date.now() + 20_000 }, { to: browser });
  await until(() => source.snapshot().request !== null);
  assert.equal(acquired, 0); assert.equal(source.snapshot().sharing, false);
  assert.throws(() => source.start({ isTrusted: false }, 'location'), /deliberate local/);
  source.start({ isTrusted: true }, 'location'); track.sensors.stopAll();
  success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 3 } } as GeolocationPosition);
  await sleep(150); assert.deepEqual(cleared, [4]); assert.equal(source.snapshot().sharing, false);
  assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
  document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));
  document.visibilityState = 'visible'; document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(acquired, 1);
});

test('visibility teardown stops a live location source and stale fixes are discarded before transport', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success!: (position: GeolocationPosition) => void;
  const cleared: number[] = [];
  const navigator = { geolocation: { watchPosition(fn: (position: GeolocationPosition) => void) { success = fn; return 6; }, clearWatch(id: number) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close());
  source.start({ isTrusted: true }, 'location');
  success({ timestamp: Date.now() - 10_000, coords: { latitude: 52.52, longitude: 13.405, accuracy: 2 } } as GeolocationPosition);
  await sleep(120); assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
  success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 2 } } as GeolocationPosition);
  await until(() => net.sent.some(value => value.topic === TOPICS.sample));
  document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(source.snapshot().sharing, false); assert.deepEqual(cleared, [6]);
});


test('requested source and correlation stay fixed within the authenticated stream', async t => {
  const net = network(), receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser] });
  t.after(() => receiver.close());
  const request = await receiver.requestObservation(browser, 'location');
  const value = { ...sample(), requestId: request.requestId }, options = { to: native };
  await net.endpoint(browser).signals.send(TOPICS.sample, { ...value, fix: { ...value.fix, source: 'simulated' } }, options);
  await sleep(15); assert.notEqual(receiver.snapshot()[browser].phase, 'fresh', 'A simulator result cannot answer a location request.');
  await net.endpoint(browser).signals.send(TOPICS.sample, value, options);
  await until(() => receiver.snapshot()[browser].phase === 'fresh');
  await net.endpoint(browser).signals.send(TOPICS.sample, { ...value, sequence: 2, requestId: null }, options);
  await net.endpoint(browser).signals.send(TOPICS.sample, { ...value, sequence: 3, fix: { ...value.fix, source: 'simulated' } }, options);
  await sleep(15);
  assert.equal(receiver.snapshot()[browser].sample?.sequence, 1, 'Source and correlation cannot change mid-stream.');
});


test('disconnection stops physical acquisition and reconnection cannot silently restart it', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success!: (position: GeolocationPosition) => void;
  let acquired = 0; const cleared: number[] = [];
  const navigator = { geolocation: { watchPosition(fn: (position: GeolocationPosition) => void) { acquired++; success = fn; return 9; }, clearWatch(id: number) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close()); source.start({ isTrusted: true }, 'location');
  net.disconnect(); assert.equal(source.snapshot().sharing, false); assert.equal(source.snapshot().receiver, 'disconnected'); assert.deepEqual(cleared, [9]);
  net.reconnect(); success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 3 } } as GeolocationPosition);
  await sleep(120); assert.equal(acquired, 1); assert.equal(source.snapshot().sharing, false); assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
});

test('a late native acknowledgement after Stop cannot replace the retained review candidate', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => source.close()); source.start({ isTrusted: true }, 'simulated');
  await until(() => net.sent.some(value => value.topic === TOPICS.sample));
  const sent = net.sent.find(value => value.topic === TOPICS.sample)!.payload as Sample; source.stop();
  await net.endpoint(native).signals.send(TOPICS.reply, { recipient: browser, streamId: sent.streamId, sequence: sent.sequence, requestId: sent.requestId, sampledAtMs: sent.fix.sampledAtMs, status: 'accepted' }, { to: browser });
  await sleep(10); assert.equal(source.reviewedSample(), null); assert.equal(source.snapshot().sharing, false);
});

test('one slow send retains only the newest source fix and no backlog survives Stop', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success!: (position: GeolocationPosition) => void;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), baseSession = net.endpoint(browser), original = baseSession.signals.send;
  const emitted: Sample[] = [];
  const session: PageSession = {
    ...baseSession,
    signals: {
      ...baseSession.signals,
      send: async (...args: Parameters<typeof original>) => {
        if (args[0] === TOPICS.sample) { emitted.push(args[1] as Sample); if (emitted.length === 1) await held; }
        return original(...args);
      },
    },
  };
  const navigator = { geolocation: { watchPosition(fn: (position: GeolocationPosition) => void) { success = fn; return 3; }, clearWatch() {} } };
  const source = createObservationSource({ session, runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(async () => { release(); await source.close(); }); source.start({ isTrusted: true }, 'location');
  const capture = (latitude: number) => success({ timestamp: Date.now(), coords: { latitude, longitude: 13.405, accuracy: 3 } } as GeolocationPosition);
  capture(1); await until(() => emitted.length === 1); for (let index = 1; index <= 1000; index++) capture(index / 100);
  await sleep(110); assert.equal(emitted.length, 1); release(); await until(() => emitted.length === 2);
  assert.equal(emitted[1].fix.latitude, 10); capture(11); source.stop(); await sleep(120); assert.equal(emitted.length, 2);
});



const opId = 'f'.repeat(64);
const facts = (operationId: string, materialized: { opId: string; outcome: string; rejectionCode: string | null; failingStatementIndex: number | null } = { opId, outcome: 'accepted', rejectionCode: null, failingStatementIndex: null }) => ({
  applicationId: app, author: browser, authorTimestampMs: '1', opId, operationId, stored: true, pending: null,
  materialized, finalized: false, excluded: false,
});
/** Fact-only notifications: one subscriber per bound operation, released by abort or iterator.return(). */
function factHub() {
  const subscribers = new Set<FactEntry>();
  return {
    subscribe({ operationId, signal }: { operationId: string; signal?: AbortSignal }) {
      return { [Symbol.asyncIterator]() {
        const entry: FactEntry = { operationId, queue: [], wake: null, closed: false };
        subscribers.add(entry);
        const finish = () => { entry.closed = true; subscribers.delete(entry); entry.wake?.(); };
        signal?.addEventListener('abort', finish, { once: true });
        return {
          async next() {
            for (;;) {
              if (entry.queue.length) return { value: entry.queue.shift(), done: false as const };
              if (entry.closed) return { value: undefined, done: true as const };
              await new Promise<void>(resolve => { entry.wake = resolve; });
            }
          },
          async return() { finish(); return { value: undefined, done: true as const }; },
        };
      } };
    },
    publish(operationId: string, inspection: unknown) { for (const entry of subscribers) if (entry.operationId === operationId) { entry.queue.push(structuredClone(inspection)); entry.wake?.(); } },
    get active() { return subscribers.size; },
  };
}
function fakeDom() {
  const elements = new Map<string, FakeDomElement>(), $ = (selector: string): FakeDomElement => {
    let el = elements.get(selector);
    if (!el) {
      const listeners = new Set<(event: { isTrusted: boolean }) => void>();
      el = { value: '', textContent: '', disabled: false, readOnly: false,
        addEventListener(type, callback) { if (type === 'click') listeners.add(callback); },
        removeEventListener(_type, callback) { listeners.delete(callback); },
        click() { for (const listener of [...listeners]) listener({ isTrusted: true }); },
      };
      elements.set(selector, el);
    }
    return el;
  };
  return $;
}

for (const signedBeforeLoss of [false, true]) test(`review journal survives view reopen and ${signedBeforeLoss ? 'inspection finds the already stored operation' : 'retry preserves exact input and identity'}`, async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  track.capabilities = async () => fake<Awaited<ReturnType<typeof track.capabilities>>>({ capabilities: { location: { available: false, permission: 'unknown' } } });
  const entries = new Map<string, string>(), storage = { getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); } };
  const $ = fakeDom(), key = `observation-pending:${app}:${browser}`;
  const session = net.endpoint(browser), commands: { name: string; input: unknown; options: { operationId: string } }[] = [], retries: string[] = []; let inspections = 0, signed = false;
  const handle = (operationId: string) => ({ id: operationId, operationId, stored: true, inspect: async () => { inspections++; return facts(operationId); } });
  Object.assign(session, { command: async (name: string, input: unknown, options: { operationId: string }) => {
    commands.push({ name, input: structuredClone(input), options: structuredClone(options) });
    assert.deepEqual(Object.keys(options), ['operationId'], 'Durable command options contain no uncloneable AbortSignal.');
    if (commands.length === 1) { signed = signedBeforeLoss; throw Error('The command response was lost.'); }
    signed = true; return handle(options.operationId);
  } });
  Object.assign(session, { operations: { get: async (operationId: string) => signed ? handle(operationId) : null, retry: async (operationId: string) => { retries.push(operationId); return handle(operationId); }, subscribe: factHub().subscribe } });
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser] });
  let controls: ReturnType<typeof mountObservations> | undefined;
  t.after(async () => { await controls?.close(); await receiver.close(); });
  const mount = () => mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  controls = mount(); controls.source.start({ isTrusted: true }, 'simulated');
  await until(() => controls!.source.snapshot().receiver === 'accepted');
  $('#observation-review').value = 'Original reviewed text'; $('#observation-retain').click();
  await until(() => $('#observation-result').textContent.includes('unresolved'));
  assert.equal(entries.size, 1); const original = structuredClone(commands[0]);
  await controls.close(); controls = mount();
  assert.equal(commands.length, 1, 'Reopening only renders the pending operation; it cannot replay it.');
  assert.equal($('#observation-review').readOnly, true);
  $('#observation-review').value = 'Late edit must not change the pending input';
  $(signedBeforeLoss ? '#observation-inspect' : '#observation-retry').click();
  await until(() => JSON.parse(entries.get(key) ?? '{}').stored === true); assert.equal(inspections, 1);
  assert.equal(commands.length, signedBeforeLoss ? 1 : 2, 'A stored original is never re-submitted; an unstored one repeats only its exact retained command.');
  if (!signedBeforeLoss) assert.deepEqual(commands[1], original);
  assert.deepEqual(retries, [], 'An original that was never signed has nothing to retry through operations.retry.');
  const retained = JSON.parse(entries.get(key) ?? '{}');
  assert.equal(retained.operationId, original.options.operationId); assert.deepEqual(retained.input, original.input); assert.equal(retained.opId, opId);
  assert.match($('#observation-result').textContent, /Stored locally: true\. Materialized: accepted \(revisable\)\. Finalized: false\. Excluded: false\./);
  assert.equal($('#observation-review').readOnly, false, 'Local durable acknowledgment releases the editor; the original stays inspectable.');
});

test('expired observation requests cannot start a new stream before the periodic expiry tick', async t => {
  const net = network();
  let clock = Date.now();
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser], now: () => clock });
  t.after(() => receiver.close());
  const request = await receiver.requestObservation(browser, 'location');
  clock = request.expiresAtMs + 1;
  const late = { ...sample(clock), requestId: request.requestId };
  await net.endpoint(browser).signals.send(TOPICS.sample, late, { to: native });
  await sleep(15);
  assert.notEqual(receiver.snapshot()[browser].phase, 'fresh');
});

test('corrupt localStorage drafts are ignored and Retry of a signed original uses operations.retry with its exact identity', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  track.capabilities = async () => fake<Awaited<ReturnType<typeof track.capabilities>>>({ capabilities: { location: { available: false, permission: 'unknown' } } });
  const key = `observation-pending:${app}:${browser}`;
  const entries = new Map<string, string>([[key, '{"operationId":123}']]);
  const storage = { getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); } };
  const $ = fakeDom(), commands: unknown[][] = [], retries: string[] = [];
  const session = net.endpoint(browser);
  session.command = async (...args: unknown[]) => { commands.push(args); throw Error('A signed original must not be re-submitted.'); };
  const handle = { id: 'op-1', operationId: 'op-1', stored: true, inspect: async () => facts('op-1', { opId, outcome: 'rejected', rejectionCode: 'INVALID_REVIEWED_OBSERVATION', failingStatementIndex: 0 }) };
  Object.assign(session, { operations: { get: async () => handle, retry: async (id: string) => { retries.push(id); return handle; }, subscribe: factHub().subscribe } });
  let controls = mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => controls.close());
  assert.equal($('#observation-review').readOnly, false, 'malformed storage must not lock the review editor');
  await controls.close();
  entries.set(key, JSON.stringify({ operationId: 'op-1', input: { text: 'Saved text', streamId: 'stream-1', sequence: 1, requestId: null, fix: fix() } }));
  controls = mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  assert.equal($('#observation-review').value, 'Saved text');
  $('#observation-retry').click();
  await until(() => JSON.parse(entries.get(key) ?? '{}').stored === true);
  assert.deepEqual(retries, ['op-1']); assert.equal(commands.length, 0);
  assert.equal(JSON.parse(entries.get(key) ?? '{}').opId, opId, 'The rejected original stays retained and inspectable.');
  assert.match($('#observation-result').textContent, /Stored locally: true\. Materialized: rejected \(INVALID_REVIEWED_OBSERVATION\) \(revisable\)\./);
});
