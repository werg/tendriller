import type { Principal } from './access';
import type { Tendril } from './tendril';
import { releaseRelayLease } from './billing/entitlements';

const PREFIX = 'socket_state:';
const STORED_KINDS = new Set(['peer-relay', 'peer-discovery', 'peer-invitations', 'rendezvous', 'log-signals']);
interface Reference { kind: string; stateRef: string }
interface StoredState { kind: string; session?: string }
const pruning = new WeakMap<Tendril, Promise<boolean>>();
const acquiring = new WeakMap<Tendril, Map<string, number>>();
export interface SocketAuthority { kind?: string; principal?: Principal; agentId?: string; peerId?: string; remotePeerId?: string }

function reference(value: unknown): value is Reference {
  return !!value && typeof value === 'object' && typeof (value as Reference).kind === 'string'
    && typeof (value as Reference).stateRef === 'string' && /^[0-9a-f-]{36}$/.test((value as Reference).stateRef);
}

/** Resolve the full admitted identities after hibernation, including for revocation scans. */
export function readSocketAttachment<T = SocketAuthority>(t: Tendril, ws: WebSocket): T | null {
  const value = ws.deserializeAttachment();
  if (!reference(value)) return STORED_KINDS.has(value?.kind) ? null : value as T ?? null;
  const stored = t.db.get<{ kind: string } | null>(PREFIX + value.stateRef, null);
  if (!stored || stored.kind !== value.kind) return null;
  const { stateRef: _stateRef, ...retained } = value;
  return { ...stored, ...retained } as T;
}

/**
 * Large immutable identities and bounded invitation state belong in durable storage.
 * Only a short reference and explicitly retained hot counters enter our 2 KiB attachment budget.
 * This stays below Cloudflare's 16,384-byte platform limit, even with full relay credit.
 */
export function writeSocketAttachment<T extends { kind: string }>(t: Tendril, ws: WebSocket, value: T, retained: object = {}): void {
  const prior = ws.deserializeAttachment();
  const stateRef = reference(prior) && prior.kind === value.kind ? prior.stateRef : crypto.randomUUID();
  if (reference(prior) && prior.stateRef !== stateRef && prior.kind !== 'peer-relay') t.db.del(PREFIX + prior.stateRef);
  t.db.set(PREFIX + stateRef, value);
  ws.serializeAttachment({ ...retained, kind: value.kind, stateRef });
  if (!reference(prior) || prior.stateRef !== stateRef) t.ctx.waitUntil(pruneSocketAttachments(t));
}

/** Relay receipts change per packet; their durable socket attachment needs no SQLite write. */
export function retainSocketAttachment(ws: WebSocket, retained: object): void {
  const prior = ws.deserializeAttachment();
  if (!reference(prior)) throw new Error('Missing durable socket state');
  ws.serializeAttachment({ ...retained, kind: prior.kind, stateRef: prior.stateRef });
}

export function deleteSocketAttachment(t: Tendril, ws: WebSocket): void {
  const value = ws.deserializeAttachment();
  // The relay's last record is its retryable lease-release intent. A failed D1
  // release must not forget a reservation after either a close or a restart.
  if (reference(value) && value.kind !== 'peer-relay') t.db.del(PREFIX + value.stateRef);
  ws.serializeAttachment(null);
}

/** Keep release intent while a fourth lane's D1 reservation may still commit. */
export function holdRelayLease(t: Tendril, session: string): () => void {
  let sessions = acquiring.get(t);
  if (!sessions) acquiring.set(t, sessions = new Map());
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const remaining = (sessions.get(session) ?? 1) - 1;
    if (remaining) sessions.set(session, remaining);
    else sessions.delete(session);
    if (!sessions.size) acquiring.delete(t);
    t.ctx.waitUntil(pruneSocketAttachments(t));
  };
}

/** A wake or new connection can follow an unobserved close. Drain exact orphan leases first. */
export function pruneSocketAttachments(t: Tendril): Promise<boolean> {
  const previous = pruning.get(t);
  const work = previous ? previous.then(() => prune(t), () => prune(t)) : prune(t);
  pruning.set(t, work);
  const finished = () => { if (pruning.get(t) === work) pruning.delete(t); };
  void work.then(finished, finished);
  return work;
}

async function prune(t: Tendril): Promise<boolean> {
  const active = new Set<string>(), liveSessions = new Set<string>();
  for (const ws of t.ctx.getWebSockets()) {
    const value = ws.deserializeAttachment();
    if (!reference(value)) continue;
    const key = PREFIX + value.stateRef;
    active.add(key);
    const stored = t.db.get<StoredState | null>(key, null);
    if (stored?.kind === 'peer-relay' && typeof stored.session === 'string') liveSessions.add(stored.session);
  }
  const orphanSessions = new Map<string, string[]>();
  for (const { k } of t.db.all<{ k: string }>("SELECT k FROM meta WHERE k GLOB 'socket_state:*'")) {
    if (active.has(k)) continue;
    const stored = t.db.get<StoredState | null>(k, null);
    if (stored?.kind === 'peer-relay' && typeof stored.session === 'string' && acquiring.get(t)?.has(stored.session)) continue;
    if (stored?.kind === 'peer-relay' && typeof stored.session === 'string' && !liveSessions.has(stored.session)) {
      const keys = orphanSessions.get(stored.session) ?? [];
      keys.push(k);
      orphanSessions.set(stored.session, keys);
    } else {
      // Another attached lane retains the live session and its release intent.
      t.db.del(k);
    }
  }
  let released = true;
  for (const [session, keys] of orphanSessions) {
    if (await releaseRelayLease(t.env, session, t.tid)) {
      for (const key of keys) t.db.del(key);
    } else {
      released = false;
    }
  }
  return released;
}
