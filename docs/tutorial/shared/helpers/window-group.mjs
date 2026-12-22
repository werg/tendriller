// A shared window's live group and per-process topic-affinity binding, backed by Chronolog's
// generalized `createTopicGroup` and `createOrderedSignalLane` (`@chronolog/peer-session/browser`).
// Opening a process group joins BOTH the session's topic interest group (`session.interests`)
// for fast peer exchange + eager folding AND its live signal channel (`session.signals`, when
// available) for disposable drafts, cursors, and previews. Hiding or closing leaves both.
import { createOrderedSignalLane, createTopicGroup } from '@chronolog/peer-session/browser';
import { processGroupRoot, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { presenceViewers } from './presence.mjs';

export { processGroupRoot };

/** @typedef {import('@chronolog/peer-session/browser').TopicGroupSession & { readonly peers?: { list?(): unknown }, readonly status?: { readonly connectedPeers?: unknown } }} WindowSession */
/** `force` and `bypassAloneGate` send a frame the group would otherwise hold back. @typedef {{ force?: boolean, bypassAloneGate?: boolean }} LaneSendOptions */
/** @typedef {Omit<import('@chronolog/peer-session/browser').TopicGroupSignals, 'send'> & { send(lane: string, payload: unknown, options?: LaneSendOptions): Promise<number> }} WindowSignals */
/**
 * @typedef {object} WindowGroup
 * @property {string} topic
 * @property {WindowSignals} signals
 * @property {() => void} open
 * @property {() => void} hide
 * @property {() => void} close
 * @property {boolean} isOpen
 * @property {() => ReturnType<typeof presenceViewers>} viewers The other devices that have this window/process open.
 */
/** @typedef {import('@chronolog/peer-session/browser').CreateTopicGroupOptions & { gateWhenAlone?: boolean, relayMinIntervalMs?: number, now?: () => number }} WrapOptions */

/**
 * The signal topic of window `id`'s group.
 * @param {string | number | null | undefined} id
 */
export function windowGroupTopic(id) {
  const clean = String(id ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 150);
  if (!clean) throw new TypeError('A window group needs the window id');
  return `window/${clean}`;
}

/** Default minimum interval (ms) per signal lane when falling back over the WebSocket relay (10 Hz). */
export const DEFAULT_RELAY_MIN_INTERVAL_MS = 100;

function isRelayOnly(/** @type {WindowSession} */ session) {
  if (typeof session?.peers?.list === 'function') {
    try {
      const links = session.peers.list();
      if (Array.isArray(links)) return links.every(link => typeof link?.peer !== 'string');
    } catch { /* fall through */ }
  }
  return typeof session?.status?.connectedPeers === 'number' && session.status.connectedPeers === 0;
}

/**
 * @param {WindowSession} session
 * @param {WrapOptions} options
 * @returns {Readonly<WindowGroup>}
 */
function wrapTopicGroup(session, options) {
  let group;
  try {
    group = createTopicGroup(session, options);
  } catch (error) {
    if (/** @type {{ code?: unknown } | null | undefined} */ (error)?.code === 'TOPIC_GROUP_SIGNALS_UNAVAILABLE') {
      throw Object.assign(new Error('This page has no live signals to share a window with'), { code: 'WINDOW_GROUP_UNAVAILABLE' });
    }
    throw error;
  }
  const viewers = () => (session.presence?.available === true ? presenceViewers(/** @type {Parameters<typeof presenceViewers>[0]} */ (session.presence.entries?.()), group.signalTopic) : []);
  const gateWhenAlone = options.gateWhenAlone !== false;
  const relayMinIntervalMs = Number.isFinite(options.relayMinIntervalMs)
    ? Math.max(0, /** @type {number} */ (options.relayMinIntervalMs))
    : DEFAULT_RELAY_MIN_INTERVAL_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  /** @type {Map<string, number>} */
  const lastRelaySend = new Map();

  const rawSignals = group.signals;
  const signals = rawSignals && typeof rawSignals.send === 'function'
    ? Object.freeze({
      ...rawSignals,
      send(/** @type {string} */ lane, /** @type {unknown} */ payload, /** @type {LaneSendOptions | undefined} */ sendOptions) {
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
 * @param {WindowSession} session
 * @param {{ id?: string | number }} [options]
 */
export function joinWindowGroup(session, { id } = {}) {
  return wrapTopicGroup(session, { topic: windowGroupTopic(id), interest: false, requireSignals: true });
}

// Process input and fast replication follow the tree's root topic (`proc-tree/<root>`),
// even when two windows view the same tree or when live signals are unavailable.
/**
 * @param {WindowSession} session
 * @param {string} rootPid
 */
export function joinProcessGroup(session, rootPid) {
  return wrapTopicGroup(session, { topic: processTreeTopic(rootPid), interest: true, requireSignals: false });
}

// A fixed-tick simulation has no POSIX process. The creation order distinguishes
// a reopened window from packets still in flight for its previous match.
/**
 * @param {WindowSession} session
 * @param {{ id: string, order: number }} instance
 */
export function joinSimulationGroup(session, { id, order }) {
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(id ?? '') || !Number.isSafeInteger(order) || order < 0) {
    throw new TypeError('A simulation needs a window instance');
  }
  return wrapTopicGroup(session, { topic: `simulation/${order}/${id}`, interest: false, requireSignals: true });
}

/**
 * Ordered, reliable lane over a group's disposable signals (delegated to Chronolog).
 * @param {Parameters<typeof createOrderedSignalLane>[0]} signals
 * @param {string} lane
 * @param {Parameters<typeof createOrderedSignalLane>[2]} options
 */
export function createOrderedLane(signals, lane, options) {
  return createOrderedSignalLane(signals, lane, options);
}
