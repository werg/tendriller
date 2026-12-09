import { isReducerWorkerScope, serveTabWorkerOwner } from '@chronolog/peer-session/worker';
import { createWorkerRtcOpener } from './browser-rtc.mjs';
import { mark, onTimeline, span, timeline } from './timeline.mjs';

const TAB_OWNER_PROTOCOL = 'tendriller/tab-owner';
const NAMESPACE = 'tendriller';

/**
 * Serves one dedicated Worker owned by a browser tab: Chronolog's `serveTabWorkerOwner`
 * (direct transferred MessagePort to the page's log application session, `serveLogApplication`;
 * `tendriller:sync:<profileId>` BroadcastChannel store sync; every tab networks for itself,
 * docs/MULTI_TAB.md) plus Tendriller's Worker services:
 * - `services`: direct links to other members of the page log, signed and signalled here and
 *   connected by the tab's RTC host (`context.connectLogPeer(app, options)`, which
 *   `session/log-peers.mjs` drives); tab network changes wake the Worker.
 * - wake: resync from the shared store, then the session's own `onWake`.
 * - the Worker's boot/admission timeline is posted to the tab in microtask batches
 *   (`{ type: 'timeline', entries }`).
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
      const rtc = createWorkerRtcOpener(workerScope, { signal, onNetworkChange: wake });
      return { context: { connectLogPeer: rtc.connectLogPeer }, close: () => rtc.close() };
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
