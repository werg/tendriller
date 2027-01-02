// The page owner's `admission.*` methods over a log application session: who is in, invitations,
// redeeming an invite, letting a device in and removing one. The devices view
// (`@tendriller/kit/helpers/devices-view`) and `observeAdmission` call these through the owner
// port's extensions (`session.extensions.call('admission.state')`) and receive
// `{ topic: 'admission', state }` whenever membership changes.
import { perfCounters } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion, GuestLimits, LogMember, serveLogApplication } from '@chronolog/peer-session/log-service';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import type { BytesStore } from '@chronolog/peer-session';
import { KEYS_LATE_MS, OWN_DEVICES_AFTER_MS } from '../contract/limits.ts';
import { stopExtensions } from '../contract/page-stops.ts';
import { keyringIdentity as deriveKeyring, KEYRING_LABEL, KEYRING_SUBJECT, keyringScope } from '../contract/keyring.ts';
import { bindingExtensions } from './log-bindings.ts';
import { domainLabel, groupDomains, isQuorumRequired, ROOT, topicsIn } from './log-primitives.ts';
import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';
import { declaredGroups, groupPolicyOf, keysTarget, logGroupPolicy, normalizeGroupDeclaration, normalizeSelector, setGroupPolicy } from './log-groups.ts';
import type { KeyGroupGrant, KeyGroupPolicy } from './log-groups.ts';
export { guestDecidersOf, ownerGrantOf, setGuestDeciders, setOwnerGrant } from './log-grants.ts';
import { ANYONE, PAGE, SIGNED_IN, audienceSubject, grantsTo, isHomeVisit, accountRoleOf, accountRoles, guestWritesOf, liveGrants, openRolesOf, ownerGrantOf, keyReaderRevocations, nameInvitedAccounts, registersOf, replaceGrantAssertions, setGrant, setOwnerGrant, signedInRoleOf, submitAssertions } from './log-grants.ts';
import type { TendrilOptions } from './log-tendril.ts';
import type { UpstreamReach } from './log-upstreams.ts';
import { agentAskCounts, groupAskExtensions } from './log-group-asks.ts';
import { attachInviteKeys, retireRevokedInvite, inviteOfKeyring, openWithInvite, takeKeyringBack } from './log-invite-keyring.ts';
import { approvalNeeded, approves, codeForWaiting, confirmDevice, keyringOrigin, ownRecoveryCodes, thisDevice } from './log-approval.ts';
import { governanceExtensions, governed } from './log-governance.ts';
import { approvalRole, homeListsAccount } from './log-home-delegation.ts';
import { letBackIn, letDeviceBackIn, mayModerate, needsOwner, otherPeople, removeAccount, removeDevice, removedAccounts, removePerson, requireOutranks, setPersonRole } from './log-removal.ts';
import { bannedWith, takeBackGrants, takeBackInvites, throughKeyring } from './log-made-by.ts';
import type { MadeGrant, MadeInvite } from './log-made-by.ts';
import type { recoveryExtensions } from './log-recovery.ts';
import { nameExtensions } from './log-names.ts';
import type { PageNames } from './log-names.ts';
import { refusalExtensions } from './log-refusals.ts';
import { shownExtensions } from './log-shown.ts';
import { approveWithKeyring, keyringsSettingUp, onKeyringSetup, settingUpKeyring } from './log-member-keys.ts';
import { arrivalsOf, seenDevices } from './log-arrivals.ts';
import type { Arrival, ArrivalWay } from './log-arrivals.ts';
import type { OpenedLogPage } from './log-page.ts';

export type { LogMember, GuestLimits };
export type GuestLimitsInput = NonNullable<Parameters<LogApplicationSession['setGuestLimits']>[0]>;
/** Owner extensions a page Worker or the agent program serves beside its session. */
export type OwnerExtensions = NonNullable<NonNullable<Parameters<typeof serveLogApplication>[2]>['extensions']> & { readonly close?: () => unknown };
export type AccessLevel = 'private' | 'read' | 'write' | 'write-anonymous';
export interface AccessPlan {
  readonly anyone: 'reader' | null;
  readonly signedIn: 'reader' | 'writer';
  readonly guests: '@signed-in' | '@anyone' | null;
}
/** Who writes without joining, where (null: every public topic) and how much. */
export interface GuestScope {
  readonly who: 'signed-in' | 'anyone';
  readonly topics: readonly string[] | null;
  readonly limits: GuestLimits;
}
export interface GuestScopeInput {
  readonly topics?: readonly string[] | null;
  readonly limits?: GuestLimitsInput | null;
}
/** Declared key groups (`tendril.json` "groups"), fixed when the log is created. */
export type DeclaredGroups = Readonly<Record<string, unknown>> | null;
/** The devices view's words for roles. */
export type ViewRole = 'administrator' | 'writer' | 'reader';
export interface OwnerGrant {
  readonly reader: boolean;
  readonly writer: boolean;
  readonly administrator: boolean;
  readonly publisher: boolean;
}
/** A role by name, or the CLI's approve flags. */
export type RoleInput = string | { readonly administrator?: boolean; readonly writer?: boolean; readonly reader?: boolean; readonly inherit?: boolean };
/** A device of the person's own account; `way: null`: it joined before what this device still holds. */
export type OwnDevice = Omit<Arrival, 'way'> & {
  readonly way: ArrivalWay | null;
  readonly byLabel?: string;
  readonly publicKey: string;
  readonly label: string;
};
/**
 * Who joined. `passkey-added` and `new-device`: while this page is open. `own-device`: a device of
 * the person's own account they have not seen on this device yet, however long ago it joined.
 * `own-devices`: all of them, once, at this device's first opening (there is nothing to compare with).
 */
export type AdmissionNotice =
  | { readonly id: string; readonly kind: 'passkey-added' | 'new-device'; readonly subject: string; readonly label: string; readonly publicKey: string }
  | { readonly id: string; readonly kind: 'own-device' | 'own-devices'; readonly subject: 'device'; readonly devices: readonly OwnDevice[] };
/** What still has to happen before a waiting device is in. */
export interface ApprovalNeeded {
  /** The request the approvers confirm, once there is one. */
  proposalId: string | null;
  /** How many approvers have to confirm still. */
  missing: number;
  /** How many have to in all. A person counts once, whatever devices they have. */
  threshold: number;
  /** The waiting device's own person: they confirmed, can on a device that is in, or neither. */
  own: 'confirmed' | 'device' | null;
  /** They can confirm with a recovery code. */
  code: boolean;
  /** This device's person confirmed. */
  confirmed: boolean;
  /** An owner has to confirm it before this device's person can. */
  ownerFirst: boolean;
}
/** `made`: by whom, when and on which device; `admits`: it may let devices in, so only its person or an owner takes it back. */
export interface KeyringEntry {
  readonly publicKey: string;
  readonly scope: string | null;
  readonly settingUp?: true;
  readonly admits: boolean;
  readonly made: ReturnType<typeof keyringOrigin>;
}
export type { MadeInvite, MadeGrant };
/** What the devices view renders (`admission.state`). */
export type AdmissionState = Awaited<ReturnType<typeof admissionState>>;
/** `open` (one use), `public` (`max` uses) or `email` (one address). */
export interface InviteBinding {
  kind: string;
  email?: string;
  max?: number;
}
/** Binds a log invite to an email address on the host. */
export type InviteEmail = (body: { readonly inviteId: string; readonly email: string }) => Promise<{ readonly link: string }>;
/**
 * A member whose membership of an organization or team the page names has ended, as the host tells it
 * (`left`: GitHub said so; `ran-out`: no sign-in confirmed it in time). `held` and `holds`: what the
 * account had on the page, and what the host still serves it.
 */
export interface Departure {
  readonly accountId: string;
  readonly group: string;
  readonly groupName: string;
  readonly reason: 'left' | 'ran-out';
  readonly since: number;
  readonly groups: readonly string[];
  readonly held: number;
  readonly holds: number;
}
export type FetchDepartures = () => Promise<{ readonly departures: readonly Departure[] }>;

const INVITE_FRAGMENT = /^invite=([0-9a-f]{64})$/u;
// The devices view's words for roles, and the log's
const ROLES = new Map([['administrator', 'admin'], ['admin', 'admin'], ['writer', 'writer'], ['reader', 'reader']]);
const VIEW_ROLE: Readonly<Record<string, ViewRole>> = { owner: 'administrator', admin: 'administrator', writer: 'writer', reader: 'reader' };

const refused = (code: string, message: string) => Object.assign(Error(message), { code });
/** How a member without a name shows: "Anonymous · 3f2a" (helpers/member-names.mjs `anonymousLabel`). */
const anonymousLabel = (keyHex: string): string => `Anonymous · ${String(keyHex).slice(0, 4)}`;

/**
 * Page access levels (`admission.access`), as grants on the log: the role anyone holds on the page
 * (`@anyone`), the role any signed-in account the log names nowhere holds (`@signed-in`: its first
 * write joins with it), and who writes without joining (`writer` below the page: guests).
 * - `private`: members only. The host attests only its members' and invited guests' sign-ins, so
 *   they join as writers (the page log's genesis grant).
 * - `read`: anyone reads; any signed-in account is attested, and joins as a reader.
 * - `write`: anyone reads; signed-in visitors write as guests, under their account, without
 *   joining (no device record on the log per visitor).
 * - `write-anonymous`: anyone reads and anyone writes as a guest, signed in or not.
 * People and agents the page names (an account's grant, an invite, an organization group) still
 * join as members with their role. Guests write commands only, within the log's guest limits.
 */
export const ACCESS_LEVELS: Readonly<Record<AccessLevel, AccessPlan>> = Object.freeze({
  private: Object.freeze({ anyone: null, signedIn: 'writer', guests: null }),
  read: Object.freeze({ anyone: 'reader', signedIn: 'reader', guests: null }),
  write: Object.freeze({ anyone: 'reader', signedIn: 'reader', guests: SIGNED_IN }),
  'write-anonymous': Object.freeze({ anyone: 'reader', signedIn: 'reader', guests: ANYONE }),
});

const publicDomains = (app: LogApplicationSession): string[] => app.session.domains.filter(d => domainLabel(d) === 'public').map(d => d.domain);

/** The targets guests write: the topics named (`topic:<t>`), else where each public domain begins (`topic:/` for the app's). */
const guestTargets = (app: LogApplicationSession, topics: readonly string[] | null): string[] => (Array.isArray(topics) ? topics.map(t => `topic:${t}`) : publicDomains(app).map(d => `topic:${d}`)).sort();

/**
 * Grant `writer` on `targets` to `who` (`@signed-in`, `@anyone`, or null: nobody), taking every other guest grant away.
 */
async function setGuestWriters(app: LogApplicationSession, who: AccessPlan['guests'], targets: readonly string[]): Promise<void> {
  const held = liveGrants(registersOf(app)).filter(g => g.target !== PAGE && (g.subject === ANYONE || g.subject === SIGNED_IN) && g.role === 'writer');
  const wanted = who === null ? [] : targets;
  for (const target of wanted) if (who !== null && !held.some(g => g.subject === who && g.target === target)) await app.grant({ subject: who, role: 'writer', target });
  for (const g of held) if (g.subject !== who || !wanted.includes(g.target)) await app.revokeGrant({ subject: g.subject, role: g.role, target: g.target });
}

/**
 * Set the page's access level (`ACCESS_LEVELS`) on its log: no authority fact when the log already
 * reads so, and a guest level keeps the topics the page set for guests. Needs an owner or admin
 * device. A private log takes only `private`.
 */
export async function setAccess(
  app: LogApplicationSession,
  level: AccessLevel,
  { newlyCreated = false, groups = null }: { newlyCreated?: boolean; groups?: DeclaredGroups } = {},
): Promise<void> {
  const plan = Object.hasOwn(ACCESS_LEVELS, level) ? ACCESS_LEVELS[level] : null;
  if (!plan) throw refused('ACCESS_INPUT_INVALID', `Page access is ${Object.keys(ACCESS_LEVELS).join(', ')}.`);
  if (level !== 'private' && publicDomains(app).length === 0) {
    throw refused('ACCESS_PRIVATE_LOG', 'This page\'s data is encrypted for its members, so it cannot be opened to everyone. Publish a public copy of it instead (tendril page fork <slug> --public).');
  }
  // On a fresh, entirely public log none of these grants distribute or rotate encryption keys.
  const regs = registersOf(app);
  const guestSubject = plan.guests;
  if (newlyCreated && publicDomains(app).length === app.session.domains.length && app.openRole === null && !guestWritesOf(regs)) {
    await submitAssertions(app, [
      ...replaceGrantAssertions(regs, ANYONE, plan.anyone),
      ...replaceGrantAssertions(regs, SIGNED_IN, plan.signedIn),
      ...(guestSubject === null ? [] : guestTargets(app, null).map(target => ({ relation: 'grant' as const, subject: guestSubject, role: 'writer', target }))),
    ]);
    return;
  }
  if (app.openRole !== plan.anyone) {
    await app.setOpenRole(plan.anyone);
    // `setOpenRole` writes only the page grant: a key group `@anyone` read as a writer goes with it
    await submitAssertions(app, keyReaderRevocations(registersOf(app), ANYONE, plan.anyone));
  }
  await setGrant(app, SIGNED_IN, plan.signedIn);
  // Closing the page again gives back what its declared role groups name: the audience that writes
  // again reads them again (opening took it away, session/log-grants.ts keyReaderRevocations)
  if (groups) await submitAssertions(app, declaredAudienceReaders(app, groups));
  const guests = guestsOf(app);
  await setGuestWriters(app, plan.guests, guestTargets(app, guests?.topics ?? null));
}

/**
 * The grants that bring each declared group's key group (`groups`: `tendril.json` "groups") to the
 * audience subjects (`@anyone`, `@signed-in`, `org:<group>`) its `role:writer` / `role:admin`
 * members name under the page's grants now. Only additions: an audience leaving the role loses its
 * grant with its page grant (`keyReaderRevocations`), and named accounts and devices stay as the
 * group's policy has them.
 */
export function declaredAudienceReaders(app: LogApplicationSession, groups: DeclaredGroups): AuthorityAssertion[] {
  const regs = registersOf(app);
  if (!regs) return [];
  const pageGrants = liveGrants(regs);
  const out: AuthorityAssertion[] = [];
  for (const decl of Object.values(declaredGroups({ groups }))) {
    if (!decl.members.some(m => m === 'role:writer' || m === 'role:admin')) continue;
    const held = groupDomains(app.session).find(g => g.label === decl.label);
    if (!held) continue;
    const target = keysTarget(held.group);
    if (!regs.cuts?.has(target)) continue;
    for (const g of logGroupPolicy(decl, { pageGrants }) ?? []) {
      if (audienceSubject(g.subject) && grantsTo(regs, g.subject, target).length === 0) out.push({ relation: 'grant', subject: g.subject, role: g.role, target });
    }
  }
  return out;
}

/**
 * The access level the log's grants give (`ACCESS_LEVELS`).
 */
export function accessOf(app: LogApplicationSession): AccessLevel {
  const guests = guestWritesOf(registersOf(app));
  if (guests?.who === 'anyone') return 'write-anonymous';
  if (guests?.who === 'signed-in') return 'write';
  const open = openRolesOf(registersOf(app));
  return open.some(role => ['owner', 'admin', 'writer'].includes(role)) ? 'write-anonymous' : open.includes('reader') ? 'read' : 'private';
}

/**
 * Who writes without joining, where, and how much, as `admission.guests` reads it: `who`
 * (`signed-in` or `anyone`), `topics` (null: every public topic) and `limits` (the log's guest
 * limits, per window: `perKey`, `perAccount`, `perLog`, `windowMs`; `maxFactBytes`). Null: nobody.
 */
export function guestsOf(app: LogApplicationSession): GuestScope | null {
  const writes = guestWritesOf(registersOf(app));
  if (!writes) return null;
  const topics = writes.targets.join() === guestTargets(app, null).join() ? null : writes.targets.map(t => t.slice('topic:'.length));
  return { who: writes.who, topics, limits: app.guestLimits() };
}

/**
 * Where guests write and how much (`admission.guests`): `topics` (null: every public topic) and
 * `limits` (null: the defaults). Who they are is the access level's (`setAccess`).
 */
export async function setGuestScope(app: LogApplicationSession, { topics, limits }: GuestScopeInput = {}): Promise<GuestScope | null> {
  const guests = guestsOf(app);
  if (!guests) throw refused('GUESTS_CLOSED', 'Nobody writes without joining here: set page access to write or write-anonymous first.');
  if (topics !== undefined) await setGuestWriters(app, guests.who === 'anyone' ? ANYONE : SIGNED_IN, guestTargets(app, topics));
  if (limits !== undefined) await app.setGuestLimits(limits);
  return guestsOf(app);
}

const WITHDRAW_SUBJECT = /^(?:[0-9a-f]{64,}|account:[^\s\0]{1,256})$/u;
const ACCEPTED = 'accepted';

/**
 * Undo what one author did since `sinceMs`: withdraw every command fact this device holds that
 * `by` (a device key, or `account:<id>` for a signed-in guest) authored at or after it, final or
 * provisional. Every device folds the page again without them (an authority fact, needs `admin`),
 * so they never happened. A later fact by someone else that built on them can then be refused:
 * those are returned as `refused`, so the timeline can list them with the undo. Facts dated
 * before `sinceMs` stay, and so does anything this device never held (behind its checkpoint).
 */
export async function withdrawSince(app: LogApplicationSession, { by, sinceMs = -1 }: { by?: string; sinceMs?: number } = {}) {
  const subject = typeof by === 'string' ? by.trim() : '';
  if (!WITHDRAW_SUBJECT.test(subject) || !Number.isSafeInteger(sinceMs) || sinceMs < 0) {
    throw refused('WITHDRAW_INPUT_INVALID', 'Undo names a key (hex) or account:<id>, and a time in milliseconds.');
  }
  const account = subject.startsWith('account:') ? subject.slice('account:'.length) : null;
  const subjectId = account === null && subject.length === 3904 ? principalOfSubject(deviceSubjectOf(subject)) : null;
  type Command = ReturnType<LogApplicationSession['session']['finalCommands']>[number] | ReturnType<LogApplicationSession['session']['provisionalCommands']>[number];
  const authored = (c: Command): boolean => (account !== null ? c.credentialAccount === account : c.authorHex === subject || (subjectId !== null && c.authorHex === subjectId));
  const finalCommands = app.session.finalCommands.bind(app.session);
  const provisionalCommands = app.session.provisionalCommands.bind(app.session);
  // Commands dated at or after sinceMs: authored order is (time, id), and no id sorts after f…f
  const start = { authorTimeMs: sinceMs - 1, factId: 'f'.repeat(64) };
  const since = (): Command[] => {
    const out: Command[] = [];
    for (const { domain } of app.session.domains) {
      // Page by (authorTimeMs, factId), and only forward: a page whose last dated command does not
      // move the place past where it stood (or that has none) ends the walk, and a command seen
      // twice is kept once, so a fact without an author time can never restart or loop it
      const seen = new Set<string>();
      let after = start;
      for (;;) {
        const page = finalCommands(domain, { after, limit: 256 });
        for (const c of page) if (!seen.has(c.factId)) { seen.add(c.factId); out.push(c); }
        if (page.length < 256) break;
        const last = page.findLast(c => Number.isSafeInteger(c.authorTimeMs)), lastMs = last?.authorTimeMs ?? null;
        if (!last || lastMs === null) break;
        const forward = lastMs > after.authorTimeMs || (lastMs === after.authorTimeMs && last.factId > after.factId);
        if (!forward) break;
        after = { authorTimeMs: lastMs, factId: last.factId };
      }
      for (const c of provisionalCommands(domain, { after: start })) if (!seen.has(c.factId)) { seen.add(c.factId); out.push(c); }
    }
    // Both lists start at sinceMs
    return out.filter(c => c.hidden !== true);
  };
  const accepted = (c: Command): boolean => c.parts.length > 0 && c.parts.every(p => p.outcome === ACCEPTED);
  const before = since();
  const mine = before.filter(authored);
  const factIds = [...new Set(mine.map(c => c.factId))].sort();
  const others = new Map(before.filter(c => !authored(c) && accepted(c)).map(c => [c.factId, c]));
  if (factIds.length === 0) return { by: subject, sinceMs, withdrawn: 0, factIds, topics: [] as string[], refused: [] };
  await app.withdraw(factIds);
  await app.sync();
  const refusedNow = since().filter(c => others.has(c.factId) && !accepted(c)).map(c => ({
    factId: c.factId, authorHex: c.authorHex, authorTimeMs: c.authorTimeMs ?? null,
    ...(c.credentialAccount ? { account: c.credentialAccount } : {}),
    topics: [...new Set(c.parts.map(p => p.topic))].sort(),
    reason: c.parts.find(p => p.outcome !== ACCEPTED)?.reason ?? null,
  }));
  return { by: subject, sinceMs, withdrawn: factIds.length, factIds,
    topics: [...new Set(mine.flatMap(c => c.parts.map(p => p.topic)))].sort(), refused: refusedNow };
}

// The rights the owner account's signed-in devices get (the owner grant: `grp:owners`'s role on the
// page, session/log-grants.ts), as the devices view words them: Administrator is the log's default, the owner role.
const GRANT_OF_ROLE: Readonly<Record<string, OwnerGrant>> = {
  owner: { reader: true, writer: true, administrator: true, publisher: true },
  admin: { reader: true, writer: true, administrator: true, publisher: true },
  writer: { reader: true, writer: true, administrator: false, publisher: false },
  reader: { reader: true, writer: false, administrator: false, publisher: false },
};
function ownerGrantRole(input: RoleInput): 'owner' | 'writer' | 'reader' | null {
  const grant = typeof input === 'string' ? GRANT_OF_ROLE[input === 'administrator' ? 'admin' : input] : input;
  if (!grant || typeof grant !== 'object') throw refused('ADMISSION_GRANT_INVALID', 'A grant is admin, writer or reader.');
  return grant.administrator ? 'owner' : grant.writer ? 'writer' : grant.reader !== false ? 'reader' : null;
}

// A passkey keyring is a reader member admitted under its scope (`keyring:<scope>` names them:
// account, page, recovery, home), with no account (contract/keyring.ts derives its keys from the
// passkey's per-page secret); an invite that carries keys has one of scope `invite:<inviteId>`
// (session/log-invite-keyring.ts) and the host's central access keyring is of scope `central`
// (session/log-central-access.ts). The devices view names an invite's keyrings `invite`.
const keyringScopeOf = (m: Pick<LogMember, 'keyringScope'> | undefined): string | null => (m?.keyringScope === undefined ? null : inviteOfKeyring(m.keyringScope) ? 'invite' : m.keyringScope);
const KEYRING_LABELS: Readonly<Record<string, string>> = { recovery: 'Recovery code', home: 'Personal Home', invite: 'Invite link', central: 'Central access (host)' };
const HEX64 = /^[0-9a-f]{64}$/u;
/** Whether a listed member (its `scopes`) is an invite's keyring. */
const invitedKeyring = (scopes: readonly string[]): boolean => scopes.some(s => s.startsWith('keyring:') && inviteOfKeyring(s.slice('keyring:'.length)) !== null);

/**
 * A copy of a keyring secret given as bytes or 64-hex (CLI and Worker RPC); the caller zeroes it.
 */
function secretBytes(secret: unknown): Uint8Array {
  if (secret instanceof Uint8Array) return Uint8Array.from(secret);
  if (typeof secret === 'string' && HEX64.test(secret)) return Uint8Array.from(secret.match(/../gu) ?? [], b => parseInt(b, 16));
  throw refused('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
}

/**
 * The keyring's log identity, derived from its secret and this page's log id.
 */
async function keyringIdentity(app: LogApplicationSession, secret: string | Uint8Array) {
  const bytes = secretBytes(secret);
  try { return deriveKeyring(bytes, app.logId); } finally { bytes.fill(0); }
}

/**
 * The keys this device lacks to read the page: the current epoch of each group it is entitled to, and
 * of a fact it stopped at. A group whose policy leaves this device out (an owner-only journal,
 * `agents: false` for an agent) is never sealed to it, and one with no epoch yet has no key to wait
 * for: neither keeps the device waiting.
 */
function lackedKeys(app: LogApplicationSession): { readonly group: string; readonly epoch: string }[] {
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups || groups.size === 0) return [];
  return [...app.status.missingKeys, ...[...groups]
    .filter(([group, g]) => Boolean(g.currentEpoch) && app.holdsGroup(group) && app.session.getGroupKey(group, g.currentEpoch)?.epoch !== g.currentEpoch)
    .map(([group, g]) => ({ group, epoch: g.currentEpoch }))];
}
const needsKeys = (app: LogApplicationSession): boolean => lackedKeys(app).length > 0;

/** Since when each page lacks a key. */
const lackingSince = new WeakMap<LogApplicationSession, number>();

/**
 * How long until the keys this device lacks are late: 0 now, null when it lacks none.
 */
function untilLate(app: LogApplicationSession, now: number): number | null {
  if (!needsKeys(app)) { lackingSince.delete(app); return null; }
  const since = lackingSince.get(app) ?? now;
  lackingSince.set(app, since);
  return Math.max(0, since + KEYS_LATE_MS - now);
}

function roleOf(value: RoleInput): string {
  // The CLI's approve flags: { writer } or { writer, administrator }; none means a reader
  if (value && typeof value === 'object') return value.administrator ? 'admin' : value.writer ? 'writer' : 'reader';
  const role = ROLES.get(value);
  if (!role) throw refused('ADMISSION_ROLE_INVALID', `Unknown role ${value}`);
  return role;
}

const fingerprintOf = (key: string): string => (key.slice(0, 16).match(/.{4}/gu) ?? []).join(' ');

/**
 * This person's recovery code: `none`; `set`; `used`: it let a device in, so they make the next one.
 */
function recoveryCodeOf(app: LogApplicationSession): 'none' | 'set' | 'used' {
  const codes = new Set(ownRecoveryCodes(app).map(m => m.principalHex));
  if (codes.size === 0) return 'none';
  for (const entry of app.session.authority?.entries().values() ?? []) if (codes.has(entry.by)) return 'used';
  return 'set';
}

/**
 * The admission state the devices view renders, from the log's members and invites.
 */
export async function admissionState(app: LogApplicationSession, { now = Date.now() }: { readonly now?: number } = {}) {
  const self = app.id;
  const member = app.isMember();
  const [members, invites] = await Promise.all([
    member ? app.members() : [],
    member && app.can('admit') ? app.invites() : [],
  ]);
  const administrator = app.can('admit');
  // Passkey unlock is for private pages (key groups) in trusting mode
  const privateLog = (app.session.authority?.latest().registers.groups.size ?? 0) > 0;
  // The trusted contacts' recovery keyring (session/log-recovery.ts): a reader with no account
  const contactsKeyring = app.guardians?.keyringHex ?? null;
  // A keyring this device is still enrolling (or whose enrollment failed) is listed as `settingUp`
  // and counts for nothing below: it is on only once the host holds its keys (log-member-keys.ts)
  const settingUp = keyringsSettingUp(app);
  const labelOf = (key: string): string => members.find(m => m.principalHex === key)?.displayName ?? anonymousLabel(key);
  const allKeyrings: KeyringEntry[] = members.filter(m => keyringScopeOf(m) !== null)
    .map(m => ({ principalId: m.principalHex, publicKey: m.principalHex, scope: keyringScopeOf(m), admits: m.role === 'owner' || m.role === 'admin', made: keyringOrigin(app, m, labelOf), ...(settingUp.has(m.principalHex) ? { settingUp: true as const } : {}) }));
  const keyrings = allKeyrings.filter(k => !k.settingUp);
  const late = member ? untilLate(app, now) : null, waitingForKeys = late !== null;
  // Approval mode (paranoid): signed-in devices wait as requests until an admitter lets them in
  const paranoid = app.admissionMode === 'approval';
  const requests = app.joinRequests?.() ?? [];
  // A removal is a settled revoke_device on the log's authority: the runtime wipes this
  // device's local data when it sees `removed` with `selfRemoved` (runtime/src/device.ts)
  const standing = app.status?.standing ?? null;
  const selfRemoved = !member && (app.session.authority?.latest().registers.revoked?.has(self) === true || standing?.removed === true);
  // Who lets devices in: administrators, and under a quorum its approvers
  const admits = administrator || member && approves(app);
  const ownAccount = members.find(m => m.principalHex === self)?.accountId ?? null;
  const waits = !member && (requests.some(r => r.principalHex === self) || standing?.waits === true);
  return {
    phase: member ? 'admitted' : selfRemoved ? 'removed' : waits ? 'waiting-approval' : 'waiting-admission',
    ...(selfRemoved ? { selfRemoved: true } : {}),
    /** While this device waits on a page where several approve: who has to confirm it still (`approvalNeeded`). */
    approval: waits ? approvalNeeded(app) : null,
    logId: app.logId,
    principalId: self,
    publicKey: self,
    /** What an approver compares with this device: the first 16 hex digits of its key, in fours. */
    fingerprint: fingerprintOf(self),
    subject: members.find(m => m.principalHex === self)?.accountId?.startsWith('agent:') ? 'agent' : 'device',
    administrator,
    canAdmit: app.can('admit'),
    /** Whether this device may ban guests and take back what somebody wrote (an owner's may). */
    canModerate: mayModerate(app),
    accountRole: VIEW_ROLE[members.find(m => m.principalHex === self)?.role ?? ''] ?? null,
    ownerGrant: GRANT_OF_ROLE[ownerGrantOf(registersOf(app))],
    paranoid,
    /** Who reads and writes without an invite (`admission.access`): private, read, write or write-anonymous. */
    access: accessOf(app),
    /** Whether the page's data is unencrypted, so it can be opened to everyone (else: publish a public copy). */
    canOpenAccess: publicDomains(app).length > 0,
    /** Who writes without joining, where and how much (`guestsOf`); null: nobody. */
    guests: guestsOf(app),
    /** Banned guest keys and accounts. */
    banned: [...app.banned()].sort(),
    /** Devices that took the page over by sign-in alone, before an earlier device confirmed them (`app.takenOver()`). */
    takenOver: typeof app.takenOver === 'function' ? app.takenOver().map(t => ({ device: t.device, atMs: t.atMs, out: [...t.out], canTakeBack: t.back !== null })) : [],
    /** For administrators: people removed from the page, who stay out until one lets them back in (`admission.letBackIn`). */
    removed: administrator ? removedAccounts(app).map(accountId => ({ accountId, throughHome: homeListsAccount(app, accountId), needsOwner: needsOwner(app, accountId), label: registersOf(app)?.displayNames.get(`acct:${accountId}`) ?? registersOf(app)?.displayNames.get(`account:${accountId}`) ?? null })) : [],
    members: members.map(m => ({
      principalId: m.principalHex,
      publicKey: m.principalHex,
      self: m.principalHex === self,
      subject: keyringScopeOf(m) || m.principalHex === contactsKeyring ? KEYRING_SUBJECT : m.accountId?.startsWith('agent:') ? 'agent' : 'device',
      // Keyrings by what they are; people by the name they chose, else anonymous (an alias of the key, never the account)
      label: m.principalHex === contactsKeyring ? 'Trusted contacts recovery' : isHomeVisit(app, m.principalHex) ? 'Home, removing a device' : KEYRING_LABELS[keyringScopeOf(m) ?? ''] ?? (keyringScopeOf(m) ? KEYRING_LABEL : m.displayName ?? anonymousLabel(m.principalHex)),
      accountId: m.accountId ?? null,
      // The name the member chose (`display_name`); null: anonymous (shown by its key's alias)
      displayName: m.displayName ?? null,
      role: VIEW_ROLE[m.role ?? ''] ?? null,
      // The devices view's administrators let devices in (the log's `admin` role); the owner also holds `admin`
      administrator: m.capabilities.includes('admit'),
      writer: m.capabilities.includes('write'),
      attested: m.accountId !== undefined,
      via: m.accountId !== undefined ? 'account' : 'grant',
      // Home, here for the length of removing a device; it leaves by itself
      ...(isHomeVisit(app, m.principalHex) ? { visiting: true } : {}),
      // The device that created the page's log (its genesis names it)
      ...(m.principalHex === app.genesis?.creator ? { creator: true } : {}),
      scopes: m.keyringScope !== undefined ? [`keyring:${m.keyringScope}`, ...m.capabilities] : m.capabilities,
      keyReady: m.wrapKey,
    })),
    invites: invites.map(i => ({
      inviteId: i.inviteId,
      role: VIEW_ROLE[i.role] ?? i.role,
      maxUses: i.maxUses,
      redemptions: i.uses,
      expiresAtMs: i.expiresAtMs,
      revoked: i.revoked,
      expired: i.expiresAtMs <= now,
      binding: { kind: i.maxUses === 1 ? 'open' : 'public', max: i.maxUses },
      /** The link opens the page keys with nobody else online (its keyring is a member). */
      carriesKeys: members.some(m => inviteOfKeyring(m.keyringScope) === i.inviteId),
    })),
    // Devices that signed in while the page requires approval, or that nothing on the page names
    pending: admits ? requests.map(r => { const accountRole = accountRoleOf(registersOf(app), r.accountId); return {
      principalId: r.principalHex,
      publicKey: r.principalHex,
      accountId: r.accountId,
      label: r.accountId,
      // A new device of this person's own
      own: r.accountId === ownAccount,
      // Where only the approvers together let it in: how far that is (null: an administrator alone does)
      approval: approvalNeeded(app, r.principalHex),
      // The name its join carried (null: it asked anonymously)
      displayName: r.displayName ?? null,
      // Paranoid mode holds every device back; a page that follows Home, accounts its list does not name
      reason: paranoid ? 'paranoid_mode' : 'not_on_home_list',
      requestedAtMs: r.requestedAtMs,
      // A known account adding a device joins with its account's role (approved, it holds what its
      // account is granted); the view asks to compare the fingerprint
      ...(accountRole !== null ? { accountRole: VIEW_ROLE[accountRole] ?? accountRole } : {}),
      // On a page that follows Home: an account Home lists joins with the role Home gives it
      ...(homeListsAccount(app, r.accountId) ? { throughHome: true } : {}),
      // The role it joins with when approved as is (null: nothing names its account; it needs one)
      role: VIEW_ROLE[r.role ?? accountRole ?? ''] ?? r.role ?? null,
      fingerprint: fingerprintOf(r.principalHex),
    }; }) : [],
    /** Agents waiting to be let into a private area of the page, and those declined (`groups.asks` lists them). */
    agentAsks: agentAskCounts(app),
    notices: [] as AdmissionNotice[],
    /** For administrators: members whose membership of an organization the page names has ended (`admission.removeDeparted`). */
    departures: [] as (Departure & { readonly label: string; readonly can: ViewRole | null; readonly named: boolean })[],
    keyrings: allKeyrings,
    /**
     * A recovery code (a keyring `keyring:recovery`) opens this page on a device of the owner's
     * account: Home's, or that of a page asking for approval of each device. A waiting device learns
     * it only where the code is its person's (`codeForWaiting`).
     */
    homeRecoveryEnabled: member ? keyrings.some(k => k.scope === 'recovery') : codeForWaiting(app),
    /** For administrators of a page that asks for approval of each device: their own recovery code (`admission.recoveryCode.set`). */
    recoveryCode: paranoid && administrator ? recoveryCodeOf(app) : null,
    /** Several people approve a change of access here (a quorum): a recovery code is its person's confirmation, the others confirm too. */
    severalApprove: Boolean(registersOf(app)?.quorum),
    /** This device is an owner's: only an owner makes a recovery code. */
    owner: app.can('admin'),
    /**
     * Trusted contacts (guardian recovery, session/log-recovery.ts): how many must help, the wait,
     * and pending requests with their match codes, so any live device of the account can cancel one
     * (null: none set). A device that lost access sees it too, and its own request (`self`).
     */
    recovery: app.guardians ? {
      threshold: app.guardians.threshold, contacts: app.guardians.guardians.length, delayMs: app.guardians.delayMs,
      requests: app.recoveryRequests().map(r => ({ publicKey: r.principalHex, label: r.label ?? null, requestedAtMs: r.requestedAtMs,
        readyAtMs: r.readyAtMs, shares: r.shares, threshold: r.threshold, self: r.principalHex === self })),
    } : null,
    /** The page is linked to the owner's Personal Home: Home can open it on a device of the account. */
    homeSharing: keyrings.some(k => k.scope === 'home'),
    /** The host keeps a key for this page (central access): it seals the keys to new devices of signed-in accounts. */
    centralAccess: keyrings.some(k => k.scope === 'central'),
    /** An administrator may link this private page to the owner's Home (not in paranoid mode: no keyrings there). */
    canConnectHome: privateLog && administrator && !paranoid,
    /** This device lacks a key it needs to read the page. */
    waitingForKeys,
    /**
     * It has never held a key of any group it is in (a device just let in, not one waiting for the
     * next epoch after a key change): nothing opens here until one arrives.
     */
    holdsNoKey: waitingForKeys && [...(app.session.authority?.latest().registers.groups ?? new Map())]
      .filter(([group]) => app.holdsGroup(group))
      .every(([group, g]) => [...g.epochs.keys()].every(epoch => app.session.getGroupKey(group, epoch) === null)),
    /** It has for a while (`KEYS_LATE_MS`): only then is it worth telling a person. */
    keysLate: late === 0,
    /**
     * This member waits for keys only a member can share: the host keeps no key for the page (central
     * access off), and no passkey or Home of this device's opens it. Its own writes are saved on this
     * device (`savedWrites`, kept across reloads) and go out once a member online shares the keys.
     */
    keysNeedMember: waitingForKeys && !keyrings.some(k => k.scope !== 'recovery' && k.scope !== 'invite'),
    savedWrites: waitingForKeys ? (app.status.pendingOperations ?? 0) : 0,
    /** Where reading stopped for want of a key: each domain and the group epoch it waits for. */
    awaitingKeys: [...(app.session.awaitingKeys ?? new Map())].map(([domain, k]) => ({ domain, group: k.group.slice(0, 12), epoch: k.epoch })),
    /** Each key group's current epoch and the epochs this device holds a key for. */
    keyEpochs: [...(app.session.authority?.latest().registers.groups ?? new Map())].map(([group, g]) => ({
      group: group.slice(0, 12), current: g.currentEpoch,
      held: [...g.epochs.keys()].filter(e => app.session.getGroupKey(group, e) !== null),
    })),
    // Paranoid mode has no passkey keyrings: every key holder was approved by an administrator
    keyringEnroll: privateLog && administrator && !paranoid,
    keyringUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope !== 'recovery' && k.scope !== 'invite' && k.scope !== 'central'),
    passkeyUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope === 'account' || k.scope === 'page'),
    /** This member waits for keys and the page is linked to the owner's Home: Home opens it now (session/home-link.ts). */
    homeUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope === 'home'),
    error: app.status.syncError,
  };
}

/**
 * The `LogOwnerExtensions` a page Worker serves beside its log application session.
 * `onJoined` runs after this device redeemed an invite (the Worker binds topics then, when it may).
 * `inviteSignIn` is the sign-in it redeems one with, so that the person's other devices get in too.
 * `invitesAt`: where the service takes invitations (`PageLogInfo`). `store` is this device's own,
 * where it keeps which devices the person has seen (without one there are no `own-device` notices);
 * `home`: this is the person's Home; `ownDevicesAfterMs`: how long after the opening it looks for
 * them. `refresh` asks the host again what it offers this page, and acts on it (openLogPage's `refreshRoles`).
 */
export function admissionExtensions(
  app: LogApplicationSession,
  { onJoined = async () => {}, inviteEmail = null, invitesAt = null, inviteSignIn = async () => null, departures: fetchDepartures = null, joinName = async () => undefined, groups = null, self = undefined, refresh = null, store = null, home = false, ownDevicesAfterMs = OWN_DEVICES_AFTER_MS }: {
    onJoined?: () => Promise<unknown>;
    inviteEmail?: InviteEmail | null;
    invitesAt?: string | null;
    inviteSignIn?: OpenedLogPage['inviteSignIn'];
    departures?: FetchDepartures | null;
    joinName?: () => Promise<string | undefined>;
    groups?: DeclaredGroups;
    self?: string | null;
    refresh?: (() => Promise<unknown>) | null;
    store?: Pick<BytesStore, 'get' | 'put'> | null;
    home?: boolean;
    ownDevicesAfterMs?: number;
  } = {},
) {
  // Devices that join while this owner runs are announced ("New device signed in")
  let known: Set<string> | null = null, atOpening: ReadonlySet<string> = new Set();
  const notices: AdmissionNotice[] = [];
  // Whose membership of an organization ended: the host knows, the log does not. Asked once this
  // device administers a page with members an organization let in, on a refresh, and before a removal
  let departed: readonly Departure[] = [];
  let asked = false;
  const pushes = new Set<() => void>();
  const askDepartures = async (): Promise<void> => {
    if (!fetchDepartures) return;
    asked = true;
    departed = (await fetchDepartures()).departures;
    for (const push of pushes) push();
  };
  // Devices of the person's own account that joined while this one was away (log-arrivals.ts)
  const seen = store ? seenDevices(app, { store, home }) : null;
  const ownDevices = async (members: readonly { readonly publicKey: string; readonly self: boolean; readonly subject: string; readonly accountId: string | null; readonly label: string }[]): Promise<AdmissionNotice[]> => {
    const account = members.find(m => m.self)?.accountId ?? null;
    if (!seen || account === null || account.startsWith('agent:')) return [];
    const own = members.filter(m => m.subject === 'device' && m.accountId === account && !m.self);
    const { news, first } = await seen.unseen(own.map(m => m.publicKey), atOpening);
    if (!news.length && !first.length) return [];
    const arrivals = arrivalsOf(app, new Set([...news, ...first]));
    const describe = (publicKey: string): OwnDevice => {
      const { way = null, by, atMs = null } = arrivals.get(publicKey) ?? {}, helper = by && members.find(m => m.publicKey === by)?.label;
      return { publicKey, label: own.find(m => m.publicKey === publicKey)?.label ?? '', way, atMs, ...(by ? { by } : {}), ...(helper ? { byLabel: helper } : {}) };
    };
    return [
      ...(first.length ? [{ id: 'own-devices', kind: 'own-devices' as const, subject: 'device' as const, devices: first.map(describe) }] : []),
      ...news.map(key => ({ id: `own-device:${key}`, kind: 'own-device' as const, subject: 'device' as const, devices: [describe(key)] })),
    ];
  };
  // What a person waits for goes first: the state never waits for this look, which comes a moment after
  // the page opened. Its result follows as news, and so does that of a change that can alter it
  let own: readonly AdmissionNotice[] = [];
  let latest: Parameters<typeof ownDevices>[0] = [], looked = '', looking: Promise<void> | null = null, look = (): void => {};
  const settled = new Promise<void>(resolve => {
    look = resolve;
    (setTimeout(resolve, ownDevicesAfterMs) as unknown as { unref?: () => void }).unref?.();
  });
  const lookForOwnDevices = async (members: typeof latest): Promise<void> => {
    if (!seen) return;
    latest = members;
    await (looking ??= settled.then(async () => {
      while (!app.signal?.aborted) {
        const basis = JSON.stringify([app.session.authority?.version, seen.confirmed(), latest.map(m => [m.publicKey.slice(-16), m.label])]);
        if (basis === looked) return;
        const found = await ownDevices(latest);
        looked = basis;
        if (JSON.stringify(found) === JSON.stringify(own)) continue;
        own = found;
        for (const push of pushes) push();
      }
    }).catch(() => {}).finally(() => { looking = null; })); // this device's store did not answer: the next change looks again
  };
  const orgMembers = (): boolean => fetchDepartures !== null && app.can('admit') && [...registersOf(app)?.joinGroups.values() ?? []].some(of => of.length > 0);
  const orgState = (value: AdmissionState) => {
    if (!value.administrator || !orgMembers()) return value.departures;
    if (!asked) void askDepartures().catch(() => {}); // Offline: the next refresh or open asks again
    return departed.flatMap(d => {
      const devices = value.members.filter(m => m.accountId === d.accountId);
      // An owner of the page stays one, whatever organization it leaves
      const ownRole = accountRoleOf(registersOf(app), d.accountId);
      return devices.length === 0 || devices.some(m => m.self) || ownRole === 'owner' ? []
        : [{ ...d, named: ownRole !== null, label: devices.find(m => m.displayName)?.displayName ?? devices[0]?.label ?? d.accountId, can: ([null, 'reader', 'writer', 'administrator'] as const)[d.holds] ?? null }];
    });
  };
  const state = async (): Promise<AdmissionState> => {
    const read = await admissionState(app), value = { ...read, departures: orgState(read) };
    const keys = new Set(value.members.map(m => m.publicKey));
    // The first list this device reads as a member is the baseline: only later joins are news
    if (value.phase !== 'admitted') return { ...value, notices: [] };
    if (known === null) known = atOpening = keys;
    else {
      for (const m of value.members) {
        // An invite's keyring comes with the invite the owner just made: no news
        if (known.has(m.publicKey) || m.self || invitedKeyring(m.scopes)) continue;
        // Home's link, the recovery code and the host's key have their own places
        if (m.scopes?.some(scope => ['keyring:home', 'keyring:recovery', 'keyring:central'].includes(scope))) continue;
        // A passkey keyring is not a device: its notice says passkey unlock was set up
        notices.push(m.subject === KEYRING_SUBJECT
          ? { id: `passkey-added:${m.publicKey}`, kind: 'passkey-added', subject: m.subject, label: m.label, publicKey: m.publicKey }
          : { id: `new-device:${m.publicKey}`, kind: 'new-device', subject: m.subject, label: m.label, publicKey: m.publicKey });
        if (notices.length > 20) notices.shift();
      }
      known = keys;
    }
    void lookForOwnDevices(value.members);
    const named = new Set(own.flatMap(n => ('devices' in n ? n.devices.map(d => d.publicKey) : [])));
    return { ...value, notices: [...own, ...notices.filter(n => !('publicKey' in n && named.has(n.publicKey)))] };
  };
  /**
   * Give the page a recovery code: its keyring as an owner, with every key. Answers the keyring's
   * public key; `proposed` where several people approve, until the others confirmed it.
   */
  async function enrollRecoveryCode(secret: string | Uint8Array) {
    if (!app.can('admin')) throw refused('RECOVERY_CODE_OWNER', 'An owner of the page makes its recovery code: whoever has the code is an owner too.');
    const keyring = await keyringIdentity(app, secret);
    try {
      return await settingUpKeyring(app, keyring.id, async () => {
        const enroll = () => app.enrollKeyring(keyring, { scope: 'recovery', role: 'owner', hostHeld: false }), made = await governed(app, enroll);
        if (made.applied === false && !made.proposed.applied) return { keyring: keyring.id, proposed: made.proposed };
        // A proposal that was enough by itself admitted the keyring; its keys follow
        if (made.applied === false) await enroll();
        return { keyring: keyring.id };
      });
    } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
  }
  const methods = {
    'admission.state': state,
    'admission.refresh': async () => {
      await app.sync().catch(() => {});
      if (orgMembers()) await askDepartures().catch(() => {});
      return state();
    },
    /** Take the page back from a device that took it over by sign-in alone (`app.takeBack()`). */
    'admission.takeOverBack': async () => { await app.takeBack(); return state(); },
    /** Confirm a device as its person's (`app.confirmDevice`), ending any pending takeover or sign-in cap. */
    'admission.confirmDevice': async (principalHex?: string, options: Parameters<LogApplicationSession['confirmDevice']>[1] = {}) => {
      const result = await app.confirmDevice(principalHex, options);
      return { ...result, state: await state() };
    },
    /** Followed-release notices this device has not shown yet (`app.releaseNotices()`): withdrawn, refused, or waiting for an administrator. */
    'releases.notices': async () => (typeof app.releaseNotices === 'function' ? [...await app.releaseNotices()] : []),
    /**
     * The person says that these devices of their account are theirs (an `own-device` notice). One that only signed in can do no more than
     * write until a confirmed device of the same person says so on the log: this one does, if it is one. Then it names them no more.
     */
    'admission.confirmDevices': async (devices: readonly string[]) => {
      const members = new Set(app.members().map(m => m.principalHex));
      const theirs = devices.map(key => principalOfSubject(deviceSubjectOf(key))).filter(id => members.has(id));
      const theirKeys = new Set<string>(theirs);
      const regs = registersOf(app), own = regs?.accounts.get(app.id);
      if (regs && own !== undefined && regs.settledJoins.get(app.id) !== false) {
        for (const id of theirs) if (regs.settledJoins.get(id) === false && regs.accounts.get(id) === own) await app.confirmDevice(id);
      }
      await seen?.confirm(theirs);
      // One that came while the page was open has a notice of that too
      for (let i = notices.length - 1; i >= 0; i -= 1) { const n = notices[i]; if (n && 'publicKey' in n && theirKeys.has(n.publicKey)) notices.splice(i, 1); }
      look();
      await looking;
      looked = '';
      await lookForOwnDevices((await admissionState(app)).members);
      return state();
    },
    /** The host's key to this page was just turned on or off: act on it now, not at the next opening. */
    'admission.hostKey': async () => { await refresh?.(); return state(); },
    'admission.invite': async ({ role, expiresInMs = 7 * 86_400_000, binding = { kind: 'open' } }: { role?: RoleInput; expiresInMs?: number; binding?: InviteBinding } = {}) => {
      const email = binding.kind === 'email' ? String(binding.email ?? '').trim().toLowerCase() : null;
      if (email !== null && !/^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/u.test(email)) throw refused('ADMISSION_EMAIL_INVALID', 'Enter the invitee\'s email address');
      if (email !== null && !inviteEmail) throw refused('ADMISSION_EMAIL_UNAVAILABLE', 'This page cannot bind invites to an email address');
      const { max = 0 } = binding, maxUses = binding.kind === 'public' ? (Number.isSafeInteger(max) && max > 0 ? max : 1000) : 1;
      const invite = await app.createInvite({ role: roleOf(role ?? 'writer'), maxUses, expiresAtMs: Date.now() + expiresInMs }).catch(error => {
        // An invite is a secret its maker hands out, so it cannot wait for others' approval
        if (isQuorumRequired(error)) throw refused('ADMISSION_INVITE_QUORUM', 'Several people approve a new administrator here. Invite them as a writer first; making them an administrator then waits for the approvers.');
        throw error;
      });
      const fragment = `invite=${invite.token}`;
      // An email invite opens through the service's invite route, which checks the signed-in address
      // (the host keeps the binding; the log keeps role, uses and expiry). Withdraw it if binding fails.
      // So does any other to a page that isn't open to everybody: without an account the host shows nobody that page
      let link: string | null = invitesAt && accessOf(app) === 'private' ? `${invitesAt}${invite.inviteId}#${fragment}` : null;
      if (email !== null && inviteEmail) {
        try { link = `${(await inviteEmail({ inviteId: invite.inviteId, email })).link}#${fragment}`; } catch (error) {
          await app.revokeInvite(invite.inviteId).catch(() => {});
          throw error;
        }
      }
      // On a private page the link carries the page keys when this device holds them
      const carriesKeys = await attachInviteKeys(app, invite).catch(() => false);
      return {
        inviteId: invite.inviteId, role: VIEW_ROLE[invite.role] ?? invite.role, maxUses: invite.maxUses, expiresAtMs: invite.expiresAtMs, fragment, carriesKeys,
        binding: email !== null ? { kind: 'email', email } : binding.kind === 'public' ? { kind: 'public', max: maxUses } : { kind: 'open' },
        ...(link ? { link } : {}),
      };
    },
    // Withdrawing an invite retires its keyring too (rotating the page keys)
    'admission.revokeInvite': async (inviteId: string) => {
      await app.revokeInvite(inviteId);
      await retireRevokedInvite(app, inviteId);
      return state();
    },
    'admission.redeem': async (fragment: string) => {
      const match = INVITE_FRAGMENT.exec(String(fragment ?? ''));
      const inviteToken = match?.[1];
      if (!inviteToken) throw refused('ADMISSION_INVITE_MALFORMED', 'This invite link is not valid');
      // An invitation let this device in, and the log does not know yet whose it is
      const unnamed = () => {
        const regs = registersOf(app);
        return app.isMember() && regs !== null && !regs.accounts.has(app.id) && [...regs.invites.values()].some(i => i.redeemers.includes(app.id) || i.redeemers.includes(`pid:${app.id}`));
      };
      if (!app.isMember() || unnamed()) {
        const signedIn = await inviteSignIn(), joining = !app.isMember();
        // One entry takes both only where signing in gives people a role; on a page that follows a
        // Home it gives none, so there the device is let in first and says whose it is after that
        const together = app.admissionMode === 'approval' || signedInRoleOf(registersOf(app)) !== null;
        if (joining) {
          // The join carries the name chosen on the invite screen (`name.choose` first), or none
          const displayName = await joinName();
          await app.join({ inviteToken, ...(together ? signedIn : {}), ...(displayName !== undefined ? { displayName } : {}) });
        }
        if (signedIn && unnamed()) await app.join(signedIn);
        // An administrator's own device can do that at once; if it fails, the next open does it
        await nameInvitedAccounts(app).catch(() => []);
        if (joining) await onJoined();
      }
      // A link that carries the page keys opens them now, with nobody else online
      if (needsKeys(app)) {
        const gained = await openWithInvite(app, inviteToken).catch(() => 0);
        if (gained > 0) await app.caughtUp();
      }
      return state();
    },
    // A device waiting for approval joins with `role`, or `'inherit'` (`{ inherit: true }`): it holds
    // what its account's sources give it, now and later. With no role chosen, a device of an account
    // Home's list names inherits on a page that follows Home (its role keeps following the list),
    // and any other request joins with the role it names (its invite's or account's), else writer.
    // A device that did not ask joins with `role` (writer by default).
    // `accountId`: whose device it is, for one that did not ask to join (a request names its own)
    'admission.approve': async (publicKey: string, role: RoleInput | null | undefined = undefined, { accountId }: { accountId?: string } = {}) => {
      const id = principalOfSubject(deviceSubjectOf(publicKey));
      const flagless = role === undefined || role === null || (role && typeof role === 'object' && Object.keys(role).length === 0);
      const inherit = role === 'inherit' || (role && typeof role === 'object' && role.inherit === true);
      const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === id);
      if (request && accountId !== undefined) throw refused('ADMISSION_ACCOUNT_REQUEST', 'This device asked to join by itself, and its request says whose it is. Approve it without an account.');
      await letDeviceBackIn(app, id);
      if (request && (flagless || inherit)) {
        const together = () => app.approvalByProposal(id) !== null;
        if (!together()) {
          try { await app.approveJoin(id, inherit ? 'inherit' : approvalRole(app, request)); return await state(); }
          catch (error) { await app.sync(); if (!together()) throw error; } // The page asks several approvers since
        }
        if (await confirmDevice(app, id, thisDevice(app))) return state();
        return { proposed: { proposalId: approvalNeeded(app, id)?.proposalId ?? null, applied: false }, state: await state() };
      }
      if (request) await app.approveJoin(id, roleOf(role as RoleInput));
      else if (inherit) throw refused('ADMISSION_INHERIT_REQUEST', 'Only a signed-in device that asked to join can inherit its account\'s role; choose a role.');
      else await app.admitMember({ principalHex: id, role: flagless ? 'writer' : roleOf(role), ...(accountId === undefined ? {} : { accountId }) });
      return state();
    },
    // Removing a device that only asked to join declines its request; somebody's last device removes the person
    'admission.remove': async (publicKey: string) => {
      const id = principalOfSubject(deviceSubjectOf(publicKey));
      if (!app.isMember(id) && (app.joinRequests?.() ?? []).some(r => r.principalHex === id)) await app.declineJoin(id);
      else await removeDevice(app, id, self);
      return { removed: true, state: await state() };
    },
    /**
     * Paranoid mode: every signed-in device waits for an administrator's approval. Turning it on
     * removes passkey keyrings (rotating the keys); turning it off needs an owner's device.
     */
    'admission.paranoid': async (on: boolean | null | undefined, { recoveryCode = null }: { recoveryCode?: string | Uint8Array | null } = {}) => {
      if (on === undefined || on === null) return { paranoid: app.admissionMode === 'approval' };
      if (typeof on !== 'boolean') throw refused('PARANOID_INPUT_INVALID', 'Paranoid mode takes on or off.');
      // The code first: approval is never on while the person believes they have a code that is not there yet
      const code = on && recoveryCode !== null ? await enrollRecoveryCode(recoveryCode) : null;
      // One fact, so approvers under a quorum confirm it as one change. Hardened admission trusts no
      // host: the owner's own account waits for approval too
      const mode: 'approval' | 'attested' = on ? 'approval' : 'attested';
      const scope: 'every' | 'unnamed' = on ? 'every' : 'unnamed';
      const changed = await governed(app, () => submitAssertions(app, [
        ...(app.admissionMode !== mode ? [{ relation: 'admission_mode' as const, mode }] : []),
        ...(app.approvalScope !== scope ? [{ relation: 'approval_scope' as const, scope }] : []),
      ]));
      if (changed.applied === false && !changed.proposed.applied) return { proposed: changed.proposed, state: await state() };
      // What opens the page without an approval goes: the host's key, Home's, passkeys and invite
      // links, and an earlier recovery code (Home's may have been stored with the host). The code
      // just made and the trusted contacts' keyring stay: only the person, or their contacts, hold those.
      // An administrator who is no owner cannot remove an owner's code either
      if (on) for (const m of app.keyrings()) if (m.principalHex !== code?.keyring && (app.can('admin') || !m.capabilities.includes('admin'))) await governed(app, () => takeKeyringBack(app, m.principalHex));
      return { paranoid: on, state: await state() };
    },
    /**
     * Who reads and writes the page without an invite, changeable over the page's life (grants on
     * the log: the role anyone holds, `openRole`, and the role a signed-in stranger joins with,
     * `signedInRole`; `ACCESS_LEVELS`):
     * - `private`: members and invited accounts only;
     * - `read`: anyone reads without signing in; a signed-in stranger joins as a reader;
     * - `write`: anyone reads; any signed-in account writes (the open-write default);
     * - `write-anonymous`: anyone reads and writes without signing in.
     * Members, the owner grant and on-log invites keep the roles they name. A private log (its
     * data encrypted) cannot be opened to everyone: publish a public copy of it instead.
     */
    'admission.access': async (input: AccessLevel | null | undefined = undefined) => {
      const current = () => accessOf(app);
      const roles = () => ({ openRole: app.openRole, signedInRole: signedInRoleOf(registersOf(app)) });
      if (input === undefined || input === null) return { access: current(), ...roles() };
      await setAccess(app, input, { groups });
      return { access: current(), ...roles(), guests: guestsOf(app), state: await state() };
    },
    /** Where guests write and how much (`setGuestScope`): `{ topics?, limits? }`; no input reads it. */
    'admission.guests': async (input?: GuestScopeInput | null) => {
      if (input === undefined || input === null) return { guests: guestsOf(app) };
      if (typeof input !== 'object' || Array.isArray(input)) throw refused('GUESTS_INPUT_INVALID', 'Guests take { topics, limits }.');
      return { guests: await setGuestScope(app, input), state: await state() };
    },
    /**
     * How much settled history the page's log service keeps: `all`, or `auto` (the default: old
     * facts a checkpoint covers may lose their bodies once the page is large; readers start from
     * checkpoints). `{ keep, minAgeDays?, minEntries? }` sets it; no input reads it. A Paranoid page
     * keeps everything.
     */
    'admission.history': async (input?: 'all' | 'auto' | { readonly keep?: 'all' | 'auto'; readonly minAgeDays?: number; readonly minEntries?: number } | null) => {
      const read = () => { const r = app.historyRetention(); return { keep: r.keep, minAgeDays: r.minAgeMs / 86_400_000, minEntries: r.minEntries }; };
      if (input === undefined || input === null) return { history: read() };
      const { keep, minAgeDays, minEntries } = typeof input === 'string' ? { keep: input } : input;
      if (keep !== 'all' && keep !== 'auto') throw refused('HISTORY_INPUT_INVALID', 'History keeps all or auto.');

      if (minAgeDays !== undefined && (!Number.isInteger(minAgeDays) || minAgeDays < 1 || minAgeDays > 3650)) throw refused('HISTORY_INPUT_INVALID', 'minAgeDays is 1 to 3650.');
      if (minEntries !== undefined && (!Number.isInteger(minEntries) || minEntries < 1000)) throw refused('HISTORY_INPUT_INVALID', 'minEntries is at least 1000.');
      await app.setHistoryRetention(keep === 'all' ? { keep } : { keep, ...(minAgeDays !== undefined ? { minAgeMs: minAgeDays * 86_400_000 } : {}), ...(minEntries !== undefined ? { minEntries } : {}) });
      return { history: read(), state: await state() };
    },
    /**
     * Ban a guest key (its hex) or an account (`account:<id>`) from writing as a guest and from
     * joining, or lift it (`{ subject, banned: false }`); no input lists the bans. With `withAccount`
     * a key's ban takes along, in the same fact, the account its guest writes signed in under, if
     * this device has seen one; lifting a key's ban lifts the accounts banned with it. `accounts`
     * answers which those were.
     */
    'admission.ban': async (input?: string | { readonly subject?: string; readonly banned?: boolean; readonly withAccount?: boolean } | null) => {
      if (input === undefined || input === null) return { banned: [...app.banned()].sort() };
      const { subject, banned = true, withAccount = false } = typeof input === 'string' ? { subject: input } : input;
      if (typeof subject !== 'string' || subject.length === 0) throw refused('BAN_INPUT_INVALID', 'A ban names a key (hex) or an account (account:<id>).');
      const target = subject.startsWith('account:') ? `acct:${subject.slice('account:'.length)}` : subject;
      const lift = banned === false;
      if (!lift) requireOutranks(app, target);
      const device = target.startsWith('pid:') ? target : /^[0-9a-f]{64,}$/u.test(target) ? deviceSubjectOf(target) : null;
      let accounts: string[] = [];
      if (device !== null && lift) accounts = await bannedWith(app, device);
      else if (device !== null && withAccount) {
        const signedIn = app.session.signedInGuest(principalOfSubject(device));
        if (signedIn) accounts = [signedIn.account];
      }
      if (device === null || accounts.length === 0) await app.ban(target, !lift);
      else {
        if (!lift) for (const account of accounts) requireOutranks(app, `acct:${account}`);
        await submitAssertions(app, [device, ...accounts.map(account => `acct:${account}`)].map(each => ({ relation: 'ban' as const, subject: each, banned: !lift })));
        await app.sync().catch(() => {}); // As `app.ban`: else the next sync hands it in
      }
      return { banned: [...app.banned()].sort(), accounts, state: await state() };
    },
    /**
     * Withdraw facts by id, every final fact of an author (`{ by }`), or what an author did since a
     * time (`{ by, sinceMs }`, final and provisional, `withdrawSince`): they never happened. Every
     * device folds the page again without them, the administrator's device publishes a checkpoint
     * without them, and the service deletes their content.
     */
    'admission.withdraw': async (input?: readonly string[] | { readonly factIds?: readonly string[]; readonly by?: string; readonly sinceMs?: number } | null) => {
      const named = input && typeof input === 'object' && !Array.isArray(input) ? input as { readonly factIds?: readonly string[]; readonly by?: string; readonly sinceMs?: number } : null;
      // { by, sinceMs }: what that author did since then, final or provisional (withdrawSince)
      if (typeof named?.by === 'string' && named.sinceMs !== undefined) {
        return { ...(await withdrawSince(app, named)), state: await state() };
      }
      // { by: '<key hex>' | 'account:<id>' }: every settled fact of that author this device holds
      if (typeof named?.by === 'string') {
        const by = named.by.trim();
        if (!by.startsWith('account:') && !/^[0-9a-f]{64,}$/u.test(by)) throw refused('WITHDRAW_INPUT_INVALID', 'Withdraw by a key (hex) or account:<id>.');
        const target = by.startsWith('account:') ? `acct:${by.slice('account:'.length)}` : by;
        const ids = await app.withdrawBy(target);
        return { withdrawn: ids.length, factIds: ids, state: await state() };
      }
      const ids = Array.isArray(input) ? (input as readonly string[]) : named?.factIds;
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'string' && HEX64.test(id))) {
        throw refused('WITHDRAW_INPUT_INVALID', 'Withdraw names fact ids (64 hex).');
      }
      await app.withdraw(ids);
      return { withdrawn: ids.length, state: await state() };
    },
    /** What a keyring (a recovery code) let in, which leaves with it, and the invitations and roles given through it, which stay (`admission.takeBack`). */
    'admission.throughKeyring': async (publicKey: string) => {
      if (typeof publicKey !== 'string' || !/^[0-9a-f]{64,}$/u.test(publicKey)) throw refused('KEYRING_INPUT_INVALID', 'Name a keyring by its key.');
      return throughKeyring(app, publicKey);
    },
    /** Take back invitations and roles, as `admission.throughKeyring` lists them. */
    'admission.takeBack': async ({ invites = [], grants = [] }: { readonly invites?: readonly MadeInvite[]; readonly grants?: readonly MadeGrant[] }) => {
      const gone = await takeBackInvites(app, invites), roles = grants.length ? await takeBackGrants(app, grants) : null;
      return { ...(gone < invites.length || roles?.applied === false ? { proposed: true } : {}), state: await state() };
    },
    /** The rights the owner account's signed-in devices get: admin (default), writer or reader. */
    'admission.ownerGrant': async (input?: RoleInput | null) => {
      if (input === undefined || input === null) return { ownerGrant: GRANT_OF_ROLE[ownerGrantOf(registersOf(app))] };
      const role = ownerGrantRole(input);
      if (!role) throw refused('ADMISSION_GRANT_INVALID', 'A grant is admin, writer or reader.');
      if (ownerGrantOf(registersOf(app)) !== role) await setOwnerGrant(app, role);
      return { ownerGrant: GRANT_OF_ROLE[role], state: await state() };
    },
    /** Let a removed person back in, with a role by name (`writer` unless `role` says otherwise). */
    'admission.letBackIn': async (accountId: string, role: RoleInput | null | undefined = undefined) => {
      if (!removedAccounts(app).includes(accountId)) throw refused('ACCOUNT_NOT_REMOVED', 'Nobody removed this person from the page.');
      await letBackIn(app, accountId, roleOf(role ?? 'writer'));
      return state();
    },
    /** The others that are here and what they may do, whether they have an account here or not; giving one of them another role; and removing them. */
    'admission.people': () => otherPeople(app, self).map(({ role, ...who }) => ({ ...who, role: VIEW_ROLE[role] ?? 'writer' })),
    'admission.setRole': async (who: string, role: RoleInput) => { const { unconfirmed } = await setPersonRole(app, who, roleOf(role), self); return { ...await state(), unconfirmed }; },
    'admission.removePerson': async (who: string) => { await removePerson(app, who, self); return state(); },
    /** Remove a person: every device of the account, which stays out until `admission.letBackIn` (session/log-removal.ts). */
    'admission.removeAccount': async (accountId: string) => {
      await removeAccount(app, accountId, self);
      return state();
    },
    /**
     * Remove every device of an account whose membership of an organization ended (`state.departures`),
     * as `admission.removeAccount` does. The host is asked again first: without its answer, or when the
     * membership is back, nothing is removed.
     */
    'admission.removeDeparted': async (accountId: string) => {
      try { await askDepartures(); } catch (error) {
        throw Object.assign(refused('DEPARTURE_UNCONFIRMED', 'The host could not confirm that this membership ended, so nobody was removed. Try again.'), { cause: error });
      }
      if (!departed.some(d => d.accountId === accountId)) throw refused('DEPARTURE_OVER', 'This membership is valid again, so nobody was removed.');
      await removeAccount(app, accountId, self);
      return state();
    },
    'admission.keyring.status': async () => {
      const value = await state();
      return { keyrings: value.keyrings, enroll: value.keyringEnroll, unlock: value.keyringUnlock };
    },
    /**
     * Register a passkey keyring (administrators): derive its keys from the passkey's per-page secret,
     * admit it as a reader (Home's as an owner) and seal it every epoch's key. Later rotations seal to
     * it like to any member. Running it again is safe and repairs a set-up that stopped part way:
     * Chronolog's `enrollKeyring` stores the wrap key or lockboxes the host lacks (`repaired: true`),
     * answers only once the host holds them all, and refuses a slot holding something else.
     */
    'admission.keyring.enroll': async (secret: string | Uint8Array, { scope }: { scope?: string } = {}) => {
      const which = keyringScope(scope);
      const keyring = await keyringIdentity(app, secret);
      try {
        const existing = app.members().find(m => m.principalHex === keyring.id);
        if (existing && existing.keyringScope !== which) throw refused('KEYRING_SCOPE_MISMATCH', 'This passkey is already set up for this page with another scope.');
        if (!existing && !(await state()).keyringEnroll) throw refused('KEYRING_ENROLL_UNAVAILABLE', 'Only an administrator of a private page sets up passkey unlock.');
        // Home's keyring is one of the page's owners: Home manages the page's access through it
        const { created, repaired } = await settingUpKeyring(app, keyring.id,
          () => app.enrollKeyring(keyring, { scope: which, hostHeld: false, ...(which === 'home' ? { role: 'owner' } : {}) }));
        return { keyring: keyring.id, scope: which, created, repaired };
      } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
    },
    /**
     * Open the page on this device with a passkey: rebuild the keyring's keys, open the page keys
     * sealed to it (each checked against the log) and keep copies sealed to this device.
     */
    'admission.keyring.unlock': async (secret: string | Uint8Array) => {
      const keyring = await keyringIdentity(app, secret);
      try {
        const scope = keyringScopeOf(app.members().find(m => m.principalHex === keyring.id));
        if (!scope) throw refused('KEYRING_NO_MATCH', 'This passkey does not unlock this page. Use the passkey you set up for it, or wait for your agent or another device.');
        if (scope === 'recovery') throw refused('KEYRING_RECOVERY_FLOW_REQUIRED', 'Use Home recovery to restore this browser.');
        if (!app.isMember()) throw refused('KEYRING_NOT_MEMBER', 'Sign in on this device first: passkey unlock opens the page keys for a device of your account.');
        const gained = await app.unlockWith(keyring);
        if (gained === 0 && needsKeys(app)) throw refused('KEYRING_KEYS_MISSING', 'This passkey holds no page key yet; an administrator device will add it on its next visit.');
        if (gained > 0) await app.caughtUp();
        if (!app.can('admit')) {
          // Confirm the device with the keyring in the background once keys are installed and
          // caught up, so the encrypted UI decrypts and mounts immediately without waiting on an
          // extra submitEntries round-trip.
          const copy = {
            ...keyring,
            signingSeed: Uint8Array.from(keyring.signingSeed),
            wrapSecretKey: Uint8Array.from(keyring.wrapSecretKey),
          };
          void app.confirmDevice(app.id, { with: copy }).catch(() => {}).finally(() => {
            copy.signingSeed.fill(0);
            copy.wrapSecretKey.fill(0);
          });
        }
        return { unlocked: true, keys: gained, state: await state() };
      } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
    },
    /**
     * A recovery code for a page that asks for approval of each device: without one, and without
     * trusted contacts, nobody gets back in once every approved device is gone. The code is the
     * person's alone (`secret`: 32 bytes made on this device, never sent). Its keyring is an owner:
     * it approves a new device of the account and opens the keys for it. An earlier code stops working.
     * Once a code was used (`recoveryCode: 'used'`) the view asks for the next one at once: whoever
     * saw it typed in could come in with it. Until the next is kept the used one still works, so
     * that a window closed in between does not leave the page without any.
     */
    'admission.recoveryCode.set': async (secret: string | Uint8Array) => {
      if (app.admissionMode !== 'approval') throw refused('RECOVERY_CODE_UNAVAILABLE', 'A page has a recovery code of its own only while it asks for approval of each device.');
      const code = await enrollRecoveryCode(secret);
      // Where several people approve, the earlier code stays until they confirmed this one
      if (code.proposed) return { proposed: code.proposed, state: await state() };
      for (const m of ownRecoveryCodes(app)) if (m.principalHex !== code.keyring) await app.revokeKeyring(m.principalHex);
      return state();
    },
    /** Open the page on this device with its recovery code: the code approves the device and opens the keys, with nobody else online. */
    'admission.recoveryCode.open': async (secret: string | Uint8Array) => {
      const keyring = await keyringIdentity(app, secret);
      try {
        // Where several people approve it is its person's confirmation: the page opens once the others confirm
        if (!app.isMember() && !await approveWithKeyring(app, keyring)) return state();
        const gained = await app.unlockWith(keyring);
        if (gained > 0) await app.caughtUp();
        await onJoined();
        return state();
      } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
    },
    /** Remove passkey keyrings (all, or one scope's, or one by key); each removal rotates the page keys. */
    'admission.keyring.remove': async ({ scope, publicKey = null }: { scope?: string | null; publicKey?: string | null } = {}) => {
      const which = scope === undefined || scope === null ? null : keyringScope(scope);
      const removed: string[] = [];
      for (const m of app.members()) {
        const of = keyringScopeOf(m);
        if (!of || (which !== null && of !== which) || (publicKey !== null && m.principalHex !== publicKey)) continue;
        await app.removeDevice(m.principalHex);
        removed.push(m.principalHex);
      }
      return { removed, state: await state() };
    },
  };
  // A log with a quorum (session/log-governance.ts) turns these into proposals its approvers endorse:
  // they then answer `{ proposed, state }`
  const byName = methods as Record<string, (...args: never[]) => unknown>;
  for (const name of ['admission.approve', 'admission.setRole', 'admission.removePerson', 'admission.remove', 'admission.removeAccount', 'admission.removeDeparted', 'admission.letBackIn', 'admission.paranoid', 'admission.ownerGrant', 'admission.access', 'admission.guests', 'admission.history', 'admission.ban', 'admission.withdraw']) {
    const direct = byName[name];
    if (!direct) continue;
    byName[name] = async (...args) => {
      const outcome = await governed(app, () => direct(...args));
      if (outcome.applied === true) return outcome.value;
      // One approver was enough: it is done
      return outcome.proposed.applied ? state() : { proposed: outcome.proposed, state: await state() };
    };
  }
  const access: OwnerAccess = {
    'admission.throughKeyring': 'read', 'admission.takeBack': 'write', 'admission.takeOverBack': 'write', 'admission.confirmDevice': 'write', 'releases.notices': 'read',
    'admission.state': 'read', 'admission.people': 'read', 'admission.refresh': 'read', 'admission.redeem': 'read',
    'admission.hostKey': 'write', 'admission.confirmDevices': 'write', 'admission.invite': 'write', 'admission.revokeInvite': 'write', 'admission.approve': 'write', 'admission.setRole': 'write', 'admission.removePerson': 'write', 'admission.remove': 'write', 'admission.removeAccount': 'write', 'admission.removeDeparted': 'write', 'admission.letBackIn': 'write',
    'admission.paranoid': 'write', 'admission.ownerGrant': 'write', 'admission.access': 'write', 'admission.guests': 'write', 'admission.history': 'write', 'admission.ban': 'write', 'admission.withdraw': 'write',
    'admission.keyring.status': 'read', 'admission.keyring.unlock': 'read',
    'admission.recoveryCode.set': 'write', 'admission.recoveryCode.open': 'read',
    'admission.keyring.enroll': 'write', 'admission.keyring.remove': 'write',
  };
  return {
    methods,
    access,
    subscribe(emit: (message: { readonly topic: 'admission'; readonly state: AdmissionState } | { readonly topic: 'releaseNotices' }) => void) {
      let last = '', lastReleases = '', queued = false, waits: ReturnType<typeof setTimeout> | undefined, ended = false;
      const releaseKey = (): string => typeof app.followedReleases === 'function'
        ? app.followedReleases().filter(r => r.withdrawn !== null || r.refused !== null || r.waits !== null)
          .map(r => `${r.topics[0] ?? ''}:${r.waits?.seq ?? r.line.seq}:${r.withdrawn ?? ''}:${r.refused ?? ''}`).join('|')
        : '';
      const push = (): void => {
        if (queued || ended) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          const rk = releaseKey();
          if (rk !== lastReleases) { lastReleases = rk; if (rk) emit({ topic: 'releaseNotices' }); }
          void state().then(next => {
            if (ended) return;
            const key = JSON.stringify(next);
            if (key !== last) { last = key; emit({ topic: 'admission', state: next }); }
            // A key that is on its way and does not come is news later, without a change
            const wait = untilLate(app, Date.now());
            clearTimeout(waits);
            if (wait) waits = setTimeout(push, wait);
          }).catch(() => {});
        });
      };
      const stopChange = app.onChange(push);
      const stopStatus = app.onStatus(push);
      // A keyring this device set up is confirmed (or failed) without a change on the log
      const stopSetup = onKeyringSetup(app, push);
      pushes.add(push);
      return () => { ended = true; clearTimeout(waits); stopChange(); stopStatus(); stopSetup(); pushes.delete(push); };
    },
  };
}

/**
 * Everything a page Worker serves beside its session: the `admission.*`, `log.*`, `groups.*`, `source.*`,
 * `recovery.*`, `refusals.*`, `shown.*` and `page.*` (a command the page stopped at) methods and, when the
 * page has one, its application definition (`app.definition`), which the tab binds so
 * `session.command(name, input)` and `session.query(name, input)` follow its routes.
 */
export function pageOwnerExtensions(
  app: LogApplicationSession,
  { definition = null, onJoined, inviteEmail, invitesAt, inviteSignIn, departures = null, signIn, names = null, store = null, groups: givenGroups = null, refresh = null, home = false, upstreams: reach = undefined, tendril: here = {} }: {
    definition?: unknown;
    onJoined?: () => Promise<unknown>;
    inviteEmail?: InviteEmail | null;
    invitesAt?: string | null;
    inviteSignIn?: OpenedLogPage['inviteSignIn'];
    departures?: FetchDepartures | null;
    signIn?: Parameters<typeof recoveryExtensions>[1] extends { signIn?: infer S } | undefined ? S : never;
    names?: PageNames | null;
    store?: Pick<BytesStore, 'get' | 'put'> | null;
    groups?: DeclaredGroups;
    refresh?: (() => Promise<unknown>) | null;
    home?: boolean;
    upstreams?: UpstreamReach;
    /** What this device brings to the operations of `tendril` (log-tendril.ts). */
    tendril?: Omit<TendrilOptions, 'definition' | 'upstreams'>;
  } = {},
) {
  const admission = admissionExtensions(app, { onJoined, inviteEmail, invitesAt, inviteSignIn, departures, groups: givenGroups, refresh, store, home, ...(names ? { joinName: names.joinName } : {}) });
  const naming = names ? nameExtensions(names) : { methods: {}, access: {} };
  const governance = governanceExtensions(app);
  const bindings = bindingExtensions(app);
  const groups = groupExtensions(app);
  const lazyExt = <T extends { readonly methods: Record<string, (...args: never[]) => unknown> }>(
    access: OwnerAccess,
    load: () => Promise<T>,
  ): { readonly methods: T['methods']; readonly access: OwnerAccess } => {
    let loaded: Promise<T> | null = null;
    // A module that did not load (offline) is asked for again the next time
    const ensure = () => (loaded ??= load().catch(error => { loaded = null; throw error; }));
    const methods = Object.fromEntries(Object.keys(access).map(name => [
      name,
      async (...args: unknown[]) => {
        const mod = await ensure();
        const fn = Reflect.get(mod.methods, name) as ((...callArgs: unknown[]) => unknown) | undefined;
        if (typeof fn !== 'function') throw new Error(`Owner method unavailable: ${name}`);
        return fn(...args);
      },
    ])) as T['methods'];
    return { methods, access };
  };
  const source = lazyExt<ReturnType<typeof import('./log-source.ts').sourceExtensions>>(
    { 'source.meta': 'read', 'source.tree': 'read', 'source.init': 'write', 'source.put': 'write', 'source.seal': 'write', 'list.put': 'write', 'list.read': 'read' },
    () => import('./log-source.ts').then(({ sourceExtensions }) => sourceExtensions(app)),
  );
  const upstreams = lazyExt<ReturnType<typeof import('./log-upstreams.ts').upstreamExtensions>>(
    { 'upstreams.list': 'read', 'upstreams.files': 'read', 'upstreams.add': 'write', 'upstreams.update': 'write', 'upstreams.remove': 'write', 'upstreams.start': 'write' },
    () => import('./log-upstreams.ts').then(({ upstreamExtensions }) => upstreamExtensions(app, reach)),
  );
  const tendril = lazyExt<ReturnType<typeof import('./log-tendril.ts').tendrilExtensions>>(
    { 'tendril.read': 'read', 'tendril.write': 'write' },
    () => import('./log-tendril.ts').then(({ tendrilExtensions }) => tendrilExtensions(app, { ...here, definition, ...(reach ? { upstreams: reach } : {}) })),
  );
  const content = contentExtensions(app);
  const recovery = lazyExt<ReturnType<typeof import('./log-recovery.ts').recoveryExtensions>>(
    { 'recovery.status': 'read', 'recovery.setup': 'write', 'recovery.clear': 'write', 'recovery.request': 'write', 'recovery.numbers': 'read', 'recovery.approve': 'write', 'recovery.cancel': 'write', 'recovery.complete': 'write' },
    () => import('./log-recovery.ts').then(({ recoveryExtensions: makeRecovery }) => makeRecovery(app, { signIn })),
  );
  const refusals = refusalExtensions(app);
  const shown = shownExtensions(app);
  const stops = stopExtensions(app);
  const plain = definition ? JSON.parse(JSON.stringify(definition)) : null;
  const checkpointMethods = {
    async 'log.checkpoint'(domain?: string) {
      await app.sync();
      const target = typeof domain === 'string' && domain.trim() ? domain.trim() : undefined;
      const published = await app.publishCheckpoint(target);
      return published.map(entry => ({
        domain: entry.domain,
        throughMs: entry.throughMs,
        stateRoot: null,
      }));
    },
    'log.checkpointStatus'() {
      return (app.session?.domains ?? []).map(spec => {
        const finality = app.session.finality(spec.domain), interrupted = app.session.interruptedFolds?.get(spec.domain);
        return {
          domain: spec.domain,
          tip: finality.finalCount,
          finalThroughMs: finality.finalThroughMs,
          // The newest checkpoint this device published or started from (a publisher's own
          // checkpoints are no base of its own, so checkpointBaseOf alone always read 0 there)
          checkpointed: app.checkpointedCount(spec.domain),
          // Diagnostics: still held for its checkpoint, holding no facts yet, and why its
          // checkpoint was not taken (absent once taken)
          held: app.session.heldForCheckpoint(spec.domain),
          holdsFacts: app.session.holdsFacts(spec.domain),
          // Held facts neither final nor refused
          unfinal: app.session.unfinalFacts?.(spec.domain) ?? null,
          ...(app.checkpointNotes.has(spec.domain) ? { note: app.checkpointNotes.get(spec.domain) } : {}),
          // A fold stopped at content or a key this device lacks (`key-missing` names the group and epoch)
          ...(interrupted ? { interrupted: (({ reason, missing, message, factId, derivation, key }) => ({ reason, missing: missing?.slice(0, 4), message, factId, derivation, key }))(interrupted) } : {}),
        };
      });
    },
    /** Chronolog's work counters on this device (`perfCounters`): diagnostics for the performance gate. */
    'log.perfCounters'() {
      return perfCounters();
    },
  };
  return {
    methods: { ...admission.methods, ...governance.methods, ...bindings.methods, ...groups.methods, ...source.methods, ...upstreams.methods, ...tendril.methods, ...content.methods, ...recovery.methods, ...naming.methods, ...refusals.methods, ...shown.methods, ...stops.methods, ...checkpointMethods, 'app.definition': () => plain },
    access: { ...admission.access, ...governance.access, ...bindings.access, ...groups.access, ...source.access, ...upstreams.access, ...tendril.access, ...content.access, ...recovery.access, ...naming.access, ...refusals.access, ...shown.access, ...stops.access, 'log.checkpoint': 'admin', 'log.checkpointStatus': 'read', 'log.perfCounters': 'read', 'app.definition': 'read' } satisfies OwnerAccess,
    subscribe: (emit: (message: unknown) => void) => { const ends = [admission, refusals].map(part => part.subscribe(emit)); return () => { for (const end of ends) end(); }; },
    close: () => { refusals.close(); },
  };
}

/**
 * Where content this device put stands on the page log (`content.*`): a put stores it here and
 * on the log service, retried on every sync (`app.content.unpublished` counts what has not
 * arrived). `content.status(target)` answers `available` (held here, nothing waiting),
 * `saved-locally` (held here, uploads still waiting), `storage-full` or `access-required` (the
 * last sync was refused for that reason), or `unconfirmed` (this device does not hold it).
 * `content.retry()` syncs now; `content.release(target)` unpins it here. The log service keeps
 * the log's content for as long as the log keeps it; there is no per-item lease to give back.
 * `content.link(text, links)` puts a public CAS node of `text` (UTF-8, LINK_TEXT_MAX bytes at most)
 * linking `links` (the 64-hex roots of content on this log) and resolves to its hash: whatever
 * retains it retains them, Chronolog's mark-and-sweep following explicit links. A write that
 * declares it (`content`) puts it on the log with the write. Its text is public: name, never say.
 */
const LINK_TEXT_MAX = 1024, LINKS_MAX = 4096, ROOT_RE = /^[0-9a-f]{64}$/u;
export function contentExtensions(app: LogApplicationSession) {
  type ContentTarget = Parameters<LogApplicationSession['content']['get']>[0];
  const status = async (target: ContentTarget) => {
    if (!(await app.content.has(target).catch(() => false))) return 'unconfirmed';
    if (app.content.unpublished === 0) return 'available';
    const error = String(app.status?.syncError ?? '');
    if (/quota|storage[_ -]?full|insufficient_storage|\b507\b/iu.test(error)) return 'storage-full';
    if (!app.status?.canAuthor || /forbidden|not_member|\b403\b/iu.test(error)) return 'access-required';
    return 'saved-locally';
  };
  return {
    methods: {
      'content.status': status,
      'content.retry': async (target?: ContentTarget) => { await app.sync().catch(() => {}); return target === undefined ? null : status(target); },
      'content.release': async (target: ContentTarget) => { await app.content.unpin(target); return true; },
      'content.link': async (text: string, links: string[]) => {
        const bytes = new TextEncoder().encode(typeof text === 'string' ? text : '');
        if (typeof text !== 'string' || bytes.length > LINK_TEXT_MAX || !Array.isArray(links) || !links.length || links.length > LINKS_MAX ||
            !links.every(link => typeof link === 'string' && ROOT_RE.test(link))) {
          throw Object.assign(new Error('content.link takes text and the 64-hex roots it links'), { code: 'CONTENT_LINK_INVALID' });
        }
        return app.cas.put(bytes, links, 'public');
      },
    },
    access: { 'content.status': 'read', 'content.retry': 'write', 'content.release': 'write', 'content.link': 'write' } satisfies OwnerAccess,
  };
}

/**
 * The page's key groups (`groups.*`): the page's own (`default`) and each declared group
 * (`tendril.json` "groups": the topic of its label and all below it), whether this device holds
 * it, who it is for, and reconciling a declaration's members with the log (`groups.declare`).
 */
export function groupExtensions(app: LogApplicationSession) {
  const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const list = () => {
    const registers = registersOf(app);
    const page = domainLabel(app.session.domains.find(d => d.domain === ROOT)) ?? 'public';
    return [...(page === 'public' ? [] : [{ label: ROOT, group: page }]), ...groupDomains(app.session)].map(({ label, group }) => {
      return {
        id: label === ROOT ? 'default' : group,
        group,
        label: label === ROOT ? 'page' : label,
        topics: topicsIn(app.session, label),
        held: app.holdsGroup(group),
        exists: registers?.groups.has(group) ?? false,
        stale: registers?.staleGroups.has(group) ?? false,
        policy: groupPolicyOf(registers, group),
      };
    });
  };
  const byLabel = (label: string) => {
    const found = list().find(g => g.label === label && g.id !== 'default');
    if (!found) throw refused('GROUP_UNKNOWN', `This page has no group ${label}; key groups are fixed when its log is created.`);
    return found;
  };
  const own = {
    methods: {
      'groups.status': () => list(),
      /** Who reads a topic: everyone on the page, or a declared group's members (and whether this device does). */
      'groups.visibility': (target: string | { readonly group?: string } | null | undefined) => {
        const group = target && typeof target === 'object' ? String(target.group ?? '') : app.groupOfTopic(String(target));
        if (group === null) return { target, everyone: true, public: true, canRead: true, label: null, members: [] };
        const g = list().find(x => x.group === group);
        if (!g) throw refused('GROUP_UNKNOWN', 'No key group of this page has that id.');
        if (g.id === 'default') return { target, everyone: true, group: 'default', label: g.label, canRead: g.held, members: [] };
        // Its holders, as far as a holder may know; a viewer outside the group learns nothing about them
        const owners = new Set([...accountRoles(registersOf(app))].filter(([, r]) => r === 'owner').map(([a]) => a));
        const members = g.held ? app.members().filter(m => m.capabilities.includes('read') && app.holdsGroup(group, m.principalHex) && m.keyringScope === undefined).map(m => ({
          principalId: m.principalHex, publicKey: m.principalHex, accountId: m.accountId ?? null, self: m.principalHex === app.id,
          agent: /^(?:agent|mcp):/u.test(m.accountId ?? ''), owner: m.principalHex === app.genesis.creator || owners.has(m.accountId ?? ''),
          label: m.accountId ?? null,
        })) : [];
        return { target, everyone: false, group: g.group, label: g.label, canRead: g.held, policy: g.held ? g.policy : null, members };
      },
      /**
       * Set who holds a declared group (an administrator): its grants, each `{ subject, role }`
       * (`logGroupPolicy`'s form), or null for every member of the page; leaving it rotates its key.
       */
      'groups.setPolicy': async (group: string, policy?: KeyGroupPolicy) => {
        const g = list().find(x => x.group === group && x.id !== 'default');
        if (!g) throw refused('GROUP_UNKNOWN', 'No declared group of this page has that id.');
        if (!app.can('admit')) throw refused('GROUP_POLICY_ADMIN', 'Only an administrator changes who holds a group.');
        const valid = (p: KeyGroupPolicy): boolean => p === null || (Array.isArray(p) && p.every(x => typeof x?.subject === 'string' && typeof x?.role === 'string'));
        if (!valid(policy ?? null)) throw refused('GROUP_POLICY_INVALID', 'A group policy is a list of { subject, role } grants, or null for every member.');
        await setGroupPolicy(app, g.group, policy ?? null);
        return { group: g.group, policy: groupPolicyOf(registersOf(app), g.group) };
      },
      /**
       * Add one member selector to a declared group's policy, or take it out (`remove`): `owner`,
       * `agents`, `home-recovery`, `role:admin|writer|reader`, `account:<id>` or `pk:<principal id>`
       * (`logGroupPolicy`). `role:reader` stands for every member: adding it lifts the group's cut.
       */
      'groups.member': async (group: string, selector: string, { remove = false }: { remove?: boolean } = {}) => {
        const g = list().find(x => x.group === group && x.id !== 'default');
        if (!g) throw refused('GROUP_UNKNOWN', 'No declared group of this page has that id.');
        if (!app.can('admit')) throw refused('GROUP_POLICY_ADMIN', 'Only an administrator changes who holds a group.');
        const one = logGroupPolicy({ label: g.label, members: [normalizeSelector(selector)] }, { pageGrants: liveGrants(registersOf(app)) });
        const key = (x: KeyGroupGrant): string => `${x.subject} ${x.role}`;
        let next: KeyGroupPolicy;
        if (one === null) next = remove ? (g.policy ?? []) : null;
        else if (remove) next = g.policy === null ? null : g.policy.filter(x => !one.some(o => key(o) === key(x)));
        else { const held = g.policy; next = held === null ? null : [...held, ...one.filter(o => !held.some(x => key(x) === key(o)))]; }
        await setGroupPolicy(app, g.group, next);
        return { group: g.group, policy: groupPolicyOf(registersOf(app), g.group) };
      },
      /** Bring a declared group's members on the log in line with its declaration (`apply`: write it). */
      'groups.declare': async (raw: { readonly label?: string; readonly [field: string]: unknown }, { apply = false }: { apply?: boolean } = {}) => {
        const decl = normalizeGroupDeclaration(raw?.label ?? '', raw);
        const g = byLabel(decl.label);
        const policy = logGroupPolicy(decl, { pageGrants: liveGrants(registersOf(app)) });
        if (sameJson(g.policy, policy)) return { label: decl.label, status: 'current' };
        if (!apply) return { label: decl.label, status: 'planned', policy };
        if (!app.can('admit')) throw refused('GROUP_POLICY_ADMIN', 'Only an administrator changes who holds a group.');
        await setGroupPolicy(app, g.group, policy);
        return { label: decl.label, status: 'updated', policy };
      },
    },
    access: { 'groups.status': 'read', 'groups.visibility': 'read', 'groups.declare': 'write', 'groups.setPolicy': 'write', 'groups.member': 'write' } satisfies OwnerAccess,
  };
  // An agent's request to be let into a group, and the owner's answer (`groups.asks|ask|answer`)
  const asking = groupAskExtensions(app, { admit: (group, member) => own.methods['groups.member'](group, member) });
  return { methods: { ...own.methods, ...asking.methods }, access: { ...own.access, ...asking.access } };
}
