// Central access: the host as a key courier on a private page log (docs/design/HOME_KEYRING.md,
// "Central access").
//
// The page's Durable Object keeps one 32-byte secret per page log. The keyring it derives
// (contract/keyring.mjs; a keyring of scope `central`) is admitted by the owner's device as a
// `courier` with its wrap key in the same fact, so members seal it every epoch's keys like any
// member's. The device that makes the page's log does so in the log's first fact, and hands the
// keys over in the same request: there is no moment in which the log exists and only that device
// can open it. When a device of a signed-in account joins and lacks keys, the host opens the keys
// sealed to the keyring and seals them to that device (`storeLockboxes`): a new device of the
// account opens Home and the account's private pages with nothing else online.
//
// On by default for pages that trust the host's sign-ins (attested admission); paranoid (approval)
// pages never offer it. Removing the keyring from the log (the owner, from the page or from Home;
// turning paranoid mode on) rotates the page keys, and the host forgets the secret as soon as it
// sees the removal. The secret never leaves this object: not in a response, a log line or telemetry.
//
// An account may choose that the host keeps no key at all ("Only I hold the key", host-keys.ts):
// then a private page of its own is made without one, and the pages it has lose theirs. The one
// exception: a page Home cannot open keeps its key until Home can, or a new device of the owner's
// could not open it alone. The choice is asked whenever the owner's device asks for the offer, so it
// also holds for a page that became theirs later (claimed, or back from a team). A page's own switch
// still turns it on for that page, for as long as the page is that person's.

import { noteCentralChoice } from './assistant-access';
import { branded } from './brand';
import { HttpError, json, readJson } from './http';
import { homeInboxKey } from './home-tendrils';
import { homeOpensPage, pageOwner, type PageOwner } from './host-keys';
import { requireWritesOpen } from './service-state';
import { forgetKeyringSession, keyringPublicKeys, logServiceHost, pageLogId, pageLogToRestore, sealKeyringKeys, sealKeysForJoin, storeKeyringLockboxes, warmKeyring, type GroupLockbox, type HostKeyring } from './log-service';
import { SIGNED_IN, deviceSubjectOf, holdsPageGrant, orgGroupGrantsOf, pageGrantsTo, principalOfSubject, type AuthorityRegisters } from './log-authority';
import { approvesNewcomers } from '../../contract/page-rules.ts';
import type { Tendril } from './tendril';

/** The scope a central-access keyring is admitted under (`keyring:central` names its keyrings). */
export const CENTRAL_KEYRING_SCOPE = 'central';
/** The role it holds: it reads and delivers keys (`courier`), never writes or admits. */
export const CENTRAL_KEYRING_ROLE = 'courier';

const RECORD_KEY = 'central_access';
const HEX = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The public keys of the keyring the host keeps for a page: what is admitted to its log. */
export interface CentralOffer {
  readonly keyring: string;
  readonly wrapKey: string;
  /** Kept only until Home opens this page: the device that links it asks again right after, and the host lets go. */
  readonly untilLinked?: true;
}
interface CentralRecord {
  /** `off`: the owner turned it off (or removed its keyring); no record means on (the default). */
  readonly state: 'on' | 'off';
  /** Off because the owner's account lets the host keep no key: on again once the account allows it. */
  readonly byAccount?: true;
  /** The person who turned it on for this very page: whatever their account chose, while the page is theirs. */
  readonly chosenBy?: string;
  /** The owner let the host keep one so that people who sign in through a link read at once: gone with the last such link, and then off as before. */
  readonly whileLinksOpen?: { readonly byAccount?: true };
  /** What its keys are derived under beside the secret: the page log's id, or a random one when the page had no log yet. */
  readonly logId?: string;
  readonly secret?: string;
  readonly keyring?: string;
  readonly wrapKey?: string;
}

/** The keyring the host keeps, while it keeps one. */
const keyringOfRecord = (r: CentralRecord | null): HostKeyring | null => r?.state === 'on' && r.secret && r.logId ? { secretHex: r.secret, saltHex: r.logId } : null;
const record = (t: Tendril): CentralRecord | null => t.db.get<CentralRecord | null>(RECORD_KEY, null);

/** Whether the page's owner turned the host's key off for this very page (not: for their whole account). */
export function centralTurnedOff(t: Tendril): boolean {
  const current = record(t);
  return current?.state === 'off' && !current.byAccount;
}

/** After the choice changed where nobody waits for it: tell the index (assistant-access.ts). */
const tellChoice = (t: Tendril): void => t.ctx.waitUntil(noteCentralChoice(t).catch((error: unknown) => { console.error('page choice not indexed', t.tid, error); }));

/** Whether the page log can carry central access: it has key groups and trusts the host's sign-ins; `signInEnters`: some get a role by signing in alone. */
async function eligibility(t: Tendril): Promise<{ logId: string; private: boolean; paranoid: boolean; signInEnters: boolean } | null> {
  const logId = pageLogId(t);
  if (logId === null) return null;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  return { logId, private: regs.groups.size > 0, paranoid: approvesNewcomers(regs) !== null, signInEnters: pageGrantsTo(regs, SIGNED_IN).length > 0 || orgGroupGrantsOf(regs).size > 0 };
}

/**
 * Forget the key when the page's owner lets the host keep none, unless they turned it on for this
 * very page: at once if their Home opens the page, else it stays until Home does. Answers whether
 * the host keeps a key now, and whether only until then.
 */
async function followOwner(t: Tendril, owner: PageOwner): Promise<{ readonly kept: boolean; readonly untilLinked: boolean }> {
  const current = record(t);
  if (!current?.secret || endSignInKey(t)) return { kept: false, untilLinked: false };
  if (owner.may || (current.chosenBy !== undefined && current.chosenBy === owner.person)) return { kept: true, untilLinked: false };
  if (await homeOpensPage(t, keyringOfRecord(current)!)) { forgetCentralAccess(t); return { kept: false, untilLinked: false }; }
  return { kept: true, untilLinked: true };
}

const whole = (r: CentralRecord | null): r is CentralRecord & Required<Pick<CentralRecord, 'secret' | 'logId' | 'keyring' | 'wrapKey'>> => Boolean(r?.secret && r.logId && r.keyring && r.wrapKey);
type HostedKeys = Awaited<ReturnType<typeof keyringPublicKeys>>;
/** The keyring that is being made for a page now. */
const making = new WeakMap<Tendril, Promise<HostedKeys>>();

/**
 * The keyring the owner's device admits (`{ keyring, wrapKey }`), or null: a public page, a
 * paranoid page, a log that waits to be restored, or central access turned off. A page with no log
 * yet has one too: the device that makes the log admits it there. Makes the secret on first ask,
 * unless the owner's account lets the host keep no key; `chosen`: the owner turns it on for this very page.
 * Undefined when the owner's choice isn't known now (`owner` null): their device then leaves the page's as it is.
 */
export async function centralAccessOffer(t: Tendril, { chosen = false, owner: asked = pageOwner(t) }: { readonly chosen?: boolean; readonly owner?: PageOwner | null | Promise<PageOwner | null> } = {}): Promise<CentralOffer | null | undefined> {
  const [at, owner] = await Promise.all([eligibility(t), asked]);
  if (owner === null) return undefined;
  const current = record(t);
  if ((at ? !at.private || at.paranoid : pageLogToRestore(t) !== null) || (current?.state === 'off' && !current.byAccount)) return null;
  const chosenBy = chosen && owner.person ? { chosenBy: owner.person } : {};
  if (whole(current)) {
    if (chosen) t.db.set(RECORD_KEY, { ...current, ...chosenBy } satisfies CentralRecord);
    const { kept, untilLinked } = await followOwner(t, owner);
    return kept ? { keyring: current.keyring, wrapKey: current.wrapKey, ...(untilLinked ? { untilLinked } : {}) } : null;
  }
  // Without the host's key, the page's link to Home opens it on a new device: only where Home has published the key pages link with
  const may = chosen || owner.may;
  const untilLinked = !may && !await homeInboxKey(t.env, t.db.get('owner_account', ''));
  if (!may && !untilLinked) {
    if (!current?.byAccount) t.db.set(RECORD_KEY, { state: 'off', byAccount: true } satisfies CentralRecord);
    return null;
  }
  // A page has one keyring: who asks while it is made, or was asking since before, is offered the same one
  const made = making.get(t);
  if (made || whole(record(t))) {
    await made;
    return centralAccessOffer(t, { chosen, owner });
  }
  const run = (async (): Promise<HostedKeys> => {
    const secret = HEX(crypto.getRandomValues(new Uint8Array(32)));
    const logId = at?.logId ?? HEX(crypto.getRandomValues(new Uint8Array(32)));
    const keys = await keyringPublicKeys({ secretHex: secret, saltHex: logId });
    t.db.set(RECORD_KEY, { state: 'on', logId, secret, keyring: keys.publicKeyHex, wrapKey: keys.wrapKeyHex, ...chosenBy } satisfies CentralRecord);
    return keys;
  })();
  making.set(t, run);
  const keys = await run.finally(() => making.delete(t));
  return { keyring: keys.publicKeyHex, wrapKey: keys.wrapKeyHex, ...(untilLinked ? { untilLinked } : {}) };
}

/** Central access as the owner sees it: on, off or unavailable (and why), and whether its keyring is on the log. */
export async function centralAccessStatus(t: Tendril): Promise<{
  state: 'on' | 'off' | 'unavailable';
  reason?: 'no_log' | 'public' | 'paranoid';
  onLog: boolean;
  keyring: string | null;
}> {
  const at = await eligibility(t);
  const current = record(t);
  const keyring = current?.state === 'on' ? current.keyring ?? null : null;
  let onLog = false;
  if (at && keyring) {
    const regs = await logServiceHost(t).service.authorityRegisters(at.logId);
    onLog = holdsPageGrant(regs, keyring, CENTRAL_KEYRING_ROLE);
  }
  if (!at) return { state: 'unavailable', reason: 'no_log', onLog, keyring };
  if (!at.private) return { state: 'unavailable', reason: 'public', onLog, keyring };
  if (at.paranoid) return { state: 'unavailable', reason: 'paranoid', onLog, keyring };
  return { state: current?.state === 'off' ? 'off' : 'on', onLog, keyring: current?.state === 'off' ? null : keyring };
}

/**
 * Turn central access off (the host forgets the secret at once; the owner's device removes the
 * keyring from the log, rotating the page keys) or on again (a fresh keyring the owner's device admits).
 */
export async function setCentralAccess(t: Tendril, on: boolean): Promise<void> {
  if (!on) { t.db.set(RECORD_KEY, { state: 'off' } satisfies CentralRecord); forgetKeyringSession(t); await noteCentralChoice(t); return; }
  const current = record(t);
  if (current?.state === 'off') t.db.del(RECORD_KEY);
  await centralAccessOffer(t, { chosen: true });
  await noteCentralChoice(t);
}

/**
 * The owner's account lets the host keep no key: forget this page's secret, at once if Home opens
 * the page, else as soon as it does. Answers whether the host still keeps it.
 */
export async function leaveCentralAccess(t: Tendril): Promise<boolean> {
  // The choice covers every page: also one they turned it on for before
  const current = record(t);
  if (current?.chosenBy) t.db.set(RECORD_KEY, { ...current, chosenBy: undefined } satisfies CentralRecord);
  const kept = await keepsCentralAccess(t);
  if (!record(t)) t.db.set(RECORD_KEY, { state: 'off', byAccount: true } satisfies CentralRecord);
  return kept;
}

/** Whether people get in through a link by signing in alone. An invite's link does not count: it carries the page keys. */
const signInLinksOpen = (t: Tendril): boolean => t.listLinks().some(link => link.role === 'guest'
  && (link.expires_at === null || link.expires_at > t.now()) && !t.db.get<string | null>(`link_invite:${link.id}`, null));

/** The last link people sign in through is gone: the key the owner let the host keep for it goes too. Answers whether it did just now. */
export function endSignInKey(t: Tendril): boolean {
  const before = record(t)?.whileLinksOpen;
  if (!before || signInLinksOpen(t)) return false;
  t.db.set(RECORD_KEY, { state: 'off', ...before } satisfies CentralRecord);
  forgetKeyringSession(t);
  tellChoice(t);
  return true;
}

/**
 * Whether somebody who gets in by signing in alone waits for a member's device: a private page whose
 * keys the host does not keep. Where signing in gives no role (a page that follows its owner's Home),
 * they ask to be let in, and whoever lets them in hands them the keys.
 */
export async function signInWaitsForMember(t: Tendril): Promise<boolean> {
  const at = await eligibility(t);
  return Boolean(at?.private && !at.paranoid && at.signInEnters && record(t)?.state === 'off');
}

/**
 * A link is about to let people in by signing in alone. On a private page whose keys the host does
 * not keep they would wait for a member's device, so whoever makes the link says what is to happen
 * (`keys`): `wait`, or `host`, the owner letting the host keep a key while such a link is open.
 * Without an answer the link is refused with the choice. Answers what to run once the link is there.
 */
export async function settleSignInLink(t: Tendril, keys: unknown, byOwner: boolean): Promise<() => Promise<void>> {
  if (keys === 'wait' || !await signInWaitsForMember(t)) return async () => {};
  if (keys !== 'host') {
    throw new HttpError(409, 'link_keys_choice', branded('Tendriller keeps no key to this page. People who come through this link by signing in can read it only once a device of a member is online. An invite link lets them in at once.'
      + (byOwner ? '' : ' To make this link anyway, send "keys": "wait"; only the owner, on the page itself, can let Tendriller keep a key.')));
  }
  if (!byOwner) throw new HttpError(403, 'link_keys_owner', branded('Only the page’s owner can let Tendriller keep a key to this page.'));
  return async () => {
    const byAccount = record(t)?.byAccount;
    await setCentralAccess(t, true);
    const current = record(t);
    if (current?.secret) t.db.set(RECORD_KEY, { ...current, whileLinksOpen: byAccount ? { byAccount } : {} } satisfies CentralRecord);
  };
}

/** Forget the secret at once. The owner's device or Home takes the keyring off the log, which replaces the page keys. */
function forgetCentralAccess(t: Tendril): void {
  if (record(t)?.state !== 'on') return;
  t.db.set(RECORD_KEY, { state: 'off', byAccount: true } satisfies CentralRecord);
  forgetKeyringSession(t);
}

/** Forget that central access was turned off: it is offered again, as on a new page. */
export function forgetCentralChoice(t: Tendril): void {
  if (record(t)?.state !== 'off') return;
  t.db.del(RECORD_KEY);
  tellChoice(t);
}

/** Whether the host holds a secret that opens this page; one its owner lets it keep only until Home opens the page goes here too. */
export async function keepsCentralAccess(t: Tendril): Promise<boolean> {
  return Boolean(record(t)?.secret) && (await followOwner(t, await pageOwner(t))).kept;
}

/** The page's log was deleted: the next one gets a keyring of its own. Turned off stays off. */
export function forgetCentralKey(t: Tendril): void {
  if (record(t)?.state === 'on') t.db.del(RECORD_KEY);
}

/**
 * After an authority change: forget the secret once its keyring left the log (removed by the
 * owner, or by paranoid mode), and otherwise seal keys to devices that joined without them.
 */
export function noteCentralAuthority(t: Tendril, after: Pick<AuthorityRegisters, 'revoked'>, before?: object): void {
  const current = record(t);
  if (!current?.secret || !current.keyring) return;
  if (after.revoked.has(principalOfSubject(deviceSubjectOf(current.keyring)))) { t.db.set(RECORD_KEY, { state: 'off' } satisfies CentralRecord); forgetKeyringSession(t); tellChoice(t); return; }
  // A change that only took people away (a roster member's removal reaching every team page) leaves
  // no one needing a key: no delivery, and no keyring boot to check that on each page
  if (before && onlyWithdrewImportedGrants(before, after)) return;
  scheduleCentralDelivery(t);
}

/**
 * Whether an authority change only moved imported lists (Home's, a team's roster) to cuts that took
 * grants away and changed nothing else: every imported grant after it held before, unchanged (so did every
 * device a delegation lists), and every other register is equal, but for groups now due a
 * rotation because someone who held their keys left (`staleGroups`, an owner device's duty, not the
 * keyring's). Anything else (an added or changed grant, a join, a wrap key, a group epoch or policy,
 * a rule) is not.
 */
export function onlyWithdrewImportedGrants(before: object, after: object): boolean {
  const b = before as Record<string, unknown>, a = after as Record<string, unknown>;
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  for (const key of keys) {
    // The authority time moves with every fact
    if (key === 'imports' || key === 'timeMs') continue;
    if (key === 'staleGroups' && b[key] instanceof Set && a[key] instanceof Set && [...b[key]].every(g => (a[key] as Set<unknown>).has(g))) continue;
    if (!sameValue(b[key], a[key])) return false;
  }
  const bi = b.imports as ReadonlyMap<string, Record<string, unknown>> | undefined, ai = a.imports as ReadonlyMap<string, Record<string, unknown>> | undefined;
  if (!(bi instanceof Map) || !(ai instanceof Map) || bi.size !== ai.size) return false;
  for (const [alias, imp] of ai) {
    const prior = bi.get(alias);
    if (!prior || prior.sourceLogId !== imp.sourceLogId || prior.viewName !== imp.viewName || prior.exporterHex !== imp.exporterHex) return false;
    if (!within(imp.grants ?? new Map(), prior.grants ?? new Map())) return false;
  }
  return true;
}

/** `small`'s entries are all in `big`, with equal values (Maps). */
function within(small: unknown, big: unknown): boolean {
  if (!(small instanceof Map) || !(big instanceof Map)) return small === big;
  for (const [k, v] of small) if (!big.has(k) || !sameValue(v, big.get(k))) return false;
  return true;
}

function sameValue(x: unknown, y: unknown): boolean {
  if (Object.is(x, y)) return true;
  if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
  if (x instanceof Map || y instanceof Map) {
    if (!(x instanceof Map) || !(y instanceof Map) || x.size !== y.size) return false;
    for (const [k, v] of x) if (!y.has(k) || !sameValue(v, y.get(k))) return false;
    return true;
  }
  if (x instanceof Set || y instanceof Set) {
    if (!(x instanceof Set) || !(y instanceof Set) || x.size !== y.size) return false;
    for (const v of x) if (!y.has(v)) return false;
    return true;
  }
  if (ArrayBuffer.isView(x) || ArrayBuffer.isView(y)) {
    if (!ArrayBuffer.isView(x) || !ArrayBuffer.isView(y) || x.byteLength !== y.byteLength) return false;
    const xb = new Uint8Array(x.buffer, x.byteOffset, x.byteLength), yb = new Uint8Array(y.buffer, y.byteOffset, y.byteLength);
    return xb.every((v, i) => v === yb[i]);
  }
  if (Array.isArray(x) !== Array.isArray(y)) return false;
  const xk = Object.keys(x), yk = Object.keys(y);
  if (xk.length !== yk.length) return false;
  return xk.every(k => Object.hasOwn(y, k) && sameValue((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
}

/** The page objects whose delivery an authority change scheduled and that has not started yet. */
const scheduled = new WeakSet<Tendril>();
/** Deliver once the service call that changed the authority has returned. */
export function scheduleCentralDelivery(t: Tendril): void {
  if (scheduled.has(t)) return;
  scheduled.add(t);
  t.ctx.waitUntil(Promise.resolve().then(() => {
    scheduled.delete(t);
    return deliverCentralKeys(t);
  }).then(() => {}, () => {}));
}

/** The central keyring as `regs` lets it act, or null: none kept, a paranoid page, or its role is gone. */
function deliveringKeyring(t: Tendril, regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'revoked' | 'rules' | 'ruleAt'>): HostKeyring | null {
  const keyring = centralKeyring(t, regs);
  return keyring && !regs.revoked.has(principalOfSubject(deviceSubjectOf(record(t)!.keyring!))) ? keyring : null;
}

/** A device asked for the attestation it joins with: take the page keys now, so its join finds them here. */
export function prepareCentralKeys(t: Tendril): void {
  const keyring = keyringOfRecord(record(t));
  // Without them the join takes them itself
  if (keyring) t.ctx.waitUntil(warmKeyring(t, keyring).catch((error: unknown) => { console.error('page keys not taken ahead of a join', t.tid, error); }));
}

/**
 * The page keys the central keyring seals a device that just joined (`deviceHex`, by the registers
 * its join left). The join's answer carries them (notary-log.ts), so a device alone with the host
 * reads at once, without another round trip for them; `store` keeps the log's copy, for the caller
 * to run after its answer. None when central access is off or its keyring not on the log. A key that
 * is not sealed here (or not stored) goes out with the next delivery (`scheduleCentralDelivery`).
 */
export async function centralKeysForJoin(t: Tendril, regs: AuthorityRegisters, deviceHex: string): Promise<{ readonly lockboxes: readonly GroupLockbox[]; store(): Promise<void> }> {
  const keyring = deliveringKeyring(t, regs);
  const lockboxes = keyring ? await sealKeysForJoin(t, keyring, regs, deviceHex).catch((error: unknown) => { console.error('page keys not sealed for a join', t.tid, error); return []; }) : [];
  return { lockboxes, store: async () => { if (keyring && lockboxes.length) await storeKeyringLockboxes(t, keyring, lockboxes).catch((error: unknown) => { console.error('page keys of a join not stored yet', t.tid, error); }); } };
}

/**
 * As the page's central keyring: seal the page keys to every member device that lacks them and
 * that each group's policy admits (log-service.ts `sealKeyringKeys`): devices of signed-in
 * accounts, and devices that joined with an open role, so a private page open to anyone with its
 * link reads without an owner online. Never on a paranoid page. Returns the lockboxes stored.
 */
export async function deliverCentralKeys(t: Tendril): Promise<number> {
  const current = record(t);
  const logId = pageLogId(t);
  const keyring = keyringOfRecord(current);
  if (!keyring || logId === null) return 0;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  if (approvesNewcomers(regs) !== null || !holdsPageGrant(regs, current!.keyring!, CENTRAL_KEYRING_ROLE)) return 0;
  return (await sealKeyringKeys(t, keyring, regs)).length;
}

/**
 * The central keyring while it holds its role on the page log (`regs`: the log's current
 * registers), for the host to act as the keyring (home-delegation.ts moves a page to Home's latest
 * cut with it). Never leaves this object.
 */
export function centralKeyring(t: Tendril, regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'revoked' | 'rules' | 'ruleAt'>): HostKeyring | null {
  const current = record(t);
  const keyring = keyringOfRecord(current);
  if (!keyring || !current?.keyring) return null;
  if (approvesNewcomers(regs) !== null || !holdsPageGrant(regs, current.keyring, CENTRAL_KEYRING_ROLE)) return null;
  return keyring;
}

/**
 * `GET|PUT|DELETE /log/central-access` for the page's owner (on the page origin, or from Home):
 * its status, turning it on (`PUT`), or off (`DELETE`). The owner's device or Home changes the log.
 */
export async function handleCentralAccess(t: Tendril, req: Request): Promise<Response> {
  if (req.method === 'GET') return json(await centralAccessStatus(t), 200, { 'Cache-Control': 'no-store' });
  if (req.method !== 'PUT' && req.method !== 'DELETE') throw new HttpError(405, 'method_not_allowed');
  await requireWritesOpen(t.env);
  if (req.method === 'PUT') {
    await readJson(req, 1024).catch(() => ({}));
    const at = await eligibility(t);
    if (!at?.private) throw new HttpError(409, 'central_access_unavailable', 'Central access is for private pages.');
    if (at.paranoid) throw new HttpError(409, 'central_access_paranoid', 'This page requires approval for every device (paranoid mode): the host keeps no key for it.');
  }
  await setCentralAccess(t, req.method === 'PUT');
  return json({ ...(await centralAccessStatus(t)), ...(req.method === 'PUT' ? { offer: await centralAccessOffer(t, { chosen: true }) } : {}) }, 200, { 'Cache-Control': 'no-store' });
}
