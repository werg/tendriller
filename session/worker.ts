import type { ApplicationWorkerEndpoint } from '@chronolog/peer-session/webrtc';
import {
  CHRONOLOG_PROTOCOL,
  isReducerWorkerScope,
  serveTabWorkerOwner,
  type TabWorkerConfiguration,
  type TabWorkerOwnerHandle,
} from '@chronolog/peer-session/worker';
import { createWorkerRtcEndpoint, type RtcEndpoint } from './browser-rtc.ts';
import { onServiceWait } from './page-fetch.ts';
import { mark, onTimeline, span, timeline, type TimelineEntry } from './timeline.ts';

export type { TabWorkerOwnerHandle, TimelineEntry };

/**
 * What the page session's peer mesh opens its links over (`openLogPage({ peers: { endpoint } })`): signed and
 * signalled in this Worker, connected by the tab.
 */
export interface BrowserOwnerServices {
  readonly rtcEndpoint: RtcEndpoint;
}

/** Opens the page's log application session (`openLogPage`) and what the Worker serves beside it. */
export type BrowserOwnerConfiguration = TabWorkerConfiguration<BrowserOwnerServices>;

export type BrowserOwnerScope = EventTarget & {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close?(): void;
};

/**
 * The configuration itself, or a `load` that makes it from the page's configuration once the tab sent it.
 */
export type ServeBrowserOwnerOptions = (
  | (BrowserOwnerConfiguration & { readonly load?: undefined })
  | {
      readonly load: (options: {
        readonly signal: AbortSignal;
        readonly configuration: unknown;
      }) => BrowserOwnerConfiguration | Promise<BrowserOwnerConfiguration>;
    }
) & { readonly scope?: BrowserOwnerScope };

export const TAB_OWNER_PROTOCOL = `tendriller/tab-owner/${CHRONOLOG_PROTOCOL}`;
const NAMESPACE = 'tendriller';
/** While it opens, the Worker tells the tab it is alive this often (`{ type: 'alive' }`). */
export const OPEN_HEARTBEAT_MS = 5_000;
/** The heartbeat stops after this long even if opening never settles (the tab's own ceiling is the same). */
export const OPEN_HEARTBEAT_LIMIT_MS = 15 * 60_000;

export interface AliveMessage {
  readonly protocol: string;
  readonly type: 'alive';
  readonly elapsedMs: number;
}

/**
 * Posts `{ type: 'alive', elapsedMs }` every `intervalMs` until stopped (or `limitMs` passes), so
 * the tab can tell an open that is still working (folding a long history) from one that hangs.
 */
export function startOpenHeartbeat(
  post: (message: AliveMessage) => void,
  {
    intervalMs = OPEN_HEARTBEAT_MS,
    limitMs = OPEN_HEARTBEAT_LIMIT_MS,
    now = Date.now,
  }: { readonly intervalMs?: number; readonly limitMs?: number; readonly now?: () => number } = {},
): () => void {
  const started = now();
  const timer = setInterval(() => {
    const elapsedMs = now() - started;
    if (elapsedMs > limitMs) {
      clearInterval(timer);
      return;
    }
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
 */
export function serveBrowserOwner(options: ServeBrowserOwnerOptions): TabWorkerOwnerHandle {
  const scope = options.scope ?? (globalThis as unknown as BrowserOwnerScope);
  // A reducer worker the session started from this same script (`createBrowserReducerHost`):
  // Chronolog serves reducer calls there, with no owner, timeline or services.
  if (isReducerWorkerScope(scope)) return serveTabWorkerOwner({ scope });
  const post = (value: unknown): void => {
    try {
      scope.postMessage(value);
    } catch {
      /* Tab closed. */
    }
  };

  // Entries recorded before serving (module evaluation) go with the first batch. Only this
  // realm's own entries are forwarded: replayed ones carry a `source` (and in a shared realm,
  // such as a test, forwarding them would echo forever).
  mark('worker:serve');
  let timelineBatch: TimelineEntry[] = timeline().filter((entry) => !entry.source);
  let timelineQueued = false;
  const flushTimeline = (): void => {
    timelineQueued = false;
    if (!timelineBatch.length) return;
    const entries = timelineBatch;
    timelineBatch = [];
    post({ protocol: TAB_OWNER_PROTOCOL, type: 'timeline', entries });
  };
  const stopTimeline = onTimeline((entry) => {
    if (entry.source) return;
    timelineBatch.push(entry);
    if (!timelineQueued) {
      timelineQueued = true;
      queueMicrotask(flushTimeline);
    }
  });
  timelineQueued = true;
  queueMicrotask(flushTimeline);
  let stopHeartbeat: () => void = () => {};
  const onBoot = (event: Event): void => {
    const { data } = event as MessageEvent<{ protocol?: unknown; type?: unknown } | null>;
    if (data?.protocol !== TAB_OWNER_PROTOCOL || data.type !== 'boot') return;
    mark('worker:boot-received');
    stopHeartbeat();
    stopHeartbeat = startOpenHeartbeat(post);
  };
  scope.addEventListener('message', onBoot);

  // A host that is slow or silent, said by step: whoever shows the page decides what to say of it
  const stopWaits = onServiceWait(wait => post({ protocol: TAB_OWNER_PROTOCOL, type: 'service', wait }));

  const configure = (config: BrowserOwnerConfiguration): BrowserOwnerConfiguration => ({
    ...config,
    async openSession(context) {
      let owned: Awaited<ReturnType<BrowserOwnerConfiguration['openSession']>>;
      try {
        owned = await span('worker:open-session', () => config.openSession(context));
      } finally {
        stopHeartbeat();
      }
      if (!owned?.session) throw Error('OWNER_SESSION_REQUIRED');
      const ownedId = (owned.session as { readonly id?: unknown }).id;
      if (typeof ownedId === 'string' && ownedId) {
        post({ protocol: TAB_OWNER_PROTOCOL, type: 'identity', id: ownedId });
      }
      return {
        ...owned,
        onWake() {
          mark('worker:wake');
          try {
            void Promise.resolve(owned.onWake?.()).catch(() => {});
          } catch {}
        },
      };
    },
  });

  const handle = serveTabWorkerOwner({
    scope,
    protocol: TAB_OWNER_PROTOCOL,
    namespace: NAMESPACE,
    services: ({ scope: workerScope, signal, wake }) => {
      const rtc = createWorkerRtcEndpoint(workerScope as ApplicationWorkerEndpoint, {
        signal,
        onNetworkChange: wake,
      });
      return { context: { rtcEndpoint: rtc.endpoint }, close: () => rtc.close() };
    },
    ...(typeof options.load === 'function'
      ? { load: async (ctx) => configure(await span('worker:config', () => options.load(ctx))) }
      : configure(options)),
  });

  return Object.freeze({
    get owner() {
      return handle.owner;
    },
    wake: () => handle.wake(),
    async close() {
      try {
        stopTimeline();
        stopWaits();
        stopHeartbeat();
      } catch {}
      scope.removeEventListener('message', onBoot);
      await handle.close();
    },
  });
}
