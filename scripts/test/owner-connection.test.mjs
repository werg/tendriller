import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerConnection, describeConnectionError } from '../../docs/tutorial/shared/connection.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, connect, origin = 'https://page.example') {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin, reload() {} } });
  const states = [], controller = createOwnerConnection({ configuration: { page_url: 'https://page.example/' }, connect, onState: value => states.push(value) });
  t.after(() => { controller.close(); if (previous) Object.defineProperty(globalThis, 'location', previous); else delete globalThis.location; });
  return { controller, states };
}
test('local session readiness is independent from zero peers, native process or finalizer', async t => {
  let calls = 0, closed = 0;
  const session = { status: { canAuthor: true, connectedPeers: 0, database: 'opening' }, onStatus(fn) { fn(this.status); return () => { closed++; }; } };
  const f = fixture(t, async () => { calls++; return { session }; });
  await f.controller.start(); assert.equal(f.controller.state.phase, 'connected'); assert.equal(calls, 1);
  assert.match(f.controller.state.detail, /zero peers/); f.controller.close(); assert.equal(closed, 1);
});
test('a keyless attachment remains usable while it waits for admission, without creating replacement identities', async t => {
  let observe, calls = 0;
  const f = fixture(t, async () => { calls++; return { status: { canAuthor: false }, onStatus(fn) { observe = fn; fn({ canAuthor: false }); return () => {}; } }; });
  await f.controller.start(); assert.equal(f.controller.state.phase, 'key-required'); assert.equal(calls, 1);
  observe({ canAuthor: true }); assert.equal(f.controller.state.phase, 'connected'); assert.equal(calls, 1);
});
test('closing an initial attachment attempt preserves its error and never opens another signer', async t => {
  let reject, scope, calls = 0;
  const f = fixture(t, ({ signal }) => { scope = signal; calls++; return new Promise((_, no) => { reject = no; }); });
  const opening = f.controller.start(), failure = Error('original attempt closed'); await tick(); f.controller.close(); assert.equal(scope.aborted, true); reject(failure);
  await assert.rejects(opening, error => error === failure); await assert.rejects(f.controller.retry(), /closed/); assert.equal(calls, 1); assert.equal(f.states.some(state => state.phase === 'connected'), false);
});
test('a static off-origin preview opens no identity, storage or host work', async t => {
  let calls = 0; const f = fixture(t, async () => { calls++; }, 'https://preview.example'); await f.controller.start(); assert.equal(calls, 0); assert.equal(f.controller.state.phase, 'preview');
});
test('missing keys and owner authentication have explicit restore/sign-in actions, not native waiting loops', () => {
  const missing = describeConnectionError({ code: 'BOOTSTRAP_KEY_MISSING' }); assert.match(missing.detail, /Never initialize replacement keys/); assert.equal(missing.retry, undefined);
  const account = describeConnectionError({ code: 'browser_account_required' }); assert.equal(account.action, 'reload'); assert.match(account.title, /Sign in/);
});
test('connection status distinguishes waiting-keys, waiting-approval, removed and read-only from waiting-admission', async t => {
  let emitAdmission, unsubscribed = 0;
  const session = {
    status: { canAuthor: false },
    onStatus(fn) { fn(this.status); return () => {}; },
    extensions: {
      async call(name) { assert.equal(name, 'admission.state'); return { phase: 'waiting-keys', members: [{ self: true, writer: true }] }; },
      subscribe(fn) { emitAdmission = fn; return () => { unsubscribed++; }; },
    },
  };
  const f = fixture(t, async () => ({ session }));
  await f.controller.start();
  await tick();
  assert.equal(f.controller.state.phase, 'key-required');
  assert.equal(f.controller.state.admissionPhase, 'waiting-keys');
  assert.match(f.controller.state.title, /Waiting for page keys/);

  emitAdmission({ topic: 'admission', state: { phase: 'waiting-approval', members: [] } });
  assert.equal(f.controller.state.admissionPhase, 'waiting-approval');
  assert.match(f.controller.state.title, /Waiting for approval/);

  emitAdmission({ topic: 'admission', state: { phase: 'removed', members: [] } });
  assert.equal(f.controller.state.admissionPhase, 'removed');
  assert.match(f.controller.state.title, /removed/i);

  emitAdmission({ topic: 'admission', state: { phase: 'admitted', members: [{ self: true, reader: true, writer: false }] } });
  assert.equal(f.controller.state.phase, 'connected');
  assert.equal(f.controller.state.readOnly, true);
  assert.match(f.controller.state.title, /Read-only/);

  f.controller.close();
  assert.equal(unsubscribed, 1);
});
test('unavailable admission overrides stale ready copy and clears when access returns', async t => {
  let emitAdmission;
  const session = {
    status: { canAuthor: true, keyState: 'ready' },
    extensions: { subscribe(fn) { emitAdmission = fn; return () => {}; } },
  };
  const f = fixture(t, async () => ({ session }));
  await f.controller.start();
  assert.equal(f.controller.state.phase, 'connected');
  emitAdmission({ topic: 'admission', state: { phase: 'access-unavailable', members: [] } });
  assert.equal(f.controller.state.phase, 'key-required');
  assert.equal(f.controller.state.admissionPhase, 'access-unavailable');
  assert.match(f.controller.state.title, /Access is unavailable/u);
  assert.match(f.controller.state.detail, /local copy and drafts are kept/u);
  assert.doesNotMatch(f.controller.state.detail, /removed|deleted|reconciling|automatically/u);
  emitAdmission({ topic: 'admission', state: { phase: 'admitted', members: [{ self: true, writer: true }] } });
  assert.equal(f.controller.state.phase, 'connected');
  assert.equal(f.controller.state.admissionPhase, 'admitted');
  assert.match(f.controller.state.title, /Local session ready/u);
});
test('worker load and boot timeout surface specific diagnostic error codes', () => {
  const loadErr = describeConnectionError({ code: 'WORKER_LOAD_FAILED' });
  assert.equal(loadErr.action, 'reload');
  assert.equal(loadErr.technical, 'WORKER_LOAD_FAILED');

  const bootErr = describeConnectionError({ code: 'BOOT_TIMEOUT' });
  assert.equal(bootErr.retry, true);
  assert.equal(bootErr.technical, 'BOOT_TIMEOUT');
});
test('a connected device still catching up says it is syncing existing records; current hides the card again', async t => {
  let observe;
  const session = { status: { canAuthor: true, keyState: 'ready', extensions: { history: 'catching-up' } }, onStatus(fn) { observe = fn; fn(this.status); return () => {}; } };
  const f = fixture(t, async () => ({ session }));
  await f.controller.start();
  assert.equal(f.controller.state.phase, 'connected', 'Save stays available while catching up');
  assert.equal(f.controller.state.syncing, true);
  assert.equal(f.controller.state.history, 'catching-up');
  assert.match(f.controller.state.title, /Syncing existing records/);
  observe({ canAuthor: true, keyState: 'ready', extensions: { history: 'current' } });
  assert.equal(f.controller.state.syncing, undefined);
  assert.equal(f.controller.state.history, 'current');
  assert.match(f.controller.state.title, /Local session ready/);
});
