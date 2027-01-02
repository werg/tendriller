// A shared window's live group and per-process topic-affinity binding, backed by Chronolog's
// generalized `createTopicGroup` and `createOrderedSignalLane` (`@chronolog/peer-session/browser`).
// Opening a process group joins BOTH the session's topic interest group (`session.interests`)
// for fast peer exchange + eager folding AND its live signal channel (`session.signals`, when
// available) for disposable drafts, cursors, and previews. Hiding or closing leaves both.
import { createOrderedSignalLane, createTopicGroup } from '@chronolog/peer-session/browser';
import type { CreateTopicGroupOptions, TopicGroupSession, TopicGroupSignals } from '@chronolog/peer-session/browser';
import { processTreeRoot, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { presenceViewers } from './presence.ts';

/** The root of a process's group: what a `proc-tree/<root>` topic names, else the first of its parents in `procs`. */
export function processGroupRoot(pid: string, procs?: Readonly<Record<string, { parentPid?: string | null }>> | null, topic?: string | null): string {
  const named = processTreeRoot(topic);
  if (named !== null) return named;
  const seen = new Set<string>();
  let current = pid;
  for (let parent: string | null | undefined; (parent = Object.hasOwn(procs ?? {}, current) ? procs?.[current]?.parentPid : null); current = parent) {
    if (seen.has(current)) throw new TypeError('Cyclic process ancestry');
    seen.add(current);
  }
  return current;
}

export type WindowSession = TopicGroupSession & {
  readonly peers?: { list?(): unknown };
  readonly status?: { readonly connectedPeers?: unknown };
};

/** `force` and `bypassAloneGate` send a frame the group would otherwise hold back. */
export interface LaneSendOptions {
  force?: boolean;
  bypassAloneGate?: boolean;
}

export type WindowSignals = Omit<TopicGroupSignals, 'send'> & {
  send(lane: string, payload: unknown, options?: LaneSendOptions): Promise<number>;
};

export interface WindowGroup {
  topic: string;
  signals: WindowSignals;
  open: () => void;
  hide: () => void;
  close: () => void;
  isOpen: boolean;
  /** The other devices that have this window/process open. */
  viewers: () => ReturnType<typeof presenceViewers>;
}

export type WrapOptions = CreateTopicGroupOptions & {
  gateWhenAlone?: boolean;
  relayMinIntervalMs?: number;
  now?: () => number;
};

/**
 * The signal topic of window `id`'s group.
 */
export function windowGroupTopic(id: string | number | null | undefined): string {
  const clean = String(id ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 150);
  if (!clean) throw new TypeError('A window group needs the window id');
  return `window/${clean}`;
}

/** Default minimum interval (ms) per signal lane when falling back over the WebSocket relay (10 Hz). */
export const DEFAULT_RELAY_MIN_INTERVAL_MS = 100;

function isRelayOnly(session: WindowSession): boolean {
  if (typeof session?.peers?.list === 'function') {
    try {
      const links = session.peers.list();
      if (Array.isArray(links)) return links.every(link => typeof (link as { peer?: unknown } | null | undefined)?.peer !== 'string');
    } catch { /* fall through */ }
  }
  return typeof session?.status?.connectedPeers === 'number' && session.status.connectedPeers === 0;
}

function wrapTopicGroup(session: WindowSession, options: WrapOptions): Readonly<WindowGroup> {
  let group;
  try {
    group = createTopicGroup(session, options);
  } catch (error) {
    if ((error as { code?: unknown } | null | undefined)?.code === 'TOPIC_GROUP_SIGNALS_UNAVAILABLE') {
      throw Object.assign(new Error('This page has no live signals to share a window with'), { code: 'WINDOW_GROUP_UNAVAILABLE' });
    }
    throw error;
  }
  const viewers = () => (session.presence?.available === true
    ? presenceViewers(session.presence.entries?.() as Parameters<typeof presenceViewers>[0], group.signalTopic)
    : []);
  const gateWhenAlone = options.gateWhenAlone !== false;
  const relayMinIntervalMs = Number.isFinite(options.relayMinIntervalMs)
    ? Math.max(0, options.relayMinIntervalMs as number)
    : DEFAULT_RELAY_MIN_INTERVAL_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const lastRelaySend = new Map<string, number>();

  const rawSignals = group.signals;
  const signals: WindowSignals = rawSignals && typeof rawSignals.send === 'function'
    ? Object.freeze({
      ...rawSignals,
      send(lane: string, payload: unknown, sendOptions?: LaneSendOptions) {
        if (!group.isOpen) return Promise.resolve(0);
        // Never send disposable signals onto the relay when presence confirms nobody else has this group open.
        if (gateWhenAlone && !sendOptions?.force && !sendOptions?.bypassAloneGate && session.presence?.available === true && viewers().length === 0) {
          return Promise.resolve(0);
        }
        // Cap high-frequency frames per lane when falling back over the WebSocket relay; direct WebRTC stays uncapped.
        if (relayMinIntervalMs > 0 && !sendOptions?.force && isRelayOnly(session)) {
          const t = now();
          const prev = lastRelaySend.get(lane) ?? -Infinity;
          if (t - prev < relayMinIntervalMs) return Promise.resolve(0);
          lastRelaySend.set(lane, t);
        }
        return rawSignals.send(lane, payload);
      },
    })
    : rawSignals;

  return Object.freeze({
    topic: group.topic,
    signals,
    open: group.open,
    hide: group.hide,
    close: group.close,
    get isOpen() { return group.isOpen; },
    /** The other devices that have this window/process open (formatted via presenceViewers). */
    viewers,
  });
}

/**
 * Window `id`'s signal group on a page `session` (presence, cursors, live drafts).
 */
export function joinWindowGroup(session: WindowSession, { id }: { id?: string | number } = {}): Readonly<WindowGroup> {
  return wrapTopicGroup(session, { topic: windowGroupTopic(id), interest: false, requireSignals: true });
}

// Process input and fast replication follow the tree's root topic (`proc-tree/<root>`),
// even when two windows view the same tree or when live signals are unavailable.
export function joinProcessGroup(session: WindowSession, rootPid: string): Readonly<WindowGroup> {
  return wrapTopicGroup(session, { topic: processTreeTopic(rootPid), interest: true, requireSignals: false });
}

/**
 * Ordered, reliable lane over a group's disposable signals (delegated to Chronolog).
 */
export function createOrderedLane(
  signals: Parameters<typeof createOrderedSignalLane>[0],
  lane: string,
  options: Parameters<typeof createOrderedSignalLane>[2],
) {
  return createOrderedSignalLane(signals, lane, options);
}
