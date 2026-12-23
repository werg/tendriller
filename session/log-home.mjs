// Personal Home on the page log: its recovery methods.
//
// A Home recovery code is a 32-byte secret that derives a keyring (contract/keyring.mjs): a
// member of Home's log admitted as `keyring:recovery`, an owner where its person is one. Home's declared `access` group admits it
// (`home-recovery`), so members seal it Home's page key and its access key like any member's. A
// new device of the owner's account opens Home with the code (`unlockWith`) while no other device
// is online. The code may also be kept by the account (sealed by the host, opened only to a device
// of the account on Home's log) or by a passkey (sealed with the passkey's PRF output); both
// copies belong to one enrollment, the keyring's key hash, so a new code retires them.
import { bytesToHex, createWrapKeyPair, hexToBytes, pageRoleOf } from '@chronolog/peer-session';
import { LogApplicationSession, MemoryBytesStore, connectLogService } from '@chronolog/peer-session/log-service';
import { SIGNED_IN, accountRoles, registersOf } from './log-grants.mjs';
import { openKeyBytes } from '../contract/key-envelope.mjs';
import { keyringIdentity, recoveryEnrollmentId } from '../contract/keyring.mjs';
import { admissionExtensions, groupExtensions } from './log-admission.mjs';
import { removeDevice } from './log-removal.mjs';
import { keyringsSettingUp, settingUpKeyring } from './log-member-keys.mjs';
import { approvalNeeded, codeLetsIn, confirmDevice, ownRecoveryCodes, RECOVERY_SCOPE, withKeyring } from './log-approval.mjs';
import { governed } from './log-governance.mjs';
import { centralAccessRoute, setCentralAccess } from './log-central-access.mjs';
export { centralAccessRoute };
import { HOME_KEYRING_ROLE, homeInboxId, homeKeyringIdentity, openHomeSeal } from './log-home-keyring.mjs';
import { homeRemovalExtensions } from './log-home-removal.mjs';
import { HOME_GUARDIAN_ENTRY, homeGuardianExtensions } from './log-home-guardians.mjs';
export { homeGuardianRoutes } from './log-home-guardians.mjs';
import { HOME_DELEGATION_VIEW, PAGE_ROLE_OF, PERSON_ACCOUNT, delegateToHome, delegateToRoster, homeDelegationGrants, homeDelegationCutTime, readHomeDelegation, rosterDelegationOf, rosterDelegationSource, signsHomeList, stopFollowingHome, watchHomeDelegation } from './log-home-delegation.mjs';
export { rosterDelegationSource };

/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-primitives.mjs').OwnerAccess} OwnerAccess */
/** @typedef {import('./log-central-access.mjs').CentralAccessRoute} CentralAccessRoute */
/** @typedef {import('./log-home-delegation.mjs').LogServiceApi} LogServiceApi */
/** @typedef {import('./log-home-keyring.mjs').HomeSeal} HomeSeal */
/** @typedef {import('./log-home-guardians.mjs').HomeGuardianRoutes} HomeGuardianRoutes */
/** @typedef {import('./log-governance.mjs').LogProposalResult} LogProposalResult */
/** @typedef {ReturnType<LogApplicationSession['members']>[number]} LogMember */
/** @typedef {{ readonly origin: string, readonly pageId: string, readonly secret: string, readonly linkedAtMs: number }} HomeAccessEntry A page Home links (the `homeAccess` topic of the Home template). */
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
 * @property {<K extends keyof HomePageAnswers>(pageId: string, sub: K, body?: unknown) => Promise<HomePageAnswers[K]>} json
 */
/** @typedef {(input?: { readonly wrapKeyHex: string }) => Promise<{ readonly wrapKeyHex?: string | null, readonly ok?: true }>} HomeInboxRoute */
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
 *   (input: { readonly action: 'save-hosted' | 'save-passkey' | 'remove-hosted' | 'forget', readonly enrollment: string, readonly seed?: string, readonly sealed?: string }): Promise<unknown>,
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
 * @property {LogServiceApi | null} [roster]
 * @property {HomeGuardianRoutes | null} [guardians]
 * @property {Promise<unknown>} [ready] Settled once Home is open and its housekeeping done: Home's list and a removal left off wait for it.
 * @property {{ readonly list: import('./log-home-delegation.mjs').DeviceNote, readonly cameBack: import('./log-home-delegation.mjs').DeviceNote } | null} [notes] What this device keeps for itself: how it left Home's list, and whether it came back with a recovery code.
 */

/**
 * The role a member holds on Home through Home's own log: what its delegations (the team's roster)
 * do not give it. A delegation-free view of the registers, so `pageRoleOf` reads the same rules.
 * @param {LogApplicationSession} app
 * An account a rule for its organization let in (a device of it was attested for a group the log
 * names) holds of its own only what names it otherwise: `@signed-in` counts for whom Home invited.
 * @returns {(principalHex: string) => { readonly role: string | null, readonly organization: boolean }}
 */
function ownRoles(app) {
  const regs = registersOf(app);
  if (!regs) return () => ({ role: null, organization: false });
  const without = (/** @type {Partial<Record<string | symbol, unknown>>} */ replaced) => new Proxy(regs, { get: (target, prop) => (prop in replaced ? replaced[prop] : Reflect.get(target, prop, target)) });
  const own = without({ delegations: new Map() });
  const named = new Set([...regs.grants.values()].map(g => g.subject).concat([...regs.groupMembers.values()].map(m => m.member)).filter(s => s.startsWith('org:')));
  const accountOf = (/** @type {string} */ key) => regs.accounts.get(key);
  const throughOrganization = new Set([...regs.joinGroups].flatMap(([key, groups]) => (groups.some(g => named.has(`org:${g}`)) ? [accountOf(key)] : [])));
  const personal = throughOrganization.size === 0 ? own : without({
    delegations: new Map(), joinGroups: new Map(),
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
 * is the inbox seed. Its log id is SHA-256("tendriller/home-inbox/v1"); no page log has it.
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
 * `roster` (`rosterDelegationSource(base)`) reaches the team's roster log on an organization's Home
 * (Home's own log follows it, set up as Home opens, session/log-page.mjs), so Home's sheet turns
 * following it on for a page along with Home's list.
 * @param {LogApplicationSession} app @param {HomeExtensionsOptions} options
 */
export function homeExtensions(app, { identity, backup, inbox: inboxRoute = null, pages = null, central = null, roster: rosterSource = null, guardians: guardianRoute = null, ready = Promise.resolve(), notes = null }) {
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
   * @returns {Promise<{ recovered: true, keys: number } | { recovered: false, approval: import('./log-admission.mjs').ApprovalNeeded | null }>}
   */
  async function open(seed) {
    return withCode(seed, async (bytes, keyring) => {
      const codes = app.keyrings({ scope: RECOVERY_SCOPE });
      if (codes.length === 0) throw off();
      if (!codes.some(k => k.principalHex === keyring.publicKeyHex)) throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
      if (!app.isMember() && !await approveWithCode(keyring)) {
        openOnceIn(bytes);
        return { recovered: false, approval: approvalNeeded(app) };
      }
      const keys = await app.unlockWith(keyring);
      // Where no device is left that may sign Home's list, the code hands that on to this one
      if (app.session.host && await app.updateViewSigners(HOME_DELEGATION_VIEW, { signer: keyring }).then(() => true, () => false)) await delegation.flush();
      await cameBack.set('1').catch(() => {});
      return { recovered: true, keys };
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
    const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === app.publicKeyHex);
    if (!request) {
      throw refused('HOME_RECOVERY_APPROVAL', 'This Home requires approval for new devices, and this one has not asked yet. Check your connection, then use your code again.');
    }
    if (!codeLetsIn(app, keyring.publicKeyHex, request.accountId)) throw notTheirs();
    try {
      if (app.approvalByProposal() === null && (await app.approveJoinWith(keyring)).applied) return true;
      return await confirmDevice(app, app.publicKeyHex, withKeyring(app, keyring));
    } catch (error) {
      throw String(/** @type {{ code?: unknown } | null} */ (error)?.code ?? '').startsWith('AUTHORITY_') ? Object.assign(notTheirs(), { cause: error }) : error;
    }
  }
  const links = () => /** @type {HomeLinks} */ (app.topic('homeAccess') ?? {});
  /** Said once this device came back with a recovery code: the lost device is the first thing to deal with. */
  const cameBack = notes?.cameBack ?? memoryNote();
  /** Devices being removed from Home and the pages, by their key (a reserved entry of the directory). */
  const removals = () => /** @type {{ readonly removals?: Record<string, import('./log-home-removal.mjs').RemovalRecord> }} */ (/** @type {unknown} */ (links())).removals ?? {};
  const roster = (/** @type {HomeLinks} */ l = {}) => homeRoster(app, l);
  // Home's delegation view follows its own list: published whenever the people Home names change
  const delegation = watchHomeDelegation(app, () => homeDelegationGrants(roster()), { ready, kept: notes?.list ?? null });
  const accessHolder = () => {
    const group = app.groupOfTopic('homeAccess');
    if (group === null || !app.holdsGroup(group) || !app.can('admin')) throw refused('HOME_ACCESS_REQUIRED', 'Open Home on a device that holds its access keys to link or open pages.');
  };
  /** Home's inbox key pair: made once (kept in the access directory), its public half published to the account. */
  async function inbox({ publish = false, renew = false } = {}) {
    accessHolder();
    let entry = links()[HOME_INBOX_ENTRY];
    if (!entry || renew) {
      const before = entry?.secret, origin = new URL(globalThis.location?.href ?? 'https://localhost').origin;
      const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin, pageId: HOME_INBOX_PAGE, secret } })).materialized();
      entry = links()[HOME_INBOX_ENTRY];
      if (!entry || entry.secret === before) throw refused('HOME_INBOX_UNAVAILABLE', 'Home could not keep its inbox key.');
    }
    const pair = await inboxKeyPair(entry.secret);
    if (publish && inboxRoute) {
      const published = await inboxRoute().catch(() => null);
      if (published?.wrapKeyHex !== pair.publicKey) await inboxRoute({ wrapKeyHex: pair.publicKey });
    }
    return pair;
  }
  // --- The account's pages, managed from Home as each page's Home keyring (an owner of the page) ---
  /** @typedef {{ page: LogApplicationSession, adm: ReturnType<typeof admissionExtensions>['methods'], groups: ReturnType<typeof groupExtensions>['methods'], route: CentralAccessRoute, close: () => Promise<void> }} PageAsHome */
  /** @type {Map<string, Promise<PageAsHome>>} */
  const sessions = new Map();
  app.signal?.addEventListener('abort', () => { for (const open of sessions.values()) void open.then(p => p.close()).catch(() => {}); sessions.clear(); }, { once: true });
  const requirePages = () => {
    if (!pages) throw refused('HOME_PAGES_UNAVAILABLE', 'This Home cannot reach your pages.');
    return pages;
  };
  /** A page's keyring secret from its seal, by Home's inbox key, or by an earlier one a removal under way keeps for the pages not renewed yet. The caller zeroes it. */
  async function openSeal(/** @type {string} */ logId, /** @type {HomeSeal} */ seal) {
    for (const seed of Object.values(removals()).flatMap(r => r.inbox ?? [])) {
      const pair = await inboxKeyPair(seed);
      try { if (seal.inbox === await homeInboxId(pair.publicKey)) return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
    }
    const pair = await inbox();
    try { return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
  }
  /** The page's Home keyring secret: the one Home keeps, or the page's seal opened with Home's inbox key. The caller zeroes it. */
  async function pageSecret(/** @type {string} */ pageId, /** @type {string} */ logId) {
    accessHolder();
    const entry = links()[logId];
    if (entry?.secret) return hexToBytes(entry.secret);
    const { seal } = await requirePages().json(pageId, 'home-seal');
    if (!seal) throw refused('HOME_PAGE_UNLINKED', 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
    return openSeal(logId, seal);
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
      open = (async () => {
        const summary = await routes.json(pageId, 'access');
        if (!summary.logId) throw refused('HOME_PAGE_NO_LOG', 'This page has no log yet: open it once.');
        if (summary.admissionMode === 'approval') throw refused('HOME_PAGE_PARANOID', 'This page requires approval for every device (paranoid mode): manage it from one of its approved devices.');
        const host = connectLogService(routes.logUrl(pageId), { fetch: routes.fetch, signals: false });
        const secret = await pageSecret(pageId, summary.logId);
        let /** @type {LogPrincipalIdentity} */ identity;
        try { identity = await homeKeyringIdentity(secret, summary.logId); } finally { secret.fill(0); }
        const page = await LogApplicationSession.open({ genesis: await host.genesisOf(summary.logId), identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
        const close = async () => { await page.close().catch(() => {}); identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };
        try {
          await page.sync();
          const self = page.members().find(m => m.principalHex === identity.publicKeyHex);
          if (!self) throw refused('HOME_PAGE_UNLINKED', 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
          if (self.role !== HOME_KEYRING_ROLE) throw refused('HOME_PAGE_LINK_OUTDATED', 'Open this page once on a device that manages it to renew its link to Home.');
        } catch (error) { await close(); throw error; }
        const route = centralAccessRoute(routes.url(pageId, 'central-access'), /** @type {typeof fetch} */ (routes.fetch));
        const adm = admissionExtensions(page, { inviteEmail: body => routes.json(pageId, 'invite-email', body), self: registersOf(app)?.accounts.get(app.publicKeyHex) ?? null });
        return { page, adm: adm.methods, groups: groupExtensions(page).methods, route, close };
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
   * @param {(on: Omit<PageAsHome, 'close'>) => T | Promise<T>} change
   * @returns {Promise<T | { proposed: LogProposalResult }>}
   */
  const actOn = async (pageId, change) => {
    const { page, adm, groups, route } = await pageSession(pageId);
    await page.sync().catch(() => {});
    const outcome = await governed(page, () => change({ page, adm, groups, route }));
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
    const own = registersOf(app)?.accounts.get(app.publicKeyHex) ?? null;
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
            const outcome = await actOn(pageId, ({ page }) => (accountGone ? removeDevice(page, key, own) : page.removeMember(key)));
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
  const removal = homeRemovalExtensions(app, {
    ready, cameBack, pages, signOut: pages?.signOut ?? null, accessHolder, records: removals, openSeal, linkOf: logId => links()[logId], publishList: () => delegation.flush(),
    inboxSeed: () => links()[HOME_INBOX_ENTRY]?.secret ?? null,
    inboxKey: async () => { const pair = await inbox({ publish: true }); pair.privateKey.fill(0); return pair.publicKey; },
    renewInbox: async () => { (await inbox({ publish: true, renew: true })).privateKey.fill(0); },
    forget: pageId => { void sessions.get(pageId)?.then(p => p.close()).catch(() => {}); sessions.delete(pageId); },
  });
  const contacts = homeGuardianExtensions(app, { links, accessHolder, route: guardianRoute });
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
      ...removal.methods,
      /** Home's devices and the role each holds on the pages Home links (the view Home will export to its pages). */
      'homeDevices.roster': () => { accessHolder(); return roster(links()); },
      /** Publish Home's delegation view now if the roster changed since its last cut (it also does so on its own). */
      'homeDelegation.publish': async () => (await delegation.flush()) ?? { published: false },
      /** Home's latest published cut: its cutTimeMs, source time and grants (null before the first). */
      'homeDelegation.status': async () => {
        const cut = app.session.host && await readHomeDelegation(app.session.host, app.logId);
        return cut ? { cutTimeMs: cut.cutTimeMs, grants: cut.grants } : null;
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
          if (expectedEnrollment !== undefined && before?.publicKey !== keyring.publicKeyHex && (before?.enrollment ?? null) !== expectedEnrollment) {
            throw refused('HOME_RECOVERY_CHANGED', 'Recovery changed on another device. Reopen setup to use the current method.');
          }
          // Recovery counts as on (`homeRecoveryEnabled`) only once all of this has finished
          return settingUpKeyring(app, keyring.publicKeyHex, async () => {
            // An owner's code is an owner's keyring: it hands the signing of Home's list on to the device
            // its person comes back with, and lets that device in where Home approves each one.
            // Enrolling again finishes an earlier attempt that stopped part way (Chronolog repairs it)
            const self = app.members().find(m => m.principalHex === app.publicKeyHex);
            if (app.admissionMode === 'approval' && self?.attested) {
              throw refused('HOME_RECOVERY_DEVICE', 'Make the recovery code on a device this Home approved: this one is in by its sign-in only, so a code made here could not let your next device in.');
            }
            const enroll = () => app.enrollKeyring(keyring, { scope: RECOVERY_SCOPE, ...(app.admissionMode === 'approval' || self?.role === 'owner' ? { role: 'owner' } : {}) });
            const first = await governed(app, enroll);
            if (first.applied === false) {
              // Where several approve, the code counts once they confirmed it; an earlier one stays until then
              if (!first.proposed.applied) return { enrollment: await recoveryEnrollmentId(keyring.publicKeyHex), proposed: first.proposed };
              await enroll();
            }
            // One code a person: their previous keyring leaves (its groups rotate)
            if (await removeRecoveryKeyrings(keyring.publicKeyHex) > 0) {
              // The host holds the keyring's wrap key and the lockboxes of the epochs the removal
              // started, so the code opens Home on a new device
              await enroll();
            }
            const enrollment = await recoveryEnrollmentId(keyring.publicKeyHex);
            await saveCopies(bytes, enrollment, { hosted, passkey });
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
            if (kit.publicKey !== keyring.publicKeyHex) throw refused('HOME_RECOVERY_CODE_STALE', 'Enter the recovery code for this Home.');
            await saveCopies(bytes, kit.enrollment, options);
            return { enrollment: kit.enrollment };
          });
        } finally { if (seed instanceof Uint8Array) seed.fill(0); }
      },
      'homeRecovery.open': (/** @type {string | Uint8Array} */ seed) => open(seed),
      'homeRecovery.openHosted': async () => { const seed = await hostedSeed(); try { return await open(seed); } finally { seed.fill(0); } },
      'homeRecovery.openPasskey': async (/** @type {string} */ prf) => { const seed = await passkeySeed(prf); try { return await open(seed); } finally { seed.fill(0); } },
      'homeRecovery.removeHosted': async () => { manager(); await backup({ action: 'remove-hosted', enrollment: (await requireActive()).enrollment }); },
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
        if (!app.can('admin') || app.admissionMode === 'approval') return { inbox: null };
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
        if (prior) await backup({ action: 'forget', enrollment: prior.enrollment });
        return { pendingRotations: [] };
      },
    },
    /** Home's list stopped going out, or goes out again. */
    subscribe: (/** @type {(message: { readonly topic: 'homeList', readonly failure: import('./log-home-delegation.mjs').HomeListFailure | null }) => void} */ emit) => delegation.onFailure(failure => emit({ topic: 'homeList', failure })),
    access: /** @type {OwnerAccess} */ ({
      ...Object.fromEntries(Object.keys(pageMethods).map(name => [name, ['homePages.access', 'homePages.asks'].includes(name) ? 'read' : 'write'])),
      ...contacts.access,
      ...removal.access,
      'homeCentral.status': 'read', 'homeCentral.set': 'write',
      'homeDevices.roster': 'read', 'admission.removeHomeDevice': 'write',
      'homeDelegation.publish': 'write', 'homeDelegation.status': 'read', 'homeDelegation.failure': 'read', 'homeDelegation.behind': 'read',
      'homeRecovery.methods': 'read', 'homeRecovery.open': 'read', 'homeRecovery.openHosted': 'read', 'homeRecovery.openPasskey': 'read',
      'homeRecovery.enable': 'write', 'homeRecovery.saveMethod': 'write', 'homeRecovery.removeHosted': 'write', 'homeRecovery.disable': 'write',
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
    async json(pageId, sub, body) {
      const response = await doFetch(url(pageId, sub), body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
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
