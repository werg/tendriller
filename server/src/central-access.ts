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

import { HttpError, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import { keyringPublicKeys, logServiceHost, pageLogId, pageLogToRestore, sealKeyringKeys, type GroupLockbox, type HostKeyring } from './log-service';
import { holdsPageGrant, type AuthorityRegisters } from './log-authority';
import type { Tendril } from './tendril';

/** The scope a central-access keyring is admitted under (`keyring:central` names its keyrings). */
export const CENTRAL_KEYRING_SCOPE = 'central';
/** The role it holds: it reads and delivers keys (`courier`), never writes or admits. */
export const CENTRAL_KEYRING_ROLE = 'courier';

const RECORD_KEY = 'central_access';
const HEX = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The public keys of the keyring the host keeps for a page: what is admitted to its log. */
export interface CentralOffer { readonly keyring: string; readonly wrapKey: string }
interface CentralRecord {
  /** `off`: the owner turned it off (or removed its keyring); no record means on (the default). */
  readonly state: 'on' | 'off';
  /** What its keys are derived under beside the secret: the page log's id, or a random one when the page had no log yet. */
  readonly logId?: string;
  readonly secret?: string;
  readonly keyring?: string;
  readonly wrapKey?: string;
}

const record = (t: Tendril): CentralRecord | null => t.db.get<CentralRecord | null>(RECORD_KEY, null);

/** Whether the page log can carry central access: it has key groups and trusts the host's sign-ins. */
async function eligibility(t: Tendril): Promise<{ logId: string; private: boolean; paranoid: boolean } | null> {
  const logId = pageLogId(t);
  if (logId === null) return null;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  return { logId, private: regs.groups.size > 0, paranoid: regs.admissionMode === 'approval' };
}

/**
 * The keyring the owner's device admits (`{ keyring, wrapKey }`), or null: a public page, a
 * paranoid page, a log that waits to be restored, or central access turned off. A page with no log
 * yet has one too: the device that makes the log admits it there. Makes the secret on first ask.
 */
export async function centralAccessOffer(t: Tendril): Promise<CentralOffer | null> {
  const at = await eligibility(t);
  const current = record(t);
  if ((at ? !at.private || at.paranoid : pageLogToRestore(t) !== null) || current?.state === 'off') return null;
  if (current?.secret && current.keyring && current.wrapKey) return { keyring: current.keyring, wrapKey: current.wrapKey };
  const secret = HEX(crypto.getRandomValues(new Uint8Array(32)));
  const logId = at?.logId ?? HEX(crypto.getRandomValues(new Uint8Array(32)));
  const keys = await keyringPublicKeys({ secretHex: secret, saltHex: logId });
  const next: CentralRecord = { state: 'on', logId, secret, keyring: keys.publicKeyHex, wrapKey: keys.wrapKeyHex };
  t.db.set(RECORD_KEY, next);
  return { keyring: keys.publicKeyHex, wrapKey: keys.wrapKeyHex };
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
  if (!on) { t.db.set(RECORD_KEY, { state: 'off' } satisfies CentralRecord); return; }
  const current = record(t);
  if (current?.state === 'off') t.db.del(RECORD_KEY);
  await centralAccessOffer(t);
}

/** The page's log was deleted: the next one gets a keyring of its own. Turned off stays off. */
export function forgetCentralKey(t: Tendril): void {
  if (record(t)?.state === 'on') t.db.del(RECORD_KEY);
}

/**
 * After an authority change: forget the secret once its keyring left the log (removed by the
 * owner, or by paranoid mode), and otherwise seal keys to devices that joined without them.
 */
export function noteCentralAuthority(t: Tendril, after: { readonly revoked: ReadonlySet<string> }, before?: object): void {
  const current = record(t);
  if (!current?.secret || !current.keyring) return;
  if (after.revoked.has(current.keyring)) { t.db.set(RECORD_KEY, { state: 'off' } satisfies CentralRecord); return; }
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

const DELIVERY_DEADLINE = 'central_delivery_due';
export const centralDue = (t:Tendril) => t.db.get<number|null>(DELIVERY_DEADLINE,null);
export function scheduleCentralAt(t:Tendril, at:number) {
  const prev=centralDue(t);
  if(prev===null || at<prev) { t.db.set(DELIVERY_DEADLINE,at); t.scheduleAlarm(); }
}
export async function deliverCentralIfDue(t:Tendril) {
  const at=centralDue(t);
  if(at!==null && at<=t.now()) { t.db.del(DELIVERY_DEADLINE); await deliverCentralKeys(t); }
}

/** Per page object: the delivery an authority change scheduled that has not started yet. */
const scheduled = new WeakMap<Tendril, Promise<readonly GroupLockbox[]>>();
/** Per page object: the latest delivery scheduled (started or not), until it ends. */
const latest = new WeakMap<Tendril, Promise<readonly GroupLockbox[]>>();
/** Deliver once the service call that changed the authority has returned. */
export function scheduleCentralDelivery(t: Tendril): void {
  if (scheduled.has(t)) return;
  const delivery: Promise<readonly GroupLockbox[]> = new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => {
    scheduled.delete(t);
    return sealCentralKeys(t);
  }).catch(() => []).finally(() => { if (latest.get(t) === delivery) latest.delete(t); });
  scheduled.set(t, delivery);
  latest.set(t, delivery);
  t.ctx.waitUntil(delivery.then(() => undefined));
}

/**
 * The page keys the central keyring seals a device that just joined (`deviceHex`): the delivery its
 * admission scheduled, awaited, and its lockboxes for that device. The join's answer carries them
 * (notary-log.ts), so a device alone with the host reads at once, without another round trip for
 * them: the same sealing the delivery does anyway, only answered sooner. None when central access
 * is off or its keyring not on the log.
 */
export async function centralKeysFor(t: Tendril, deviceHex: string): Promise<readonly GroupLockbox[]> {
  const delivery = latest.get(t);
  return delivery ? (await delivery).filter(lb => lb.recipientHex === deviceHex) : [];
}

/**
 * As the page's central keyring: seal the page keys to every member device that lacks them and
 * that each group's policy admits (log-service.ts `sealKeyringKeys`): devices of signed-in
 * accounts, and devices that joined with an open role, so a private page open to anyone with its
 * link reads without an owner online. Never on a paranoid page. Returns the lockboxes stored.
 */
export async function deliverCentralKeys(t: Tendril): Promise<number> {
  return (await sealCentralKeys(t)).length;
}

/** `deliverCentralKeys`, answering the lockboxes stored. */
async function sealCentralKeys(t: Tendril): Promise<readonly GroupLockbox[]> {
  const current = record(t);
  const logId = pageLogId(t);
  if (!current?.secret || !current.logId || current.state !== 'on' || logId === null) return [];
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  if (regs.admissionMode === 'approval' || !holdsPageGrant(regs, current.keyring!, CENTRAL_KEYRING_ROLE)) return [];
  return sealKeyringKeys(t, { secretHex: current.secret, saltHex: current.logId });
}

/**
 * The central keyring while it holds its role on the page log (`regs`: the log's current
 * registers), for the host to act as the keyring (home-delegation.ts moves a page to Home's latest
 * cut with it). Never leaves this object.
 */
export function centralKeyring(t: Tendril, regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'revoked' | 'admissionMode'>): HostKeyring | null {
  const current = record(t);
  if (!current?.secret || !current.logId || current.state !== 'on' || !current.keyring) return null;
  if (regs.admissionMode === 'approval' || !holdsPageGrant(regs, current.keyring, CENTRAL_KEYRING_ROLE)) return null;
  return { secretHex: current.secret, saltHex: current.logId };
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
  return json({ ...(await centralAccessStatus(t)), ...(req.method === 'PUT' ? { offer: await centralAccessOffer(t) } : {}) }, 200, { 'Cache-Control': 'no-store' });
}
