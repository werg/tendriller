import { offerHomeConnection } from './home-link.mjs';
import {
  connectTabWorkerOwner,
  createTabWorkerIdentity,
  bindApplicationSession,
  persistentStorageState,
  requestPersistentStorage,
  SessionError,
  TAB_OWNER_PROTOCOL as CHRONOLOG_TAB_OWNER_PROTOCOL,
  wipeBrowserProfile,
} from '@chronolog/peer-session/browser';
import { startTabRtcHost, tabLogPeers } from './browser-rtc.mjs';
import { mark, measure, now, replayTimeline, timeline } from './timeline.mjs';
import { openForkHandoffReceiver } from './browser-forks.mjs';
import { pageSession } from './page-session.mjs';
import { noticeRefusedWrites, noticeReleaseEvents, noticeTakeover } from './refused-writes.mjs';
import { classifyLimitError, goneInAnswer, reportPageGone, reportPlatformLimit } from '../contract/limits.mjs';

/** @typedef {import('./log-primitives.mjs').Caught & { readonly transient?: boolean, readonly retryAfterMs?: number }} OpenError What a failed open may carry. */
/** @typedef {import('./timeline.mjs').TimelineEntry} TimelineEntry */
/** @typedef {import('./browser-rtc.mjs').TabLogPeers} TabLogPeers */
/** @typedef {import('./page-session.mjs').ApplicationDefinition} ApplicationDefinition */
/** @typedef {import('./page-session.mjs').PageStatus} BrowserPageStatus */
/** @typedef {import('@chronolog/peer-session/log-service').RemoteLogOperation} RemoteLogOperation */
/**
 * The page's log application session as page code sees it (`session/page-session.mjs`), with its definition bound.
 * @typedef {import('./page-session.mjs').PageSession & {
 *   command(name: string, input?: unknown, options?: { readonly operationId?: string }): Promise<RemoteLogOperation>,
 * }} BrowserPageSession
 */
/** @typedef {Partial<import('./browser-forks.mjs').BrowserForkConfiguration> & { readonly homeSetup?: unknown }} BrowserPageConfiguration What the page's `configuration.json` says that opening it reads. */
/** @typedef {{ readonly local?: { registerWipe(wipe: () => Promise<unknown>): () => void }, takeWorker?(url: string | URL): Worker | undefined }} BrowserPageRuntime */
/**
 * @typedef {object} BrowserOwnerOptions
 * @property {string | URL} [workerUrl] Dedicated Worker URL; defaults to `./worker.mjs` relative to the current page when omitted.
 * @property {string} profileId
 * @property {string} applicationId
 * @property {{ viewId?: string, documentPath?: string, publicationId?: string, runId?: string }} [context]
 * @property {BrowserPageConfiguration} [configuration] Optional inline page configuration forwarded to the Worker in `boot` (skips
 *   fetching `configuration.json`).
 * @property {ApplicationDefinition | null} [definition] The page's application definition (else the one its Worker states,
 *   `app.definition`), bound onto the session.
 * @property {(configuration: RTCConfiguration) => import('@chronolog/peer-session/webrtc').RtcPeerConnection} [createPeerConnection]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs] How long the Worker may stay silent while it opens (default 30 s); it posts a heartbeat every
 *   5 s, so an open that keeps working is never cut off. Opening as a whole is bounded at 15 minutes.
 * @property {(progress: { readonly elapsedMs: number, readonly stage?: string }) => void} [onProgress] Called on each heartbeat or
 *   opening stage transition of a Worker that is still opening (`elapsedMs` since its boot).
 * @property {boolean} [retry] Retry an open that failed for a transient reason (default true).
 * @property {(retry: { readonly attempt: number, readonly delayMs: number, readonly error: unknown }) => void} [onRetry] Called before
 *   each automatic retry wait.
 * @property {BrowserPageRuntime | null} [runtime] Page runtime (default `globalThis.tendril`; null to skip): it receives `wipe()`
 *   through `local.registerWipe`, and its `takeWorker(workerUrl)` hands over the Worker the document prestarted, which the first
 *   open uses instead of constructing one.
 */
/**
 * @typedef {object} BrowserOwnerAttachment
 * @property {BrowserPageSession} session
 * @property {'dedicated'} mode
 * @property {string} ownerInstanceId The Worker owner this tab attached to: the same id after suspend/resume or a freeze means the same owner.
 * @property {TabLogPeers} rtc The page's direct peers: WebRTC connections to other members of the page log, held in this tab (media
 *   tracks and `app:*` data channels, no Worker hop) and signed and signalled by the Worker. The page session's mesh links
 *   neighbours and topic-group members by itself; `connect(peerKey)` holds one more link (a call's participant); the other device
 *   asks too.
 * @property {() => TimelineEntry[]} timeline Boot/admission timeline of this page and its session Worker (see `@tendriller/core/timeline`).
 * @property {() => void} wake Ask the Worker to resync from the shared store and sync with the page's log service.
 * @property {() => Promise<void>} suspend
 * @property {() => Promise<BrowserPageSession>} resume Resume after `suspend()`; the owner re-sends status and one change notice, so
 *   live views re-derive.
 * @property {() => Promise<void>} detach
 * @property {() => Promise<void>} wipe Detach, then delete this browser profile's local keys, journal and persisted views on this device.
 */

export const TAB_OWNER_PROTOCOL = `tendriller/tab-owner/${CHRONOLOG_TAB_OWNER_PROTOCOL.slice(CHRONOLOG_TAB_OWNER_PROTOCOL.lastIndexOf('/') + 1)}`;
export { persistentStorageState, requestPersistentStorage, wipeBrowserProfile };
// A sibling tab closing at the same moment releases its databases within milliseconds, and
// a blocked delete completes once it does: retry soon (25 ms, doubling, about 3 s in all).
const WIPE_ATTEMPTS = 8, WIPE_RETRY_MS = 25;
/**
 * Lock-free multi-tab browser session owner over Chronolog's `connectTabWorkerOwner`:
 * a 1:1 dedicated Worker per tab (multi-tab IndexedDB + BroadcastChannel sync), a direct
 * transferred MessagePort to the Worker's log application session (`serveLogApplication`), and `pagehide: 'retire'`. Every tab's
 * Worker networks for itself as its own connection (docs/MULTI_TAB.md). Tendriller adds the page's direct
 * peers (`attachment.rtc`: WebRTC connections to other members, held in this tab and signed and signalled
 * by the Worker, `session/log-peers.mjs`) and replays the Worker's timeline.
 *
 * The first open uses the Worker the page runtime prestarted during boot, handed over
 * explicitly with `runtime.takeWorker(workerUrl)` and passed as `worker` to
 * `connectTabWorkerOwner`; otherwise (and on every retry) it constructs its own.
 *
 * Opening never asks for persistent storage: the page runtime asks when the app is installed
 * or when this device first holds writes it could not deliver. The attachment registers
 * `wipe()` with the page runtime (`runtime.local.registerWipe`, default `globalThis.tendril`),
 * so a confirmed on-log removal or "Sign out and remove" deletes this profile's local data.
 *
 * `timeoutMs` (default 30 s) is how long the Worker may stay silent while it opens, not how long
 * opening may take: the Worker posts a heartbeat every 5 s until its session is open, and every
 * message it sends resets the limit, so a Worker folding a long history is never restarted (that
 * restart began the fold again from zero, forever, on a page whose fold outlasts the limit).
 * Only a silent Worker fails with `BOOT_TIMEOUT`; `onProgress({ elapsedMs })` reports each
 * heartbeat. Opening as a whole is bounded at 15 minutes.
 *
 * An open that fails for a transient reason (host unreachable, timeout, 429, 5xx) retries
 * by itself with jittered backoff from 1 s doubling to 30 s, honouring Retry-After, until it
 * opens or `signal` aborts; `onRetry({ attempt, delayMs, error })` reports each wait. A
 * device that already holds the page opens from its local copy without the host at all.
 * Permanent causes (sign-in, removal, missing page, local storage) reject at once.
 * @param {BrowserOwnerOptions} options
 * @returns {Promise<BrowserOwnerAttachment>}
 */
export async function openBrowserOwner(options) {
  // Two-layer encrypted private pages already opened and synced the generic Worker in
  // the boot shell; hand that live attachment directly to the decrypted app with zero
  // second Worker boot or WASM recompile, binding the app's decrypted `definition` here
  // (`bindApplicationSession` routes its commands and queries onto the log session's topics).
  const priv = /** @type {{ __TENDRIL_PRIVATE__?: { takeOwner?(options: BrowserOwnerOptions): BrowserOwnerAttachment | null, readonly definition?: ApplicationDefinition } }} */ (globalThis).__TENDRIL_PRIVATE__;
  if (typeof priv?.takeOwner === 'function') {
    const handed = priv.takeOwner(options);
    if (handed && handed.session) {
      const def = options.definition ?? priv.definition ?? null;
      return def ? Object.freeze({ ...handed, session: bindApplicationSession(handed.session, def) }) : handed;
    }
  }
  const handoff = openForkHandoffReceiver(options.configuration);
  // A tab without WebRTC tells its Worker so: the session then stays on the log service (`peers:
  // false`) instead of signalling links no one can connect
  const rtc = Boolean(options.createPeerConnection) || typeof globalThis.RTCPeerConnection === 'function';
  const configured = options.configuration?.forkHandoff || (!rtc && options.configuration) ? { ...options,
    configuration: { ...options.configuration, ...(options.configuration.forkHandoff ? { forkReceiverPresent: Boolean(handoff) } : {}), ...(rtc ? {} : { rtc: false }) },
    ...(handoff ? { timeoutMs: 120_000 } : {}) } : options;
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const opened = await openOwnerOnce(configured);
        offerHomeConnection(opened.session, options.configuration);
        noticeWhenGone(opened.session);
        noticeRefusedWrites(opened.session);
        noticeReleaseEvents(opened.session);
        noticeTakeover(opened.session);
        if (handoff) handoff.complete(await opened.session.extensions.call('forks.describe', []));
        // The page's own definition, else the one its Worker serves (`app.definition`)
        const def = options.definition ?? priv?.definition ?? /** @type {ApplicationDefinition | null | undefined} */ (await opened.session.extensions?.call?.('app.definition').catch(() => null)) ?? null;
        return def ? Object.freeze({ ...opened, session: bindApplicationSession(opened.session, def) }) : opened;
      } catch (error) {
        const gone = goneInAnswer(errorText(/** @type {OpenError} */ (error)));
        if (gone) reportPageGone(gone);
        const limit = classifyLimitError(error);
        if (limit?.kind === 'hard-quota') reportPlatformLimit(limit);
        if (options.retry === false || options.signal?.aborted || !transientOpenError(error)) throw error;
        const delayMs = openRetryDelay(attempt, error);
        try { options.onRetry?.({ attempt, delayMs, error }); } catch {}
        await waitForRetry(delayMs, options.signal);
      }
    }
  } finally { handoff?.close(); }
}

/**
 * Say so in this tab, once, when the host answers that the page or its log was deleted.
 * @param {{ onStatus(listener: (status: { readonly syncError: string | null }) => void): () => void }} session
 */
export function noticeWhenGone(session) {
  let told = false;
  return session.onStatus(status => {
    const gone = goneInAnswer(status.syncError);
    if (gone && !told) reportPageGone(gone);
    told = gone !== null;
  });
}

const TRANSIENT_CODES = new Set(['host_unreachable', 'host_timeout', 'host_unavailable', 'rate_limited',
  'BOOT_TIMEOUT', 'CONNECT_TIMEOUT', 'OWNER_UNREACHABLE', 'OWNER_BUSY', 'ENDPOINT_STALE', 'WORKER_LOAD_FAILED', 'TimeoutError']);
const errorCode = (/** @type {OpenError} */ error) => String(error?.code ?? error?.name ?? '');
const errorText = (/** @type {OpenError} */ error) => String(error?.message ?? error ?? '');
const endpointClosed = (/** @type {OpenError} */ error) => [error, /** @type {OpenError} */ (error?.cause)].some(value => value?.code === 'ENDPOINT_CLOSED' || value?.message === 'ENDPOINT_CLOSED');

/**
 * Whether a failed open may succeed by itself later (network, timeout, 408/429/5xx).
 * @param {unknown} caught
 * @returns {boolean}
 */
export function transientOpenError(caught) {
  const error = /** @type {OpenError} */ (caught), limit = classifyLimitError(error);
  if (limit) return limit.transient;
  if (error?.transient === false) return false;
  if (TRANSIENT_CODES.has(errorCode(error))) return true;
  if (typeof error?.status === 'number') return error.status === 408 || error.status === 429 || error.status >= 500;
  return /Failed to fetch|NetworkError|Load failed|network connection|\((?:408|429|5\d\d)\)/u.test(errorText(error));
}

/**
 * Jittered exponential backoff (1 s doubling to 30 s), never shorter than the host's Retry-After.
 * @param {number} attempt
 * @param {unknown} [caught]
 * @param {() => number} [random]
 */
export function openRetryDelay(attempt, caught, random = Math.random) {
  const error = /** @type {OpenError} */ (caught);
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.round(base * (0.5 + random() * 0.5));
  const after = Number(error?.retryAfterMs ?? Number(/Retry after (\d+) s/u.exec(errorText(error))?.[1]) * 1000);
  return Number.isFinite(after) && after > 0 ? Math.max(jittered, Math.min(after, 5 * 60_000)) : jittered;
}

/** How long one open may take in all while its Worker keeps answering. */
export const OPEN_CEILING_MS = 15 * 60_000;
const OPEN_SILENCE_MS = 30_000;

/**
 * The tab's side of a Worker's open: `beat()` on every message from the Worker; after `silenceMs`
 * without one, `onSilent()` once. `stop()` when the open settles.
 * @param {{ readonly silenceMs?: number, readonly onSilent: () => void }} options
 */
export function createOpenWatchdog({ silenceMs = OPEN_SILENCE_MS, onSilent }) {
  let /** @type {ReturnType<typeof setTimeout> | undefined} */ timer, stopped = false;
  const arm = () => { clearTimeout(timer); if (!stopped) timer = setTimeout(() => { stopped = true; onSilent(); }, silenceMs); };
  arm();
  return { beat: arm, stop() { stopped = true; clearTimeout(timer); } };
}

/** @param {number} ms @param {AbortSignal | undefined} signal */
function waitForRetry(ms, signal) {
  return new Promise((/** @type {(value: void) => void} */ resolve, reject) => {
    const done = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); signal?.removeEventListener('abort', aborted); resolve(); };
    const aborted = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); reject(signal?.reason); };
    const timer = setTimeout(done, ms);
    // Coming back online retries at once.
    globalThis.addEventListener?.('online', done, { once: true });
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/** @param {string | URL | null | undefined} workerUrl */
function resolveWorkerUrl(workerUrl) {
  if (workerUrl !== undefined && workerUrl !== null) return workerUrl;
  const base = globalThis.location?.href;
  return base ? new URL('./worker.mjs', base) : './worker.mjs';
}

/**
 * @param {BrowserOwnerOptions} options
 * @returns {Promise<BrowserOwnerAttachment>}
 */
async function openOwnerOnce(options) {
  const tabId = crypto.randomUUID();
  const openedAt = now();
  let readyAt = openedAt;
  mark('owner:open');
  const runtime = options.runtime === undefined ? /** @type {{ tendril?: BrowserPageRuntime }} */ (globalThis).tendril : options.runtime;
  const workerUrl = resolveWorkerUrl(options.workerUrl);
  // The page runtime's prestarted Worker for this URL, taken right before the synchronous part
  // of connectTabWorkerOwner attaches its listeners (the take replays buffered messages after).
  let worker;
  try { worker = runtime?.takeWorker?.(workerUrl); } catch {}
  // A Worker that stops answering is given up (a transient `BOOT_TIMEOUT`, retried with backoff);
  // one that keeps answering, however long its open takes, is waited for
  const silent = new AbortController();
  const watchdog = createOpenWatchdog({ silenceMs: options.timeoutMs ?? OPEN_SILENCE_MS,
    onSilent: () => silent.abort(Object.assign(Error('The session worker stopped answering while it opened'), { code: 'BOOT_TIMEOUT' })) });
  const signal = options.signal ? AbortSignal.any([options.signal, silent.signal]) : silent.signal;
  let attachment;
  let /** @type {string | null} */ sessionId = null;
  try { attachment = await connectTabWorkerOwner({
    profileId: options.profileId,
    workerUrl,
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    protocol: TAB_OWNER_PROTOCOL,
    workerName: `tendriller-tab-${tabId}`,
    ...(worker ? { worker } : {}),
    timeoutMs: OPEN_CEILING_MS,
    signal,
    pagehide: 'retire',
    onWorker(worker, { signal }) {
      let /** @type {string | null} */ stage = null;
      // The Worker forwards its boot/admission timeline; replay it onto this page's timeline.
      const onMessage = (/** @type {MessageEvent} */ { data }) => {
        if (data?.protocol !== TAB_OWNER_PROTOCOL) return;
        watchdog.beat();
        if (data.type === 'alive') { try { options.onProgress?.({ elapsedMs: data.elapsedMs, ...(stage ? { stage } : {}) }); } catch {} }
        else if (data.type === 'status' && typeof data.stage === 'string') {
          stage = data.stage;
          try { options.onProgress?.({ elapsedMs: Math.max(0, Math.round(now() - openedAt)), stage: data.stage }); } catch {}
        }
        else if (data.type === 'identity' && typeof data.id === 'string' && data.id) sessionId = data.id;
        else if (data.type === 'timeline') replayTimeline(data.entries, { source: 'worker' });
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
  }); } finally { watchdog.stop(); }
  measure('owner:attach', readyAt);
  // The Worker's log application session, as page code reads it (identity, page history)
  const session = /** @type {BrowserPageSession} */ (pageSession(attachment.session, {
    ...(options.applicationId ? { applicationId: options.applicationId } : {}),
    ...(sessionId ? { id: sessionId } : {}),
  }));
  let detached = false, /** @type {Promise<void> | undefined} */ closing, /** @type {Promise<void> | undefined} */ wiping;
  // Idempotent: a page's own teardown and the removal wipe may both detach.
  const detach = () => {
    detached = true;
    // An endpoint the Worker side already closed (its owner ended or retired first) is detached:
    // its close steps reject with ENDPOINT_CLOSED, which is the state detach wants, not a failure.
    return closing ??= Promise.resolve().then(() => attachment.close()).catch(error => {
      if (endpointClosed(error)) return;
      throw error;
    });
  };
  // Detach this tab's owner first so its Worker releases the profile's databases. Sibling
  // tabs detach on their own runtime's forget; retry while one still holds a database.
  const wipe = () => wiping ??= (async () => {
    await detach().catch(() => {});
    for (let attempt = 1; ; attempt++) {
      try { return await wipeBrowserProfile(options.profileId, { viewStorage: localStorageOrUndefined() }); }
      catch (caught) {
        const error = /** @type {OpenError} */ (caught);
        if (error?.code !== 'BROWSER_PROFILE_WIPE_BLOCKED' && error?.message !== 'BROWSER_PROFILE_WIPE_BLOCKED' || attempt >= WIPE_ATTEMPTS) throw error;
        await new Promise(resolve => setTimeout(resolve, WIPE_RETRY_MS * 2 ** (attempt - 1)));
      }
    }
  })();
  const unregister = typeof runtime?.local?.registerWipe === 'function' ? runtime.local.registerWipe(wipe) : () => {};
  // A tab shown again wakes its Worker (store resync, admission re-read, reconnect): a browser
  // may have throttled or frozen its sockets while it was hidden.
  const doc = globalThis.document;
  const onVisible = () => { if (!detached && doc?.visibilityState === 'visible') { try { attachment.wake(); } catch {} } };
  doc?.addEventListener?.('visibilitychange', onVisible);
  return Object.freeze({
    session,
    mode: 'dedicated',
    /** The Worker owner this tab attached to: the same id after suspend/resume or a freeze means the same owner. */
    ownerInstanceId: attachment.ownerInstanceId,
    rtc: tabLogPeers(attachment.services.rtc, attachment.session),
    /** Boot/admission timeline of this page and its session Worker (epoch-ms entries). */
    timeline,
    wake: () => attachment.wake(),
    /** Back/forward cache: the Worker and its port stay; nothing to release. */
    async suspend() {},
    /** Resume after `suspend()`: the Worker resyncs at once (it may have been frozen). */
    async resume() {
      if (detached) throw new SessionError('ENDPOINT_STALE');
      try { attachment.wake(); } catch {}
      return session;
    },
    async detach() {
      try { unregister(); } catch {}
      try { doc?.removeEventListener?.('visibilitychange', onVisible); } catch {}
      await detach();
    },
    /** Detach and delete this browser profile's local keys, journal and view snapshots on this device. */
    wipe,
  });
}

/**
 * Enrollment is deliberate. Spawns a short-lived dedicated Worker to create/read the device key.
 * @param {Pick<BrowserOwnerOptions, 'workerUrl' | 'profileId' | 'configuration' | 'signal' | 'timeoutMs'>} options
 */
export function createBrowserIdentity(options) {
  return createTabWorkerIdentity({
    profileId: options.profileId,
    workerUrl: resolveWorkerUrl(options.workerUrl),
    protocol: TAB_OWNER_PROTOCOL,
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

function localStorageOrUndefined() {
  try { return globalThis.localStorage ?? undefined; } catch { return undefined; }
}
