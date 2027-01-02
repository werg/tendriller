// Home recovery and Home keyrings on the page log, against the in-process page host
// (helpers/log-page-host.ts).
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createLogIdentity, createBuiltinRuntime, type AuthorityAssertion, type PrincipalId } from '@chronolog/peer-session/log-service';
import { bytesToHex, deviceSubjectOf, hexToBytes, pageRoleOf, principalOfSubject } from '@chronolog/peer-session';
import { admissionExtensions, pageOwnerExtensions, type KeyringEntry, type LogMember } from '../../session/log-admission.ts';
import { accountRoleOf, accountSubject, addOwnerAccount, registersOf, setGrant } from '../../session/log-grants.ts';
import { HOME_INBOX_ENTRY, homeExtensions } from '../../session/log-home.ts';
import { HOME_LINK_SOURCE, requestHomeUnlock } from '../../session/home-link.ts';
import { sealKeyBytes } from '../../contract/key-envelope.ts';
import { BASE, imports, openLogPage, pageHost, topics, handKeys, type TestPage } from './helpers/log-page-host.ts';
import { fake } from './helpers/fake.ts';

type NoteItem = { text: string };
type ProposalEntry = { proposalId: string };
type BackupInput =
  | { readonly action: 'open-hosted'; readonly enrollment: string; readonly publicKey: string }
  | { readonly action: 'save-hosted' | 'save-passkey' | 'forget'; readonly enrollment: string; readonly seed?: string; readonly sealed?: string }
  | undefined;
type HomeLinkMessage = { source: string; logId: string; request: string | null; type: string; secret?: string };
type HomeLinkListener = (event: { source: unknown; origin: string; data: HomeLinkMessage }) => unknown;

test('Home recovery: a code kept with the account opens Home and its owner-only group on a new device with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const homeImports = { ...imports, 'app/vault': imports['app/notes'] };
  const homeTopics = { ...topics, 'access/vault': { module: 'app/vault', initialState: [] } };
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false } };
  const open = (account = 'acct:owner', store = new MemoryBytesStore()): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports: homeImports, topics: homeTopics, groups, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  // The account's copies, as the host keeps them: sealed to a device of the account on Home's log
  const copies = new Map<string, { enrollment: string; seed: string }>();
  let devices: (Map<string, string> & { logId: string }) | null = null;
  const backup = async (input?: BackupInput) => {
    if (!input) return { accountStorage: true, passkeyStorage: true, hosted: copies.has('hosted'), passkey: copies.has('passkey') };
    if (input.action === 'save-hosted') { copies.set('hosted', { enrollment: input.enrollment, seed: input.seed ?? '' }); return { saved: true }; }
    if (input.action === 'forget') { copies.clear(); return { removed: true }; }
    if (input.action === 'open-hosted') {
      const copy = copies.get('hosted');
      assert.equal(copy?.enrollment, input.enrollment);
      assert.ok(copy && devices);
      const wrapKey = devices.get(input.publicKey);
      assert.ok(wrapKey);
      const box = await sealKeyBytes(wrapKey, hexToBytes(copy.seed), 'tendriller/home-recovery/v1', JSON.stringify([devices.logId, input.enrollment, input.publicKey]));
      return { box };
    }
    throw Error(`unexpected ${(input as { action: string }).action}`);
  };
  const firstStore = new MemoryBytesStore();
  const first = await open('acct:owner', firstStore);
  const home = homeExtensions(first.app, { identity: first.identity, backup: fake(backup) });
  await (await first.app.write('access/vault', 'add', { command: 'add', arguments: { text: 'bank login' } })).finalized();
  const code = 'ef'.repeat(32);
  const { enrollment } = await home.methods['homeRecovery.enable'](code, { hosted: true });
  assert.match(enrollment, /^[0-9a-f]{64}$/u);
  assert.equal((await admissionExtensions(first.app).methods['admission.state']()).homeRecoveryEnabled, true);
  // A second enable with the same code changes nothing; a different code replaces the keyring
  assert.equal((await home.methods['homeRecovery.enable'](code, {})).enrollment, enrollment);
  await first.app.close(); // nobody who holds a key is online

  const phone = await open();
  assert.equal(phone.joined, true);
  devices = Object.assign(new Map([[phone.app.publicKeyHex as string, bytesToHex(phone.identity.wrapPublicKey)]]), { logId: phone.app.logId as string });
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup: fake(backup) });
  await assert.rejects(mine.methods['homeRecovery.open']('01'.repeat(32)), { code: 'HOME_RECOVERY_CODE_STALE' });
  const recovered = await mine.methods['homeRecovery.openHosted']();
  assert.equal(recovered.recovered, true);
  assert.deepEqual((phone.app.topic('access/vault') as NoteItem[]).map(n => n.text), ['bank login'], 'the owner-only group opens too');
  await (await phone.app.write('access/vault', 'add', { command: 'add', arguments: { text: 'from the phone' } })).finalized();
  // A hosted recovery code cannot confirm an attested device (Line 15), so confirm phone before disabling recovery
  const firstBack = await open('acct:owner', firstStore);
  await firstBack.app.sync();
  await firstBack.app.confirmDevice(phone.app.id);
  await firstBack.app.close();
  await phone.app.sync();
  // Turning recovery off removes the keyring and forgets the account copy
  await mine.methods['homeRecovery.disable']();
  assert.equal((await admissionExtensions(phone.app).methods['admission.state']()).homeRecoveryEnabled, false);
  assert.equal(copies.size, 0);
  await phone.app.close();
});

test('a popup unlock answers with the keys and says when the device is confirmed too', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false } };
  const open = (): Promise<TestPage> => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, groups, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const backup = async (input?: { action?: string }) => {
    if (!input) return { accountStorage: false, passkeyStorage: false };
    throw Error(`unexpected ${input.action}`);
  };
  const first = await open();
  const code = '5c'.repeat(32);
  await homeExtensions(first.app, { identity: first.identity, backup: fake(backup) }).methods['homeRecovery.enable'](code, {});
  await first.app.close();

  const phone = await open();
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup: fake(backup) });
  assert.equal((await mine.methods['homeRecovery.open'](code, true)).recovered, true);
  await mine.methods['homeRecovery.settled']();
  assert.equal(phone.app.can('govern'), true);
  await phone.app.close();
});

test('the account\'s copy, opened for the pages by itself, does not bring Home\'s vault; a recovery the person chooses does', { timeout: 120_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (): Promise<TestPage> => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  let copy: { enrollment: string; seed: string } | null = null;
  let devices: (Map<string, string> & { logId: string }) | null = null;
  const backup = async (input?: BackupInput) => {
    if (!input) return { accountStorage: true, passkeyStorage: false, hosted: copy !== null };
    if (input.action === 'save-hosted') { copy = { enrollment: input.enrollment, seed: input.seed ?? '' }; return { saved: true }; }
    if (input.action === 'open-hosted') {
      const wrapKey = devices?.get(input.publicKey);
      assert.ok(copy && devices && wrapKey);
      return { box: await sealKeyBytes(wrapKey, hexToBytes(copy.seed), 'tendriller/home-recovery/v1', JSON.stringify([devices.logId, input.enrollment, input.publicKey])) };
    }
    throw Error(`unexpected ${input.action}`);
  };
  const first = await open();
  const laptop = homeExtensions(first.app, { identity: first.identity, backup: fake(backup) }).methods;
  await laptop['homeRecovery.enable']('d4'.repeat(32), { hosted: true });
  await laptop['homeFacets.initVault']({ rollLogId: 'ab'.repeat(32), rollSignerPublicKeyHex: 'ab'.repeat(1952), seat: 3, accountId: 'acct:owner', handle: 'ada' });
  assert.equal((await laptop['homeFacets.status']()).holdsVault, true);
  await first.app.close();

  const phone = await open();
  devices = Object.assign(new Map([[phone.app.publicKeyHex as string, bytesToHex(phone.identity.wrapPublicKey)]]), { logId: phone.app.logId as string });
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup: fake(backup) }).methods;
  // What a new device does by itself (the dashboard, a sign-in or unlock window)
  assert.equal((await mine['homeRecovery.openHosted'](true)).recovered, true);
  await mine['homeRecovery.settled']();
  const unasked = await mine['homeFacets.status']();
  assert.equal(unasked.holdsVault, false, 'signing in is not comparing the code: the vault stays apart');
  assert.equal(unasked.devices.some(d => d.tier === 'vault_prover' && d.deviceId === unasked.deviceId), false);
  // "Recover with my account", for someone who lost the devices that held it
  assert.equal((await mine['homeRecovery.openHosted']()).recovered, true);
  assert.equal((await mine['homeFacets.status']()).holdsVault, true);
  await phone.app.close();
});

test('Home recovery on an approval-required Home: the private code approves its own new device and opens Home with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const homeImports = { ...imports, 'app/vault': imports['app/notes'] };
  const homeTopics = { ...topics, 'access/vault': { module: 'app/vault', initialState: [] } };
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false } };
  const open = (account = 'acct:owner', store = new MemoryBytesStore()): Promise<TestPage> =>
    openLogPage({ base: BASE, store, imports: homeImports, topics: homeTopics, groups, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const backup = async (input?: { action?: string }) => {
    if (!input) return { accountStorage: false, passkeyStorage: false };
    throw Error(`unexpected ${input.action}`);
  };
  const first = await open();
  const admission = admissionExtensions(first.app);
  await admission.methods['admission.paranoid'](true);
  const home = homeExtensions(first.app, { identity: first.identity, backup: fake(backup) });
  await (await first.app.write('access/vault', 'add', { command: 'add', arguments: { text: 'bank login' } })).finalized();
  const code = '7a'.repeat(32);
  await assert.rejects(home.methods['homeRecovery.enable'](code, { hosted: true }), { code: 'HOME_RECOVERY_PRIVATE_ONLY' });
  await home.methods['homeRecovery.enable']('7b'.repeat(32), {});
  await home.methods['homeRecovery.enable'](code, {}); // replaces the earlier code
  const state = await admission.methods['admission.state']();
  const recovery = new Set(state.keyrings.filter((k: KeyringEntry) => k.scope === 'recovery').map((k: KeyringEntry) => k.publicKey));
  const kit = state.members.filter(m => recovery.has(m.publicKey));
  assert.equal(kit.length, 1);
  assert.equal(kit[0].administrator, true, 'The code may approve devices');
  await first.app.close(); // nobody who holds a key is online

  // A new device of the account waits for approval; the code approves it and opens Home
  const phone = await open();
  assert.equal(phone.app.isMember(), false);
  assert.equal((await admissionExtensions(phone.app).methods['admission.state']()).phase, 'waiting-approval');
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup: fake(backup) });
  await assert.rejects(mine.methods['homeRecovery.open']('7b'.repeat(32)), { code: 'HOME_RECOVERY_CODE_STALE' });
  const recovered = await mine.methods['homeRecovery.open'](code);
  assert.equal(recovered.recovered, true);
  assert.equal(phone.app.isMember(), true);
  assert.ok(phone.app.can('govern'), 'The owner account device joins with its role');
  assert.deepEqual((phone.app.topic('access/vault') as NoteItem[]).map(n => n.text), ['bank login']);
  await (await phone.app.write('access/vault', 'add', { command: 'add', arguments: { text: 'from the phone' } })).finalized();
  // Another account's device on the same Home is not the code's to approve
  const stranger = await open('acct:guest');
  const asked = await admissionExtensions(stranger.app).methods['admission.state']();
  assert.equal(asked.phase, 'waiting-approval');
  await assert.rejects(homeExtensions(stranger.app, { identity: stranger.identity, backup: fake(backup) }).methods['homeRecovery.open'](code), { code: 'HOME_RECOVERY_APPROVAL' });
  for (const s of [phone, stranger]) await s.app.close();
});

/** An approval-required Home of `people`, each with one device and, the owners, a recovery code; a quorum of `threshold` of them. */
async function approvingHome(people: string[], threshold: number | null, othersRole: 'owner' | 'admin' = 'owner') {
  const host = pageHost(), builtins = createBuiltinRuntime();
  const template = await import('../../docs/tutorial/templates/home/domain.ts');
  const backup = async (input?: object) => {
    if (!input) return { accountStorage: false, passkeyStorage: false };
    throw Error('an approval-required Home keeps no copies');
  };
  const open = async (account: string) => {
    const { app, identity } = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: template.imports, topics: template.topics, groups: template.groups, definition: template.definition, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
    const methods = pageOwnerExtensions(app).methods, home = homeExtensions(app, { identity, backup: fake(backup) }).methods;
    return { app, methods, home, state: async () => { await app.sync(); return methods['admission.state'](); } };
  };
  const [owner, ...others] = people, first = await open(owner);
  const devices = [first];
  for (const account of others) {
    await (othersRole === 'owner' ? addOwnerAccount(first.app, account) : setGrant(first.app, accountSubject(account), othersRole));
    const device = await open(account);
    await first.app.sync();
    // The page takes the device for this person's itself, not by the sign-in's word
    await first.app.admitMember({ principalHex: device.app.publicKeyHex, role: othersRole, accountId: account });
    devices.push(device);
  }
  await first.methods['admission.paranoid'](true);
  for (const [i, device] of devices.entries()) { await device.app.sync(); if (device.app.can('govern')) await device.home['homeRecovery.enable'](CODES[i], {}); await first.app.sync(); }
  if (threshold !== null) await first.methods['governance.setQuorum']({ threshold, roles: [], accounts: people });
  for (const device of devices) await device.app.sync();
  return { open, devices };
}
const CODES = ['a1'.repeat(32), 'b2'.repeat(32), 'c3'.repeat(32)];
const OWNER = 'acct:owner', PARTNER = 'acct:partner';

test('a sole owner of an approving page lets their second device in from the first, or with their recovery code', { timeout: 120_000 }, async () => {
  for (const threshold of [null, 1]) {
    const { open, devices: [laptop] } = await approvingHome([OWNER], threshold);
    const phone = await open(OWNER);
    const waiting = await phone.state();
    assert.equal(waiting.phase, 'waiting-approval');
    assert.equal(waiting.homeRecoveryEnabled, true, 'the waiting device can offer the recovery code');
    assert.deepEqual(waiting.approval && [waiting.approval.missing, waiting.approval.own, waiting.approval.code], threshold === null ? null : [1, 'device', true]);
    const [request] = (await laptop.state()).pending;
    assert.deepEqual([request.publicKey, request.own, request.fingerprint], [phone.app.id, true, waiting.fingerprint]);
    const answer = await laptop.methods['admission.approve'](phone.app.publicKeyHex);
    assert.equal('proposed' in answer, false, 'nobody else has to confirm');
    assert.equal((await phone.state()).phase, 'admitted');
    assert.equal(phone.app.can('govern'), true);
    await laptop.app.close(); await phone.app.close();

    const next = await open(OWNER);
    assert.equal((await next.home['homeRecovery.open'](CODES[0])).recovered, true);
    assert.deepEqual([(await next.state()).phase, next.app.can('govern')], ['admitted', true]);
    await next.app.close();
  }
});

test('with a quorum of two, a new device of one owner is in once both confirmed it', { timeout: 120_000 }, async () => {
  const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2);
  const phone = await open(OWNER), key = phone.app.publicKeyHex as string;
  const needed = async () => { const { approval } = await phone.state(); return approval && [approval.missing, approval.own]; };
  assert.deepEqual(await needed(), [2, 'device']);
  await laptop.app.sync();
  const asked = await laptop.methods['admission.approve'](key);
  assert.ok('proposed' in asked);
  assert.deepEqual(asked.state.pending.map(r => [r.own, r.approval?.confirmed, r.approval?.missing]), [[true, true, 1]]);
  assert.deepEqual(await needed(), [1, 'confirmed']);
  assert.deepEqual((await partner.state()).pending.map(r => [r.own, r.approval?.confirmed, r.approval?.missing]), [[false, false, 1]]);
  // The same button confirms what is asked already
  assert.equal('proposed' in await partner.methods['admission.approve'](key), false);
  assert.equal((await phone.state()).phase, 'admitted');
  assert.equal(phone.app.can('govern'), true);
  assert.equal((partner.app.proposals() as ProposalEntry[]).length, 0);
  for (const s of [laptop, partner, phone]) await s.app.close();
});

test('with a quorum of two, a recovery code is its own person\'s confirmation; a new code replaces only theirs', { timeout: 120_000 }, async () => {
  const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2);
  const old = laptop.app.publicKeyHex as string;
  await laptop.app.close();
  const phone = await open(OWNER);
  await assert.rejects(phone.home['homeRecovery.open'](CODES[1]), { code: 'HOME_RECOVERY_APPROVAL' }, 'the partner\'s code is not the owner\'s');
  const used = await phone.home['homeRecovery.open'](CODES[0]);
  assert.equal(used.recovered, false);
  assert.deepEqual('approval' in used && [used.approval?.missing, used.approval?.own], [1, 'confirmed']);
  await partner.app.sync();
  await partner.methods['admission.approve'](phone.app.publicKeyHex);
  assert.equal((await phone.state()).phase, 'admitted');

  // The lost device goes on its person's word; the code made there is listed as that
  assert.equal('proposed' in (await phone.methods['admission.remove'](old) as object), false);
  const codes = async (): Promise<KeyringEntry[]> => (await phone.state()).keyrings.filter(k => k.scope === 'recovery');
  assert.deepEqual((await codes()).map(k => [k.made?.accountId, k.made?.mine, k.made?.deviceGone]).sort(), [[OWNER, true, true], [PARTNER, false, false]].sort());
  // A new one waits for the other approver, and the earlier one stays until it is taken back
  const made = await phone.home['homeRecovery.enable'](CODES[2], {});
  assert.ok('proposed' in made && made.proposed);
  await partner.app.sync();
  for (const p of partner.app.proposals() as ProposalEntry[]) await partner.methods['governance.endorse'](p.proposalId);
  await phone.app.sync();
  assert.equal((await phone.home['homeRecovery.enable'](CODES[2], {})).proposed, undefined, 'confirmed: the same code finishes');
  assert.deepEqual((await codes()).map(k => [k.made?.accountId, k.made?.deviceGone]).sort(), [[OWNER, false], [PARTNER, false]].sort());
  await assert.rejects(phone.home['homeRecovery.open'](CODES[0]), { code: 'HOME_RECOVERY_CODE_STALE' });
  for (const s of [partner, phone]) await s.app.close();
});

test('where an administrator confirms last, a device that used its code opens Home by itself, the access list included', { timeout: 120_000 }, async () => {
  const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2, 'admin');
  await laptop.home['homeDelegation.publish']();
  await laptop.app.close();
  const list = partner.app.groupOfTopic('access');
  assert.ok(list);
  assert.equal(partner.app.holdsGroup(list), false, 'an administrator does not read the access list');
  const phone = await open(OWNER);
  assert.equal((await phone.home['homeRecovery.open'](CODES[0])).recovered, false);
  await partner.app.sync();
  await partner.methods['admission.approve'](phone.app.publicKeyHex);
  let state = await phone.state();
  for (let i = 0; i < 40 && state.waitingForKeys; i++) { await new Promise(done => setTimeout(done, 50)); state = await phone.state(); }
  assert.deepEqual([state.phase, state.waitingForKeys], ['admitted', false]);
  assert.equal(phone.app.can('govern'), true);
  // Signing Home's list comes last
  const listed = async () => { await phone.home['homeDelegation.publish'](); return (await phone.home['homeDelegation.failure']()) === null; };
  for (let i = 0; i < 40 && !await listed(); i++) await new Promise(done => setTimeout(done, 50));
  assert.equal(await phone.home['homeDelegation.failure'](), null, 'the pages take Home\'s list from this device');
  for (const s of [partner, phone]) await s.app.close();
});

// Every order in which the code and the other approver can confirm, by what each page has read by then
for (const role of ['owner', 'admin'] as const) {
  const other = role === 'owner' ? 'another owner' : 'an administrator';
  /** The other approver's page, and the owner's new device waiting on both. */
  const waiting = async () => {
    const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2, role);
    await laptop.app.close();
    const phone = await open(OWNER);
    await phone.app.sync(); await partner.app.sync();
    return {
      partner,
      phone,
      code: () => phone.home['homeRecovery.open'](CODES[0]),
      confirm: () => partner.methods['admission.approve'](phone.app.publicKeyHex),
      /** The device is in, and no request about it is left over. */
      done: async () => {
        await partner.app.sync();
        assert.equal((await phone.state()).phase, 'admitted');
        assert.deepEqual(partner.app.proposals(), []);
        for (const s of [partner, phone]) await s.app.close();
      },
    };
  };
  if (role === 'owner') test('another owner who confirms first leaves only the code to come', { timeout: 120_000 }, async () => {
    const { partner, phone, code, confirm, done } = await waiting();
    const asked = await confirm();
    assert.ok('proposed' in asked);
    assert.deepEqual(asked.state.pending.map(r => [r.approval?.confirmed, r.approval?.missing, r.approval?.ownerFirst]), [[true, 1, false]]);
    assert.equal(partner.app.isMember(phone.app.publicKeyHex), false);
    await phone.app.sync();
    assert.equal((await code()).recovered, true);
    await done();
  });
  // An administrator cannot ask for a device that will do more than they can: a request of theirs would never let it in
  else test('an administrator who confirms an owner\'s device first reads that an owner comes first, and completes it after them', { timeout: 120_000 }, async () => {
    const { partner, code, confirm, done } = await waiting();
    const pending = async () => { await partner.app.sync(); return (await partner.methods['admission.state']()).pending.map(r => [r.approval?.ownerFirst, r.approval?.confirmed, r.approval?.missing]); };
    assert.deepEqual(await pending(), [[true, false, 2]]);
    await assert.rejects(confirm(), { code: 'APPROVAL_OWNER_FIRST', message: /owner has to confirm this device first.*recovery code/u });
    assert.deepEqual(partner.app.proposals(), [], 'no request that could never let it in');
    assert.equal((await code()).recovered, false);
    assert.deepEqual(await pending(), [[false, false, 1]]);
    await confirm();
    await done();
  });
  test(`${other} who confirms before their page heard of the code's confirmation completes it`, { timeout: 120_000 }, async () => {
    const { code, confirm, done } = await waiting();
    assert.equal((await code()).recovered, false);
    await confirm();
    await done();
  });
  if (role === 'owner') test('the code, used before the new device heard that another owner confirmed, completes it', { timeout: 120_000 }, async () => {
    const { code, confirm, done } = await waiting();
    await confirm();
    assert.equal((await code()).recovered, true);
    await done();
  });
  test(`the code and ${other} in the same moment let the device in`, { timeout: 120_000 }, async () => {
    const { code, confirm, done } = await waiting();
    const [, confirmed] = await Promise.all([code(), confirm().catch((err: { code?: string }) => (role === 'admin' && err?.code === 'APPROVAL_OWNER_FIRST' ? 'owner-first' : Promise.reject(err)))]);
    if (confirmed === 'owner-first') await confirm();
    await done();
  });
}

test('a confirmation that did not reach the page is an error, and pressing again completes it', { timeout: 120_000 }, async () => {
  const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2, 'admin');
  await laptop.app.close();
  const phone = await open(OWNER), key = phone.app.publicKeyHex as string;
  await phone.app.sync(); await partner.app.sync();
  assert.equal((await phone.home['homeRecovery.open'](CODES[0])).recovered, false);
  // The page takes this person's own request, and the answer to the other one is lost
  const submit = partner.app.session.submitAuthority.bind(partner.app.session);
  partner.app.session.submitAuthority = async (assertions: AuthorityAssertion[], options?: unknown) => {
    if (assertions.some(a => a.relation === 'voice')) throw Object.assign(Error('offline'), { code: 'LOG_SERVICE_UNREACHABLE' });
    return submit(assertions, options);
  };
  await assert.rejects(partner.methods['admission.approve'](key), { code: 'LOG_SERVICE_UNREACHABLE' });
  partner.app.session.submitAuthority = submit;
  assert.equal(partner.app.isMember(key), false);
  await partner.methods['admission.approve'](key);
  await partner.app.sync();
  assert.equal((await phone.state()).phase, 'admitted');
  assert.deepEqual(partner.app.proposals(), []);
  for (const s of [partner, phone]) await s.app.close();
});

test('confirming a device agrees to nothing else another approver put into their request', { timeout: 120_000 }, async () => {
  const { open, devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], 2, 'admin');
  const phone = await open(OWNER), key = phone.app.publicKeyHex as string;
  await partner.app.sync();
  await partner.app.propose([{ relation: 'approve_join', principalHex: key }, { relation: 'grant', subject: accountSubject(PARTNER), role: 'owner', target: 'page' }]);
  await laptop.app.sync();
  const asked = await laptop.methods['admission.approve'](key);
  assert.ok('proposed' in asked);
  assert.deepEqual(asked.state.pending.map(r => [r.approval?.confirmed, r.approval?.missing]), [[true, 1]]);
  assert.equal(laptop.app.isMember(key), false);
  await partner.app.sync();
  assert.equal(accountRoleOf(registersOf(partner.app), PARTNER), 'admin');
  // The plain request is the one the other confirms next
  await partner.methods['admission.approve'](key);
  assert.equal((await phone.state()).phase, 'admitted');
  assert.equal(accountRoleOf(registersOf(partner.app), PARTNER), 'admin');
  for (const s of [laptop, partner, phone]) await s.app.close();
});

test('requiring approval takes the keyrings back, also where another device changed them at the same moment', { timeout: 120_000 }, async () => {
  const { devices: [laptop, partner] } = await approvingHome([OWNER, PARTNER], null);
  assert.equal(laptop.app.keyrings().length, 2);
  // Neither page has heard of what the other is doing
  const answers = await Promise.all([laptop, partner].map(d => d.methods['admission.paranoid'](true)));
  assert.deepEqual(answers.map(a => a.paranoid), [true, true]);
  for (const s of [laptop, partner]) { await s.app.sync(); assert.deepEqual(s.app.keyrings(), []); }
  for (const s of [laptop, partner]) await s.app.close();
});

test('one person cannot require two approvals, whatever codes and devices they have, and reads why', { timeout: 120_000 }, async () => {
  const { devices: [laptop] } = await approvingHome([OWNER], null);
  await assert.rejects(laptop.methods['governance.setQuorum']({ threshold: 2, roles: ['owner'], accounts: [] }),
    { code: 'AUTHORITY_QUORUM_LOCKOUT', message: /2 people.*counts once.*somebody else an administrator/su });
  assert.equal((await laptop.methods['governance.state']()).quorum, null);
  await laptop.app.close();
});

test('the Home template on the log: the owner links a page and prepares its access entry; an agent reads the directory, never the access or vault group', { timeout: 120_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (fetchAs: { fetch: typeof fetch }, extra: Partial<Parameters<typeof openLogPage>[0]> = {}): Promise<TestPage> =>
    openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
      definition: home.definition, builtins, syncIntervalMs: 0, ...fetchAs, ...extra });
  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  assert.deepEqual(Object.keys(owner.app.genesis.settings).sort(), ['/', 'access', 'authority', 'vault']);
  const target = { id: 'notes', title: 'Notes', url: 'https://notes.example.test/', origin: 'https://notes.example.test', logId: 'ab'.repeat(32) };
  await (await owner.app.write('home', 'connect_link', { command: 'connect_link', arguments: target })).finalized();
  const directory = await owner.app.query('home', { query: 'directory', arguments: {} }) as { links: { id: string; logId?: string; log_id?: string }[] };
  assert.deepEqual(directory.links.map(l => [l.id, l.logId ?? l.log_id]), [['notes', target.logId]]);
  const homeOwner = homeExtensions(owner.app, { identity: owner.identity, backup: fake(async () => ({})) }).methods;
  const { secret } = await homeOwner['homeLink.prepare']({ logId: target.logId, origin: target.origin, pageId: 'notes' });
  assert.match(secret, /^[0-9a-f]{64}$/u);
  assert.equal((await homeOwner['homeLink.prepare']({ logId: target.logId, origin: target.origin, pageId: 'notes' })).secret, secret, 'linking again keeps the secret');
  assert.deepEqual(await owner.app.query('access', { query: 'entry', arguments: { logId: target.logId } }), { logId: target.logId, pageId: 'notes', origin: target.origin, linkedAtMs: owner.app.topic('access').links[target.logId].linkedAtMs });
  assert.equal((await homeOwner['homeLink.secret']({ logId: target.logId, origin: target.origin })).secret, secret);
  await assert.rejects(homeOwner['homeLink.secret']({ logId: target.logId, origin: 'https://evil.example.test' }), { code: 'HOME_LINK_UNKNOWN' });
  // A granted agent (an admin) reads Home's directory but never holds its access group
  host.agents.add('agent:helper');
  const agent = await open({ fetch: host.fetchAs(null) }, { identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await owner.app.sync();
  const roles = await open({ fetch: host.fetchAs('acct:owner') });
  await roles.app.sync();
  await handKeys(owner);
  await agent.app.caughtUp();
  assert.equal(agent.app.holdsGroup(agent.app.groupOfTopic('access')), false);
  const vaultGroup = agent.app.groupOfTopic('vault');
  assert.ok(vaultGroup);
  assert.equal(agent.app.holdsGroup(vaultGroup), false, 'nor the group of the owner\'s vault');
  assert.deepEqual(((await agent.app.query('home', { query: 'directory', arguments: {} })) as { links: { id: string }[] }).links.map(l => l.id), ['notes']);
  await assert.rejects(agent.app.write('access', 'unlink', { command: 'unlink', arguments: { logId: target.logId } }), { code: 'GROUP_NOT_HELD' });
  for (const s of [agent, roles, owner]) await s.app.close();
});

test('a page linked to Home: Home\'s secret enrolls keyring:home, and opens the page on a new device of the account with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groups = { journal: { members: ['owner'], agents: false } };
  const open = (): Promise<TestPage> => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: { ...imports, 'app/journal': imports['app/notes'] },
    topics: { ...topics, journal: { module: 'app/journal', initialState: [] } }, groups, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const first = await open();
  const page = admissionExtensions(first.app).methods;
  await (await first.app.write('journal', 'add', { command: 'add', arguments: { text: 'owner only' } })).finalized();
  const before = await page['admission.state']();
  assert.equal(before.canConnectHome, true);
  assert.equal(before.homeSharing, false);
  const secret = '5a'.repeat(32); // Home's secret for this page log
  assert.equal((await page['admission.keyring.enroll'](secret, { scope: 'home' })).created, true);
  const linked = await page['admission.state']();
  assert.equal(linked.homeSharing, true);
  assert.equal(linked.members.find(m => m.subject === 'keyring')?.label, 'Personal Home');
  await first.app.close();

  const phone = await open();
  const mine = admissionExtensions(phone.app).methods;
  const waiting = await mine['admission.state']();
  assert.equal(waiting.waitingForKeys, true);
  assert.equal(waiting.homeSharing, true, 'the devices view offers to open the page with Home');
  assert.equal(waiting.passkeyUnlock, false, 'a Home link is not a passkey');
  const unlocked = await mine['admission.keyring.unlock'](secret);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual((phone.app.topic('journal') as NoteItem[]).map(n => n.text), ['owner only'], 'the owner-only group opens too');
  await phone.app.close();
});

test('Home stands in for a keyring: an agent-created private page links itself to the owner\'s Home while Home is closed; Home later opens it on a new device with nobody online', { timeout: 180_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const builtins = createBuiltinRuntime();
  // The owner's Home makes and publishes its inbox key
  const homeHost = pageHost();
  const homeDevice = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner') });
  let published: string | null = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})),
    inbox: async (input?: { wrapKeyHex: string }) => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; } }).methods;
  const { inbox } = await homeMethods['homeInbox.ensure']();
  assert.equal(published, inbox);
  assert.equal((await homeMethods['homeInbox.ensure']()).inbox, inbox, 'Home keeps one inbox key');
  assert.equal(homeDevice.app.topic('access').links[HOME_INBOX_ENTRY].pageId, 'home-inbox');

  // An agent creates a private page for the claimed owner; Home is closed
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  host.setHomeInbox(inbox);
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'written by the agent' } })).finalized();
  assert.ok(host.homeSeal, 'the agent sealed the page\'s Home keyring secret to Home');
  assert.ok((agent.app.members() as LogMember[]).some(m => m.keyringScope === 'home'), 'and admitted the keyring');
  assert.equal(pageRoleOf(await host.service.heldGenesis(agent.app.logId), await host.service.authorityRegisters(agent.app.logId), principalOfSubject(deviceSubjectOf(host.homeSeal.keyring))), 'owner',
    'the host holds the keyring\'s admission');
  // Opening again does not link twice
  await agent.refreshRoles();
  assert.equal((agent.app.members() as LogMember[]).filter(m => m.keyringScope === 'home').length, 1);
  await agent.app.close();

  // A new device of the owner's account: nobody else online
  const phone = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const mine = admissionExtensions(phone.app).methods;
  const waiting = await mine['admission.state']();
  assert.equal(waiting.waitingForKeys, true);
  assert.equal(waiting.homeUnlock, true, 'the page offers to open with Home');
  // Home opens the seal (only for the page log and keyring it names) and keeps the secret
  await assert.rejects(homeMethods['homeLink.secret']({ logId: 'cd'.repeat(32), origin: 'https://notes.example.test', pageId: 'notes', seal: host.homeSeal }));
  const { secret } = await homeMethods['homeLink.secret']({ logId: host.logId ?? '', origin: 'https://notes.example.test', pageId: 'notes', seal: host.homeSeal });
  assert.equal((await homeMethods['homeLink.secret']({ logId: host.logId ?? '', origin: 'https://notes.example.test' })).secret, secret, 'Home keeps the page\'s secret');
  const unlocked = await mine['admission.keyring.unlock'](secret);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual((phone.app.topic('notes') as NoteItem[]).map(n => n.text), ['written by the agent']);
  await phone.app.close();
  await homeDevice.app.close();
});

test('Home stands in for a keyring when the owner\'s device links the page right after joining, before it holds the page keys', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const inbox = await createWrapKeyPair();
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before Home' } })).finalized();
  assert.equal(host.homeSeal, null, 'no Home yet');
  // Home now exists; the owner's first device opens the page while the agent runs
  host.setHomeInbox(inbox.publicKey);
  const laptop = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  assert.equal(host.homeSeal, null, 'the laptop waits for its own keys before linking');
  for (let i = 0; i < 20 && !host.homeSeal; i++) { await handKeys(agent); await laptop.app.sync(); await laptop.refreshRoles(); await new Promise(r => setTimeout(r, 200)); }
  assert.ok(host.homeSeal, 'the page linked itself to Home once the laptop held the keys');
  await agent.app.close();
  await laptop.app.close();
  const phone = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const { openHomeSeal } = await import('../../session/log-home-keyring.ts');
  const secret = await openHomeSeal({ logId: host.logId ?? '', seal: host.homeSeal, inbox });
  const unlocked = await admissionExtensions(phone.app).methods['admission.keyring.unlock'](bytesToHex(secret));
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual((phone.app.topic('notes') as NoteItem[]).map(n => n.text), ['before Home']);
  await phone.app.close();
});

test('a page opened before its owner had a Home links itself once Home publishes its key, without a reload; with no Home on its way it asks no more', { timeout: 120_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const inbox = await createWrapKeyPair();
  const open = async (coming: boolean) => {
    const host = pageHost(), asked = { pages: 0 }, fetch = host.fetchAs('acct:owner');
    host.setHomeComing(coming);
    const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
      fetch: (input, init) => { if (new URL(input instanceof Request ? input.url : input).pathname === '/_tendril/log/page') asked.pages += 1; return fetch(input, init); } });
    await page.background;
    return { host, page, asked };
  };
  const waiting = await open(true), apart = await open(false);
  assert.equal(waiting.host.homeSeal, null, 'no Home yet');
  // Home is made while both pages stay open
  for (const { host } of [waiting, apart]) { host.setHomeInbox(inbox.publicKey); host.setHomeComing(false); }
  for (let i = 0; i < 100 && !waiting.page.app.keyrings({ scope: 'home' }).length; i++) await new Promise(r => setTimeout(r, 200));
  assert.ok(waiting.host.homeSeal, 'the page sealed its Home keyring secret to Home');
  assert.equal(waiting.page.app.keyrings({ scope: 'home' }).length, 1, 'and admitted the keyring');
  assert.deepEqual([apart.host.homeSeal, apart.asked.pages], [null, 1], 'a page told of no Home on its way does not ask again');
  await waiting.page.app.close();
  await apart.page.app.close();
});

test('Home has one keyring per page: an agent and the owner\'s browser linking at once agree on the host\'s seal, and opening twice in one session links once', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before Home' } })).finalized();
  const laptop = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  for (let i = 0; i < 20 && laptop.app.status.awaitingKeys; i++) { await handKeys(agent); await laptop.app.sync(); }
  assert.equal(laptop.app.can('govern'), true);
  assert.equal(laptop.app.status.awaitingKeys, false, 'both devices hold the page keys');
  // Home appears: both administrators link at the same moment, the browser twice (open and a role refresh)
  host.setHomeInbox((await createWrapKeyPair()).publicKey);
  await Promise.all([agent.refreshRoles(), laptop.refreshRoles(), laptop.refreshRoles()]);
  for (let i = 0; i < 3; i++) { await agent.app.sync(); await laptop.app.sync(); }
  await Promise.all([agent.refreshRoles(), laptop.refreshRoles()]);
  await agent.app.sync(); await laptop.app.sync();
  // Keys by their first 8 hex digits, as the devices view shows them
  const keyrings = (app: TestPage['app']): string[] => (app.members() as LogMember[]).filter(m => m.keyringScope === 'home').map(m => m.principalHex.slice(0, 8));
  assert.ok(host.homeSeal);
  const sealedId = principalOfSubject(deviceSubjectOf(host.homeSeal.keyring));
  const sealed = sealedId.slice(0, 8);
  assert.deepEqual(keyrings(agent.app), [sealed], 'one keyring, the one the host\'s seal names');
  assert.deepEqual(keyrings(laptop.app), [sealed]);
  assert.equal((laptop.app.members() as LogMember[]).find(m => m.principalHex === sealedId)?.role, 'owner');
  await agent.app.close();
  await laptop.app.close();
});

test('a page with stray Home keyrings keeps only the one the host\'s seal names on its next open, and a removed one is replaced', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const { homeKeyringIdentity } = await import('../../session/log-home-keyring.ts');
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  host.setHomeInbox((await createWrapKeyPair()).publicKey);
  // The agent creates the page, links it to Home and gives it to its owner: Home's keyrings are
  // owners, so keeping them in step is the job of the owner's devices from then on
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  assert.deepEqual(await agent.background, { failures: [] });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'linked' } })).finalized();
  assert.ok(host.homeSeal);
  const sealed = principalOfSubject(deviceSubjectOf(host.homeSeal.keyring));
  const keyrings = (app: TestPage['app']): string[] => (app.members() as LogMember[]).filter(m => m.keyringScope === 'home').map(m => m.principalHex).sort();
  assert.deepEqual(keyrings(agent.app), [sealed]);
  assert.equal(agent.app.can('govern'), false, 'the agent handed the page to its owner');
  // Each open of the owner's laptop links the page to Home as its housekeeping, once it holds the keys
  const laptopStore = new MemoryBytesStore(), laptopIdentity = createLogIdentity();
  const openLaptop = async (): Promise<TestPage> => {
    const opened = await openLogPage({ base: BASE, store: laptopStore, imports, topics, builtins, syncIntervalMs: 0,
      fetch: host.fetchAs('acct:owner'), identity: laptopIdentity });
    assert.deepEqual(await opened.background, { failures: [] });
    return opened;
  };
  let laptop = await openLaptop();
  for (let i = 0; i < 20 && laptop.app.status.awaitingKeys; i++) { await handKeys(agent); await laptop.app.sync(); await new Promise(r => setTimeout(r, 200)); }
  assert.equal(laptop.app.can('govern'), true);
  // Two keyrings no seal names, as concurrent links left them before linking converged
  const strays: PrincipalId[] = [];
  for (const fill of ['11', '22']) {
    const stray = await homeKeyringIdentity(hexToBytes(fill.repeat(32)), laptop.app.logId);
    await laptop.app.admitMember({ principalHex: stray.publicKeyHex, role: 'owner', keyringScope: 'home', wrapKeyHex: bytesToHex(stray.wrapPublicKey) });
    strays.push(stray.id);
  }
  assert.equal(keyrings(laptop.app).length, 3);
  const [group] = [...laptop.app.session.authority.latest().registers.groups.keys()];
  const epochCount = (): number => laptop.app.session.authority.latest().registers.groups.get(group).epochs.size;
  const before = epochCount();
  await laptop.app.close();
  // The next open removes them, each removal rotating the page keys
  laptop = await openLaptop();
  assert.deepEqual(keyrings(laptop.app), [sealed]);
  assert.equal(principalOfSubject(deviceSubjectOf(host.homeSeal.keyring)), sealed, 'the seal stays');
  assert.equal(epochCount(), before + strays.length);
  const regs = await host.service.authorityRegisters(laptop.app.logId);
  for (const stray of strays) assert.ok(regs.revoked.has(stray), 'the host holds each removal');
  // Disconnected from Home (its keyring removed): the next link seals and admits a new one in its place
  await laptop.app.removeDevice(sealed);
  await laptop.refreshRoles();
  const nextSealed = principalOfSubject(deviceSubjectOf(host.homeSeal.keyring));
  assert.notEqual(nextSealed, sealed);
  assert.deepEqual(keyrings(laptop.app), [nextSealed]);
  await laptop.app.close();
  await agent.app.close();
});

/** A page window and the Home pop-up it opens, as `askHome` sees them. */
function homeLinkWindows({ unlocked }: { unlocked: Promise<unknown> | { unlocked: boolean } }) {
  const listeners = new Set<HomeLinkListener>(), toHome: HomeLinkMessage[] = [];
  let opened: URL | null = null;
  const popup = { closed: false, close() { this.closed = true; }, postMessage: (message: HomeLinkMessage) => { toHome.push(message); } };
  const win = {
    location: { origin: 'https://page.example' },
    open: (url: string) => { opened = new URL(url); return popup; },
    addEventListener: (_type: string, listener: HomeLinkListener) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: HomeLinkListener) => { listeners.delete(listener); },
  };
  const logId = 'a'.repeat(64);
  const session = { extensions: { call: async (name: string, _args?: unknown) => (name === 'admission.state' ? { logId } : unlocked) } };
  const fromHome = (data: { type: string; secret?: string }) => {
    assert.ok(opened);
    const request = new URLSearchParams(opened.hash.slice(1)).get('request');
    for (const listener of [...listeners]) void listener({ source: popup, origin: 'https://home.example', data: { source: HOME_LINK_SOURCE, logId, request, ...data } });
  };
  return { win, session, popup, toHome, fromHome, opened: () => opened };
}

test('Home unlock: the view asking Home closes as the secret opens the keys, and Home still hears the page is done; closed before that, the request is cancelled', async () => {
  const { promise: unlocking, resolve: opens } = Promise.withResolvers<{ unlocked: boolean }>();
  const used = homeLinkWindows({ unlocked: unlocking });
  const asking = requestHomeUnlock(used.session, 'https://home.example/', { pageId: 'notes', win: fake(used.win) });
  while (!used.opened()) await new Promise(resolve => setTimeout(resolve, 1));
  used.fromHome({ type: 'secret', secret: 'b'.repeat(64) });
  // The keys arriving close the page's access view (and its request) before the unlock call returns
  asking.close();
  assert.equal(used.popup.closed, false, 'Home keeps its window to say the page opened');
  opens({ unlocked: true });
  await asking.ready;
  assert.deepEqual(used.toHome.at(-1), { source: HOME_LINK_SOURCE, logId: 'a'.repeat(64), request: new URLSearchParams(used.opened()?.hash.slice(1) ?? '').get('request'), type: 'done' });

  // Closed while Home has sent nothing yet: the request ends and Home's window closes
  const early = homeLinkWindows({ unlocked: { unlocked: true } });
  const cancelled = requestHomeUnlock(early.session, 'https://home.example/', { pageId: 'notes', win: fake(early.win) });
  while (!early.opened()) await new Promise(resolve => setTimeout(resolve, 1));
  cancelled.close();
  await assert.rejects(cancelled.ready, { code: 'HOME_CANCELLED' });
  assert.equal(early.popup.closed, true);
  assert.equal(early.toHome.some(m => m.type === 'done'), false);

  // With the page log given, Home opens within the click, before any call to the page's Worker
  const direct = homeLinkWindows({ unlocked: { unlocked: true } });
  const calls: string[] = [];
  const call = direct.session.extensions.call;
  Object.assign(direct.session.extensions, { call: (name: string, args: unknown) => { calls.push(name); return Reflect.apply(call, undefined, [name, args]); } });
  const now = requestHomeUnlock(direct.session, 'https://home.example/', { pageId: 'notes', logId: 'a'.repeat(64), win: fake(direct.win) });
  assert.equal(direct.opened()?.origin, 'https://home.example', 'opened in the same task as the click');
  assert.deepEqual(calls, []);
  now.close();
  await assert.rejects(now.ready, { code: 'HOME_CANCELLED' });
});

test('a page made while its owner has a Home is linked to it in the request that makes it', async t => {
  const host = pageHost();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const { homeKeyringIdentity, openHomeSeal } = await import('../../session/log-home-keyring.ts');
  const inbox = await createWrapKeyPair();
  host.setHomeInbox(inbox.publicKey);
  const calls: (string | undefined)[] = [], owner = host.fetchAs('acct:owner');
  const opened = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins: createBuiltinRuntime(), syncIntervalMs: 0, privateLog: true,
    groups: { shared: { members: ['owner', 'agents'] }, own: { members: ['owner'] } },
    fetch: async (input, init) => { calls.push(new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname.split('/').at(-1)); return owner(input, init); } });
  t.after(() => opened.app.close());
  // What the host holds the moment the page exists, before anything the device does after
  const made = calls.indexOf('openLog'), seal = host.homeSeal;
  assert.ok(seal, 'the seal came with the log');
  assert.ok(!calls.slice(0, made).includes('home-seal'));
  assert.ok(host.logId);
  const secret = await openHomeSeal({ logId: host.logId, seal, inbox });
  const keyring = await homeKeyringIdentity(secret, host.logId);
  const regs = await host.service.authorityRegisters(host.logId);
  assert.equal(pageRoleOf(await host.service.heldGenesis(host.logId), regs, keyring.id), 'owner');
  const wanted = [...regs.groups.entries()].map(([group, g]) => ({ group, epoch: g.currentEpoch, recipientHex: keyring.id }));
  const held = await opened.app.session.lockboxPresence(wanted);
  assert.equal(wanted.length, 3);
  assert.ok(wanted.every(w => held.has(`${w.group}@${w.epoch}:${w.recipientHex}`)), 'Home, an owner of the page, opens each of its areas');
  // And nothing is left to do about it
  assert.deepEqual(await opened.background, { failures: [] });
  assert.ok(!calls.includes('home-seal'), 'no request of its own');
  assert.equal(host.homeSeal, seal);
  assert.equal(opened.app.keyrings({ scope: 'home' }).length, 1);
});

test('a new Home takes its person’s choice while its programs are still on their way, and has them all once it is bound', { timeout: 60_000 }, async () => {
  const host = pageHost(), builtins = createBuiltinRuntime();
  /** A host that takes no program until `send`; while `gone`, this device reaches no host. */
  let send = (): void => {}, gone = false;
  const wait = (): Promise<void> => new Promise<void>(resolve => { send = resolve; });
  let sent = wait();
  const open = (store: MemoryBytesStore, at = host): Promise<TestPage> => {
    const asOwner = at.fetchAs('acct:owner');
    return openLogPage({ base: BASE, store, imports, topics, builtins, syncIntervalMs: 0, bindLater: true, fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path.endsWith('/putContent')) await sent;
      if (gone) throw new TypeError('Failed to fetch');
      const answer = await asOwner(input, init);
      return path === '/_tendril/log/page' ? Response.json({ ...await answer.json() as object, home: true }) : answer;
    } });
  };
  const store = new MemoryBytesStore();
  const first = await open(store);
  assert.equal(first.created, true);
  assert.equal(first.app.isMember(), true);
  const bindings = (page: TestPage): string[] => [...page.app.session.authority.latest().registers.bindings.keys()];
  assert.deepEqual(bindings(first), [], 'no topic is bound yet');
  const saved: string[] = [];
  const home = homeExtensions(first.app, { identity: first.identity, backup: fake(async (input?: BackupInput) => {
    if (!input) return { accountStorage: true, passkeyStorage: true, hosted: saved.length > 0, passkey: false };
    saved.push(input.action);
    return { saved: true };
  }) });
  await home.methods['homeRecovery.enable']('cd'.repeat(32), { hosted: true });
  assert.deepEqual(saved, ['save-hosted']);
  assert.deepEqual(bindings(first), []);

  // The person leaves before the programs are there: the next open puts them on the log
  gone = true;
  send();
  await first.app.close();
  await assert.rejects(first.bound);
  gone = false;
  const again = await open(store);
  assert.equal(again.created, false);
  await again.bound;
  assert.deepEqual(bindings(again).sort(), Object.keys(topics).sort());
  assert.equal((await admissionExtensions(again.app).methods['admission.state']()).homeRecoveryEnabled, true);
  await again.app.close();

  // One that stays has them once it is bound
  sent = wait();
  const stays = await open(new MemoryBytesStore(), pageHost());
  assert.deepEqual(bindings(stays), []);
  send();
  await stays.bound;
  assert.deepEqual(bindings(stays).sort(), Object.keys(topics).sort());
  await stays.app.close();
});
