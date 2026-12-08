// Central access: the host as a key courier on a private page log (docs/design/HOME_KEYRING.md,
// "Central access").
//
// The page's Durable Object keeps one 32-byte secret per page log. The keyring it derives
// (contract/keyring.mjs; account `keyring:central`) is admitted by the owner's device as a
// `key-courier` with its wrap key in the same fact, so members seal it every epoch's keys like any
// member's. When a device of a signed-in account joins and lacks keys, the host opens the keys
// sealed to the keyring and seals them to that device (`storeLockboxes`): a new device of the
// account opens Home and the account's private pages with nothing else online.
//
// On by default for pages that trust the host's sign-ins (attested admission); paranoid (approval)
// pages never offer it. Removing the keyring from the log (the owner, from the page or from Home;
// turning paranoid mode on) rotates the page keys, and the host forgets the secret as soon as it
// sees the removal. The secret never leaves this object: not in a response, a log line or telemetry.

import { openGroupLockbox } from '@chronolog/peer-session';
import {
  createLogIdentity,
  groupAdmits,
  sealGroupLockbox,
  signHostRequest,
  type LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';
import { deriveKeyringSeeds } from '../../contract/keyring.mjs';
import { HttpError, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import { logServiceHost, pageLogId } from './log-service';
import type { Tendril } from './tendril';

/** The account a central-access keyring is admitted under. */
export const CENTRAL_KEYRING_ACCOUNT = 'keyring:central';
/** The role it holds: a writer that may also deliver keys (`deliver_keys`), never an admitter. */
export const CENTRAL_KEYRING_ROLE = 'key-courier';

const RECORD_KEY = 'central_access';
const HEX = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const BYTES = (hex: string) => Uint8Array.from(hex.match(/../gu) ?? [], b => parseInt(b, 16));
/** Lockboxes looked at in one delivery run at most: a run never holds the object for long. */
const DELIVERY_CHECKS_MAX = 2048;

interface CentralRecord {
  /** `off`: the owner turned it off (or removed its keyring); no record means on (the default). */
  readonly state: 'on' | 'off';
  /** The page log the secret is for; a page that got a new log gets a new secret. */
  readonly logId?: string;
  readonly secret?: string;
  readonly keyring?: string;
  readonly wrapKey?: string;
}

const record = (t: Tendril): CentralRecord | null => t.db.get<CentralRecord | null>(RECORD_KEY, null);

async function keyringIdentity(secretHex: string, logId: string): Promise<LogPrincipalIdentity> {
  const secret = BYTES(secretHex);
  try {
    const { signingSeed, wrapSeed } = await deriveKeyringSeeds(secret, logId);
    try { return createLogIdentity({ signingSeed, wrapSeed, accountId: CENTRAL_KEYRING_ACCOUNT }); } finally { signingSeed.fill(0); wrapSeed.fill(0); }
  } finally { secret.fill(0); }
}
const wipe = (identity: LogPrincipalIdentity) => { identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };

/** Whether the page log can carry central access: it has key groups and trusts the host's sign-ins. */
async function eligibility(t: Tendril): Promise<{ logId: string; private: boolean; paranoid: boolean } | null> {
  const logId = pageLogId(t);
  if (logId === null) return null;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  return { logId, private: regs.groups.size > 0, paranoid: regs.admissionMode === 'approval' };
}

/**
 * The keyring the owner's device admits (`{ keyring, wrapKey }`), or null: no log yet, a public
 * page, a paranoid page, or central access turned off. Makes the secret on first ask.
 */
export async function centralAccessOffer(t: Tendril): Promise<{ keyring: string; wrapKey: string } | null> {
  const at = await eligibility(t);
  const current = record(t);
  if (!at || !at.private || at.paranoid || current?.state === 'off') return null;
  if (current?.secret && current.logId === at.logId && current.keyring && current.wrapKey) return { keyring: current.keyring, wrapKey: current.wrapKey };
  const secret = HEX(crypto.getRandomValues(new Uint8Array(32)));
  const identity = await keyringIdentity(secret, at.logId);
  try {
    const next: CentralRecord = { state: 'on', logId: at.logId, secret, keyring: identity.publicKeyHex, wrapKey: HEX(identity.wrapPublicKey) };
    t.db.set(RECORD_KEY, next);
    return { keyring: next.keyring!, wrapKey: next.wrapKey! };
  } finally { wipe(identity); }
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
  const keyring = current?.state === 'on' && current.logId === at?.logId ? current.keyring ?? null : null;
  let onLog = false;
  if (at && keyring) {
    const regs = await logServiceHost(t).service.authorityRegisters(at.logId);
    onLog = regs.roles.has(keyring) && !regs.revoked.has(keyring);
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

/**
 * After a settled authority change: forget the secret once its keyring left the log (removed by the
 * owner, or by paranoid mode), and otherwise seal keys to devices that joined without them.
 */
export function noteCentralAuthority(t: Tendril, after: { readonly revoked: ReadonlySet<string> }): void {
  const current = record(t);
  if (!current?.secret || !current.keyring) return;
  if (after.revoked.has(current.keyring)) { t.db.set(RECORD_KEY, { state: 'off' } satisfies CentralRecord); return; }
  scheduleCentralDelivery(t);
}

const scheduled = new WeakSet<Tendril>();
/** Deliver once the service call that changed the authority has returned. */
export function scheduleCentralDelivery(t: Tendril): void {
  if (scheduled.has(t)) return;
  scheduled.add(t);
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => {
    scheduled.delete(t);
    return deliverCentralKeys(t);
  }).then(() => undefined, () => undefined));
}

/**
 * As the page's central keyring: seal each key group epoch it holds to every current member device
 * of a signed-in account (keyrings aside) that the group's policy admits and that has no lockbox for
 * it yet. A writer in a hidden-sender group's current epoch needs a pseudonym, which an
 * administrator's device lists with its lockbox: those wait for one. Returns the lockboxes stored.
 */
export async function deliverCentralKeys(t: Tendril): Promise<number> {
  const current = record(t);
  const logId = pageLogId(t);
  if (!current?.secret || current.state !== 'on' || logId === null || current.logId !== logId) return 0;
  const service = logServiceHost(t).service;
  const regs = await service.authorityRegisters(logId);
  if (regs.admissionMode === 'approval' || regs.roles.get(current.keyring!) !== CENTRAL_KEYRING_ROLE || regs.revoked.has(current.keyring!)) return 0;
  const genesis = await service.genesisOf(logId);
  const keyring = await keyringIdentity(current.secret, logId);
  try {
    const hardened = (genesis as { trustAxes?: { metadata?: string } }).trustAxes?.metadata === 'hardened';
    const sign = <B>(action: 'fetch_lockbox' | 'store_lockboxes', body: B) =>
      signHostRequest({ action, logId, body, issuedAtMs: t.now(), signer: keyring });
    const fetchBox = (group: string, epoch: number, recipientHex: string) =>
      service.fetchLockbox(logId, group, epoch, recipientHex, hardened ? { reader: sign('fetch_lockbox', { group, epoch, recipientHex }) } : undefined);
    const devices = new Set<string>();
    for (const pk of new Set([...regs.roles.keys(), ...regs.settledJoins.keys(), ...regs.openJoins.keys()])) {
      if (pk === keyring.publicKeyHex || regs.revoked.has(pk) || !regs.wrapKeys.has(pk)) continue;
      const account = regs.accounts.get(pk) ?? regs.settledJoins.get(pk);
      if (account === undefined || account.startsWith('keyring:')) continue;
      devices.add(pk);
    }
    const lockboxes = [];
    let checks = 0;
    for (const [group, g] of regs.groups) {
      const recipients = [...devices].filter(pk => groupAdmits(regs, genesis, group, pk));
      if (!recipients.length) continue;
      for (let epoch = 1; epoch <= g.currentEpoch; epoch++) {
        const commitment = g.commitments.get(epoch);
        const hidden = epoch === g.currentEpoch && (g.pseudonyms.get(epoch)?.size ?? 0) > 0;
        const missing: string[] = [];
        for (const pk of recipients) {
          if (++checks > DELIVERY_CHECKS_MAX) break;
          if (hidden && regs.roles.get(pk) !== 'reader') continue;
          if ((await fetchBox(group, epoch, pk)) === null) missing.push(pk);
        }
        if (!missing.length || commitment === undefined) continue;
        const own = await fetchBox(group, epoch, keyring.publicKeyHex);
        if (own === null || own.keyCommitment !== commitment) continue;
        let epochKey: Uint8Array;
        try { ({ epochKey } = await openGroupLockbox({ logId, lockbox: own, identity: keyring })); } catch { continue; }
        try {
          for (const pk of missing) {
            lockboxes.push(await sealGroupLockbox({
              logId, group, epoch, epochKey, recipientPublicKeyHex: pk, recipientWrapPublicKey: BYTES(regs.wrapKeys.get(pk)!),
            }));
          }
        } finally { epochKey.fill(0); }
      }
    }
    for (let i = 0; i < lockboxes.length; i += 64) {
      const res = await service.storeLockboxes(logId, sign('store_lockboxes', { lockboxes: lockboxes.slice(i, i + 64) }));
      if (!res.ok) throw new Error(`central access delivery refused: ${res.reason}`);
    }
    return lockboxes.length;
  } finally { wipe(keyring); }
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
