// A shared window's live group and per-process topic-affinity binding, backed by Chronolog's
// generalized `createTopicGroup` and `createOrderedSignalLane` (`@chronolog/peer-session/browser`).
// Opening a process group joins BOTH the session's topic interest group (`session.interests`)
// for fast peer exchange + eager folding AND its live signal channel (`session.signals`, when
// available) for disposable drafts, cursors, and previews. Hiding or closing leaves both.
import { createOrderedSignalLane, createTopicGroup } from '@chronolog/peer-session/browser';
import { processGroupRoot, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { presenceViewers } from './presence.mjs';

export { processGroupRoot };

/** The signal topic of window `id`'s group. */
export function windowGroupTopic(id) {
  const clean = String(id ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 150);
  if (!clean) throw new TypeError('A window group needs the window id');
  return `window/${clean}`;
}

function wrapTopicGroup(session, options) {
  let group;
  try {
    group = createTopicGroup(session, options);
  } catch (error) {
    if (error?.code === 'TOPIC_GROUP_SIGNALS_UNAVAILABLE') {
      throw Object.assign(new Error('This page has no live signals to share a window with'), { code: 'WINDOW_GROUP_UNAVAILABLE' });
    }
    throw error;
  }
  return Object.freeze({
    topic: group.topic,
    signals: group.signals,
    open: group.open,
    hide: group.hide,
    close: group.close,
    get isOpen() { return group.isOpen; },
    /** The other devices that have this window/process open (formatted via presenceViewers). */
    viewers: () => (session.presence?.available === true ? presenceViewers(session.presence.entries(), group.signalTopic) : []),
  });
}

/**
 * Window `id`'s signal group on a page `session` (presence, cursors, live drafts).
 */
export function joinWindowGroup(session, { id } = {}) {
  return wrapTopicGroup(session, { topic: windowGroupTopic(id), interest: false, requireSignals: true });
}

// Process input and fast replication follow the tree's root topic (`proc-tree/<root>`),
// even when two windows view the same tree or when live signals are unavailable.
export function joinProcessGroup(session, rootPid) {
  return wrapTopicGroup(session, { topic: processTreeTopic(rootPid), interest: true, requireSignals: false });
}

// A fixed-tick simulation has no POSIX process. The creation order distinguishes
// a reopened window from packets still in flight for its previous match.
export function joinSimulationGroup(session, { id, order }) {
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(id ?? '') || !Number.isSafeInteger(order) || order < 0) {
    throw new TypeError('A simulation needs a window instance');
  }
  return wrapTopicGroup(session, { topic: `simulation/${order}/${id}`, interest: false, requireSignals: true });
}

/** Ordered, reliable lane over a group's disposable signals (delegated to Chronolog). */
export function createOrderedLane(signals, lane, options = {}) {
  return createOrderedSignalLane(signals, lane, options);
}
