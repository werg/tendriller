// Personal Home on the page log: its recovery methods.
//
// A Home recovery code is a 32-byte secret that derives a keyring (contract/keyring.ts): a
// member of Home's log admitted as `keyring:recovery`, an owner where its person is one. Home's declared `access` group admits it
// (`home-recovery`), so members seal it Home's page key and its access key like any member's. A
// new device of the owner's account opens Home with the code (`unlockWith`) while no other device
// is online. The code may also be kept by the account (sealed by the host, opened only to a device
// of the account on Home's log) or by a passkey (sealed with the passkey's PRF output); both
// copies belong to one enrollment, the keyring's key hash, so a new code retires them.
import { bytesToHex, createWrapKeyPair, hexToBytes, pageRoleOf, signHostRequest } from '@chronolog/peer-session';
import { LogApplicationSession, LogSession, MemoryBytesStore, connectLogService } from '@chronolog/peer-session/log-service';
import type { BytesStore } from '@chronolog/peer-session/kernel';
import type { BuiltinRuntime } from './log-builtins.ts';
import { SIGNED_IN, accountRoleOf, accountRoles, registersOf } from './log-grants.ts';
import { openKeyBytes } from '../contract/key-envelope.ts';
import type { KeyEnvelope } from '../contract/key-envelope.ts';
import { homeInboxId, keyringIdentity, recoveryEnrollmentId } from '../contract/keyring.ts';
import { admissionExtensions, groupExtensions } from './log-admission.ts';
import type { ApprovalNeeded, RoleInput } from './log-admission.ts';
import { removeDevice } from './log-removal.ts';
import { confirmMemberKeys, keyringsSettingUp, settingUpKeyring } from './log-member-keys.ts';
import { approvalNeeded, codeLetsIn, confirmWithCode, ownRecoveryCodes, RECOVERY_SCOPE } from './log-approval.ts';
import { governed } from './log-governance.ts';
import type { LogProposalResult } from './log-governance.ts';
import { CENTRAL_KEYRING_SCOPE, centralAccessRoute, setCentralAccess, syncCentralAccess } from './log-central-access.ts';
import type { CentralAccessRoute } from './log-central-access.ts';
export { centralAccessRoute };
import { homeKeyringIdentity, homeSealRoute, openHomeSeal, renewHomeKeyring, retireHomeKeyrings } from './log-home-keyring.ts';
import type { HomeSeal, HomeSealRef } from './log-home-keyring.ts';
import { homeRemovalExtensions } from './log-home-removal.ts';
import type { RemovalRecord, SignOut } from './log-home-removal.ts';
import { homeProposer } from './log-home-relink.ts';
import type { ProposedKeyring } from './log-home-relink.ts';
import { HOME_GUARDIAN_ENTRY, homeGuardianExtensions, homeGuardianRoutes } from './log-home-guardians.ts';
import type { HomeGuardianRoutes } from './log-home-guardians.ts';
export { homeGuardianRoutes };
import { assistantsRoute, letAssistantsIn } from './log-assistants.ts';
import type { AssistantsAnswer, AssistantsRoute } from './log-assistants.ts';
export { assistantsRoute };
import { homeFacetsExtensions } from './log-home-facets.ts';
import { completeRecoveryWithKeyring, recoveryStatus, setGuardians } from './log-recovery.ts';
import type { GuardiansInput } from './log-recovery.ts';
import {
  PAGE_ROLE_OF,
  PERSON_ACCOUNT,
  delegateToHome,
  delegateToRoster,
  homeDelegationCutTime,
  homeDelegationGrants,
  rosterDelegationOf,
  rosterDelegationSource,
  signsHomeList,
  stopFollowingHome,
  watchHomeDelegation,
} from './log-home-delegation.ts';
import type { DeviceNote, LogServiceApi } from './log-home-delegation.ts';
export { rosterDelegationSource };
import type { LogPrincipalIdentity, OwnerAccess } from './log-primitives.ts';
import type { HomeSealAnswer } from './log-home-keyring.ts';

/** The host's word that a device is an account's. */
type JoinAttestation = NonNullable<NonNullable<Parameters<LogApplicationSession['requestRecovery']>[0]>['attestation']>;

/** What the host answers on each route of an account's page Home reads. */
export interface HomePageAnswers {
  'access': PageAccessSummary;
  'home-seal': { readonly seal: HomeSeal | null } & HomeSealAnswer;
  'hold-devices': { readonly held: readonly string[], readonly access: PageAccessSummary };
  'attest': JoinAttestation;
  'invite-email': { readonly link: string };
}

export interface HomePageJson {
  <K extends keyof HomePageAnswers>(pageId: string, sub: K, body?: unknown): Promise<HomePageAnswers[K]>;
  (pageId: string, sub: 'home-seal', body: unknown, method: 'PUT'): Promise<{ readonly stored?: boolean, readonly seal?: { readonly keyring: string, readonly inbox: string } | null }>;
}

/** Why Home's list did not go out. */
export interface HomeListFailure { readonly code: string | null; readonly message: string }

/** Why a page, or Home, still has a device being removed. */
export type OpenReason = 'waiting' | 'approves' | 'quorum' | 'unclear' | 'unreachable' | 'unlinked' | 'made-here' | 'new-here' | 'home-first' | 'refused' | 'relink' | 'turned-down' | 'unkeyed';
/** An entry of a page nobody can match to a device yet. */
export interface UnclearEntry { readonly publicKey: string; readonly browser: string | null; readonly label: string; readonly notedAtMs: number | null }
export interface ListedPage { readonly id: string; readonly title: string | null; readonly url: string }
export interface RemovalPage {
  readonly pageId: string;
  readonly url: string | null;
  readonly title: string | null;
  readonly state: 'waiting' | 'working' | 'done' | 'open';
  readonly reason?: OpenReason;
  readonly message?: string;
  readonly unclear?: readonly UnclearEntry[];
  /** The person's other devices there. */
  readonly left?: number;
  readonly invites?: number;
}
/** How the removal of one of the person's devices stands. */
export interface RemovalView {
  readonly device: string;
  readonly label: string;
  readonly startedAtMs: number;
  readonly running: boolean;
  readonly home: { readonly state: 'waiting' | 'done' | 'open'; readonly reason?: OpenReason; readonly message?: string };
  readonly pages: readonly RemovalPage[];
  /** Other people's pages the person is on. */
  readonly others: readonly ListedPage[];
  readonly done: boolean;
  /** Nobody noted which browser it is, so every other one was signed out. */
  readonly everyBrowser: boolean;
}

export type { LogPrincipalIdentity, OwnerAccess, CentralAccessRoute, LogServiceApi, HomeSeal, HomeGuardianRoutes, LogProposalResult };

export type LogMember = ReturnType<LogApplicationSession['members']>[number];

/** A page Home links (the `access` topic of the Home template); `earlier`: the inbox seeds before the present one, newest first. */
export interface HomeAccessEntry {
  readonly origin: string;
  readonly pageId: string;
  readonly secret: string;
  readonly linkedAtMs: number;
  readonly earlier?: readonly string[];
}

/** Home's access directory, by page log id. */
export type HomeLinks = Readonly<Record<string, HomeAccessEntry>>;

export interface HomeRosterAccount {
  /** Null for a device without an account. */
  accountId: string | null;
  homeRole: string;
  /** Where its role comes from (`homeRoster`). */
  source: 'home' | 'roster' | 'organization';
  devices: string[];
  /** The role it holds on the pages Home links. */
  pageRole: string | null;
  rosterRole?: string;
}

export interface DelegationSummary {
  readonly sourceLogId: string;
  readonly maxRole: string;
  readonly cutTimeMs: number;
  readonly grants: number;
}

/**
 * Who holds access to a page, as the host reads its log (server/src/log-service.ts
 * `pageAccessSummary`). A page without a log names only `logId` (null) and `central`.
 */
export interface PageAccessSummary {
  logId: string | null;
  central: unknown;
  private?: boolean;
  admissionMode?: string;
  approvalScope?: string;
  ownerGrant?: string | null;
  defaultJoinRole?: string | null;
  openRoles?: unknown;
  /** `browser`: which browser of the reading person holds it, as the host noted (server/src/device-browsers.ts). */
  members?: readonly {
    readonly publicKey: string;
    readonly role: string | null;
    readonly accountId: string | null;
    readonly keyring: string | null;
    readonly keyReady: boolean;
    readonly creator?: true;
    readonly named?: true;
    readonly browser?: string;
    readonly notedAtMs?: number;
  }[];
  requests?: readonly {
    readonly publicKey: string;
    readonly accountId: string | null;
    readonly requestedAtMs: number;
    readonly accountRole?: string;
    readonly throughHome?: true;
    readonly role: string | null;
  }[];
  invites?: readonly {
    readonly inviteId: string;
    readonly role: string;
    readonly maxUses: number;
    readonly uses: number;
    readonly expiresAtMs: number;
    readonly revoked: boolean;
    readonly email: string | null;
  }[];
  homeLinked?: boolean;
  homeSeal?: HomeSealRef | null;
  homeDelegation?: DelegationSummary | null;
  rosterDelegation?: DelegationSummary | null;
}

/** Home's route to the account's pages' logs (`homePageRoutes`). */
export interface HomePageRoutes {
  url: (pageId: string, sub: string) => string;
  logUrl: (pageId: string) => string;
  /** Where the service takes the page's invitations. */
  invitesAt?: (pageId: string) => string | null;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** The account's pages that have a log. */
  list?: () => Promise<string[]>;
  signOut?: SignOut;
  /** Reads (no body), posts, or with `'PUT'` replaces. */
  json: HomePageJson;
}

/** `renew`: the public half of a key pair the host could read (empty: none was published), which Home replaces. */
export type HomeInboxRoute = (input?: { readonly wrapKeyHex: string }) => Promise<{
  readonly wrapKeyHex?: string | null;
  readonly renew?: string;
  readonly ok?: true;
}>;

/** The account's choice whether the host may keep keys (server/src/host-keys.ts). */
export type HostKeysState = 'kept' | 'leaving' | 'none';

export type HostKeysRoute = (
  input: { readonly action: 'leave' | 'forget' | 'finish'; readonly after?: string } | { readonly after?: string },
) => Promise<{
  readonly state?: HostKeysState;
  readonly pages?: readonly { readonly id: string; readonly logId: string; readonly kept: boolean }[];
  readonly next?: string | null;
}>;

/** Which recovery copies the account keeps for Home. */
export interface RecoveryMethods {
  accountStorage: boolean;
  passkeyStorage: boolean;
  enrollment: string | null;
  hosted: boolean;
  passkey: boolean;
}

/** The account's recovery copies (server/src/home-recovery.ts): read without an input, changed with one. */
export interface RecoveryBackup {
  (): Promise<RecoveryMethods>;
  (input: { readonly action: 'open-hosted'; readonly enrollment: string; readonly publicKey: string }): Promise<{ readonly box: KeyEnvelope }>;
  (input: { readonly action: 'open-passkey'; readonly enrollment: string }): Promise<{ readonly sealed?: string }>;
  (input: { readonly action: 'save-hosted' | 'save-passkey' | 'forget'; readonly enrollment: string; readonly seed?: string; readonly sealed?: string }): Promise<unknown>;
}

/** Where to keep the code: with the account, or under a passkey (its PRF output, hex). */
export interface RecoveryCopies {
  readonly hosted?: boolean;
  readonly passkey?: string | null;
}

export interface HomeExtensionsOptions {
  identity: LogPrincipalIdentity;
  backup: RecoveryBackup;
  inbox?: HomeInboxRoute | null;
  pages?: HomePageRoutes | null;
  central?: CentralAccessRoute | null;
  hostKeys?: HostKeysRoute | null;
  assistants?: AssistantsRoute | null;
  roster?: LogServiceApi | null;
  guardians?: HomeGuardianRoutes | null;
  ensureZkSeatWasm?: (() => Promise<void>) | null;
  /** For the programs of a page's log that Home opens (SQL among them); default Chronolog's own. */
  builtins?: BuiltinRuntime;
  /** Settled once Home is open and its housekeeping done: Home's list and a removal left off wait for it. */
  ready?: Promise<unknown>;
  /** What this device keeps for itself: how it left Home's list, and whether it came back with a recovery code. */
  notes?: { readonly list: DeviceNote; readonly cameBack: DeviceNote } | null;
}

interface PageAsHome {
  page: LogApplicationSession;
  adm: ReturnType<typeof admissionExtensions>['methods'];
  groups: ReturnType<typeof groupExtensions>['methods'];
  route: CentralAccessRoute;
  keepKeys: () => Promise<void>;
  /** Do something with the session: it stays open, with its keys, until that is done. */
  use: <T>(work: () => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
}

/**
 * The role a member holds on Home through Home's own log: what its delegations (the team's roster)
 * do not give it. A delegation-free view of the registers, so `pageRoleOf` reads the same rules.
 * An account a rule for its organization let in (a device of it was attested for a group the log
 * names) holds of its own only what names it otherwise: `@signed-in` counts for whom Home invited.
 */
function ownRoles(app: LogApplicationSession): (principalHex: LogApplicationSession['id']) => { readonly role: string | null; readonly organization: boolean } {
  const regs = registersOf(app);
  if (!regs) return () => ({ role: null, organization: false });
  const without = (replaced: Partial<Record<string | symbol, unknown>>) =>
    new Proxy(regs, { get: (target, prop) => (prop in replaced ? replaced[prop] : Reflect.get(target, prop, target)) });
  const own = without({ sources: new Map() });
  const named = new Set(
    [...regs.grants.values()].map(g => g.subject).concat([...regs.groupMembers.values()].map(m => m.member)).filter(s => s.startsWith('org:')),
  );
  const accountOf = (key: LogApplicationSession['id']) => regs.accounts.get(key);
  const throughOrganization = new Set(
    [...regs.joinGroups].flatMap(([key, groups]) => (groups.some(g => named.has(`org:${g}`)) ? [accountOf(key as LogApplicationSession['id']) ?? key] : [])),
  );
  const personal = throughOrganization.size === 0 ? own : without({
    sources: new Map(),
    joinGroups: new Map(),
    grants: new Map([...regs.grants].filter(([, g]) => g.subject !== SIGNED_IN)),
    groupMembers: new Map([...regs.groupMembers].filter(([, m]) => m.member !== SIGNED_IN)),
  });
  return principalHex => {
    const account = accountOf(principalHex);
    const organization = account !== undefined && throughOrganization.has(account);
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
 *   (session/log-home-delegation.ts); each linked page imports the view and lets it give roles up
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
 */
export function homeRoster(app: LogApplicationSession, links: HomeLinks = {}) {
  const people = (m: LogMember) =>
    m.role && m.keyringScope === undefined && (m.accountId === undefined || m.accountId === null || PERSON_ACCOUNT(m.accountId));
  const byAccount = new Map<string, Omit<HomeRosterAccount, 'pageRole' | 'rosterRole'>>();
  const ownRole = ownRoles(app);
  // The team's roster, as Home's log imported it: its members are on the list with no Home device too
  const roster = rosterDelegationOf(app);
  const rosterRole = new Map(
    (roster?.grants ?? []).filter(g => PERSON_ACCOUNT(g.accountId)).map(g => [g.accountId, g.role] as [string, string]),
  );
  for (const m of app.members().filter(people)) {
    const key = m.accountId ?? `pk:${m.principalHex}`;
    const { role: own, organization } = ownRole(m.principalHex);
    const entry = byAccount.get(key) ?? {
      accountId: m.accountId ?? null,
      homeRole: own ?? m.role ?? '',
      source: own ? 'home' : organization && !rosterRole.has(key) ? 'organization' : 'roster',
      devices: [],
    };
    if (own && entry.source !== 'home') Object.assign(entry, { homeRole: own, source: 'home' });
    entry.devices.push(m.principalHex);
    byAccount.set(key, entry);
  }
  for (const [accountId, role] of accountRoles(registersOf(app))) {
    if (role === 'owner' && PERSON_ACCOUNT(accountId) && !byAccount.has(accountId)) {
      byAccount.set(accountId, { accountId, homeRole: role, source: 'home', devices: [] });
    }
  }
  for (const [accountId, role] of rosterRole) {
    if (!byAccount.has(accountId)) byAccount.set(accountId, { accountId, homeRole: role, source: 'roster', devices: [] });
  }
  const accounts: HomeRosterAccount[] = [...byAccount.values()].map(e => ({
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
  return {
    format: 'tendriller-home-roster/v1',
    homeLogId: app.logId,
    ...(roster ? { rosterLogId: roster.sourceLogId } : {}),
    accounts,
    pages,
  };
}

/**
 * Home's inbox key is kept as a reserved entry of its access directory (`access`): its "secret"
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
 */
export async function inboxKeyPair(seedHex: string) {
  const material = await crypto.subtle.importKey('raw', keyBytes(seedHex), 'HKDF', false, ['deriveBits']);
  const seed = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(0),
        info: new TextEncoder().encode('tendriller/home-inbox/v1/ML-KEM-768'),
      },
      material,
      512,
    ),
  );
  try { return await createWrapKeyPair(seed); } finally { seed.fill(0); }
}

const HEX64 = /^[0-9a-f]{64}$/u;
/** `hexToBytes` as the fresh, exactly sized buffer Web Crypto takes. */
const keyBytes = (hex: string): Uint8Array<ArrayBuffer> => hexToBytes(hex) as Uint8Array<ArrayBuffer>;
const refused = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/**
 * The 32 bytes of a recovery code given as bytes or 64 hex (dashes and spaces ignored); the caller zeroes them.
 */
function seedBytes(seed: unknown): Uint8Array<ArrayBuffer> {
  if (seed instanceof Uint8Array && seed.length === 32) return Uint8Array.from(seed);
  const hex = typeof seed === 'string' ? seed.replace(/[-\s]/gu, '').toLowerCase() : '';
  if (!HEX64.test(hex)) throw refused('HOME_RECOVERY_CODE_INVALID', 'Enter the 64 characters of your Home recovery code.');
  return keyBytes(hex);
}

const recoveryKeyring = async (logId: string, bytes: Uint8Array) => keyringIdentity(bytes, logId);
const wipe = (keyring: LogPrincipalIdentity): void => {
  keyring.signingSeed.fill(0);
  keyring.wrapSecretKey.fill(0);
};

/** `prf`: the passkey's PRF output, hex. */
async function passkeyCipher(prf: string | null | undefined, logId: string, enrollment: string) {
  if (!prf || !HEX64.test(prf)) throw refused('HOME_RECOVERY_PASSKEY_INVALID', 'The passkey could not unlock its recovery copy.');
  const raw = keyBytes(prf);
  try {
    const material = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: keyBytes(logId),
        info: new TextEncoder().encode('home-passkey-recovery/' + enrollment),
      },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally { raw.fill(0); }
}

/**
 * Home's owner methods (`homeRecovery.*`, `homeLink.*`, `homeInbox.ensure`, `homeCentral.*`,
 * `homePages.*`, and the trusted contacts' `homeGuardians.*` / `homeGuardian.*`,
 * session/log-home-guardians.ts, over `guardians`: `homeGuardianRoutes(base)`). `identity` is this device's log identity (its wrap key opens the account's copy);
 * `backup(input?)` reads (no input) or changes the account's recovery copies
 * (`_tendril/account/recovery-backup`); `pages` (`homePageRoutes(base)`) reaches the account's
 * pages' logs through Home; `central` (`centralAccessRoute(...)`) is Home's own central access;
 * `hostKeys` (`hostKeysRoute(base)`) is the account's choice whether the host keeps keys at all;
 * `assistants` (`assistantsRoute(base)`) names the pages where a connected assistant waits to be let in;
 * `roster` (`rosterDelegationSource(base)`) reaches the team's roster log on an organization's Home
 * (Home's own log follows it, set up as Home opens, session/log-page.ts), so Home's sheet turns
 * following it on for a page along with Home's list.
 */
export function homeExtensions(
  app: LogApplicationSession,
  {
    identity,
    backup,
    inbox: inboxRoute = null,
    pages = null,
    central = null,
    hostKeys = null,
    assistants = null,
    roster: rosterSource = null,
    guardians: guardianRoute = null,
    ensureZkSeatWasm = null,
    builtins,
    ready = Promise.resolve(),
    notes = null,
  }: HomeExtensionsOptions,
) {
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
  /** Run `work(bytes, keyring)` with a recovery code's keyring, zeroing both after. */
  const withCode = async <T>(seed: unknown, work: (bytes: Uint8Array<ArrayBuffer>, keyring: LogPrincipalIdentity) => Promise<T>): Promise<T> => {
    const bytes = seedBytes(seed);
    try {
      const keyring = await recoveryKeyring(app.logId, bytes);
      try { return await work(bytes, keyring); } finally { wipe(keyring); }
    } finally { bytes.fill(0); }
  };

  async function saveCopies(bytes: Uint8Array<ArrayBuffer>, enrollment: string, { hosted = false, passkey = null }: RecoveryCopies = {}): Promise<void> {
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
  async function hostedSeed(): Promise<Uint8Array> {
    const { enrollment } = await requireActive();
    const { box } = await backup({ action: 'open-hosted', enrollment, publicKey: app.publicKeyHex });
    return openKeyBytes(
      identity.wrapSecretKey,
      bytesToHex(identity.wrapPublicKey),
      box,
      'tendriller/home-recovery/v1',
      JSON.stringify([app.logId, enrollment, app.publicKeyHex]),
    );
  }

  async function passkeySeed(prf: string): Promise<Uint8Array> {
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
   */
  async function open(
    seed: unknown,
    inboxOnly = false,
  ): Promise<{ recovered: true; keys: number; vaultRecovered?: boolean } | { recovered: false; approval: ApprovalNeeded | null }> {
    return withCode(seed, async (bytes, keyring) => {
      const canReadAuthority = app.isMember() || app.status?.standing === null;
      if (canReadAuthority) {
        const codes = app.keyrings({ scope: RECOVERY_SCOPE });
        if (codes.length === 0) throw off();
        if (!codes.some(k => k.principalHex === keyring.id)) {
          throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
        }
      }
      if (!app.isMember() && !await approveWithCode(keyring)) {
        openOnceIn(bytes);
        return { recovered: false, approval: approvalNeeded(app) };
      }
      const keys = await app.unlockWith(keyring);
      if (keys > 0) await app.caughtUp();
      if (inboxOnly) {
        // Opened for the pages: a new device's dashboard, sign-in and unlock windows use the code
        // without being asked. They need only Home's access-group keys, so this answers at once and
        // finishes device confirmation and the delegation flush behind it, with a private copy of
        // the keyring that is zeroed afterwards. Home's vault is not taken here: a device gets it
        // by the code comparison, or by a recovery its person chooses (docs/MEMBERSHIP.md).
        const copy: LogPrincipalIdentity = {
          ...keyring,
          signingSeed: Uint8Array.from(keyring.signingSeed),
          wrapSecretKey: Uint8Array.from(keyring.wrapSecretKey),
        };
        settling = (async () => {
          try {
            if (!app.can('admin')) await app.confirmDevice(app.id, { with: copy }).catch(() => {});
            if (app.session.host) await delegation.flush().catch(() => {});
            await cameBack.set('1').catch(() => {});
            for (const tell of cameBackHeard) tell();
          } finally { wipe(copy); }
        })().catch(() => {});
        return { recovered: true, keys };
      }
      // Confirm this device with the recovery code (Chronolog 0.4 Line 15) so a returning owner device
      // signed in via attestation alone graduates from read/write to admin immediately.
      if (!app.can('admin')) await app.confirmDevice(app.id, { with: keyring }).catch(() => {});
      // Decrypt vault's recovery:<keyring.id> box if present so this device becomes a Vault Prover.
      const vaultRes = await facets.recoverVaultWithKeyring(keyring).catch(() => ({ recovered: false }));
      // Sync Home's authority state once unlocked
      if (app.session.host) await delegation.flush().catch(() => {});
      await cameBack.set('1').catch(() => {});
      for (const tell of cameBackHeard) tell();
      return { recovered: true, keys, ...(vaultRes.recovered ? { vaultRecovered: true } : {}) };
    });
  }

  /** What an `inboxOnly` open still does with its code after it answered. */
  let settling: Promise<void> = Promise.resolve();
  /** Ends the wait of a code used on this device, if one is waiting. */
  let endWait = () => {};

  /**
   * Take the keys as soon as the other approvers let this device in: those the owners alone hold only
   * the code can hand on, whoever confirms last. The code stays in this session's memory until then.
   */
  function openOnceIn(bytes: Uint8Array<ArrayBuffer>): void {
    endWait();
    const kept = Uint8Array.from(bytes);
    let opening = false;
    const check = () => {
      if (opening || !app.isMember()) return;
      opening = true;
      // A code that was taken back is of no use; anything else (the network) is tried again at the next change
      open(kept).then(end, error => { opening = false; if (String((error as { code?: unknown } | null)?.code ?? '').startsWith('HOME_RECOVERY_')) end(); });
    };
    const stops = [app.onChange(check), app.onStatus(check)];
    const end = () => { for (const stop of stops) stop(); kept.fill(0); if (endWait === end) endWait = () => {}; };
    endWait = end;
    check();
  }

  const notTheirs = () => refused('HOME_RECOVERY_APPROVAL', 'This recovery code cannot let this device in: it belongs to somebody else, or this Home did not approve the device it was made on. Approve this device from another Home device.');

  /** Let this waiting device in with the code's keyring; false while other approvers have to confirm still. */
  async function approveWithCode(keyring: LogPrincipalIdentity): Promise<boolean> {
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
      const probe = new LogSession({ logId: app.logId, genesis: app.genesis, identity: keyring, host: app.session.host });
      try {
        await probe.bootFromHost();
      } catch {
        throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
      } finally {
        void probe.close?.();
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
      throw String((error as { code?: unknown } | null)?.code ?? '').startsWith('AUTHORITY_') ? Object.assign(notTheirs(), { cause: error }) : error;
    }
  }

  const directory = () => (app.topic('access') as { links?: HomeLinks; removals?: Record<string, RemovalRecord>; proposed?: Record<string, ProposedKeyring> } | undefined) ?? {};
  const links = () => directory().links ?? {};
  /** The keyrings that wait for a page's approvers, by log (session/log-home-relink.ts). */
  const proposed = () => directory().proposed ?? {};
  /** Devices being removed from Home and the pages, by their key. */
  const removals = () => directory().removals ?? {};
  /** Said once this device came back with a recovery code: the lost device is the first thing to deal with. */
  const cameBack = notes?.cameBack ?? memoryNote();
  const cameBackHeard = new Set<() => void>();
  const roster = (l: HomeLinks = {}) => homeRoster(app, l);
  // Home's delegation view follows its own list: published whenever the people Home names change
  const delegation = watchHomeDelegation(app, () => homeDelegationGrants(roster()), { ready, kept: notes?.list ?? null });
  const accessHolder = () => {
    const group = app.groupOfTopic('access');
    const regs = registersOf(app);
    const account = regs?.accounts.get(app.id) ?? null;
    const acctRole = regs && account !== null ? accountRoleOf(regs, account) : null;
    const ownerOrAdmin = app.can('admin') || (app.can('write') && (acctRole === 'owner' || acctRole === 'admin' || app.members().some(m => m.principalHex === app.id && (m.role === 'owner' || m.role === 'admin'))));
    if (group === null || !app.holdsGroup(group) || !ownerOrAdmin) {
      throw refused('HOME_ACCESS_REQUIRED', 'Open Home on a device that holds its access keys to link or open pages.');
    }
  };

  /** Home's inbox key pair: made once (kept in the access directory), its public half published to the account. `renew`: a removed device knows the pair. */
  function inbox({ publish = false, renew = false }: { publish?: boolean; renew?: boolean } = {}) {
    // One at a time: two that make a new pair at once would each publish its own
    const run = settlingInbox.then(() => inboxNow(publish, renew));
    settlingInbox = run.catch(() => {});
    return run;
  }
  let settlingInbox: Promise<unknown> = Promise.resolve();
  async function inboxNow(publish: boolean, known: boolean) {
    accessHolder();
    const published = publish && inboxRoute ? await inboxRoute().catch(() => null) : null;
    let entry = links()[HOME_INBOX_ENTRY];
    const before = entry?.secret;
    let pair = entry ? await inboxKeyPair(entry.secret) : null;
    // The host could read this pair ("Only I hold the key", `leave`): a new one takes its place
    const read = pair !== null && published?.renew !== undefined && (published.renew === '' || published.renew === pair.publicKey);
    // Not under keys the host may have: `leave` takes its keyring off Home first
    if (read && app.keyrings({ scope: CENTRAL_KEYRING_SCOPE }).length) {
      throw refused('HOME_KEYS_LEAVING', 'Home is still replacing its keys. Try again in a moment.');
    }
    if (!pair || read || known) {
      const origin = new URL(globalThis.location?.href ?? 'https://localhost').origin;
      const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      await (await app.write('access', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin, pageId: HOME_INBOX_PAGE, secret } })).materialized();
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
  async function openSeal(logId: string, seal: HomeSeal): Promise<Uint8Array> {
    for (const seed of links()[HOME_INBOX_ENTRY]?.earlier ?? []) {
      const pair = await inboxKeyPair(seed);
      try { if (seal.inbox === await homeInboxId(pair.publicKey)) return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
    }
    const pair = await inbox();
    try { return await openHomeSeal({ logId, seal, inbox: pair }); } finally { pair.privateKey.fill(0); }
  }

  // --- The account's pages, managed from Home as each page's Home keyring (an owner of the page) ---
  const sessions = new Map<string, Promise<PageAsHome>>();
  app.signal?.addEventListener('abort', () => {
    for (const open of sessions.values()) void open.then(p => p.close()).catch(() => {});
    sessions.clear();
  }, { once: true });
  const requirePages = (): HomePageRoutes => {
    if (!pages) throw refused('HOME_PAGES_UNAVAILABLE', 'This Home cannot reach your pages.');
    return pages;
  };

  /**
   * The page's Home keyring: from the secret Home keeps while the page's log names it, else from the
   * page's seal opened with Home's inbox key (a device of the page may have replaced it).
   */
  async function pageKeyring(pageId: string, { logId, members = [] }: PageAccessSummary & { logId: string }): Promise<LogPrincipalIdentity> {
    accessHolder();
    const identityOf = async (secret: Uint8Array) => { try { return await homeKeyringIdentity(secret, logId); } finally { secret.fill(0); } };
    const waiting = proposed()[logId]?.secret;
    if (waiting) {
      const id = await identityOf(hexToBytes(waiting));
      if (members.some(m => m.publicKey === id.id)) return id;
      wipe(id);
      // Until the approvers give the new keyring its rights, the device Home proposed it by has the person's own
      const proposer = homeProposer(waiting, logId);
      if (members.some(m => m.publicKey === proposer.id)) return proposer;
      wipe(proposer);
      throw refused('HOME_PAGE_WAITS', 'Home’s new key for this page is not on it yet. It gets there as this removal goes on: try again under Devices.');
    }
    const kept = links()[logId]?.secret;
    if (kept) {
      const id = await identityOf(hexToBytes(kept));
      if (members.some(m => m.publicKey === id.id)) return id;
      wipe(id);
    }
    const { seal } = await requirePages().json(pageId, 'home-seal');
    if (!seal) throw refused('HOME_PAGE_UNLINKED', 'This page is not linked to your Home yet. Open it once on a device that can manage it.');
    return identityOf(await openSeal(logId, seal));
  }

  /**
   * The page's log, as its Home keyring (cached while Home runs). Home's keyring is an owner of a
   * linked private page; a paranoid page has no keyring, so Home cannot act there.
   */
  function pageSession(pageId: string): Promise<PageAsHome> {
    const routes = requirePages();
    let open = sessions.get(pageId);
    if (!open) {
      const once = async (): Promise<PageAsHome | null> => {
        const summary = await routes.json(pageId, 'access');
        if (!summary.logId) throw refused('HOME_PAGE_NO_LOG', 'This page has no log yet: open it once.');
        if (summary.admissionMode === 'approval') {
          throw refused('HOME_PAGE_PARANOID', 'This page requires approval for every device (paranoid mode): manage it from one of its approved devices.');
        }
        const host = connectLogService(routes.logUrl(pageId), { fetch: routes.fetch, signals: false });
        const pageIdentity = await pageKeyring(pageId, { ...summary, logId: summary.logId });
        const reader = signHostRequest({ action: 'read', to: host.address, logId: summary.logId, body: null, issuedAtMs: Date.now(), signer: pageIdentity });
        const wipeKey = () => { pageIdentity.signingSeed.fill(0); pageIdentity.wrapSecretKey.fill(0); };
        const unauthorized = (err: unknown) =>
          /PULL_UNAUTHORIZED|REQUEST_UNAUTHORIZED|AUTHORITY_UNAUTHORIZED/u.test(`${String((err as { code?: unknown } | null)?.code ?? '')}:${String((err as { message?: unknown } | null)?.message ?? err)}`);
        let genesis: Awaited<ReturnType<LogServiceApi['genesisOf']>>;
        try {
          genesis = await host.genesisOf(summary.logId, { reader });
        } catch (error) { wipeKey(); if (unauthorized(error)) return null; throw error; }
        const page = await LogApplicationSession.open({
          genesis,
          identity: pageIdentity,
          host,
          store: new MemoryBytesStore(),
          syncIntervalMs: 0,
          ...(builtins ? { builtins } : {}),
        }).catch(error => { wipeKey(); throw error; });
        // Home holds a page's keys only while it runs: what comes in as this keyring later (a new
        // device, with nobody else there) needs those Home made itself from the service too
        const kept = new Map<string, string>();
        const keepKeys = async () => {
          const now = [...registersOf(page)?.groups ?? []].map(([group, g]) => [group, g.currentEpoch] as const);
          if (now.every(([group, epoch]) => kept.get(group) === epoch)) return;
          await confirmMemberKeys(page, page.id);
          for (const [group, epoch] of now) kept.set(group, epoch);
        };
        // A removal that goes on may let go of the page while a person's action is still at it
        const using = new Set<Promise<void>>();
        const use = <T>(work: () => Promise<T>): Promise<T> => {
          const done = work();
          const settled: Promise<void> = done.then(() => {}, () => {}).then(() => { using.delete(settled); });
          using.add(settled);
          return done;
        };
        const close = async () => { await Promise.all(using); await page.close().catch(() => {}); wipeKey(); };
        try {
          await page.sync();
        } catch (error) { await close(); if (unauthorized(error)) return null; throw error; }
        if (!page.isMember()) { await close(); return null; }
        const route = centralAccessRoute(routes.url(pageId, 'central-access'), routes.fetch as typeof fetch);
        const adm = admissionExtensions(page, { inviteEmail: body => routes.json(pageId, 'invite-email', body), invitesAt: routes.invitesAt?.(pageId) ?? null, self: registersOf(app)?.accounts.get(app.id) ?? null });
        return { page, adm: adm.methods, groups: groupExtensions(page).methods, route, keepKeys, use, close };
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
   * change becomes a proposal (session/log-governance.ts) that its approvers endorse; the admission
   * methods already propose, and the rest go through `governed` here.
   */
  const actOn = async <T>(
    pageId: string,
    change: (on: Omit<PageAsHome, 'keepKeys' | 'use' | 'close'>) => T | Promise<T>,
  ): Promise<T | { proposed: LogProposalResult }> => {
    const { page, adm, groups, route, keepKeys, use } = await pageSession(pageId);
    return use(async () => {
      await page.sync().catch(() => {});
      const outcome = await governed(page, () => change({ page, adm, groups, route })).catch(async error => { await keepKeys().catch(() => {}); throw error; });
      await keepKeys();
      return outcome.applied === true ? outcome.value : { proposed: outcome.proposed };
    });
  };

  /** The proposal an access change became under the page's quorum, if it did. */
  const proposedOf = (r: unknown): LogProposalResult | undefined =>
    r && typeof r === 'object' ? (r as { readonly proposed?: LogProposalResult }).proposed : undefined;

  const pageMethods = {
    /** Who holds access to an account's page (members, join requests, invites, central access), and whether Home manages it. */
    'homePages.access': async (pageId: string) => {
      const summary = await requirePages().json(pageId, 'access');
      // Whether the page follows Home's list, and how far behind Home's latest cut it is
      const d = summary.homeDelegation ?? null;
      const latest = d?.sourceLogId === app.logId && app.session.host ? await homeDelegationCutTime(app.session.host, app.logId).catch(() => null) : null;
      const followsHome = d?.sourceLogId === app.logId ? { ...d, homeCutTimeMs: latest, current: latest !== null ? d.cutTimeMs >= latest : null } : null;
      // Whether it follows the team's roster too (an organization's Home and its pages)
      const r = summary.rosterDelegation ?? null;
      const followsRoster = r && r.sourceLogId === rosterDelegationOf(app)?.sourceLogId ? r : null;
      const linked = Boolean(summary.homeLinked && summary.admissionMode !== 'approval');
      const waiting = !linked && summary.logId ? proposed()[summary.logId]?.secret : undefined;
      /** Whether the device Home proposed its new keyring by is on the page: Home acts through it. */
      let through = false;
      if (waiting && summary.logId) {
        const proposer = homeProposer(waiting, summary.logId);
        through = Boolean(summary.members?.some(m => m.publicKey === proposer.id));
        wipe(proposer);
      }
      /** Home's new key is not yet given: the page's approvers have it, or turned it down. */
      const awaitsApproval = Boolean(waiting);
      const approvalDeclined = awaitsApproval && Object.values(removals()).some(r => r.open?.some(p => p.id === pageId && p.reason === 'turned-down'));
      return { ...summary, managedByHome: linked || through, awaitsApproval, approvalDeclined, followsHome, followsRoster };
    },
    /** Let a device that asked to join in (with its account's role, or `role`). */
    'homePages.approve': (pageId: string, publicKey: string, role?: RoleInput) =>
      actOn(pageId, ({ adm }) => adm['admission.approve'](publicKey, role)).then(r => (proposedOf(r) ? { proposed: proposedOf(r) } : true)),
    'homePages.decline': (pageId: string, publicKey: string) => actOn(pageId, ({ page }) => page.declineJoin(publicKey)).then(() => true),
    /** Remove a device (or decline its request); the page's keys rotate. */
    'homePages.remove': (pageId: string, publicKey: string) =>
      actOn(pageId, ({ adm }) => adm['admission.remove'](publicKey)).then(r => (proposedOf(r) ? { proposed: proposedOf(r) } : true)),
    /** An invite on the page's log that carries its keys (email-bound when an address is given). */
    'homePages.invite': (pageId: string, { role = 'writer', email = null, expiresInMs }: { role?: RoleInput; email?: string | null; expiresInMs?: number } = {}) =>
      actOn(pageId, async ({ adm }) => {
        const invite = await adm['admission.invite']({
          role,
          ...(expiresInMs ? { expiresInMs } : {}),
          binding: email ? { kind: 'email', email } : { kind: 'open' },
        });
        return {
          inviteId: invite.inviteId,
          role: invite.role,
          expiresAtMs: invite.expiresAtMs,
          fragment: invite.fragment,
          carriesKeys: invite.carriesKeys,
          binding: invite.binding,
          ...(invite.link ? { link: invite.link } : {}),
        };
      }),
    /** The agents waiting to be let into one of the page's private areas (session/log-group-asks.ts `GroupAsk`). */
    'homePages.asks': async (pageId: string) => {
      const { page, groups, use } = await pageSession(pageId);
      return use(async () => { await page.sync(); return groups['groups.asks'](); });
    },
    /** Let an agent that asked into a private area of the page (`allow: true`), or decline it. */
    'homePages.answerAsk': (pageId: string, group: string, member: string, allow: boolean) =>
      actOn(pageId, ({ groups }) => groups['groups.answer'](group, member, { allow })),
    'homePages.revokeInvite': (pageId: string, inviteId: string) => actOn(pageId, ({ adm }) => adm['admission.revokeInvite'](inviteId)).then(() => true),
    /** Turn the page's central access on or off (removing it rotates the page keys). */
    'homePages.central': (pageId: string, on: boolean) => actOn(pageId, ({ page, route }) => setCentralAccess(page, route, on === true)),
    /**
     * Let Home's list give roles on the page (up to `maxRole`, administrator by default), or stop:
     * the page then keeps only the access its own log grants.
     */
    'homePages.follow': (pageId: string, on: boolean, { maxRole }: { maxRole?: string } = {}) =>
      actOn(pageId, async ({ page }) => {
        if (on !== true) return stopFollowingHome(page);
        await delegation.flush();
        const outcome = await delegateToHome(page, { homeLogId: app.logId, source: app.session.host, ...(maxRole ? { maxRole } : {}), force: true });
        if (outcome?.pending) {
          throw refused('HOME_DELEGATION_UNPUBLISHED', 'Open Home on a device that manages it once, so it can publish its list, then try again.');
        }
        // An organization's Home: the page follows the team's roster too, under the same cap
        const team = rosterDelegationOf(app);
        const roster = team && rosterSource
          ? await delegateToRoster(page, { rosterLogId: team.sourceLogId, source: rosterSource, ...(maxRole ? { maxRole } : {}), force: true })
          : null;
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
   */
  async function removeHomeDevice(publicKey: string) {
    if (!app.can('admit')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
    const accountId = app.members().find(m => m.principalHex === publicKey)?.accountId ?? null;
    // This device's own account (the one the log binds its key to) is never removed from Home here
    const own = registersOf(app)?.accounts.get(app.id) ?? null;
    const home = await governed(app, () => removeDevice(app, publicKey));
    const accountGone = home.applied && accountId && accountId !== own
      && !app.members().some(m => m.accountId === accountId && m.role)
      // A member the team's roster names keeps what the roster gives (pages follow the roster themselves)
      && !roster().accounts.some(a => a.accountId === accountId && a.source === 'home');
    const pendingAccess: string[] = [];
    const removedFrom: string[] = [];
    const followingHome: string[] = [];
    // Publish the list without the account now: following pages move to it right after
    if (accountGone) await delegation.flush();
    if (pages) {
      // The pages Home linked, and the account's other pages with a log (linked while Home was closed)
      const pageIds = new Set<string>();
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
            proposed ||= Boolean(proposedOf(outcome));
          }
          (proposed ? pendingAccess : removedFrom).push(pageId);
        } catch { pendingAccess.push(pageId); }
      }
    }
    // The pages follow the list an owner's device signs
    const awaitsOwner = accountGone && !signsHomeList(app);
    return {
      removed: home.applied,
      ...(awaitsOwner ? { awaitsOwner: true } : {}),
      ...(home.applied === true ? {} : { proposed: home.proposed }),
      removedFrom,
      pendingAccess,
      followingHome,
    };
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
   */
  async function leave(forgotten: () => void): Promise<{ state: HostKeysState; changed: boolean; later: string[] }> {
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
    const later: string[] = [];
    // A page the host still keeps a key to is one Home cannot open yet: the next device that manages it links it
    const all: { readonly id: string; readonly logId: string }[] = [];
    let after: string | null | undefined = '';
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

  async function closePage(pageId: string): Promise<void> {
    const open = sessions.get(pageId);
    sessions.delete(pageId);
    await open?.then(p => p.close()).catch(() => {});
  }

  /** Take the host's keyring off a page, and give the page a new Home keyring sealed for `homeInbox`. */
  async function renewPageKeys(pageId: string, logId: string, homeInbox: string): Promise<void> {
    const summary = await requirePages().json(pageId, 'access');
    // A page that asks for approval of each device has neither keyring; an unlinked one gets its first from its own devices
    if (summary.admissionMode === 'approval' || !(summary.members ?? []).some(m => m.keyring === 'home' || m.keyring === 'central')) return;
    const { page } = await pageSession(pageId);
    await page.sync();
    const outcome = await governed(page, () => syncCentralAccess(page, null));
    if (!outcome.applied) throw refused('HOME_PAGE_PROPOSED', 'The other approvers of this page must agree first.');
    const sealed = homeSealRoute(requirePages(), pageId);
    const inbox = await homeInboxId(homeInbox);
    // (a replacement that waits for approvers stays kept as it is)
    const keep = proposed()[logId] ? undefined : async (made: string | null) => {
      await (await app.write('access', 'proposed', { command: 'proposed', arguments: { logId, secret: made, ...(made === null ? {} : { inbox, asked: false }) } })).materialized();
    };
    const secret = await renewHomeKeyring(page, { homeInbox, seal: sealed, ...(keep ? { keep } : {}) });
    // Home acts as the new keyring from here on, and keeps its secret where it kept the old one
    const seal = await sealed();
    const now = secret ?? (seal ? await openSeal(logId, seal) : null);
    try {
      const entry = links()[logId];
      if (entry && now && entry.secret !== bytesToHex(now)) {
        await (await app.write('access', 'link', { command: 'link', arguments: { logId, origin: entry.origin, pageId, secret: bytesToHex(now) } })).materialized();
      }
      await closePage(pageId);
      const { page: again, keepKeys } = await pageSession(pageId);
      if (!now || again.publicKeyHex !== seal?.keyring) {
        throw refused('HOME_PAGE_UNLINKED', 'This page has another link to your Home. Open it once on a device that manages it.');
      }
      await retireHomeKeyrings(again, { homeInbox, secret: now, seal: sealed });
      await keepKeys();
    } finally { now?.fill(0); }
  }

  /**
   * Let the account's connected assistants in on the pages they may use, as each page's Home keyring.
   * Home looks once after an assistant was connected or given more; a page that did not answer is
   * tried again the next time, and one Home does not manage (`unlinked`) lets them in as its owner
   * opens it.
   */
  async function letIn(): Promise<{ letIn: number; unlinked: string[]; failed: { id: string; message: string }[] }> {
    if (!assistants) throw refused('ASSISTANTS_UNAVAILABLE', 'This is not available here.');
    const unlinked: string[] = [], failed: { id: string; message: string }[] = [];
    let count = 0, at = 0, grants: readonly string[] = [], after: string | null | undefined = '';
    do {
      const { at: asked = 0, grants: unseen = [], pages: waiting = [], next }: AssistantsAnswer = await assistants({ after });
      if (after === '') { grants = unseen; at = asked; }
      for (const { id, accounts } of waiting) {
        try {
          const done = await actOn(id, ({ page }) => letAssistantsIn(page, accounts));
          if (typeof done === 'number') count += done;
        } catch (error) {
          const { code, message } = error as { code?: string; message?: string };
          if (code === 'HOME_PAGE_UNLINKED' || code === 'HOME_PAGE_PARANOID') unlinked.push(id);
          else failed.push({ id, message: String(message ?? error).slice(0, 300) });
        }
      }
      after = next;
    } while (after);
    if (grants.length && !failed.length) await assistants({ grants, at });
    return { letIn: count, unlinked, failed };
  }
  let lettingIn: ReturnType<typeof letIn> | null = null;
  /** One run at a time; whoever asks during one gets a run of their own after it, since the choice may have changed. */
  const letInNext = () => {
    const run: ReturnType<typeof letIn> = (lettingIn ?? Promise.resolve()).then(letIn, letIn).finally(() => { if (lettingIn === run) lettingIn = null; });
    return (lettingIn = run);
  };

  /** One run at a time. */
  let leaving: { readonly whole: ReturnType<typeof leave>; readonly forgotten: ReturnType<typeof leave> } | null = null;
  function leaveHost({ wait = false } = {}) {
    if (!leaving) {
      let resolve!: (value: Awaited<ReturnType<typeof leave>>) => void;
      const promise = new Promise<Awaited<ReturnType<typeof leave>>>(r => { resolve = r; });
      const whole = leave(() => resolve({ state: 'leaving', changed: true, later: [] })).finally(() => { leaving = null; });
      whole.catch(() => {}); // stopped half way: Home goes on when it opens next
      leaving = { whole, forgotten: Promise.race([promise, whole]) };
    }
    return wait ? leaving.whole : leaving.forgotten;
  }

  const removal = homeRemovalExtensions(app, {
    ready,
    cameBack,
    pages,
    ...(builtins ? { builtins } : {}),
    signOut: pages?.signOut ?? null,
    accessHolder,
    records: removals,
    openSeal,
    linkOf: logId => links()[logId],
    proposedOf: logId => proposed()[logId],
    publishList: () => delegation.flush(),
    inboxSeed: () => links()[HOME_INBOX_ENTRY]?.secret ?? null,
    inboxKey: async () => { const pair = await inbox({ publish: true }); pair.privateKey.fill(0); return pair.publicKey; },
    forgetCode: async () => { const { enrollment } = await backup(); if (enrollment) await backup({ action: 'forget', enrollment }); },
    renewInbox: async () => { (await inbox({ publish: true, renew: true })).privateKey.fill(0); },
    forget: pageId => { void sessions.get(pageId)?.then(p => p.close()).catch(() => {}); sessions.delete(pageId); },
  });
  const contacts = homeGuardianExtensions(app, { links, accessHolder, route: guardianRoute });
  const facets = homeFacetsExtensions(app, { identity, ensureZkSeatWasm });

  /** Take back this person's recovery codes but `except`; returns how many left (each removal rotates the page keys). */
  const removeRecoveryKeyrings = async (except: string | null = null): Promise<number> => {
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
      'homeGuardians.setup': async (options: Parameters<typeof contacts.methods['homeGuardians.setup']>[0] = {}) => {
        const res = await contacts.methods['homeGuardians.setup'](options);
        if (!('proposed' in res)) await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return res;
      },
      'homeGuardians.clear': async () => {
        const res = await contacts.methods['homeGuardians.clear']();
        await facets.syncVaultRecoveryIfHeld().catch(() => {});
        return res;
      },
      'recovery.setup': async (input: GuardiansInput) => {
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
      /** Home's latest authority cut: its cutTimeMs and grants (null before the first). */
      'homeDelegation.status': async () => {
        const cutTimeMs = (app.session.host && await homeDelegationCutTime(app.session.host, app.logId))
          ?? app.session.authority?.latest().registers.timeMs ?? null;
        return cutTimeMs === null ? null : { cutTimeMs, grants: homeDelegationGrants(roster()) };
      },
      /** Why Home's list last failed to go out (null: it is out); pages that follow it keep the one they have. */
      'homeDelegation.failure': () => delegation.failure(),
      /** The pages that follow Home's list and have not taken its latest cut. */
      'homeDelegation.behind': async () => {
        accessHolder();
        const latest = app.session.host ? await homeDelegationCutTime(app.session.host, app.logId) : null;
        const behind: { readonly pageId: string; readonly origin: string | null; readonly unreachable?: true }[] = [];
        await Promise.all(roster(links()).pages.map(async ({ pageId, origin }) => {
          try {
            const d = (await requirePages().json(pageId, 'access')).homeDelegation;
            if (d?.sourceLogId === app.logId && (latest === null || d.cutTimeMs < latest)) behind.push({ pageId, origin });
          } catch { behind.push({ pageId, origin, unreachable: true }); }
        }));
        return behind.sort((a, b) => (a.pageId < b.pageId ? -1 : 1));
      },
      'admission.removeHomeDevice': (publicKey: string) => removeHomeDevice(publicKey),
      /** Home's own central access: the host keeps Home's keys and opens Home on new devices of the account. */
      'homeCentral.status': async () => {
        if (!central) throw refused('HOME_CENTRAL_UNAVAILABLE', 'Central access is not available here.');
        // On the log, and its keys stored with the host (a keyring this device is still setting up does not count)
        const settingUp = keyringsSettingUp(app);
        return { ...(await central()), centralOnLog: app.keyrings({ scope: 'central' }).some(m => !settingUp.has(m.principalHex)) };
      },
      'homeCentral.set': async (on: boolean) => {
        if (!central) throw refused('HOME_CENTRAL_UNAVAILABLE', 'Central access is not available here.');
        if (!app.can('admit')) throw refused('HOME_CENTRAL_MANAGER', 'Use a Personal Home device that can manage access.');
        return setCentralAccess(app, central, on === true);
      },
      'homeRecovery.methods': () => backup(),
      /** Turn on (or replace) recovery with a new code, and keep it with the account or a passkey too. */
      'homeRecovery.enable': async (seed: string | Uint8Array, { hosted = false, passkey = null, expectedEnrollment }: RecoveryCopies & { expectedEnrollment?: string | null } = {}) => {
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
            const enroll = () => app.enrollKeyring(keyring, {
              scope: RECOVERY_SCOPE,
              ...(hosted ? {} : { hostHeld: false }),
              ...(app.admissionMode === 'approval' || self?.role === 'owner' ? { role: 'owner' } : {}),
            });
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
            // Re-seal vault so the new recovery keyring receives boxes['recovery:<keyring.id>'].
            await facets.syncVaultRecoveryIfHeld().catch(() => {});
            // A copy of the code before this one goes with it (an approval-required Home has none)
            if (before && before.enrollment !== enrollment && !hosted && !passkey && app.admissionMode !== 'approval') {
              await backup({ action: 'forget', enrollment: before.enrollment });
            }
            void delegation.flush(); // The code signs Home's list too, before this device may be gone
            return { enrollment };
          });
        });
      },
      /** Keep the active code with the account or a passkey too (the code, or a copy, proves it). */
      'homeRecovery.saveMethod': async (credential: string | Uint8Array | RecoveryCopies | null | undefined, options: RecoveryCopies = {}) => {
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
      'homeRecovery.open': (seed: string | Uint8Array, inboxOnly = false) => open(seed, inboxOnly === true),
      /** Resolves once an `inboxOnly` open has also confirmed this device, where the code can. */
      'homeRecovery.settled': () => settling,
      'homeRecovery.openHosted': async (inboxOnly = false) => { const seed = await hostedSeed(); try { return await open(seed, inboxOnly === true); } finally { seed.fill(0); } },
      'homeRecovery.openPasskey': async (prf: string, inboxOnly = false) => { const seed = await passkeySeed(prf); try { return await open(seed, inboxOnly === true); } finally { seed.fill(0); } },
      /** Whether the host keeps keys to Home and the account's private pages, and to how many pages it does now. */
      'hostKeys.status': async () => {
        if (!hostKeys) throw refused('HOST_KEYS_UNAVAILABLE', 'This is not available here.');
        const pageIds: string[] = [];
        let choice: HostKeysState = 'kept';
        let after: string | null | undefined = '';
        do {
          const { state = 'kept', pages: some = [], next } = await hostKeys({ after });
          choice = state;
          for (const page of some) if (page.kept) pageIds.push(page.id);
          after = next;
        } while (after);
        return { state: choice, pages: pageIds };
      },
      /** The host keeps no key from now on (`leave`): answers once it holds none, or with `wait` once every page has its new keys. */
      'hostKeys.leave': (options?: { wait?: boolean }) => leaveHost(options),
      'homeAssistants.letIn': letInNext,
      /**
       * Link a page to Home: a new secret for its log (or the one Home keeps for it at the same
       * origin), kept in Home's access group. The page's administrator enrolls the keyring it derives.
       */
      'homeLink.prepare': async ({ logId, origin, pageId }: { logId: string; origin: string; pageId: string }) => {
        accessHolder();
        const existing = links()[logId];
        const secret = existing?.origin === origin ? existing.secret : bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
        if (existing?.secret !== secret || existing.pageId !== pageId) {
          await (await app.write('access', 'link', { command: 'link', arguments: { logId, origin, pageId, secret } })).materialized();
        }
        return { secret };
      },
      /**
       * The secret Home keeps for a page log, only for the origin it was linked at. A page its
       * administrator linked while Home was closed has a `seal` (its secret sealed to Home's inbox
       * key, `_tendril/log/home-seal`): Home opens it and keeps the secret for later devices.
       */
      'homeLink.secret': async ({ logId, origin, pageId = null, seal = null }: { logId: string; origin: string; pageId?: string | null; seal?: HomeSeal | null }) => {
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
            await (await app.write('access', 'link', { command: 'link', arguments: { logId, origin, pageId, secret } })).materialized();
          }
          return { secret, pageId };
        } finally { bytes.fill(0); }
      },
      /** Make (once) and publish Home's inbox key, so the account's private pages link to Home on their own. */
      'homeInbox.ensure': async () => {
        const regs = registersOf(app);
        const role = accountRoleOf(regs, regs?.accounts.get(app.id) ?? null);
        if ((!app.can('admin') && role !== 'owner' && role !== 'admin') || app.admissionMode === 'approval') return { inbox: null };
        const first = !links()[HOME_INBOX_ENTRY];
        const pair = await inbox({ publish: true });
        pair.privateKey.fill(0);
        // Pages link to Home from now on, and follow its list only if it has one by then
        if (first) void delegation.flush().catch(() => {});
        return { inbox: pair.publicKey };
      },
      'homeLink.unlink': async (logId: string) => {
        accessHolder();
        // The page stops following Home's list first (best effort: Home may not reach it)
        const pageId = links()[logId]?.pageId;
        let following: boolean | null = null;
        if (pages && pageId) following = await actOn(pageId, ({ page }) => stopFollowingHome(page)).then(() => false, () => null);
        await (await app.write('access', 'unlink', { command: 'unlink', arguments: { logId } })).materialized();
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
    subscribe: (emit: (message: { readonly topic: 'homeList'; readonly failure: HomeListFailure | null } | { readonly topic: 'homeCameBack' }) => void) => {
      const back = () => emit({ topic: 'homeCameBack' });
      cameBackHeard.add(back);
      const stop = delegation.onFailure(failure => emit({ topic: 'homeList', failure }));
      return () => { cameBackHeard.delete(back); stop(); };
    },
    access: {
      ...Object.fromEntries(Object.keys(pageMethods).map(name => [name, ['homePages.access', 'homePages.asks'].includes(name) ? 'read' : 'write'])),
      ...contacts.access,
      ...facets.access,
      ...removal.access,
      'recovery.setup': 'write', 'recovery.clear': 'write', 'recovery.complete': 'write',
      'homeCentral.status': 'read', 'homeCentral.set': 'write',
      'hostKeys.status': 'read', 'hostKeys.leave': 'write', 'homeAssistants.letIn': 'write',
      'homeDevices.roster': 'read', 'admission.removeHomeDevice': 'write',
      'homeDelegation.publish': 'write', 'homeDelegation.status': 'read', 'homeDelegation.failure': 'read', 'homeDelegation.behind': 'read',
      'homeRecovery.methods': 'read', 'homeRecovery.settled': 'read', 'homeRecovery.open': 'read', 'homeRecovery.openHosted': 'read', 'homeRecovery.openPasskey': 'read',
      'homeRecovery.enable': 'write', 'homeRecovery.saveMethod': 'write', 'homeRecovery.disable': 'write',
      'homeLink.prepare': 'write', 'homeLink.secret': 'write', 'homeLink.unlink': 'write', 'homeInbox.ensure': 'write',
    } as OwnerAccess,
  };
}

/**
 * Home's route to the account's pages' logs (`_tendril/account/t/<page>/log/<sub>` on Home's origin):
 * `json(pageId, sub, body?)` reads (GET) or posts, `logUrl(pageId)` is the page's log service for
 * `connectLogService`.
 * `invitesAt`: where the service takes Home's own invitations (`PageLogInfo`): it takes the pages' beside them.
 */
export function homePageRoutes(
  base: string | URL,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
  invitesAt: string | null = null,
): HomePageRoutes & { list(): Promise<string[]>; signOut: SignOut } {
  const url = (pageId: string, sub: string) => {
    if (!/^[a-z2-7]{12}$/u.test(pageId ?? '')) throw refused('HOME_PAGE_INVALID', 'Unknown page.');
    return new URL(`_tendril/account/t/${pageId}/log/${sub}`, base).href;
  };
  const doFetch = (input: string, init: RequestInit = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init });
  return {
    url,
    logUrl: pageId => url(pageId, '').replace(/\/$/u, ''),
    invitesAt: pageId => (invitesAt ? new URL(`../${pageId}/`, invitesAt).href : null),
    fetch: doFetch,
    /** The account's active pages that have a log (ids), from the account overview. */
    async list() {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let round = 0; round < 50; round += 1) {
        const at = new URL('_tendril/account/overview', base);
        if (cursor) at.searchParams.set('cursor', cursor);
        const response = await doFetch(at.href);
        if (!response.ok) break;
        const data = await response.json().catch(() => ({})) as { pages?: Array<{ id?: string; summary?: { log_id?: unknown } }>; pagesNextCursor?: string | null };
        for (const p of data.pages ?? []) if (p?.summary?.log_id && typeof p.id === 'string') ids.push(p.id);
        cursor = data.pagesNextCursor || null;
        if (!cursor) break;
      }
      return ids;
    },
    /** End the sign-ins of the browser that holds this Home device; answers the account's pages, and those of others it is on. */
    async signOut(device) {
      const response = await doFetch(new URL('_tendril/account/devices/sign-out', base).href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device }),
      });
      const data = await response.json().catch(() => ({})) as Awaited<ReturnType<SignOut>> & { error?: { message?: string; code?: string } };
      if (!response.ok) {
        throw Object.assign(Error(data?.error?.message || `Home could not reach the account (${response.status})`), { code: data?.error?.code ?? 'home_account' });
      }
      return data;
    },
    json: (async (pageId: string, sub: string, body?: unknown, method = 'POST') => {
      const response = await doFetch(
        url(pageId, sub),
        body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      );
      const data = await response.json().catch(() => ({})) as { error?: { message?: string; code?: string } };
      if (!response.ok) {
        throw Object.assign(Error(data?.error?.message || `The page could not answer (${response.status})`), { code: data?.error?.code ?? 'home_page' });
      }
      return data;
    }) as HomePageJson,
  };
}

/**
 * Home's inbox key at the account (`_tendril/account/home-inbox`): read it (no input) or publish `{ wrapKeyHex }`.
 */
export function homeInboxRoute(base: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch): HomeInboxRoute {
  return async input => {
    const response = await fetcher(
      new URL('_tendril/account/home-inbox', base),
      input
        ? { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
        : { credentials: 'same-origin', cache: 'no-store' },
    );
    const data = await response.json().catch(() => ({})) as Awaited<ReturnType<HomeInboxRoute>> & { error?: { message?: string; code?: string } };
    if (!response.ok) {
      throw Object.assign(Error(data?.error?.message || `Home's inbox key failed (${response.status})`), { code: data?.error?.code ?? 'home_inbox' });
    }
    return data;
  };
}

/**
 * The account's choice whether the host keeps keys (`_tendril/account/host-keys`): `{}` reads it,
 * `{ after }` also the next pages, `{ action }` changes it (server/src/host-keys.ts).
 */
export function hostKeysRoute(base: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch): HostKeysRoute {
  return async input => {
    const url = new URL('_tendril/account/host-keys', base);
    const changes = 'action' in input;
    if (!changes && input.after !== undefined) url.searchParams.set('after', input.after);
    const response = await fetcher(
      url,
      changes
        ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
        : { credentials: 'same-origin', cache: 'no-store' },
    );
    const data = await response.json().catch(() => ({})) as Awaited<ReturnType<HostKeysRoute>> & { error?: { message?: string; code?: string } };
    if (!response.ok) {
      throw Object.assign(Error(data?.error?.message || `Changing who keeps keys failed (${response.status})`), { code: data?.error?.code ?? 'host_keys' });
    }
    return data;
  };
}

/**
 * The account recovery API of a Home page (`_tendril/account/recovery-backup`), as its Worker calls it.
 */
export function homeRecoveryBackup(base: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch): RecoveryBackup {
  return (async (input?: object) => {
    const response = await fetcher(
      new URL('_tendril/account/recovery-backup', base),
      input
        ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
        : { credentials: 'same-origin', cache: 'no-store' },
    );
    const data = await response.json().catch(() => ({})) as { error?: { message?: string; code?: string } };
    if (!response.ok) {
      throw Object.assign(Error(data?.error?.message || `Home recovery storage failed (${response.status})`), { code: data?.error?.code ?? 'home_recovery_storage' });
    }
    return data;
  }) as RecoveryBackup;
}

/** A short text this device keeps in its page store. */
export const deviceNote = (store: Pick<BytesStore, 'get' | 'put'>, key: string): DeviceNote => ({
  get: async () => { const bytes = await store.get(key); return bytes ? new TextDecoder().decode(bytes) : null; },
  set: value => store.put(key, new TextEncoder().encode(value)),
});

/** A note nobody keeps past this session. */
function memoryNote(): DeviceNote {
  let held: string | null = null;
  return { get: async () => held, set: async value => { held = value; } };
}
