// Guardian recovery ("trusted contacts") on a page log, as owner methods (`recovery.*`).
//
// Chronolog's threshold recovery (`LogApplicationSession.setGuardians`, `requestRecovery`,
// `approveRecovery`, `cancelRecovery`, `completeRecovery`; docs/design/HOME_KEYRING.md "Trusted
// contacts"): an administrator names guardians and how many of them must answer; a fresh recovery
// keyring (a reader member sealed every epoch's keys) holds what the recovered account reads, its
// secret Shamir-split among the guardians. A device that lost everything asks, shows a six-digit
// match code, and once `delayMs` has passed (a day by default, while the account's live devices can
// cancel) the threshold of guardians reseal their shares to it; it then rebuilds the keyring, takes
// the setter's account's grants and adopts the keys with nobody else online. The keyring holds the
// key groups the recovered account holds (Home's owner-only `access` group included), so the recovered
// device opens everything a device of the account would. Guardians never become members and never
// read application data.
//
// The CLI (`tendril admission recovery-*`) and Personal Home (session/log-home-guardians.mjs) call
// these methods. Home's trusted contacts are guardian keys Home derives per account; a page's CLI
// guardian is the agent's own device key (`recovery.approve`).
import { DEFAULT_RECOVERY_DELAY_MS } from '@chronolog/peer-session/log-service';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { confirmMemberKeys } from './log-member-keys.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').AuthorityRegisters} AuthorityRegisters */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */
/** @typedef {NonNullable<NonNullable<Parameters<LogApplicationSession['requestRecovery']>[0]>['attestation']>} JoinAttestation */
/** @typedef {{ readonly publicKey?: string, readonly publicKeyHex?: string, readonly wrapKey?: string, readonly wrapKeyHex?: string, readonly label?: string }} GuardianInput A guardian as callers name it. */
/**
 * @typedef {object} GuardiansInput
 * @property {readonly GuardianInput[]} [guardians] At least one.
 * @property {number} [threshold] How many of them must answer (two, or the only one).
 * @property {number} [delayMs]
 * @property {number} [expiresAtMs]
 */

const SIGNING_KEY = /^[0-9a-f]{3904}$/u;
const DEVICE_KEY = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u;
const WRAP_KEY = /^[0-9a-f]{2368}$/u;
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });

/**
 * A guardian as callers name it: `{ publicKey | publicKeyHex, wrapKey | wrapKeyHex, label? }`.
 * @param {GuardianInput | null | undefined} raw
 */
function guardianSpec(raw) {
  const publicKeyHex = raw?.publicKeyHex ?? raw?.publicKey ?? '';
  const wrapKeyHex = raw?.wrapKeyHex ?? raw?.wrapKey ?? '';
  if (!SIGNING_KEY.test(publicKeyHex) || !WRAP_KEY.test(wrapKeyHex)) {
    throw refused('RECOVERY_GUARDIAN_INVALID', 'Each trusted contact needs its ML-DSA-65 key (publicKey, 3904 hex) and ML-KEM-768 key (wrapKey, 2368 hex).');
  }
  const label = typeof raw?.label === 'string' ? raw.label.trim().slice(0, 64) : '';
  return { publicKeyHex, wrapPublicKey: wrapKeyHex, ...(label ? { label } : {}) };
}

/**
 * What `recovery.status` answers: the guardians (no sealed shares), pending requests, and this device's own.
 * @param {LogApplicationSession} app
 */
export function recoveryStatus(app) {
  const g = app.guardians;
  const requests = app.recoveryRequests().map(r => ({ ...r, self: r.principalHex === app.id }));
  return {
    guardians: g ? {
      threshold: g.threshold, delayMs: g.delayMs, setAtMs: g.setAtMs, keyringHex: g.keyringHex,
      ...(g.accountId !== undefined ? { accountId: g.accountId } : {}),
      contacts: g.guardians.map(x => ({ publicKey: x.principalHex, ...(x.label !== undefined ? { label: x.label } : {}) })),
    } : null,
    requests,
    self: {
      publicKey: app.id,
      member: app.isMember(),
      request: requests.find(r => r.self) ?? null,
    },
  };
}

/**
 * Name (or replace) the log's guardians; under a quorum the change is proposed. A recovered device
 * holds what the setter's account holds (its grants), so there is no role to choose.
 * @param {LogApplicationSession} app
 * @param {GuardiansInput} [options]
 */
export async function setGuardians(app, { guardians, threshold, delayMs, expiresAtMs } = {}) {
  if (!Array.isArray(guardians) || guardians.length === 0) throw refused('RECOVERY_GUARDIANS_REQUIRED', 'Choose at least one trusted contact.');
  const specs = guardians.map(guardianSpec);
  if (new Set(specs.map(s => s.publicKeyHex)).size !== specs.length) throw refused('RECOVERY_GUARDIAN_DUPLICATE', 'Each trusted contact counts once.');
  const n = Number(threshold ?? Math.min(2, specs.length));
  if (!Number.isSafeInteger(n) || n < 1 || n > specs.length) throw refused('RECOVERY_THRESHOLD_INVALID', `Choose how many must help: 1 to ${specs.length}.`);
  const before = app.session.authority?.latest().registers.guardians?.keyringHex ?? null;
  const proposal = await app.setGuardians({
    guardians: specs, threshold: n, delayMs: delayMs ?? DEFAULT_RECOVERY_DELAY_MS,
    ...(expiresAtMs ? { expiresAtMs } : {}),
  });
  if (!proposal) await keyringReadsGroups(app, before);
  return proposal ? { proposed: proposal } : recoveryStatus(app);
}

/**
 * The recovery keyring holds the key groups the recovered account holds. Chronolog grants it
 * `reader` on the page, and a key group cut from the page (a declared group: Home's owner-only
 * `access`) admits only who it names: so each such group this device holds names the keyring too
 * (`reader` on `keys:<group>`), the replaced keyring's grants go, and the keyring is sealed the keys.
 * @param {LogApplicationSession} app
 * @param {string | null} replaced
 */
async function keyringReadsGroups(app, replaced) {
  const regs = app.session.authority?.latest().registers;
  const keyring = regs?.guardians?.keyringHex;
  if (!keyring) return;
  const subject = deviceSubjectOf(keyring), old = replaced && replaced !== keyring ? deviceSubjectOf(replaced) : null;
  /** @type {AuthorityAssertion[]} */
  const assertions = [];
  for (const group of regs.groups.keys()) {
    if (!app.holdsGroup(group) || app.holdsGroup(group, keyring)) continue;
    assertions.push({ relation: 'grant', subject, role: 'reader', target: `keys:${group}` });
  }
  for (const g of regs.grants.values()) {
    if (old !== null && g.subject === old && g.target.startsWith('keys:')) assertions.push({ relation: 'revoke_grant', subject: old, role: g.role, target: g.target });
  }
  if (assertions.length === 0) return;
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw refused(res.code, `The trusted contacts' keyring was not given the page's key groups: ${res.code}`);
  await confirmMemberKeys(app, keyring);
}

/**
 * Ask the guardians to recover this device. When they recover an account (Tendriller's Home
 * always names its owner's), only a device signed in as it may ask: one the log knows as that
 * account, or one carrying the host's fresh sign-in `attestation` for this device.
 * @param {LogApplicationSession} app
 * @param {{ label?: string, attestation?: JoinAttestation }} [options]
 */
export function requestRecovery(app, { label, attestation } = {}) {
  const text = typeof label === 'string' ? label.trim().slice(0, 64) : '';
  return app.requestRecovery({ ...(text ? { label: text } : {}), ...(attestation ? { attestation } : {}) });
}

/**
 * Complete threshold guardian recovery and optionally run `onKeyring(keyring)` in Worker RAM
 * (e.g., to decrypt Home's `homeVault` recovery box) before zeroing the rebuilt keyring.
 * @param {LogApplicationSession} app
 * @param {((keyring: import('./log-primitives.mjs').LogPrincipalIdentity) => Promise<unknown> | unknown) | null} [onKeyring]
 * @returns {Promise<{ readonly role: string | null, readonly keys: number, readonly vaultRecovered?: boolean }>}
 */
export async function completeRecoveryWithKeyring(app, onKeyring = null) {
  if (!onKeyring) return app.completeRecovery();
  const entrance = await app.session.entrance();
  const keyring = await entrance.completeRecovery();
  try {
    const keys = await app.unlockWith(keyring);
    if (keys > 0) await app.caughtUp();
    else await app.sync();
    if (!app.can('admin')) await app.confirmDevice(app.id, { with: keyring }).catch(() => {});
    const extra = await onKeyring(keyring);
    const self = app.members().find(m => m.principalHex === app.id);
    const vaultRecovered = Boolean(extra && typeof extra === 'object' && 'recovered' in extra && extra.recovered === true);
    return { role: self?.role ?? null, keys, ...(extra && typeof extra === 'object' ? { vaultRecovered } : {}) };
  } finally {
    keyring.signingSeed.fill(0);
    keyring.wrapSecretKey.fill(0);
  }
}

/**
 * The `recovery.*` owner methods of a page Worker or agent program:
 * - `recovery.status`: guardians, pending requests (label, ready time, shares of threshold, match
 *   code) and this device's own request;
 * - `recovery.setup({ guardians: [{ publicKey, wrapKey, label? }], threshold, delayMs? })`
 *   and `recovery.clear()` (an administrator);
 * - `recovery.request({ label? })` (with the host's sign-in attestation, `signIn()`, when the page
 *   Worker has one) and `recovery.complete()` on the device that lost access;
 * - `recovery.approve(device)` as a guardian whose key is this device's own;
 * - `recovery.cancel(device?)` (an admitter, a device of the recovered account, or the requester).
 * @param {LogApplicationSession} app
 * @param {{
 *   signIn?: (() => Promise<JoinAttestation | undefined>) | null,
 *   onGuardiansChanged?: (() => Promise<unknown> | unknown) | null,
 *   onRecoveredKeyring?: ((keyring: import('./log-primitives.mjs').LogPrincipalIdentity) => Promise<unknown> | unknown) | null,
 * }} [options]
 */
export function recoveryExtensions(app, { signIn = null, onGuardiansChanged = null, onRecoveredKeyring = null } = {}) {
  return {
    methods: {
      'recovery.status': async () => recoveryStatus(app),
      'recovery.setup': async (/** @type {GuardiansInput} */ input) => {
        const res = await setGuardians(app, input);
        if (!('proposed' in res) && onGuardiansChanged) await onGuardiansChanged();
        return res;
      },
      'recovery.clear': async () => {
        const proposal = await app.setGuardians(null);
        if (!proposal && onGuardiansChanged) await onGuardiansChanged();
        return proposal ? { proposed: proposal } : recoveryStatus(app);
      },
      /**
       * @param {{ label?: string, attestation?: JoinAttestation }} [options]
       */
      'recovery.request': async ({ label, attestation } = {}) => requestRecovery(app, { label, attestation: attestation ?? (signIn && app.guardians?.accountId !== undefined ? await signIn() : undefined) }),
      'recovery.numbers': () => app.recoveryNumbers(),
      'recovery.approve': async (/** @type {string} */ device, /** @type {string | Parameters<import('@chronolog/peer-session/entrance').LogEntrance['approveRecovery']>[1]} */ by) => {
        if (!DEVICE_KEY.test(device ?? '')) throw refused('RECOVERY_DEVICE_INVALID', 'Name the requesting device by its id or public key.');
        const entrance = await app.session.entrance();
        const proof = typeof by === 'string' ? { code: by } : by;
        if (!proof || (!('code' in proof) && !('attempts' in proof))) {
          throw refused('RECOVERY_APPROVAL_PROOF_REQUIRED', 'Approve recovery with the device code or a compared recovery number.');
        }
        await entrance.approveRecovery(device, proof);
        return recoveryStatus(app);
      },
      'recovery.cancel': async (/** @type {string | null | undefined} */ device) => {
        await app.cancelRecovery(device ?? app.id);
        return recoveryStatus(app);
      },
      'recovery.complete': () => completeRecoveryWithKeyring(app, onRecoveredKeyring),
    },
    access: /** @type {import('./log-primitives.mjs').OwnerAccess} */ ({
      'recovery.status': 'read', 'recovery.setup': 'write', 'recovery.clear': 'write', 'recovery.request': 'write',
      'recovery.numbers': 'read', 'recovery.approve': 'write', 'recovery.cancel': 'write', 'recovery.complete': 'write',
    }),
  };
}
