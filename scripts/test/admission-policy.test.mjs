// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, createLogGenesis, createSigningIdentity, openApplicationDevice } from '@chronolog/peer-session';
import { createAdmission, createPageGenesis } from '../../session/admission.mjs';
import { decodeLogGenesis, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createAdmissionHost } from './helpers/admission-host.mjs';
import { MemoryStore, definition, imports, topics, until, world, owner, messages } from './helpers/admission-world.mjs';
import { signalRules } from '../../session/admission.mjs';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { createPageGenesisWith } from './helpers/admission-genesis.mjs';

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

test("fuel: 'trusted' commits explicit permissions for page and standard control programs", async () => {
  const created = await createPageGenesisWith({ hostKey: 'f'.repeat(3904), imports, topics, fuel: 'trusted' });
  const reducers = created.genesis.initialTopics.$reducers;
  assert.equal(reducers.fuelPolicy, 1);
  const allowed = new Set(reducers.unmetered);
  assert.ok(allowed.has(reducers.imports['app/messages']), 'the page program has an explicit fuel grant');
  for (const topic of ['$admission', '$keys', '$reducers', '$seals', '$publications']) {
    assert.deepEqual(reducers.topics[topic].fuel, { mode: 'unmetered' }, topic);
    const binding = reducers.topics[topic];
    assert.ok(allowed.has(reducers.imports[binding.module] ?? binding.module), `${topic} has an explicit pinned fuel grant`);
  }
  assert.deepEqual(reducers.topics.messages.fuel, { mode: 'unmetered' });
});

test("a new page's genesis is metered by default: no fuel policy, every binding at genesis maxFuel", async () => {
  const created = await createPageGenesisWith({ hostKey: 'f'.repeat(3904), imports, topics });
  const reducers = created.genesis.initialTopics.$reducers;
  assert.deepEqual(reducers.topics.$publications.config.reservedPathRoots, ['_tendril', '_publications', '~*']);
  assert.equal(reducers.fuelPolicy, undefined);
  assert.equal(reducers.unmetered, undefined);
  for (const binding of Object.values(reducers.topics)) assert.equal(binding.fuel, undefined);
  await assert.rejects(createPageGenesisWith({ hostKey: 'f'.repeat(3904), fuel: 'free' }), { code: 'GENESIS_INPUT_INVALID' });
});

test('every page is metered by default (page code and control bindings); trusted is an explicit opt-in', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesisOf = async (options) => decodeLogGenesis((await createPageGenesis({
    identity: device.identity, wrapKey: device.wrapKey.publicKey, hostKey: 'ab'.repeat(1952), ...options,
  })).genesisBytes);
  const imports = { 'app/x': 'export default { reduce: (s) => ({ ok: true, state: s }) }' };
  const unmeteredBindings = (g) => Object.entries(g.initialTopics.$reducers?.topics ?? {}).filter(([, b]) => b?.fuel?.mode === 'unmetered').map(([t]) => t);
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

test('removing a device reports a rejected signed change instead of claiming success',async()=>{
  const w=await world();
  try{
    const admin=await w.participant({principal:owner});
    const other=await openApplicationDevice({store:new MemoryStore(),create:true});
    try{
      const op=await admin.session.admitMember({publicKey:other.identity.publicKey,wrapKey:other.wrapKey.publicKey,reader:true});
      assert.equal((await op.materialized()).outcome,'accepted');
      const seal=await admin.session.submit({visibility:'public',updates:[{topic:'$seals',input:{action:'sealPath',topic:'$admission',path:'members',mode:'frozen'}}]});
      assert.equal((await seal.materialized()).outcome,'accepted');
      await assert.rejects(admin.admission.call('admission.remove',other.identity.publicKey),{code:'ADMISSION_POLICY_REJECTED'});
      assert.equal(admin.session.isMember(other.identity.publicKey),true);
    }finally{await other.close();}
  }finally{await w.close();}
});

test('upgrading a page preserves overlay options and reserves host routes for the new standard module', async () => {
  const { publishReducers } = await import('../../tools/cli/lib/reducer-publish.mjs');
  const current = { module: 'app/releases', config: { theme: 'blue', reservedPathRoots: ['assets'] } };
  const expected = { ...current, config: { theme: 'blue', reservedPathRoots: ['_tendril', '_publications', '~*', 'assets'] } };
  const calls = [];
  const operation = { materialized: async () => ({ outcome: 'accepted' }) };
  const session = {
    topic: name => name === '$reducers' ? { topics: { $publications: current } } : null,
    updateReducers: async options => { calls.push(options); return operation; },
    installPackage: async (_pkg, options) => { calls.push(options); return { operation }; },
  };
  const sources = { 'chronolog/publications': 'export default {}' };
  await publishReducers(session, { sources });
  assert.deepEqual(calls.splice(0), [{ imports: sources, topics: { $publications: expected } }]);
  await publishReducers(session, { pkg: { specifier: 'chronolog/publications', ref: 'ref', casNodes: [] }, operationId: 'upgrade' });
  assert.deepEqual(calls.map(call => call.operationId), ['upgrade-routes', 'upgrade-package', 'upgrade']);
  assert.deepEqual(calls[0].topics, { $publications: expected });
  assert.deepEqual(calls[2].topics, calls[0].topics);
});
