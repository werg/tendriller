// Chronolog page genesis and admission flows over the admission wire contract, with real
// Chronolog sessions, Ed25519 signatures, HPKE lockboxes, and a blind TopicKernel host.
// The host double never holds data keys and never signs membership.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToHex, createApplicationSession, createLogGenesis, createSigningIdentity, decodeRecord, defineApplication, defineCommand,
  defineQuery, encodeSignedOperation, hexToBytes, httpSyncFactId, keyedMapGet, keyedMapKeys, openApplicationDevice, signOperationCore,
} from '@chronolog/peer-session';
import { createAdmission, createPageGenesis, enrollEarly, openPageGenesis } from '../../session/admission.mjs';
import { decodeLogGenesis, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { createAdmissionHost } from './helpers/admission-host.mjs';
import { createHttpSyncClient, FactIdSet } from '@chronolog/peer-session/mirror';

class MemoryStore {
  #map = new Map();
  async get(key) { return this.#map.get(key)?.slice() ?? null; }
  async put(key, value) { this.#map.set(key, value.slice()); }
  async delete(key) { this.#map.delete(key); }
  async initialize(entries) { for (const entry of entries) if (!this.#map.has(entry.key)) this.#map.set(entry.key, entry.value.slice()); }
}

const MESSAGE_REDUCER = `
export default {
  reduce(state, tx) {
    const list = Array.isArray(state) ? [...state] : [];
    list.push({ text: tx.payload, author: tx.author, opId: tx.opId });
    return { ok: true, state: list, events: [{ topic: 'message', payload: tx.payload }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;

const definition = defineApplication({
  id: 'admission-test',
  version: '1',
  commands: {
    say: defineCommand({
      description: 'Say',
      input: { type: 'string' },
      prepare: text => [{ topic: 'messages', input: text }],
    }),
  },
  queries: {
    messages: defineQuery({
      description: 'Messages',
      input: { type: 'null' },
      read: view => view.readEvents(),
    }),
  },
});

const imports = { 'app/messages': MESSAGE_REDUCER };
const topics = { messages: { module: 'app/messages' } };

const until = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

async function world({ owner } = {}) {
  const host = await createAdmissionHost({ ...(owner ? { owner } : {}) });
  const opened = [];
  // `pq`: pass the device's X-Wing key like the browser bootstrap does (PQ epoch lockboxes).
  async function participant({ principal, subject = 'device', create = true, signer, store = new MemoryStore(), ownerGrant, pq = false, offline = null, wrapPeers = value => value, admissionOptions = {}, genesisOptions = {} } = {}) {
    const device = await openApplicationDevice({ store, create: true, ...(signer ? { managedSigner: signer } : {}) });
    const wrapKey = device.wrapKey;
    const base = host.client(principal);
    // `offline.value = true` cuts this participant's host sync (control facts), like a lost network.
    // `offline.inFlight` counts host requests sent before the cut that have not answered yet.
    const peers = offline ? Object.freeze({ ...base, syncEndpoint: Object.freeze({ baseUrl: base.syncEndpoint.baseUrl,
      fetch: (url, init) => {
        if (offline.value) return Promise.reject(Object.assign(new Error('offline'), { code: 'OFFLINE' }));
        offline.inFlight = (offline.inFlight ?? 0) + 1;
        return base.syncEndpoint.fetch(url, init).finally(() => { offline.inFlight--; });
      } }) }) : wrapPeers(base);
    const openedGenesis = await openPageGenesis({
      store: device.store,
      identity: device.identity,
      wrapKey,
      ...(pq && device.pqWrapKey?.publicKey ? { pqWrapKey: device.pqWrapKey.publicKey } : {}),
      peers,
      applicationId: host.state.applicationId,
      create,
      imports,
      topics,
      ...(ownerGrant ? { ownerGrant } : {}),
      ...genesisOptions,
    });
    const session = await createApplicationSession({
      device,
      definition,
      genesis: openedGenesis.genesisBytes,
      casNodes: openedGenesis.casNodes,
      publicOps: openedGenesis.publicOps,
      ...(openedGenesis.epoch0Key ? { epochKeys: new Map([[0, openedGenesis.epoch0Key]]) } : {}),
    });
    const admission = createAdmission(session, {
      peers,
      wrapKey,
      store: device.store,
      subject,
      memberIntervalMs: 50,
      waitingIntervalMs: 20,
      ...admissionOptions,
    });
    const value = {
      device,
      session,
      admission,
      peers,
      created: openedGenesis.created,
      wrapKey,
      store,
      close: async () => { admission.close(); await session.close(); },
    };
    opened.push(value);
    return value;
  }
  const close = async () => { for (const value of opened.splice(0).reverse()) await value.close().catch(() => {}); };
  return { host, participant, close };
}

const owner = { account: { accountId: 'acct_owner', email: 'owner@example.test' } };
const relay = async (from, to) => {
  await to.session.mergeFacts(await from.session.exportFacts());
  await to.session.retryMaterialization();
};
const messages = async participant => (await participant.session.readEvents({ topics: ['message'] })).events.map(event => event.payload);

test('agent-first: the agent creates keys and imports data before any browser; the browser is auto-admitted and reads everything', async () => {
  const w = await world();
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer });
    assert.equal(agent.created, true);
    assert.equal(agent.session.status.canAuthor, true);
    const perms = agent.session.admission.roster();
    assert.equal(perms.members[0].publicKey, signer.publicKey);
    assert.deepEqual(perms.admission.accounts, ['acct_owner', `email:${await w.host.emailDigest('owner@example.test')}`]);
    assert.ok(!JSON.stringify(perms).includes('owner@example.test'), 'public control state holds no plaintext email');
    assert.deepEqual(perms.admission.grant, { reader: true, writer: true, administrator: true, publisher: true }, 'the signed genesis policy states the owner-device grant explicitly');
    assert.deepEqual(perms.admission.agentGrant, { reader: true, writer: true, administrator: false, publisher: true }, 'the genesis policy pins the attested agent grant');
    assert.deepEqual(agent.admission.state.ownerGrant, { reader: true, writer: true, administrator: true, publisher: true });

    const imported = await agent.session.command('say', 'imported by the agent', { operationId: 'import-1' });
    await imported.materialized();

    const browser = await w.participant({ principal: owner });
    assert.equal(browser.created, false);
    assert.equal(browser.session.status.canAuthor, false);
    await until(() => browser.admission.state.phase === 'admitted', 'browser admitted');
    assert.equal(browser.session.status.canAuthor, true);
    const self = browser.session.member(browser.device.identity.publicKey);
    assert.deepEqual(
      { reader: self.reader, writer: self.writer, administrator: self.administrator, wrapKey: self.wrapKey },
      { reader: true, writer: true, administrator: true, wrapKey: browser.wrapKey.publicKey },
    );
    await until(() => agent.admission.state.notices.some(n => n.kind === 'new-device' && n.publicKey === browser.device.identity.publicKey), 'agent saw new device');
    await relay(agent, browser);
    assert.deepEqual(await messages(browser), ['imported by the agent']);

    // Offline Save on the admitted device needs no peer, agent or host.
    const offline = await browser.session.command('say', 'browser offline', { operationId: 'browser-1' });
    await offline.materialized();
    await relay(browser, agent);
    assert.deepEqual((await messages(agent)).sort(), ['browser offline', 'imported by the agent']);

    // Both devices list the same admitted members from signed state.
    assert.deepEqual(
      browser.admission.state.members.map(m => m.publicKey).sort(),
      agent.admission.state.members.map(m => m.publicKey).sort(),
    );
  } finally { await w.close(); }
});

test('browser-first: the owner browser creates; the agent is admitted from its signed host grant and picks up keys', async () => {
  const w = await world();
  try {
    const browser = await w.participant({ principal: owner });
    assert.equal(browser.created, true);
    assert.equal(browser.session.admission.roster().members[0].publicKey, browser.device.identity.publicKey);
    const note = await browser.session.command('say', 'browser first', { operationId: 'b-1' });
    await note.materialized();

    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });

    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(() => agent.admission.state.phase === 'admitted', 'agent admitted');
    // An attested agent gets exactly the page's agent grant: an editor, never promoted automatically.
    const agentGrant = agent.session.member(signer.publicKey);
    assert.deepEqual([agentGrant.reader, agentGrant.writer, agentGrant.administrator], [true, true, false]);
    await assert.rejects(agent.admission.call('admission.paranoid', true), error =>
      error.code === 'ADMINISTRATOR_REQUIRED' && /this agent is a writer/u.test(error.message) && /agent-grant/u.test(error.message));
    await relay(browser, agent);
    assert.deepEqual(await messages(agent), ['browser first']);
  } finally { await w.close(); }
});

test('browser-first: the agent that created the page is admitted as an administrator and approves a pending device', async () => {
  const w = await world();
  try {
    const browser = await w.participant({ principal: owner });
    await browser.admission.call('admission.paranoid', true);
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    // Strict mode holds the attested agent; the administrator approves it as an administrator.
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(() => browser.admission.state.pending.some(entry => entry.publicKey === signer.publicKey), 'paranoid mode holds the agent for approval');
    await browser.admission.call('admission.approve', signer.publicKey, { administrator: true });
    await until(() => agent.admission.state.phase === 'admitted' && agent.admission.state.administrator === true, 'agent admitted as administrator');
    browser.admission.close();

    const phone = await w.participant({ principal: owner });
    await until(() => agent.admission.state.pending.some(entry => entry.publicKey === phone.device.identity.publicKey), 'agent sees the pending phone');
    await agent.admission.call('admission.approve', phone.device.identity.publicKey);
    await until(() => phone.admission.state.phase === 'admitted', 'phone approved by the agent');
  } finally { await w.close(); }
});

test('attested mode: with agent grant admin, an online member admits an attested agent as an administrator', async () => {
  const w = await world();
  try {
    const browser = await w.participant({ principal: owner });
    await browser.admission.call('admission.agentGrant', 'admin');
    assert.deepEqual(browser.admission.state.agentGrant, { reader: true, writer: true, administrator: true, publisher: true });
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(() => agent.admission.state.phase === 'admitted', 'agent admitted');
    assert.equal(browser.session.member(signer.publicKey).administrator, true);
    await agent.admission.call('admission.paranoid', true);
    const phone = await w.participant({ principal: owner });
    await until(() => agent.admission.state.pending.some(entry => entry.publicKey === phone.device.identity.publicKey), 'agent sees the pending phone');
    await agent.admission.call('admission.approve', phone.device.identity.publicKey);
    await until(() => phone.admission.state.phase === 'admitted', 'phone approved by the agent');
  } finally { await w.close(); }
});

test('concurrent admission by two members is idempotent and converges on identical signed member sets', async () => {
  const w = await world();
  try {
    const first = await w.participant({ principal: owner });
    const second = await w.participant({ principal: owner });
    await until(() => second.admission.state.phase === 'admitted', 'second admitted');
    // Both members race to admit the third device.
    const third = await w.participant({ principal: owner });
    await Promise.all([first.admission.refresh(), second.admission.refresh()]);
    await until(() => third.admission.state.phase === 'admitted', 'third admitted');
    await Promise.all([first.admission.refresh(), second.admission.refresh(), third.admission.refresh()]);
    const expected = [first, second, third].map(p => p.device.identity.publicKey).sort();
    assert.deepEqual(keyedMapKeys(w.host.state.control.permissions.members), expected);
    for (const p of [first, second, third]) {
      assert.deepEqual(p.session.admission.roster().members.map(m => m.publicKey).sort(), expected);
    }
  } finally { await w.close(); }
});

test('with no key holder online the newcomer waits, retries and is admitted once a holder returns', async () => {
  const w = await world();
  try {
    const creator = await w.participant({ principal: owner });
    creator.admission.close(); // the only holder goes offline
    const newcomer = await w.participant({ principal: owner });
    await until(
      () => newcomer.admission.state.phase === 'waiting-admission' && newcomer.admission.state.attestationExpiresAt > Date.now(),
      'newcomer waits with fresh attestation while no holder is online',
    );
    assert.equal(newcomer.session.status.canAuthor, false);
    const back = createAdmission(creator.session, { peers: creator.peers, wrapKey: creator.wrapKey, store: creator.store, memberIntervalMs: 50 });
    try { await until(() => newcomer.admission.state.phase === 'admitted', 'admitted after holder returned'); }
    finally { back.close(); }
  } finally { await w.close(); }
});

test('remove device writes a signed revocation and rotates; the removed device cannot read new data and is not auto-readmitted', async () => {
  const w = await world();
  try {
    // Owner devices join as editors on this page, so only the creator administers it.
    const admin = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const kept = await w.participant({ principal: owner });
    const lost = await w.participant({ principal: owner });
    await until(() => kept.admission.state.phase === 'admitted' && lost.admission.state.phase === 'admitted', 'both admitted');
    assert.equal(kept.session.member(kept.device.identity.publicKey).administrator, false);
    await assert.rejects(kept.admission.call('admission.remove', lost.device.identity.publicKey), { code: 'ADMINISTRATOR_REQUIRED' });
    await assert.rejects(kept.admission.call('admission.ownerGrant', 'admin'), { code: 'ADMINISTRATOR_REQUIRED' });

    const result = await admin.admission.call('admission.remove', lost.device.identity.publicKey);
    assert.equal(result.epoch, 1);
    await until(() => kept.session.hasEpochKey(1), 'remaining member received the new epoch key');
    await until(() => lost.admission.state.phase === 'removed', 'removed device sees removal');
    assert.equal(lost.session.hasEpochKey(1), false);
    assert.equal(lost.session.status.canAuthor, false);

    const secret = await kept.session.command('say', 'after rotation', { operationId: 'k-1' });
    await secret.materialized();
    // It holds no new-epoch key, and as a non-member it cannot decrypt the new-epoch envelope.
    await lost.session.mergeFacts(await kept.session.exportFacts());
    await lost.session.retryMaterialization();
    assert.ok(!(await messages(lost)).includes('after rotation'));

    // Even a fresh host attestation for the removed key is never auto-admitted.
    await w.host.forge({ subject: 'device', accountId: 'acct_owner', email: await w.host.emailDigest('owner@example.test'), publicKey: lost.device.identity.publicKey, wrapKey: lost.wrapKey.publicKey, label: 'again' });
    await admin.admission.refresh();
    await kept.admission.refresh();
    assert.equal(admin.session.member(lost.device.identity.publicKey), null);
    assert.ok(admin.admission.state.pending.some(entry => entry.publicKey === lost.device.identity.publicKey && entry.reason === 'previously_removed'));
  } finally { await w.close(); }
});

test('removal is confirmed for a local wipe only from the verified log after two completed host syncs', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const offline = { value: false };
    const lost = await w.participant({ principal: owner, offline });
    await until(() => lost.admission.state.phase === 'admitted', 'admitted');
    assert.equal(lost.admission.state.selfRemoved, false);
    // The device learns of its removal from a peer while the host is unreachable: the phase
    // shows it, but no completed host sync has confirmed it, so nothing may be wiped yet.
    offline.value = true;
    await admin.admission.call('admission.remove', lost.device.identity.publicKey);
    await relay(admin, lost);
    await until(() => lost.admission.state.phase === 'removed', 'removed phase from peer facts');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(lost.admission.state.selfRemoved, false, 'an unconfirmed removal never triggers a wipe');
    offline.value = false;
    await until(() => lost.admission.state.selfRemoved === true, 'confirmed after host syncs');
    // A device that is merely not admitted yet is never "removed".
    const newcomer = await w.participant({ principal: { account: { accountId: 'acct_other', email: 'other@example.test' } } });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.notEqual(newcomer.admission.state.phase, 'removed');
    assert.equal(newcomer.admission.state.selfRemoved, false);
  } finally { await w.close(); }
});

test('a removal learned from a peer is confirmed by prompt control syncs, not the next scheduled poll, and still waits for the host', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, ownerGrant: 'writer' });
    // Production polling: members never poll, waiting devices poll at 3 s / 15 s.
    const realistic = { memberIntervalMs: 0, waitingIntervalMs: 3_000, pushedWaitingIntervalMs: 15_000 };
    const reachable = async () => {
      const link = { offline: false, attempts: 0 };
      const device = await w.participant({ principal: owner, admissionOptions: realistic, wrapPeers: base => Object.freeze({ ...base,
        syncEndpoint: Object.freeze({ baseUrl: base.syncEndpoint.baseUrl, fetch: (url, init) => {
          if (!link.offline) return base.syncEndpoint.fetch(url, init);
          link.attempts++;
          return Promise.reject(Object.assign(new Error('offline'), { code: 'OFFLINE' }));
        } }) }) });
      await until(() => device.admission.state.phase === 'admitted', 'admitted');
      return { device, link };
    };

    // Host reachable: the removal arrives from a peer and is confirmed within ~2 s.
    const { device: lost } = await reachable();
    await admin.admission.call('admission.remove', lost.device.identity.publicKey);
    await relay(admin, lost);
    const pushedAt = Date.now();
    await until(() => lost.admission.state.selfRemoved === true, 'prompt removal confirmation', 2_000);
    assert.ok(Date.now() - pushedAt < 2_000);

    // Host unreachable: the phase shows the removal, but nothing confirms it, and the retries back off.
    const { device: cut, link } = await reachable();
    link.offline = true;
    await admin.admission.call('admission.remove', cut.device.identity.publicKey);
    await relay(admin, cut);
    await until(() => cut.admission.state.phase === 'removed', 'removed phase from peer facts');
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.equal(cut.admission.state.selfRemoved, false, 'no wipe while the host is unreachable');
    assert.ok(link.attempts >= 2 && link.attempts <= 5, `confirmation retries back off (${link.attempts} attempts in 1.5 s)`);
    // The host is back (the discovery socket reconnects): two agreeing syncs follow at once.
    link.offline = false;
    const backAt = Date.now();
    cut.admission.notify({ type: 'ready' });
    await until(() => cut.admission.state.selfRemoved === true, 'confirmed once the host is back', 2_000);
    assert.ok(Date.now() - backAt < 2_000);
  } finally { await w.close(); }
});

test('a removed device whose mailbox the host refuses as a non-reader confirms the removal without further completed syncs', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const link = { refuse: false, refused: 0 }, self = { key: null, session: null };
    const lost = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 }, wrapPeers: base => Object.freeze({ ...base,
      syncEndpoint: Object.freeze({ baseUrl: base.syncEndpoint.baseUrl, fetch: (url, init) => {
        if (!link.refuse) return base.syncEndpoint.fetch(url, init);
        // The host refuses this principal's mailbox (no key of it reads the log any more) ...
        if (/\/sync\/mailbox$/u.test(String(url))) {
          link.refused++;
          return Promise.resolve(new Response(JSON.stringify({ error: { code: 'participant_member_required', message: 'Only admitted readers can reconcile the mailbox' } }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
        }
        // ... and, once the removal reached this device, its control syncs never complete again.
        if (!self.session.isMember(self.key)) return Promise.resolve(new Response('unavailable', { status: 503 }));
        return base.syncEndpoint.fetch(url, init);
      } }) }) });
    self.key = lost.device.identity.publicKey; self.session = lost.session;
    await until(() => lost.admission.state.phase === 'admitted', 'admitted');
    await admin.admission.call('admission.remove', lost.device.identity.publicKey);
    link.refuse = true;
    await lost.admission.refresh();
    await until(() => lost.admission.state.selfRemoved === true, 'confirmed by the host refusal', 5_000);
    assert.ok(link.refused >= 1);

    // A transient failure of the same request never confirms anything.
    const cut = { value: false };
    const other = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 }, wrapPeers: base => Object.freeze({ ...base,
      syncEndpoint: Object.freeze({ baseUrl: base.syncEndpoint.baseUrl, fetch: (url, init) => cut.value
        ? Promise.resolve(new Response('unavailable', { status: 503 })) : base.syncEndpoint.fetch(url, init) }) }) });
    await until(() => other.admission.state.phase === 'admitted', 'second device admitted');
    cut.value = true;
    await admin.admission.call('admission.remove', other.device.identity.publicKey);
    await relay(admin, other);
    await until(() => other.admission.state.phase === 'removed', 'removed phase from peer facts');
    await new Promise(resolve => setTimeout(resolve, 1_000));
    assert.equal(other.admission.state.selfRemoved, false, 'a 503 is not host agreement');
  } finally { await w.close(); }
});

test('the admission metadata index runs on a coalesced timer after a member\'s host sync, and close() clears it', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const member = await w.participant({ principal: owner, admissionOptions: { indexDelayMs: 200, memberIntervalMs: 0 } });
    await until(() => member.admission.state.phase === 'admitted', 'admitted');
    // The index still runs after admission: the device's own attested account shows up.
    await until(() => member.admission.state.members.find(m => m.self)?.accountId === 'acct_owner', 'metadata indexed after admission');
    // A sync schedules the index instead of running it inline; syncs meanwhile share the one
    // timer, so frequent syncs never postpone it.
    await until(() => !member.admission.indexPending, 'idle');
    const armedAt = Date.now();
    await member.admission.refresh(['control']);
    assert.equal(member.admission.indexPending, true, 'scheduled, not run inline');
    for (let i = 0; i < 3; i++) { await new Promise(resolve => setTimeout(resolve, 50)); await member.admission.refresh(['control']); }
    await until(() => !member.admission.indexPending, 'the timer fires despite frequent syncs', 2_000);
    assert.ok(Date.now() - armedAt < 600, 'not postponed by the later syncs');
    await member.admission.refresh(['control']);
    assert.equal(member.admission.indexPending, true);
    member.admission.close();
    assert.equal(member.admission.indexPending, false, 'close() clears the timer');
    void admin;
  } finally { await w.close(); }
});

test('a member whose host push was dropped still admits a waiting device, because the waiting device nudges the host', async () => {
  const w = await world();
  try {
    // The member never polls; it hears only host pushes. The newcomer's first push is lost.
    const admin = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 } });
    await until(() => admin.admission.state.phase === 'admitted', 'creator admitted');
    await admin.admission.refresh();
    let dropping = true, delivered = 0;
    const stop = w.host.onNotify(() => { if (dropping) return; delivered++; admin.admission.notify({ type: 'changed' }); });
    const newcomer = await w.participant({ principal: owner, admissionOptions: { nudgeIntervalMs: 200 } });
    await until(() => w.host.state.pending.size === 1, 'newcomer attested');
    dropping = false;
    await until(() => newcomer.admission.state.phase === 'admitted', 'newcomer admitted after its nudge re-notified the member', 5_000);
    assert.ok(delivered >= 1, 'the admission came from a fresh host push, not from member polling');
    stop();
  } finally { await w.close(); }
});

// Counts this participant's sync-v3 control requests (`sync/control`).
const countingControl = counter => peers => Object.freeze({ ...peers, syncEndpoint: Object.freeze({ ...peers.syncEndpoint,
  fetch: (url, init) => { if (String(url).endsWith('/sync/control')) counter.control++; return peers.syncEndpoint.fetch(url, init); } }) });

test('a device that enrolled at boot is admitted before its session opens and applies it as soon as the session opens', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 } });
    await until(() => admin.admission.state.phase === 'admitted', 'creator admitted');
    const store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true });
    const base = w.host.client(owner);
    let enrolls = 0;
    const peers = Object.freeze({ ...base, enroll: (...args) => { enrolls++; return base.enroll(...args); } });
    const applicationId = w.host.state.applicationId;
    // Boot: the enrollment needs no control state, so it runs beside the genesis bootstrap.
    const enrollment = enrollEarly({ store: device.store, identity: device.identity, wrapKey: device.wrapKey.publicKey, peers, applicationId });
    const opened = await openPageGenesis({ store: device.store, identity: device.identity, wrapKey: device.wrapKey, peers, applicationId, create: false, imports, topics });
    assert.ok((await enrollment)?.attestation, 'the host attested the device before any session existed');
    assert.equal(w.host.state.pending.size, 1);
    // An online member admits it while the device is still opening its session.
    await admin.admission.refresh();
    assert.ok(admin.session.isMember(device.identity.publicKey), 'admitted before the session opened');
    const session = await createApplicationSession({ device, applicationId, definition, genesis: opened.genesisBytes, casNodes: opened.casNodes, publicOps: opened.publicOps });
    const admission = createAdmission(session, { peers, wrapKey: device.wrapKey, store: device.store, initialControlRevision: opened.controlRevision, enrollment, waitingIntervalMs: 60_000 });
    try {
      // The session's discovery socket opening re-reads control once.
      admission.notify({ type: 'ready' });
      await until(() => admission.state.phase === 'admitted', 'the earlier admission applied when the session opened', 3_000);
      assert.equal(session.status.canAuthor, true);
      assert.equal(enrolls, 1, 'the boot enrollment served the session; it signed no second proof');
    } finally { admission.close(); await session.close(); }
  } finally { await w.close(); }
});

test('a pushed admission is applied without a control round trip', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 } });
    await until(() => admin.admission.state.phase === 'admitted', 'creator admitted');
    const counter = { control: 0 };
    // The newcomer never polls: only the host's push can tell it it was admitted.
    const newcomer = await w.participant({ principal: owner, wrapPeers: countingControl(counter),
      admissionOptions: { memberIntervalMs: 0, waitingIntervalMs: 0, pushedWaitingIntervalMs: 0, nudgeIntervalMs: 0 } });
    await until(() => w.host.state.pending.size === 1, 'newcomer attested');
    await newcomer.admission.refresh();
    await admin.admission.refresh();
    assert.ok(admin.session.isMember(newcomer.device.identity.publicKey));
    assert.equal(newcomer.admission.state.phase, 'waiting-admission');
    const before = counter.control;
    // What the host pushes over the device's discovery socket: the admitting commit's public control ops.
    const facts = await admin.session.exportPublicControlFacts();
    const rev = 'a1b2c3d4e5f6.900.0.0.0';
    newcomer.admission.notify({ type: 'admitted', rev, publicOps: facts.publicOps.map(op => bytesToHex(op)), casNodes: [] });
    await until(() => newcomer.admission.state.phase === 'admitted', 'admitted by the push', 3_000);
    assert.equal(counter.control - before, 0, 'no control round trip between the push and admission');
    assert.equal(newcomer.session.status.canAuthor, true, 'the pushed op carried this device\'s lockbox');
    // The invalidation that the push stood for asks for nothing more on control.
    newcomer.admission.notify({ type: 'changed', rev });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(counter.control - before, 0, 'the push counts as the control read it stood for');
  } finally { await w.close(); }
});

test('an admitted, idle member makes no periodic host requests', async () => {
  const w = await world();
  try {
    let requests = 0;
    const counting = peers => Object.freeze(Object.fromEntries(Object.entries(peers).map(([key, value]) => [key,
      key === 'syncEndpoint' ? Object.freeze({ ...value, fetch: (...args) => { requests++; return value.fetch(...args); } })
        : typeof value === 'function' ? (...args) => { requests++; return value(...args); } : value])));
    const admin = await w.participant({ principal: owner, wrapPeers: counting, admissionOptions: { memberIntervalMs: 0, nudgeIntervalMs: 50 } });
    await until(() => admin.admission.state.phase === 'admitted', 'admitted');
    await admin.admission.refresh();
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = requests;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.equal(requests - before, 0, 'idle members cost the host nothing');
    // A discovery reconnect re-reads at once (pushes may have been missed while it was down).
    admin.admission.notify({ type: 'ready' });
    await until(() => requests > before, 'reconnect refresh');
  } finally { await w.close(); }
});

// A host peers client whose control sync and org-group read answer `delayMs` late while
// `probe.slow` is set, recording when each control sync, pending-admissions read and group read
// starts and ends (ms since `probe.t0`).
const probed = (probe, delayMs) => peers => {
  const at = () => Date.now() - probe.t0;
  const pause = () => probe.slow ? new Promise(resolve => setTimeout(resolve, delayMs)) : undefined;
  return Object.freeze({
    ...peers,
    syncEndpoint: Object.freeze({ ...peers.syncEndpoint, async fetch(url, init) {
      if (!probe.slow || !/\/sync\/control$/u.test(String(url))) return peers.syncEndpoint.fetch(url, init);
      const entry = { start: at() };
      probe.syncs.push(entry);
      await pause();
      try { return await peers.syncEndpoint.fetch(url, init); } finally { entry.end = at(); }
    } }),
    async admissions(options) {
      const entry = { start: at() };
      if (probe.slow) probe.reads.push(entry);
      try { return await peers.admissions(options); } finally { entry.end = at(); }
    },
    async groups() {
      const entry = { start: at() };
      if (probe.slow) probe.groups.push(entry);
      await new Promise(resolve => setTimeout(resolve, probe.slow ? probe.groupsDelayMs ?? 0 : 0));
      entry.end = at();
      return { rules: [], group_attestations: [], departures: [] };
    },
  });
};

test('a pass with stale control and admissions reads pending requests while it synchronizes, not after', async () => {
  const w = await world();
  try {
    const probe = { t0: Date.now(), slow: false, syncs: [], reads: [], groups: [] };
    const admin = await w.participant({ principal: owner, wrapPeers: probed(probe, 400), admissionOptions: { memberIntervalMs: 0 } });
    await until(() => admin.admission.state.phase === 'admitted', 'creator admitted');
    await admin.admission.refresh();
    const newcomer = await w.participant({ principal: owner });
    await until(() => w.host.state.pending.size === 1, 'newcomer attested');
    // A notification that finds both scopes stale (for example a restarted host object's new nonce).
    Object.assign(probe, { t0: Date.now(), slow: true });
    await admin.admission.refresh(['control', 'admissions']);
    probe.slow = false;
    assert.ok(probe.syncs.length >= 1 && probe.reads.length >= 1, JSON.stringify(probe));
    assert.ok(probe.reads[0].start < probe.syncs[0].end,
      `the pending read starts before the control sync answers (${JSON.stringify({ syncs: probe.syncs, reads: probe.reads })})`);
    await until(() => newcomer.admission.state.phase === 'admitted', 'newcomer admitted');
  } finally { await w.close(); }
});

test('an administrator uploads the admissions it signed before the org-group read answers', async () => {
  const w = await world();
  try {
    const probe = { t0: Date.now(), slow: false, syncs: [], reads: [], groups: [], groupsDelayMs: 1_500 };
    const admin = await w.participant({ principal: owner, wrapPeers: probed(probe, 0), admissionOptions: { memberIntervalMs: 0 } });
    await until(() => admin.admission.state.phase === 'admitted' && admin.admission.state.administrator === true, 'creator admitted as administrator');
    await admin.admission.refresh();
    const newcomer = await w.participant({ principal: owner });
    await until(() => w.host.state.pending.size === 1, 'newcomer attested');
    Object.assign(probe, { t0: Date.now(), slow: true });
    const pass = admin.admission.refresh(['admissions']);
    await until(() => newcomer.admission.state.phase === 'admitted', 'newcomer admitted while the group read is still pending', 1_200);
    assert.ok(probe.groups.length === 1 && probe.groups[0].end === undefined, `group read still pending (${JSON.stringify(probe.groups)})`);
    await pass;
    probe.slow = false;
  } finally { await w.close(); }
});

test('paranoid mode is one op: policy mode, snapshot trust none, no other trust while on, and off restores administrators', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    assert.equal(admin.admission.state.paranoid, false);
    assert.deepEqual(await admin.admission.call('admission.paranoid'), { paranoid: false });
    const on = await admin.admission.call('admission.paranoid', true);
    assert.equal(on.paranoid, true);
    assert.match(on.note, /admitted before stay/u);
    const topic = admin.session.topic('$admission');
    assert.equal(topic.admission.mode, 'paranoid');
    assert.equal(topic.snapshotTrust, 'none');
    assert.equal(admin.admission.state.paranoid, true);
    assert.equal(admin.admission.state.snapshotTrust, 'none');
    await assert.rejects(admin.admission.call('admission.snapshotTrust', 'administrators'), { code: 'PARANOID_SNAPSHOT_TRUST' });
    await assert.rejects(admin.admission.call('admission.paranoid', 'yes'), { code: 'PARANOID_INPUT_INVALID' });
    const before = admin.session.member(admin.device.identity.publicKey);
    const off = await admin.admission.call('admission.paranoid', false);
    assert.equal(off.paranoid, false);
    assert.equal(admin.session.topic('$admission').snapshotTrust, 'administrators');
    assert.equal(admin.admission.state.paranoid, false);
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested.accountId, 'acct_owner', 'the genesis creator records its verified owner-device proof');
    const after = admin.session.member(admin.device.identity.publicKey);
    for (const role of ['reader', 'writer', 'administrator', 'publisher']) assert.equal(after[role], before[role], `${role} is preserved`);
  } finally { await w.close(); }
});

test('paranoid downgrade refuses an administrator agent and a device from another account', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    await admin.admission.call('admission.paranoid', true);
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true, managedSigner: signer });
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: device.wrapKey.publicKey, handle: 'agent' });
    await device.close();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    const guest = await w.participant({ principal: { account: { accountId: 'acct_other', email: 'other@example.test' } } });
    await until(() => [agent, guest].every(value => admin.admission.state.pending.some(entry => entry.publicKey === value.device.identity.publicKey)), 'both administrator candidates pending');
    for (const value of [agent, guest]) {
      await admin.admission.call('admission.approve', value.device.identity.publicKey, { administrator: true });
      await until(() => value.admission.state.phase === 'admitted', 'administrator admitted');
      assert.equal(value.session.isAdministrator(value.device.identity.publicKey), true);
      await assert.rejects(value.admission.call('admission.paranoid', false), error =>
        error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
      assert.equal(value.session.topic('$admission').admission.mode, 'paranoid');
      assert.equal(value.session.topic('$admission').snapshotTrust, 'none');
    }
  } finally { await w.close(); }
});

test('a sealed paranoid downgrade rolls back its self-attestation and both policy changes atomically', async () => {
  const w = await world();
  try {
    // A page created paranoid has not yet recorded its creator's own attestation.
    const admin = await w.participant({ principal: owner, genesisOptions: { paranoid: true } });
    const sealed = await admin.session.submit({ visibility: 'public', updates: [{ topic: '$seals', input: {
      action: 'sealPath', topic: '$admission', path: 'snapshotTrust', mode: 'frozen',
    } }], awaitMaterialized: true });
    assert.equal((await sealed.materialized()).outcome, 'accepted');
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested, undefined);
    await assert.rejects(admin.admission.call('admission.paranoid', false), { code: 'ADMISSION_POLICY_REJECTED' });
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested, undefined);
    assert.equal(admin.session.topic('$admission').admission.mode, 'paranoid');
    assert.equal(admin.session.topic('$admission').snapshotTrust, 'none');
  } finally { await w.close(); }
});

test('an invited account\'s new device joins at the account\'s role without the invite; removing the account ends it', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const reader = { account: { accountId: 'acct_reader', email: null } };
    const laptop = await w.participant({ principal: reader });
    await laptop.admission.call('admission.redeem', invite.fragment);
    await until(() => laptop.admission.state.phase === 'admitted', 'first device admitted by the invite');
    // The second device carries no invite (the single-use link is spent): an online member admits it as a reader.
    const phone = await w.participant({ principal: reader });
    await until(() => phone.admission.state.accountRole === 'reader' || phone.admission.state.phase === 'admitted', 'the waiting device knows its account role');
    await until(() => phone.admission.state.phase === 'admitted', 'second device admitted without the invite');
    const grant = admin.session.member(phone.device.identity.publicKey);
    assert.deepEqual([grant.reader, grant.writer, grant.administrator], [true, false, false], 'never more than the account holds');
    assert.match(phone.admission.state.fingerprint, /^[0-9a-f]{4}( [0-9a-f]{4}){3}$/u);
    // Another account gets nothing from it.
    const stranger = await w.participant({ principal: { account: { accountId: 'acct_stranger', email: null } } });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === stranger.device.identity.publicKey), 'stranger pending');
    const pendingStranger = admin.admission.state.pending.find(entry => entry.publicKey === stranger.device.identity.publicKey);
    assert.equal(pendingStranger.reason, 'account_not_authorized');
    assert.equal(pendingStranger.accountRole, null);

    // Paranoid: the new device waits for one approval, which admits it at the account's role.
    await admin.admission.call('admission.paranoid', true);
    const tablet = await w.participant({ principal: reader });
    await until(() => tablet.admission.state.phase === 'waiting-approval', 'paranoid: waiting for approval');
    await until(() => tablet.admission.state.accountRole === 'reader', 'the waiting device shows its account role');
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === tablet.device.identity.publicKey), 'admin sees the request');
    const request = admin.admission.state.pending.find(entry => entry.publicKey === tablet.device.identity.publicKey);
    assert.equal(request.accountRole, 'reader');
    assert.equal(request.fingerprint, tablet.admission.state.fingerprint, 'both screens show the same fingerprint');
    await admin.admission.call('admission.approve', tablet.device.identity.publicKey);
    await until(() => tablet.admission.state.phase === 'admitted', 'approved without a reload');
    assert.equal(admin.session.member(tablet.device.identity.publicKey).writer, false);
    // Deny: the device learns it was declined.
    const spare = await w.participant({ principal: reader });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === spare.device.identity.publicKey), 'admin sees the spare');
    await admin.admission.call('admission.remove', spare.device.identity.publicKey);
    await until(() => spare.admission.state.denied === true, 'the denied device says so');
    await admin.admission.call('admission.paranoid', false);

    // Removing every device of the account ends its role: its next device waits like a stranger's.
    const removed = await admin.admission.call('admission.removeAccount', 'acct_reader');
    assert.deepEqual([...removed.removed].sort(), [laptop, phone, tablet].map(item => item.device.identity.publicKey).sort());
    const later = await w.participant({ principal: reader });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === later.device.identity.publicKey), 'later device pending');
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === later.device.identity.publicKey).reason, 'account_not_authorized');
    assert.equal(later.admission.state.accountRole, null);
    await assert.rejects(admin.admission.call('admission.removeAccount', 'acct_owner'), { code: 'ADMISSION_SELF_REMOVAL' });
  } finally { await w.close(); }
});

test('paranoid mode keeps an attested device pending until an administrator approves it', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    await admin.admission.call('admission.paranoid', true);
    assert.equal(admin.session.admission.roster().admission.mode, 'paranoid');
    const phone = await w.participant({ principal: owner });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === phone.device.identity.publicKey), 'admin sees pending device');
    await admin.admission.refresh();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(phone.admission.state.phase, 'waiting-approval');
    assert.equal(admin.session.member(phone.device.identity.publicKey), null);
    assert.ok(admin.admission.state.notices.some(n => n.kind === 'pending' && n.publicKey === phone.device.identity.publicKey));

    await admin.admission.call('admission.approve', phone.device.identity.publicKey);
    await until(() => phone.admission.state.phase === 'admitted', 'approved device admitted');
    // Without flags an approved owner-account device receives the policy grant, administrator included.
    assert.equal(admin.session.member(phone.device.identity.publicKey).administrator, true);

    // Flags still choose narrower rights, and another account's device is never an administrator by default.
    const tablet = await w.participant({ principal: owner });
    const guest = await w.participant({ principal: { account: { accountId: 'acct_guest', email: 'guest@example.test' } } });
    await until(() => [tablet, guest].every(item => admin.admission.state.pending.some(entry => entry.publicKey === item.device.identity.publicKey)), 'admin sees both pending');
    await admin.admission.call('admission.approve', tablet.device.identity.publicKey, { administrator: false });
    await admin.admission.call('admission.approve', guest.device.identity.publicKey);
    const tabletGrant = admin.session.member(tablet.device.identity.publicKey);
    const guestGrant = admin.session.member(guest.device.identity.publicKey);
    assert.deepEqual([tabletGrant.writer, tabletGrant.administrator, guestGrant.writer, guestGrant.administrator], [true, false, true, false]);
  } finally { await w.close(); }
});

test('paranoid off is reducer-enforced: an agent and another account\'s administrator device are refused, an owner device succeeds', async () => {
  const w = await world();
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer });
    const laptop = await w.participant({ principal: owner });
    await until(() => laptop.admission.state.phase === 'admitted', 'owner device admitted');
    // The admission recorded the owner device's verified host attestation on the member.
    const recorded = agent.session.admission.roster().members.find(m => m.publicKey === laptop.device.identity.publicKey).attested;
    assert.deepEqual([recorded.accountId, recorded.subject], ['acct_owner', 'device']);

    await agent.admission.call('admission.paranoid', true);
    const guest = await w.participant({ principal: { account: { accountId: 'acct_guest', email: 'guest@example.test' } } });
    await until(() => agent.admission.state.pending.some(entry => entry.publicKey === guest.device.identity.publicKey), 'agent sees the guest');
    await agent.admission.call('admission.approve', guest.device.identity.publicKey, { administrator: true });
    await until(() => guest.admission.state.phase === 'admitted', 'guest approved');
    assert.equal(guest.session.member(guest.device.identity.publicKey).administrator, true);

    // The agent is the genesis administrator, yet its own replica rejects the downgrade.
    await assert.rejects(agent.admission.call('admission.paranoid', false), error =>
      error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
    // So does an administrator device of an account the page does not name.
    await assert.rejects(guest.admission.call('admission.paranoid', false), error =>
      error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
    // Gossiped to another replica (the test host enforces nothing itself), it is rejected there too.
    await relay(agent, laptop);
    await relay(guest, laptop);
    assert.equal(laptop.session.admission.roster().admission.mode, 'paranoid');
    assert.equal(laptop.admission.state.snapshotTrust, 'none');

    await laptop.admission.refresh();
    const off = await laptop.admission.call('admission.paranoid', false);
    assert.equal(off.paranoid, false);
    await relay(laptop, agent);
    assert.equal(agent.session.admission.roster().admission.mode, 'attested');
  } finally { await w.close(); }
});

test('the creator of a browser-first page records its own host attestation, so it can leave paranoid mode', async () => {
  const w = await world();
  try {
    const browser = await w.participant({ principal: owner });
    assert.equal(browser.created, true);
    const self = () => browser.session.admission.roster().members.find(m => m.publicKey === browser.device.identity.publicKey);
    assert.equal(self().attested, undefined, 'a genesis member carries no attestation');
    await browser.admission.call('admission.paranoid', true);
    assert.deepEqual([self().attested.accountId, self().attested.subject], ['acct_owner', 'device']);
    assert.equal((await browser.admission.call('admission.paranoid', false)).paranoid, false);
  } finally { await w.close(); }
});

test('owner-account devices admitted by attestation are administrators by default; the policy grant is configurable', async () => {
  const w = await world();
  try {
    const creator = await w.participant({ principal: owner });
    const laptop = await w.participant({ principal: owner });
    await until(() => laptop.admission.state.phase === 'admitted', 'laptop admitted');
    assert.equal(laptop.session.member(laptop.device.identity.publicKey).administrator, true);
    assert.equal(laptop.admission.state.administrator, true);

    // The attested administrator administers the page from its own device.
    await laptop.admission.call('admission.ownerGrant', 'writer');
    await until(() => creator.session.admission.roster().admission.grant.administrator === false, 'creator sees the narrowed grant');
    assert.deepEqual(laptop.session.admission.roster().admission.grant, { reader: true, writer: true, administrator: false, publisher: false });
    await assert.rejects(laptop.admission.call('admission.ownerGrant', 'owner'), { code: 'ADMISSION_GRANT_INVALID' });

    const phone = await w.participant({ principal: owner });
    await until(() => phone.admission.state.phase === 'admitted', 'phone admitted');
    await until(() => creator.session.member(phone.device.identity.publicKey) !== null, 'creator sees phone');
    const grant = creator.session.member(phone.device.identity.publicKey);
    assert.deepEqual([grant.reader, grant.writer, grant.administrator], [true, true, false]);
  } finally { await w.close(); }
});

test('the host cannot admit: it has no membership key, and its attestation of another account is never auto-admitted', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const intruder = await createSigningIdentity();
    // Even if the host signs an `$admission` op with its own key, the deterministic `$admission`
    // reducer rejects non-administrator authors.
    const forged = await signOperationCore({
      version: 1,
      logId: hexToBytes(admin.session.applicationId),
      author: hexToBytes(w.host.host.publicKey),
      authorTimestampMs: BigInt(Date.now() + 1000),
      operationId: 'forged-host-admit',
      nonce: crypto.getRandomValues(new Uint8Array(16)),
      visibility: 'public',
      updates: [{
        topic: '$admission',
        input: {
          action: 'setMember',
          member: { publicKey: intruder.publicKey, wrapKey: 'ab'.repeat(32), reader: true, writer: true, administrator: true, publisher: false },
        },
      }],
    }, w.host.host.privateKey);
    const forgedRaw = encodeSignedOperation(forged), forgedId = await httpSyncFactId('control', forgedRaw);
    const endpoint = w.host.client(owner).syncEndpoint, ids = new FactIdSet();
    ids.add(forgedId);
    await createHttpSyncClient(endpoint.baseUrl, { fetch: endpoint.fetch }).reconcile('control', {
      ids, getFacts: async () => [{ id: forgedId, bytes: forgedRaw }], onReceive: async () => [],
    });
    assert.equal(keyedMapGet(w.host.state.control.permissions.members, intruder.publicKey), undefined);

    // A host-signed attestation without the owner account stays pending in attested mode.
    await w.host.forge({ subject: 'device', accountId: 'acct_stranger', email: 'stranger@example.test', publicKey: intruder.publicKey, wrapKey: 'cd'.repeat(32), label: 'stranger' });
    await admin.admission.refresh();
    assert.equal(admin.session.member(intruder.publicKey), null);
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === intruder.publicKey)?.reason, 'account_not_authorized');

    // Strict mode: not even an owner-account attestation admits without approval.
    await admin.admission.call('admission.paranoid', true);
    const other = await createSigningIdentity();
    await w.host.forge({ subject: 'device', accountId: 'acct_owner', email: await w.host.emailDigest('owner@example.test'), publicKey: other.publicKey, wrapKey: 'ef'.repeat(32), label: 'owner?' });
    await admin.admission.refresh();
    assert.equal(admin.session.member(other.publicKey), null);
  } finally { await w.close(); }
});

test('invites: email, single-use and public links admit with their role through the same attestation path', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const emailInvite = await admin.admission.call('admission.invite', { binding: { kind: 'email', email: 'Friend@Example.test' }, role: 'reader' });
    const openInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    assert.equal(emailInvite.binding.email, 'friend@example.test', 'the inviter sees the address it typed');
    assert.ok(!JSON.stringify(admin.session.admission.roster()).toLowerCase().includes('friend@example.test'), 'the on-log binding holds only an HMAC of the email');
    assert.match(admin.session.admission.roster().admission.invites[0].binding.email, /^i1:[0-9a-f]{64}$/u);
    const publicInvite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 1 } });
    assert.equal(publicInvite.role, 'reader');
    assert.ok(!JSON.stringify(admin.session.admission.roster()).includes(openInvite.fragment.split('.')[1]), 'state holds only the secret digest');

    const friend = await w.participant({ principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } } });
    await friend.admission.call('admission.redeem', `#${emailInvite.fragment}`);
    await until(() => friend.admission.state.phase === 'admitted', 'email invitee admitted');
    await until(() => admin.session.member(friend.device.identity.publicKey) !== null, 'admin sees the email admission');
    const friendGrant = admin.session.member(friend.device.identity.publicKey);
    assert.deepEqual([friendGrant.reader, friendGrant.writer, friendGrant.administrator], [true, false, false]);

    const mallory = await w.participant({ principal: { account: { accountId: 'acct_mallory', email: 'mallory@example.test' } } });
    await mallory.admission.call('admission.redeem', emailInvite.fragment);
    assert.equal(mallory.admission.state.error, 'invite_email_mismatch');

    const a = await w.participant({ principal: { account: { accountId: 'acct_a', email: null } } });
    await a.admission.call('admission.redeem', openInvite.fragment);
    await until(() => a.admission.state.phase === 'admitted', 'open invitee admitted');
    await until(() => admin.session.member(a.device.identity.publicKey) !== null, 'admin sees the open admission');
    assert.equal(admin.session.member(a.device.identity.publicKey).writer, true);

    const b = await w.participant({ principal: { account: { accountId: 'acct_b', email: null } } });
    await b.admission.call('admission.redeem', openInvite.fragment);
    assert.equal(b.admission.state.error, 'invite_redeemed');

    // A misbehaving host's second redemption of a single-use invite is never auto-admitted.
    await w.host.forge({ subject: 'device', accountId: 'acct_b', email: null, publicKey: b.device.identity.publicKey, wrapKey: b.wrapKey.publicKey, label: 'double', inviteId: openInvite.inviteId });
    await admin.admission.refresh();
    assert.equal(admin.session.member(b.device.identity.publicKey), null);
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === b.device.identity.publicKey)?.reason, 'invite_exhausted');
    assert.equal(admin.admission.state.invites.find(item => item.inviteId === openInvite.inviteId).redemptions, 1);

    const p1 = await w.participant({ principal: { account: { accountId: 'acct_p1', email: null } } });
    await p1.admission.call('admission.redeem', publicInvite.fragment);
    await until(() => p1.admission.state.phase === 'admitted', 'public invitee admitted');

    const p2 = await w.participant({ principal: { account: { accountId: 'acct_p2', email: null } } });
    await p2.admission.call('admission.redeem', publicInvite.fragment);
    assert.equal(p2.admission.state.error, 'invite_exhausted');

    await admin.admission.call('admission.revokeInvite', emailInvite.inviteId);
    const late = await w.participant({ principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } } });
    await late.admission.call('admission.redeem', emailInvite.fragment);
    assert.equal(late.admission.state.error, 'invite_revoked');
    await assert.rejects(friend.admission.call('admission.invite', { binding: { kind: 'open' } }), { code: 'ADMINISTRATOR_REQUIRED' });
  } finally { await w.close(); }
});

test('an unclaimed page pins the intended owner email and admits that account’s browser', async () => {
  const w = await world({ owner: { accountId: 'pending:abcdefghijkl', email: 'owner@example.test' } });
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer });
    assert.ok(agent.session.admission.roster().admission.accounts.includes(`email:${await w.host.emailDigest('owner@example.test')}`));
    const browser = await w.participant({ principal: { account: { accountId: 'acct_new_owner', email: 'owner@example.test' } } });
    await until(() => browser.admission.state.phase === 'admitted', 'owner by email admitted');
    // Matched only by its email digest, the owner device adds its account id on entering paranoid
    // mode, so it stays an owner device the reducer lets turn it off.
    await browser.admission.call('admission.paranoid', true);
    assert.ok(browser.session.admission.roster().admission.accounts.includes('acct_new_owner'));
    assert.equal((await browser.admission.call('admission.paranoid', false)).paranoid, false);
  } finally { await w.close(); }
});

test('createPageGenesis supports pluggable multisig and open authority modes without host attestation', async () => {
  const { createPageGenesis } = await import('../../session/admission.mjs');
  const creator = await createSigningIdentity();
  const peer2 = await createSigningIdentity();
  const wrap = await (await import('@chronolog/peer-session')).createWrapKeyPair();

  const ms = await createPageGenesis({
    identity: creator,
    wrapKey: wrap.publicKey,
    authority: { mode: 'multisig', signers: [peer2.publicKey], threshold: 2 },
  });
  assert.equal(ms.genesis.privateLog, true);
  assert.equal(ms.genesis.initialTopics.$reducers.topics.$admission.export, 'multisigAdmission');
  assert.equal(ms.genesis.initialTopics.$admission.threshold, 2);
  assert.deepEqual(ms.genesis.initialTopics.$admission.signers, [creator.publicKey, peer2.publicKey]);

  const open = await createPageGenesis({
    identity: creator,
    wrapKey: wrap.publicKey,
    authority: { mode: 'open' },
  });
  assert.equal(open.genesis.privateLog, false);
  assert.equal(open.genesis.initialTopics.$reducers.topics.$admission.export, 'openAdmission');
  assert.equal(open.genesis.initialTopics.$admission.openWrite, true);
  assert.equal(open.genesis.initialTopics.$admission.admission, null);
});

test('admission surfaces a rejected notice when a pending attestation fails host-key verification', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const rogue = await createSigningIdentity();
    const rogueAtt = await (await import('@chronolog/authority')).signHostAttestationV2({
      subject: 'device',
      pageId: 'test',
      logId: admin.session.logId,
      accountId: 'acct_owner',
      email: 'owner@example.test',
      publicKey: rogue.publicKey,
      wrapKey: 'ab'.repeat(32),
      label: 'Bad-host device',
      inviteId: null,
      issuedAt: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      nonce: '00'.repeat(32),
    }, rogue);
    const { authorityRecord } = await import('../../contract/authority.mjs');
    const { encodeRecord } = await import('@chronolog/authority');
    w.host.state.pending.set(rogue.publicKey, authorityRecord(encodeRecord(rogueAtt)));
    await admin.admission.refresh();
    assert.ok(
      admin.admission.state.notices.some(n => n.kind === 'rejected' && n.publicKey === rogue.publicKey && n.reason === 'attestation_signature_invalid'),
      'rejected notice must surface host-key signature mismatch',
    );
  } finally { await w.close(); }
});

test('an agent admitted while two administrator devices are online unseals its epoch key and can write', async () => {
  const w = await world();
  try {
    const first = await w.participant({ principal: owner });
    const second = await w.participant({ principal: owner });
    await until(() => second.admission.state.phase === 'admitted', 'second admitted');
    const note = await first.session.command('say', 'before the agent', { operationId: 'two-admins-1' });
    await note.materialized();

    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    // Both administrators race to admit (and heal lockboxes for) the agent.
    await Promise.all([first.admission.refresh(), second.admission.refresh(), agent.admission.refresh()]);
    await until(() => agent.admission.state.phase === 'admitted', 'agent admitted');
    await Promise.all([first.admission.refresh(), second.admission.refresh(), agent.admission.refresh()]);
    await until(() => agent.session.status.keyState === 'ready', `agent unsealed its epoch key (keyState ${agent.session.status.keyState})`, 10_000);
    assert.equal(agent.session.status.canAuthorData, true);
    await relay(first, agent);
    assert.deepEqual(await messages(agent), ['before the agent']);
  } finally { await w.close(); }
});

test('a member without a PQ wrap key can open the lockbox sealed for it in an X-Wing epoch', async () => {
  // Chronolog serializes X25519 lockboxes without `suite`; the $keys reducer must not label such a
  // box with the epoch's (X-Wing) suite, or no device can ever open it (keyState 'pending-unseal').
  const chronolog = await import('@chronolog/peer-session');
  const w = await world();
  try {
    const first = await w.participant({ principal: owner, pq: true });
    // A PQ-capable second device is admitted first, so the epoch's lockboxes (and suite) are X-Wing.
    const second = await w.participant({ principal: owner, pq: true });
    await until(() => second.admission.state.phase === 'admitted' && second.session.status.keyState === 'ready', 'PQ device admitted');
    const epoch = first.session.currentEpoch();
    const member = await openApplicationDevice({ store: new MemoryStore(), create: true });
    await first.session.admitMember({ publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey,
      label: 'classical-only member', subject: 'agent', reader: true, writer: true, administrator: false });
    const keys = first.session.keysState();
    const entry = keys.epochs?.[String(epoch)] ?? Object.values(keys.groups ?? {})[0]?.epochs?.[String(epoch)];
    assert.ok(entry, `epoch ${epoch} in keysState: ${JSON.stringify(Object.keys(keys))}`);
    const box = keyedMapGet(entry.boxes, member.identity.publicKey);
    assert.ok(box, 'a lockbox was sealed for the member');
    const opened = await chronolog.hpkeOpenEpochKey(member.wrapKey.privateKey, member.wrapKey.publicKey, box, first.session.logId, epoch, member.pqWrapKey?.secretKey)
      .catch(error => error);
    assert.ok(opened instanceof Uint8Array, `the member opens its lockbox (epoch suite ${entry.suite ?? 'x25519'}, box suite ${box.suite ?? 'x25519'}, encapsulated key ${box.encapsulatedKey.length / 2} bytes): ${opened?.message ?? ''}`);
    if (typeof chronolog.epochKeyCommitmentV2 === 'function') assert.equal(chronolog.epochKeyCommitmentV2(opened), entry.keyCommitment);
    await member.close();
  } finally { await w.close(); }
});

test('a classical X25519 lockbox granted into an X-Wing epoch (grantBoxes, as backfill does) still opens', async () => {
  // Every lockbox names its suite: a classical box granted into an X-Wing epoch keeps its own
  // suite (never relabeled from the epoch) and opens, as long as the group's minSuite allows it.
  const chronolog = await import('@chronolog/peer-session');
  const w = await world();
  try {
    const first = await w.participant({ principal: owner, pq: true });
    const second = await w.participant({ principal: owner, pq: true });
    await until(() => second.admission.state.phase === 'admitted' && second.session.status.keyState === 'ready', 'PQ device admitted');
    const epoch = first.session.currentEpoch(), logId = first.session.logId;
    const ownBox = keyedMapGet(first.session.keysState().groups.default.epochs[String(epoch)].boxes, first.device.identity.publicKey);
    const epochKey = await chronolog.hpkeOpenEpochKey(first.device.wrapKey.privateKey, first.device.wrapKey.publicKey, ownBox, logId, epoch, first.device.pqWrapKey?.secretKey);
    const member = await openApplicationDevice({ store: new MemoryStore(), create: true });
    await first.session.admitMember({ publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey,
      label: 'classical-only member', subject: 'agent', reader: true, writer: true, administrator: false });
    const classical = await chronolog.hpkeSealEpochKey(member.wrapKey.publicKey, epochKey, logId, epoch);
    await first.session.submit({ awaitMaterialized: true, updates: [{ topic: '$keys',
      input: { action: 'grantGroupBoxes', member: member.identity.publicKey, epochBoxes: { [String(epoch)]: classical }, replace: true } }] });
    const entry = first.session.keysState().groups.default.epochs[String(epoch)];
    const box = keyedMapGet(entry.boxes, member.identity.publicKey);
    const opened = await chronolog.hpkeOpenEpochKey(member.wrapKey.privateKey, member.wrapKey.publicKey, box, logId, epoch, member.pqWrapKey?.secretKey)
      .catch(error => error);
    assert.ok(opened instanceof Uint8Array, `the member opens its granted lockbox (epoch suite ${entry.suite ?? 'x25519'}, stored box suite ${box.suite ?? 'x25519'}, encapsulated key ${box.encapsulatedKey.length / 2} bytes): ${opened?.message ?? ''}`);
    await member.close();
  } finally { await w.close(); }
});

import { signalRules } from '../../session/admission.mjs';

test('an offline administrator\u2019s policy change merges field by field and never drops a concurrent removal or revocation', async () => {
  const w = await world();
  try {
    const offline = { value: false };
    const a = await w.participant({ principal: owner });
    const b = await w.participant({ principal: owner, offline });
    const x = await w.participant({ principal: owner });
    await until(() => b.admission.state.phase === 'admitted' && x.admission.state.phase === 'admitted', 'b and x admitted');
    const invite = await a.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    await b.admission.refresh();
    await until(() => b.session.admission.roster().admission.invites.some(i => i.inviteId === invite.inviteId), 'b sees the invite');
    offline.value = true;
    const victim = x.device.identity.publicKey;
    await a.admission.call('admission.remove', victim);
    await a.admission.call('admission.revokeInvite', invite.inviteId);
    // b acts later, from a stale view, while offline.
    await new Promise(resolve => setTimeout(resolve, 5));
    await b.admission.call('admission.paranoid', true);
    assert.equal(b.session.admission.roster().admission.mode, 'paranoid', 'accepted locally while offline');
    offline.value = false;
    await b.admission.refresh();
    await a.admission.refresh();
    for (const p of [a, b]) {
      await until(async () => { await p.admission.refresh(); return p.session.member(victim) === null; }, 'removal converged');
      const policy = p.session.admission.roster().admission;
      assert.ok(policy.removed.includes(victim), 'the removal survives the merge');
      assert.equal(policy.invites.find(i => i.inviteId === invite.inviteId).revoked, true, 'the revocation survives the merge');
      assert.equal(policy.mode, 'paranoid', 'the offline mode change merges as one field');
    }
    const host = w.host.state.control.permissions.admission;
    assert.ok(host.removed.includes(victim));
    assert.equal(host.invites.find(i => i.inviteId === invite.inviteId).revoked, true);
  } finally { await w.close(); }
});

test('with only a writer online, an attested owner device and an attested agent are admitted automatically', async () => {
  const w = await world();
  try {
    const creator = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const writer = await w.participant({ principal: owner });
    await until(() => writer.admission.state.phase === 'admitted', 'writer admitted by the creator');
    assert.equal(creator.session.member(writer.device.identity.publicKey).administrator, false);
    await creator.close();
    const phone = await w.participant({ principal: owner });
    await until(async () => { await writer.admission.refresh(); return phone.admission.state.phase === 'admitted'; }, 'the writer admits the attested phone');
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(async () => { await writer.admission.refresh(); return agent.admission.state.phase === 'admitted'; }, 'the writer admits the attested agent');
    assert.equal(writer.session.member(signer.publicKey).subject, 'agent', 'the member carries the attested subject');
    const record = writer.session.member(signer.publicKey);
    assert.deepEqual([record.writer, record.administrator, record.publisher], [true, false, true]);
    await agent.session.command('say', 'agent can write');
  } finally { await w.close(); }
});

for (const online of ['admin', 'writer']) {
  test(`an invitee presenting the link while its first sign-in is in flight is admitted (${online} online)`, async () => {
    const w = await world();
    try {
      const admin = await w.participant({ principal: owner });
      const invite = await admin.admission.call('admission.invite', { binding: { kind: 'email', email: 'friend@example.test' }, role: 'writer' });
      let member = admin;
      if (online === 'writer') {
        const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
        await helper.admission.call('admission.redeem', (await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' })).fragment);
        await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted');
        await admin.close();
        member = helper;
      }
      // The boot pass is still attesting without the invite when the page presents it.
      let inFlight;
      const started = new Promise(resolve => { inFlight = resolve; });
      const friend = await w.participant({
        principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } },
        wrapPeers: peers => ({ ...peers, async enroll(proof, presented) {
          if (!presented) { inFlight(); await new Promise(resolve => setTimeout(resolve, 150)); }
          return peers.enroll(proof, presented);
        } }),
      });
      await started;
      await friend.admission.call('admission.redeem', invite.fragment);
      await until(async () => { await member.admission.refresh(); return friend.admission.state.phase === 'admitted'; }, 'invitee admitted', 10_000);
      assert.equal(member.session.member(friend.device.identity.publicKey).writer, true);
    } finally { await w.close(); }
  });
}

test('default signal policy: only writers publish, readers and strangers cannot, agent streams are agent-only', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    assert.equal(admin.admission.state.signalPolicy, 'writers');
    assert.deepEqual(admin.session.topic('$admission').signals.rules, signalRules('writers'), 'genesis stores the fixed role rules');
    const readerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const writerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    const reader = await w.participant({ principal: { account: { accountId: 'acct_reader', email: null } } });
    const writer = await w.participant({ principal: { account: { accountId: 'acct_writer', email: null } } });
    await reader.admission.call('admission.redeem', readerInvite.fragment);
    await writer.admission.call('admission.redeem', writerInvite.fragment);
    await until(() => reader.admission.state.phase === 'admitted' && writer.admission.state.phase === 'admitted', 'both admitted');
    // Role rules hold for a new writer at once: no administrator rewrites the policy.
    await writer.session.signals.send('presence', { here: true });
    await assert.rejects(reader.session.signals.send('presence', { here: true }), /SIGNAL_UNAUTHORIZED/u);
    const stranger = await w.participant({ principal: { account: { accountId: 'acct_stranger', email: null } } });
    await assert.rejects(stranger.session.signals.send('presence', { spoof: true }), /SIGNAL_UNAUTHORIZED/u);
    // The protocol, not the client, keeps agent topics agent-only; viewers may still ping agents.
    await assert.rejects(writer.session.signals.send('agent/stream', { text: 'spoof' }), /SIGNAL_UNAUTHORIZED/u, 'a human writer cannot pose as an agent stream');
    await assert.rejects(admin.session.signals.send('agent/stream', { text: 'spoof' }), /SIGNAL_UNAUTHORIZED/u, 'administrators are not agents');
    await writer.session.signals.send('agent/presence/ping', { atMs: Date.now() });
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(async () => { await admin.admission.refresh(); return agent.admission.state.phase === 'admitted'; }, 'agent admitted');
    await agent.session.signals.send('agent/stream', { text: 'hello' });
    // An owner can switch presets; the CLI calls the same action.
    await admin.admission.call('admission.signalPolicy', 'readers');
    await until(async () => { await reader.admission.refresh(); return reader.admission.state.signalPolicy === 'readers'; }, 'reader sees the readers preset');
    await reader.session.signals.send('presence', { here: true });
    await assert.rejects(reader.session.signals.send('agent/stream', { text: 'spoof' }), /SIGNAL_UNAUTHORIZED/u);
    assert.deepEqual(signalRules('open').at(-1).authors, ['*']);
  } finally { await w.close(); }
});

test('invite expiry is on the log: the kernel rejects a non-administrator admission at or after expiresAtMs', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 5 }, role: 'writer', expiresInMs: 60_000 });
    const onLog = admin.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId);
    assert.equal(onLog.expiresAtMs, invite.expiresAtMs, 'admission.invite sends the expiry to the log');
    const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
    await helper.admission.call('admission.redeem', invite.fragment);
    await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted before expiry');
    // An attestation the host would no longer issue: the kernel refuses it by the op's author time.
    const extra = await createSigningIdentity(), extraWrap = await createWrapKeyPair();
    const attestation = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_late', email: null, publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, label: 'Late',
      inviteId: invite.inviteId, expiresAtMs: invite.expiresAtMs + 3_600_000,
    })).attestation));
    const member = { publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, subject: 'device', reader: true, writer: true, administrator: false, publisher: false };
    const late = await helper.session.submit({ visibility: 'public', awaitMaterialized: true, authorTimestampMs: BigInt(invite.expiresAtMs),
      updates: [{ topic: '$admission', input: { action: 'setMember', member, attestation } }] });
    assert.equal((await late.inspect()).materialized.rejectionCode, 'invite_expired');
  } finally { await w.close(); }
});

test('the kernel caps invite admissions and requires the attested subject', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    assert.equal(admin.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId).maxUses, 1, 'an open invite admits one member');
    const helperInvite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 5 }, role: 'writer' });
    assert.equal(admin.session.admission.roster().admission.invites.find(i => i.inviteId === helperInvite.inviteId).maxUses, 5);
    const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
    await helper.admission.call('admission.redeem', helperInvite.fragment);
    await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted');
    const first = await w.participant({ principal: { account: { accountId: 'acct_first', email: null } } });
    await first.admission.call('admission.redeem', invite.fragment);
    await until(() => first.admission.state.phase === 'admitted', 'first invitee admitted');
    await until(async () => { await helper.admission.refresh(); return helper.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId).uses === 1; }, 'the use is counted');
    // A second key past the cap: the host would refuse it; forge its attestation to reach the kernel.
    const extra = await createSigningIdentity(), extraWrap = await createWrapKeyPair();
    const forged = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_other', email: null, publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, label: 'Other', inviteId: invite.inviteId,
    })).attestation));
    const member = { publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, subject: 'device', reader: true, writer: true, administrator: false, publisher: false };
    const outcomeOf = async input => (await (await helper.session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input }] })).inspect()).materialized;
    assert.equal((await outcomeOf({ action: 'setMember', member, attestation: forged })).rejectionCode, 'invite_exhausted');
    // An attested device admitted as an agent (or any other subject) is refused.
    const phone = await createSigningIdentity(), phoneWrap = await createWrapKeyPair();
    const phoneAtt = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_nobody', email: null, publicKey: phone.publicKey, wrapKey: phoneWrap.publicKey, label: 'Phone',
    })).attestation));
    const asAgent = { publicKey: phone.publicKey, wrapKey: phoneWrap.publicKey, subject: 'agent', reader: true, writer: true, administrator: false, publisher: true };
    assert.equal((await outcomeOf({ action: 'setMember', member: asAgent, attestation: phoneAtt })).rejectionCode, 'attestation_subject_mismatch');
  } finally { await w.close(); }
});

import { createWrapKeyPair, hpkeOpenEpochKey, importWrapPrivateKey } from '@chronolog/peer-session';
import { hostedMcpExtensions } from '../../docs/tutorial/shared/helpers/hosted-mcp.mjs';

test('hosted MCP: the assistant keeps reading after a rotation; disconnecting removes it and rotates the key', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const grantWrap = await createWrapKeyPair(); // the OAuth grant's X25519 key pair
    const hosted = hostedMcpExtensions({ session: admin.session, admission: admin.admission });
    const { publicKey } = await hosted.call('hosted.seal', [{ wrapPublicKey: grantWrap.publicKey, aad: 'test', handle: 'helper' }]);
    const record = admin.session.member(publicKey);
    assert.equal(record.wrapKey, grantWrap.publicKey, 'the hosted identity is sealed to the grant key');
    assert.equal(record.subject, 'agent');
    const opens = async epoch => {
      const box = keyedMapGet(admin.session.topic('$keys').groups.default.epochs[String(epoch)]?.boxes, publicKey);
      if (!box) return null;
      return bytesToHex(await hpkeOpenEpochKey(await importWrapPrivateKey(grantWrap.privateKey), grantWrap.publicKey, box, admin.session.logId, epoch));
    };
    const keyOf = epoch => bytesToHex(new Map(admin.session.exportEpochKeys()).get(epoch));
    // Another member leaves: the rotation reseals the new epoch to the hosted identity too.
    const other = await w.participant({ principal: owner });
    await until(() => other.admission.state.phase === 'admitted', 'other admitted');
    await admin.admission.call('admission.remove', other.device.identity.publicKey);
    const rotated = admin.session.currentEpoch();
    assert.ok(rotated > 0);
    assert.equal(await opens(rotated), keyOf(rotated), 'the connected assistant opens the rotated key with its grant key');
    // Disconnect: signed removal plus rotation; the next epoch has no box for it.
    await hosted.call('hosted.remove', [{ publicKey }]);
    assert.equal(admin.session.member(publicKey), null);
    assert.ok(admin.session.admission.roster().admission.removed.includes(publicKey));
    const after = admin.session.currentEpoch();
    assert.ok(after > rotated, 'disconnecting rotates the page key');
    assert.equal(await opens(after), null, 'a disconnected assistant cannot open later keys');
  } finally { await w.close(); }
});

test('snapshot trust: genesis option, admission state, and an administrator-only change', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, genesisOptions: { snapshotTrust: 'administrators' } });
    assert.equal(admin.session.topic('$admission').snapshotTrust, 'administrators', 'genesis pins the mode in $admission');
    assert.equal(admin.admission.state.snapshotTrust, 'administrators');
    assert.deepEqual(await admin.admission.call('admission.snapshotTrust'), { snapshotTrust: 'administrators' }, 'no value prints the mode');
    assert.deepEqual(await admin.admission.call('admission.snapshotTrust', 'none'), { snapshotTrust: 'none' });
    assert.equal(admin.admission.state.snapshotTrust, 'none');
    await assert.rejects(admin.admission.call('admission.snapshotTrust', 'everyone'), { code: 'SNAPSHOT_TRUST_INVALID' });
    // A writer cannot change whose snapshots others trust.
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    const writer = await w.participant({ principal: { account: { accountId: 'acct_writer', email: null } } });
    await writer.admission.call('admission.redeem', invite.fragment);
    await until(() => writer.admission.state.phase === 'admitted', 'writer admitted');
    await until(async () => { await writer.admission.refresh(); return writer.admission.state.snapshotTrust === 'none'; }, 'writer sees the mode');
    await assert.rejects(writer.admission.call('admission.snapshotTrust', 'administrators'));
    assert.equal(writer.admission.state.snapshotTrust, 'none');
    await assert.rejects(createPageGenesisWith({ snapshotTrust: 'all' }), { code: 'SNAPSHOT_TRUST_INVALID' });
  } finally { await w.close(); }
});

async function createPageGenesisWith(options) {
  const { createPageGenesis } = await import('../../session/admission.mjs');
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  return createPageGenesis({ identity: await createSigningIdentity(), wrapKey: (await createWrapKeyPair()).publicKey, ...options });
}

test('snapshot trust is pinned for open and multisig authority modes too, defaults to administrators, and paranoid pins none', async () => {
  const open = await createPageGenesisWith({ authority: { mode: 'open' }, snapshotTrust: 'administrators' });
  assert.equal(open.genesis.initialTopics.$admission.snapshotTrust, 'administrators');
  assert.equal(open.genesis.initialTopics.$admission.openWrite, true, 'the authority state is kept');
  const multisig = await createPageGenesisWith({ authority: { mode: 'multisig', threshold: 1 }, snapshotTrust: 'none' });
  assert.equal(multisig.genesis.initialTopics.$admission.snapshotTrust, 'none');
  const attested = await createPageGenesisWith({ hostKey: 'f'.repeat(64) });
  assert.equal(attested.genesis.initialTopics.$admission.snapshotTrust, 'administrators', 'new pages trust administrators\' checkpoints');
  const verify = await createPageGenesisWith({ hostKey: 'f'.repeat(64), snapshotTrust: 'verify' });
  assert.equal(verify.genesis.initialTopics.$admission.snapshotTrust, 'verify');
  const paranoid = await createPageGenesisWith({ hostKey: 'f'.repeat(64), paranoid: true });
  assert.equal(paranoid.genesis.initialTopics.$admission.snapshotTrust, 'none', 'paranoid trusts no snapshot');
  assert.equal(paranoid.genesis.initialTopics.$admission.admission.mode, 'paranoid');
  await assert.rejects(createPageGenesisWith({ hostKey: 'f'.repeat(64), paranoid: true, snapshotTrust: 'administrators' }), { code: 'GENESIS_INPUT_INVALID' });
  await assert.rejects(createPageGenesisWith({ hostKey: 'f'.repeat(64), paranoid: true, fuel: 'trusted' }), { code: 'GENESIS_INPUT_INVALID' });
});

test('a forged snapshot bundle a member sealed is rejected by a fresh device in verify mode, with one notice naming the sealer', async () => {
  const { encodeSnapshotBundle, openSnapshotBundle, snapshotCoverage } = await import('@chronolog/peer-session/testing');
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, genesisOptions: { snapshotTrust: 'verify' } });
    const writerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    // The writer's forged ops must never reach anyone through the host, so it can go offline.
    const writerOffline = { value: false };
    const writer = await w.participant({ principal: { account: { accountId: 'acct_writer', email: null } }, offline: writerOffline });
    await writer.admission.call('admission.redeem', writerInvite.fragment);
    await until(() => writer.admission.state.phase === 'admitted' && writer.session.status.canAuthorData !== false, 'writer admitted');
    const readerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const freshOffline = { value: false };
    const fresh = await w.participant({ principal: { account: { accountId: 'acct_fresh', email: null } }, offline: freshOffline });
    await fresh.admission.call('admission.redeem', readerInvite.fragment);
    await until(() => fresh.admission.state.phase === 'admitted' && fresh.session.status.keyState === 'ready', 'fresh device admitted with keys');
    const sealer = writer.device.identity.publicKey;
    const { logId } = writer.session;
    const key = epoch => writer.session.epochKey(epoch) ?? undefined;
    assert.equal(fresh.session.genesis.initialTopics.$admission.snapshotTrust, 'verify', 'verify, set at genesis');
    // A bundle is adopted only when it covers everything the fresh device holds, and the replay
    // verdict must come from the covered facts alone. A fresh device left online keeps synchronizing
    // with the host in the background, and under load a late control op (an admin's member duties)
    // can land between the forge and the import (bundle refused) or during the replay. Cut both off the
    // host and let replies already in flight land; from here on nothing reaches the fresh device
    // except what this test hands it.
    writerOffline.value = true;
    freshOffline.value = true;
    await until(() => !writerOffline.inFlight && !freshOffline.inFlight, 'host replies in flight landed');
    await new Promise(resolve => setTimeout(resolve, 0));
    await fresh.session.retryMaterialization();
    await relay(fresh, writer);
    // What the bundle claims to cover: the writer's history at this point.
    for (const text of ['one', 'two']) await (await writer.session.command('say', text)).materialized();
    const covered = await openSnapshotBundle(await writer.session.exportMaterializedSnapshot(), logId, true, key);
    const coveredFacts = await writer.session.exportFacts();
    // The state it actually carries: the writer's state after messages nobody else ever receives.
    const forgedTexts = ['forged-1', 'forged-2'];
    for (const text of forgedTexts) await (await writer.session.command('say', text)).materialized();
    const carried = await openSnapshotBundle(await writer.session.exportMaterializedSnapshot(), logId, true, key);
    const forged = await encodeSnapshotBundle({
      logId,
      cache: { ...carried.cache, frontierOpIds: covered.header.ops.ids, frontierMaxTimestampMs: covered.cache.frontierMaxTimestampMs },
      casNodes: carried.casNodes,
      partitions: carried.header.partitions,
      envelopes: snapshotCoverage(covered.header.envelopes.ids),
      evidence: [],
      sealer: writer.device.identity,
      encryption: { epoch: carried.header.epoch, key: key(carried.header.epoch) },
    });
    const adopted = await fresh.session.importMaterializedSnapshot(forged);
    assert.equal(adopted, true, 'adopted provisionally');
    assert.equal(fresh.session.snapshotTrusted, false, 'a writer bundle is never trusted without replay');
    // The covered ops arrive; the background replay disproves the bundle.
    await fresh.session.mergeFacts(coveredFacts);
    await fresh.session.settleProvisionalSnapshot().catch(() => {});
    await until(() => (fresh.session.status.snapshotRejections ?? []).length === 1, 'the replay disproves the bundle');
    const [rejection] = fresh.session.status.snapshotRejections;
    assert.equal(rejection.sealer, sealer);
    assert.equal(rejection.reason, 'replay_mismatch');
    await until(() => fresh.admission.state.notices.some(n => n.kind === 'snapshot-rejected'), 'the notice is shown');
    const notices = fresh.admission.state.notices.filter(n => n.kind === 'snapshot-rejected');
    assert.equal(notices.length, 1, 'one notice per rejected bundle, however often the status repeats it');
    assert.equal(notices[0].publicKey, sealer);
    assert.equal(notices[0].trusted, false);
    assert.match(notices[0].id, /^snapshot-/u, 'a stable id, so a dismissed notice stays dismissed after reload');
    assert.deepEqual((await messages(fresh)).filter(text => forgedTexts.includes(text)), [], 'the forged state is gone');
    assert.equal(await fresh.session.importMaterializedSnapshot(forged), false, 'never adopted again');
    fresh.session.setConnectedPeers(1); fresh.session.setConnectedPeers(0);
    assert.equal(fresh.admission.state.notices.filter(n => n.kind === 'snapshot-rejected').length, 1);
  } finally { await w.close(); }
});

test('a multi-member genesis names no creator: keyed $admission.members order is canonical, not authorship', async () => {
  const host = await createAdmissionHost({});
  const devices = [];
  for (let i = 0; i < 6; i++) devices.push(await openApplicationDevice({ store: new MemoryStore(), create: true }));
  devices.sort((a, b) => a.identity.publicKey < b.identity.publicKey ? -1 : 1);
  // The creator sorts last, so the genesis map's first key is the other member.
  const creator = devices.at(-1), other = devices[0];
  const member = d => ({ publicKey: d.identity.publicKey, wrapKey: d.wrapKey.publicKey, reader: true, writer: true });
  const created = await createLogGenesis({ creator: { ...member(creator), administrator: true, publisher: true }, members: [member(other)], privateLog: false, imports, topics });
  assert.equal(Object.keys(created.genesis.initialTopics.$admission.members)[0], other.identity.publicKey);
  const session = await createApplicationSession({ device: creator, definition, genesis: created.genesisBytes, casNodes: created.casNodes });
  const admission = createAdmission(session, { peers: host.client(owner), wrapKey: creator.wrapKey, store: creator.store, memberIntervalMs: 50 });
  try {
    await until(() => admission.state?.members?.length === 2, 'roster snapshot');
    const byKey = new Map(admission.state.members.map(m => [m.publicKey, m]));
    assert.notEqual(byKey.get(other.identity.publicKey).via, 'creator');
    assert.notEqual(byKey.get(other.identity.publicKey).subject, 'creator');
    assert.equal(admission.state.members.some(m => m.via === 'creator'), false);
  } finally { admission.close(); await session.close(); }
});

test("fuel: 'trusted' opts a page in: std control unmetered, the page's own reducers allowlisted", async () => {
  const created = await createPageGenesisWith({ hostKey: 'f'.repeat(64), imports, topics, fuel: 'trusted' });
  const reducers = created.genesis.initialTopics.$reducers;
  assert.equal(reducers.fuelPolicy, 1);
  assert.deepEqual(reducers.unmetered, [reducers.imports['app/messages']], 'only the page\'s own pinned module');
  for (const topic of ['$admission', '$keys', '$reducers', '$seals', '$publications']) {
    assert.deepEqual(reducers.topics[topic].fuel, { mode: 'unmetered' }, topic);
  }
  assert.deepEqual(reducers.topics.messages.fuel, { mode: 'unmetered' });
});

test("a new page's genesis is metered by default: no fuel policy, every binding at genesis maxFuel", async () => {
  const created = await createPageGenesisWith({ hostKey: 'f'.repeat(64), imports, topics });
  const reducers = created.genesis.initialTopics.$reducers;
  assert.equal(reducers.fuelPolicy, undefined);
  assert.equal(reducers.unmetered, undefined);
  for (const binding of Object.values(reducers.topics)) assert.equal(binding.fuel, undefined);
  await assert.rejects(createPageGenesisWith({ hostKey: 'f'.repeat(64), fuel: 'free' }), { code: 'GENESIS_INPUT_INVALID' });
});

test('a stuck unmetered reducer surfaces as admission state.stuck; an administrator skips it and later updates resume', { timeout: 180_000 }, async () => {
  // On a page that opted into trusted fuel its own reducer runs unmetered, so `hang` never runs out
  // of fuel: the local watchdog (30 s) stops it and the session reports it as `status.stuck`.
  const HANG_REDUCER = MESSAGE_REDUCER.replace('reduce(state, tx) {', "reduce(state, tx) {\n    if (tx.payload === 'hang') for (;;) {}");
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, genesisOptions: { imports: { 'app/messages': HANG_REDUCER }, fuel: 'trusted' } });
    await until(() => admin.admission.state.phase === 'admitted', 'admin admitted');
    assert.equal(admin.admission.state.stuck, null);
    await admin.session.submit({ visibility: 'encrypted', updates: [{ topic: 'messages', input: 'hang' }] });
    await until(() => admin.admission.state.stuck !== null, 'stuck surfaces', 120_000);
    const { stuck } = admin.admission.state;
    assert.equal(stuck.topic, 'messages');
    assert.equal(stuck.method, 'reduce');
    assert.equal(stuck.opId, admin.session.status.stuck.opId);
    await admin.session.submit({ visibility: 'encrypted', updates: [{ topic: 'messages', input: 'after' }] });
    assert.ok(!(await messages(admin)).includes('after'), 'later ops wait behind the stuck op');
    const result = await admin.admission.call('admission.quarantine', stuck.opId);
    assert.equal(result.quarantined, stuck.opId);
    await until(async () => admin.admission.state.stuck === null && (await messages(admin)).includes('after'), 'materialization resumes', 60_000);
    assert.ok(!(await messages(admin)).includes('hang'), 'the quarantined op is never applied');
    await assert.rejects(admin.admission.call('admission.quarantine', 'nope'), { code: 'QUARANTINE_INPUT_INVALID' });
  } finally { await w.close(); }
});

test('every page is metered by default (page code and control bindings); trusted is an explicit opt-in', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesisOf = async (options) => decodeLogGenesis((await createPageGenesis({
    identity: device.identity, wrapKey: device.wrapKey.publicKey, hostKey: 'ab'.repeat(32), ...options,
  })).genesisBytes);
  const imports = { 'app/x': 'export default { reduce: (s) => ({ ok: true, state: s }) }' };
  const unmeteredBindings = (g) => Object.entries(g.initialTopics.$reducers?.topics ?? {}).filter(([, b]) => b?.fuel === 'unmetered').map(([t]) => t);
  for (const options of [{ privateLog: true, imports, topics: { x: { module: 'app/x' } } }, { privateLog: false, authority: { mode: 'open' }, imports }]) {
    const g = await genesisOf(options);
    assert.deepEqual(g.initialTopics.$reducers?.unmetered ?? [], [], 'no pinned code runs unmetered');
    assert.deepEqual(unmeteredBindings(g), [], 'no binding, control included, runs unmetered');
  }
  const trusted = await genesisOf({ privateLog: true, imports, topics: { x: { module: 'app/x' } }, fuel: 'trusted' });
  assert.ok((trusted.initialTopics.$reducers?.unmetered ?? []).length > 0 || unmeteredBindings(trusted).length > 0, 'trusted opts in to unmetered code');
  await assert.rejects(genesisOf({ privateLog: true, paranoid: true, fuel: 'trusted' }), /metered/);
  const tuned = await genesisOf({ privateLog: false, authority: { mode: 'open' }, limits: { maxFuel: 50_000 } });
  assert.equal(tuned.limits.maxFuel, 50_000);
  await device.close();
});
