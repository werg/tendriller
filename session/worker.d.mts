import type { TabWorkerOwnedSession, TabWorkerOwnerHandle } from '@chronolog/peer-session/worker';
import type { WebRtcOptions, WorkerWebRtcConnection } from '@chronolog/peer-session/webrtc';

export interface BrowserOwnerConfiguration {
  profileId: string;
  /** Open the page's log application session (`openLogPage`) and what the Worker serves beside it. */
  openSession: (options: {
    signal: AbortSignal;
    openDirectConnection: (options: Omit<WebRtcOptions, 'createPeerConnection'>) => Promise<WorkerWebRtcConnection>;
  }) => Promise<TabWorkerOwnedSession>;
  createIdentity?: (options: { signal: AbortSignal }) => Promise<string>;
}

export interface BrowserOwnerScope extends EventTarget {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close?(): void;
}

/** Serves one private 1:1 dedicated Worker owned by the active browser tab (Chronolog `serveTabWorkerOwner`). */
export declare function serveBrowserOwner(options: (BrowserOwnerConfiguration | {
  load: (options: { signal: AbortSignal; configuration: unknown }) => BrowserOwnerConfiguration | Promise<BrowserOwnerConfiguration>;
}) & { scope?: BrowserOwnerScope }): {
  readonly owner: TabWorkerOwnerHandle['owner'];
  /** Resync from the shared store and run the session's `onWake`. */
  wake(): void;
  close(): Promise<void>;
};
