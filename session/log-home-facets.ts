// Worker-RAM Home Facets & Vault Controller (`homeFacets.*` RPC methods on Personal Home).
//
// Security boundaries enforced strictly inside Worker RAM:
//   1. `vault` lives in Home's dedicated `vault` key group. A device that governs Home reads every key
//      group, so what keeps `s_lasting` from a `'daily_delegated'` device is that it is sealed to the
//      `vault_prover` devices alone, and that only one of those changes who they are (`app/home-facets`).
//   2. `access/facets` lives in Home's `access` key group (`agents: false`), readable by all owner Home devices.
//      It caches the verified zero-leak `PublicSeatsBundle`, device security tiers, facets, device×facet grants,
//      derived per-(facet, place, season) public keys, and ML-KEM-768 HPKE-sealed seasonal `DelegatedFacetBundle`s.
//   3. All raw secrets (`s_changing`, `s_lasting`, device master seed derived via HKDF from `identity.signingSeed`,
//      derived ML-DSA-65 facet keys, STARK proving, and HPKE open/seal) remain strictly inside Worker RAM.
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import {
  AUDIENCE_CURRENT_MEMBER,
  FULL_FACET_CAPS,
  HomeIdentity,
  bytesToHex,
  createDeviceIdentity,
  deriveFacetDeviceKey,
  hexToBytes,
  importHomeVaultState,
  memberChanging,
  memberLasting,
  openForDevice,
  openZkSeatWitnessFromPublicSeats,
  rotateVaultChangingSecret,
  rotateVaultLastingSecret,
  sealForDevice,
  signNamedSignIn,
  signZkPseudonymSignIn,
  verifyRollPoint,
} from '@chronolog/peer-session/home-identity';
import type {
  DelegatedFacetBundle,
  DeviceFacetRole,
  DeviceIdentity,
  FacetCaps,
  FacetKind,
  HomeSignInAssertion,
  HomeSignInChallenge,
  HomeVaultState,
  MlDsaKeyPair,
  NamedSeatProofPayload,
  PublicSeatsBundle,
  RollPoint,
  SealedEnvelope,
  ZkDeviceRevocationProof,
} from '@chronolog/peer-session/home-identity';
import { registersOf } from './log-grants.ts';
import { keysTarget } from './log-groups.ts';
import { confirmMemberKeys } from './log-member-keys.ts';
import type { LogApplicationSession, LogPrincipalIdentity, OwnerAccess } from './log-primitives.ts';

/** Decrypted vault secrets in Worker RAM (never stored plaintext on-log). */
export type StoredHomeVault = HomeVaultState & { readonly accountId: string; readonly handle: string | null };

/**
 * On-log double-encrypted `vault` state: outer Chronolog `vault` group + inner ML-KEM-768 HPKE
 * boxes sealed EXCLUSIVELY to designated `vault_prover` devices and recovery/guardian keyrings!
 */
export interface SealedHomeVaultRecord {
  version: 1;
  rollLogId: string;
  seat: number;
  accountId: string;
  handle: string | null;
  rotatedAtMs: number;
  lastingGeneration: number;
  /** The devices it is sealed to, by the key they sign Home with. */
  holders: string[];
  boxes: Record<string, SealedEnvelope>;
}

export interface StoredFacetDevice {
  deviceId: string;
  label: string;
  homeKeyIdHex: string;
  homePublicKeyHex: string;
  wrapPublicKeyHex: string;
  tier: 'vault_prover' | 'daily_delegated';
  principalHex: string;
  addedAtMs: number;
  revokedAtMs?: number;
}

export interface StoredFacet {
  facetId: string;
  label: string;
  kind: FacetKind;
  slot: number;
  saltHex: string;
  defaultCaps: FacetCaps;
  createdAtMs: number;
}

export interface StoredFacetGrant {
  deviceId: string;
  facetId: string;
  role: DeviceFacetRole;
  caps: FacetCaps;
  grantedAtMs: number;
  expiresAtMs?: number;
  revokedAtMs?: number;
}

export interface StoredDelegation {
  deviceId: string;
  facetId: string;
  place: string;
  season: string;
  seasonEndMs: number;
  markHex: string;
  pseudonymUuid: string;
  caps: FacetCaps;
  envelope: SealedEnvelope;
}

export interface StoredDeviceFacetKey {
  deviceId: string;
  facetId: string;
  place: string;
  season: string;
  publicKeyHex: string;
  keyIdHex: string;
  updatedAtMs: number;
}

export interface StoredRollCache {
  origin: string;
  rollLogId: string;
  signerPublicKeyHex: string;
  lastSyncedAtMs: number;
  publicSeatsBundle: PublicSeatsBundle | null;
}

export interface StoredHomeFacetsState {
  roll: StoredRollCache | null;
  devices: Record<string, StoredFacetDevice>;
  facets: Record<string, StoredFacet>;
  grants: Record<string, StoredFacetGrant>;
  delegations: Record<string, StoredDelegation>;
  deviceKeys: Record<string, StoredDeviceFacetKey>;
  recoveryKeyrings?: string[];
}

export interface HomeFacetsOptions {
  identity: LogPrincipalIdentity;
  fetch?: typeof globalThis.fetch;
  ensureZkSeatWasm?: (() => Promise<void>) | null;
  deviceLabel?: string;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const HEX_PUB = /^[0-9a-f]{3904}$/u;
const HEX_WRAP = /^[0-9a-f]{2368}$/u;
const DEVICE_KEY_OR_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const refused = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const randomHex32 = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

function safeOrigin(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return null;
  return url.origin;
}

/**
 * What a device shows of its own keys, and what every other device shows of its entry in the list: 20 hex digits
 * over the key it signs Home with and the two that the vault is sealed and proved with. A device writes its own
 * name into the list, so a person compares this before the vault is sealed to it.
 */
export async function deviceCheckCode(
  { principalHex, homePublicKeyHex, wrapPublicKeyHex }: { readonly principalHex: string; readonly homePublicKeyHex: string; readonly wrapPublicKeyHex: string },
): Promise<string> {
  const text = new TextEncoder().encode(['tendriller-home-device-v1', principalHex, homePublicKeyHex, wrapPublicKeyHex].join(':'));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', text));
  return (bytesToHex(digest).slice(0, 20).match(/.{4}/gu) ?? []).join(' ');
}

/**
 * Which devices wait for a pass this season: they have put out a key for a place, may use the pseudonym, and have no pass for it.
 */
function passRequestsOf(state: StoredHomeFacetsState, now: number) {
  const season = defaultSeason(now);
  return Object.values(state.deviceKeys)
    .filter(dk => {
      const grant = state.grants[`${dk.deviceId}:${dk.facetId}`], device = state.devices[dk.deviceId];
      return dk.season === season && device && !device.revokedAtMs && grant && !grant.revokedAtMs
        && (grant.expiresAtMs === undefined || grant.expiresAtMs > now)
        && !Object.values(state.delegations).some(d => d.deviceId === dk.deviceId && d.facetId === dk.facetId && d.place === dk.place && d.seasonEndMs > now);
    })
    .map(dk => ({ deviceId: dk.deviceId, facetId: dk.facetId, place: dk.place, season: dk.season }));
}

function defaultSeason(nowMs: number): string {
  return `season-${Math.floor(nowMs / WEEK_MS)}`;
}

/**
 * Derive this Home device's deterministic 32-byte facet master seed strictly in Worker RAM
 * from its Chronolog `identity.signingSeed` via HKDF-SHA256.
 */
async function deriveDeviceMasterSeed(signingSeed: Uint8Array, logId: string): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey('raw', Uint8Array.from(signingSeed), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: Uint8Array.from(hexToBytes(logId)),
      info: new TextEncoder().encode('tendriller/home-facets/device-master/v1'),
    },
    material,
    256,
  );
  return new Uint8Array(bits);
}

function readFacetsState(raw: unknown): StoredHomeFacetsState {
  const s = raw as Partial<StoredHomeFacetsState> | null | undefined;
  return {
    roll: s?.roll ?? null,
    devices: s?.devices ?? {},
    facets: s?.facets ?? {},
    grants: s?.grants ?? {},
    delegations: s?.delegations ?? {},
    deviceKeys: s?.deviceKeys ?? {},
  };
}

/**
 * Check a topic write result and throw a structured error if the reducer refused it.
 */
async function writeTopic(
  app: LogApplicationSession,
  topic: 'vault' | 'access/facets',
  command: string,
  args: Record<string, unknown>,
) {
  const handle = await app.write(topic, command, { command, arguments: args });
  const outcome = await handle.materialized();
  if (outcome && outcome.outcome !== 'accepted') {
    throw refused(outcome.rejectionCode || 'HOME_FACETS_WRITE_REJECTED', `Home rejected ${topic}.${command}: ${outcome.rejectionCode || 'rejected'}`);
  }
  return outcome;
}

/**
 * Build an in-memory `HomeIdentity` snapshot from `access/facets` + `vault` strictly inside Worker RAM.
 */
function buildHomeIdentity(homeLogId: string, vault: StoredHomeVault, state: StoredHomeFacetsState): HomeIdentity {
  const sealedDelegations: Record<string, SealedEnvelope> = {};
  for (const [k, d] of Object.entries(state.delegations)) sealedDelegations[k] = d.envelope;
  return new HomeIdentity({
    homeLogId,
    accountId: vault.accountId,
    rollLogId: vault.rollLogId,
    seat: vault.seat,
    handle: vault.handle ?? null,
    devices: Object.values(state.devices).map(d => ({
      deviceId: d.deviceId,
      label: d.label,
      homePublicKeyHex: d.homePublicKeyHex,
      homeKeyIdHex: d.homeKeyIdHex,
      wrapPublicKeyHex: d.wrapPublicKeyHex,
      standing: d.tier === 'vault_prover',
      addedAtMs: d.addedAtMs,
      ...(d.revokedAtMs !== undefined ? { revokedAtMs: d.revokedAtMs } : {}),
    })),
    facets: Object.values(state.facets).map(f => ({
      facetId: f.facetId,
      label: f.label,
      kind: f.kind,
      slot: f.slot,
      saltHex: f.saltHex,
      defaultCaps: f.defaultCaps,
      createdAtMs: f.createdAtMs,
    })),
    grants: Object.values(state.grants).map(g => ({
      deviceId: g.deviceId,
      facetId: g.facetId,
      role: g.role,
      caps: g.caps,
      grantedAtMs: g.grantedAtMs,
      ...(g.expiresAtMs !== undefined ? { expiresAtMs: g.expiresAtMs } : {}),
      ...(g.revokedAtMs !== undefined ? { revokedAtMs: g.revokedAtMs } : {}),
    })),
    sealedDelegations,
  });
}

/**
 * Worker-RAM controller for Personal Home's `vault` (dedicated `vault` key group)
 * and `access/facets` (`access` key group) topics.
 */
export function homeFacetsExtensions(
  app: LogApplicationSession,
  { identity, fetch: fetcher = globalThis.fetch, ensureZkSeatWasm = null, deviceLabel = 'Home device' }: HomeFacetsOptions,
) {
  let selfDevicePromise: Promise<DeviceIdentity> | null = null;
  let resolvedSelfDevice: DeviceIdentity | null = null;

  const getSelfDevice = (): Promise<DeviceIdentity> => {
    if (!selfDevicePromise) {
      selfDevicePromise = (async () => {
        const masterSeed = await deriveDeviceMasterSeed(identity.signingSeed, app.logId);
        try {
          const dev = createDeviceIdentity(deviceLabel, masterSeed);
          resolvedSelfDevice = dev;
          return dev;
        } finally {
          masterSeed.fill(0);
        }
      })();
    }
    return selfDevicePromise;
  };

  app.signal?.addEventListener('abort', () => {
    if (resolvedSelfDevice) {
      resolvedSelfDevice.masterSeed.fill(0);
      resolvedSelfDevice.homeSigning.seed.fill(0);
      resolvedSelfDevice.wrapKey.secretKey.fill(0);
      resolvedSelfDevice = null;
    }
    selfDevicePromise = null;
  }, { once: true });

  const vaultGroupOf = () => app.groupOfTopic('vault');
  const readRawVault = (): SealedHomeVaultRecord | null => {
    const group = vaultGroupOf();
    if (group === null || !app.holdsGroup(group)) return null;
    const raw = app.topic('vault') as SealedHomeVaultRecord | null | undefined;
    return raw && typeof raw === 'object' && raw.boxes && typeof raw.boxes === 'object' ? raw : null;
  };
  const vaultBoxAad = (recipientId: string, generation: number): string =>
    `home-vault:${app.logId}:${recipientId}:${generation}`;
  const hasVaultBoxFor = (self: DeviceIdentity): boolean => {
    const raw = readRawVault();
    if (!raw) return false;
    return Boolean(raw.boxes[self.deviceId]);
  };
  const holdsVault = async (): Promise<boolean> => {
    const group = vaultGroupOf();
    if (group === null || !app.holdsGroup(group)) return false;
    const raw = readRawVault();
    if (!raw) return false;
    const self = await getSelfDevice();
    return Boolean(raw.boxes[self.deviceId]);
  };
  const readVault = async (): Promise<StoredHomeVault | null> => {
    const raw = readRawVault();
    if (!raw) return null;
    const self = await getSelfDevice();
    const box = raw.boxes[self.deviceId];
    if (!box) return null;
    try {
      const opened = (await openForDevice(self, vaultBoxAad(self.deviceId, raw.lastingGeneration), box)) as {
        changingSecretHex?: string;
        lastingSecretHex?: string;
      };
      if (!HEX64.test(opened.changingSecretHex ?? '') || !HEX64.test(opened.lastingSecretHex ?? '')) return null;
      return {
        version: 1,
        rollLogId: raw.rollLogId,
        seat: raw.seat,
        accountId: raw.accountId,
        handle: raw.handle ?? null,
        changingSecretHex: opened.changingSecretHex as string,
        lastingSecretHex: opened.lastingSecretHex as string,
        rotatedAtMs: raw.rotatedAtMs,
        lastingGeneration: raw.lastingGeneration,
      };
    } catch {
      return null;
    }
  };
  const readFacets = () => readFacetsState(app.topic('access/facets'));
  /** The devices that hold the vault and still read Home; they alone manage it (`app/home-facets`). */
  const vaultHolders = (state: StoredHomeFacetsState) =>
    Object.values(state.devices).filter(d => d.tier === 'vault_prover' && !d.revokedAtMs && app.isReader(d.principalHex));
  const nowMs = () => app.session.nowMs();

  /**
   * Seal `{ changingSecretHex, lastingSecretHex }` strictly to active `vault_prover` devices
   * AND any configured Chronolog guardian / recovery keyrings (`recovery:<keyringHex>`).
   * Daily `'daily_delegated'` devices NEVER receive a box!
   */
  async function writeSealedVault(
    vault: StoredHomeVault,
    self: DeviceIdentity,
    state: StoredHomeFacetsState,
    excludeDeviceId: string | null = null,
    recoveryProof?: { publicKeyHex: string; signatureHex: string },
  ): Promise<void> {
    const boxes: Record<string, SealedEnvelope> = {};
    const payload = {
      changingSecretHex: vault.changingSecretHex,
      lastingSecretHex: vault.lastingSecretHex,
    };
    // 1. Always seal to active vault_prover devices (including self unless excluded)
    const recipients = new Map<string, string>();
    const holders = new Set<string>();
    const recoveryKeyrings: string[] = [];
    if (excludeDeviceId !== self.deviceId) {
      recipients.set(self.deviceId, self.wrapPublicKeyHex);
      holders.add(app.id);
    }
    for (const dev of vaultHolders(state)) {
      if (dev.deviceId !== excludeDeviceId && HEX_WRAP.test(dev.wrapPublicKeyHex)) {
        recipients.set(dev.deviceId, dev.wrapPublicKeyHex);
        holders.add(dev.principalHex);
      }
    }
    // 2. Seal to Chronolog guardian & recovery keyrings via regs.wrapKeys (auto-recoverable via k-of-n guardians!)
    const regs = registersOf(app);
    const guardianKeyring = regs?.guardians?.keyringHex ?? null;
    if (guardianKeyring) {
      const guardianId = principalOfSubject(deviceSubjectOf(guardianKeyring));
      const wrapHex = regs?.wrapKeys?.get(guardianId);
      if (typeof wrapHex === 'string' && HEX_WRAP.test(wrapHex)) {
        recipients.set(`recovery:${guardianId}`, wrapHex);
        recoveryKeyrings.push(guardianId);
      }
    }
    for (const [krHex, scope] of regs?.keyringScopes?.entries?.() ?? []) {
      if (scope === 'recovery') {
        const krId = principalOfSubject(deviceSubjectOf(krHex));
        const wrapHex = regs?.wrapKeys?.get(krId);
        if (typeof wrapHex === 'string' && HEX_WRAP.test(wrapHex)) {
          recipients.set(`recovery:${krId}`, wrapHex);
          recoveryKeyrings.push(krId);
        }
      }
    }
    for (const [recipientId, wrapHex] of recipients.entries()) {
      boxes[recipientId] = await sealForDevice(hexToBytes(wrapHex), vaultBoxAad(recipientId, vault.lastingGeneration), payload);
    }
    await writeTopic(app, 'vault', 'set', {
      version: 1,
      rollLogId: vault.rollLogId,
      seat: vault.seat,
      accountId: vault.accountId,
      handle: vault.handle ?? null,
      rotatedAtMs: vault.rotatedAtMs,
      lastingGeneration: vault.lastingGeneration,
      holders: [...holders],
      ...(recoveryProof ? { recoveryProof } : {}),
      boxes,
    });
    const sortedRecovery = [...new Set(recoveryKeyrings)].sort();
    const prevRecovery = [...(state.recoveryKeyrings ?? [])].sort();
    if (JSON.stringify(sortedRecovery) !== JSON.stringify(prevRecovery)) {
      await writeTopic(app, 'access/facets', 'set_recovery_keyrings', { keyrings: sortedRecovery });
    }
  }

  const requireVaultHolder = async (): Promise<void> => {
    if (!(await holdsVault())) {
      throw refused('VAULT_ACCESS_REQUIRED', 'This action requires a Vault Prover device holding a sealed vault box. Daily delegated devices never hold s_lasting.');
    }
  };
  const requireVaultState = async (): Promise<StoredHomeVault> => {
    await requireVaultHolder();
    const vault = await readVault();
    if (!vault) throw refused('VAULT_NOT_INITIALIZED', 'Initialize the Home Membership Roll vault first.');
    return vault;
  };

  /** Ensure `principalHex` holds `keys:<vaultGroup>` (explicit per-device grant for vault provers). */
  async function grantVaultAccess(principalHex: string): Promise<void> {
    const group = vaultGroupOf();
    if (group === null) throw refused('VAULT_GROUP_MISSING', 'Home log does not declare the vault key group.');
    const principalId = principalOfSubject(deviceSubjectOf(principalHex));
    if (!app.holdsGroup(group, principalId)) {
      const res = await app.session.submitAuthority([{
        relation: 'grant',
        subject: deviceSubjectOf(principalId),
        role: 'reader',
        target: keysTarget(group),
      }]);
      if (res.ok !== true) throw refused(res.code || 'VAULT_GRANT_FAILED', `Could not grant vault access: ${res.code}`);
    }
    if (principalId !== app.id) await confirmMemberKeys(app, principalId).catch(() => {});
  }

  /** Revoke any explicit per-device `keys:<vaultGroup>` grant for `principalHex` (rotates vault key). */
  async function revokeVaultAccess(principalHex: string): Promise<void> {
    const group = vaultGroupOf();
    const regs = registersOf(app);
    if (group === null || !regs) return;
    const target = keysTarget(group);
    const subject = deviceSubjectOf(principalHex);
    const matching = [...regs.grants.values()].filter(g => g.subject === subject && g.target === target);
    if (matching.length === 0) return;
    await app.session.submitAuthority(matching.map(g => ({
      relation: 'revoke_grant' as const,
      subject: g.subject,
      role: g.role,
      target: g.target,
    })));
  }

  function currentTierOf(self: DeviceIdentity, state: StoredHomeFacetsState): 'revoked' | 'daily_delegated' | 'vault_prover' {
    const rec = state.devices[self.deviceId];
    if (rec?.revokedAtMs) return 'revoked';
    if (rec?.tier === 'daily_delegated' || !hasVaultBoxFor(self)) return 'daily_delegated';
    return 'vault_prover';
  }

  /** Ensure zk-seat WASM is loaded before STARK prove/verify in browser Workers. */
  async function prepareZkRuntime(): Promise<void> {
    if (ensureZkSeatWasm) await ensureZkSeatWasm();
  }

  /** Re-seal the vault to include newly added guardian / recovery keyrings and active vault provers. */
  async function syncVaultRecovery() {
    const self = await getSelfDevice();
    const vault = await requireVaultState();
    const state = readFacets();
    await writeSealedVault(vault, self, state);
    const raw = readRawVault();
    const regs = registersOf(app);
    const guardianKeyring = regs?.guardians?.keyringHex ?? null;
    return {
      recipientIds: Object.keys(raw?.boxes ?? {}),
      guardianRecoveryCoversVault: Boolean(guardianKeyring && raw?.boxes?.[`recovery:${guardianKeyring}`]),
    };
  }

  /** Re-seal the vault if this device holds it (silent no-op on daily devices or uninitialized vaults). */
  async function syncVaultRecoveryIfHeld() {
    if (!(await holdsVault())) return null;
    return syncVaultRecovery();
  }

  /**
   * Decrypt `boxes['recovery:<keyring.id>']` using a recovered guardian or recovery-code keyring
   * strictly inside Worker RAM, grant this recovered device `keys:<vaultGroup>`, register it as a
   * `vault_prover`, grant prover access to existing facets, and re-seal `vault` for it.
   */
  async function recoverVaultWithKeyring(keyring: LogPrincipalIdentity) {
    const vaultGroup = vaultGroupOf();
    if (vaultGroup === null || !app.holdsGroup(vaultGroup)) return { recovered: false };
    const raw = readRawVault();
    if (!raw) return { recovered: false };
    const recipientId = `recovery:${keyring.id}`;
    const box = raw.boxes[recipientId];
    if (!box) return { recovered: false };
    const opened = (await openForDevice(
      { wrapKey: { secretKey: keyring.wrapSecretKey, publicKey: keyring.wrapPublicKey } },
      vaultBoxAad(recipientId, raw.lastingGeneration),
      box,
    )) as { changingSecretHex?: string; lastingSecretHex?: string };
    if (!HEX64.test(opened.changingSecretHex ?? '') || !HEX64.test(opened.lastingSecretHex ?? '')) {
      return { recovered: false };
    }
    const vault: StoredHomeVault = {
      version: 1,
      rollLogId: raw.rollLogId,
      seat: raw.seat,
      accountId: raw.accountId,
      handle: raw.handle ?? null,
      changingSecretHex: opened.changingSecretHex as string,
      lastingSecretHex: opened.lastingSecretHex as string,
      rotatedAtMs: raw.rotatedAtMs,
      lastingGeneration: raw.lastingGeneration,
    };
    const self = await getSelfDevice();
    await grantVaultAccess(app.id);
    const { signMLDSA65Sync } = await import('@chronolog/peer-session/signing');
    const recoveryProof = {
      publicKeyHex: keyring.publicKeyHex,
      signatureHex: bytesToHex(signMLDSA65Sync(
        keyring.signingSeed,
        new TextEncoder().encode(`chronolog/home-vault-recovery/v1:${app.logId}:${app.id}`),
        keyring.publicKey,
      )),
    };
    await writeTopic(app, 'access/facets', 'register_device', {
      deviceId: self.deviceId,
      label: self.label.trim().slice(0, 128) || 'Recovered Vault Prover',
      homeKeyIdHex: self.homeSigning.keyIdHex,
      homePublicKeyHex: bytesToHex(self.homeSigning.publicKey),
      wrapPublicKeyHex: self.wrapPublicKeyHex,
      tier: 'vault_prover',
      principalHex: app.id,
      recoveryProof,
    });
    const cur = readFacets();
    for (const facet of Object.values(cur.facets)) {
      await writeTopic(app, 'access/facets', 'set_grant', {
        deviceId: self.deviceId,
        facetId: facet.facetId,
        role: 'prover',
        caps: facet.defaultCaps ?? FULL_FACET_CAPS,
      });
    }
    await writeSealedVault(vault, self, readFacets(), null, recoveryProof);
    return {
      recovered: true,
      deviceId: self.deviceId,
      lastingGeneration: vault.lastingGeneration,
    };
  }

  /**
   * Public Membership Roll enrollment commitments for this Home vault (ZERO raw secrets):
   * used by Namlu `/account` "Link Chronolog Home" to admit this Home into the Roll via `/roll/admit`.
   */
  async function enrollmentBundle() {
    const self = await getSelfDevice();
    const vault = await requireVaultState();
    const changingBytes = hexToBytes(vault.changingSecretHex);
    const lastingBytes = hexToBytes(vault.lastingSecretHex);
    try {
      return {
        homeLogId: app.logId,
        rollLogId: vault.rollLogId,
        seat: vault.seat,
        accountId: vault.accountId,
        handle: vault.handle ?? null,
        deviceId: self.deviceId,
        deviceKeyIdHex: self.homeSigning.keyIdHex,
        changingDigestHex: bytesToHex(memberChanging(changingBytes)),
        lastingDigestHex: bytesToHex(memberLasting(lastingBytes)),
      };
    } finally {
      changingBytes.fill(0);
      lastingBytes.fill(0);
    }
  }

  /** Whether this device may start the vault: nobody else holds one, and it has none yet. */
  const canInitVault = (state: StoredHomeFacetsState, vault: StoredHomeVault | null): boolean =>
    vault === null && app.can('admin') && vaultHolders(state).every(d => d.principalHex === app.id);

  async function status() {
    const self = await getSelfDevice();
    const state = readFacets();
    const rawVault = readRawVault();
    const vault = await readVault();
    const vaultGroup = vaultGroupOf();
    const regs = registersOf(app);
    const guardianKeyring = regs?.guardians?.keyringHex ?? null;
    const guardianRecoveryCoversVault = Boolean(
      vaultGroup
      && guardianKeyring
      && app.holdsGroup(vaultGroup, guardianKeyring)
      && rawVault?.boxes?.[`recovery:${guardianKeyring}`],
    );
    const tier = currentTierOf(self, state);
    return {
      deviceId: self.deviceId,
      principalHex: app.id,
      homeKeyIdHex: self.homeSigning.keyIdHex,
      homePublicKeyHex: bytesToHex(self.homeSigning.publicKey),
      wrapPublicKeyHex: self.wrapPublicKeyHex,
      checkCode: await deviceCheckCode({ principalHex: app.id, homePublicKeyHex: bytesToHex(self.homeSigning.publicKey), wrapPublicKeyHex: self.wrapPublicKeyHex }),
      tier,
      holdsVault: hasVaultBoxFor(self),
      canInitVault: canInitVault(state, vault),
      vaultInitialized: vault !== null,
      vault: vault ? {
        version: vault.version,
        rollLogId: vault.rollLogId,
        seat: vault.seat,
        accountId: vault.accountId,
        handle: vault.handle ?? null,
        rotatedAtMs: vault.rotatedAtMs,
        lastingGeneration: vault.lastingGeneration,
      } : null,
      guardianRecoveryCoversVault,
      roll: state.roll ? {
        origin: state.roll.origin,
        rollLogId: state.roll.rollLogId,
        signerPublicKeyHex: state.roll.signerPublicKeyHex,
        lastSyncedAtMs: state.roll.lastSyncedAtMs,
        epoch: state.roll.publicSeatsBundle?.point?.epoch ?? null,
        seatsCount: state.roll.publicSeatsBundle?.point?.seatsCount ?? null,
        seatsRootHex: state.roll.publicSeatsBundle?.point?.seatsRootHex ?? null,
        hasPublicSeatsBundle: Boolean(state.roll.publicSeatsBundle),
      } : null,
      devices: await Promise.all(Object.values(state.devices).map(async d => ({ ...d, checkCode: await deviceCheckCode(d) }))),
      facets: Object.values(state.facets),
      grants: Object.values(state.grants),
      delegations: Object.entries(state.delegations).map(([key, d]) => ({
        key,
        deviceId: d.deviceId,
        facetId: d.facetId,
        place: d.place,
        season: d.season,
        seasonEndMs: d.seasonEndMs,
        markHex: d.markHex,
        pseudonymUuid: d.pseudonymUuid,
        caps: d.caps,
      })),
      deviceKeys: Object.values(state.deviceKeys).map(dk => ({
        deviceId: dk.deviceId,
        facetId: dk.facetId,
        place: dk.place,
        season: dk.season,
        keyIdHex: dk.keyIdHex,
        updatedAtMs: dk.updatedAtMs,
      })),
      season: defaultSeason(nowMs()),
      passRequests: passRequestsOf(state, nowMs()),
    };
  }

  async function initVault(input: {
    rollOrigin?: string;
    rollLogId: string;
    seat: number;
    accountId: string;
    handle?: string | null;
    changingSecretHex?: string;
    lastingSecretHex?: string;
    label?: string;
  }) {
    if (!input || typeof input.rollLogId !== 'string' || !input.rollLogId.trim() || !Number.isSafeInteger(input.seat) || input.seat < 0 || typeof input.accountId !== 'string' || !input.accountId.trim()) {
      throw refused('VAULT_INIT_INVALID', 'rollLogId, non-negative seat, and accountId are required to initialize the vault.');
    }
    if (!app.can('admin')) throw refused('VAULT_ACCESS_REQUIRED', 'Use a Home administrator device to initialize the vault.');
    if (!canInitVault(readFacets(), await readVault())) {
      throw refused('VAULT_ALREADY_INITIALIZED', 'This Home already has a vault. Use the device that holds it.');
    }
    const vaultGroup = vaultGroupOf();
    if (!vaultGroup || !app.holdsGroup(vaultGroup)) await grantVaultAccess(app.id);
    const self = await getSelfDevice();
    const now = nowMs();
    const changingSecretHex = input.changingSecretHex ?? randomHex32();
    const lastingSecretHex = input.lastingSecretHex ?? randomHex32();
    if (!HEX64.test(changingSecretHex) || !HEX64.test(lastingSecretHex)) {
      throw refused('VAULT_SECRETS_INVALID', 'changingSecretHex and lastingSecretHex must be 64 lowercase hex characters.');
    }
    const handle = input.handle ?? null;
    const rollLogId = input.rollLogId.trim();
    const accountId = input.accountId.trim();

    await writeTopic(app, 'access/facets', 'register_device', {
      deviceId: self.deviceId,
      label: (input.label ?? self.label).trim().slice(0, 128) || 'Vault Prover',
      homeKeyIdHex: self.homeSigning.keyIdHex,
      homePublicKeyHex: bytesToHex(self.homeSigning.publicKey),
      wrapPublicKeyHex: self.wrapPublicKeyHex,
      tier: 'vault_prover',
      principalHex: app.id,
    });

    await writeSealedVault(
      {
        version: 1,
        rollLogId,
        seat: input.seat,
        accountId,
        handle,
        changingSecretHex,
        lastingSecretHex,
        rotatedAtMs: now,
        // After a vault whose devices are all gone, the next one
        lastingGeneration: (readRawVault()?.lastingGeneration ?? 0) + 1,
      },
      self,
      readFacets(),
    );

    const cur = readFacets();
    if (!cur.facets.named) {
      await writeTopic(app, 'access/facets', 'create_facet', {
        facetId: 'named',
        label: handle ? `@${handle}` : 'Named',
        kind: 'named',
        slot: 0,
        saltHex: randomHex32(),
        defaultCaps: FULL_FACET_CAPS,
      });
    }
    if (!cur.facets['private-0']) {
      await writeTopic(app, 'access/facets', 'create_facet', {
        facetId: 'private-0',
        label: 'Private',
        kind: 'zk_pseudonym',
        slot: 0,
        saltHex: randomHex32(),
        defaultCaps: FULL_FACET_CAPS,
      });
    }
    await writeTopic(app, 'access/facets', 'set_grant', {
      deviceId: self.deviceId,
      facetId: 'named',
      role: 'prover',
      caps: FULL_FACET_CAPS,
    });
    await writeTopic(app, 'access/facets', 'set_grant', {
      deviceId: self.deviceId,
      facetId: 'private-0',
      role: 'prover',
      caps: FULL_FACET_CAPS,
    });

    if (input.rollOrigin) {
      const origin = safeOrigin(input.rollOrigin);
      if (!origin) throw refused('ROLL_ORIGIN_INVALID', 'Roll origin must use https:// (or loopback http://).');
      if (!cur.roll) {
        await writeTopic(app, 'access/facets', 'sync_roll', {
          origin,
          rollLogId,
          signerPublicKeyHex: '',
          lastSyncedAtMs: now,
          publicSeatsBundle: null,
        });
      }
    }

    const changingBytes = hexToBytes(changingSecretHex);
    const lastingBytes = hexToBytes(lastingSecretHex);
    try {
      return {
        seat: input.seat,
        rollLogId,
        accountId,
        handle,
        changingDigestHex: bytesToHex(memberChanging(changingBytes)),
        lastingDigestHex: bytesToHex(memberLasting(lastingBytes)),
        deviceId: self.deviceId,
        deviceKeyIdHex: self.homeSigning.keyIdHex,
        wrapPublicKeyHex: self.wrapPublicKeyHex,
      };
    } finally {
      changingBytes.fill(0);
      lastingBytes.fill(0);
    }
  }

  async function registerDevice(input: {
    deviceId?: string;
    label?: string;
    homeKeyIdHex?: string;
    homePublicKeyHex?: string;
    wrapPublicKeyHex?: string;
    tier: 'vault_prover' | 'daily_delegated';
    principalHex?: string;
  }) {
    if (!input || (input.tier !== 'vault_prover' && input.tier !== 'daily_delegated')) {
      throw refused('DEVICE_TIER_INVALID', 'tier must be "vault_prover" or "daily_delegated".');
    }
    const self = await getSelfDevice();
    const isSelf = !input.deviceId || input.deviceId === self.deviceId;
    const deviceId = input.deviceId ?? self.deviceId;
    const label = (input.label ?? (isSelf ? self.label : deviceId)).trim().slice(0, 128);
    const homeKeyIdHex = input.homeKeyIdHex ?? (isSelf ? self.homeSigning.keyIdHex : '');
    const homePublicKeyHex = input.homePublicKeyHex ?? (isSelf ? bytesToHex(self.homeSigning.publicKey) : '');
    const wrapPublicKeyHex = input.wrapPublicKeyHex ?? (isSelf ? self.wrapPublicKeyHex : '');
    const principalHex = input.principalHex
      ? (DEVICE_KEY_OR_ID.test(input.principalHex) ? principalOfSubject(deviceSubjectOf(input.principalHex)) : '')
      : (isSelf ? app.id : readFacets().devices[deviceId]?.principalHex ?? '');

    if (!HEX64.test(homeKeyIdHex) || !HEX_PUB.test(homePublicKeyHex) || !HEX_WRAP.test(wrapPublicKeyHex)) {
      throw refused('DEVICE_KEYS_INVALID', 'Valid homeKeyIdHex, homePublicKeyHex, and wrapPublicKeyHex are required.');
    }
    if (!HEX64.test(principalHex)) throw refused('DEVICE_PRINCIPAL_REQUIRED', 'principalHex is required: the key the device signs Home with.');

    if (input.tier === 'vault_prover') {
      await requireVaultHolder();
      await grantVaultAccess(principalHex);
    } else if ((await holdsVault()) && principalHex !== app.id) {
      await revokeVaultAccess(principalHex).catch(() => {});
    }

    const selfDemoting = isSelf && input.tier === 'daily_delegated';
    if (selfDemoting) {
      // Re-seal vault boxes and sync recovery keyrings BEFORE demoting self in access/facets,
      // while the access/facets reducer still recognizes this device as a vault_prover.
      const existingVault = await readVault();
      if (existingVault) {
        await writeSealedVault(existingVault, self, readFacets(), deviceId);
      }
    }

    await writeTopic(app, 'access/facets', 'register_device', {
      deviceId,
      label,
      homeKeyIdHex,
      homePublicKeyHex,
      wrapPublicKeyHex,
      tier: input.tier,
      principalHex,
    });

    // If this device holds the vault, re-seal vault boxes so newly promoted provers get a box and downgraded devices lose theirs!
    if (!selfDemoting) {
      const existingVault = await readVault();
      if (existingVault) {
        await writeSealedVault(existingVault, self, readFacets(), input.tier === 'daily_delegated' ? deviceId : null);
      }
    }

    return readFacets().devices[deviceId];
  }

  async function createFacet(input: {
    facetId: string;
    label: string;
    kind: FacetKind;
    slot?: number;
    defaultCaps?: FacetCaps;
    saltHex?: string;
    grantSelf?: boolean;
  }) {
    if (!input || typeof input.facetId !== 'string' || typeof input.label !== 'string' || (input.kind !== 'named' && input.kind !== 'zk_pseudonym')) {
      throw refused('FACET_INVALID', 'facetId, label, and kind ("named" | "zk_pseudonym") are required.');
    }
    const cur = readFacets();
    let slot = input.slot;
    if (slot === undefined) {
      if (input.kind === 'named') {
        slot = 0;
      } else {
        const used = new Set(Object.values(cur.facets).filter(f => f.kind === 'zk_pseudonym').map(f => f.slot));
        slot = 0;
        while (used.has(slot)) slot += 1;
      }
    }
    const saltHex = input.saltHex ?? randomHex32();
    const defaultCaps = input.defaultCaps ?? FULL_FACET_CAPS;
    await writeTopic(app, 'access/facets', 'create_facet', {
      facetId: input.facetId.trim(),
      label: input.label.trim().slice(0, 128),
      kind: input.kind,
      slot,
      saltHex,
      defaultCaps,
    });
    const self = await getSelfDevice();
    const selfRec = readFacets().devices[self.deviceId];
    if (input.grantSelf !== false && selfRec && !selfRec.revokedAtMs && (await holdsVault()) && selfRec.tier === 'vault_prover') {
      await writeTopic(app, 'access/facets', 'set_grant', {
        deviceId: self.deviceId,
        facetId: input.facetId.trim(),
        role: 'prover',
        caps: defaultCaps,
      });
    }
    return readFacets().facets[input.facetId.trim()];
  }

  async function setDeviceFacet(input: {
    deviceId: string;
    facetId: string;
    role: DeviceFacetRole;
    caps?: FacetCaps;
    expiresAtMs?: number;
    revokedAtMs?: number;
  }) {
    if (!input || typeof input.deviceId !== 'string' || typeof input.facetId !== 'string' || (input.role !== 'prover' && input.role !== 'delegated')) {
      throw refused('FACET_GRANT_INVALID', 'deviceId, facetId, and role ("prover" | "delegated") are required.');
    }
    const cur = readFacets();
    const device = cur.devices[input.deviceId];
    const facet = cur.facets[input.facetId];
    if (!device || device.revokedAtMs) throw refused('UNKNOWN_OR_REVOKED_DEVICE', `Unknown or revoked device ${input.deviceId}.`);
    if (!facet) throw refused('UNKNOWN_FACET', `Unknown facet ${input.facetId}.`);
    if (device.tier === 'daily_delegated' && input.role === 'prover') {
      throw refused('DELEGATED_DEVICE_CANNOT_PROVE', 'A daily delegated device can only hold delegated facet grants and never holds s_lasting.');
    }
    await writeTopic(app, 'access/facets', 'set_grant', {
      deviceId: input.deviceId,
      facetId: input.facetId,
      role: input.role,
      caps: input.caps ?? facet.defaultCaps,
      ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
      ...(input.revokedAtMs !== undefined ? { revokedAtMs: input.revokedAtMs } : {}),
    });
    return readFacets().grants[`${input.deviceId}:${input.facetId}`];
  }

  /**
   * Let a listed device hold the vault, or no longer. Only a holder does this, and only for the keys whose
   * `checkCode` (`status`) the person compared: a device may change its own entry at any time.
   * A device that no longer holds it may have kept what it read; `rotateLastingSecret` is for one that is not trusted.
   * @param {{ deviceId: string, holdsVault: boolean, checkCode: string }} input
   */
  async function setVaultHolder(input: { deviceId: string; holdsVault: boolean; checkCode: string }) {
    if (!input || typeof input.deviceId !== 'string' || typeof input.holdsVault !== 'boolean' || typeof input.checkCode !== 'string') {
      throw refused('VAULT_HOLDER_INVALID', 'deviceId, holdsVault and checkCode are required.');
    }
    await requireVaultState();
    const state = readFacets();
    const device = state.devices[input.deviceId];
    if (!device || device.revokedAtMs) throw refused('UNKNOWN_OR_REVOKED_DEVICE', `Unknown or revoked device ${input.deviceId}.`);
    if (await deviceCheckCode(device) !== input.checkCode) {
      throw refused('DEVICE_KEYS_CHANGED', 'This device’s keys changed since you looked. Compare the code again.');
    }
    if (!input.holdsVault && vaultHolders(state).every(d => d.deviceId === device.deviceId)) {
      throw refused('LAST_VAULT_HOLDER', 'This is the only device that holds the vault. Let another one hold it first.');
    }
    return registerDevice({
      deviceId: device.deviceId,
      label: device.label,
      homeKeyIdHex: device.homeKeyIdHex,
      homePublicKeyHex: device.homePublicKeyHex,
      wrapPublicKeyHex: device.wrapPublicKeyHex,
      principalHex: device.principalHex,
      tier: input.holdsVault ? 'vault_prover' : 'daily_delegated',
    });
  }

  /**
   * Derive this device's unlinkable per-(facet, place, season) ML-DSA-65 public key in Worker RAM
   * and publish ONLY the public key (`publicKeyHex`, `keyIdHex`) to `access/facets`.
   * Callable on ANY Home device (including `'daily_delegated'`), with zero private keys leaving RAM.
   * For a device without the vault this is how it asks for a pass: `passRequests` of `status` lists it until a device with the vault has made one.
   */
  async function prepareDelegationKey(input: { facetId: string; place: string; season?: string }) {
    if (!input || typeof input.facetId !== 'string' || typeof input.place !== 'string' || (input.season !== undefined && typeof input.season !== 'string')) {
      throw refused('DELEGATION_KEY_INVALID', 'facetId and place are required.');
    }
    const season = input.season ?? defaultSeason(nowMs());
    const self = await getSelfDevice();
    const cur = readFacets();
    const facet = cur.facets[input.facetId];
    if (!facet) throw refused('UNKNOWN_FACET', `Unknown facet ${input.facetId}.`);
    if (!cur.devices[self.deviceId]) {
      await registerDevice({ tier: (await holdsVault()) ? 'vault_prover' : 'daily_delegated' });
    }
    const kp = deriveFacetDeviceKey(self.masterSeed, {
      facetSalt: hexToBytes(facet.saltHex),
      place: input.place,
      season,
    });
    try {
      const publicKeyHex = bytesToHex(kp.publicKey);
      await writeTopic(app, 'access/facets', 'put_device_key', {
        deviceId: self.deviceId,
        facetId: input.facetId,
        place: input.place,
        season,
        publicKeyHex,
        keyIdHex: kp.keyIdHex,
      });
      return {
        deviceId: self.deviceId,
        facetId: input.facetId,
        place: input.place,
        season,
        publicKeyHex,
        keyIdHex: kp.keyIdHex,
      };
    } finally {
      kp.seed.fill(0);
    }
  }

  /**
   * Fetch and cryptographically verify Namlu's zero-leak `PublicSeatsBundle` + ML-DSA-65 signed `RollPoint`
   * (or verify pre-fetched objects for offline/test mode) and cache it inside `access/facets`.
   */
  async function syncRoll(input: {
    rollOrigin?: string;
    publicSeatsBundle?: PublicSeatsBundle;
    rollInfo?: { readonly rollLogId?: string; readonly signerPublicKeyHex?: string; readonly origin?: string };
  } = {}) {
    const cur = readFacets();
    const vault = await readVault();
    const rawOrigin = input.rollOrigin ?? input.rollInfo?.origin ?? cur.roll?.origin ?? '';
    const origin = rawOrigin ? safeOrigin(rawOrigin) : '';
    if (rawOrigin && !origin) throw refused('ROLL_ORIGIN_INVALID', 'Roll origin must use https:// (or loopback http://).');

    let rollInfo: { readonly rollLogId?: string; readonly signerPublicKeyHex?: string; readonly origin?: string } | null = input.rollInfo ?? null;
    if (!rollInfo && origin && !input.publicSeatsBundle) {
      const infoRes = await fetcher(`${origin}/.well-known/namlu-roll.json`, { cache: 'no-store' });
      if (!infoRes.ok) throw refused('ROLL_INFO_FETCH_FAILED', `Failed to fetch Membership Roll metadata (${infoRes.status}).`);
      rollInfo = await infoRes.json() as { rollLogId?: string; signerPublicKeyHex?: string };
    }

    let bundle = input.publicSeatsBundle ?? null;
    if (!bundle) {
      if (!origin) throw refused('ROLL_ORIGIN_REQUIRED', 'Provide rollOrigin or publicSeatsBundle to sync the Membership Roll.');
      const seatsRes = await fetcher(`${origin}/roll/public-seats`, { cache: 'no-store' });
      if (!seatsRes.ok) throw refused('ROLL_SEATS_FETCH_FAILED', `Failed to fetch public seats bundle (${seatsRes.status}).`);
      bundle = await seatsRes.json() as PublicSeatsBundle;
    }

    if (!bundle || bundle.version !== 1 || !bundle.point || !Array.isArray(bundle.seats)) {
      throw refused('ROLL_BUNDLE_INVALID', 'Invalid PublicSeatsBundle format.');
    }

    const expectedRollLogId = cur.roll?.rollLogId ?? vault?.rollLogId ?? rollInfo?.rollLogId ?? bundle.point.rollLogId;
    if (bundle.point.rollLogId !== expectedRollLogId) {
      throw refused('ROLL_ID_MISMATCH', `Roll log ID mismatch: expected ${expectedRollLogId}, got ${bundle.point.rollLogId}.`);
    }
    const pinnedSigner = cur.roll?.signerPublicKeyHex || '';
    const trustedSigner = pinnedSigner || rollInfo?.signerPublicKeyHex || bundle.point.signerPublicKeyHex;
    if (!HEX_PUB.test(trustedSigner)) {
      throw refused('ROLL_SIGNER_INVALID', 'Invalid Membership Roll ML-DSA-65 signer public key.');
    }
    if (pinnedSigner && rollInfo?.signerPublicKeyHex && rollInfo.signerPublicKeyHex !== pinnedSigner) {
      throw refused('ROLL_SIGNER_MISMATCH', 'Membership Roll signer public key differs from the pinned signer.');
    }
    if (cur.roll?.publicSeatsBundle?.point?.epoch !== undefined && bundle.point.epoch < cur.roll.publicSeatsBundle.point.epoch) {
      throw refused('ROLL_EPOCH_ROLLBACK', `Membership Roll epoch regressed (${bundle.point.epoch} < ${cur.roll.publicSeatsBundle.point.epoch}).`);
    }
    if (!verifyRollPoint(bundle.point, trustedSigner)) {
      throw refused('ROLL_SIGNATURE_INVALID', 'Membership Roll RollPoint ML-DSA-65 signature verification failed.');
    }
    // Verify the Merkle tree root byte-for-byte against the signed RollPoint.
    if (bundle.seats.length > 0) {
      const checkSeat = vault && bundle.seats.some(s => s.seat === vault.seat) ? vault.seat : bundle.seats[0].seat;
      openZkSeatWitnessFromPublicSeats(bundle, checkSeat, trustedSigner);
    }

    const lastSyncedAtMs = nowMs();
    await writeTopic(app, 'access/facets', 'sync_roll', {
      origin: origin || '',
      rollLogId: bundle.point.rollLogId,
      signerPublicKeyHex: trustedSigner,
      lastSyncedAtMs,
      publicSeatsBundle: bundle,
    });

    return {
      origin: origin || '',
      rollLogId: bundle.point.rollLogId,
      signerPublicKeyHex: trustedSigner,
      epoch: bundle.point.epoch,
      seatsCount: bundle.point.seatsCount,
      seatsRootHex: bundle.point.seatsRootHex,
      lastSyncedAtMs,
    };
  }

  /**
   * Vault Prover ONLY: derive Plonky3 STARK credentials 100% locally from the cached `PublicSeatsBundle`,
   * seal each `DelegatedFacetBundle` via ML-KEM-768 HPKE to the target device's wrap public key, and write
   * them to `access/facets`.
   */
  async function mintSeasonalDelegations(input: {
    facetId: string;
    place: string;
    season: string;
    seasonEndMs: number;
    targetDeviceIds?: readonly string[];
    targetDeviceFacetKeys?: Record<string, { readonly publicKeyHex?: string; readonly publicKey?: Uint8Array; readonly keyIdHex: string }>;
    audience?: string;
    publicSeatsBundle?: PublicSeatsBundle;
    validAtMs?: number;
  }) {
    const vault = await requireVaultState();
    const cur = readFacets();
    const facet = cur.facets[input.facetId];
    if (!facet || facet.kind !== 'zk_pseudonym') {
      throw refused('FACET_NOT_ZK', `Facet ${input.facetId} is not a zk_pseudonym facet.`);
    }
    const bundle = input.publicSeatsBundle ?? cur.roll?.publicSeatsBundle ?? null;
    if (!bundle) throw refused('ROLL_NOT_SYNCED', 'Sync the Membership Roll public seats bundle before minting seasonal delegations.');
    const trustedSigner = cur.roll?.signerPublicKeyHex || bundle.point.signerPublicKeyHex;

    await prepareZkRuntime();
    const self = await getSelfDevice();
    const home = buildHomeIdentity(app.logId, vault, cur);
    const secrets = importHomeVaultState(vault);
    const now = input.validAtMs ?? nowMs();

    const targets = input.targetDeviceIds
      ? [...input.targetDeviceIds]
      : Object.values(cur.grants)
          .filter(g => g.facetId === input.facetId && !g.revokedAtMs && (g.expiresAtMs === undefined || g.expiresAtMs > now))
          .map(g => g.deviceId);

    const minted: Array<{
      deviceId: string;
      facetId: string;
      place: string;
      season: string;
      markHex: string;
      pseudonymUuid: string;
      deviceFacetKeyIdHex: string;
    }> = [];
    const skipped: Array<{ deviceId: string; reason: string }> = [];

    try {
      for (const devId of targets) {
        const dev = cur.devices[devId];
        if (!dev || dev.revokedAtMs) {
          skipped.push({ deviceId: devId, reason: 'unknown_or_revoked_device' });
          continue;
        }
        const grant = cur.grants[`${devId}:${input.facetId}`];
        if (!grant || grant.revokedAtMs || (grant.expiresAtMs !== undefined && grant.expiresAtMs <= now)) {
          skipped.push({ deviceId: devId, reason: 'no_active_grant' });
          continue;
        }

        let targetFacetKey: MlDsaKeyPair | null = null;
        let ownTempSeed: Uint8Array | null = null;
        const passedKey = input.targetDeviceFacetKeys?.[devId];
        const publishedKey = cur.deviceKeys[`${devId}:${input.facetId}:${input.place}:${input.season}`];

        if (passedKey) {
          const pubBytes = passedKey.publicKey ?? (passedKey.publicKeyHex ? hexToBytes(passedKey.publicKeyHex) : null);
          if (!pubBytes) {
            skipped.push({ deviceId: devId, reason: 'invalid_passed_facet_key' });
            continue;
          }
          targetFacetKey = {
            seed: new Uint8Array(0),
            publicKey: pubBytes,
            keyId: hexToBytes(passedKey.keyIdHex),
            keyIdHex: passedKey.keyIdHex,
          };
        } else if (publishedKey) {
          targetFacetKey = {
            seed: new Uint8Array(0),
            publicKey: hexToBytes(publishedKey.publicKeyHex),
            keyId: hexToBytes(publishedKey.keyIdHex),
            keyIdHex: publishedKey.keyIdHex,
          };
        } else if (devId === self.deviceId) {
          const kp = deriveFacetDeviceKey(self.masterSeed, {
            facetSalt: hexToBytes(facet.saltHex),
            place: input.place,
            season: input.season,
          });
          targetFacetKey = kp;
          ownTempSeed = kp.seed;
        } else {
          skipped.push({ deviceId: devId, reason: 'awaiting_device_facet_key' });
          continue;
        }

        try {
          const { credential, envelope } = await home.sealDelegationForDevice({
            facetId: input.facetId,
            targetDeviceId: devId,
            targetDeviceFacetKey: targetFacetKey,
            place: input.place,
            season: input.season,
            seasonEndMs: input.seasonEndMs,
            audience: input.audience ?? AUDIENCE_CURRENT_MEMBER,
            publicSeatsBundle: bundle,
            trustedRollSignerPublicKeyHex: trustedSigner,
            secrets,
            validAtMs: now,
          });
          await writeTopic(app, 'access/facets', 'put_delegation', {
            deviceId: devId,
            facetId: input.facetId,
            place: input.place,
            season: input.season,
            seasonEndMs: input.seasonEndMs,
            markHex: credential.markHex,
            pseudonymUuid: credential.pseudonymUuid,
            caps: credential.caps,
            envelope,
          });
          minted.push({
            deviceId: devId,
            facetId: input.facetId,
            place: input.place,
            season: input.season,
            markHex: credential.markHex,
            pseudonymUuid: credential.pseudonymUuid,
            deviceFacetKeyIdHex: credential.deviceFacetKeyIdHex,
          });
        } finally {
          ownTempSeed?.fill(0);
        }
      }
    } finally {
      secrets.changingSecret.fill(0);
      secrets.lastingSecret.fill(0);
    }

    return { minted, skipped };
  }

  /**
   * Generate an anonymous mid-season per-device revocation proof (`ZkDeviceRevocationProof`)
   * using the current (post-rotation) vault secrets and verified `PublicSeatsBundle`.
   */
  async function createDeviceRevocationProof(input: {
    facetId: string;
    place: string;
    seasonEndMs: number;
    targetDeviceKeyIdHex: string;
    audience?: string;
    publicSeatsBundle?: PublicSeatsBundle;
    validAtMs?: number;
  }): Promise<ZkDeviceRevocationProof> {
    const vault = await requireVaultState();
    const cur = readFacets();
    const bundle = input.publicSeatsBundle ?? cur.roll?.publicSeatsBundle ?? null;
    if (!bundle) throw refused('ROLL_NOT_SYNCED', 'Sync the Membership Roll public seats bundle before generating revocation proofs.');
    const trustedSigner = cur.roll?.signerPublicKeyHex || bundle.point.signerPublicKeyHex;
    await prepareZkRuntime();
    const home = buildHomeIdentity(app.logId, vault, cur);
    const secrets = importHomeVaultState(vault);
    try {
      return await home.createZkDeviceRevocation({
        facetId: input.facetId,
        place: input.place,
        seasonEndMs: input.seasonEndMs,
        targetDeviceKeyIdHex: input.targetDeviceKeyIdHex,
        audience: input.audience ?? AUDIENCE_CURRENT_MEMBER,
        publicSeatsBundle: bundle,
        trustedRollSignerPublicKeyHex: trustedSigner,
        rotatedSecrets: secrets,
        validAtMs: input.validAtMs ?? nowMs(),
      });
    } finally {
      secrets.changingSecret.fill(0);
      secrets.lastingSecret.fill(0);
    }
  }

  /**
   * Lost/stolen daily device recovery: rotates ONLY `s_changing` in `vault` (preserving `s_lasting`
   * and all deterministic ZK pseudonym marks `M`!), revokes the device in `access/facets`, and optionally
   * emits anonymous `ZkDeviceRevocationProof`s if a post-rotation `publicSeatsBundle` and target keys are available.
   */
  async function rotateChangingSecret(input: {
    removeDeviceId?: string;
    place?: string;
    facetIds?: readonly string[];
    seasonEndMs?: number;
    targetDeviceKeyIdHex?: string;
    audience?: string;
    publicSeatsBundle?: PublicSeatsBundle;
    validAtMs?: number;
  } = {}) {
    const self = await getSelfDevice();
    const vault = await requireVaultState();
    const now = input.validAtMs ?? nowMs();
    const preState = readFacets();
    const removedDevice = input.removeDeviceId ? preState.devices[input.removeDeviceId] ?? null : null;

    // Collect any published facet device keys before revoking the device clears them.
    const removedKeysByFacet = new Map<string, string>();
    if (input.removeDeviceId) {
      for (const dk of Object.values(preState.deviceKeys)) {
        if (dk.deviceId === input.removeDeviceId && (!input.place || dk.place === input.place)) {
          removedKeysByFacet.set(dk.facetId, dk.keyIdHex);
        }
      }
    }

    const rotated = rotateVaultChangingSecret(vault, now);
    try {
      if (input.removeDeviceId && removedDevice) {
        if (removedDevice.principalHex !== app.id) {
          await revokeVaultAccess(removedDevice.principalHex).catch(() => {});
        }
        await writeTopic(app, 'access/facets', 'revoke_device', {
          deviceId: input.removeDeviceId,
          revokedAtMs: now,
        });
      }

      await writeSealedVault(
        {
          ...rotated.vault,
          accountId: vault.accountId,
          handle: vault.handle ?? null,
        },
        self,
        readFacets(),
        input.removeDeviceId ?? null,
      );

      const revocationProofs: ZkDeviceRevocationProof[] = [];
      const bundle = input.publicSeatsBundle ?? null;
      if (bundle && input.place && input.seasonEndMs !== undefined) {
        const postState = readFacets();
        const trustedSigner = postState.roll?.signerPublicKeyHex || bundle.point.signerPublicKeyHex;
        const targetFacets = input.facetIds
          ? [...input.facetIds]
          : Object.values(postState.facets).filter(f => f.kind === 'zk_pseudonym').map(f => f.facetId);
        await prepareZkRuntime();
        const home = buildHomeIdentity(app.logId, { ...rotated.vault, accountId: vault.accountId, handle: vault.handle ?? null }, postState);
        for (const facetId of targetFacets) {
          const targetKey = input.targetDeviceKeyIdHex ?? removedKeysByFacet.get(facetId);
          if (!targetKey) continue;
          const proof = await home.createZkDeviceRevocation({
            facetId,
            place: input.place,
            seasonEndMs: input.seasonEndMs,
            targetDeviceKeyIdHex: targetKey,
            audience: input.audience ?? AUDIENCE_CURRENT_MEMBER,
            publicSeatsBundle: bundle,
            trustedRollSignerPublicKeyHex: trustedSigner,
            rotatedSecrets: rotated.secrets,
            validAtMs: now,
          });
          revocationProofs.push(proof);
        }
      }

      return {
        seat: vault.seat,
        rollLogId: vault.rollLogId,
        newChangingDigestHex: bytesToHex(rotated.newChangingDigest),
        lastingGeneration: rotated.vault.lastingGeneration,
        revokedDeviceId: input.removeDeviceId ?? null,
        revocationProofs,
      };
    } finally {
      rotated.secrets.changingSecret.fill(0);
      rotated.secrets.lastingSecret.fill(0);
    }
  }

  /**
   * Emergency vault compromise recovery: rotates BOTH `s_changing` AND `s_lasting`, increments
   * `lastingGeneration`, clears all stale seasonal delegations, and returns the new digests to commit on the Roll.
   */
  async function rotateLastingSecret(input: { removeDeviceId?: string } = {}) {
    const self = await getSelfDevice();
    const vault = await requireVaultState();
    const now = nowMs();
    const preState = readFacets();
    const removedDevice = input.removeDeviceId ? preState.devices[input.removeDeviceId] ?? null : null;

    const rotated = rotateVaultLastingSecret(vault, now);
    try {
      if (input.removeDeviceId && removedDevice) {
        if (removedDevice.principalHex !== app.id) {
          await revokeVaultAccess(removedDevice.principalHex).catch(() => {});
        }
        await writeTopic(app, 'access/facets', 'revoke_device', {
          deviceId: input.removeDeviceId,
          revokedAtMs: now,
        });
      }

      await writeSealedVault(
        {
          ...rotated.vault,
          accountId: vault.accountId,
          handle: vault.handle ?? null,
        },
        self,
        readFacets(),
        input.removeDeviceId ?? null,
      );

      await writeTopic(app, 'access/facets', 'clear_delegations', {});

      return {
        seat: vault.seat,
        rollLogId: vault.rollLogId,
        newChangingDigestHex: bytesToHex(rotated.newChangingDigest),
        newLastingDigestHex: bytesToHex(rotated.newLastingDigest),
        lastingGeneration: rotated.vault.lastingGeneration,
        revokedDeviceId: input.removeDeviceId ?? null,
        clearedDelegations: true,
      };
    } finally {
      rotated.secrets.changingSecret.fill(0);
      rotated.secrets.lastingSecret.fill(0);
    }
  }

  /**
   * Answer a `chronolog/home-signin/v1` challenge strictly inside Worker RAM.
   * - For Named facets: signs `NamedSignInAssertion` with this device's ML-DSA-65 `homeSigning` key.
   * - For ZK Pseudonym facets:
   *   - Vault Prover (`holdsVault && tier === 'vault_prover' && grant.role === 'prover'`): proves directly
   *     from `vault` + cached zero-leak `PublicSeatsBundle`!
   *   - Daily Delegated: unwraps its HPKE-sealed seasonal `DelegatedFacetBundle` from `access/facets` with
   *     ZERO access to `s_lasting`, re-derives its unlinkable facet keypair in RAM, and signs!
   */
  async function answerChallenge(input: {
    challenge: HomeSignInChallenge;
    facetId: string;
    displayLabel?: string;
    namedProof?: {
      readonly rollPoint: RollPoint;
      readonly seatProof: NamedSeatProofPayload;
      readonly accountId?: string;
      readonly handle?: string | null;
    };
    season?: string;
    seasonEndMs?: number;
    publicSeatsBundle?: PublicSeatsBundle;
    validAtMs?: number;
  }): Promise<HomeSignInAssertion> {
    const { challenge, facetId, displayLabel, namedProof } = input ?? {};
    if (!challenge || challenge.protocol !== 'chronolog/home-signin/v1' || typeof challenge.place !== 'string' || typeof challenge.nonce !== 'string') {
      throw refused('HOME_CHALLENGE_INVALID', 'Invalid chronolog/home-signin/v1 challenge.');
    }
    const self = await getSelfDevice();
    const cur = readFacets();
    const now = input.validAtMs ?? nowMs();
    const device = cur.devices[self.deviceId];
    if (!device || device.revokedAtMs) throw refused('DEVICE_NOT_AUTHORIZED', 'This Home device is not registered or has been revoked.');
    const facet = cur.facets[facetId];
    if (!facet) throw refused('UNKNOWN_FACET', `Unknown facet ${facetId}.`);
    const grant = cur.grants[`${self.deviceId}:${facetId}`];
    if (!grant || grant.revokedAtMs || (grant.expiresAtMs !== undefined && grant.expiresAtMs <= now)) {
      throw refused('FACET_NOT_AUTHORIZED', `This device is not authorized for facet ${facetId}.`);
    }

    if (facet.kind === 'named') {
      if (challenge.allowNamed === false) {
        throw refused('NAMED_SIGNIN_DISALLOWED', 'This place does not accept Named sign-ins.');
      }
      if (!namedProof?.rollPoint || !namedProof?.seatProof) {
        throw refused('NAMED_PROOF_REQUIRED', 'A Named seat proof (rollPoint + seatProof) is required to sign in as Named.');
      }
      const vault = await readVault();
      const rawVault = readRawVault();
      const accountId = namedProof.accountId ?? vault?.accountId ?? rawVault?.accountId;
      if (!accountId) throw refused('ACCOUNT_ID_REQUIRED', 'Account ID is unavailable for Named sign-in.');
      const handle = namedProof.handle !== undefined ? namedProof.handle : (vault?.handle ?? rawVault?.handle ?? null);
      return signNamedSignIn({
        challenge,
        accountId,
        handle,
        rollPoint: namedProof.rollPoint,
        seatProof: namedProof.seatProof,
        deviceKey: self.homeSigning,
        caps: grant.caps,
      });
    }

    // Keyless ZK Pseudonym facet
    if (challenge.allowZkPseudonym === false) {
      throw refused('ZK_SIGNIN_DISALLOWED', 'This place does not accept Keyless ZK Pseudonym sign-ins.');
    }

    // Path 1: Vault Prover with direct proving role
    if ((await holdsVault()) && device.tier === 'vault_prover' && grant.role === 'prover') {
      const vault = await requireVaultState();
      const bundle = input.publicSeatsBundle ?? cur.roll?.publicSeatsBundle ?? null;
      if (!bundle) throw refused('ROLL_NOT_SYNCED', 'Sync the Membership Roll public seats bundle before signing in.');
      const trustedSigner = challenge.trustedRollSignerPublicKeyHex || cur.roll?.signerPublicKeyHex || bundle.point.signerPublicKeyHex;
      const effSeason = input.season ?? defaultSeason(now);
      const effSeasonEndMs = input.seasonEndMs ?? (now + WEEK_MS);
      await prepareZkRuntime();
      const home = buildHomeIdentity(app.logId, vault, cur);
      const secrets = importHomeVaultState(vault);
      const facetKeyPair = deriveFacetDeviceKey(self.masterSeed, {
        facetSalt: hexToBytes(facet.saltHex),
        place: challenge.place,
        season: effSeason,
      });
      try {
        const credential = await home.mintZkFacetCredential({
          facetId,
          targetDevice: { deviceId: self.deviceId, facetKeyPair },
          place: challenge.place,
          season: effSeason,
          seasonEndMs: effSeasonEndMs,
          audience: challenge.audience || AUDIENCE_CURRENT_MEMBER,
          publicSeatsBundle: bundle,
          trustedRollSignerPublicKeyHex: trustedSigner,
          secrets,
          validAtMs: now,
        });
        return signZkPseudonymSignIn({
          challenge,
          credential,
          deviceFacetKey: facetKeyPair,
          ...(displayLabel ? { displayLabel } : {}),
        });
      } finally {
        secrets.changingSecret.fill(0);
        secrets.lastingSecret.fill(0);
        facetKeyPair.seed.fill(0);
      }
    }

    // Path 2: Daily Delegated device — unwraps ONLY its own HPKE-sealed seasonal credential (ZERO access to s_lasting!)
    const candidates = Object.values(cur.delegations).filter(d =>
      d.deviceId === self.deviceId
      && d.facetId === facetId
      && d.place === challenge.place
      && d.seasonEndMs > now
      && (!input.season || d.season === input.season),
    );
    candidates.sort((a, b) => b.seasonEndMs - a.seasonEndMs);
    const chosen = candidates[0];
    if (!chosen) {
      throw refused('DELEGATION_MISSING', 'No active seasonal pass for this pseudonym on this device. Refresh seasonal passes from a Vault Prover device.');
    }
    const aad = `facet-delegation:${app.logId}:${self.deviceId}:${facetId}:${challenge.place}:${chosen.season}`;
    const bundle = (await openForDevice(self, aad, chosen.envelope)) as DelegatedFacetBundle;
    const facetKeyPair = deriveFacetDeviceKey(self.masterSeed, {
      facetSalt: hexToBytes(bundle.facetSaltHex),
      place: challenge.place,
      season: chosen.season,
    });
    try {
      if (facetKeyPair.keyIdHex !== bundle.credential.deviceFacetKeyIdHex) {
        throw refused('DELEGATION_KEY_MISMATCH', 'Unwrapped seasonal credential does not match this device derived facet key.');
      }
      return signZkPseudonymSignIn({
        challenge,
        credential: bundle.credential,
        deviceFacetKey: facetKeyPair,
        ...(displayLabel ? { displayLabel } : {}),
      });
    } finally {
      facetKeyPair.seed.fill(0);
    }
  }

  return {
    recoverVaultWithKeyring,
    syncVaultRecoveryIfHeld,
    methods: {
      'homeFacets.status': status,
      'homeFacets.initVault': initVault,
      'homeFacets.syncVaultRecovery': syncVaultRecovery,
      'homeFacets.enrollmentBundle': enrollmentBundle,
      'homeFacets.registerDevice': registerDevice,
      'homeFacets.createFacet': createFacet,
      'homeFacets.setDeviceFacet': setDeviceFacet,
      'homeFacets.setVaultHolder': setVaultHolder,
      'homeFacets.prepareDelegationKey': prepareDelegationKey,
      'homeFacets.syncRoll': syncRoll,
      'homeFacets.mintSeasonalDelegations': mintSeasonalDelegations,
      'homeFacets.createDeviceRevocationProof': createDeviceRevocationProof,
      'homeFacets.rotateChangingSecret': rotateChangingSecret,
      'homeFacets.rotateLastingSecret': rotateLastingSecret,
      'homeFacets.answerChallenge': answerChallenge,
    },
    access: {
      'homeFacets.status': 'read',
      'homeFacets.initVault': 'write',
      'homeFacets.syncVaultRecovery': 'write',
      'homeFacets.enrollmentBundle': 'read',
      'homeFacets.registerDevice': 'write',
      'homeFacets.createFacet': 'write',
      'homeFacets.setDeviceFacet': 'write',
      'homeFacets.setVaultHolder': 'write',
      'homeFacets.prepareDelegationKey': 'write',
      'homeFacets.syncRoll': 'write',
      'homeFacets.mintSeasonalDelegations': 'write',
      'homeFacets.createDeviceRevocationProof': 'read',
      'homeFacets.rotateChangingSecret': 'write',
      'homeFacets.rotateLastingSecret': 'write',
      'homeFacets.answerChallenge': 'read',
    } satisfies OwnerAccess,
  };
}
