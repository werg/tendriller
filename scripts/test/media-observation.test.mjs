import assert from 'node:assert/strict';
import test from 'node:test';
import { createObservationSource } from '../../docs/tutorial/shared/observation/browser.mjs';
import { mountObservations } from '../../docs/tutorial/shared/observation/panel.mjs';
import { serveObservations } from '../../docs/tutorial/shared/observation/receiver.mjs';
import { TOPICS, fresh } from '../../docs/tutorial/shared/observation/protocol.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('../../docs/tutorial/shared/observation/panel.mjs').PageSession} PageSession */
/** @typedef {import('../../docs/tutorial/shared/observation/browser.mjs').SourceOptions} SourceOptions */
// The fakes below are partial: each holds what the observation helpers use.
const asDocument = (/** @type {unknown} */ fake) => /** @type {Document} */ (fake);
const asElement = (/** @type {unknown} */ fake) => /** @type {Element} */ (fake);
const asStorage = (/** @type {unknown} */ fake) => /** @type {Storage} */ (fake);
const asNavigator = (/** @type {unknown} */ fake) => /** @type {Pick<Navigator, 'geolocation'>} */ (fake);
const app = 'a'.repeat(64), browser = 'b'.repeat(3904), native = 'c'.repeat(3904);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { const end = Date.now() + 1500; while (!predicate()) { assert(Date.now() < end); await sleep(5); } }
// Page sessions on one page log: the log service relays each signal as `{ topic, payload, authorId,
// sentAtMs }` (a page session adds `scope`), to the device named by `to` or to every subscriber.
function network() {
  const listeners = new Set(), sent = [], statusListeners = new Set(); let online = true;
  const deliver = (value, to = null) => { sent.push(structuredClone(value)); for (const listener of listeners) if (listener.topics.includes(value.topic) && (to === null || listener.device === to)) { listener.queue.push(structuredClone(value)); listener.wake?.(); } };
  const endpoint = (/** @type {string} */ deviceId) => /** @type {PageSession} */ (fake({ identity: { publicKey: deviceId }, applicationId: app, signal: new AbortController().signal,
    get status() { return { connectedPeers: online ? 1 : 0, canAuthor: true }; }, onChange: () => () => {}, onStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); },
    signals: {
      async send(topic, payload, { signal = /** @type {AbortSignal | undefined} */ (undefined), to = null } = {}) { signal?.throwIfAborted(); deliver({ scope: app, authorId: deviceId, topic, payload, sentAtMs: Date.now() }, to); return { seq: 0 }; },
      subscribe({ topics, signal }) { return { async *[Symbol.asyncIterator]() {
        const entry = { device: deviceId, topics, queue: [], wake: null }; listeners.add(entry);
        const wake = () => entry.wake?.(); signal.addEventListener('abort', wake);
        try { while (!signal.aborted) { if (entry.queue.length) yield entry.queue.shift(); else await new Promise(resolve => { entry.wake = resolve; if (signal.aborted || entry.queue.length) resolve(); }); } }
        finally { listeners.delete(entry); signal.removeEventListener('abort', wake); }
      } }; },
    },
  }));
  return { endpoint, sent, deliver, disconnect() { online = false; for (const fn of statusListeners) fn(); }, reconnect() { online = true; for (const fn of statusListeners) fn(); } };
}
function runtime() {
  const handles = new Set();
  const standIn = { on: () => () => {}, sensors: {
    register(options) {
      const owner = new AbortController(); let phase = options.state;
      const handle = { signal: owner.signal, setState(state) { if (!owner.signal.aborted) phase = state; }, get phase() { return phase; },
        unregister() { if (owner.signal.aborted) return; owner.abort(); handles.delete(handle); options.stop(); } };
      handles.add(handle); return handle;
    }, stopAll() { for (const handle of [...handles]) handle.unregister(); }, status: () => [...handles].map(handle => handle.phase),
  } };
  return /** @type {SourceOptions['runtime'] & typeof standIn} */ (fake(standIn));
}
const fix = (time = Date.now()) => ({ source: 'location', sampledAtMs: time, latitude: 52.52, longitude: 13.405, accuracyM: 3 });
const sample = (time = Date.now()) => ({ recipient: native, streamId: 'capture-one', sequence: 1, requestId: null, fix: fix(time) });

test('receiver validates authenticated identity, exact sample schema and sample age independently of transport issue time', async t => {
  const net = network(); let clock = Date.now();
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser], maxAgeMs: 200, now: () => clock });
  t.after(() => receiver.close());
  const payload = sample(clock);
  for (const envelope of [
    { authorId: 'd'.repeat(3904), payload }, { scope: 'e'.repeat(64), payload },
    { payload: { ...payload, fix: { ...payload.fix, accuracyM: 101 } } },
    { payload: { ...payload, fix: { ...payload.fix, sampledAtMs: clock - 1000 } } },
    { payload: { ...payload, fix: { ...payload.fix, sampledAtMs: clock + 2000 } } },
  ]) net.deliver({ scope: app, authorId: browser, topic: TOPICS.sample, sentAtMs: clock, ...envelope }, native);
  await sleep(10); assert.notEqual(receiver.snapshot()[browser].phase, 'fresh');
  net.deliver({ scope: app, authorId: browser, topic: TOPICS.sample, sentAtMs: clock, payload }, native);
  await until(() => receiver.snapshot()[browser].phase === 'fresh');
  const replies = net.sent.filter(value => value.topic === TOPICS.reply && value.payload.status === 'accepted');
  assert.equal(replies.length, 1); assert.equal(replies[0].payload.streamId, payload.streamId); assert.equal(replies[0].payload.sequence, 1);
  net.deliver({ scope: app, authorId: browser, topic: TOPICS.sample, sentAtMs: clock, payload }, native);
  await sleep(10); assert.equal(net.sent.filter(value => value.topic === TOPICS.reply && value.payload.status === 'accepted').length, 1);
  clock += 300;
  await until(() => receiver.snapshot()[browser].phase === 'stale');
  net.disconnect(); assert.equal(receiver.snapshot()[browser].phase, 'disconnected');
  assert.equal(fresh(fix(clock + 1001), clock), false);
});

test('pending location registers before permission, and Stop invalidates late callbacks and prevents auto-restart', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success, acquired = 0; const cleared = [];
  const navigator = { geolocation: { watchPosition(fn) { acquired++; assert.deepEqual(track.sensors.status(), ['pending']); success = fn; return 4; }, clearWatch(id) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close());
  await net.endpoint(native).signals.send(TOPICS.request, { recipient: browser, requestId: 'request-one', source: 'location', expiresAtMs: Date.now() + 20_000 }, { to: browser });
  await until(() => source.snapshot().request !== null);
  assert.equal(acquired, 0); assert.equal(source.snapshot().sharing, false);
  assert.throws(() => source.start({ isTrusted: false }, 'location'), /deliberate local/);
  source.start({ isTrusted: true }, 'location'); track.sensors.stopAll();
  success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 3 } });
  await sleep(150); assert.deepEqual(cleared, [4]); assert.equal(source.snapshot().sharing, false);
  assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
  document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));
  document.visibilityState = 'visible'; document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(acquired, 1);
});

test('visibility teardown stops a live location source and stale fixes are discarded before transport', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success; const cleared = [];
  const navigator = { geolocation: { watchPosition(fn) { success = fn; return 6; }, clearWatch(id) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close());
  source.start({ isTrusted: true }, 'location');
  success({ timestamp: Date.now() - 10_000, coords: { latitude: 52.52, longitude: 13.405, accuracy: 2 } });
  await sleep(120); assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
  success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 2 } });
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
  assert.equal(receiver.snapshot()[browser].sample.sequence, 1, 'Source and correlation cannot change mid-stream.');
});


test('disconnection stops physical acquisition and reconnection cannot silently restart it', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success, acquired = 0; const cleared = [];
  const navigator = { geolocation: { watchPosition(fn) { acquired++; success = fn; return 9; }, clearWatch(id) { cleared.push(id); } } };
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(() => source.close()); source.start({ isTrusted: true }, 'location');
  net.disconnect(); assert.equal(source.snapshot().sharing, false); assert.equal(source.snapshot().receiver, 'disconnected'); assert.deepEqual(cleared, [9]);
  net.reconnect(); success({ timestamp: Date.now(), coords: { latitude: 52.52, longitude: 13.405, accuracy: 3 } });
  await sleep(120); assert.equal(acquired, 1); assert.equal(source.snapshot().sharing, false); assert.equal(net.sent.filter(value => value.topic === TOPICS.sample).length, 0);
});

test('a late native acknowledgement after Stop cannot replace the retained review candidate', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => source.close()); source.start({ isTrusted: true }, 'simulated');
  await until(() => net.sent.some(value => value.topic === TOPICS.sample));
  const sent = net.sent.find(value => value.topic === TOPICS.sample).payload; source.stop();
  await net.endpoint(native).signals.send(TOPICS.reply, { recipient: browser, streamId: sent.streamId, sequence: sent.sequence, requestId: sent.requestId, sampledAtMs: sent.fix.sampledAtMs, status: 'accepted' }, { to: browser });
  await sleep(10); assert.equal(source.reviewedSample(), null); assert.equal(source.snapshot().sharing, false);
});

test('one slow send retains only the newest source fix and no backlog survives Stop', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  let success, release; const held = new Promise(resolve => { release = resolve; }), session = net.endpoint(browser), original = session.signals.send;
  const emitted = []; session.signals.send = async (...args) => { if (args[0] === TOPICS.sample) { emitted.push(args[1]); if (emitted.length === 1) await held; } return original(...args); };
  const navigator = { geolocation: { watchPosition(fn) { success = fn; return 3; }, clearWatch() {} } };
  const source = createObservationSource({ session, runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(async () => { release(); await source.close(); }); source.start({ isTrusted: true }, 'location');
  const capture = latitude => success({ timestamp: Date.now(), coords: { latitude, longitude: 13.405, accuracy: 3 } });
  capture(1); await until(() => emitted.length === 1); for (let index = 1; index <= 1000; index++) capture(index / 100);
  await sleep(110); assert.equal(emitted.length, 1); release(); await until(() => emitted.length === 2);
  assert.equal(emitted[1].fix.latitude, 10); capture(11); source.stop(); await sleep(120); assert.equal(emitted.length, 2);
});


test('Stop ends acquisition immediately and orders its marker after the admitted sample handoff', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  const session = net.endpoint(browser), original = session.signals.send, attempts = [], handedOff = [], cleared = [];
  let success, releaseSample, releaseStop, busy = false;
  const sampleHeld = new Promise(resolve => { releaseSample = resolve; });
  const stopHeld = new Promise(resolve => { releaseStop = resolve; });
  // A page-log send resolves once the log service relayed it; a second send while one is held
  // models a route that is still busy.
  session.signals.send = (topic, payload, options = {}) => {
    if (!/** @type {string[]} */ ([TOPICS.sample, TOPICS.stop]).includes(topic)) return original(topic, payload, options);
    attempts.push({ topic, options });
    if (busy) return Promise.reject(Error('SIGNAL_BACKPRESSURE'));
    busy = true;
    const handoff = (async () => {
      await (topic === TOPICS.sample ? sampleHeld : stopHeld);
      options.signal?.throwIfAborted();
      const result = await original(topic, payload, options);
      handedOff.push(topic);
      return result;
    })().finally(() => { busy = false; });
    return handoff;
  };
  const navigator = { geolocation: { watchPosition(fn) { success = fn; return 7; }, clearWatch(id) { cleared.push(id); } } };
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser] });
  const source = createObservationSource({ session, runtime: track, nativeDeviceId: native, document: asDocument(document), window, navigator: asNavigator(navigator), coalesceMs: 100 });
  t.after(async () => { releaseSample(); releaseStop(); await source.close(); await receiver.close(); });
  source.start({ isTrusted: true }, 'location');
  const capture = latitude => success({ timestamp: Date.now(), coords: { latitude, longitude: 13.405, accuracy: 3 } });
  capture(1);
  await until(() => attempts.length === 1);
  assert.equal(attempts[0].options.to, native);
  capture(2); // This newest queued fix must be discarded by Stop.
  source.stop();
  assert.deepEqual(cleared, [7], 'Stop releases the physical watch before waiting for transport.');
  assert.deepEqual(track.sensors.status(), []);
  assert.equal(source.snapshot().sharing, false);
  assert.equal(attempts[0].options.signal.aborted, false, 'Acquisition cancellation must not end the already-admitted handoff waiter.');
  capture(3); // A late browser callback cannot enqueue another sample.
  await Promise.resolve();
  assert.deepEqual(attempts.map(value => value.topic), [TOPICS.sample], 'The terminal marker must not race a busy sample route.');
  assert.deepEqual(handedOff, []);
  releaseSample();
  await until(() => attempts.length === 2);
  assert.deepEqual(handedOff, [TOPICS.sample]);
  assert.equal(attempts[1].topic, TOPICS.stop);
  assert.equal(attempts[1].options.to, native);
  assert.equal(attempts[1].options.signal.aborted, false);
  await until(() => receiver.snapshot()[browser].phase === 'fresh');
  releaseStop();
  await until(() => receiver.snapshot()[browser].phase === 'stopped');
  assert.deepEqual(handedOff, [TOPICS.sample, TOPICS.stop]);
  const samples = net.sent.filter(value => value.topic === TOPICS.sample);
  assert.equal(samples.length, 1, 'Neither the queued fix nor a late callback survives Stop.');
  assert.equal(samples[0].payload.fix.latitude, 1);
});


const opId = 'f'.repeat(64);
const facts = (operationId, materialized = { opId, outcome: 'accepted', rejectionCode: null, failingStatementIndex: null }) => ({
  applicationId: app, author: browser, authorTimestampMs: '1', opId, operationId, stored: true, pending: null,
  materialized, finalized: false, excluded: false,
});
/** Fact-only notifications: one subscriber per bound operation, released by abort or iterator.return(). */
function factHub() {
  const subscribers = new Set();
  return {
    subscribe({ operationId, signal }) {
      return { [Symbol.asyncIterator]() {
        const entry = { operationId, queue: [], wake: null, closed: false };
        subscribers.add(entry);
        const finish = () => { entry.closed = true; subscribers.delete(entry); entry.wake?.(); };
        signal?.addEventListener('abort', finish, { once: true });
        return {
          async next() {
            for (;;) {
              if (entry.queue.length) return { value: entry.queue.shift(), done: false };
              if (entry.closed) return { value: undefined, done: true };
              await new Promise(resolve => { entry.wake = resolve; });
            }
          },
          async return() { finish(); return { value: undefined, done: true }; },
        };
      } };
    },
    publish(operationId, inspection) { for (const entry of subscribers) if (entry.operationId === operationId) { entry.queue.push(structuredClone(inspection)); entry.wake?.(); } },
    get active() { return subscribers.size; },
  };
}
function fakeDom() {
  const elements = new Map(), $ = selector => {
    if (!elements.has(selector)) {
      const listeners = new Set(); elements.set(selector, { value: '', textContent: '', disabled: false, readOnly: false,
        addEventListener(type, callback) { if (type === 'click') listeners.add(callback); }, removeEventListener(_type, callback) { listeners.delete(callback); },
        click() { for (const listener of [...listeners]) listener({ isTrusted: true }); },
      });
    }
    return elements.get(selector);
  };
  return $;
}

for (const signedBeforeLoss of [false, true]) test(`review journal survives view reopen and ${signedBeforeLoss ? 'inspection finds the already stored operation' : 'retry preserves exact input and identity'}`, async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  track.capabilities = async () => /** @type {Awaited<ReturnType<typeof track.capabilities>>} a report of one capability */ (fake({ capabilities: { location: { available: false, permission: 'unknown' } } }));
  const entries = new Map(), storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) };
  const $ = fakeDom(), key = `observation-pending:${app}:${browser}`;
  const session = net.endpoint(browser), commands = [], retries = []; let inspections = 0, signed = false;
  const handle = operationId => ({ id: operationId, operationId, stored: true, inspect: async () => { inspections++; return facts(operationId); } });
  Object.assign(session, { command: async (name, input, options) => {
    commands.push({ name, input: structuredClone(input), options: structuredClone(options) });
    assert.deepEqual(Object.keys(options), ['operationId'], 'Durable command options contain no uncloneable AbortSignal.');
    if (commands.length === 1) { signed = signedBeforeLoss; throw Error('The command response was lost.'); }
    signed = true; return handle(options.operationId);
  } });
  Object.assign(session, { operations: { get: async operationId => signed ? handle(operationId) : null, retry: async operationId => { retries.push(operationId); return handle(operationId); }, subscribe: factHub().subscribe } });
  const receiver = serveObservations({ session: net.endpoint(native), allowedDevices: [browser] });
  let controls; t.after(async () => { await controls?.close(); await receiver.close(); });
  const mount = () => mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  controls = mount(); controls.source.start({ isTrusted: true }, 'simulated');
  await until(() => controls.source.snapshot().receiver === 'accepted');
  $('#observation-review').value = 'Original reviewed text'; $('#observation-retain').click();
  await until(() => $('#observation-result').textContent.includes('unresolved'));
  assert.equal(entries.size, 1); const original = structuredClone(commands[0]);
  await controls.close(); controls = mount();
  assert.equal(commands.length, 1, 'Reopening only renders the pending operation; it cannot replay it.');
  assert.equal($('#observation-review').readOnly, true);
  $('#observation-review').value = 'Late edit must not change the pending input';
  $(signedBeforeLoss ? '#observation-inspect' : '#observation-retry').click();
  await until(() => JSON.parse(entries.get(key)).stored === true); assert.equal(inspections, 1);
  assert.equal(commands.length, signedBeforeLoss ? 1 : 2, 'A stored original is never re-submitted; an unstored one repeats only its exact retained command.');
  if (!signedBeforeLoss) assert.deepEqual(commands[1], original);
  assert.deepEqual(retries, [], 'An original that was never signed has nothing to retry through operations.retry.');
  const retained = JSON.parse(entries.get(key));
  assert.equal(retained.operationId, original.options.operationId); assert.deepEqual(retained.input, original.input); assert.equal(retained.opId, opId);
  assert.match($('#observation-result').textContent, /Stored locally: true\. Materialized: accepted \(revisable\)\. Finalized: false\. Excluded: false\./);
  assert.equal($('#observation-review').readOnly, false, 'Local durable acknowledgment releases the editor; the original stays inspectable.');
});

test('stale rejection for an unaccepted sample never populates reviewedSample', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  const source = createObservationSource({ session: net.endpoint(browser), runtime: track, nativeDeviceId: native, document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => source.close());
  source.start({ isTrusted: true }, 'simulated');
  await until(() => net.sent.some(value => value.topic === TOPICS.sample));
  const sent = net.sent.find(value => value.topic === TOPICS.sample).payload;
  await net.endpoint(native).signals.send(TOPICS.reply, {
    recipient: browser, streamId: sent.streamId, sequence: sent.sequence,
    requestId: sent.requestId, sampledAtMs: sent.fix.sampledAtMs, status: 'stale',
  }, { to: browser });
  await until(() => source.snapshot().receiver === 'stale');
  assert.equal(source.reviewedSample(), null);
  assert.equal(source.snapshot().sample, null);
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
  track.capabilities = async () => /** @type {Awaited<ReturnType<typeof track.capabilities>>} a report of one capability */ (fake({ capabilities: { location: { available: false, permission: 'unknown' } } }));
  const key = `observation-pending:${app}:${browser}`;
  const entries = new Map([[key, '{"operationId":123}']]);
  const storage = { getItem: k => entries.get(k) ?? null, setItem: (k, v) => entries.set(k, v), removeItem: k => entries.delete(k) };
  const $ = fakeDom(), commands = [], retries = [];
  const session = net.endpoint(browser);
  session.command = async (...args) => { commands.push(args); throw Error('A signed original must not be re-submitted.'); };
  const handle = { id: 'op-1', operationId: 'op-1', stored: true, inspect: async () => facts('op-1', { opId, outcome: 'rejected', rejectionCode: 'INVALID_REVIEWED_OBSERVATION', failingStatementIndex: 0 }) };
  Object.assign(session, { operations: { get: async () => handle, retry: async id => { retries.push(id); return handle; }, subscribe: factHub().subscribe } });
  let controls = mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => controls.close());
  assert.equal($('#observation-review').readOnly, false, 'malformed storage must not lock the review editor');
  await controls.close();
  entries.set(key, JSON.stringify({ operationId: 'op-1', input: { text: 'Saved text', streamId: 'stream-1', sequence: 1, requestId: null, fix: fix() } }));
  controls = mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  assert.equal($('#observation-review').value, 'Saved text');
  $('#observation-retry').click();
  await until(() => JSON.parse(entries.get(key)).stored === true);
  assert.deepEqual(retries, ['op-1']); assert.equal(commands.length, 0);
  assert.equal(JSON.parse(entries.get(key)).opId, opId, 'The rejected original stays retained and inspectable.');
  assert.match($('#observation-result').textContent, /Stored locally: true\. Materialized: rejected \(INVALID_REVIEWED_OBSERVATION\) \(revisable\)\./);
});

test('finality updates the pending operation without a materialization change and release the subscription on close', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  track.capabilities = async () => /** @type {Awaited<ReturnType<typeof track.capabilities>>} a report of one capability */ (fake({ capabilities: { location: { available: false, permission: 'unknown' } } }));
  const key = `observation-pending:${app}:${browser}`, operationId = 'op-facts';
  const entries = new Map([[key, JSON.stringify({ operationId, input: { text: 'Saved text', streamId: 'stream-1', sequence: 1, requestId: null, fix: fix() } })]]);
  const storage = { getItem: k => entries.get(k) ?? null, setItem: (k, v) => entries.set(k, v), removeItem: k => entries.delete(k) };
  const $ = fakeDom(), hub = factHub(), session = net.endpoint(browser), commands = []; let inspections = 0;
  let changeListener = null; session.onChange = fn => { changeListener = fn; return () => true; }; // Never fired below: no materialization revision change occurs.
  session.command = async (...args) => { commands.push(args); throw Error('A stored original must not be re-submitted.'); };
  const handle = { id: operationId, operationId, stored: true, inspect: async () => { inspections++; return facts(operationId); } };
  Object.assign(session, { operations: { get: async () => handle, retry: async () => handle, subscribe: hub.subscribe } });
  const controls = mountObservations({ container: asElement({ querySelector: $ }), session, runtime: track, nativeDeviceId: native, storage: asStorage(storage), document: asDocument(document), window, coalesceMs: 100 });
  let closed = false; t.after(async () => { if (!closed) await controls.close(); });
  assert.equal(hub.active, 1, 'The retained pending operation is observed for fact-only changes.');
  $('#observation-inspect').click();
  await until(() => /Finalized: false/.test($('#observation-result').textContent));
  assert.equal(inspections, 1);
  hub.publish(operationId, { ...facts(operationId), finalized: true });
  await until(() => /Finalized: true\./.test($('#observation-result').textContent));
  assert.equal(inspections, 1, 'The update came from the authenticated notification, not another explicit read.');
  assert.ok(changeListener, 'The materialization listener is registered but was never fired.');
  assert.equal(commands.length, 0); assert.equal(JSON.parse(entries.get(key)).operationId, operationId);
  assert.match($('#observation-result').textContent, /Materialized: accepted \(revisable\)/);
  // Another operation's or application's facts are never shown.
  hub.publish('other-operation', { ...facts('other-operation'), finalized: false });
  hub.publish(operationId, { ...facts(operationId), applicationId: 'f'.repeat(64), finalized: false });
  await sleep(15); assert.match($('#observation-result').textContent, /Finalized: true\./);
  closed = true; await controls.close();
  assert.equal(hub.active, 0, 'Close releases the fact subscription.');
  hub.publish(operationId, { ...facts(operationId), finalized: false });
  await sleep(15); assert.match($('#observation-result').textContent, /Finalized: true/, 'No update is applied after close.');
});

test('connectivity comes only from the public session count; a nested participation claim is never consulted, and a count is not remote presence', async t => {
  const net = network(), track = runtime(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  const session = net.endpoint(browser);
  // A stale facade claiming the native peer is connected must not make a disconnected session look connected.
  Object.assign(session, { participation: { status: { connectedPeers: [native] }, onStatus: () => () => {} } });
  net.disconnect();
  const source = createObservationSource({ session, runtime: track, nativeDeviceId: native, document: asDocument(document), window, coalesceMs: 100 });
  t.after(() => source.close());
  assert.equal(source.snapshot().receiver, 'disconnected');
  assert.throws(() => source.start({ isTrusted: false }, 'simulated'), /deliberate local/, 'sensor consent still needs a deliberate local action');
  net.reconnect();
  await until(() => source.snapshot().receiver === 'waiting');
  // A connection permits an attempt only. Without an authenticated native acknowledgement, the receiver is never reported accepted.
  source.start({ isTrusted: true }, 'simulated');
  await until(() => net.sent.some(value => value.topic === TOPICS.sample));
  await sleep(30);
  assert.notEqual(source.snapshot().receiver, 'accepted');
  net.disconnect(); await until(() => source.snapshot().receiver === 'disconnected');
  assert.equal(source.snapshot().sharing, false, 'losing the count stops physical sharing');
});
