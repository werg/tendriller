import {
  connectTabWorkerOwner,
  createTabWorkerIdentity,
  requestPersistentStorage,
  SessionError,
} from '@chronolog/peer-session/browser';
import { startTabRtcHost } from './browser-rtc.mjs';
import { mark, measure, now, replayTimeline, timeline } from './timeline.mjs';

export const TAB_OWNER_PROTOCOL = 'tendriller/tab-owner';
export { requestPersistentStorage };
const NAMESPACE = 'tendriller';

/**
 * Lock-free multi-tab browser session owner over Chronolog's `connectTabWorkerOwner`:
 * a 1:1 dedicated Worker per tab (multi-tab IndexedDB + BroadcastChannel sync), a direct
 * transferred MessagePort to `createApplicationOwner`, a stealable network leader
 * (`tendriller` namespace), and `pagehide: 'retire'`. Tendriller adds the in-tab WebRTC
 * host the Worker relays to (`attachment.rtc`) and replays the Worker's timeline.
 */
export async function openBrowserOwner(options) {
  const tabId = crypto.randomUUID();
  const openedAt = now();
  let readyAt = openedAt;
  mark('owner:open');
  const attachment = await connectTabWorkerOwner({
    profileId: options.profileId,
    workerUrl: options.workerUrl,
    applicationId: options.applicationId,
    context: options.context ?? {},
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    protocol: TAB_OWNER_PROTOCOL,
    namespace: NAMESPACE,
    workerName: `tendriller-tab-${tabId}`,
    tabId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.persistStorage !== undefined ? { persistStorage: options.persistStorage } : {}),
    pagehide: 'retire',
    onWorker(worker, { signal }) {
      // The Worker forwards its boot/admission timeline; replay it onto this page's timeline.
      const onMessage = ({ data }) => {
        if (data?.protocol !== TAB_OWNER_PROTOCOL) return;
        if (data.type === 'timeline') replayTimeline(data.entries, { source: 'worker' });
        else if (data.type === 'ready') { readyAt = now(); measure('owner:worker-ready', openedAt); }
      };
      worker.addEventListener('message', onMessage);
      const rtc = startTabRtcHost(worker, { signal, createPeerConnection: options.createPeerConnection });
      return {
        rtc,
        // Closes RTCPeerConnections synchronously so page unload emits SCTP ABORT / DTLS close_notify.
        closeNow: () => rtc.closeNow(),
        async close() {
          worker.removeEventListener('message', onMessage);
          await rtc.close();
        },
      };
    },
  });
  measure('owner:attach', readyAt);
  const { session } = attachment;
  let detached = false;
  return Object.freeze({
    session,
    mode: 'dedicated',
    rtc: attachment.services.rtc,
    storagePersisted: attachment.storagePersisted,
    /** Boot/admission timeline of this page and its session Worker (epoch-ms entries). */
    timeline,
    wake: () => attachment.wake(),
    async suspend() { if (!detached) await session.suspend(); },
    async resume() { if (detached) throw new SessionError('ENDPOINT_STALE'); await session.resumeAttachment(); return session; },
    async detach() {
      detached = true;
      await attachment.close();
    },
  });
}

/** Enrollment is deliberate. Spawns a short-lived dedicated Worker to create/read the device key. */
export function createBrowserIdentity(options) {
  return createTabWorkerIdentity({
    profileId: options.profileId,
    workerUrl: options.workerUrl,
    protocol: TAB_OWNER_PROTOCOL,
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.persistStorage !== undefined ? { persistStorage: options.persistStorage } : {}),
  });
}
