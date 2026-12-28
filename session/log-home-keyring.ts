// Home as every private page's keyring (docs/design/HOME_KEYRING.md).
//
// The owner's Personal Home publishes an inbox key (ML-KEM-768; its private half stays in Home's
// owner-only access group). Whoever administers a private page (the agent program that created it,
// or the owner's browser) links the page to Home without Home being open: it makes the page's Home
// keyring secret, seals it to the inbox key for the host to keep (`_tendril/log/home-seal`), and
// admits the keyring it derives (`keyring:home`, contract/keyring.ts) as an owner of the page, so
// members seal it the page keys every epoch. A new device of the account later opens the page
// through Home: Home opens the seal, keeps the secret in its access group and hands it to the page
// (session/home-link.ts). Home also manages the page's access as that keyring (session/log-home.ts
// `homePages.*`: join requests, devices, invites that carry keys, central access) without the page
// being open. Paranoid (approval) pages have no keyrings.
import { admitKeyringAs, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import type { WrapKeyPair } from '@chronolog/peer-session';
import type { LogServiceApi } from '@chronolog/peer-session/log-service';
import { bytesToHex } from './log-primitives.ts';
import type { LogApplicationSession, LogPrincipalIdentity } from './log-primitives.ts';
import { openKeyBytes, sealKeyBytes } from '../contract/key-envelope.ts';
import type { KeyEnvelope } from '../contract/key-envelope.ts';
import { HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, homeInboxId, keyringIdentity } from '../contract/keyring.ts';
import { delegateToHome, delegateToRoster } from './log-home-delegation.ts';
import type { DelegationOutcome } from './log-home-delegation.ts';
import type { FirstKeyring } from './log-member-keys.ts';
import type { HomePageRoutes } from './log-home.ts';
import { registersOf } from './log-grants.ts';

/** A page's Home seal as the host names it: its keyring and the id of the inbox key it is sealed to. */
export interface HomeSealRef {
  readonly keyring: string;
  readonly inbox: string;
}

export interface HomeSeal extends HomeSealRef {
  readonly box: KeyEnvelope;
}

/** Whether the host took a replacement, and the seal it holds after the call. */
export interface HomeSealAnswer {
  readonly stored: boolean;
  readonly seal: HomeSealRef | null;
}

/** Reads (no argument) or replaces the page's Home seal. */
export interface HomeSealRoute {
  (): Promise<HomeSeal | null>;
  (replacement: HomeSeal & { readonly replaces: string | null }): Promise<HomeSealAnswer>;
}

/** A log whose list the page follows, and the page's route to it. */
export interface FollowedLog {
  readonly logId?: string | null;
  readonly source: LogServiceApi;
  readonly teamId?: string | null;
}

export interface HomeLinkOptions {
  /** Home's inbox key (hex), if it published one. */
  readonly homeInbox?: string | null;
  readonly seal?: HomeSealRoute;
  /** What the host's `log/page` said of the seal. */
  readonly sealHint?: HomeSealRef | null;
  readonly home?: FollowedLog | null;
  readonly roster?: FollowedLog | null;
  /** Wait for this device's administrator role instead of giving up. */
  readonly expectAdmin?: boolean;
}

export interface HomeLinkResult {
  readonly linked?: true;
  /** The keyrings retired. */
  readonly removed?: string[];
  readonly pending?: true;
  readonly delegation?: DelegationOutcome;
  readonly roster?: DelegationOutcome;
}

export const HOME_SEAL_DOMAIN = 'tendriller/home-keyring/v1';
const WRAP_KEY = /^[0-9a-f]{2368}$/u;

const sealContext = (logId: string, keyringHex: string): string => JSON.stringify([logId, keyringHex]);
/** A keyring's secret, sealed to Home's inbox key for the host to keep. */
export const sealHomeKeyring = (homeInbox: string, secret: Uint8Array, logId: string, keyringHex: string): Promise<KeyEnvelope> =>
  sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(logId, keyringHex));

/**
 * A keyring's log identity from its secret on this log; the caller wipes it.
 */
export async function homeKeyringIdentity(secret: Uint8Array, logId: string): Promise<LogPrincipalIdentity> {
  return keyringIdentity(secret, logId);
}
const wipe = (keyring: LogPrincipalIdentity): void => {
  keyring.signingSeed.fill(0);
  keyring.wrapSecretKey.fill(0);
};

/**
 * Home's keyring for a log that is being made, on it from its first entry, with the seal the host
 * keeps beside the log (null: Home has published no inbox key). It gets the page's keys in the
 * request that makes the log (`firstLockboxes`), which carries the seal too: Home opens the page
 * from its first moment.
 */
export async function firstHomeKeyring(
  homeInbox: string | null | undefined,
  logId: string,
): Promise<(FirstKeyring & { readonly seal: HomeSeal }) | null> {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox)) return null;
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let identity: LogPrincipalIdentity | undefined;
  try {
    identity = await homeKeyringIdentity(secret, logId);
    const keyring = identity.publicKeyHex;
    const wrapKey = bytesToHex(identity.wrapPublicKey);
    const [inbox, box] = await Promise.all([
      homeInboxId(homeInbox),
      sealHomeKeyring(homeInbox, secret, logId, keyring),
    ]);
    const principalHex = principalOfSubject(deviceSubjectOf(keyring));
    return {
      keyring,
      wrapKey,
      seal: { keyring, inbox, box },
      assertions: [
        ...admitKeyringAs(principalHex, HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, false),
        { relation: 'member_wrap_key', principalHex, wrapKeyHex: wrapKey },
      ],
    };
  } finally {
    secret.fill(0);
    if (identity) wipe(identity);
  }
}

/**
 * Link a private page to its owner's Home, if this device administers it and Home has an inbox
 * key. `seal` reads (no argument) and replaces (`{ keyring, inbox, box, replaces }`) the page's
 * Home seal at the host: the host stores it only while its seal still names `replaces` (the keyring
 * hex, or null for none), and answers `{ stored, seal }` with the seal it holds after the call.
 * `sealHint` is the host's `log/page` `homeSeal` (`{ keyring, inbox }` or null; undefined when the
 * host named none): when it names this Home's keyring and that keyring is the only one on the log,
 * linking costs no request.
 *
 * The host's seal decides the page's one Home keyring. Every administrator device converges on it:
 * it removes every other `keyring:home` member (each removal rotates the page keys), mints a new
 * keyring only when the seal names none, an earlier inbox (a replaced Home), a keyring the log
 * removed, or one another device sealed but never admitted, and adopts the winner when another
 * device's replacement got there first. A keyring sealed but not yet on the log is waited for
 * (`HOME_SEAL_ADMIT_GRACE_MS`), since its device admits it right after sealing. Calls on one
 * session run one at a time.
 *
 * The device links only while it holds the current key of every group it belongs to, so it seals
 * them to the keyring in the same step (a device that leaves at once leaves no keyring without keys).
 * Returns `{ linked: true, removed }` when it changed the log, `{ pending: true }` when it waits
 * (for its own keys, or for another device's keyring), else null. Where a quorum gates owners it
 * mints no keyring, unless the page lets each person replace their own (`renewable`).
 *
 * This is the one place a page is linked to Home. With `home` (`{ logId, source }`: Home's log id
 * and the page's route to Home's log, session/log-home-delegation.ts) the page also follows Home's
 * list: it imports Home's delegation view and delegates to it (up to administrator), so Home's list
 * grants and takes back the people's roles on the page, checked by the page's own log. That part
 * needs no keyring, so a paranoid page follows Home too (its listed accounts skip approval). The
 * keyring stays: delegation grants roles, the keyring (and central access) carries the keys.
 * With `roster` (`{ logId, source }`: the team's roster log, server/src/team-roster.ts, and the
 * route to it) a team's page, or a team's Home itself, follows the team's roster the same way.
 * The result carries `delegation` (`delegateToHome`'s) and `roster` (`delegateToRoster`'s) when
 * those were given.
 */
export function linkPageToHome(app: LogApplicationSession, options: HomeLinkOptions): Promise<HomeLinkResult | null> {
  // One at a time per session: open, `refreshRoles` and the retry loop each link
  const run = (linking.get(app) ?? Promise.resolve()).catch(() => {}).then(() => linkOnce(app, options));
  linking.set(app, run);
  void run.catch(() => {}).finally(() => { if (linking.get(app) === run) linking.delete(app); });
  return run;
}
const linking = new WeakMap<LogApplicationSession, Promise<HomeLinkResult | null>>();

async function linkOnce(
  app: LogApplicationSession,
  { homeInbox, seal, sealHint, home = null, roster = null, expectAdmin = false }: HomeLinkOptions,
): Promise<HomeLinkResult | null> {
  const delegation = home ? await delegateToHome(app, { homeLogId: home.logId, source: home.source }).catch(() => null) : null;
  const followsRoster = roster
    ? await delegateToRoster(app, { rosterLogId: roster.logId, source: roster.source, ...(roster.teamId ? { teamId: roster.teamId } : {}) }).catch(() => null)
    : null;
  const linked = await linkKeyring(app, { homeInbox, seal, sealHint, expectAdmin });
  const out: HomeLinkResult = {
    ...(linked ?? {}),
    ...(delegation ? { delegation } : {}),
    ...(followsRoster ? { roster: followsRoster } : {}),
  };
  return Object.keys(out).length ? out : null;
}

/** How long a link waits for a keyring another device sealed to appear on the log before replacing it. */
export const HOME_SEAL_ADMIT_GRACE_MS = 30_000;
/** The page's Home keyrings on the log (one, once linking settled). */
export const homeKeyrings = (app: LogApplicationSession) => app.keyrings({ scope: HOME_KEYRING_SCOPE });
// Per session: the sealed keyring this device waits to see admitted, and since when
const awaitedKeyring = new WeakMap<LogApplicationSession, { readonly keyring: string; readonly sinceMs: number }>();

async function linkKeyring(
  app: LogApplicationSession,
  { homeInbox, seal, sealHint, expectAdmin = false }: Pick<HomeLinkOptions, 'homeInbox' | 'seal' | 'sealHint' | 'expectAdmin'>,
): Promise<Pick<HomeLinkResult, 'linked' | 'removed' | 'pending'> | null> {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox) || typeof seal !== 'function') return null;
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size || app.admissionMode === 'approval') return null;
  const inbox = await homeInboxId(homeInbox);
  const idOf = (k: string) => principalOfSubject(deviceSubjectOf(k));
  const sealedMember = (stored: HomeSealRef | null | undefined) =>
    stored?.inbox === inbox ? homeKeyrings(app).find(m => m.principalHex === idOf(stored.keyring)) : undefined;
  // The host's hint names this Home's keyring, and it is the only one: nothing to do (check before
  // `can('admin')` so an unconfirmed owner device doesn't spin a 16-minute `linkLater` poll loop).
  if (sealHint && homeKeyrings(app).length === 1 && sealedMember(sealHint)) return null;
  if (!app.can('admin')) return expectAdmin ? { pending: true } : null;
  const holding = [...groups].filter(([group]) => app.holdsGroup(group));
  if (!holding.length || app.status.awaitingKeys || holding.some(([group, g]) => app.session.getGroupKey(group, g.currentEpoch) === null)) {
    return { pending: true };
  }
  let stored: HomeSealRef | null | undefined = await seal().catch(() => undefined);
  if (stored === undefined) return null; // offline: the next open links
  let synced = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let sealed = sealedMember(stored);
    // A keyring another device sealed a moment ago: that device admits it right after sealing
    if (!sealed && !synced && stored?.inbox === inbox && !removedFromLog(app, stored.keyring)) {
      synced = true;
      await app.sync().catch(() => {});
      sealed = sealedMember(stored);
    }
    if (sealed) {
      awaitedKeyring.delete(app);
      const removed = await retireOtherKeyrings(app, sealed.principalHex);
      return removed.length ? { linked: true, removed } : null;
    }
    // Where several approve a new owner keyring, Home puts it to them (session/log-home-relink.ts): a
    // device of the page that made one here would only write its own seal over the one that waits
    if (app.quorum?.gated.some(cap => cap === 'govern' || cap === 'anchor') && !renewable(app)) return null;
    if (stored?.inbox === inbox && awaitingAdmission(app, stored.keyring)) return { pending: true };
    // None sealed, sealed to an earlier inbox, removed, or never admitted: replace it
    const answer = await replaceKeyring(app, { homeInbox, inbox, seal, replaces: stored?.keyring ?? null });
    if ('linked' in answer) return answer;
    stored = answer.seal; // another device's replacement got there first: adopt it
  }
  return { pending: true };
}

/** Whether the log removed this member (a keyring that was linked, then removed). */
const removedFromLog = (app: LogApplicationSession, principalHex: string): boolean =>
  app.session.authority?.latest().registers.revoked?.has(principalOfSubject(deviceSubjectOf(principalHex))) === true;

/** Whether to keep waiting for a keyring the seal names to appear on the log. */
function awaitingAdmission(app: LogApplicationSession, keyring: string): boolean {
  if (removedFromLog(app, keyring)) return false;
  const seen = awaitedKeyring.get(app);
  if (!seen || seen.keyring !== keyring) {
    awaitedKeyring.set(app, { keyring, sinceMs: Date.now() });
    return true;
  }
  return Date.now() - seen.sinceMs < HOME_SEAL_ADMIT_GRACE_MS;
}

/**
 * The page's one Home keyring, where this device may put a new one in its place without asking anybody:
 * the page's quorum lets each person replace their own, and the keyring is this device's person's.
 */
function renewable(app: LogApplicationSession): string | undefined {
  if (app.quorum?.renewOwnKeyrings !== true) return undefined;
  const [only, ...more] = homeKeyrings(app);
  const account = registersOf(app)?.accounts.get(app.id);
  return only && !more.length && account !== undefined && only.keyringOwner?.accountId === account ? only.principalHex : undefined;
}

/** One entry that takes the Home keyring `old` back and enrolls `keyring` in its place; whom `old` let in stays. */
const inPlaceOf = (old: string) => ({ insteadOf: old, keep: true }) as const;

// Two of the person's devices can act as one Home keyring at once, each about to replace it. What keeps
// Home from being left with none: a keyring that lost its place goes no further; the one who sealed a new
// keyring looks whether it is still on the page; and the one who took keyrings back looks whether the
// seal names one of them. Whichever of the last two comes later puts the seal right.

/** The error for having been overtaken: the caller reads the seal again. */
const replacedByAnother = (): Error =>
  Object.assign(Error('Another of your devices replaced Home’s key for this page.'), { code: 'HOME_PAGE_UNLINKED' });

const namesKeyring = (app: LogApplicationSession, keyring: string): boolean => {
  const named = principalOfSubject(deviceSubjectOf(keyring));
  return homeKeyrings(app).some(m => m.principalHex === named);
};

/** Refuses a Home keyring whose place another device just gave to a new one, which the seal names. */
async function refuseReplaced(app: LogApplicationSession, stored: HomeSealRef | null): Promise<void> {
  if (!stored || stored.keyring === app.publicKeyHex || !homeKeyrings(app).some(m => m.principalHex === app.id)) return;
  await app.sync();
  if (namesKeyring(app, stored.keyring)) throw replacedByAnother();
}

/** Remove every Home keyring but `keep` (each removal rotates the page keys). */
async function retireOtherKeyrings(app: LogApplicationSession, keep: string): Promise<string[]> {
  const removed: string[] = [];
  for (const m of homeKeyrings(app)) {
    if (m.principalHex === keep) continue;
    await app.removeDevice(m.principalHex);
    removed.push(m.principalHex);
  }
  return removed;
}

/**
 * Mint a keyring and seal its secret to Home in place of `replaces`. When the host still held that
 * seal, admit the keyring and retire the others: `{ linked: true, removed }`. Else `{ seal }`: the
 * seal the host holds instead.
 */
async function replaceKeyring(
  app: LogApplicationSession,
  { homeInbox, inbox, seal, replaces }: { homeInbox: string; inbox: string; seal: HomeSealRoute; replaces: string | null },
): Promise<{ linked: true; removed: string[] } | { seal: HomeSealRef | null }> {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let keyring: LogPrincipalIdentity | undefined;
  try {
    keyring = await homeKeyringIdentity(secret, app.logId);
    const box = await sealHomeKeyring(homeInbox, secret, app.logId, keyring.publicKeyHex);
    // The seal first: a keyring on the log is never left without a way for Home to reach it
    const answer = await seal({ keyring: keyring.publicKeyHex, inbox, box, replaces });
    if (!answer?.stored) return { seal: answer?.seal ?? null };
    // An owner, its wrap key and keys enrolled together (`hostHeld: false` so it holds owner rights)
    const old = renewable(app);
    await app.enrollKeyring(keyring, { scope: HOME_KEYRING_SCOPE, role: HOME_KEYRING_ROLE, hostHeld: false, ...(old ? inPlaceOf(old) : {}) });
    awaitedKeyring.delete(app);
    return { linked: true, removed: await retireOtherKeyrings(app, keyring.id) };
  } finally {
    secret.fill(0);
    if (keyring) wipe(keyring);
  }
}

/**
 * Home's side, acting as the page's present Home keyring (`app`): put a new one in its place, sealed
 * to Home's current inbox key, since somebody may know the old secret (a removed device, or the host).
 * On the log and with its keys before it is sealed: closed at any moment, Home still opens the page
 * with one of the two. Then Home opens the page as the new keyring and retires the old one
 * (`retireHomeKeyrings`). Answers the new secret (the caller zeroes it), or null when the host's seal
 * is for this inbox already or another device's replacement got there first: that seal names the keyring.
 *
 * Where the page lets each person replace their own keyring, `keep` given, one entry does it: the old
 * keyring is gone with it, and `app` reads and writes no more. `keep` holds the new secret in Home's
 * private directory (`ProposedKeyring`) from before the seal until the entry is taken, so a cut at any
 * moment is finished by session/log-home-relink.ts.
 */
export async function renewHomeKeyring(
  app: LogApplicationSession,
  { homeInbox, seal, keep }: { homeInbox: string; seal: HomeSealRoute; keep?: (secretHex: string | null) => Promise<void> },
): Promise<Uint8Array | null> {
  const inbox = await homeInboxId(homeInbox);
  const stored = await seal() ?? null;
  if (stored?.inbox === inbox) return null;
  await refuseReplaced(app, stored);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const keyring = await homeKeyringIdentity(secret, app.logId);
  let kept = false;
  try {
    const box = await sealHomeKeyring(homeInbox, secret, app.logId, keyring.publicKeyHex);
    if (keep && app.quorum?.renewOwnKeyrings === true) {
      await keep(bytesToHex(secret));
      if (!(await seal({ keyring: keyring.publicKeyHex, inbox, box, replaces: stored?.keyring ?? null })).stored) { await keep(null); return null; }
      const { sent } = await app.enrollKeyring(keyring, { scope: HOME_KEYRING_SCOPE, role: HOME_KEYRING_ROLE, hostHeld: false, ...inPlaceOf(app.id) });
      if (!sent) throw Object.assign(Error('The page could not be reached. Home finishes this when it can.'), { code: 'HOME_PAGE_UNREACHABLE' });
      await keep(null);
      kept = true;
      return secret;
    }
    await app.enrollKeyring(keyring, { scope: HOME_KEYRING_SCOPE, role: HOME_KEYRING_ROLE, hostHeld: false });
    kept = (await seal({ keyring: keyring.publicKeyHex, inbox, box, replaces: stored?.keyring ?? null })).stored;
    if (!kept) return null;
    await app.sync();
    if (removedFromLog(app, keyring.publicKeyHex)) {
      // Another device, acting as the keyring this one does, took the new one back before the seal named it
      kept = false;
      if (stored && app.isMember()) await seal({ ...stored, replaces: keyring.publicKeyHex });
      throw replacedByAnother();
    }
    return secret;
  } finally {
    if (!kept) secret.fill(0);
    wipe(keyring);
  }
}

/**
 * Remove every Home keyring of the page but the one `app` acts as, whose secret is `secret`, unless
 * another took its place.
 */
export async function retireHomeKeyrings(
  app: LogApplicationSession,
  { homeInbox, secret, seal }: { homeInbox: string; secret: Uint8Array; seal: HomeSealRoute },
): Promise<string[]> {
  await refuseReplaced(app, await seal() ?? null);
  const removed = await retireOtherKeyrings(app, app.id);
  const stored = await seal() ?? null;
  if (stored && stored.keyring !== app.publicKeyHex && !namesKeyring(app, stored.keyring)) {
    // Another device sealed one of those taken back
    const box = await sealHomeKeyring(homeInbox, secret, app.logId, app.publicKeyHex);
    await seal({ keyring: app.publicKeyHex, inbox: await homeInboxId(homeInbox), box, replaces: stored.keyring });
  }
  return removed;
}

/** A page's Home seal by Home's route to the account's pages (`homePageRoutes`), as `HomeSealRoute`. */
export const homeSealRoute = (
  pages: Pick<HomePageRoutes, 'json'>,
  pageId: string,
): { (): Promise<HomeSeal | null> } & HomeSealRoute =>
  (async (body?: HomeSeal & { readonly replaces: string | null }) =>
    body === undefined ? (await pages.json(pageId, 'home-seal')).seal : pages.json(pageId, 'home-seal', body, 'PUT')
  ) as { (): Promise<HomeSeal | null> } & HomeSealRoute;

/**
 * Home's side: open a page's Home seal with Home's inbox key pair and check it names the keyring
 * the secret derives on that log. Returns the secret (32 bytes; the caller zeroes it).
 */
export async function openHomeSeal({
  logId,
  seal,
  inbox,
}: {
  logId: string;
  seal: HomeSeal | null | undefined;
  inbox: WrapKeyPair;
}): Promise<Uint8Array> {
  if (!seal || typeof seal.keyring !== 'string' || seal.inbox !== await homeInboxId(inbox.publicKey)) {
    throw Object.assign(Error('This page is not linked to your current Home.'), { code: 'HOME_SEAL_UNKNOWN' });
  }
  const secret = await openKeyBytes(inbox.privateKey, inbox.publicKey, seal.box, HOME_SEAL_DOMAIN, sealContext(logId, seal.keyring));
  const keyring = await homeKeyringIdentity(secret, logId);
  try {
    if (keyring.publicKeyHex !== seal.keyring) {
      secret.fill(0);
      throw Object.assign(Error("This page's Home link does not match its keyring."), { code: 'HOME_SEAL_INVALID' });
    }
  } finally { wipe(keyring); }
  return secret;
}
