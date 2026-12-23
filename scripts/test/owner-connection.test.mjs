import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerConnection, describeAdmissionStatus, describeConnectionError } from '../../docs/tutorial/shared/connection.mjs';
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
test('an authorized alternate origin (fallback ID host or custom domain matching tendril.identity.page) connects normally', async t => {
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevTendril = Object.getOwnPropertyDescriptor(globalThis, 'tendril');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'https://abc123def456.pages.example', reload() {} } });
  Object.defineProperty(globalThis, 'tendril', { configurable: true, value: { identity: { page: 'abc123def456' } } });
  let calls = 0;
  const session = { status: { canAuthor: true, connectedPeers: 0 }, onStatus(fn) { fn(this.status); return () => {}; } };
  const controller = createOwnerConnection({ configuration: { pageId: 'abc123def456', page_url: 'https://slug-abc1.pages.example/' }, connect: async () => { calls++; return { session }; } });
  t.after(() => {
    controller.close();
    if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc); else delete globalThis.location;
    if (prevTendril) Object.defineProperty(globalThis, 'tendril', prevTendril); else delete globalThis.tendril;
  });
  await controller.start();
  assert.equal(calls, 1);
  assert.equal(controller.state.phase, 'connected');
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
      async call(name) { assert.equal(name, 'admission.state'); return { phase: 'admitted', waitingForKeys: true, members: [{ self: true, writer: true }] }; },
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

test('a fold waiting for an older key another member shares reads as a wait; another interruption does not', () => {
  const ready = { canAuthor: true, keyState: 'ready', extensions: { history: 'current' } };
  // A fold as the session reports it
  const fold = (/** @type {{ reason: string, key?: object, message: string }} */ more) => ({ domain: 'notes', missing: [], ...more });
  const waiting = describeAdmissionStatus({ ...ready, interruptedFolds: [fold({ reason: 'key-missing', key: { group: 'g', epoch: 1 }, message: 'FOLD_INTERRUPTED: waiting for the key of group g epoch 1' })] });
  assert.equal(waiting.phase, 'connected', 'Save stays available while it waits');
  assert.equal(waiting.waitingForOlderKey, true);
  assert.equal(waiting.title, 'Waiting for access to older content from another member…');
  assert.doesNotMatch(waiting.title + waiting.detail, /fault|FOLD_INTERRUPTED|CONTENT_KEY_MISSING/);
  // Nearest other: a host fault or a pending derivation is no wait for a member
  for (const reason of ['host-fault', 'derivation-pending']) {
    const other = describeAdmissionStatus({ ...ready, interruptedFolds: [fold({ reason, message: 'x' })] });
    assert.equal(other.waitingForOlderKey, undefined, reason);
    assert.match(other.title, /Local session ready/);
  }
});

test('a dropped members checkpoint adds a notice to a connected status and blocks nothing', () => {
  const ready = { canAuthor: true, keyState: 'ready', extensions: { history: 'current' } };
  const noticed = describeAdmissionStatus({ ...ready, authorityCheckpointWarnings: ['AUTHORITY_CHECKPOINT_MISMATCH: x'] });
  assert.equal(noticed.phase, 'connected', 'Save stays available');
  assert.equal(noticed.checkpointReplaced, true);
  assert.match(noticed.title, /Local session ready/);
  assert.match(noticed.notice, /read the history itself/);
  assert.doesNotMatch(noticed.notice, /AUTHORITY_CHECKPOINT_MISMATCH/);
  // Nearest other: no warnings, no notice
  const plain = describeAdmissionStatus({ ...ready, authorityCheckpointWarnings: [] });
  assert.equal(plain.notice, undefined);
  assert.equal(plain.checkpointReplaced, undefined);
});

test('a late initial snapshot cannot flash readiness, undo admission, or mask removal', async t => {
  let reply, emit;
  const session = {status:{canAuthor:true}, extensions:{
    subscribe(listener) { emit = phase => listener({topic:'admission', state:{phase}}); },
    call() { return new Promise(resolve => { reply = resolve; }); },
  }};
  const {controller} = fixture(t, async () => ({session}));
  await controller.start();
  assert.equal(controller.state.phase, 'opening');
  emit('waiting-approval');
  emit('admitted');
  reply({phase:'waiting-approval'});
  await tick();
  assert.equal(controller.state.admissionPhase, 'admitted');
  emit('removed');
  assert.equal(controller.state.admissionPhase, 'removed');
});

test('admission copy names an online approver and uses local progress without leaking errors', () => {
  const waiting = describeAdmissionStatus({ connectedPeers: 0 }, { phase: 'waiting-admission' });
  assert.match(waiting.detail, /Keep an admitted device or the page’s agent online/);
  assert.match(waiting.detail, /No page device or agent is connected/);
  const retrying = describeAdmissionStatus({ connectedPeers: 0 }, { phase: 'waiting-admission', error: 'discovery:invitation_failed internal-id' });
  assert.match(retrying.detail, /latest access check could not finish/);
  assert.doesNotMatch(retrying.detail, /invitation_failed|internal-id/);
  const keys = describeAdmissionStatus({ keyState: 'missing-keys', connectedPeers: 1 }, { phase: 'admitted', waitingForKeys: true });
  assert.match(keys.detail, /admitted/);
  assert.match(keys.detail, /holds the latest page key online/);
  assert.doesNotMatch(keys.detail, /No page device/);
  const rotating = describeAdmissionStatus({ keyState: 'missing-keys', canAuthor: true }, { phase: 'admitted' });
  assert.equal(rotating.admissionPhase, 'waiting-keys', 'control-log access cannot substitute for the current page key');
});

test('a member whose keys only a member can share is told plainly that its changes are saved here and sent later', () => {
  const alone = (savedWrites, extra = {}) => describeAdmissionStatus({ canAuthor: true, keyState: 'missing-keys' }, { phase: 'admitted', waitingForKeys: true, keysNeedMember: true, savedWrites, ...extra });
  assert.equal(alone(0).title, 'Waiting for someone with access');
  assert.equal(alone(0).detail, 'What you add is saved on this device. It is sent when someone with access to this page opens it, and you see the rest of the page then.');
  assert.match(alone(1).detail, /^Your change is saved on this device\. It is sent /u);
  assert.match(alone(3).detail, /^Your 3 changes are saved on this device\. They are sent /u);
  assert.equal(alone(3).savedWrites, 3);
  // Keys that come without a member (the host's courier, a passkey, Home) keep the usual copy
  assert.equal(describeAdmissionStatus({ canAuthor: true, keyState: 'missing-keys' }, { phase: 'admitted', waitingForKeys: true, keysNeedMember: false }).title, 'Waiting for page keys');
  assert.equal(alone(2, { homeUnlock: true }).title, 'Open this page with your Home');
});

test('first-open browser-first log creation shows clear setup status and PAGE_LOG_MISSING explains owner init', async t => {
  let resolveConnect, progress;
  const session = { status: { canAuthor: true, connectedPeers: 0 }, onStatus(fn) { fn(this.status); return () => {}; } };
  const f = fixture(t, ({ onProgress }) => {
    progress = onProgress;
    return new Promise(resolve => { resolveConnect = () => resolve({ session }); });
  });
  const pending = f.controller.start();
  await tick();
  progress({ elapsedMs: 120, stage: 'creating-log' });
  assert.equal(f.controller.state.phase, 'opening');
  assert.equal(f.controller.state.title, 'Setting up your encrypted page…');
  assert.match(f.controller.state.detail, /Creating your private page log and keys on this device/);
  resolveConnect();
  await pending;
  assert.equal(f.controller.state.phase, 'connected');

  const waitingOwner = describeConnectionError({ code: 'PAGE_LOG_MISSING' }, { appName: 'Daily Anchor' });
  assert.equal(waitingOwner.title, 'Waiting for the page owner');
  assert.match(waitingOwner.detail, /owner of Daily Anchor needs to open this page once/);
  assert.equal(waitingOwner.retry, true);
});

test('a member the host serves nothing until its membership is confirmed keeps the page and is asked to sign in again', () => {
  const error = 'PRINCIPAL_SUSPENDED: Principal 0b9c9a119c59';
  const member = describeAdmissionStatus({ canAuthor: true, keyState: 'ready', extensions: { history: 'catching-up' } }, { phase: 'admitted', error, members: [{ self: true, writer: true }] });
  assert.equal(member.phase, 'connected');
  assert.equal(member.membershipEnded, true);
  assert.match(member.title, /Sign in again/);
  assert.equal(describeAdmissionStatus({ canAuthor: false }, { phase: 'waiting-admission', error }).phase, 'key-required');
  assert.equal(describeConnectionError(Error(error)).action, 'sign-in');
  assert.equal(describeAdmissionStatus({ canAuthor: true, keyState: 'ready' }, { phase: 'admitted', error: null, members: [{ self: true, writer: true }] }).membershipEnded, undefined);
});
