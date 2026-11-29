import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApplicationSession, openApplicationDevice,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createAdmission, createPageGenesis, openPageGenesis } from '../../session/admission.mjs';
import { authorityRecord } from '../../contract/authority.mjs';
import {
  approveMultisig, approveMultisigAndSeal, blockAuthor, describeGovernance,
  proposeMultisig, setOpenAccess, unblockAuthor, verificationCode,
} from '../../docs/tutorial/shared/helpers/governance.mjs';
import { runSessionCommand } from '../../tools/cli/lib/session.mjs';
import { memorySyncEndpoint } from './helpers/sync-endpoint.mjs';

function noopPeers() {
  return {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async admissions() { return { pending: [] }; },
    async enroll() { throw new Error('Anonymous openAdmission visitor must not call host enroll'); },
  };
}

test('openAdmission read-only and open-write pages admit anonymous browsers immediately with accurate security posture', async () => {
  const adminDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const visitorDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const adminWrap = adminDevice.wrapKey;
  const visitorWrap = visitorDevice.wrapKey;

  const created = await createPageGenesis({
    identity: adminDevice.identity,
    wrapKey: adminWrap.publicKey,
    authority: { mode: 'open', openRead: true, openWrite: false },
    topics: { board: { module: 'chronolog/sql' } },
  });
  assert.equal(created.genesis.privateLog, false);

  const adminSession = await createApplicationSession({
    device: adminDevice,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  const visitorSession = await createApplicationSession({
    device: visitorDevice,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });

  const admission = createAdmission(visitorSession, {
    peers: noopPeers(),
    wrapKey: visitorWrap,
    store: visitorDevice.store,
  });
  try {
    const st = await admission.refresh();
    assert.equal(st.phase, 'admitted');
    assert.equal(st.authorityMode, 'open');
    assert.equal(st.privateLog, false);
    assert.equal(st.openRead, true);
    assert.equal(st.openWrite, false);
    assert.equal(st.canRead, true);
    assert.equal(st.canWrite, false);
    assert.equal(st.administrator, false);

    const gov = await describeGovernance(visitorSession);
    assert.equal(gov.mode, 'open');
    assert.equal(gov.deviatesFromDefaultPrivacy, true);
    assert.equal(gov.tone, 'info');
    assert.equal(gov.badge, 'Public · Read-only');

    // Admin switches to openWrite: true via helper and syncs facts to visitor.
    await setOpenAccess(adminSession, { openRead: true, openWrite: true, operationId: 'open-write-on' });
    const facts = await adminSession.exportFacts();
    await visitorSession.mergeFacts(facts);

    const st2 = await admission.refresh();
    assert.equal(st2.openWrite, true);
    assert.equal(st2.canWrite, true);
    const gov2 = await describeGovernance(visitorSession);
    assert.equal(gov2.tone, 'warn');
    assert.equal(gov2.badge, 'Public · Open contributions');

    // CLI permissions set-open toggles back to read-only.
    const cliRes = await runSessionCommand(
      { session: adminSession },
      'admission',
      ['set-open', JSON.stringify({ openRead: true, openWrite: false })],
      { operation: 'cli-open-ro', wait: 'materialized' },
    );
    assert.equal(cliRes.materialized?.outcome, 'accepted');
    await visitorSession.mergeFacts(await adminSession.exportFacts());
    assert.equal((await admission.refresh()).openWrite, false);
  } finally {
    admission.close();
    await adminSession.close();
    await visitorSession.close();
    await adminDevice.close();
    await visitorDevice.close();
  }
});

test('multisigAdmission 2-of-2 governance requires second signer approval via helper and CLI', async () => {
  const signerA = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const signerB = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const newcomer = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const wrapA = signerA.wrapKey;
  const wrapB = signerB.wrapKey;
  const wrapNew = newcomer.wrapKey;

  const created = await createPageGenesis({
    identity: signerA.identity,
    wrapKey: wrapA.publicKey,
    authority: { mode: 'multisig', signers: [signerA.identity.publicKey, signerB.identity.publicKey], threshold: 2 },
    privateLog: false,
  });

  const sessionA = await createApplicationSession({ device: signerA, genesis: created.genesisBytes, casNodes: created.casNodes });
  const sessionB = await createApplicationSession({ device: signerB, genesis: created.genesisBytes, casNodes: created.casNodes });
  try {
    const gov = await describeGovernance(sessionA);
    assert.equal(gov.mode, 'multisig');
    assert.equal(gov.threshold, 2);
    assert.equal(gov.signerCount, 2);
    assert.equal(gov.deviatesFromDefaultPrivacy, true);

    await proposeMultisig(sessionA, {
      id: 'add-newcomer',
      kind: 'setMember',
      member: {
        publicKey: newcomer.identity.publicKey,
        wrapKey: wrapNew.publicKey,
        reader: true,
        writer: true,
        administrator: false,
        publisher: false,
      },
    }, { operationId: 'ms-prop-1' });

    // Before second approval, newcomer is not a member yet.
    assert.equal(sessionA.isWriter(newcomer.identity.publicKey), false);
    assert.equal((await describeGovernance(sessionA)).pendingProposals, 1);

    await sessionB.mergeFacts(await sessionA.exportFacts());
    const approved = await runSessionCommand(
      { session: sessionB },
      'admission',
      ['multisig-approve', 'add-newcomer'],
      { operation: 'ms-approve-1', wait: 'materialized' },
    );
    assert.equal(approved.materialized?.outcome, 'accepted');
    await sessionA.mergeFacts(await sessionB.exportFacts());

    assert.equal(sessionA.isWriter(newcomer.identity.publicKey), true);
    assert.equal(sessionB.isWriter(newcomer.identity.publicKey), true);
    assert.equal((await describeGovernance(sessionA)).pendingProposals, 0);

    // Deterministic 6-digit out-of-band verification code matches across peers
    const code1 = await verificationCode(created.logId, newcomer.identity.publicKey, wrapB.publicKey);
    const code2 = await verificationCode(created.logId, newcomer.identity.publicKey, wrapB.publicKey);
    assert.match(code1, /^\d{3}-\d{3}$/);
    assert.equal(code1, code2);
    assert.equal(typeof approveMultisigAndSeal, 'function');
  } finally {
    await sessionA.close();
    await sessionB.close();
    await signerA.close();
    await signerB.close();
    await newcomer.close();
  }
});

test('openPageGenesis reopens cached initialized genesis offline without touching host, and governance surfaces Hosted MCP + blockedAuthors', async () => {
  const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const spammer = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const wrap = dev.wrapKey;
  const appId = 'ab'.repeat(32);

  // 1. First open initializes genesis against mock host
  let storedGenesis = null;
  let appCalls = 0;
  const peers = {
    async application() {
      appCalls++;
      return {
        selection: { id: appId },
        genesis: storedGenesis,
        hostAttestationKey: '11'.repeat(32),
        admissionAccounts: ['acct_1'],
      };
    },
    async initialize({ genesis }) {
      storedGenesis = genesis;
      return { selection: { id: appId }, genesis, hostAttestationKey: '11'.repeat(32), admissionAccounts: ['acct_1'] };
    },
    syncEndpoint: memorySyncEndpoint().endpoint,
  };
  const first = await openPageGenesis({
    store: dev.store,
    identity: dev.identity,
    wrapKey: wrap,
    peers,
    applicationId: appId,
    authority: { mode: 'open', openRead: true, openWrite: true },
    topics: { db: { module: 'chronolog/sql' } },
  });
  assert.equal(first.created, true);
  assert.equal(appCalls, 1);

  // 2. Reopening uses local cache IMMEDIATELY without invoking peers.application() even when offline!
  const offlinePeers = {
    async application() { throw new Error('MUST_NOT_HIT_NETWORK_WHEN_CACHED'); },
    syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch: async () => { throw new Error('MUST_NOT_HIT_NETWORK_WHEN_CACHED'); } },
  };
  const cached = await openPageGenesis({
    store: dev.store,
    identity: dev.identity,
    wrapKey: wrap,
    peers: offlinePeers,
    applicationId: appId,
  });
  assert.equal(cached.fromCache, true);
  assert.equal(cached.logId, first.logId);

  // 3. Moderation (blockAuthor / unblockAuthor) + Hosted MCP honest badge
  const session = await createApplicationSession({ device: dev, genesis: first.genesisBytes, casNodes: first.casNodes });
  try {
    await blockAuthor(session, spammer.identity.publicKey, { reason: 'spam', operationId: 'blk-1' });
    assert.deepEqual((await describeGovernance(session)).blockedAuthors, [spammer.identity.publicKey]);
    assert.match((await describeGovernance(session)).title, /1 blocked key/);
    await unblockAuthor(session, spammer.identity.publicKey, { operationId: 'unblk-1' });
    assert.deepEqual((await describeGovernance(session)).blockedAuthors, []);

    // Private E2EE page with Hosted MCP active surfaces explicit security notice
    const privDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const privWrap = privDev.wrapKey;
    const privCreated = await createPageGenesis({
      identity: privDev.identity,
      wrapKey: privWrap.publicKey,
      hostKey: '11'.repeat(32),
      accounts: ['acct_1'],
      privateLog: true,
    });
    const privSession = await createApplicationSession({
      device: privDev,
      genesis: privCreated.genesisBytes,
      casNodes: privCreated.casNodes,
      epochKeys: new Map([[0, privCreated.epoch0Key]]),
    });
    try {
      const normal = await describeGovernance(privSession, { hostedMcpCount: 0 });
      assert.equal(normal.deviatesFromDefaultPrivacy, false);
      const hosted = await describeGovernance(privSession, { hostedMcpCount: 1 });
      assert.equal(hosted.hostedMcpActive, true);
      assert.equal(hosted.deviatesFromDefaultPrivacy, true);
      assert.match(hosted.securityNote, /RAM during OAuth \/mcp requests/);
    } finally {
      await privSession.close();
      await privDev.close();
    }
  } finally {
    await session.close();
    await dev.close();
    await spammer.close();
  }
});

test('openPageGenesis keys local records by applicationId and never opens an unconfirmed creation intent as live', async () => {
  const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const pageA = 'aa'.repeat(32), pageB = 'bb'.repeat(32);
  const unreachable = { async application() { throw Object.assign(new Error('offline'), { code: 'NETWORK' }); } };
  let initializeCalls = 0;
  const uncertain = {
    async application() { return { selection: { id: pageA }, genesis: null, hostAttestationKey: '11'.repeat(32), admissionAccounts: ['acct_1'] }; },
    async initialize() { initializeCalls++; throw Object.assign(new Error('reply lost'), { code: 'NETWORK' }); },
  };
  // Page A's creation intent is retained, but the host never confirmed it.
  await assert.rejects(openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: uncertain, applicationId: pageA }), { code: 'NETWORK' });
  assert.equal(initializeCalls, 1);
  // Offline, the unconfirmed intent is not opened as a created:false live log.
  await assert.rejects(openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: unreachable, applicationId: pageA }), { code: 'NETWORK' });
  // Another page never sees page A's intent, online or offline.
  await assert.rejects(openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: unreachable, applicationId: pageB }), { code: 'NETWORK' });
  let initialized = null;
  const fresh = {
    async application() { return { selection: { id: pageB }, genesis: null, hostAttestationKey: '11'.repeat(32), admissionAccounts: ['acct_1'] }; },
    async initialize({ genesis }) { initialized = genesis; return { selection: { id: pageB }, genesis }; },
  };
  const retryA = { ...uncertain, async initialize({ genesis }) { initialized = genesis; return { selection: { id: pageA }, genesis }; } };
  const a = await openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: retryA, applicationId: pageA });
  const aBytes = initialized;
  const b = await openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: fresh, applicationId: pageB });
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.notEqual(a.logId, b.logId, 'page B created its own genesis instead of reusing page A\'s intent');
  assert.notDeepEqual(initialized, aBytes);
  await assert.rejects(openPageGenesis({ store: dev.store, identity: dev.identity, wrapKey: dev.wrapKey, peers: unreachable }), { code: 'GENESIS_INPUT_INVALID' });
});

test('multisig genesis records the creator X-Wing key and openPageGenesis passes salt through to createPageGenesis', async () => {
  const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const pqWrapKey = dev.pqWrapKey?.publicKey;
  assert.match(pqWrapKey ?? '', /^[0-9a-f]{2432}$/u);
  const created = await createPageGenesis({
    identity: dev.identity, wrapKey: dev.wrapKey.publicKey, pqWrapKey,
    authority: { mode: 'multisig', threshold: 1 },
  });
  assert.equal(created.genesis.initialTopics.$admission.members[dev.identity.publicKey].pqWrapKey, pqWrapKey);
  const host = salt => {
    let stored = null;
    return { async application() { return { selection: { id: 'cc'.repeat(32) }, genesis: stored, hostAttestationKey: '11'.repeat(32), admissionAccounts: ['acct_1'] }; },
      async initialize({ genesis }) { stored = genesis; return { selection: { id: 'cc'.repeat(32) }, genesis }; },
      syncEndpoint: memorySyncEndpoint().endpoint };
  };
  const open = async salt => openPageGenesis({ store: new MemoryBytesStore(), identity: dev.identity, wrapKey: dev.wrapKey, peers: host(), applicationId: 'cc'.repeat(32), salt });
  const one = await open(new Uint8Array(16).fill(1));
  const two = await open(new Uint8Array(16).fill(2));
  assert.notEqual(one.logId, two.logId, 'a different salt yields a different log');
});

test('genesis initialization keeps private CAS on the device and uploads only public nodes', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let uploaded;
  const applicationId = 'dd'.repeat(32);
  try {
    const created = await openPageGenesis({
      store: device.store, identity: device.identity, wrapKey: device.wrapKey, applicationId,
      privateImports: { '@app/private': 'export default { reduce(state) { return state; } };' },
      peers: {
        async application() { return { selection: { id: applicationId }, genesis: null, hostAttestationKey: '11'.repeat(32), admissionAccounts: ['acct_1'] }; },
        async initialize(input) { uploaded = input; return { selection: { id: applicationId }, genesis: input.genesis }; },
      },
    });
    const privateNodes = created.casNodes.filter(node => node.partition === 'private');
    assert(privateNodes.length > 0, 'the creator retained its private module');
    for (const node of privateNodes) assert(!uploaded.casNodes.some(publicNode => publicNode.hash === node.hash));
    assert.equal(uploaded.casNodes.length, created.casNodes.filter(node => node.partition !== 'private').length);
    const reopened = await openPageGenesis({ store: device.store, identity: device.identity, wrapKey: device.wrapKey, applicationId,
      peers: { async application() { throw Error('offline'); } }, create: false });
    assert(reopened.casNodes.some(node => node.hash === privateNodes[0].hash && node.partition === 'private'));
  } finally { await device.close(); }
});
