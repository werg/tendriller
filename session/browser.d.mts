import type { LogApplicationStatus, RemoteLogApplication, RemoteLogOperation } from '@chronolog/peer-session/log-service';
import type { PagePresence } from './presence.d.mts';

/** Chronolog's session status with the page fields (`pageStatus` in session/page-session.mjs): history, key state, direct peers. */
export type BrowserPageStatus = LogApplicationStatus & {
  readonly keyState: 'ready' | 'missing-keys';
  readonly canAuthorData: boolean;
  /** Devices linked directly. Reaching the host is `online`; a page is reachable when either holds. */
  readonly connectedPeers: number;
  readonly extensions: { readonly history: 'awaiting-admission' | 'current' | 'catching-up' | 'unknown' };
};

/** The page's log application session as page code sees it (`session/page-session.mjs`), with its definition bound. */
export type BrowserPageSession = Omit<RemoteLogApplication, 'presence' | 'status' | 'onStatus'> & {
  readonly status: BrowserPageStatus;
  onStatus(listener: (status: BrowserPageStatus) => void): () => void;
  /** The page's one presence (this device's state in sections, `session/presence.mjs`): not Chronolog's own `presence`. */
  readonly presence: PagePresence;
  readonly applicationId: string;
  readonly identity: { readonly publicKey: string };
  command(name: string, input?: unknown, options?: { readonly operationId?: string }): Promise<RemoteLogOperation>;
  describe(): Promise<unknown>;
};
import type { RtcPeerConnection, PagePeerHandle } from '@chronolog/peer-session/webrtc';

export interface BrowserOwnerOptions {
  /** Dedicated Worker URL; defaults to `./worker.mjs` relative to the current page when omitted. */
  workerUrl?: string | URL;
  profileId: string;
  applicationId: string;
  context?: { viewId?: string; documentPath?: string; publicationId?: string; runId?: string };
  /** Optional inline page configuration forwarded to the Worker in `boot` (skips fetching `configuration.json`). */
  configuration?: unknown;
  /** The page's application definition (else the one its Worker states, `app.definition`), bound onto the session. */
  definition?: unknown;
  createPeerConnection?: (configuration: RTCConfiguration) => RtcPeerConnection;
  signal?: AbortSignal;
  /**
   * How long the Worker may stay silent while it opens (default 30 s); it posts a heartbeat every
   * 5 s, so an open that keeps working is never cut off. Opening as a whole is bounded at 15 minutes.
   */
  timeoutMs?: number;
  /** Called on each heartbeat or opening stage transition of a Worker that is still opening (`elapsedMs` since its boot). */
  onProgress?: (progress: { readonly elapsedMs: number; readonly stage?: string }) => void;
  /** Retry an open that failed for a transient reason (default true). */
  retry?: boolean;
  /** Called before each automatic retry wait. */
  onRetry?: (retry: { readonly attempt: number; readonly delayMs: number; readonly error: unknown }) => void;
  /**
   * Page runtime (default `globalThis.tendril`; null to skip): it receives `wipe()` through
   * `local.registerWipe`, and its `takeWorker(workerUrl)` hands over the Worker the document
   * prestarted, which the first open uses instead of constructing one.
   */
  runtime?: {
    readonly local?: { registerWipe(wipe: () => Promise<unknown>): () => void };
    takeWorker?(url: string | URL): Worker | undefined;
  } | null;
}

/** The page's direct peers as tab code sees them (`attachment.rtc`). */
export interface TabLogPeers {
  /** Every connection this tab holds: one per linked session of a device (`peerSession`). */
  peers(): readonly PagePeerHandle[];
  /** The connection to `peerSession` of `peerId`. */
  getPeer(peerId: string, peerSession: string): PagePeerHandle | undefined;
  onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: PagePeerHandle }) => void): () => void;
  /**
   * Hold a direct link to one session of another member (its device key and `peerSession`: the tab
   * in the call, as its presence member names it) beside the mesh's own; resolves once this
   * tab holds it. Rejects with `LOG_RTC_NOT_A_MEMBER`, `LOG_RTC_SELF` or a timeout, and the peer
   * stays on the relay. Each `connect` is undone by one `release` with the same arguments.
   */
  connect(peerId: string, peerSession: string): Promise<void>;
  release(peerId: string, peerSession: string): Promise<unknown>;
  /** The page's ICE policy: TURN, whether the call SFU is available, and why the host's policy is unavailable. */
  ice(): Promise<import('./ice-policy.mjs').IcePolicyStatus>;
  /** The configuration a dial would use now (the call SFU's own connection takes it). */
  iceConfiguration(): Promise<RTCConfiguration>;
  onIce(listener: (status: import('./ice-policy.mjs').IcePolicyStatus) => void): () => void;
}

export interface BrowserOwnerAttachment {
  readonly session: BrowserPageSession;
  readonly mode: 'dedicated';
  /**
   * The page's direct peers: WebRTC connections to other members of the page log, held in this
   * tab (media tracks and `app:*` data channels, no Worker hop) and signed and signalled by the
   * Worker. The page session's mesh links neighbours and topic-group members by itself;
   * `connect(peerKey)` holds one more link (a call's participant); the other device asks too.
   */
  readonly rtc: TabLogPeers;
  /** Boot/admission timeline of this page and its session Worker (see `@tendriller/core/timeline`). */
  timeline(): import("./timeline.d.mts").TimelineEntry[];
  /** Ask the Worker to resync from the shared store and sync with the page's log service. */
  wake(): void;
  suspend(): Promise<void>;
  /** Resume after `suspend()`; the owner re-sends status and one change notice, so live views re-derive. */
  resume(): Promise<BrowserPageSession>;
  detach(): Promise<void>;
  /** Detach, then delete this browser profile's local keys, journal and persisted views on this device. */
  wipe(): Promise<void>;
}

/** Whether a failed open may succeed by itself later (network, timeout, 408/429/5xx). */
export declare function transientOpenError(error: unknown): boolean;
/** Jittered backoff for open attempt `attempt` (1 s doubling to 30 s), never shorter than the host's Retry-After. */
export declare function openRetryDelay(attempt: number, error?: unknown, random?: () => number): number;
export declare const TAB_OWNER_PROTOCOL: 'tendriller/tab-owner';
export declare function openBrowserOwner(options: BrowserOwnerOptions): Promise<BrowserOwnerAttachment>;
export declare function createBrowserIdentity(options: Pick<BrowserOwnerOptions, 'workerUrl' | 'profileId' | 'configuration' | 'signal' | 'timeoutMs'>): Promise<string>;
export { persistentStorageState, requestPersistentStorage, wipeBrowserProfile } from '@chronolog/peer-session/browser';
/** Watches a Worker's open: `beat()` on every message; `onSilent()` once after `silenceMs` without one. */
export declare function createOpenWatchdog(options: { readonly silenceMs?: number; readonly onSilent: () => void }): { beat(): void; stop(): void };
