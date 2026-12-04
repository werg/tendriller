import {offerHomeConnection} from './home-connection-offer.mjs';
import {
  connectTabWorkerOwner,
  createTabWorkerIdentity,
  describeApplication,
  persistentStorageState,
  requestPersistentStorage,
  SessionError,
  wipeBrowserProfile,
} from '@chronolog/peer-session/browser';
import { attachChildHomeUnlock, takeHomeUnlockFragment } from './home-unlock.mjs';
import { startTabRtcHost } from './browser-rtc.mjs';
import { mark, measure, now, replayTimeline, timeline } from './timeline.mjs';
import { openForkHandoffReceiver } from './browser-branches.mjs';

export const TAB_OWNER_PROTOCOL = 'tendriller/tab-owner';
export { persistentStorageState, requestPersistentStorage, wipeBrowserProfile };
// A sibling tab closing at the same moment releases its databases within milliseconds, and
// a blocked delete completes once it does: retry soon (25 ms, doubling, about 3 s in all).
const WIPE_ATTEMPTS = 8, WIPE_RETRY_MS = 25;
/**
 * Lock-free multi-tab browser session owner over Chronolog's `connectTabWorkerOwner`:
 * a 1:1 dedicated Worker per tab (multi-tab IndexedDB + BroadcastChannel sync), a direct
 * transferred MessagePort to `createApplicationOwner`, and `pagehide: 'retire'`. Every tab's
 * Worker networks for itself as its own connection (docs/MULTI_TAB.md). Tendriller adds the in-tab WebRTC
 * host the Worker relays to (`attachment.rtc`) and replays the Worker's timeline.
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
 * An open that fails for a transient reason (host unreachable, timeout, 429, 5xx) retries
 * by itself with jittered backoff from 1 s doubling to 30 s, honouring Retry-After, until it
 * opens or `signal` aborts; `onRetry({ attempt, delayMs, error })` reports each wait. A
 * device that already holds the page opens from its local copy without the host at all.
 * Permanent causes (sign-in, removal, missing page, local storage) reject at once.
 */
/**
 * Attach a client-side `ApplicationDefinition` (commands + queries) onto a browser
 * `WorkerApplicationSession` so a generic public Worker (`servePageWorker({ sqliteWasmUrl })`)
 * never needs to bundle private `domain.mjs` code, schemas, or command names.
 */
export function wrapSessionWithDefinition(session, definition) {
  if (!definition || typeof definition !== 'object') return session;
  const commands = definition.commands && typeof definition.commands === 'object' ? definition.commands : {};
  const queries = definition.queries && typeof definition.queries === 'object' ? definition.queries : {};
  const description = typeof definition.id === 'string' && typeof definition.version === 'string'
    ? describeApplication(definition)
    : null;
  return new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === 'definition') return definition;
      if (prop === 'command') {
        return async (name, input, options = {}) => {
          if (Object.hasOwn(commands, name)) {
            return target.submit({ ...options, updates: commands[name].prepare(input) });
          }
          return target.command(name, input, options);
        };
      }
      if (prop === 'query') {
        return async (name, input = null) => {
          if (Object.hasOwn(queries, name)) {
            const view = await target.readView();
            try {
              const value = await queries[name].read(view, input);
              return { applicationId: target.applicationId, revision: view.revision, value };
            } finally {
              await view.release();
            }
          }
          return target.query(name, input);
        };
      }
      if (prop === 'describe' && description) {
        return async () => description;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function openBrowserOwner(options) {
  // Two-layer encrypted private pages already opened and synced the generic Worker in
  // the boot shell; hand that live attachment directly to the decrypted app with zero
  // second Worker boot or WASM recompile, binding the app's decrypted `definition` here.
  const priv = globalThis.__TENDRIL_PRIVATE__;
  if (typeof priv?.takeOwner === 'function') {
    const handed = priv.takeOwner(options);
    if (handed && handed.session) {
      const def = options.definition ?? priv.definition ?? null;
      return def ? Object.freeze({ ...handed, session: wrapSessionWithDefinition(handed.session, def) }) : handed;
    }
  }
  const fragment = takeHomeUnlockFragment();
  const handoff = openForkHandoffReceiver(options.configuration);
  const configured = options.configuration?.forkHandoff ? { ...options,
    configuration: { ...options.configuration, forkReceiverPresent: Boolean(handoff) },
    ...(handoff ? { timeoutMs: 120_000 } : {}) } : options;
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const opened = await openOwnerOnce(configured);
        attachChildHomeUnlock(opened.session, globalThis, fragment);
        if (!fragment) offerHomeConnection(opened.session, options.configuration);
        if (handoff) handoff.complete(await opened.session.branchInfo());
        const def = options.definition ?? priv?.definition ?? null;
        return def ? Object.freeze({ ...opened, session: wrapSessionWithDefinition(opened.session, def) }) : opened;
      } catch (error) {
        if (options.retry === false || options.signal?.aborted || !transientOpenError(error)) throw error;
        const delayMs = openRetryDelay(attempt, error);
        try { options.onRetry?.({ attempt, delayMs, error }); } catch {}
        await waitForRetry(delayMs, options.signal);
      }
    }
  } finally { handoff?.close(); }
}

const TRANSIENT_CODES = new Set(['host_unreachable', 'host_timeout', 'host_unavailable', 'rate_limited',
  'BOOT_TIMEOUT', 'CONNECT_TIMEOUT', 'OWNER_UNREACHABLE', 'OWNER_BUSY', 'ENDPOINT_STALE', 'WORKER_LOAD_FAILED', 'TimeoutError']);
const errorCode = error => String(error?.code ?? error?.name ?? '');
const errorText = error => String(error?.message ?? error ?? '');
const endpointClosed = error => [error, error?.cause].some(value => value?.code === 'ENDPOINT_CLOSED' || value?.message === 'ENDPOINT_CLOSED');

/** Whether a failed open may succeed by itself later (network, timeout, 408/429/5xx). */
export function transientOpenError(error) {
  if (TRANSIENT_CODES.has(errorCode(error))) return true;
  if (typeof error?.status === 'number') return error.status === 408 || error.status === 429 || error.status >= 500;
  return /Failed to fetch|NetworkError|Load failed|network connection|\((?:408|429|5\d\d)\)/u.test(errorText(error));
}

/** Jittered exponential backoff (1 s doubling to 30 s), never shorter than the host's Retry-After. */
export function openRetryDelay(attempt, error, random = Math.random) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.round(base * (0.5 + random() * 0.5));
  const after = Number(error?.retryAfterMs ?? /Retry after (\d+) s/u.exec(errorText(error))?.[1] * 1000);
  return Number.isFinite(after) && after > 0 ? Math.max(jittered, Math.min(after, 5 * 60_000)) : jittered;
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); signal?.removeEventListener('abort', aborted); resolve(); };
    const aborted = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); reject(signal.reason); };
    const timer = setTimeout(done, ms);
    // Coming back online retries at once.
    globalThis.addEventListener?.('online', done, { once: true });
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

async function openOwnerOnce(options) {
  const tabId = crypto.randomUUID();
  const openedAt = now();
  let readyAt = openedAt;
  mark('owner:open');
  const runtime = options.runtime === undefined ? globalThis.tendril : options.runtime;
  // The page runtime's prestarted Worker for this URL, taken right before the synchronous part
  // of connectTabWorkerOwner attaches its listeners (the take replays buffered messages after).
  let worker;
  try { worker = runtime?.takeWorker?.(options.workerUrl); } catch {}
  const attachment = await connectTabWorkerOwner({
    profileId: options.profileId,
    workerUrl: options.workerUrl,
    applicationId: options.applicationId,
    context: options.context ?? {},
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    protocol: TAB_OWNER_PROTOCOL,
    workerName: `tendriller-tab-${tabId}`,
    ...(worker ? { worker } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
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
  let detached = false, closing, wiping;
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
      catch (error) {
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
    rtc: attachment.services.rtc,
    /** Boot/admission timeline of this page and its session Worker (epoch-ms entries). */
    timeline,
    wake: () => attachment.wake(),
    async suspend() { if (!detached) await session.suspend(); },
    /**
     * Resume after `suspend()` (back/forward cache). `resumeAttachment()` re-notifies status
     * listeners and emits one `materialized` change, so live views re-derive by themselves.
     */
    async resume() {
      if (detached) throw new SessionError('ENDPOINT_STALE');
      await session.resumeAttachment();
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

/** Enrollment is deliberate. Spawns a short-lived dedicated Worker to create/read the device key. */
export function createBrowserIdentity(options) {
  return createTabWorkerIdentity({
    profileId: options.profileId,
    workerUrl: options.workerUrl,
    protocol: TAB_OWNER_PROTOCOL,
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

function localStorageOrUndefined() {
  try { return globalThis.localStorage ?? undefined; } catch { return undefined; }
}
