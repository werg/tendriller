import { CONNECTIONS_PER_DEVICE, PEER_DIRECTORY_LIMITS } from '../../contract/discovery.mjs';
import { PEER_INVITATION_LIMITS } from '../../contract/invitations.mjs';
import { PEER_RENDEZVOUS_LIMITS } from '../../contract/peers.mjs';
import { PEER_RELAY_LIMITS } from '../../contract/relay.mjs';
import { participantIdentity, type Principal } from './access';
import { readControlState } from './control/replay';
import { isReader } from './control/state';
import { HttpError } from './http';
import { listHubSubscribers } from './hub-streams';
import type { Tendril } from './tendril';

/**
 * Participation capacity: the one admission rule for every peer-host resource a participant holds.
 *
 * A resource (`sync` rounds in flight, discovery `presence`, invitation `listener`s, `relay`
 * sessions, pending `rendezvous`) is charged to a budget key (`participantIdentity(...).budget`:
 * the human account, an unclaimed page's creating agent, or `public:<page>` for the page's
 * anonymous visitors). A budget may hold `perBudget` units plus `perDevice` for each of its
 * devices the page's verified control state admits as a reader, so an account with 30 admitted
 * devices keeps all 30 online while an unadmitted account or a freshly minted one stays at
 * `perBudget`. `public:<page>` is an ordinary budget with `perDevice = 0` and its own pool
 * (`publicPool`): anonymous visitors never consume the page pool the participants share, and
 * members never wait behind them. The page pool is `page + pagePerParticipant × participants
 * online`, at most `pageMax`, so relay and rendezvous cost grows with N online, not N² (a peer
 * links at most 8 neighbours, `session/overlay.mjs`).
 *
 * The device count is read only when a budget already holds `perBudget` units, so ordinary
 * requests pay nothing for it. Account request-rate charging derives from the same key
 * (`chargesOwner`, `traffic-budget.ts`). Mailbox storage shares follow the same split
 * (`MAILBOX_SHARES`, `mailbox.ts`).
 */
export type Resource = 'sync' | 'presence' | 'listener' | 'relay' | 'rendezvous';

export interface Allowance {
  readonly perBudget: number;
  readonly perDevice: number;
  readonly publicPool: number;
  readonly page: number;
  readonly pagePerParticipant: number;
  readonly pageMax: number;
}

/** Every resource's allowance. Not frozen so tests can exercise refusals with small numbers. */
export const ALLOWANCES: Record<Resource, Allowance> = {
  // Every tab holds its own sync link: `perDevice` covers CONNECTIONS_PER_DEVICE tabs of a device.
  sync: { perBudget: 8, perDevice: CONNECTIONS_PER_DEVICE, publicPool: 64, page: 64, pagePerParticipant: 2, pageMax: 512 },
  presence: {
    perBudget: PEER_DIRECTORY_LIMITS.peersPerPrincipal, perDevice: PEER_DIRECTORY_LIMITS.peersPerDevice,
    publicPool: PEER_DIRECTORY_LIMITS.peersPerPrincipal, page: PEER_DIRECTORY_LIMITS.peers, pagePerParticipant: 0, pageMax: PEER_DIRECTORY_LIMITS.peers,
  },
  listener: {
    perBudget: PEER_INVITATION_LIMITS.listenersPerPrincipal, perDevice: PEER_INVITATION_LIMITS.listenersPerDevice,
    publicPool: PEER_INVITATION_LIMITS.listenersPerPrincipal, page: PEER_INVITATION_LIMITS.listeners, pagePerParticipant: 0, pageMax: PEER_INVITATION_LIMITS.listeners,
  },
  relay: {
    perBudget: PEER_RELAY_LIMITS.sessionsPerPrincipal, perDevice: PEER_RELAY_LIMITS.sessionsPerDevice,
    publicPool: PEER_RELAY_LIMITS.sessionsPerPrincipal, page: PEER_RELAY_LIMITS.sessions,
    pagePerParticipant: PEER_RELAY_LIMITS.sessionsPerParticipant, pageMax: PEER_RELAY_LIMITS.maxSessions,
  },
  rendezvous: {
    perBudget: PEER_RENDEZVOUS_LIMITS.sessions, perDevice: PEER_RENDEZVOUS_LIMITS.sessionsPerDevice,
    publicPool: PEER_RENDEZVOUS_LIMITS.sessions, page: PEER_RENDEZVOUS_LIMITS.pageSessions,
    pagePerParticipant: PEER_RENDEZVOUS_LIMITS.pageSessionsPerParticipant, pageMax: PEER_RENDEZVOUS_LIMITS.maxPageSessions,
  },
};

/** Seconds a participant refused for capacity waits (`Retry-After`). */
export const PARTICIPANT_RETRY_AFTER_SECONDS = 2;
export const RETRY_AFTER: Readonly<Record<Resource, number>> = { sync: 1, presence: 2, listener: 2, relay: 2, rendezvous: 2 };

/** Whether a budget key is the page's anonymous visitors' (no owner charge, no devices, own pool). */
export const isPublicBudget = (budget: string): boolean => budget.startsWith('public:');
/** Whether traffic charged to `budget` also charges the page owner's account request rate. */
export const chargesOwner = (budget: string | null): boolean => budget !== null && !isPublicBudget(budget);

/** Device keys whose admission counts toward `budget`, at most this many (bounds the scan). */
const MAX_COUNTED_DEVICES = 1024;
const hexOfBase64Url = (value: string): string | null => {
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return binary.length === 1952 ? Array.from(binary, char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('') : null;
  } catch { return null; }
};

/** The budget's devices that the current control state admits as readers. */
export async function admittedDevices(t: Tendril, budget: string): Promise<number> {
  const state = await readControlState(t).catch(() => null);
  if (!state) return 0;
  const keys: string[] = [];
  const owner = t.db.get<string | null>('owner_account', null);
  if (budget.startsWith('account:')) {
    const accountId = budget.slice('account:'.length);
    for (const row of t.db.all<{ public_key: string }>('SELECT public_key FROM member_accounts WHERE account_id = ? LIMIT ?', accountId, MAX_COUNTED_DEVICES))
      keys.push(row.public_key);
    // The owner account's budget also carries its agents (`participantIdentity`).
    if (accountId === owner) for (const row of t.db.all<{ public_key: string }>('SELECT public_key FROM agent_grants LIMIT ?', MAX_COUNTED_DEVICES)) {
      const hex = hexOfBase64Url(row.public_key);
      if (hex) keys.push(hex);
    }
  } else if (budget.startsWith('agent:')) {
    const row = t.db.one<{ public_key: string }>('SELECT public_key FROM agent_grants WHERE agent_id = ?', budget.slice('agent:'.length));
    const hex = row ? hexOfBase64Url(row.public_key) : null;
    if (hex) keys.push(hex);
  }
  // `public:<page>` (anonymous visitors) has no attributable devices.
  return new Set(keys.filter(key => isReader(state, key, t.now()))).size;
}

/** Participants online on this page: open discovery subscriptions (sockets and hub streams). */
export function onlineParticipants(t: Tendril): number {
  let count = 0;
  for (const ws of t.ctx.getWebSockets('peer-discovery')) if (ws.readyState === WebSocket.READY_STATE_OPEN) count++;
  return count + listHubSubscribers(t, 'peer-discovery').length;
}

/** The page pool of `resource` the participants' budgets share: grows with participants online. */
export function pagePool(t: Tendril, resource: Resource): number {
  const a = ALLOWANCES[resource];
  return Math.min(a.pageMax, Math.max(a.page, a.page + a.pagePerParticipant * (a.pagePerParticipant ? onlineParticipants(t) : 0)));
}

/** Units of `resource` one budget may hold: `perBudget + perDevice × admitted devices`, or the public pool. */
export async function budgetCap(t: Tendril, budget: string, resource: Resource): Promise<number> {
  const a = ALLOWANCES[resource];
  if (isPublicBudget(budget)) return a.publicPool;
  return a.perBudget + (a.perDevice > 0 ? a.perDevice * await admittedDevices(t, budget) : 0);
}

/** Units held: per budget, and page-wide (participants' budgets only), each a set of unit keys. */
interface Held { readonly byBudget: ReadonlyMap<string, ReadonlySet<string>>; readonly page: ReadonlySet<string> }

/**
 * Whether `budget` may take one more unit. Synchronous (`true`/`false`) whenever the device count
 * is not needed, so a unit admitted on the fast path is taken before any other request runs;
 * otherwise a promise, judged again on the counts after the device count is read.
 */
function admits(t: Tendril, resource: Resource, budget: string, unit: string | undefined, held: () => Held): boolean | Promise<boolean> {
  const a = ALLOWANCES[resource];
  const fits = (h: Held, devices: number) => {
    const mine = h.byBudget.get(budget);
    if (unit !== undefined && mine?.has(unit)) return true;
    const n = mine?.size ?? 0;
    if (isPublicBudget(budget)) return n < a.publicPool;
    return (unit !== undefined && h.page.has(unit) || h.page.size < pagePool(t, resource)) && n < a.perBudget + a.perDevice * devices;
  };
  if (fits(held(), 0)) return true;
  if (isPublicBudget(budget) || a.perDevice <= 0 || (held().byBudget.get(budget)?.size ?? 0) < a.perBudget) return false;
  return admittedDevices(t, budget).then(devices => fits(held(), devices));
}

export interface Lease { readonly ok: true; readonly budget: string; release(): void }
export interface Refusal { readonly ok: false; readonly resource: Resource; readonly retryAfterSeconds: number }

/** Units held in memory (resources without a durable holder such as a hibernatable socket), per budget. */
const tracked = new WeakMap<Tendril, Map<Resource, Map<string, number>>>();
function trackedHeld(t: Tendril, resource: Resource): Map<string, number> {
  let byResource = tracked.get(t);
  if (!byResource) tracked.set(t, byResource = new Map());
  let held = byResource.get(resource);
  if (!held) byResource.set(resource, held = new Map());
  return held;
}

export interface Holder { readonly principal: Principal; readonly unit?: string }

/**
 * Take one unit of `resource` for `principal`.
 *
 * Without `holders`, the unit is tracked in memory until `release()`. With `holders` (the
 * principals of the units currently held, e.g. from hibernatable socket attachments, which
 * survive hibernation), the caller's own record is the unit: it is released by removing that
 * record, and `release()` does nothing. Holders with the same `unit` key are one unit (two
 * sockets of one relay session are one session); joining a `unit` that already exists adds
 * nothing to the page pool, and joining one the budget already holds is always admitted.
 */
export function lease(t: Tendril, principal: Principal, resource: Resource, holders?: Iterable<Holder>, unit?: string): Promise<Lease | Refusal> {
  const budget = participantIdentity(t, principal).budget;
  const counted = holders && [...holders];
  const held = (): Held => {
    const byBudget = new Map<string, Set<string>>(), page = new Set<string>();
    const add = (key: string, id: string) => {
      let set = byBudget.get(key);
      if (!set) byBudget.set(key, set = new Set());
      set.add(id);
      if (!isPublicBudget(key)) page.add(id);
    };
    if (!counted) {
      for (const [key, n] of trackedHeld(t, resource)) for (let i = 0; i < n; i++) add(key, `${key}#${i}`);
    } else {
      counted.forEach((holder, index) => {
        let key: string;
        try { key = participantIdentity(t, holder.principal).budget; } catch { return; }
        add(key, holder.unit ?? `#${index}`);
      });
    }
    return { byBudget, page };
  };
  const take = (admitted: boolean): Lease | Refusal => {
    if (!admitted) return { ok: false, resource, retryAfterSeconds: RETRY_AFTER[resource] };
    return counted ? { ok: true, budget, release() {} } : trackUnit(t, resource, budget);
  };
  const admitted = admits(t, resource, budget, unit, held);
  // The fast path takes its unit synchronously: no request can interleave before it is counted.
  return typeof admitted === 'boolean' ? Promise.resolve(take(admitted)) : admitted.then(take);
}

function trackUnit(t: Tendril, resource: Resource, budget: string): Lease {
  const units = trackedHeld(t, resource);
  units.set(budget, (units.get(budget) ?? 0) + 1);
  let released = false;
  return {
    ok: true, budget,
    release() {
      if (released) return;
      released = true;
      const n = (units.get(budget) ?? 1) - 1;
      if (n > 0) units.set(budget, n); else units.delete(budget);
    },
  };
}

/** `lease`, throwing a 429 with `Retry-After` on refusal. */
export async function requireLease(
  t: Tendril, principal: Principal, resource: Resource, holders: Iterable<Holder> | undefined,
  code: string, message?: string, unit?: string,
): Promise<Lease> {
  const result = await lease(t, principal, resource, holders, unit);
  if (!result.ok) throw new HttpError(429, code, message, undefined, { 'Retry-After': String(result.retryAfterSeconds) });
  return result;
}

/**
 * Mailbox storage shares (`mailbox.ts`), as fractions of the mailbox: a member-uploader holds at
 * most `member` of it; anonymous `openWrite` contributors share one `publicPool` (minting keys
 * never buys more), within which each signed author holds at most `publicAuthor`. Anonymous
 * writes evict only inside the public pool, so they can never evict member ops.
 */
export const MAILBOX_SHARES = Object.freeze({ member: 1 / 2, publicPool: 1 / 4, publicAuthor: 1 / 64 });
