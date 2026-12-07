/**
 * Initial catch-up state of a page session (`status.extensions.history`, issue #165): whether this
 * device holds the page's existing history yet, so a view with zero records can tell
 * "nothing here" from "not here yet".
 *
 * - `awaiting-admission`: the admission controller is waiting for a member to admit this
 *   device (or for an administrator in paranoid mode).
 * - `catching-up`: admitted, but the page keys or a converged host round are still missing.
 * - `current`: after admission and key arrival, a host round completed with the control
 *   scope (and, on a private log, the mailbox scope) `converged: true`, and each of those scopes
 *   sent its last request after admission and key arrival: as of those requests this device held
 *   everything the host held. It never claims more than that. A round that was already running
 *   at admission counts when its requests came after it, so it needs no second round.
 *   Envelopes this device holds that the host refused for good (a read-only member's write) and
 *   ids the host lists but cannot serve (tombstones) do not count against convergence
 *   (Chronolog's `refused` / `unavailable`, reported in the round's `mailbox.refused`).
 * - `unknown`: the last host round failed and no peer is connected, so nothing can be said.
 *
 * Local authoring never waits for any of these.
 */
import { hostRequestsSent, hostRoundsStarted, onHostRound, synchronizeHost } from './host-sync.mjs';
import { span } from './timeline.mjs';

export const HISTORY_STATES = Object.freeze(['awaiting-admission', 'catching-up', 'current', 'unknown']);

const KEYS_READY = new Set(['public', 'ready']);

/**
 * Pure derivation. `verdict` is the result of the latest host round that completed after
 * admission and key arrival (`current`, `behind`, or null before one completed);
 * `hostReachable` is the outcome of the latest host round of any kind (null before one).
 */
export function deriveHistory({ admissionPhase = null, keysReady = false, verdict = null, hostReachable = null, connectedPeers = 0 } = {}) {
  if (admissionPhase === 'waiting-admission' || admissionPhase === 'waiting-approval') return 'awaiting-admission';
  if (hostReachable === false && !(connectedPeers > 0)) return 'unknown';
  if (admissionPhase === 'removed' || admissionPhase === 'closed') return 'unknown';
  if (!keysReady || (admissionPhase !== null && admissionPhase !== 'admitted')) return 'catching-up';
  return verdict === 'current' ? 'current' : 'catching-up';
}

/**
 * Whether a completed host round proves this device held everything the host held, as of
 * requests sent after request index `after` (`hostRequestsSent`; omitted: any request).
 */
export function roundConverged(round, { mailboxRequired, after = -Infinity }) {
  const fresh = scope => Number.isSafeInteger(round.requests?.[scope]) ? round.requests[scope] > after : after === -Infinity;
  if (!round?.ok || round.control?.converged !== true || !fresh('control')) return false;
  if (!mailboxRequired) return true;
  return round.mailboxHeld !== true && round.mailbox?.converged === true && fresh('mailbox');
}

/**
 * Track `history` for an owner-side session. `admission` is the admission controller (its
 * `state.phase` and `subscribe`), `peers` the host peers client used to request one host round
 * when the device becomes ready (and to retry, with backoff from 1 s to 5 min, until a round
 * converges). Returns `{ value, subscribe(listener), close() }`.
 */
export function trackHistory(session, {
  admission = null,
  peers = null,
  synchronize = peers ? () => synchronizeHost(session, peers) : null,
  minRetryMs = 1_000,
  // A page that never converges (a broken peer, a full host quota) must not cost a host round
  // every 30 s per open tab all day: the retry keeps doubling to 5 min.
  maxRetryMs = 300_000,
} = {}) {
  const listeners = new Set();
  let closed = false, readyAfter = null, verdict = null, hostReachable = null;
  let kicking = false, retryTimer, retries = 0, latestSeq = 0;
  let value = compute();

  function inputs() {
    const status = session.status ?? {};
    const admissionPhase = admission?.state?.phase ?? null;
    const keysReady = KEYS_READY.has(status.keyState ?? 'ready');
    return { admissionPhase, keysReady, connectedPeers: status.connectedPeers ?? 0 };
  }
  function mailboxRequired() {
    try { return session.genesis?.privateLog === true && session.isReader?.(session.identity.publicKey) === true; } catch { return true; }
  }
  function compute() {
    const current = inputs();
    return deriveHistory({ ...current, verdict, hostReachable });
  }
  function emit() {
    if (closed) return;
    const next = compute();
    if (next === value) return;
    value = next;
    for (const listener of [...listeners]) { try { listener(value); } catch {} }
  }
  function scheduleRetry() {
    if (closed || retryTimer || !synchronize) return;
    const delay = Math.min(maxRetryMs, minRetryMs * 2 ** Math.min(retries++, 8));
    retryTimer = setTimeout(() => { retryTimer = undefined; kick(); }, delay);
    retryTimer.unref?.();
  }
  function kick() {
    if (closed || kicking || !synchronize || readyAfter === null || (verdict === 'current' && hostReachable !== false)) return;
    kicking = true;
    const before = hostRoundsStarted(session);
    // `history:host-sync` on the timeline: the tracker's own rounds.
    Promise.resolve().then(() => span('history:host-sync', synchronize)).catch(() => {
      // A failure before any round started (no sync endpoint, link setup) is unreachability too.
      if (hostRoundsStarted(session) === before) { hostReachable = false; emit(); scheduleRetry(); }
    }).finally(() => { kicking = false; });
  }
  let prevConnectedPeers = inputs().connectedPeers;
  function observeReadiness() {
    const { admissionPhase, keysReady, connectedPeers } = inputs();
    const reconnected = connectedPeers > 0 && prevConnectedPeers === 0;
    prevConnectedPeers = connectedPeers;
    const ready = keysReady && (admissionPhase === null || admissionPhase === 'admitted');
    if (ready && readyAfter === null) {
      // Only requests sent from here on can prove this device caught up.
      readyAfter = hostRequestsSent(session);
      verdict = null; retries = 0;
      kick();
    } else if (ready && reconnected && (verdict !== 'current' || hostReachable === false)) {
      // Peer/network reconnected: clear long backoff timer and retry promptly.
      retries = 0;
      clearTimeout(retryTimer); retryTimer = undefined;
      kick();
    } else if (!ready && readyAfter !== null) {
      readyAfter = null; verdict = null;
      clearTimeout(retryTimer); retryTimer = undefined;
    }
    emit();
  }

  const stopRounds = onHostRound(session, round => {
    if (closed) return;
    const stale = round.seq < latestSeq;
    latestSeq = Math.max(latestSeq, round.seq ?? 0);
    // A round ended by closing its link (participation closing or replacing it) says nothing
    // about the host, and a failure that ends after a later round started
    // is not the latest word on reachability. Neither may leave the device "unknown" without a
    // round of its own: retry until one converges.
    if (!round.ok && (round.closed === true || stale)) {
      if (readyAfter !== null && verdict !== 'current') scheduleRetry();
      return;
    }
    hostReachable = round.ok;
    // A round whose requests all predate readiness says nothing about the admitted view.
    if (readyAfter !== null && round.ok && round.requests?.control > readyAfter) {
      verdict = roundConverged(round, { mailboxRequired: mailboxRequired(), after: readyAfter }) ? 'current' : 'behind';
    }
    if (verdict === 'current' && round.ok) { retries = 0; clearTimeout(retryTimer); retryTimer = undefined; }
    // Also after `current`: an unreachable host ("unknown") is probed again until it answers.
    else if (readyAfter !== null) scheduleRetry();
    emit();
  });
  const stopStatus = session.onStatus?.(() => observeReadiness()) ?? (() => {});
  const stopAdmission = admission?.subscribe?.(() => observeReadiness()) ?? (() => {});
  observeReadiness();

  return Object.freeze({
    get value() { return value; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      stopRounds(); stopStatus(); stopAdmission();
      listeners.clear();
    },
  });
}
