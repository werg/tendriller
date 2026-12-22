import type { BrowserPageSession } from './browser.d.mts';

export interface BrowserForkRequest {
  readonly requestId: string;
  readonly name: string;
  /** Only `closed` (an independent copy) is on the page log yet. */
  readonly mode: 'closed';
  readonly announce: boolean;
  readonly keepParentWriters: boolean;
  /** `ephemeral`: a shared room no account owns, deleted after 24 hours. Default `ad_hoc`: an ordinary page. */
  readonly lifetime?: 'ephemeral' | 'ad_hoc';
  /** `state` copies the data this device can read; `clean` starts empty. */
  readonly starter?: 'clean' | 'state';
}
export interface BrowserForkConfiguration {
  readonly applicationId: string;
  readonly page_url: string;
  /** A shared room's deletion time. */
  readonly expiresAt?: number | null;
  readonly forkHandoff?: { readonly requestId: string; readonly sourceOrigin: string; readonly parentLogId: string; readonly mode: 'closed'; readonly label: string; readonly keepParentWriters: boolean; readonly lifetime: 'ephemeral' | 'ad_hoc'; readonly starter: 'clean' | 'state' };
  readonly forkReceiverPresent?: boolean;
}
export declare function createBrowserPageForkProvider(options: {
  readonly session: BrowserPageSession;
  readonly configuration: BrowserForkConfiguration;
  readonly fetch?: typeof fetch;
  readonly openWindow?: typeof window.open;
}): (request: BrowserForkRequest) => Promise<{
  readonly page_url: string; readonly logId: string;
  readonly notice: { readonly status: 'not-requested' };
}>;
export declare function openForkHandoffReceiver(configuration?: BrowserForkConfiguration): null | { complete(info: { readonly logId: string }): void; close(): void };
