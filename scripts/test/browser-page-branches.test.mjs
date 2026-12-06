import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice, unsealRecipientBox } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../session/admission.mjs';
import { decodePageFork } from '../../session/branches.mjs';
import { browserBranchExtensions, createBrowserPageForkProvider, openForkHandoffReceiver, receiveBrowserPageFork } from '../../session/browser-branches.mjs';

const protocol = 'tendriller/page-fork/v1';
const hostKey = 'bb'.repeat(1952), targetId = 'cc'.repeat(32), accounts = ['owner-account'];

async function sourceFixture() {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
    hostKey, accounts, imports: { 'app/notes': `
      export default {
        reduce(state, tx, ctx) {
          if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
          if (tx.payload?.command !== 'set' || typeof tx.payload.arguments?.key !== 'string') return { ok: false, code: 'invalid_command' };
          return { ok: true, state: { ...state, [tx.payload.arguments.key]: tx.payload.arguments.value } };
        },
        query(state) { return state ?? {}; },
      };
    ` }, topics: { notes: { module: 'app/notes' } } });
  const session = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes,
    epochKeys: new Map([[0, genesis.epoch0Key]]) });
  await session.rotateEpoch({ newEpochKey: genesis.epoch0Key });
  assert.equal((await (await session.command('notes:set', { key: 'private', value: 'PRIVATE_BROWSER_FORK_VALUE' })).materialized()).outcome, 'accepted');
  return { device, genesis, session, extensions: browserBranchExtensions({ session, opened: { peers: {
    async application() { return { hostAttestationKey: hostKey, admissionAccounts: accounts }; },
  } } }) };
}

function fakeWindow(origin) {
  const listeners = new Set();
  return { location: { origin }, opener: null,
    addEventListener(type, callback) { if (type === 'message') listeners.add(callback); },
    removeEventListener(type, callback) { if (type === 'message') listeners.delete(callback); },
    async emit(data, source, eventOrigin) { await Promise.all([...listeners].map(callback => callback({ data, source, origin: eventOrigin }))); },
    get listenerCount() { return listeners.size; },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('browser Workers transfer an exact private fork only to the target-owned device and preserve retry identity', async () => {
  const f = await sourceFixture();
  const target = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const stranger = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const requestId = 'fork-worker-transfer';
  const handoff = { requestId, sourceOrigin: 'https://source.example', parentLogId: f.genesis.logId, mode: 'closed', label: 'My fork', keepParentWriters: false, lifetime: 'ad_hoc', starter: 'state' };
  const channel = new BroadcastChannel(`${protocol}:${targetId}:${requestId}`);
  let prepared, child;
  try {
    const received = receiveBrowserPageFork({ configuration: { applicationId: targetId, forkHandoff: handoff, forkReceiverPresent: true },
      device: target, metadata: { hostAttestationKey: hostKey, admissionAccounts: accounts } });
    channel.onmessage = async ({ data }) => {
      if (data.type !== 'keys' || prepared) return;
      prepared = await f.extensions.call('page.branch.prepare', [{ ...data, requestId, applicationId: targetId, mode: handoff.mode, name: handoff.label }]);
      channel.postMessage({ protocol, type: 'package', applicationId: targetId, requestId, sealed: prepared.sealed });
    };
    const branch = await received;
    assert.equal(branch.parentLogId, f.genesis.logId);
    assert.equal(branch.logId, prepared.logId);
    assert.equal(branch.genesis.initialTopics.$admission.members[target.identity.publicKey].administrator, true);
    assert.equal(branch.genesis.initialTopics.$admission.members[f.device.identity.publicKey], undefined);
    assert(!JSON.stringify(prepared).includes('PRIVATE_BROWSER_FORK_VALUE'));
    await assert.rejects(unsealRecipientBox(stranger, prepared.sealed), /NOT_A_RECIPIENT/);
    assert.equal(decodePageFork(await unsealRecipientBox(target, prepared.sealed)).logId, branch.logId);
    const cached = await receiveBrowserPageFork({ configuration: { applicationId: targetId, forkHandoff: handoff }, device: target, metadata: {} });
    assert.equal(cached.logId, branch.logId);
    await assert.rejects(f.extensions.call('page.branch.prepare', [{ requestId, applicationId: targetId, publicKey: stranger.identity.publicKey,
      wrapKey: stranger.wrapKey.publicKey, hostKey, accounts, mode: 'closed', name: 'My fork' }]), { code: 'PAGE_FORK_INTENT_MISMATCH' });
    child = await createApplicationSession({ device: target, applicationId: targetId, genesis: branch.genesisBytes,
      casNodes: branch.casNodes, epochKeys: new Map([[0, branch.epoch0Key]]) });
    await child.initializeBranchKeys(branch.groupEpochKeys);
    assert.deepEqual((await child.query('notes')).value, { private: 'PRIVATE_BROWSER_FORK_VALUE' });
    const original = await f.extensions.call('page.branch.result', [{ requestId }]);
    assert.equal(original.logId, child.logId);
  } finally { channel.close(); await child?.close(); if (!child) await target.close(); await stranger.close(); await f.session.close(); }
});

test('document receiver binds encrypted package relay to the exact source window, origin, request and application', async () => {
  const previous = globalThis.window;
  const source = { sent: [], postMessage(data, origin) { this.sent.push({ data, origin }); } };
  const view = fakeWindow('https://target.example'); view.opener = source; globalThis.window = view;
  const requestId = 'fork-window-receiver', appId = 'ad'.repeat(32), parentLogId = 'ef'.repeat(32);
  const channel = new BroadcastChannel(`${protocol}:${appId}:${requestId}`), relayed = [];
  channel.onmessage = ({ data }) => { relayed.push(data); };
  let bridge;
  try {
    bridge = openForkHandoffReceiver({ applicationId: appId, page_url: 'https://target.example/page/', forkHandoff: {
      requestId, sourceOrigin: 'https://source.example', parentLogId, mode: 'closed', label: 'Target', keepParentWriters: false, lifetime: 'ad_hoc', starter: 'state',
    } });
    const message = { protocol, type: 'package', requestId, applicationId: appId, sealed: { ciphertext: 'opaque' } };
    await view.emit(message, {}, 'https://source.example');
    await view.emit(message, source, 'https://attacker.example');
    await view.emit({ ...message, requestId: 'another-request' }, source, 'https://source.example');
    await tick(); assert.equal(relayed.length, 0);
    await view.emit(message, source, 'https://source.example');
    await new Promise(resolve => { channel.onmessage = ({ data }) => { relayed.push(data); resolve(); }; });
    assert.deepEqual(relayed, [message]);
    channel.postMessage({ type: 'keys', publicKey: 'a'.repeat(3904) });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(source.sent[0].data.requestId, requestId);
    assert.equal(source.sent[0].origin, 'https://source.example');
    bridge.complete({ logId: 'bc'.repeat(32), parentLogId });
    assert.equal(source.sent.at(-1).data.type, 'ready');
  } finally { bridge?.close(); channel.close(); globalThis.window = previous; }
  assert.equal(view.listenerCount, 0);
});

test('browser provider validates the returned page and ignores messages from other windows or origins', async () => {
  const previous = globalThis.window, view = fakeWindow('https://source.example'); globalThis.window = view;
  const parent = 'aa'.repeat(32), child = 'dd'.repeat(32), requestId = 'fork-provider-request';
  const popup = { location: { href: '' }, sent: [], postMessage(data, origin) { this.sent.push({ data, origin }); }, close() {} };
  const calls = [], request = { requestId, name: 'Review fork', mode: 'closed', announce: true, keepParentWriters: false };
  const session = { extensions: { async call(name, args) {
    calls.push({ name, args });
    if (name === 'page.branch.prepare') return { logId: child, sealed: { opaque: true } };
    if (name === 'page.branch.announce') return { outcome: 'accepted' };
    if (name === 'page.branch.result') return { logId: child };
    throw Error(name);
  } } };
  try {
    const provider = createBrowserPageForkProvider({ session, configuration: { page_url: 'https://source.example/page/', applicationId: 'ee'.repeat(32) },
      openWindow: () => popup,
      async fetch(url, options) {
        assert.equal(url.href, 'https://source.example/page/_tendril/branches');
        assert.deepEqual(JSON.parse(options.body), request);
        return Response.json({ id: 'abcdefghijkl', name: request.name, page_url: 'https://target.example/page/', application: { id: targetId },
          forkHandoff: { requestId, parentLogId: parent, mode: 'closed', sourceOrigin: view.location.origin, label: request.name, keepParentWriters: false, lifetime: 'ad_hoc', starter: 'state' } });
      },
    });
    const finished = provider(request);
    await tick();
    const keys = { protocol, type: 'keys', requestId, applicationId: targetId, parentLogId: parent,
      publicKey: '11'.repeat(1952), wrapKey: '22'.repeat(1184), hostKey, accounts, name: 'untrusted name', mode: 'open' };
    await view.emit(keys, {}, 'https://target.example');
    await view.emit(keys, popup, 'https://attacker.example');
    assert.equal(calls.length, 0);
    await view.emit(keys, popup, 'https://target.example');
    assert.equal(calls[0].args[0].name, request.name);
    assert.equal(calls[0].args[0].mode, request.mode);
    assert.equal(popup.sent[0].origin, 'https://target.example');
    await view.emit({ protocol, type: 'ready', requestId, applicationId: targetId, parentLogId: parent, logId: child,
      page_url: 'https://attacker.example/ignored' }, popup, 'https://target.example');
    assert.deepEqual(await finished, { logId: child, page_url: 'https://target.example/page/', notice: { status: 'announced' } });
    assert.equal(calls.at(-1).name, 'page.branch.announce');
    assert.equal(view.listenerCount, 0);
  } finally { globalThis.window = previous; }
});

for (const code of ['PAGE_FORK_RESOURCE_REKEY_REQUIRED', 'BRANCH_PRIVATE_FOLLOW_REQUIRES_TARGET_POLICY']) {
  test(`browser provider identifies ${code} only before any encrypted transfer`, async () => {
    const previous = globalThis.window, view = fakeWindow('https://source.example'); globalThis.window = view;
    const request = { requestId: 'fork-rejected-preparation', name: 'A different copy', mode: 'closed', starter: 'state', announce: false, keepParentWriters: false };
    const parent = 'aa'.repeat(32), child = 'dd'.repeat(32);
    const preparationError = Object.assign(Error(code), { code });
    const popup = { location: { href: '' }, sent: [], postMessage(data) { this.sent.push(data); throw Error('Uncertain send'); }, close() {} };
    let rejectPreparation, attempts = 0, phase = 'rejected';
    const provider = createBrowserPageForkProvider({
      session: { extensions: { call() {
        attempts++;
        if (phase === 'sent') return Promise.resolve({ logId: child, sealed: { opaque: true } });
        return new Promise((resolve, reject) => { rejectPreparation = reject; });
      } } },
      configuration: { page_url: 'https://source.example/page/', applicationId: 'ee'.repeat(32) }, openWindow: () => popup,
      async fetch() { return Response.json({ id: 'abcdefghijkl', name: request.name, page_url: 'https://target.example/page/', application: { id: targetId },
        forkHandoff: { requestId: request.requestId, parentLogId: parent, mode: 'closed', sourceOrigin: view.location.origin,
          label: request.name, keepParentWriters: false, lifetime: 'ad_hoc', starter: 'state' } }); },
    });
    const keys = { protocol, type: 'keys', requestId: request.requestId, applicationId: targetId, parentLogId: parent,
      publicKey: '11'.repeat(32), wrapKey: '22'.repeat(32), hostKey, accounts };
    try {
      let finished = provider(request);
      let rejected = assert.rejects(finished, error => error.code === code && error.canStartAnotherCopy === true);
      await tick();
      const first = view.emit(keys, popup, 'https://target.example'), repeated = view.emit(keys, popup, 'https://target.example');
      assert.equal(attempts, 1, 'repeated key announcements share one preparation');
      rejectPreparation(preparationError);
      await Promise.all([first, repeated, rejected]);
      assert.equal(popup.sent.length, 0);

      phase = 'sent'; finished = provider(request);
      rejected = assert.rejects(finished, error => error.message === 'Uncertain send' && error.canStartAnotherCopy !== true);
      await tick(); await view.emit(keys, popup, 'https://target.example'); await rejected;
      assert.equal(popup.sent.length, 1, 'sending may have reached the target even when it throws');

      phase = 'rejected'; finished = provider(request);
      rejected = assert.rejects(finished, error => error.code === code && error.canStartAnotherCopy !== true);
      await tick(); const later = view.emit(keys, popup, 'https://target.example');
      rejectPreparation(preparationError);
      await Promise.all([later, rejected]);
      assert.equal(view.listenerCount, 0);
    } finally { globalThis.window = previous; }
  });
}

test('an allocation rejection is not proof that an earlier fork transfer never happened', async () => {
  const previous = globalThis.window, view = fakeWindow('https://source.example'); globalThis.window = view;
  try {
    const provider = createBrowserPageForkProvider({ session: {}, configuration: { page_url: 'https://source.example/' },
      openWindow: () => ({ close() {} }), fetch: async () => Response.json({ error: {
        code: 'PAGE_FORK_RESOURCE_REKEY_REQUIRED', message: 'Allocation failed',
      } }, { status: 409 }),
    });
    await assert.rejects(provider({ requestId: 'fork-allocation-retry', name: 'Retry', mode: 'closed', starter: 'state', announce: false, keepParentWriters: false }),
      error => error.code === 'PAGE_FORK_RESOURCE_REKEY_REQUIRED' && error.canStartAnotherCopy !== true);
  } finally { globalThis.window = previous; }
});
