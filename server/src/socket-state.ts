import type { Principal } from './access';
import type { Tendril } from './tendril';

const PREFIX = 'socket_state:';
const STORED_KINDS = new Set(['peer-relay', 'peer-discovery', 'peer-invitations', 'rendezvous', 'log-signals']);
interface Reference { kind: string; stateRef: string }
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
  if (!reference(prior)) pruneSocketAttachments(t);
  const stateRef = reference(prior) && prior.kind === value.kind ? prior.stateRef : crypto.randomUUID();
  if (reference(prior) && prior.stateRef !== stateRef) t.db.del(PREFIX + prior.stateRef);
  t.db.set(PREFIX + stateRef, value);
  ws.serializeAttachment({ ...retained, kind: value.kind, stateRef });
}

/** Relay receipts change per packet; their durable socket attachment needs no SQLite write. */
export function retainSocketAttachment(ws: WebSocket, retained: object): void {
  const prior = ws.deserializeAttachment();
  if (!reference(prior)) throw new Error('Missing durable socket state');
  ws.serializeAttachment({ ...retained, kind: prior.kind, stateRef: prior.stateRef });
}

export function deleteSocketAttachment(t: Tendril, ws: WebSocket): void {
  const value = ws.deserializeAttachment();
  if (reference(value)) t.db.del(PREFIX + value.stateRef);
  ws.serializeAttachment(null);
}

/** A wake or new connection can follow an unobserved close. Keep only recoverable socket state. */
export function pruneSocketAttachments(t: Tendril): void {
  const active = new Set(t.ctx.getWebSockets().flatMap(ws => {
    const value = ws.deserializeAttachment();
    return reference(value) ? [PREFIX + value.stateRef] : [];
  }));
  for (const { k } of t.db.all<{ k: string }>("SELECT k FROM meta WHERE k GLOB 'socket_state:*'")) {
    if (!active.has(k)) t.db.del(k);
  }
}
