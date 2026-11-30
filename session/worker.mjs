import { isReducerWorkerScope, serveTabWorkerOwner } from '@chronolog/peer-session/worker';
import { createWorkerRtcOpener } from './browser-rtc.mjs';
import { mark, onTimeline, span, timeline } from './timeline.mjs';

const TAB_OWNER_PROTOCOL = 'tendriller/tab-owner';
const NAMESPACE = 'tendriller';

/**
 * Serves one dedicated Worker owned by a browser tab: Chronolog's `serveTabWorkerOwner`
 * (direct transferred MessagePort, `tendriller:sync:<profileId>` BroadcastChannel store
 * sync; every tab networks for itself, docs/MULTI_TAB.md) plus Tendriller's Worker services:
 * - `services`: the WebRTC opener relaying to the tab's in-tab RTC host; tab network
 *   changes wake the Worker.
 * - wake: resync from the shared store, then the session's own `onWake` and
 *   `participation.reconsiderConnections()`.
 * - the Worker's boot/admission timeline is posted to the tab in microtask batches
 *   (`{ type: 'timeline', entries }`).
 * - `openSession` may return `history` (a `trackHistory` tracker): the owner publishes it as
 *   the status extension `history` (`session.status.extensions.history` in the tab), so every
 *   change is a status notice.
 * - whether the application state rests on an adopted snapshot bundle is Chronolog's own
 *   `status.snapshot` (`'provisional'` while a background replay verifies it, `'trusted'`).
 * - started as a reducer worker (a nested Worker from this script, Chronolog's
 *   `createBrowserReducerHost`), it serves reducer calls instead of an owner.
 */
export function serveBrowserOwner(options) {
  const scope = options.scope ?? globalThis;
  // A reducer worker the session started from this same script (`createBrowserReducerHost`):
  // Chronolog serves reducer calls there, with no owner, timeline or services.
  if (isReducerWorkerScope(scope)) return serveTabWorkerOwner({ scope });
  const post = value => { try { scope.postMessage(value); } catch { /* Tab closed. */ } };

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
  const onBoot = ({ data }) => { if (data?.protocol === TAB_OWNER_PROTOCOL && data.type === 'boot') mark('worker:boot-received'); };
  scope.addEventListener('message', onBoot);

  const configure = config => ({
    ...config,
    async openSession(context) {
      const owned = await span('worker:open-session', () => config.openSession(context));
      if (!owned?.session) throw Error('OWNER_SESSION_REQUIRED');
      const stopHistory = publishHistory(owned.session, owned.history);
      return {
        ...owned,
        async close() { stopHistory(); await owned.close?.(); },
        onWake() {
          mark('worker:wake');
          try { void Promise.resolve(owned.onWake?.()).catch(() => {}); } catch {}
          try { void owned.session.participation?.reconsiderConnections?.(); } catch {}
        },
      };
    },
  });

  const handle = serveTabWorkerOwner({
    scope,
    protocol: TAB_OWNER_PROTOCOL,
    namespace: NAMESPACE,
    services: ({ scope: workerScope, signal, wake }) => {
      const rtc = createWorkerRtcOpener(workerScope, { signal, onNetworkChange: wake });
      return { context: { openDirectConnection: rtc.openDirectConnection }, close: () => rtc.close() };
    },
    ...(typeof options.load === 'function'
      ? { load: async ctx => configure(await span('worker:config', () => options.load(ctx))) }
      : configure(options)),
  });

  return Object.freeze({
    get owner() { return handle.owner; },
    wake: () => handle.wake(),
    async close() {
      try { stopTimeline(); } catch {}
      scope.removeEventListener('message', onBoot);
      await handle.close();
    },
  });
}

/**
 * Publish a `trackHistory` tracker as the session's `history` status extension, kept current
 * until the returned stop function runs (which removes it).
 *
 * A change is published in a microtask, never from inside the tracker's notice: the tracker
 * reacts to status notices (`connectedPeers`, keys), and Chronolog hands each notice to its
 * listeners in turn, so a status set synchronously from one listener emitted a nested notice that
 * later listeners (the owner's relay to the tab) received before the outer, older one. Their last
 * word was then the old history with the new peer count ("Offline · showing what this device
 * holds" beside "1 connected peers") until some unrelated status change, or a reload.
 */
export function publishHistory(session, history) {
  if (!history) return () => {};
  let stopped = false, queued = false;
  const publish = value => { try { session.setStatusExtension('history', value); } catch {} };
  publish(history.value);
  const stop = history.subscribe?.(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!stopped) publish(history.value); });
  }) ?? (() => {});
  return () => { stopped = true; try { stop(); } catch {} publish(undefined); };
}
