import { CHRONOLOG_PROTOCOL, isReducerWorkerScope, serveTabWorkerOwner } from '@chronolog/peer-session/worker';
import { createWorkerRtcEndpoint } from './browser-rtc.mjs';
import { mark, onTimeline, span, timeline } from './timeline.mjs';

/**
 * What the page session's peer mesh opens its links over (`openLogPage({ peers: { endpoint } })`): signed and
 * signalled in this Worker, connected by the tab.
 * @typedef {{ readonly rtcEndpoint: import('./browser-rtc.mjs').RtcEndpoint }} BrowserOwnerServices
 */
/** @typedef {import('@chronolog/peer-session/worker').TabWorkerConfiguration<BrowserOwnerServices>} BrowserOwnerConfiguration Opens the page's log application session (`openLogPage`) and what the Worker serves beside it. */
/** @typedef {import('@chronolog/peer-session/worker').TabWorkerOwnerHandle} TabWorkerOwnerHandle */
/** @typedef {import('./timeline.mjs').TimelineEntry} TimelineEntry */
/** @typedef {EventTarget & { postMessage(message: unknown, transfer?: Transferable[]): void, close?(): void }} BrowserOwnerScope */
/**
 * The configuration itself, or a `load` that makes it from the page's configuration once the tab sent it.
 * @typedef {(BrowserOwnerConfiguration & { readonly load?: undefined } | {
 *   readonly load: (options: { readonly signal: AbortSignal, readonly configuration: unknown }) => BrowserOwnerConfiguration | Promise<BrowserOwnerConfiguration>,
 * }) & { readonly scope?: BrowserOwnerScope }} ServeBrowserOwnerOptions
 */

export const TAB_OWNER_PROTOCOL = `tendriller/tab-owner/${CHRONOLOG_PROTOCOL}`;
const NAMESPACE = 'tendriller';
/** While it opens, the Worker tells the tab it is alive this often (`{ type: 'alive' }`). */
export const OPEN_HEARTBEAT_MS = 5_000;
/** The heartbeat stops after this long even if opening never settles (the tab's own ceiling is the same). */
export const OPEN_HEARTBEAT_LIMIT_MS = 15 * 60_000;

/**
 * Posts `{ type: 'alive', elapsedMs }` every `intervalMs` until stopped (or `limitMs` passes), so
 * the tab can tell an open that is still working (folding a long history) from one that hangs.
 * @param {(message: { readonly protocol: string, readonly type: 'alive', readonly elapsedMs: number }) => void} post
 * @param {{ readonly intervalMs?: number, readonly limitMs?: number, readonly now?: () => number }} [options]
 * @returns {() => void}
 */
export function startOpenHeartbeat(post, { intervalMs = OPEN_HEARTBEAT_MS, limitMs = OPEN_HEARTBEAT_LIMIT_MS, now = Date.now } = {}) {
  const started = now();
  const timer = setInterval(() => {
    const elapsedMs = now() - started;
    if (elapsedMs > limitMs) { clearInterval(timer); return; }
    post({ protocol: TAB_OWNER_PROTOCOL, type: 'alive', elapsedMs });
  }, intervalMs);
  return () => clearInterval(timer);
}

/**
 * Serves one dedicated Worker owned by a browser tab: Chronolog's `serveTabWorkerOwner`
 * (direct transferred MessagePort to the page's log application session, `serveLogApplication`;
 * `tendriller:sync:<profileId>` BroadcastChannel store sync; every tab networks for itself,
 * docs/MULTI_TAB.md) plus Tendriller's Worker services:
 * - `services`: the endpoint the page session's peer mesh opens its links over
 *   (`context.rtcEndpoint`, for `openLogPage({ peers: { endpoint } })`): signed and signalled
 *   here, connected by the tab's RTC host; tab network changes wake the Worker.
 * - wake: resync from the shared store, then the session's own `onWake`.
 * - the Worker's boot/admission timeline is posted to the tab in microtask batches
 *   (`{ type: 'timeline', entries }`), and from `boot` until its session opens it posts
 *   `{ type: 'alive', elapsedMs }` every 5 s: the tab restarts a Worker that goes silent, never
 *   one that is still opening (a long history can take longer than any fixed limit).
 * - started as a reducer worker (a nested Worker from this script, Chronolog's
 *   `createBrowserReducerHost`), it serves reducer calls instead of an owner.
 * @param {ServeBrowserOwnerOptions} options
 * @returns {TabWorkerOwnerHandle}
 */
export function serveBrowserOwner(options) {
  const scope = options.scope ?? /** @type {BrowserOwnerScope} */ (/** @type {unknown} */ (globalThis));
  // A reducer worker the session started from this same script (`createBrowserReducerHost`):
  // Chronolog serves reducer calls there, with no owner, timeline or services.
  if (isReducerWorkerScope(scope)) return serveTabWorkerOwner({ scope });
  const post = (/** @type {unknown} */ value) => { try { scope.postMessage(value); } catch { /* Tab closed. */ } };

  // Entries recorded before serving (module evaluation) go with the first batch. Only this
  // realm's own entries are forwarded: replayed ones carry a `source` (and in a shared realm,
  // such as a test, forwarding them would echo forever).
  mark('worker:serve');
  let timelineBatch = timeline().filter(entry => !entry.source), timelineQueued = false;
  const flushTimeline = () => {
    timelineQueued = false;
    if (!timelineBatch.length) return;
    const entries = timelineBatch; timelineBatch = [];
    post({ protocol: TAB_OWNER_PROTOCOL, type: 'timeline', entries });
  };
  const stopTimeline = onTimeline(entry => {
    if (entry.source) return;
    timelineBatch.push(entry);
    if (!timelineQueued) { timelineQueued = true; queueMicrotask(flushTimeline); }
  });
  timelineQueued = true; queueMicrotask(flushTimeline);
  let stopHeartbeat = () => {};
  const onBoot = (/** @type {Event} */ event) => {
    const { data } = /** @type {MessageEvent} */ (event);
    if (data?.protocol !== TAB_OWNER_PROTOCOL || data.type !== 'boot') return;
    mark('worker:boot-received');
    stopHeartbeat();
    stopHeartbeat = startOpenHeartbeat(post);
  };
  scope.addEventListener('message', onBoot);

  /** @param {BrowserOwnerConfiguration} config @returns {BrowserOwnerConfiguration} */
  const configure = config => ({
    ...config,
    async openSession(context) {
      let owned;
      try { owned = await span('worker:open-session', () => config.openSession(context)); } finally { stopHeartbeat(); }
      if (!owned?.session) throw Error('OWNER_SESSION_REQUIRED');
      const ownedId = /** @type {{ readonly id?: unknown }} */ (owned.session).id;
      if (typeof ownedId === 'string' && ownedId) post({ protocol: TAB_OWNER_PROTOCOL, type: 'identity', id: ownedId });
      return {
        ...owned,
        onWake() {
          mark('worker:wake');
          try { void Promise.resolve(owned.onWake?.()).catch(() => {}); } catch {}
        },
      };
    },
  });

  const handle = serveTabWorkerOwner({
    scope,
    protocol: TAB_OWNER_PROTOCOL,
    namespace: NAMESPACE,
    services: ({ scope: workerScope, signal, wake }) => {
      const rtc = createWorkerRtcEndpoint(/** @type {import('@chronolog/peer-session/webrtc').ApplicationWorkerEndpoint} */ (workerScope), { signal, onNetworkChange: wake });
      return { context: { rtcEndpoint: rtc.endpoint }, close: () => rtc.close() };
    },
    ...(typeof options.load === 'function'
      ? { load: async ctx => configure(await span('worker:config', () => options.load(ctx))) }
      : configure(options)),
  });

  return Object.freeze({
    get owner() { return handle.owner; },
    wake: () => handle.wake(),
    async close() {
      try { stopTimeline(); stopHeartbeat(); } catch {}
      scope.removeEventListener('message', onBoot);
      await handle.close();
    },
  });
}
