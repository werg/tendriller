// Real Chronolog Personal Home integration test for `homeVault` + `homeFacets`:
//   1. `homeVault` is sealed to the Vault Provers: a daily `'delegated'` device reads the key groups
//      but has no box, cannot decrypt `s_lasting`, and cannot make itself a Vault Prover.
//   2. Guardian recovery keyring automatically receives `keys:<vaultGroup>` via `keyringReadsGroups`.
//   3. Zero-leak `PublicSeatsBundle` local witness derivation + ML-KEM-768 HPKE seasonal delegation:
//      daily `'delegated'` device unwraps its seasonal pass and answers `chronolog/home-signin/v1`
//      producing the exact same deterministic ZK mark `M` as the Vault Prover with an unlinkable key.
//   4. Two-path recovery: rotating `s_changing` preserves `M` and emits a verified
//      `ZkDeviceRevocationProof`; emergency `s_lasting` rotation clears stale delegations and yields M'.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex } from '@chronolog/peer-session';
import {
  LogService,
  MemoryBytesStore,
  connectLogService,
  createBuiltinRuntime,
  createLogIdentity,
  createLogServiceHandler,
  decodeLogValue,
  encodeLogWire,
} from '@chronolog/peer-session/log-service';
import { LogEntrance } from '@chronolog/peer-session/entrance';
import {
  AUDIENCE_CURRENT_MEMBER,
  FULL_FACET_CAPS,
  MembershipRoll,
  createSignInChallenge,
  hexToBytes,
  verifySignInWithHome,
  verifyZkDeviceRevocation,
} from '@chronolog/peer-session/home-identity';
import { openLogPage } from '../session/log-page.ts';
import { homeExtensions } from '../session/log-home.ts';

const HOME_BASE = 'https://alice.home.test/';
const ACCOUNT_ID = 'acct:alice';

type HomeBackup = Parameters<typeof homeExtensions>[1]['backup'];

interface VaultTopicState {
  boxes?: Record<string, unknown>;
}

interface FacetsTopicState {
  devices?: Record<string, { revokedAtMs?: number }>;
  deviceKeys?: Record<string, unknown>;
  delegations?: Record<string, unknown>;
}

/** Minimal in-memory Chronolog page host (no temp dirs, real LogService). */
function createHomeHost(clock: { now: number }, { owner }: { owner: string }) {
  const identity = createLogIdentity();
  const service = new LogService({
    identity,
    origins: origin => origin.endsWith('.test'),
    store: new MemoryBytesStore(),
    now: () => clock.now,
  });
  const handler = createLogServiceHandler(
    { call: async (method, args) => Reflect.apply(Reflect.get(service, method) as (...callArgs: unknown[]) => unknown, service, args) },
    { prefix: '/_tendril/log' },
  );
  let logId: string | null = null;

  const fetchAs = (account: string | null) => async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      let genesisWire: string | undefined;
      if (logId) {
        try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* not yet held */ }
      }
      return Response.json({
        logId,
        ...(genesisWire ? { genesisWire } : {}),
        issuerPublicKeyHex: identity.publicKeyHex,
        anchorKeyHex: identity.publicKeyHex,
        finality: 'host',
        accountId: account,
        role: account === owner ? 'owner' : account ? 'guest' : null,
      });
    }
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await request.json() as { deviceHex: string };
      if (!account) return new Response('Unauthorized', { status: 401 });
      return Response.json(service.issueJoinAttestation(logId!, { deviceHex, accountId: account, issuedAtMs: clock.now }));
    }
    const res = await handler(request);
    if (!res) return new Response('Not found', { status: 404 });
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      const decoded = decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } };
      logId = decoded.result?.logId ?? logId;
    }
    return res;
  };

  return { service, fetchAs, get logId() { return logId; } };
}

/** Poll until `check()` returns truthy, syncing sessions on each tick. */
async function until(check: () => unknown | Promise<unknown>, label: string, { timeoutMs = 15_000, stepMs = 40 } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/** A Home on its own host, and a way to open it on one more device of an account. */
async function homeDevices() {
  const homeDomain = await import('../docs/tutorial/templates/home/domain.ts');
  const builtins = createBuiltinRuntime();
  const clock = { now: Date.now() };
  const host = createHomeHost(clock, { owner: ACCOUNT_ID });

  const openHomeDevice = async (account: string) => {
    const opened = await openLogPage({
      base: HOME_BASE,
      store: new MemoryBytesStore(),
      imports: homeDomain.imports,
      topics: homeDomain.topics,
      groups: homeDomain.groups,
      definition: homeDomain.definition,
      builtins,
      settlement: { quietMs: 2_000, intervalMs: 20 },
      syncIntervalMs: 50,
      fetch: host.fetchAs(account),
      now: () => clock.now,
    });
    const backup = (async () => ({})) as unknown as HomeBackup;
    const ext = homeExtensions(opened.app, {
      identity: opened.identity,
      backup,
    });
    return { ...opened, methods: ext.methods };
  };
  return { clock, host, openHomeDevice };
}

test('Personal Home homeVault isolation, guardian vault backup, HPKE seasonal ZK delegation, and two-path rotation', { timeout: 120_000 }, async t => {
  const { clock, host, openHomeDevice } = await homeDevices();

  // 1. Device A: Creator / Vault Prover opens Personal Home
  const vaultProver = await openHomeDevice(ACCOUNT_ID);
  t.after(() => vaultProver.app.close().catch(() => {}));

  const vaultGroup = vaultProver.app.groupOfTopic('homeVault');
  const accessGroup = vaultProver.app.groupOfTopic('homeFacets');
  assert.ok(vaultGroup, 'homeVault belongs to a dedicated key group');
  assert.ok(accessGroup, 'homeFacets belongs to the access key group');
  assert.notEqual(vaultGroup, accessGroup, 'vault and access must be distinct encrypted key groups');
  assert.equal(vaultProver.app.holdsGroup(vaultGroup), true, 'creator/vault prover holds keys:vault');

  // Initialize Membership Roll and Home vault
  const roll = MembershipRoll.create('roll:namlu-test-v1');
  t.after(() => roll.release());

  const initRes = await vaultProver.methods['homeFacets.initVault']({
    rollOrigin: 'https://namlu.test',
    rollLogId: roll.rollLogId,
    seat: 0,
    accountId: ACCOUNT_ID,
    handle: 'alice',
    label: 'Vault Laptop',
  });
  assert.equal(initRes.seat, 0);
  assert.equal(initRes.changingDigestHex.length, 64);
  assert.equal(initRes.lastingDigestHex.length, 64);

  // Admit Alice into the Membership Roll using ONLY her commitments (never raw secrets!)
  roll.admitMember({
    accountId: ACCOUNT_ID,
    homeLogId: vaultProver.app.logId,
    deviceKeyIdHex: initRes.deviceKeyIdHex,
    changingDigest: hexToBytes(initRes.changingDigestHex),
    lastingDigest: hexToBytes(initRes.lastingDigestHex),
    paidUntilMs: clock.now + 90 * 24 * 60 * 60 * 1000,
    standing: true,
    atMs: clock.now,
  });

  // Sync zero-leak PublicSeatsBundle into homeFacets
  const synced = await vaultProver.methods['homeFacets.syncRoll']({
    rollOrigin: 'https://namlu.test',
    rollInfo: { rollLogId: roll.rollLogId, signerPublicKeyHex: roll.signerPublicKeyHex },
    publicSeatsBundle: roll.exportPublicSeatsBundle(),
  });
  assert.equal(synced.seatsCount, 1);
  assert.equal(synced.rollLogId, roll.rollLogId);

  // Ensure raw secrets NEVER appear in homeFacets.status() or homeVaultSummary query
  const proverStatus = await vaultProver.methods['homeFacets.status']();
  assert.equal(proverStatus.holdsVault, true);
  assert.equal(proverStatus.tier, 'vault_prover');
  assert.equal(proverStatus.vaultInitialized, true);
  assert.equal('changingSecretHex' in (proverStatus.vault ?? {}), false, 'status() must never leak s_changing');
  assert.equal('lastingSecretHex' in (proverStatus.vault ?? {}), false, 'status() must never leak s_lasting');

  // 2. Guardian setup AUTOMATICALLY grants keys:vault AND seals ML-KEM-768 vault box (no manual syncVaultRecovery needed!)
  const g1 = createLogIdentity();
  const g2 = createLogIdentity();
  const guardSetup = await vaultProver.methods['recovery.setup']({
    guardians: [
      { publicKeyHex: g1.publicKeyHex, wrapKeyHex: bytesToHex(g1.wrapPublicKey), label: 'Ana' },
      { publicKeyHex: g2.publicKeyHex, wrapKeyHex: bytesToHex(g2.wrapPublicKey), label: 'Ben' },
    ],
    threshold: 2,
    delayMs: 0,
  });
  assert.ok('guardians' in guardSetup && guardSetup.guardians?.keyringHex, 'guardians configured');
  assert.equal(
    vaultProver.app.holdsGroup(vaultGroup, guardSetup.guardians.keyringHex),
    true,
    'guardian recovery keyring automatically receives keys:vault',
  );
  const statusWithGuardians = await vaultProver.methods['homeFacets.status']();
  assert.equal(statusWithGuardians.guardianRecoveryCoversVault, true, 'recovery.setup auto-syncs guardian ML-KEM-768 vault box');

  // enrollmentBundle exposes ONLY public commitments for Namlu /account linking (never raw secrets)
  const enrollBundle = await vaultProver.methods['homeFacets.enrollmentBundle']();
  assert.equal(enrollBundle.homeLogId, vaultProver.app.logId);
  assert.equal(enrollBundle.changingDigestHex, initRes.changingDigestHex);
  assert.equal(enrollBundle.lastingDigestHex, initRes.lastingDigestHex);
  assert.equal('changingSecretHex' in enrollBundle, false);
  assert.equal('lastingSecretHex' in enrollBundle, false);

  // Verify raw homeVault topic NEVER contains plaintext s_changing or s_lasting!
  const rawVaultTopic = vaultProver.app.topic('homeVault') as VaultTopicState;
  assert.equal('changingSecretHex' in rawVaultTopic, false, 'homeVault on-log MUST NOT contain plaintext s_changing');
  assert.equal('lastingSecretHex' in rawVaultTopic, false, 'homeVault on-log MUST NOT contain plaintext s_lasting');
  assert.ok(rawVaultTopic.boxes?.[`recovery:${guardSetup.guardians.keyringHex}`], 'guardian recovery box exists in homeVault');

  // 3. Device B: Daily Delegated owner device joins Home via host attestation
  const dailyDevice = await openHomeDevice(ACCOUNT_ID);
  t.after(() => dailyDevice.app.close().catch(() => {}));

  await until(async () => {
    await vaultProver.app.sync();
    await dailyDevice.app.sync();
    return dailyDevice.app.isMember() && dailyDevice.app.holdsGroup(accessGroup) && Boolean(dailyDevice.app.topic('homeFacets'));
  }, 'daily device joins Home and receives access group (homeFacets)');

  // Verify strict cryptographic vault isolation: even as a Home owner device, dailyDevice has NO HPKE box
  // in homeVault, CANNOT decrypt s_lasting/s_changing, and holdsVault === false!
  assert.equal(dailyDevice.app.holdsGroup(accessGroup), true, 'daily device holds keys:access');
  const dailyPreStatus = await dailyDevice.methods['homeFacets.status']();
  assert.equal(dailyPreStatus.holdsVault, false, 'daily device MUST NOT hold a vault box');
  assert.equal(dailyPreStatus.tier, 'daily_delegated');
  assert.equal(dailyPreStatus.vault, null, 'daily device MUST NOT decrypt homeVault / s_lasting');
  const dailyRawVault = dailyDevice.app.topic('homeVault') as VaultTopicState | null | undefined;
  assert.equal(dailyRawVault?.boxes?.[dailyPreStatus.deviceId], undefined, 'no vault box sealed for daily device');

  // Register daily device in homeFacets as daily_delegated
  await vaultProver.methods['homeFacets.registerDevice']({
    deviceId: dailyPreStatus.deviceId,
    label: 'Daily Phone',
    homeKeyIdHex: dailyPreStatus.homeKeyIdHex,
    homePublicKeyHex: dailyPreStatus.homePublicKeyHex,
    wrapPublicKeyHex: dailyPreStatus.wrapPublicKeyHex,
    tier: 'daily_delegated',
    principalHex: dailyDevice.app.id,
  });

  // Enforcing role invariant: daily_delegated device can NEVER be granted role 'prover'
  await assert.rejects(
    vaultProver.methods['homeFacets.setDeviceFacet']({
      deviceId: dailyPreStatus.deviceId,
      facetId: 'private-0',
      role: 'prover',
      caps: { ...FULL_FACET_CAPS, push: false },
    }),
    { code: 'DELEGATED_DEVICE_CANNOT_PROVE' },
  );

  // Grant daily device delegated access to private-0 (Read · Write · No Push)
  const dailyCaps = { ...FULL_FACET_CAPS, push: false };
  await vaultProver.methods['homeFacets.setDeviceFacet']({
    deviceId: dailyPreStatus.deviceId,
    facetId: 'private-0',
    role: 'delegated',
    caps: dailyCaps,
  });

  // 4. Daily device publishes ONLY its derived public key for (private-0, place, season)
  const place = 'space:11111111-1111-4111-8111-111111111111';
  const season = '2026-W52';
  const seasonEndMs = clock.now + 7 * 24 * 60 * 60 * 1000;

  await until(async () => {
    await dailyDevice.app.sync();
    return Boolean((dailyDevice.app.topic('homeFacets') as FacetsTopicState | undefined)?.devices?.[dailyPreStatus.deviceId]);
  }, 'daily device sees its registration');

  const publishedKey = await dailyDevice.methods['homeFacets.prepareDelegationKey']({
    facetId: 'private-0',
    place,
    season,
  });
  assert.equal(publishedKey.deviceId, dailyPreStatus.deviceId);
  assert.equal(publishedKey.keyIdHex.length, 64);

  await until(async () => {
    await vaultProver.app.sync();
    return Boolean((vaultProver.app.topic('homeFacets') as FacetsTopicState | undefined)?.deviceKeys?.[`${dailyPreStatus.deviceId}:private-0:${place}:${season}`]);
  }, 'vault prover sees daily device published facet public key');

  // Vault Prover mints HPKE-sealed seasonal ZK credential 100% locally from PublicSeatsBundle
  const minted = await vaultProver.methods['homeFacets.mintSeasonalDelegations']({
    facetId: 'private-0',
    place,
    season,
    seasonEndMs,
    targetDeviceIds: [dailyPreStatus.deviceId],
    audience: AUDIENCE_CURRENT_MEMBER,
    validAtMs: clock.now,
  });
  assert.equal(minted.minted.length, 1);
  assert.equal(minted.skipped.length, 0);

  // Daily device syncs and unwraps its HPKE-sealed seasonal pass to answer Sign in with Home
  await until(async () => {
    await dailyDevice.app.sync();
    return Boolean((dailyDevice.app.topic('homeFacets') as FacetsTopicState | undefined)?.delegations?.[`${dailyPreStatus.deviceId}:private-0:${place}:${season}`]);
  }, 'daily device receives HPKE-sealed seasonal delegation');

  // Re-verify daily device still NEVER holds a sealed homeVault box or s_lasting
  const dailyMidStatus = await dailyDevice.methods['homeFacets.status']();
  assert.equal(dailyMidStatus.holdsVault, false);
  assert.equal(dailyMidStatus.vault, null);
  assert.equal((dailyDevice.app.topic('homeVault') as VaultTopicState | undefined)?.boxes?.[dailyPreStatus.deviceId], undefined);

  const challengeDaily = createSignInChallenge({
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    nowMs: clock.now,
  });
  const dailyAssertion = await dailyDevice.methods['homeFacets.answerChallenge']({
    challenge: challengeDaily,
    facetId: 'private-0',
    displayLabel: 'Oak Neighbor',
    validAtMs: clock.now,
  });
  const dailyVerified = await verifySignInWithHome(challengeDaily, dailyAssertion, { nowMs: clock.now });
  if (!dailyVerified.ok) throw new Error('reason' in dailyVerified ? dailyVerified.reason : 'daily verification failed');
  assert.equal(dailyVerified.ok, true, 'daily delegated device ZK assertion verifies cleanly');
  // As the pages do it: the daily device asks for a pass to another place, a device with the vault sees that and makes it, and then nobody asks any more
  const otherPlace = 'space:22222222-2222-4222-8222-222222222222';
  const asked = await dailyDevice.methods['homeFacets.prepareDelegationKey']({ facetId: 'private-0', place: otherPlace });
  const seen = async () => { await vaultProver.app.sync(); return vaultProver.methods['homeFacets.status'](); };
  await until(async () => (await seen()).passRequests.length === 1, 'vault prover sees who asks for a pass');
  assert.deepEqual((await seen()).passRequests, [{ deviceId: dailyPreStatus.deviceId, facetId: 'private-0', place: otherPlace, season: asked.season }]);
  assert.equal((await seen()).season, asked.season);
  assert.equal((await vaultProver.methods['homeFacets.mintSeasonalDelegations']({
    facetId: 'private-0', place: otherPlace, season: asked.season, seasonEndMs, targetDeviceIds: [dailyPreStatus.deviceId], validAtMs: clock.now,
  })).minted.length, 1);
  assert.deepEqual((await seen()).passRequests, []);

  // Vault Prover answers a fresh challenge for the SAME place & facet directly from homeVault
  const challengeProver = createSignInChallenge({
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    nowMs: clock.now,
  });
  const proverAssertion = await vaultProver.methods['homeFacets.answerChallenge']({
    challenge: challengeProver,
    facetId: 'private-0',
    season,
    seasonEndMs,
    validAtMs: clock.now,
  });
  const proverVerified = await verifySignInWithHome(challengeProver, proverAssertion, { nowMs: clock.now });
  if (!proverVerified.ok) throw new Error('reason' in proverVerified ? proverVerified.reason : 'prover verification failed');
  assert.equal(proverVerified.ok, true, 'vault prover ZK assertion verifies cleanly');

  // Same deterministic ZK mark M and pseudonym UUID, different unlinkable device keys!
  assert.equal(dailyVerified.identity.markHex, proverVerified.identity.markHex, 'daily device and vault prover share exact same mark M');
  assert.equal(dailyVerified.identity.subjectId, proverVerified.identity.subjectId, 'daily device and vault prover share exact same pseudonym UUID');
  assert.notEqual(dailyVerified.identity.deviceKeyIdHex, proverVerified.identity.deviceKeyIdHex, 'device keys are distinct and unlinkable');
  assert.equal(dailyVerified.identity.caps.push, false, 'daily device attenuated caps (push: false) are enforced in ZK proof');
  const originalMarkHex = proverVerified.identity.markHex;

  // 5. Path 1 Recovery: rotate s_changing -> revokes daily device, emits valid ZkDeviceRevocationProof, preserves M!
  const rotChanging = await vaultProver.methods['homeFacets.rotateChangingSecret']({
    removeDeviceId: dailyPreStatus.deviceId,
    validAtMs: clock.now,
  });
  assert.equal(rotChanging.lastingGeneration, 1, 'rotating s_changing keeps lastingGeneration unchanged');
  assert.equal(rotChanging.revokedDeviceId, dailyPreStatus.deviceId);

  // Commit new changingDigest on the Roll and sync updated PublicSeatsBundle
  roll.rotateChangingSecret(0, hexToBytes(rotChanging.newChangingDigestHex), undefined, clock.now);
  await vaultProver.methods['homeFacets.syncRoll']({
    rollOrigin: 'https://namlu.test',
    rollInfo: { rollLogId: roll.rollLogId, signerPublicKeyHex: roll.signerPublicKeyHex },
    publicSeatsBundle: roll.exportPublicSeatsBundle(),
  });

  // Emit anonymous mid-season per-device revocation proof targeting the daily device's facet key
  const revocationProof = await vaultProver.methods['homeFacets.createDeviceRevocationProof']({
    facetId: 'private-0',
    place,
    seasonEndMs,
    targetDeviceKeyIdHex: dailyVerified.identity.deviceKeyIdHex,
    audience: AUDIENCE_CURRENT_MEMBER,
    validAtMs: clock.now,
  });
  const revocationChecked = await verifyZkDeviceRevocation(revocationProof, {
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
  });
  assert.equal(revocationChecked.ok, true, 'anonymous ZkDeviceRevocationProof verifies cleanly');
  assert.equal(revocationProof.markHex, originalMarkHex, 'revocation targets the exact preserved mark M');

  // Vault Prover still produces the EXACT SAME mark M after s_changing rotation
  const challengeAfterChanging = createSignInChallenge({
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    nowMs: clock.now,
  });
  const afterChangingAssertion = await vaultProver.methods['homeFacets.answerChallenge']({
    challenge: challengeAfterChanging,
    facetId: 'private-0',
    season,
    seasonEndMs,
    validAtMs: clock.now,
  });
  const afterChangingVerified = await verifySignInWithHome(challengeAfterChanging, afterChangingAssertion, { nowMs: clock.now });
  if (!afterChangingVerified.ok) throw new Error('reason' in afterChangingVerified ? afterChangingVerified.reason : 'after-changing verification failed');
  assert.equal(afterChangingVerified.ok, true);
  assert.equal(afterChangingVerified.identity.markHex, originalMarkHex, 'rotating s_changing preserves deterministic mark M');

  // 6. Path 2 Recovery (Emergency Vault Compromise): rotate BOTH s_changing AND s_lasting -> fresh mark M'!
  const rotLasting = await vaultProver.methods['homeFacets.rotateLastingSecret']({});
  assert.equal(rotLasting.lastingGeneration, 2, 'emergency rotation increments lastingGeneration');
  assert.equal(rotLasting.clearedDelegations, true);
  const statusAfterEmergency = await vaultProver.methods['homeFacets.status']();
  assert.equal(statusAfterEmergency.delegations.length, 0, 'all stale seasonal delegations are cleared');

  roll.rotateLastingSecret(
    0,
    hexToBytes(rotLasting.newChangingDigestHex),
    hexToBytes(rotLasting.newLastingDigestHex),
    undefined,
    clock.now,
  );
  await vaultProver.methods['homeFacets.syncRoll']({
    rollOrigin: 'https://namlu.test',
    rollInfo: { rollLogId: roll.rollLogId, signerPublicKeyHex: roll.signerPublicKeyHex },
    publicSeatsBundle: roll.exportPublicSeatsBundle(),
  });

  const challengeAfterLasting = createSignInChallenge({
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    nowMs: clock.now,
  });
  const afterLastingAssertion = await vaultProver.methods['homeFacets.answerChallenge']({
    challenge: challengeAfterLasting,
    facetId: 'private-0',
    season,
    seasonEndMs,
    validAtMs: clock.now,
  });
  const afterLastingVerified = await verifySignInWithHome(challengeAfterLasting, afterLastingAssertion, { nowMs: clock.now });
  if (!afterLastingVerified.ok) throw new Error('reason' in afterLastingVerified ? afterLastingVerified.reason : 'after-lasting verification failed');
  assert.equal(afterLastingVerified.ok, true, 'fresh post-emergency assertion verifies cleanly');
  assert.notEqual(
    afterLastingVerified.identity.markHex,
    originalMarkHex,
    'emergency s_lasting rotation produces a brand-new unlinkable mark M′',
  );

  // 7. End-to-end Guardian Threshold Vault Recovery: a brand-new lost-everything device recovers
  //    Home via 2-of-2 guardians, automatically decrypts boxes['recovery:<guardianKeyring>'], becomes
  //    a Vault Prover, and produces the EXACT SAME post-emergency mark M′ with zero other devices online!
  const expectedMarkAfterEmergency = afterLastingVerified.identity.markHex;
  clock.now += 5_000;
  await vaultProver.app.sync();
  await vaultProver.app.close();
  await dailyDevice.app.close();

  const lostDevice = await openHomeDevice(ACCOUNT_ID);
  t.after(() => lostDevice.app.close().catch(() => {}));
  assert.equal(lostDevice.app.status.awaitingKeys, true, 'lost device holds no Home keys yet');
  const reqInfo = await lostDevice.app.requestRecovery({
    label: 'Recovered Laptop',
    attestation: host.service.issueJoinAttestation(vaultProver.app.logId, {
      deviceHex: lostDevice.app.id,
      accountId: ACCOUNT_ID,
      issuedAtMs: clock.now,
    }),
  });
  clock.now += 5_000;
  const guardianHost = connectLogService(new URL('_tendril/log', HOME_BASE).href, { fetch: host.fetchAs(null), signals: false });
  for (const guardian of [g1, g2]) {
    const entrance = new LogEntrance({
      logId: vaultProver.app.logId,
      identity: guardian,
      host: guardianHost,
      now: () => clock.now,
    });
    await entrance.approveRecovery(lostDevice.app.id, { code: reqInfo.code });
  }
  const completed = await lostDevice.methods['recovery.complete']();
  assert.equal(completed.vaultRecovered, true, 'guardian recovery automatically decrypts and adopts homeVault');
  clock.now += 5_000;
  await until(async () => {
    await lostDevice.app.sync();
    return lostDevice.app.can('admin');
  }, 'guardian-recovered device settles into full owner/admin role');
  assert.equal(lostDevice.app.can('admin'), true, 'guardian-recovered device settles into full owner/admin role');
  const recoveredStatus = await lostDevice.methods['homeFacets.status']();
  assert.equal(recoveredStatus.holdsVault, true, 'recovered device holds its own sealed homeVault box');
  assert.equal(recoveredStatus.tier, 'vault_prover', 'recovered device is promoted to vault_prover');

  const challengeRecovered = createSignInChallenge({
    place,
    audience: AUDIENCE_CURRENT_MEMBER,
    rollLogId: roll.rollLogId,
    trustedRollSignerPublicKeyHex: roll.signerPublicKeyHex,
    nowMs: clock.now,
  });
  const recoveredAssertion = await lostDevice.methods['homeFacets.answerChallenge']({
    challenge: challengeRecovered,
    facetId: 'private-0',
    season,
    seasonEndMs,
    validAtMs: clock.now,
  });
  const recoveredVerified = await verifySignInWithHome(challengeRecovered, recoveredAssertion, { nowMs: clock.now });
  if (!recoveredVerified.ok) throw new Error('reason' in recoveredVerified ? recoveredVerified.reason : 'recovered verification failed');
  assert.equal(
    recoveredVerified.identity.markHex,
    expectedMarkAfterEmergency,
    'guardian-recovered Vault Prover preserves exact mark M′',
  );

  // 8. Recovery-code Vault Recovery: homeRecovery.enable auto-seals vault box & homeRecovery.open decrypts it!
  const recoveryCode = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  await lostDevice.methods['homeRecovery.enable'](recoveryCode);
  clock.now += 5_000;
  await lostDevice.app.sync();
  const codeDevice = await openHomeDevice(ACCOUNT_ID);
  t.after(() => codeDevice.app.close().catch(() => {}));
  await until(async () => {
    await lostDevice.app.sync();
    await codeDevice.app.sync();
    return codeDevice.app.isMember();
  }, 'code recovery device admitted via host attestation');
  const codeOpen = await codeDevice.methods['homeRecovery.open'](recoveryCode);
  assert.equal(codeOpen.recovered, true);
  assert.equal(codeOpen.vaultRecovered, true, 'homeRecovery.open decrypts homeVault recovery box');
  const codeStatus = await codeDevice.methods['homeFacets.status']();
  assert.equal(codeStatus.holdsVault, true);
  assert.equal(codeStatus.tier, 'vault_prover');
});

test("only a vault holder changes who holds the vault, and a Home's first administrator can start one", { timeout: 60_000 }, async t => {
  const { clock, openHomeDevice } = await homeDevices();
  const holder = await openHomeDevice(ACCOUNT_ID);
  t.after(() => holder.app.close().catch(() => {}));

  const fresh = await holder.methods['homeFacets.status']();
  assert.equal(fresh.holdsVault, false);
  assert.equal(fresh.canInitVault, true, 'the page offers to start the vault while nobody holds one');
  await holder.methods['homeFacets.initVault']({ rollLogId: 'roll:test', seat: 0, accountId: ACCOUNT_ID, handle: 'alice' });
  const held = await holder.methods['homeFacets.status']();
  assert.equal(held.canInitVault, false);
  await assert.rejects(
    holder.methods['homeFacets.initVault']({ rollLogId: 'roll:test', seat: 1, accountId: ACCOUNT_ID }),
    { code: 'VAULT_ALREADY_INITIALIZED' },
  );

  const daily = await openHomeDevice(ACCOUNT_ID);
  t.after(() => daily.app.close().catch(() => {}));
  await until(async () => {
    await holder.app.sync();
    await daily.app.sync();
    return Boolean((daily.app.topic('homeFacets') as FacetsTopicState | undefined)?.devices?.[held.deviceId]);
  }, 'the daily device reads who holds the vault');
  const own = await daily.methods['homeFacets.status']();
  assert.equal(own.canInitVault, false, 'a second device is not offered to start another vault');
  await assert.rejects(
    daily.methods['homeFacets.initVault']({ rollLogId: 'roll:test', seat: 0, accountId: ACCOUNT_ID }),
    { code: 'VAULT_ACCESS_REQUIRED' },
  );

  // Straight to the log, as a program that took over the daily device would write
  const write = async (command: string, args: Record<string, unknown>, topic = 'homeFacets') => {
    const outcome = await (await daily.app.write(topic, command, { command, arguments: args })).materialized();
    return outcome.outcome === 'accepted' ? 'accepted' : outcome.rejectionCode;
  };
  const keys = { homeKeyIdHex: own.homeKeyIdHex, homePublicKeyHex: own.homePublicKeyHex, wrapPublicKeyHex: own.wrapPublicKeyHex };
  const me = { deviceId: own.deviceId, label: 'Phone', ...keys, principalHex: daily.app.id };
  const caps = { ...FULL_FACET_CAPS };
  assert.equal(await write('register_device', { ...me, tier: 'vault_prover' }), 'vault_prover_required', 'no device names itself a holder');
  assert.equal(await write('register_device', { ...me, deviceId: held.deviceId, tier: 'daily_delegated' }), 'vault_prover_required', "nor puts its keys in the holder's place");
  assert.equal(await write('revoke_device', { deviceId: held.deviceId }), 'vault_prover_required');
  assert.equal(await write('register_device', { ...me, tier: 'daily_delegated' }), 'accepted', 'a device lists itself');
  assert.equal(await write('set_grant', { deviceId: own.deviceId, facetId: 'private-0', role: 'delegated', caps }), 'vault_prover_required');
  assert.equal(await write('create_facet', { facetId: 'private-0', label: 'Mine', kind: 'zk_pseudonym', slot: 7, saltHex: '0'.repeat(64), defaultCaps: caps }), 'vault_prover_required');
  const keyFor = (deviceId: string) => ({ deviceId, facetId: 'private-0', place: 'space:x', season: 's1', publicKeyHex: own.homePublicKeyHex, keyIdHex: own.homeKeyIdHex });
  assert.equal(await write('put_device_key', keyFor(held.deviceId)), 'vault_prover_required');
  assert.equal(await write('put_device_key', keyFor(own.deviceId)), 'accepted');
  assert.equal(await write('clear_delegations', {}), 'vault_prover_required');
  // It reads the vault's key group, as every device that governs Home does, and still puts nothing in the vault
  const dailyVaultGroup = daily.app.groupOfTopic('homeVault');
  assert.ok(dailyVaultGroup);
  assert.equal(daily.app.holdsGroup(dailyVaultGroup), true);
  const sealed = holder.app.topic('homeVault') as VaultTopicState;
  assert.equal(await write('set', { ...sealed, holders: [daily.app.id] }, 'homeVault'), 'vault_prover_required');
  assert.equal(await write('clear', {}, 'homeVault'), 'vault_prover_required');

  // What the holder seals next goes to the holder alone, and a revoked device does not come back by itself
  await until(async () => {
    await holder.app.sync();
    return Boolean((holder.app.topic('homeFacets') as FacetsTopicState | undefined)?.devices?.[own.deviceId]);
  }, 'the holder reads the daily device');
  await holder.methods['homeFacets.rotateChangingSecret']({ removeDeviceId: own.deviceId, validAtMs: clock.now });
  assert.deepEqual(Object.keys((holder.app.topic('homeVault') as VaultTopicState).boxes ?? {}), [held.deviceId]);
  await until(async () => {
    await daily.app.sync();
    return Boolean((daily.app.topic('homeFacets') as FacetsTopicState | undefined)?.devices?.[own.deviceId]?.revokedAtMs);
  }, 'the daily device reads that it is revoked');
  assert.equal(await write('register_device', { ...me, tier: 'daily_delegated' }), 'vault_prover_required');
  assert.equal(await write('register_device', { ...me, deviceId: 'another-name', tier: 'daily_delegated' }), 'vault_prover_required');
});

test('a holder lets a daily device hold the vault, and takes it away again', { timeout: 60_000 }, async t => {
  const { openHomeDevice } = await homeDevices();
  const laptop = await openHomeDevice(ACCOUNT_ID);
  t.after(() => laptop.app.close().catch(() => {}));
  await laptop.methods['homeFacets.initVault']({ rollLogId: 'roll:test', seat: 0, accountId: ACCOUNT_ID });
  const phone = await openHomeDevice(ACCOUNT_ID);
  t.after(() => phone.app.close().catch(() => {}));
  const laptopId = (await laptop.methods['homeFacets.status']()).deviceId;
  const both = async (check: () => unknown | Promise<unknown>, label: string) => until(async () => {
    await laptop.app.sync();
    await phone.app.sync();
    return check();
  }, label);
  type OpenedHome = Awaited<ReturnType<typeof openHomeDevice>>;
  const phoneEntry = async (on: OpenedHome) => (await on.methods['homeFacets.status']()).devices.find(d => d.deviceId === phoneId);
  await both(() => Boolean((phone.app.topic('homeFacets') as FacetsTopicState | undefined)?.devices?.[laptopId]), 'the phone reads the list');
  await phone.methods['homeFacets.registerDevice']({ tier: 'daily_delegated', label: 'Phone' });
  const own = await phone.methods['homeFacets.status']();
  const phoneId = own.deviceId;
  await both(async () => Boolean(await phoneEntry(laptop)), 'the laptop reads that the phone is listed');
  const listed = await phoneEntry(laptop);
  assert.ok(listed);
  assert.match(own.checkCode, /^(?:[0-9a-f]{4} ){4}[0-9a-f]{4}$/u);
  assert.equal(listed.checkCode, own.checkCode, 'both screens show the same code for the phone');

  const hold = (on: OpenedHome, deviceId: string, holdsVault: boolean, checkCode: string) => on.methods['homeFacets.setVaultHolder']({ deviceId, holdsVault, checkCode });
  await assert.rejects(hold(phone, phoneId, true, own.checkCode), { code: 'VAULT_ACCESS_REQUIRED' }, 'not the phone by itself');
  await assert.rejects(hold(laptop, phoneId, true, '0000 0000 0000 0000 0000'), { code: 'DEVICE_KEYS_CHANGED' });
  assert.equal((await phoneEntry(laptop))?.tier, 'daily_delegated', 'nothing changed');
  const laptopCode = (await laptop.methods['homeFacets.status']()).checkCode;
  await assert.rejects(hold(laptop, laptopId, false, laptopCode), { code: 'LAST_VAULT_HOLDER' });
  assert.equal((await laptop.methods['homeFacets.status']()).holdsVault, true);

  await hold(laptop, phoneId, true, own.checkCode);
  await both(async () => (await phone.methods['homeFacets.status']()).vaultInitialized, 'the phone opens the vault');
  const promoted = await phone.methods['homeFacets.status']();
  assert.equal(promoted.tier, 'vault_prover');
  assert.deepEqual([promoted.vault?.rollLogId, promoted.vault?.seat], ['roll:test', 0]);

  // Now the phone is a holder like the first, and may go on alone
  await hold(phone, laptopId, false, laptopCode);
  await both(async () => !(await laptop.methods['homeFacets.status']()).holdsVault, 'the laptop holds it no more');
  assert.deepEqual(Object.keys((phone.app.topic('homeVault') as VaultTopicState).boxes ?? {}), [phoneId]);
  await assert.rejects(hold(laptop, laptopId, true, laptopCode), { code: 'VAULT_ACCESS_REQUIRED' });
});
