import type { ApplicationSession, ApplicationSessionOwner, ApplicationOwnerOptions, ApplicationOwnerExtensions } from '@chronolog/peer-session';
import type { WebRtcOptions, WorkerWebRtcConnection } from '@chronolog/peer-session/webrtc';
import type { HistoryTracker } from './history.mjs';

export interface BrowserOwnerConfiguration {
  profileId: string;
  openSession: (options: {
    signal: AbortSignal;
    /** False when another tab of this profile owns the network at boot. */
    initialNetworkActive: boolean;
    openDirectConnection: (options: Omit<WebRtcOptions, 'createPeerConnection'>) => Promise<WorkerWebRtcConnection>;
  }) => Promise<{
    session: ApplicationSession;
    close?: () => Promise<void>;
    extensions?: ApplicationOwnerExtensions;
    setNetworkActive?: (active: boolean) => void;
    /** Runs after the Worker wakes (network change, tab resume), after a store resync started. */
    onWake?: () => void | Promise<void>;
    /** `trackHistory(...)`: the tab sees `session.status.history` and a status notice when it changes. */
    history?: HistoryTracker;
  }>;
  createIdentity?: (options: { signal: AbortSignal }) => Promise<string>;
  ownerOptions?: ApplicationOwnerOptions;
}

export interface BrowserOwnerScope extends EventTarget {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close?(): void;
}

/** Serves one private 1:1 dedicated Worker owned by the active browser tab (Chronolog `serveTabWorkerOwner`). */
export declare function serveBrowserOwner(options: (BrowserOwnerConfiguration | {
  load: (options: { signal: AbortSignal; configuration: unknown }) => BrowserOwnerConfiguration | Promise<BrowserOwnerConfiguration>;
}) & { scope?: BrowserOwnerScope }): {
  readonly owner: ApplicationSessionOwner | undefined;
  /** Resync from the shared store and run the session's wake hooks. */
  wake(): void;
  close(): Promise<void>;
};

/**
 * The session as the owner serves it to the tab: `status.history` from `history`, and
 * `resumed()` (the `owner.resumed` extension) re-sends the status and one change notice.
 */
export declare function ownerFacingSession(session: ApplicationSession, options?: { readonly history?: HistoryTracker }): {
  readonly session: ApplicationSession;
  resumed(): void;
  extensions(inner?: ApplicationOwnerExtensions): ApplicationOwnerExtensions;
  close(): void;
};
