import { serveTabWorkerOwner } from '@chronolog/peer-session/worker';
import { createWorkerRtcOpener } from './browser-rtc.mjs';
import { mark, onTimeline, span, timeline } from './timeline.mjs';

const TAB_OWNER_PROTOCOL = 'tendriller/tab-owner';
const NAMESPACE = 'tendriller';

/**
 * Serves one dedicated Worker owned by a browser tab: Chronolog's `serveTabWorkerOwner`
 * (direct transferred MessagePort, `tendriller:sync:<profileId>` BroadcastChannel store
 * sync, stealable `network-role`) plus Tendriller's Worker services:
 * - `services`: the WebRTC opener relaying to the tab's in-tab RTC host; tab network
 *   changes wake the Worker.
 * - wake: resync from the shared store, then the session's own `onWake` and
 *   `participation.reconsiderConnections()`.
 * - the Worker's boot/admission timeline is posted to the tab in microtask batches
 *   (`{ type: 'timeline', entries }`).
 * - `openSession` may return `history` (a `trackHistory` tracker): the tab then sees
 *   `session.status.history` and a status notice whenever it changes.
 * - the `owner.resumed` extension (called by the tab's `attachment.resume()`) re-sends the
 *   status and one change notice, so live views and status listeners re-derive after a
 *   back/forward-cache suspension without a manual refresh.
 */
export function serveBrowserOwner(options) {
  const scope = options.scope ?? globalThis;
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
      const facing = ownerFacingSession(owned.session, { history: owned.history });
      return {
        ...owned,
        session: facing.session,
        extensions: facing.extensions(owned.extensions),
        async close() { facing.close(); await owned.close?.(); },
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
 * The session as the owner serves it to the tab: the real session, plus `status.history`
 * and a re-notify on `owner.resumed`. Only the tab attachment sees this view; the admission
 * and participation controllers keep the session itself.
 */
export function ownerFacingSession(session, { history } = {}) {
  const statusListeners = new Set(), changeListeners = new Set(), bound = new Map();
  const withHistory = status => history ? Object.freeze({ ...status, history: history.value }) : status;
  const emitStatus = () => {
    const value = withHistory(session.status);
    for (const listener of [...statusListeners]) { try { listener(value); } catch {} }
  };
  const stopHistory = history?.subscribe?.(emitStatus) ?? (() => {});
  const resumed = () => {
    emitStatus();
    // One change notice: views that missed notices while suspended read the current revision.
    let revision;
    try { revision = session.revision(); } catch { return; }
    const change = Object.freeze({ kind: 'materialized', revision, revisedOpIds: [] });
    for (const listener of [...changeListeners]) { try { listener(change); } catch {} }
  };
  const facade = new Proxy(session, {
    get(target, key) {
      if (key === 'status') return withHistory(target.status);
      if (key === 'onStatus') return listener => {
        statusListeners.add(listener);
        const stop = target.onStatus(value => listener(withHistory(value)));
        return () => { statusListeners.delete(listener); stop(); };
      };
      if (key === 'onChange') return listener => {
        changeListeners.add(listener);
        const stop = target.onChange(listener);
        return () => { changeListeners.delete(listener); stop(); };
      };
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      let fn = bound.get(key);
      if (!fn || fn.source !== value) { fn = Object.assign(value.bind(target), { source: value }); bound.set(key, fn); }
      return fn;
    },
  });
  return Object.freeze({
    session: facade,
    resumed,
    extensions(inner) {
      return Object.freeze({
        async call(name, args, context) {
          if (name === 'owner.resumed') { resumed(); return null; }
          if (!inner) throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' });
          return inner.call(name, args, context);
        },
        subscribe(listener) { return inner?.subscribe?.(listener) ?? (() => {}); },
      });
    },
    close() { stopHistory(); statusListeners.clear(); changeListeners.clear(); },
  });
}
