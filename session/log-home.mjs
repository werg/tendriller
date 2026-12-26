// Personal Home on the page log: its recovery methods.
//
// A Home recovery code is a 32-byte secret that derives a keyring (contract/keyring.mjs): a
// member of Home's log admitted as `keyring:recovery`, an owner where its person is one. Home's declared `access` group admits it
// (`home-recovery`), so members seal it Home's page key and its access key like any member's. A
// new device of the owner's account opens Home with the code (`unlockWith`) while no other device
// is online. The code may also be kept by the account (sealed by the host, opened only to a device
// of the account on Home's log) or by a passkey (sealed with the passkey's PRF output); both
// copies belong to one enrollment, the keyring's key hash, so a new code retires them.
import { bytesToHex, createWrapKeyPair, hexToBytes, pageRoleOf, signHostRequest } from '@chronolog/peer-session';
import { LogApplicationSession, LogSession, MemoryBytesStore, connectLogService } from '@chronolog/peer-session/log-service';
import { SIGNED_IN, accountRoleOf, accountRoles, registersOf } from './log-grants.mjs';
import { openKeyBytes } from '../contract/key-envelope.mjs';
import { homeInboxId, keyringIdentity, recoveryEnrollmentId } from '../contract/keyring.mjs';
import { admissionExtensions, groupExtensions } from './log-admission.mjs';
import { removeDevice } from './log-removal.mjs';
import { confirmMemberKeys, keyringsSettingUp, settingUpKeyring } from './log-member-keys.mjs';
import { approvalNeeded, codeLetsIn, confirmWithCode, ownRecoveryCodes, RECOVERY_SCOPE } from './log-approval.mjs';
import { governed } from './log-governance.mjs';
import { CENTRAL_KEYRING_SCOPE, centralAccessRoute, setCentralAccess, syncCentralAccess } from './log-central-access.mjs';
export { centralAccessRoute };
import { homeKeyringIdentity, homeSealRoute, openHomeSeal, renewHomeKeyring, retireHomeKeyrings } from './log-home-keyring.mjs';
import { homeRemovalExtensions } from './log-home-removal.mjs';
import { HOME_GUARDIAN_ENTRY, homeGuardianExtensions } from './log-home-guardians.mjs';
export { homeGuardianRoutes } from './log-home-guardians.mjs';
import { homeFacetsExtensions } from './log-home-facets.mjs';
import { completeRecoveryWithKeyring, recoveryStatus, setGuardians } from './log-recovery.mjs';
import { PAGE_ROLE_OF, PERSON_ACCOUNT, delegateToHome, delegateToRoster, homeDelegationGrants, homeDelegationCutTime, readHomeDelegation, rosterDelegationOf, rosterDelegationSource, signsHomeList, stopFollowingHome, watchHomeDelegation } from './log-home-delegation.mjs';
export { rosterDelegationSource };

/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-primitives.mjs').OwnerAccess} OwnerAccess */
/** @typedef {import('./log-central-access.mjs').CentralAccessRoute} CentralAccessRoute */
/** @typedef {import('./log-home-delegation.mjs').LogServiceApi} LogServiceApi */
/** @typedef {import('./log-home-keyring.mjs').HomeSeal} HomeSeal */
/** @typedef {import('./log-home-guardians.mjs').HomeGuardianRoutes} HomeGuardianRoutes */
/** @typedef {import('./log-governance.mjs').LogProposalResult} LogProposalResult */
/** @typedef {ReturnType<LogApplicationSession['members']>[number]} LogMember */
/** @typedef {{ readonly origin: string, readonly pageId: string, readonly secret: string, readonly linkedAtMs: number, readonly earlier?: readonly string[] }} HomeAccessEntry A page Home links (the `homeAccess` topic of the Home template); `earlier`: the inbox seeds before the present one, newest first. */
/** @typedef {Readonly<Record<string, HomeAccessEntry>>} HomeLinks Home's access directory, by page log id. */
/**
 * @typedef {object} HomeRosterAccount
 * @property {string | null} accountId Null for a device without an account.
 * @property {string} homeRole
 * @property {'home' | 'roster' | 'organization'} source Where its role comes from (`homeRoster`).
 * @property {string[]} devices
 * @property {string | null} pageRole The role it holds on the pages Home links.
 * @property {string} [rosterRole]
 */
/** @typedef {{ readonly sourceLogId: string, readonly maxRole: string, readonly cutTimeMs: number, readonly grants: number }} DelegationSummary */
/**
 * Who holds access to a page, as the host reads its log (server/src/log-service.ts
 * `pageAccessSummary`). A page without a log names only `logId` (null) and `central`.
 * @typedef {object} PageAccessSummary
 * @property {string | null} logId
 * @property {unknown} central
 * @property {boolean} [private]
 * @property {string} [admissionMode]
 * @property {string} [approvalScope]
 * @property {string | null} [ownerGrant]
 * @property {string | null} [defaultJoinRole]
 * @property {unknown} [openRoles]
 * @property {readonly { readonly publicKey: string, readonly role: string | null, readonly accountId: string | null, readonly keyring: string | null, readonly keyReady: boolean, readonly creator?: true, readonly named?: true, readonly browser?: string, readonly notedAtMs?: number }[]} [members] `browser`: which browser of the reading person holds it, as the host noted (server/src/device-browsers.ts).
 * @property {readonly { readonly publicKey: string, readonly accountId: string | null, readonly requestedAtMs: number, readonly accountRole?: string, readonly throughHome?: true, readonly role: string | null }[]} [requests]
 * @property {readonly { readonly inviteId: string, readonly role: string, readonly maxUses: number, readonly uses: number, readonly expiresAtMs: number, readonly revoked: boolean, readonly email: string | null }[]} [invites]
 * @property {boolean} [homeLinked]
 * @property {import('./log-home-keyring.mjs').HomeSealRef | null} [homeSeal]
 * @property {DelegationSummary | null} [homeDelegation]
 * @property {DelegationSummary | null} [rosterDelegation]
 */
/** @typedef {import('./log-home-types.mjs').HomePageAnswers} HomePageAnswers */
/** @typedef {import('./log-home-types.mjs').HomePageJson} HomePageJson */
/** @typedef {import('./log-home-types.mjs').HomeListFailure} HomeListFailure */
/** @typedef {import('./log-home-types.mjs').RemovalView} RemovalView */
/** @typedef {import('./log-home-types.mjs').RemovalPage} RemovalPage */
/**
 * Home's route to the account's pages' logs (`homePageRoutes`).
 * @typedef {object} HomePageRoutes
 * @property {(pageId: string, sub: string) => string} url
 * @property {(pageId: string) => string} logUrl
 * @property {(input: string, init?: RequestInit) => Promise<Response>} fetch
 * @property {() => Promise<string[]>} [list] The account's pages that have a log.
 * @property {import('./log-home-removal.mjs').SignOut} [signOut]
 * @property {HomePageJson} json Reads (no body), posts, or with `'PUT'` replaces.
 */
/** `renew`: the public half of a key pair the host could read (empty: none was published), which Home replaces. @typedef {(input?: { readonly wrapKeyHex: string }) => Promise<{ readonly wrapKeyHex?: string | null, readonly renew?: string, readonly ok?: true }>} HomeInboxRoute */
/** The account's choice whether the host may keep keys (server/src/host-keys.ts). @typedef {'kept' | 'leaving' | 'none'} HostKeysState */
/**
 * @typedef {(input: { readonly action: 'leave' | 'forget' | 'finish', readonly after?: string } | { readonly after?: string }) => Promise<{
 *   readonly state?: HostKeysState, readonly pages?: readonly { readonly id: string, readonly logId: string, readonly kept: boolean }[], readonly next?: string | null }>} HostKeysRoute
 */
/**
 * Which recovery copies the account keeps for Home.
 * @typedef {object} RecoveryMethods
 * @property {boolean} accountStorage
 * @property {boolean} passkeyStorage
 * @property {string | null} enrollment
 * @property {boolean} hosted
 * @property {boolean} passkey
 */
/**
 * The account's recovery copies (server/src/home-recovery.ts): read without an input, changed with one.
 * @typedef {{
 *   (): Promise<RecoveryMethods>,
 *   (input: { readonly action: 'open-hosted', readonly enrollment: string, readonly publicKey: string }): Promise<{ readonly box: import('../contract/key-envelope.mjs').KeyEnvelope }>,
 *   (input: { readonly action: 'open-passkey', readonly enrollment: string }): Promise<{ readonly sealed?: string }>,
 *   (input: { readonly action: 'save-hosted' | 'save-passkey' | 'forget', readonly enrollment: string, readonly seed?: string, readonly sealed?: string }): Promise<unknown>,
 * }} RecoveryBackup
 */
/** @typedef {{ readonly hosted?: boolean, readonly passkey?: string | null }} RecoveryCopies Where to keep the code: with the account, or under a passkey (its PRF output, hex). */
/**
 * @typedef {object} HomeExtensionsOptions
 * @property {LogPrincipalIdentity} identity
 * @property {RecoveryBackup} backup
 * @property {HomeInboxRoute | null} [inbox]
 * @property {HomePageRoutes | null} [pages]
 * @property {CentralAccessRoute | null} [central]
 * @property {HostKeysRoute | null} [hostKeys]
 * @property {LogServiceApi | null} [roster]
 * @property {HomeGuardianRoutes | null} [guardians]
 * @property {typeof globalThis.fetch} [fetch]
 * @property {(() => Promise<void>) | null} [ensureZkSeatWasm]
 * @property {() => NonNullable<import('@chronolog/peer-session/log-service').OpenLogApplicationOptions['sandbox']>} [sandbox] Makes the sandbox of a page's log that Home opens (closing that log disposes it: never Home's own); default the runtime's own.
 * @property {Promise<unknown>} [ready] Settled once Home is open and its housekeeping done: Home's list and a removal left off wait for it.
 * @property {{ readonly list: import('./log-home-delegation.mjs').DeviceNote, readonly cameBack: import('./log-home-delegation.mjs').DeviceNote } | null} [notes] What this device keeps for itself: how it left Home's list, and whether it came back with a recovery code.
 */

/**
 * The role a member holds on Home through Home's own log: what its delegations (the team's roster)
 * do not give it. A delegation-free view of the registers, so `pageRoleOf` reads the same rules.
 * @param {LogApplicationSession} app
 * An account a rule for its organization let in (a device of it was attested for a group the log
 * names) holds of its own only what names it otherwise: `@signed-in` counts for whom Home invited.
 * @returns {(principalHex: LogApplicationSession['id']) => { readonly role: string | null, readonly organization: boolean }}
 */
function ownRoles(app) {
  const regs = registersOf(app);
  if (!regs) return () => ({ role: null, organization: false });
  const without = (/** @type {Partial<Record<string | symbol, unknown>>} */ replaced) => new Proxy(regs, { get: (target, prop) => (prop in replaced ? replaced[prop] : Reflect.get(target, prop, target)) });
  const own = without({ sources: new Map() });
  const named = new Set([...regs.grants.values()].map(g => g.subject).concat([...regs.groupMembers.values()].map(m => m.member)).filter(s => s.startsWith('org:')));
  const accountOf = (/** @type {LogApplicationSession['id']} */ key) => regs.accounts.get(key);
  const throughOrganization = new Set([...regs.joinGroups].flatMap(([key, groups]) => (groups.some(g => named.has(`org:${g}`)) ? [accountOf(/** @type {LogApplicationSession['id']} */ (key)) ?? key] : [])));
  const personal = throughOrganization.size === 0 ? own : without({
    sources: new Map(), joinGroups: new Map(),
    grants: new Map([...regs.grants].filter(([, g]) => g.subject !== SIGNED_IN)),
    groupMembers: new Map([...regs.groupMembers].filter(([, m]) => m.member !== SIGNED_IN)),
  });
  return principalHex => {
    const account = accountOf(principalHex), organization = account !== undefined && throughOrganization.has(account);
    return { role: pageRoleOf(app.genesis, organization ? personal : own, principalHex), organization };
  };
}

/**
 * Home's one list of who holds access through Home: the people's accounts on Home (keyrings and
 * agents aside), each with its role on Home, the role it maps to on the pages Home links
 * (`PAGE_ROLE_OF`: an owner or administrator of Home administers the pages), its Home devices and
 * where its role comes from (`source`); and the linked pages.
 *
 * - `source: 'home'`: Home's own log names it: an account holding a Home device with a role of
 *   Home's own, or one of Home's owner accounts (listed with no device: Home's own log names them,
 *   so the host's word adds nothing). Home publishes these as its delegation view
 *   (session/log-home-delegation.mjs); each linked page imports the view and lets it give roles up
 *   to a cap, so a page's log, not Home, verifies who holds a role through Home. A device's key is
 *   its own on each page (a page keeps its identity in its own store), so the entries are
 *   accounts. An account whose last Home device leaves drops out of the view, and with it out of
 *   every page that follows Home.
 * - `source: 'roster'`: on an organization's Home, the team's roster (the host's roster log,
 *   server/src/team-roster.ts, as Home's log imported it) names it, device or not, with the role
 *   the roster gives on Home and on pages (`rosterRole`). Pages follow the roster themselves, so
 *   Home's view does not repeat it.
 * - `source: 'organization'`: only a rule for its organization or team (`org:<group>`) lets it into
 *   Home. That holds while it is a member, which each page's host checks for the page's own rules;
 *   a list would outlast it, so it is on Home and not on the list.
 * @param {LogApplicationSession} app @param {HomeLinks} [links]
 */
export function homeRoster(app, links = {}) {
  const people = (/** @type {LogMember} */ m) => m.role && m.keyringScope === undefined && (m.accountId === undefined || m.accountId === null || PERSON_ACCOUNT(m.accountId));
  /** @type {Map<string, Omit<HomeRosterAccount, 'pageRole' | 'rosterRole'>>} */
  const byAccount = new Map();
  const ownRole = ownRoles(app);
  // The team's roster, as Home's log imported it: its members are on the list with no Home device too
  const roster = rosterDelegationOf(app);
  const rosterRole = new Map((roster?.grants ?? []).filter(g => PERSON_ACCOUNT(g.accountId)).map(g => /** @type {[string, string]} */ ([g.accountId, g.role])));
  for (const m of app.members().filter(people)) {
    const key = m.accountId ?? `pk:${m.principalHex}`;
    const { role: own, organization } = ownRole(m.principalHex);
    const entry = byAccount.get(key) ?? { accountId: m.accountId ?? null, homeRole: own ?? m.role ?? '', source: own ? 'home' : organization && !rosterRole.has(key) ? 'organization' : 'roster', devices: [] };
    if (own && entry.source !== 'home') Object.assign(entry, { homeRole: own, source: 'home' });
    entry.devices.push(m.principalHex);
    byAccount.set(key, entry);
  }
  for (const [accountId, role] of accountRoles(registersOf(app))) {
    if (role === 'owner' && PERSON_ACCOUNT(accountId) && !byAccount.has(accountId)) byAccount.set(accountId, { accountId, homeRole: role, source: 'home', devices: [] });
  }
  for (const [accountId, role] of rosterRole) if (!byAccount.has(accountId)) byAccount.set(accountId, { accountId, homeRole: role, source: 'roster', devices: [] });
  /** @type {HomeRosterAccount[]} */
  const accounts = [...byAccount.values()].map(e => ({
    ...e,
    // A roster member holds the roster's role on pages (they follow the roster directly); Home's own
    // people the role theirs maps to
    pageRole: e.source !== 'home' ? (rosterRole.get(e.accountId ?? '') ?? null) : (PAGE_ROLE_OF[e.homeRole] ?? null),
    ...(rosterRole.has(e.accountId ?? '') ? { rosterRole: rosterRole.get(e.accountId ?? '') } : {}),
    devices: e.devices.sort(),
  })).sort((a, b) => (String(a.accountId ?? a.devices[0]) < String(b.accountId ?? b.devices[0]) ? -1 : 1));
  const pages = Object.entries(links).filter(([logId, e]) => !RESERVED_ENTRIES.has(logId) && e?.pageId)
    .map(([logId, e]) => ({ logId, pageId: e.pageId, origin: e.origin ?? null }))
    .sort((a, b) => (a.logId < b.logId ? -1 : 1));
  return { format: 'tendriller-home-roster/v1', homeLogId: app.logId, ...(roster ? { rosterLogId: roster.sourceLogId } : {}), accounts, pages };
}
/**
 * Home's inbox key is kept as a reserved entry of its access directory (`homeAccess`): its "secret"
 * is the inbox seed. Its log id is SHA-256("tendriller/home-inbox/v1"); no page log has it. Home's
 * program keeps each seed another one replaced (`earlier`): pages may be sealed to any of them, also
 * to one of two that two devices made at the same moment.
 */
export const HOME_INBOX_ENTRY = '9fcf7afba0ae29a3735ac9174a11e58eced830845a2d4fcd804cebf4bf01960e';
export const HOME_INBOX_PAGE = 'home-inbox';
/** Access-directory entries that are Home's own keys, not pages: the inbox seed and the trusted-contact (guardian) secret. */
const RESERVED_ENTRIES = new Set([HOME_INBOX_ENTRY, HOME_GUARDIAN_ENTRY]);
/**
 * The inbox key pair a 32-byte inbox seed derives; the caller zeroes `privateKey`.
 * @param {string} seedHex
 */
export async function inboxKeyPair(seedHex) {
  const material = await crypto.subtle.importKey('raw', keyBytes(seedHex), 'HKDF', false, ['deriveBits']);
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0),
    info: new TextEncoder().encode('tendriller/home-inbox/v1/ML-KEM-768') }, material, 512));
  try { return await createWrapKeyPair(seed); } finally { seed.fill(0); }
}
const HEX64 = /^[0-9a-f]{64}$/u;
/** `hexToBytes` as the fresh, exactly sized buffer Web Crypto takes. */
const keyBytes = (/** @type {string} */ hex) => /** @type {Uint8Array<ArrayBuffer>} */ (hexToBytes(hex));
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });

/**
 * The 32 bytes of a recovery code given as bytes or 64 hex (dashes and spaces ignored); the caller zeroes them.
 * @param {unknown} seed
 * @returns {Uint8Array<ArrayBuffer>}
 */
function seedBytes(seed) {
  if (seed instanceof Uint8Array && seed.length === 32) return Uint8Array.from(seed);
  const hex = typeof seed === 'string' ? seed.replace(/[-\s]/gu, '').toLowerCase() : '';
  if (!HEX64.test(hex)) throw refused('HOME_RECOVERY_CODE_INVALID', 'Enter the 64 characters of your Home recovery code.');
  return keyBytes(hex);
}

const recoveryKeyring = async (/** @type {string} */ logId, /** @type {Uint8Array} */ bytes) => keyringIdentity(bytes, logId);
const wipe = (/** @type {LogPrincipalIdentity} */ keyring) => { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); };

/** @param {string | null | undefined} prf The passkey's PRF output, hex. @param {string} logId @param {string} enrollment */
async function passkeyCipher(prf, logId, enrollment) {
  if (!prf || !HEX64.test(prf)) throw refused('HOME_RECOVERY_PASSKEY_INVALID', 'The passkey could not unlock its recovery copy.');
  const raw = keyBytes(prf);
  try {
    const material = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: keyBytes(logId),
      info: new TextEncoder().encode('home-passkey-recovery/' + enrollment) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { raw.fill(0); }
}

/**
 * Home's owner methods (`homeRecovery.*`, `homeLink.*`, `homeInbox.ensure`, `homeCentral.*`,
 * `homePages.*`, and the trusted contacts' `homeGuardians.*` / `homeGuardian.*`,
 * session/log-home-guardians.mjs, over `guardians`: `homeGuardianRoutes(base)`). `identity` is this device's log identity (its wrap key opens the account's copy);
 * `backup(input?)` reads (no input) or changes the account's recovery copies
 * (`_tendril/account/recovery-backup`); `pages` (`homePageRoutes(base)`) reaches the account's
 * pages' logs through Home; `central` (`centralAccessRoute(...)`) is Home's own central access;
 * `hostKeys` (`hostKeysRoute(base)`) is the account's choice whether the host keeps keys at all;
 * `roster` (`rosterDelegationSource(base)`) reaches the team's roster log on an organization's Home
 * (Home's own log follows it, set up as Home opens, session/log-page.mjs), so Home's sheet turns
 * following it on for a page along with Home's list.
 * @param {LogApplicationSession} app @param {HomeExtensionsOptions} options
 */
export function homeExtensions(app, { identity, backup, inbox: inboxRoute = null, pages = null, central = null, hostKeys = null, roster: rosterSource = null, guardians: guardianRoute = null, fetch: fetchFn, ensureZkSeatWasm = null, sandbox, ready = Promise.resolve(), notes = null }) {
  /** This person's newest recovery code on the log, if any: its keyring's key and enrollment id. */
  const active = async () => {
    const found = ownRecoveryCodes(app).at(-1);
    return found ? { publicKey: found.principalHex, enrollment: await recoveryEnrollmentId(found.principalHex) } : null;
  };
  const off = () => refused('HOME_RECOVERY_DISABLED', 'Home recovery is off.');
  const requireActive = async () => {
    const kit = await active();
    if (!kit) throw off();
    return kit;
  };
  const manager = () => {
    if (!app.can('admin')) throw refused('HOME_RECOVERY_MANAGER', 'Use a Personal Home device that can manage access.');
  };
  /**
   * Run `work(bytes, keyring)` with a recovery code's keyring, zeroing both after.
   * @template T
   * @param {unknown} seed @param {(bytes: Uint8Array<ArrayBuffer>, keyring: LogPrincipalIdentity) => Promise<T>} work
   */
  const withCode = async (seed, work) => {
    const bytes = seedBytes(seed);
    try {
      const keyring = await recoveryKeyring(app.logId, bytes);
      try { return await work(bytes, keyring); } finally { wipe(keyring); }
    } finally { bytes.fill(0); }
  };
  async function saveCopies(/** @type {Uint8Array<ArrayBuffer>} */ bytes, /** @type {string} */ enrollment, /** @type {RecoveryCopies} */ { hosted = false, passkey = null } = {}) {
    // An approval-required Home's code approves new devices: nobody but the owner keeps it
    if ((hosted === true || passkey) && app.admissionMode === 'approval') {
      throw refused('HOME_RECOVERY_PRIVATE_ONLY', 'This Home requires approval for new devices, so its recovery code stays with you only.');
    }
    if (hosted === true) await backup({ action: 'save-hosted', enrollment, seed: bytesToHex(bytes) });
    if (passkey) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await passkeyCipher(passkey, app.logId, enrollment);
      const sealed = bytesToHex(iv) + bytesToHex(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)));
      await backup({ action: 'save-passkey', enrollment, sealed });
    }
  }
  /** The account's copy, sealed by the host to this device's wrap key on Home's log. */
  async function hostedSeed() {
    const { enrollment } = await requireActive();
    const { box } = await backup({ action: 'open-hosted', enrollment, publicKey: app.publicKeyHex });
    return openKeyBytes(identity.wrapSecretKey, bytesToHex(identity.wrapPublicKey), box, 'tendriller/home-recovery/v1',
      JSON.stringify([app.logId, enrollment, app.publicKeyHex]));
  }
  async function passkeySeed(/** @type {string} */ prf) {
    const { enrollment } = await requireActive();
    const { sealed } = await backup({ action: 'open-passkey', enrollment });
    if (!sealed || !/^[0-9a-f]{120}$/u.test(sealed)) throw refused('HOME_RECOVERY_COPY_INVALID', 'The passkey recovery copy is invalid.');
    const key = await passkeyCipher(prf, app.logId, enrollment);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: keyBytes(sealed.slice(0, 24)) }, key, keyBytes(sealed.slice(24))));
  }
  /**
   * Open Home on this device with a recovery code: take the keys sealed to its keyring. On a Home that
   * approves each device the code (its person's alone there: the host keeps no copy) lets this one in
   * first; where several approve it is its person's confirmation, and Home opens by itself once the
   * others confirm (`openOnceIn`).
   * @param {unknown} seed
   * @returns {Promise<{ recovered: true, keys: number, vaultRecovered?: boolean } | { recovered: false, approval: import('./log-admission.mjs').ApprovalNeeded | null }>}
   */
  async function open(seed) {
    return withCode(seed, async (bytes, keyring) => {
      const canReadAuthority = app.isMember() || app.status?.standing === null;
      if (canReadAuthority) {
        const codes = app.keyrings({ scope: RECOVERY_SCOPE });
        if (codes.length === 0) throw off();
        if (!codes.some(k => k.principalHex === keyring.id)) throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
      }
      if (!app.isMember() && !await approveWithCode(keyring)) {
        openOnceIn(bytes);
        return { recovered: false, approval: approvalNeeded(app) };
      }
      const keys = await app.unlockWith(keyring);
      if (keys > 0) await app.caughtUp();
      // Confirm this device with the recovery code (Chronolog 0.4 Line 15) so a returning owner device
      // signed in via attestation alone graduates from read/write to admin immediately.
      if (!app.can('admin')) await app.confirmDevice(app.id, { with: keyring }).catch(() => {});
      // Decrypt homeVault's recovery:<keyring.id> box if present so this device becomes a Vault Prover.
      const vaultRes = await facets.recoverVaultWithKeyring(keyring).catch(() => ({ recovered: false }));
      // Sync Home's authority state once unlocked
      if (app.session.host) await delegation.flush().catch(() => {});
      await cameBack.set('1').catch(() => {});
      for (const tell of cameBackHeard) tell();
      return { recovered: true, keys, ...(vaultRes.recovered ? { vaultRecovered: true } : {}) };
    });
  }
  /** Ends the wait of a code used on this device, if one is waiting. */
  let endWait = () => {};
  /**
   * Take the keys as soon as the other approvers let this device in: those the owners alone hold only
   * the code can hand on, whoever confirms last. The code stays in this session's memory until then.
   * @param {Uint8Array<ArrayBuffer>} bytes
   */
  function openOnceIn(bytes) {
    endWait();
    const kept = Uint8Array.from(bytes);
    let opening = false;
    const check = () => {
      if (opening || !app.isMember()) return;
      opening = true;
      // A code that was taken back is of no use; anything else (the network) is tried again at the next change
      open(kept).then(end, error => { opening = false; if (String(error?.code ?? '').startsWith('HOME_RECOVERY_')) end(); });
    };
    const stops = [app.onChange(check), app.onStatus(check)];
    const end = () => { for (const stop of stops) stop(); kept.fill(0); if (endWait === end) endWait = () => {}; };
    endWait = end;
    check();
  }
  const notTheirs = () => refused('HOME_RECOVERY_APPROVAL', 'This recovery code cannot let this device in: it belongs to somebody else, or this Home did not approve the device it was made on. Approve this device from another Home device.');
  /** Let this waiting device in with the code's keyring; false while other approvers have to confirm still. @param {LogPrincipalIdentity} keyring */
  async function approveWithCode(keyring) {
    const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === app.id);
    const waits = Boolean(request) || app.status?.standing?.waits === true;
    if (!waits) {
      throw refused('HOME_RECOVERY_APPROVAL', 'This Home requires approval for new devices, and this one has not asked yet. Check your connection, then use your code again.');
    }
    if (request && !codeLetsIn(app, keyring.id, request.accountId)) throw notTheirs();
    if (!request && app.session.host) {
      // Outside a private log, this device does not hold authority registers yet; inspect them as
      // the recovery keyring itself so stale codes report HOME_RECOVERY_CODE_STALE and another
      // person's code is refused before submitting approve_join.
      const probe = new LogSession({ logId: app.logId, identity: keyring, host: app.session.host, domains: [] });
      try {
        await probe.bootFromHost();
      } catch {
        throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
      } finally {
        probe.close?.();
      }
      const regs = probe.authority?.latest().registers;
      if (regs) {
        const isRecovery = regs.keyringScopes.get(keyring.id) === RECOVERY_SCOPE && !regs.revoked.has(keyring.id);
        if (!isRecovery) throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
        const made = regs.keyringOwners.get(keyring.id);
        const person = made?.accountId ?? (made && regs.accounts.get(made.principalHex));
        const accountId = app.status?.standing?.accountId ?? null;
        const ok = person ? person === accountId : accountRoleOf(regs, accountId) !== null;
        if (!ok) throw notTheirs();
      }
    }
    try {
      return await confirmWithCode(app, keyring);
    } catch (error) {
      throw String(/** @type {{ code?: unknown } | null} */ (error)?.code ?? '').startsWith('AUTHORITY_') ? Object.assign(notTheirs(), { cause: error }) : error;
    }
  }
  const directory = () => /** @type {{ links?: HomeLinks, removals?: Record<string, import('./log-home-removal.mjs').RemovalRecord> } | undefined} */ (app.topic('homeAccess')) ?? {};
  const links = () => directory().links ?? {};
  /** Devices being removed from Home and the pages, by their key. */
  const removals = () => directory().removals ?? {};
  /** Said once this device came back with a recovery code: the lost device is the first thing to deal with. */
  const cameBack = notes?.cameBack ?? memoryNote();
  /** @type {Set<() => void>} */
  const cameBackHeard = new Set();
  const roster = (/** @type {HomeLinks} */ l = {}) => homeRoster(app, l);
  // Home's delegation view follows its own list: published whenever the people Home names change
  const delegation = watchHomeDelegation(app, () => homeDelegationGrants(roster()), { ready, kept: notes?.list ?? null });
  const accessHolder = () => {
    const group = app.groupOfTopic('homeAccess');
    const regs = registersOf(app), account = regs?.accounts.get(app.id) ?? null;
    const acctRole = regs && account !== null ? accountRoleOf(regs, account) : null;
    const ownerOrAdmin = app.can('admin') || (app.can('write') && (acctRole === 'owner' || acctRole === 'admin' || app.members().some(m => m.principalHex === app.id && (m.role === 'owner' || m.role === 'admin'))));
    if (group === null || !app.holdsGroup(group) || !ownerOrAdmin) throw refused('HOME_ACCESS_REQUIRED', 'Open Home on a device that holds its access keys to link or open pages.');
  };
  /** Home's inbox key pair: made once (kept in the access directory), its public half published to the account. */
  /** @param {{ publish?: boolean, renew?: boolean }} [options] `renew`: a removed device knows the pair */
  function inbox({ publish = false, renew = false } = {}) {
    // One at a time: two that make a new pair at once would each publish its own
    const run = settlingInbox.then(() => inboxNow(publish, renew));
    settlingInbox = run.catch(() => {});
    return run;
  }
  let settlingInbox = /** @type {Promise<unknown>} */ (Promise.resolve());
  async function inboxNow(/** @type {boolean} */ publish, /** @type {boolean} */ known) {
    accessHolder();
    const published = publish && inboxRoute ? await inboxRoute().catch(() => null) : null;
    let entry = links()[HOME_INBOX_ENTRY];
    const before = entry?.secret;
    let pair = entry ? await inboxKeyPair(entry.secret) : null;
    // The host could read this pair ("Only I hold the key", `leave`): a new one takes its place
    const read = pair !== null && published?.renew !== undefined && (published.renew === '' || published.renew === pair.publicKey);
    // Not under keys the host may have: `leave` takes its keyring off Home first
    if (read && app.keyrings({ scope: CENTRAL_KEYRING_SCOPE }).length) throw refused('HOME_KEYS_LEAVING', 'Home is still replacing its keys. Try again in a moment.');
    if (!pair || read || known) {
      const origin = new URL(globalThis.location?.href ?? 'https://localhost').origin, secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin, pageId: HOME_INBOX_PAGE, secret } })).materialized();
      entry = links()[HOME_INBOX_ENTRY];
      if (!entry || entry.secret === before) throw refused('HOME_INBOX_UNAVAILABLE', 'Home could not keep its inbox key.');
      pair?.privateKey.fill(0);
      pair = await inboxKeyPair(entry.secret);
    }
    if (publish && inboxRoute && published?.wrapKeyHex !== pair.publicKey) await inboxRoute({ wrapKeyHex: pair.publicKey });
    return pair;
  }
  /**
   * A page's Home keyring secret from its seal: by Home's inbox key, or by an earlier one the page is
   * still sealed to. The caller zeroes it.
   */
  async function openSeal(/** @type {string} */ logId, /** @type {HomeSeal} */ seal) {
    for (const seed of links()[HOME_INBOX_ENTRY]?.earlier ?? []) {
      const pair = await inboxKeyPair(seed);
      try { if (seal.inbox === await homeInboxId(pair.publicKey)) return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
    }
    const pair = await inbox();
    try { return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
  }
  // --- The account's pages, managed from Home as each page's Home keyring (an owner of the page) ---
  /** @typedef {{ page: LogApplicationSession, adm: ReturnType<typeof admissionExtensions>['methods'], groups: ReturnType<typeof groupExtensions>['methods'], route: CentralAccessRoute, keepKeys: () => Promise<void>, close: () => Promise<void> }} PageAsHome */
  /** @type {Map<string, Promise<PageAsHome>>} */
  const sessions = new Map();
  app.signal?.addEventListener('abort', () => { for (const open of sessions.values()) void open.then(p => p.close()).catch(() => {}); sessions.clear(); }, { once: true });
  const requirePages = () => {
    if (!pages) throw refused('HOME_PAGES_UNAVAILABLE', 'This Home cannot reach your pages.');
    return pages;
  };
  /**
   * The page's Home keyring: from the secret Home keeps while the page's log names it, else from the
   * page's seal opened with Home's inbox key (a device of the page may have replaced it).
   * @param {string} pageId @param {PageAccessSummary & { logId: string }} summary
   */
  async function pageKeyring(pageId, { logId, members = [] }) {
    accessHolder();
    const identityOf = async (/** @type {Uint8Array} */ secret) => { try { return await homeKeyringIdentity(secret, logId); } finally { secret.fill(0); } };
    const kept = links()[logId]?.secret;
    if (kept) {
      const identity = await identityOf(hexToBytes(kept));
      if (members.some(m => m.publicKey === identity.id)) return identity;
      wipe(identity);
    }
    const { seal } = await requirePages().json(pageId, 'home-seal');
    if (!seal) throw refused('HOME_PAGE_UNLINKED', 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
    return identityOf(await openSeal(logId, seal));
  }
  /**
   * The page's log, as its Home keyring (cached while Home runs). Home's keyring is an owner of a
   * linked private page; a paranoid page has no keyring, so Home cannot act there.
   * @param {string} pageId
   */
  function pageSession(pageId) {
    const routes = requirePages();
    let open = sessions.get(pageId);
    if (!open) {
      const once = async () => {
        const summary = await routes.json(pageId, 'access');
        if (!summary.logId) throw refused('HOME_PAGE_NO_LOG', 'This page has no log yet: open it once.');
        if (summary.admissionMode === 'approval') throw refused('HOME_PAGE_PARANOID', 'This page requires approval for every device (paranoid mode): manage it from one of its approved devices.');
        const host = connectLogService(routes.logUrl(pageId), { fetch: routes.fetch, signals: false });
        const identity = await pageKeyring(pageId, { ...summary, logId: summary.logId });
        const reader = signHostRequest({ action: 'read', to: host.address, logId: summary.logId, body: null, issuedAtMs: Date.now(), signer: identity });
        const wipeKey = () => { identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };
        const unauthorized = (/** @type {unknown} */ err) => /PULL_UNAUTHORIZED|REQUEST_UNAUTHORIZED|AUTHORITY_UNAUTHORIZED/u.test(`${String(/** @type {{ code?: unknown } | null} */ (err)?.code ?? '')}:${String(/** @type {{ message?: unknown } | null} */ (err)?.message ?? err)}`);
        let genesis;
        try {
          genesis = await host.genesisOf(summary.logId, { reader });
        } catch (error) { wipeKey(); if (unauthorized(error)) return null; throw error; }
        const page = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, ...(sandbox ? { sandbox: sandbox() } : {}) });
        // Home holds a page's keys only while it runs: what comes in as this keyring later (a new
        // device, with nobody else there) needs those Home made itself from the service too
        /** @type {Map<string, string>} */
        const kept = new Map();
        const keepKeys = async () => {
          const now = [...registersOf(page)?.groups ?? []].map(([group, g]) => /** @type {const} */ ([group, g.currentEpoch]));
          if (now.every(([group, epoch]) => kept.get(group) === epoch)) return;
          await confirmMemberKeys(page, page.id);
          for (const [group, epoch] of now) kept.set(group, epoch);
        };
        const close = async () => { await page.close().catch(() => {}); wipeKey(); };
        try {
          await page.sync();
        } catch (error) { await close(); if (unauthorized(error)) return null; throw error; }
        if (!page.isMember()) { await close(); return null; }
        const route = centralAccessRoute(routes.url(pageId, 'central-access'), /** @type {typeof fetch} */ (routes.fetch));
        const adm = admissionExtensions(page, { inviteEmail: body => routes.json(pageId, 'invite-email', body), self: registersOf(app)?.accounts.get(app.id) ?? null });
        return { page, adm: adm.methods, groups: groupExtensions(page).methods, route, keepKeys, close };
      };
      // A device of the page may replace its Home keyring just then: the page has another one now
      open = (async () => {
        const opened = await once() ?? await once();
        if (!opened) throw refused('HOME_PAGE_UNLINKED', 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
        return opened;
      })();
      open.catch(() => sessions.delete(pageId));
      sessions.set(pageId, open);
    }
    return open;
  }
  /**
   * Governance: an access change on a page is one fact signed by an owner of its log (Home's
   * keyring) while the page governs by roles (the default). On a page under an M-of-N quorum the
   * change becomes a proposal (session/log-governance.mjs) that its approvers endorse; the admission
   * methods already propose, and the rest go through `governed` here.
   */
  /**
   * @template T
   * @param {string} pageId
   * @param {(on: Omit<PageAsHome, 'keepKeys' | 'close'>) => T | Promise<T>} change
   * @returns {Promise<T | { proposed: LogProposalResult }>}
   */
  const actOn = async (pageId, change) => {
    const { page, adm, groups, route, keepKeys } = await pageSession(pageId);
    await page.sync().catch(() => {});
    const outcome = await governed(page, () => change({ page, adm, groups, route })).catch(async error => { await keepKeys().catch(() => {}); throw error; });
    await keepKeys();
    return outcome.applied === true ? outcome.value : { proposed: outcome.proposed };
  };
  /** The proposal an access change became under the page's quorum, if it did. */
  const proposedOf = (/** @type {object} */ r) => /** @type {{ readonly proposed?: LogProposalResult }} */ (r).proposed;
  const pageMethods = {
    /** Who holds access to an account's page (members, join requests, invites, central access), and whether Home manages it. */
    'homePages.access': async (/** @type {string} */ pageId) => {
      const summary = await requirePages().json(pageId, 'access');
      // Whether the page follows Home's list, and how far behind Home's latest cut it is
      const d = summary.homeDelegation ?? null;
      const latest = d?.sourceLogId === app.logId && app.session.host ? await homeDelegationCutTime(app.session.host, app.logId).catch(() => null) : null;
      const followsHome = d?.sourceLogId === app.logId ? { ...d, homeCutTimeMs: latest, current: latest !== null ? d.cutTimeMs >= latest : null } : null;
      // Whether it follows the team's roster too (an organization's Home and its pages)
      const r = summary.rosterDelegation ?? null;
      const followsRoster = r && r.sourceLogId === rosterDelegationOf(app)?.sourceLogId ? r : null;
      return { ...summary, managedByHome: Boolean(summary.homeLinked && summary.admissionMode !== 'approval'), followsHome, followsRoster };
    },
    /** Let a device that asked to join in (with its account's role, or `role`). */
    'homePages.approve': (/** @type {string} */ pageId, /** @type {string} */ publicKey, /** @type {import('./log-admission.mjs').RoleInput | undefined} */ role = undefined) =>
      actOn(pageId, ({ adm }) => adm['admission.approve'](publicKey, role)).then(r => (proposedOf(r) ? { proposed: proposedOf(r) } : true)),
    'homePages.decline': (/** @type {string} */ pageId, /** @type {string} */ publicKey) => actOn(pageId, ({ page }) => page.declineJoin(publicKey)).then(() => true),
    /** Remove a device (or decline its request); the page's keys rotate. */
    'homePages.remove': (/** @type {string} */ pageId, /** @type {string} */ publicKey) =>
      actOn(pageId, ({ adm }) => adm['admission.remove'](publicKey)).then(r => (proposedOf(r) ? { proposed: proposedOf(r) } : true)),
    /**
     * An invite on the page's log that carries its keys (email-bound when an address is given).
     * @param {string} pageId
     * @param {{ role?: import('./log-admission.mjs').RoleInput, email?: string | null, expiresInMs?: number }} [options]
     */
    'homePages.invite': (pageId, { role = 'writer', email = null, expiresInMs } = {}) => actOn(pageId, async ({ adm }) => {
      const invite = await adm['admission.invite']({ role, ...(expiresInMs ? { expiresInMs } : {}), binding: email ? { kind: 'email', email } : { kind: 'open' } });
      return { inviteId: invite.inviteId, role: invite.role, expiresAtMs: invite.expiresAtMs, fragment: invite.fragment, carriesKeys: invite.carriesKeys, binding: invite.binding, ...(invite.link ? { link: invite.link } : {}) };
    }),
    /** The agents waiting to be let into one of the page's private areas (session/log-group-asks.mjs `GroupAsk`). */
    'homePages.asks': async (/** @type {string} */ pageId) => {
      const { page, groups } = await pageSession(pageId);
      await page.sync();
      return groups['groups.asks']();
    },
    /** Let an agent that asked into a private area of the page (`allow: true`), or decline it. */
    'homePages.answerAsk': (/** @type {string} */ pageId, /** @type {string} */ group, /** @type {string} */ member, /** @type {boolean} */ allow) => actOn(pageId, ({ groups }) => groups['groups.answer'](group, member, { allow })),
    'homePages.revokeInvite': (/** @type {string} */ pageId, /** @type {string} */ inviteId) => actOn(pageId, ({ adm }) => adm['admission.revokeInvite'](inviteId)).then(() => true),
    /** Turn the page's central access on or off (removing it rotates the page keys). */
    'homePages.central': (/** @type {string} */ pageId, /** @type {boolean} */ on) => actOn(pageId, ({ page, route }) => setCentralAccess(page, route, on === true)),
    /**
     * Let Home's list give roles on the page (up to `maxRole`, administrator by default), or stop:
     * the page then keeps only the access its own log grants.
     * @param {string} pageId
     * @param {boolean} on
     * @param {{ maxRole?: string }} [options]
     */
    'homePages.follow': (pageId, on, { maxRole } = {}) => actOn(pageId, async ({ page }) => {
      if (on !== true) return stopFollowingHome(page);
      await delegation.flush();
      const outcome = await delegateToHome(page, { homeLogId: app.logId, source: app.session.host, ...(maxRole ? { maxRole } : {}), force: true });
      if (outcome?.pending) throw refused('HOME_DELEGATION_UNPUBLISHED', 'Open Home on a device that manages it once, so it can publish its list, then try again.');
      // An organization's Home: the page follows the team's roster too, under the same cap
      const team = rosterDelegationOf(app);
      const roster = team && rosterSource ? await delegateToRoster(page, { rosterLogId: team.sourceLogId, source: rosterSource, ...(maxRole ? { maxRole } : {}), force: true }) : null;
      return { ...outcome, ...(roster ? { roster } : {}) };
    }),
  };
  /**
   * Remove a device from Home: Home's list is the source of truth for who holds access through
   * Home. Once the device's account has no device left on Home, Home publishes its list without the
   * account: every page that follows Home (`followsHome`) takes the account's roles away as soon as
   * it moves to that cut (the host moves it at once; any member device does as it opens), so Home
   * removes nothing there by hand. A page that does not follow Home still gets the account's devices
   * removed one by one. On every page Home reaches it also removes the same device key (one key kept
   * across pages: an agent's or a native app's; a page's own removal always wins). A page Home
   * cannot act on (paranoid, not linked yet) or that must approve by quorum is listed in
   * `pendingAccess`; pages that follow Home are listed in `followingHome`.
   * @param {string} publicKey
   */
  async function removeHomeDevice(publicKey) {
    if (!app.can('admit')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
    const accountId = app.members().find(m => m.principalHex === publicKey)?.accountId ?? null;
    // This device's own account (the one the log binds its key to) is never removed from Home here
    const own = registersOf(app)?.accounts.get(app.id) ?? null;
    const home = await governed(app, () => removeDevice(app, publicKey));
    const accountGone = home.applied && accountId && accountId !== own
      && !app.members().some(m => m.accountId === accountId && m.role)
      // A member the team's roster names keeps what the roster gives (pages follow the roster themselves)
      && !roster().accounts.some(a => a.accountId === accountId && a.source === 'home');
    const pendingAccess = [];
    /** @type {string[]} */
    const removedFrom = [];
    const followingHome = [];
    // Publish the list without the account now: following pages move to it right after
    if (accountGone) await delegation.flush();
    if (pages) {
      // The pages Home linked, and the account's other pages with a log (linked while Home was closed)
      const pageIds = new Set();
      try { accessHolder(); for (const p of roster(links()).pages) pageIds.add(p.pageId); } catch { /* not an access holder */ }
      for (const pageId of await pages.list?.().catch(() => []) ?? []) pageIds.add(pageId);
      for (const pageId of [...pageIds].filter(id => /^[a-z2-7]{12}$/u.test(id)).sort()) {
        try {
          const summary = await pages.json(pageId, 'access');
          if (summary.logId === app.logId) continue;
          const follows = summary.homeDelegation?.sourceLogId === app.logId;
          if (follows && accountGone) followingHome.push(pageId);
          // A page that follows Home drops the account with Home's list, unless the page names it too; else only the same device key is removed by hand
          const targets = (summary.members ?? []).filter(m => m.publicKey === publicKey || (accountGone && (!follows || m.named) && m.accountId === accountId && !m.creator)).map(m => m.publicKey);
          if (!targets.length) continue;
          let proposed = false;
          for (const key of targets) {
            const outcome = await actOn(pageId, async ({ page }) => { if (accountGone) await removeDevice(page, key, own); else await page.removeDevice(key); });
            proposed ||= Boolean(/** @type {{ readonly proposed?: unknown } | undefined} */ (outcome)?.proposed);
          }
          (proposed ? pendingAccess : removedFrom).push(pageId);
        } catch { pendingAccess.push(pageId); }
      }
    }
    // The pages follow the list an owner's device signs
    const awaitsOwner = accountGone && !signsHomeList(app);
    return { removed: home.applied, ...(awaitsOwner ? { awaitsOwner: true } : {}), ...(home.applied === true ? {} : { proposed: home.proposed }), removedFrom, pendingAccess, followingHome };
  }
  /**
   * "Only I hold the key": the host keeps no key to Home or the account's private pages. Runs once
   * recovery is the person's own (a code or a passkey, no account copy), and goes on where an
   * earlier run stopped (server/src/host-keys.ts keeps `leaving` until it is through):
   *
   * 1. Home first: its central access keyring goes, so everything written after is out of the host's reach;
   * 2. the host makes no new key for the account's pages, and forgets the ones it has;
   * 3. what it could read in Home and use later is replaced: the key pair pages seal their Home
   *    keyring to, and each page's Home keyring. The page's central access keyring goes too.
   *
   * A page Home cannot act on now (approvers must agree, or a request failed) is named in `later`: the host
   * has forgotten its key all the same, and the next device that manages the page replaces the keys.
   * `forgotten` is called after step 2: the host holds nothing any more that opens Home or a page Home opens.
   * @param {() => void} forgotten
   * @returns {Promise<{ state: HostKeysState, changed: boolean, later: string[] }>}
   */
  async function leave(forgotten) {
    if (!hostKeys) throw refused('HOST_KEYS_UNAVAILABLE', 'This is not available here.');
    manager();
    const { state = 'kept' } = await hostKeys({});
    if (state === 'none') return { state, changed: false, later: [] };
    if (state === 'kept') {
      const { enrollment, hosted } = await backup();
      if (!enrollment || hosted) return { state, changed: false, later: [] };
    }
    // On an approval-required Home no page has a key kept in Home: the host's is what opens a page on a new device
    if (app.admissionMode === 'approval') return { state, changed: false, later: [] };
    if (central && (await central()).state === 'on') await central('DELETE');
    await hostKeys({ action: 'leave' });
    const outcome = await governed(app, () => syncCentralAccess(app, null));
    if (!outcome.applied) throw refused('HOME_CENTRAL_PROPOSED', 'The other approvers of this Home must agree first. It goes on once they have.');
    await app.sync();
    const later = [];
    // A page the host still keeps a key to is one Home cannot open yet: the next device that manages it links it
    /** @type {{ readonly id: string, readonly logId: string }[]} */
    const all = [];
    let /** @type {string | null | undefined} */ after = '';
    do {
      const answer = await hostKeys({ action: 'forget', after });
      all.push(...(answer.pages ?? []).filter(page => !page.kept));
      after = answer.next;
    } while (after);
    forgotten();
    if (pages) {
      const pair = await inbox({ publish: true });
      pair.privateKey.fill(0);
      for (const { id, logId } of all) {
        const inUse = sessions.has(id);
        try { await renewPageKeys(id, logId, pair.publicKey); } catch { later.push(id); }
        // An account may have hundreds of pages: only those somebody is looking at stay open
        if (!inUse) await closePage(id);
      }
    }
    await hostKeys({ action: 'finish' });
    return { state: 'none', changed: true, later };
  }
  async function closePage(/** @type {string} */ pageId) {
    const open = sessions.get(pageId);
    sessions.delete(pageId);
    await open?.then(p => p.close()).catch(() => {});
  }
  /** Take the host's keyring off a page, and give the page a new Home keyring sealed for `homeInbox`. */
  async function renewPageKeys(/** @type {string} */ pageId, /** @type {string} */ logId, /** @type {string} */ homeInbox) {
    const summary = await requirePages().json(pageId, 'access');
    // A page that asks for approval of each device has neither keyring; an unlinked one gets its first from its own devices
    if (summary.admissionMode === 'approval' || !(summary.members ?? []).some(m => m.keyring === 'home' || m.keyring === 'central')) return;
    const { page } = await pageSession(pageId);
    await page.sync();
    const outcome = await governed(page, () => syncCentralAccess(page, null));
    if (!outcome.applied) throw refused('HOME_PAGE_PROPOSED', 'The other approvers of this page must agree first.');
    const sealed = homeSealRoute(requirePages(), pageId), secret = await renewHomeKeyring(page, { homeInbox, seal: sealed });
    // Home acts as the new keyring from here on, and keeps its secret where it kept the old one
    const seal = await sealed(), entry = links()[logId];
    if (entry && seal) {
      const now = secret ?? await openSeal(logId, seal);
      try {
        if (entry.secret !== bytesToHex(now)) await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId, origin: entry.origin, pageId, secret: bytesToHex(now) } })).materialized();
      } finally { now.fill(0); }
    }
    secret?.fill(0);
    await closePage(pageId);
    const { page: again, keepKeys } = await pageSession(pageId);
    if (again.publicKeyHex !== seal?.keyring) throw refused('HOME_PAGE_UNLINKED', 'This page has another link to your Home. Open it once on a device that manages it.');
    await retireHomeKeyrings(again);
    await keepKeys();
  }
  /** One run at a time. @type {{ readonly whole: ReturnType<typeof leave>, readonly forgotten: ReturnType<typeof leave> } | null} */
  let leaving = null;
  function leaveHost({ wait = false } = {}) {
    if (!leaving) {
      const { promise, resolve } = /** @type {PromiseWithResolvers<Awaited<ReturnType<typeof leave>>>} */ (Promise.withResolvers());
      const whole = leave(() => resolve({ state: 'leaving', changed: true, later: [] })).finally(() => { leaving = null; });
      whole.catch(() => {}); // stopped half way: Home goes on when it opens next
      leaving = { whole, forgotten: Promise.race([promise, whole]) };
    }
    return wait ? leaving.whole : leaving.forgotten;
  }
  const removal = homeRemovalExtensions(app, {
    ready, cameBack, pages, sandbox, signOut: pages?.signOut ?? null, accessHolder, records: removals, openSeal, linkOf: logId => links()[logId], publishList: () => delegation.flush(),
    inboxSeed: () => links()[HOME_INBOX_ENTRY]?.secret ?? null,
    inboxKey: async () => { const pair = await inbox({ publish: true }); pair.privateKey.fill(0); return pair.publicKey; },
    forgetCode: async () => { const { enrollment } = await backup(); if (enrollment) await backup({ action: 'forget', enrollment }); },
    renewInbox: async () => { (await inbox({ publish: true, renew: true })).privateKey.fill(0); },
    forget: pageId => { void sessions.get(pageId)?.then(p => p.close()).catch(() => {}); sessions.delete(pageId); },
  });
  const contacts = homeGuardianExtensions(app, { links, accessHolder, route: guardianRoute, sandbox });
  const facets = homeFacetsExtensions(app, { identity, ...(fetchFn ? { fetch: fetchFn } : {}), ensureZkSeatWasm });
  /** Take back this person's recovery codes but `except`; returns how many left (each removal rotates the page keys). */
  const removeRecoveryKeyrings = async (/** @type {string | null} */ except = null) => {
    let removed = 0;
    for (const m of ownRecoveryCodes(app)) if (m.principalHex !== except) { await app.revokeKeyring(m.principalHex); removed += 1; }
    return removed;
  };
  return {
    methods: {
      ...pageMethods,
      ...contacts.methods,
      ...facets.methods,
      ...removal.methods,
      'homeGuardians.setup': async (/** @type {Parameters<typeof contacts.methods['homeGuardians.setup']>[0]} */ options = {}) => {
        const res = await contacts.methods['homeGuardians.setup'](options);
        if (!('proposed' in res)) await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return res;
      },
      'homeGuardians.clear': async () => {
        const res = await contacts.methods['homeGuardians.clear']();
        await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return res;
      },
      'recovery.setup': async (/** @type {import('./log-recovery.mjs').GuardiansInput} */ input) => {
        const res = await setGuardians(app, input);
        if (!('proposed' in res)) await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return res;
      },
      'recovery.clear': async () => {
        const proposal = await app.setGuardians(null);
        if (!proposal) await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return proposal ? { proposed: proposal } : recoveryStatus(app);
      },
      'recovery.complete': () => completeRecoveryWithKeyring(app, keyring => facets.recoverVaultWithKeyring(keyring)),
      /** Home's devices and the role each holds on the pages Home links (the view Home will export to its pages). */
      'homeDevices.roster': () => { accessHolder(); return roster(links()); },
      /** Publish Home's delegation view now if the roster changed since its last cut (it also does so on its own). */
      'homeDelegation.publish': async () => (await delegation.flush()) ?? { published: false },
      /** Home's latest published cut: its cutTimeMs, source time and grants (null before the first). */
      'homeDelegation.status': async () => {
        const cut = app.session.host && await readHomeDelegation(app.session.host, app.logId);
        const cutTimeMs = cut?.cutTimeMs ?? app.session.authority?.latest().registers.timeMs ?? null;
        return cutTimeMs === null ? null : { cutTimeMs, grants: homeDelegationGrants(roster()) };
      },
      /** Why Home's list last failed to go out (null: it is out); pages that follow it keep the one they have. */
      'homeDelegation.failure': () => delegation.failure(),
      /** The pages that follow Home's list and have not taken its latest cut. */
      'homeDelegation.behind': async () => {
        accessHolder();
        const latest = app.session.host ? await homeDelegationCutTime(app.session.host, app.logId) : null;
        /** @type {{ readonly pageId: string, readonly origin: string | null, readonly unreachable?: true }[]} */
        const behind = [];
        await Promise.all(roster(links()).pages.map(async ({ pageId, origin }) => {
          try {
            const d = (await requirePages().json(pageId, 'access')).homeDelegation;
            if (d?.sourceLogId === app.logId && (latest === null || d.cutTimeMs < latest)) behind.push({ pageId, origin });
          } catch { behind.push({ pageId, origin, unreachable: true }); }
        }));
        return behind.sort((a, b) => (a.pageId < b.pageId ? -1 : 1));
      },
      'admission.removeHomeDevice': (/** @type {string} */ publicKey) => removeHomeDevice(publicKey),
      /** Home's own central access: the host keeps Home's keys and opens Home on new devices of the account. */
      'homeCentral.status': async () => {
        if (!central) throw refused('HOME_CENTRAL_UNAVAILABLE', 'Central access is not available here.');
        // On the log, and its keys stored with the host (a keyring this device is still setting up does not count)
        const settingUp = keyringsSettingUp(app);
        return { ...(await central()), centralOnLog: app.keyrings({ scope: 'central' }).some(m => !settingUp.has(m.principalHex)) };
      },
      'homeCentral.set': async (/** @type {boolean} */ on) => {
        if (!central) throw refused('HOME_CENTRAL_UNAVAILABLE', 'Central access is not available here.');
        if (!app.can('admit')) throw refused('HOME_CENTRAL_MANAGER', 'Use a Personal Home device that can manage access.');
        return setCentralAccess(app, central, on === true);
      },
      'homeRecovery.methods': () => backup(),
      /**
       * Turn on (or replace) recovery with a new code, and keep it with the account or a passkey too.
       * @param {string | Uint8Array} seed
       * @param {RecoveryCopies & { expectedEnrollment?: string | null }} [options]
       */
      'homeRecovery.enable': async (seed, { hosted = false, passkey = null, expectedEnrollment } = {}) => {
        manager();
        return withCode(seed, async (bytes, keyring) => {
          const before = await active();
          if (expectedEnrollment !== undefined && before?.publicKey !== keyring.id && (before?.enrollment ?? null) !== expectedEnrollment) {
            throw refused('HOME_RECOVERY_CHANGED', 'Recovery changed on another device. Reopen setup to use the current method.');
          }
          // Recovery counts as on (`homeRecoveryEnabled`) only once all of this has finished
          return settingUpKeyring(app, keyring.id, async () => {
            // An owner's code is an owner's keyring: it hands the signing of Home's list on to the device
            // its person comes back with, and lets that device in where Home approves each one.
            // Enrolling again finishes an earlier attempt that stopped part way (Chronolog repairs it)
            const self = app.members().find(m => m.principalHex === app.id);
            if (app.admissionMode === 'approval' && self?.attested) {
              throw refused('HOME_RECOVERY_DEVICE', 'Make the recovery code on a device this Home approved: this one is in by its sign-in only, so a code made here could not let your next device in.');
            }
            const enroll = () => app.enrollKeyring(keyring, { scope: RECOVERY_SCOPE, ...(hosted ? {} : { hostHeld: false }), ...(app.admissionMode === 'approval' || self?.role === 'owner' ? { role: 'owner' } : {}) });
            const first = await governed(app, enroll);
            if (first.applied === false) {
              // Where several approve, the code counts once they confirmed it; an earlier one stays until then
              if (!first.proposed.applied) return { enrollment: await recoveryEnrollmentId(keyring.id), proposed: first.proposed };
              await enroll();
            }
            // One code a person: their previous keyring leaves (its groups rotate)
            if (await removeRecoveryKeyrings(keyring.id) > 0) {
              // The host holds the keyring's wrap key and the lockboxes of the epochs the removal
              // started, so the code opens Home on a new device
              await enroll();
            }
            const enrollment = await recoveryEnrollmentId(keyring.id);
            await saveCopies(bytes, enrollment, { hosted, passkey });
            // Re-seal homeVault so the new recovery keyring receives boxes['recovery:<keyring.id>'].
            await facets.syncVaultRecoveryIfHeld().catch(() => {});
            // A copy of the code before this one goes with it (an approval-required Home has none)
            if (before && before.enrollment !== enrollment && !hosted && !passkey && app.admissionMode !== 'approval') await backup({ action: 'forget', enrollment: before.enrollment });
            void delegation.flush(); // The code signs Home's list too, before this device may be gone
            return { enrollment };
          });
        });
      },
      /**
       * Keep the active code with the account or a passkey too (the code, or a copy, proves it).
       * @param {string | Uint8Array | RecoveryCopies | null | undefined} credential
       * @param {RecoveryCopies} [options]
       */
      'homeRecovery.saveMethod': async (credential, options = {}) => {
        manager();
        const copy = typeof credential === 'object' && !(credential instanceof Uint8Array) ? credential : null;
        const seed = copy?.hosted ? await hostedSeed() : copy?.passkey ? await passkeySeed(copy.passkey) : credential;
        try {
          return await withCode(seed, async (bytes, keyring) => {
            const kit = await requireActive();
            if (kit.publicKey !== keyring.id) throw refused('HOME_RECOVERY_CODE_STALE', 'Enter the recovery code for this Home.');
            await saveCopies(bytes, kit.enrollment, options);
            return { enrollment: kit.enrollment };
          });
        } finally { if (seed instanceof Uint8Array) seed.fill(0); }
      },
      'homeRecovery.open': (/** @type {string | Uint8Array} */ seed) => open(seed),
      'homeRecovery.openHosted': async () => { const seed = await hostedSeed(); try { return await open(seed); } finally { seed.fill(0); } },
      'homeRecovery.openPasskey': async (/** @type {string} */ prf) => { const seed = await passkeySeed(prf); try { return await open(seed); } finally { seed.fill(0); } },
      /** Whether the host keeps keys to Home and the account's private pages, and to how many pages it does now. */
      'hostKeys.status': async () => {
        if (!hostKeys) throw refused('HOST_KEYS_UNAVAILABLE', 'This is not available here.');
        const pageIds = [];
        let /** @type {HostKeysState} */ choice = 'kept', /** @type {string | null | undefined} */ after = '';
        do {
          const { state = 'kept', pages: some = [], next } = await hostKeys({ after });
          choice = state;
          for (const page of some) if (page.kept) pageIds.push(page.id);
          after = next;
        } while (after);
        return { state: choice, pages: pageIds };
      },
      /** The host keeps no key from now on (`leave`): answers once it holds none, or with `wait` once every page has its new keys. */
      'hostKeys.leave': (/** @type {{ wait?: boolean } | undefined} */ options) => leaveHost(options),
      /**
       * Link a page to Home: a new secret for its log (or the one Home keeps for it at the same
       * origin), kept in Home's access group. The page's administrator enrolls the keyring it derives.
       */
      'homeLink.prepare': async (/** @type {{ logId: string, origin: string, pageId: string }} */ { logId, origin, pageId }) => {
        accessHolder();
        const existing = links()[logId];
        const secret = existing?.origin === origin ? existing.secret : bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
        if (existing?.secret !== secret || existing.pageId !== pageId) {
          await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId, origin, pageId, secret } })).materialized();
        }
        return { secret };
      },
      /**
       * The secret Home keeps for a page log, only for the origin it was linked at. A page its
       * administrator linked while Home was closed has a `seal` (its secret sealed to Home's inbox
       * key, `_tendril/log/home-seal`): Home opens it and keeps the secret for later devices.
       */
      'homeLink.secret': async (/** @type {{ logId: string, origin: string, pageId?: string | null, seal?: HomeSeal | null }} */ { logId, origin, pageId = null, seal = null }) => {
        accessHolder();
        if (RESERVED_ENTRIES.has(logId)) throw refused('HOME_LINK_UNKNOWN', 'This page is not linked to your Home.');
        const entry = links()[logId];
        if (entry && entry.origin === origin && !seal) return { secret: entry.secret, pageId: entry.pageId };
        if (!seal || typeof pageId !== 'string') {
          throw refused('HOME_LINK_UNKNOWN', entry ? 'This page is linked to your Home at another address.' : 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
        }
        const bytes = await openSeal(logId, seal);
        try {
          const secret = bytesToHex(bytes);
          if (entry?.secret !== secret || entry.origin !== origin || entry.pageId !== pageId) {
            await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId, origin, pageId, secret } })).materialized();
          }
          return { secret, pageId };
        } finally { bytes.fill(0); }
      },
      /** Make (once) and publish Home's inbox key, so the account's private pages link to Home on their own. */
      'homeInbox.ensure': async () => {
        const regs = registersOf(app), role = accountRoleOf(regs, regs?.accounts.get(app.id) ?? null);
        if ((!app.can('admin') && role !== 'owner' && role !== 'admin') || app.admissionMode === 'approval') return { inbox: null };
        const first = !links()[HOME_INBOX_ENTRY];
        const pair = await inbox({ publish: true });
        pair.privateKey.fill(0);
        // Pages link to Home from now on, and follow its list only if it has one by then
        if (first) await delegation.flush();
        return { inbox: pair.publicKey };
      },
      'homeLink.unlink': async (/** @type {string} */ logId) => {
        accessHolder();
        // The page stops following Home's list first (best effort: Home may not reach it)
        const pageId = links()[logId]?.pageId;
        let following = null;
        if (pages && pageId) following = await actOn(pageId, ({ page }) => stopFollowingHome(page)).then(() => false, () => null);
        await (await app.write('homeAccess', 'unlink', { command: 'unlink', arguments: { logId } })).materialized();
        return { unlinked: true, ...(following === false ? { following: false } : {}) };
      },
      /** Turn recovery off: the keyring leaves (Home's keys rotate) and the account forgets its copies. */
      'homeRecovery.disable': async () => {
        manager();
        const prior = await active();
        await removeRecoveryKeyrings();
        await app.sync();
        await facets.syncVaultRecoveryIfHeld().catch(() => {});
        if (prior) await backup({ action: 'forget', enrollment: prior.enrollment });
        return { pendingRotations: [] };
      },
    },
    /** Home's list stopped going out, or goes out again; this device came back with a recovery code (`homeRemoval.state`). */
    subscribe: (/** @type {(message: { readonly topic: 'homeList', readonly failure: import('./log-home-delegation.mjs').HomeListFailure | null } | { readonly topic: 'homeCameBack' }) => void} */ emit) => {
      const back = () => emit({ topic: 'homeCameBack' });
      cameBackHeard.add(back);
      const stop = delegation.onFailure(failure => emit({ topic: 'homeList', failure }));
      return () => { cameBackHeard.delete(back); stop(); };
    },
    access: /** @type {OwnerAccess} */ ({
      ...Object.fromEntries(Object.keys(pageMethods).map(name => [name, ['homePages.access', 'homePages.asks'].includes(name) ? 'read' : 'write'])),
      ...contacts.access,
      ...facets.access,
      ...removal.access,
      'recovery.setup': 'write', 'recovery.clear': 'write', 'recovery.complete': 'write',
      'homeCentral.status': 'read', 'homeCentral.set': 'write',
      'hostKeys.status': 'read', 'hostKeys.leave': 'write',
      'homeDevices.roster': 'read', 'admission.removeHomeDevice': 'write',
      'homeDelegation.publish': 'write', 'homeDelegation.status': 'read', 'homeDelegation.failure': 'read', 'homeDelegation.behind': 'read',
      'homeRecovery.methods': 'read', 'homeRecovery.open': 'read', 'homeRecovery.openHosted': 'read', 'homeRecovery.openPasskey': 'read',
      'homeRecovery.enable': 'write', 'homeRecovery.saveMethod': 'write', 'homeRecovery.disable': 'write',
      'homeLink.prepare': 'write', 'homeLink.secret': 'write', 'homeLink.unlink': 'write', 'homeInbox.ensure': 'write',
    }),
  };
}

/**
 * Home's route to the account's pages' logs (`_tendril/account/t/<page>/log/<sub>` on Home's origin):
 * `json(pageId, sub, body?)` reads (GET) or posts, `logUrl(pageId)` is the page's log service for
 * `connectLogService`.
 * @param {string | URL} base
 * @returns {HomePageRoutes & { list(): Promise<string[]>, signOut: import('./log-home-removal.mjs').SignOut }}
 */
export function homePageRoutes(base, fetcher = globalThis.fetch) {
  const url = (/** @type {string} */ pageId, /** @type {string} */ sub) => {
    if (!/^[a-z2-7]{12}$/u.test(pageId ?? '')) throw refused('HOME_PAGE_INVALID', 'Unknown page.');
    return new URL(`_tendril/account/t/${pageId}/log/${sub}`, base).href;
  };
  const doFetch = (/** @type {string} */ input, /** @type {RequestInit} */ init = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init });
  return {
    url,
    logUrl: pageId => url(pageId, '').replace(/\/$/u, ''),
    fetch: doFetch,
    /** The account's active pages that have a log (ids), from the account overview. */
    async list() {
      const ids = [];
      let cursor = null;
      for (let round = 0; round < 50; round += 1) {
        const at = new URL('_tendril/account/overview', base);
        if (cursor) at.searchParams.set('cursor', cursor);
        const response = await doFetch(at.href);
        if (!response.ok) break;
        const data = await response.json().catch(() => ({}));
        for (const p of data.pages ?? []) if (p?.summary?.log_id && typeof p.id === 'string') ids.push(p.id);
        cursor = data.pagesNextCursor || null;
        if (!cursor) break;
      }
      return ids;
    },
    /** End the sign-ins of the browser that holds this Home device; answers the account's pages, and those of others it is on. */
    async signOut(device) {
      const response = await doFetch(new URL('_tendril/account/devices/sign-out', base).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(Error(data?.error?.message || `Home could not reach the account (${response.status})`), { code: data?.error?.code ?? 'home_account' });
      return data;
    },
    async json(/** @type {string} */ pageId, /** @type {string} */ sub, /** @type {unknown} */ body, method = 'POST') {
      const response = await doFetch(url(pageId, sub), body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(Error(data?.error?.message || `The page could not answer (${response.status})`), { code: data?.error?.code ?? 'home_page' });
      return data;
    },
  };
}

/**
 * Home's inbox key at the account (`_tendril/account/home-inbox`): read it (no input) or publish `{ wrapKeyHex }`.
 * @param {string | URL} base
 * @returns {HomeInboxRoute}
 */
export function homeInboxRoute(base, fetcher = globalThis.fetch) {
  return async input => {
    const response = await fetcher(new URL('_tendril/account/home-inbox', base), input
      ? { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
      : { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(data?.error?.message || `Home's inbox key failed (${response.status})`), { code: data?.error?.code ?? 'home_inbox' });
    return data;
  };
}

/**
 * The account's choice whether the host keeps keys (`_tendril/account/host-keys`): `{}` reads it,
 * `{ after }` also the next pages, `{ action }` changes it (server/src/host-keys.ts).
 * @param {string | URL} base
 * @returns {HostKeysRoute}
 */
export function hostKeysRoute(base, fetcher = globalThis.fetch) {
  return async input => {
    const url = new URL('_tendril/account/host-keys', base);
    const changes = 'action' in input;
    if (!changes && input.after !== undefined) url.searchParams.set('after', input.after);
    const response = await fetcher(url, changes
      ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
      : { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(data?.error?.message || `Changing who keeps keys failed (${response.status})`), { code: data?.error?.code ?? 'host_keys' });
    return data;
  };
}

/**
 * The account recovery API of a Home page (`_tendril/account/recovery-backup`), as its Worker calls it.
 * @param {string | URL} base
 * @returns {RecoveryBackup}
 */
export function homeRecoveryBackup(base, fetcher = globalThis.fetch) {
  return /** @param {object} [input] */ async input => {
    const response = await fetcher(new URL('_tendril/account/recovery-backup', base), input
      ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
      : { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(data?.error?.message || `Home recovery storage failed (${response.status})`), { code: data?.error?.code ?? 'home_recovery_storage' });
    return data;
  };
}

/**
 * A short text this device keeps in its page store.
 * @param {Pick<import('@chronolog/peer-session/kernel').BytesStore, 'get' | 'put'>} store @param {string} key
 * @returns {import('./log-home-delegation.mjs').DeviceNote}
 */
export const deviceNote = (store, key) => ({
  get: async () => { const bytes = await store.get(key); return bytes ? new TextDecoder().decode(bytes) : null; },
  set: value => store.put(key, new TextEncoder().encode(value)),
});
/** A note nobody keeps past this session. @returns {import('./log-home-delegation.mjs').DeviceNote} */
function memoryNote() {
  /** @type {string | null} */
  let held = null;
  return { get: async () => held, set: async value => { held = value; } };
}
