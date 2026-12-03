import type { ApplicationDevice, ApplicationOwnerExtensions, ApplicationSession, BranchInfo } from '@chronolog/peer-session';
import type { CreatedPageFork } from './branches.mjs';
import type { WorkerApplicationSession } from '@chronolog/peer-session/browser';
import type { AuthorityClient, HostApplication } from '../contract/authority.mjs';

export interface BrowserForkRequest {
  readonly requestId: string;
  readonly name: string;
  readonly mode: 'closed' | 'open';
  readonly announce: boolean;
  readonly keepParentWriters: boolean;
  /** `ephemeral`: a 24h tryout (closed only); default `ad_hoc`. */
  readonly lifetime?: 'ephemeral' | 'ad_hoc';
  /** Default `follow` for `open`, `state` for `closed` (forkPage). */
  readonly starter?: 'clean' | 'state' | 'follow';
}
export interface BrowserForkConfiguration {
  readonly applicationId: string;
  readonly page_url: string;
  /** An ephemeral page's deletion time (its current lifetime: GET `_tendril/lifecycle`). */
  readonly expiresAt?: number | null;
  readonly forkHandoff?: { readonly requestId: string; readonly sourceOrigin: string; readonly parentLogId: string; readonly mode: 'closed' | 'open'; readonly label: string; readonly keepParentWriters: boolean; readonly lifetime: 'ephemeral' | 'ad_hoc'; readonly starter: 'clean' | 'state' | 'follow' };
  readonly forkReceiverPresent?: boolean;
}
export declare function createBrowserPageForkProvider(options: {
  readonly session: WorkerApplicationSession;
  readonly configuration: BrowserForkConfiguration;
  readonly fetch?: typeof fetch;
  readonly openWindow?: typeof window.open;
}): (request: BrowserForkRequest) => Promise<{
  readonly page_url: string; readonly logId: string;
  readonly notice: { readonly status: 'not-requested' | 'announced' | 'rejected' | 'failed'; readonly code?: string };
}>;
export declare function openForkHandoffReceiver(configuration?: BrowserForkConfiguration): null | { complete(info: BranchInfo): void; close(): void };
export declare function receiveBrowserPageFork(options: {
  readonly configuration: BrowserForkConfiguration; readonly device: ApplicationDevice;
  readonly metadata: HostApplication; readonly signal?: AbortSignal;
}): Promise<CreatedPageFork>;
export declare function browserBranchExtensions(options: {
  readonly session: ApplicationSession; readonly opened: { readonly peers: AuthorityClient };
}): ApplicationOwnerExtensions;
