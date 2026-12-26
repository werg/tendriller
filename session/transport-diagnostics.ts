import type {
  TransportDiagnosticConnection,
  TransportDiagnosticOptions,
  TransportDiagnosticReport,
  TransportDiagnosticSource,
  TransportDiagnostics,
  TransportPeer,
  TransportPeerDescription,
} from '../contract/transport-diagnostics.d.mts';

export type {
  TransportDiagnosticConnection,
  TransportDiagnosticOptions,
  TransportDiagnosticReport,
  TransportDiagnosticSource,
  TransportDiagnostics,
  TransportPeer,
  TransportPeerDescription,
};

/**
 * The page's direct links as a bounded local report: which members this device has a direct
 * WebRTC link to and why (a ring neighbour of the page's mesh, a member of a topic group it
 * joined, a link it asked for, or one the peer asked for). It reads them from the page's session
 * (`session.peers`: Chronolog's peer mesh, docs/PEER_CONNECTIONS.md). Local observation only: it
 * never opens a link, sends a probe or reads the host.
 */
export const TRANSPORT_DIAGNOSTIC_PROTOCOL = 'tendriller.transport-diagnostics.v2';
export const TRANSPORT_DIAGNOSTIC_LIMIT = 64;

const isPeer = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/.test(value);
const validHandle = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(value) ? value : null;
const validLabel = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 64 && /^[^\u0000-\u001f\u007f]+$/u.test(value.trim()) ? value.trim() : null;
const validEmail = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 254 && /^[^\s@\u0000-\u001f]+@[^\s@\u0000-\u001f]+$/u.test(value) ? value : null;
const UNKNOWN_PEER: TransportPeer = Object.freeze({ role: 'unknown', handle: null, label: null, email: null, administrator: null });
const validAdmin = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

/** Closed-vocabulary peer description; anything else is an anonymous peer. */
const describe = (value: Partial<Record<keyof TransportPeer, unknown>> | null | undefined): TransportPeer =>
  value?.role === 'agent'
    ? Object.freeze({ role: 'agent', handle: validHandle(value.handle), label: null, email: null, administrator: validAdmin(value.administrator) })
    : value?.role === 'own-device'
      ? Object.freeze({ role: 'own-device', handle: null, label: validLabel(value.label), email: null, administrator: validAdmin(value.administrator) })
      : value?.role === 'member'
        ? Object.freeze({ role: 'member', handle: null, label: null, email: validEmail(value.email), administrator: validAdmin(value.administrator) })
        : UNKNOWN_PEER;

/** Why a link is held, in a closed vocabulary (a group's topic name is not reported). */
const viaOf = (reasons: unknown): TransportDiagnosticConnection['via'] =>
  Object.freeze(
    (['neighbour', 'group', 'requested', 'accepted'] as const).filter((kind) =>
      (Array.isArray(reasons) ? reasons : []).some(
        (reason) => typeof reason === 'string' && (reason === kind || (kind === 'group' && reason.startsWith('group:'))),
      ),
    ),
  );

const peersOf = (source: TransportDiagnosticSource | null | undefined) =>
  typeof source?.peers?.list === 'function' && typeof source.peers.onChange === 'function' ? source.peers : null;

/**
 * `source` is the page's session (its `peers`); without them the report is `unavailable`.
 */
export function createTransportDiagnostics(
  source?: TransportDiagnosticSource | null,
  { signal, describePeer }: TransportDiagnosticOptions = {},
): TransportDiagnostics {
  if (describePeer !== undefined && typeof describePeer !== 'function') {
    throw TypeError('describePeer must be a function');
  }
  // Maps a verified signing key to a bounded local description; the key itself never leaves.
  const peerOf = (peerId: string): TransportPeer => {
    if (!describePeer) return UNKNOWN_PEER;
    try {
      return describe(describePeer(peerId));
    } catch {
      return UNKNOWN_PEER;
    }
  };
  const peers = peersOf(source);
  const listeners = new Set<(report: TransportDiagnosticReport) => void>();
  let closed = false;
  let rows: { peerId: string; via: TransportDiagnosticConnection['via'] }[] | null = null;
  let limited = false;
  let failure: TransportDiagnosticReport['error'] = null;
  let stopPush: () => void = () => {};

  const unavailable = (): boolean => !peers || peers.enabled === false;
  function status(): TransportDiagnosticReport {
    const phase = closed
      ? 'closed'
      : unavailable()
        ? 'unavailable'
        : rows === null
          ? 'unknown'
          : rows.length > 0
            ? 'connected'
            : 'disconnected';
    return Object.freeze({
      protocol: TRANSPORT_DIAGNOSTIC_PROTOCOL,
      state: closed ? 'closed' : unavailable() ? 'unavailable' : 'available',
      phase,
      authenticatedPeers: unavailable() ? null : (rows?.length ?? null),
      limited,
      error: failure,
      connections: Object.freeze((rows ?? []).map((row, index) => Object.freeze({ link: index + 1, peer: peerOf(row.peerId), via: row.via }))),
    });
  }
  const notify = (listener: (report: TransportDiagnosticReport) => void, value: TransportDiagnosticReport): void => {
    try {
      void Promise.resolve(listener(value)).catch(() => {});
    } catch {}
  };
  function emit(): void {
    const value = status();
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) notify(listener, value);
    }
  }
  /** Adopt the mesh's link list, keeping only well-formed links (at most the limit). */
  function adopt(value: unknown): void {
    if (closed) return;
    if (!Array.isArray(value)) {
      failure = 'invalid_diagnostics';
      rows = [];
      emit();
      return;
    }
    const next: { peerId: string; via: TransportDiagnosticConnection['via'] }[] = [];
    const seen = new Set<string>();
    let over = value.length > TRANSPORT_DIAGNOSTIC_LIMIT;
    for (const item of value.slice(0, TRANSPORT_DIAGNOSTIC_LIMIT)) {
      const entry = item as { peer?: unknown; reasons?: unknown } | null;
      if (!entry || !isPeer(entry.peer)) {
        over = true;
        continue;
      }
      // The mesh lists each linked session; a device's other sessions are the same peer here
      if (seen.has(entry.peer)) continue;
      seen.add(entry.peer);
      next.push({ peerId: entry.peer, via: viaOf(entry.reasons) });
    }
    rows = next;
    limited = over;
    failure = null;
    emit();
  }
  function close(): void {
    if (closed) return;
    closed = true;
    try {
      stopPush();
    } catch {}
    signal?.removeEventListener('abort', close);
    rows = null;
    emit();
    listeners.clear();
  }
  /** One local read of the mesh's links. */
  function refresh(): Promise<TransportDiagnosticReport> {
    if (closed || !peers || unavailable()) return Promise.resolve(status());
    try {
      adopt(peers.list());
    } catch {
      failure = 'read_failed';
      emit();
    }
    return Promise.resolve(status());
  }
  if (peers && !unavailable()) {
    try {
      stopPush = peers.onChange(adopt) ?? (() => {});
    } catch {
      failure = 'read_failed';
    }
    void refresh();
  }
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  return Object.freeze({
    status,
    refresh,
    close,
    onChange(listener: (report: TransportDiagnosticReport) => void): () => void {
      if (closed) return () => {};
      listeners.add(listener);
      notify(listener, status());
      return () => listeners.delete(listener);
    },
  });
}

/** One explicit local sample, with its temporary observer always detached. */
export async function readTransportDiagnostics(
  source?: TransportDiagnosticSource | null,
  options?: TransportDiagnosticOptions,
): Promise<TransportDiagnosticReport> {
  const inspector = createTransportDiagnostics(source, options);
  try {
    return await inspector.refresh();
  } finally {
    inspector.close();
  }
}
