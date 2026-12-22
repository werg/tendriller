import type { TabWorkerOwnedSession, TabWorkerOwnerHandle } from '@chronolog/peer-session/worker';

export interface BrowserOwnerConfiguration {
  profileId: string;
  /** Open the page's log application session (`openLogPage`) and what the Worker serves beside it. */
  openSession: (options: {
    signal: AbortSignal;
    /** The endpoint the page session's peer mesh opens its links over (`openLogPage({ peers: { endpoint } })`): signed and signalled in this Worker, connected by the tab. */
    rtcEndpoint: EventTarget & { postMessage(message: unknown): void; close(): void };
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
/** Posts `{ type: 'alive', elapsedMs }` every `intervalMs` until the returned stop is called. */
export declare function startOpenHeartbeat(post: (message: any) => void, options?: { readonly intervalMs?: number; readonly limitMs?: number; readonly now?: () => number }): () => void;
