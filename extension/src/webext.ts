// The parts of the WebExtension API that this extension uses. Firefox names it `browser`, Chrome `chrome`.
export interface Event<F> { addListener(listener: F, ...options: unknown[]): void }
export interface Header { readonly name: string; readonly value?: string }
export interface RequestDetails {
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  readonly type: string;
  /** -1 for what belongs to no tab, such as a service worker's own requests. */
  readonly tabId: number;
  readonly frameId: number;
  readonly statusCode?: number;
  readonly responseHeaders?: readonly Header[];
}
export type Blocking = { cancel?: boolean };
/** Firefox only: the decoded body of a response on its way to the page. */
export interface StreamFilter {
  ondata: ((event: { data: ArrayBuffer }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  readonly error: string;
  write(data: Uint8Array): void;
  suspend(): void;
  close(): void;
  disconnect(): void;
}
export interface StorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}
export interface Tab { readonly id?: number; readonly url?: string }
export interface Action {
  setBadgeText(details: { tabId: number; text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { tabId: number; color: string }): Promise<void>;
  setTitle(details: { tabId: number; title: string }): Promise<void>;
}
export interface Api {
  readonly webRequest: {
    readonly onBeforeRequest: Event<(details: RequestDetails) => void>;
    readonly onHeadersReceived: Event<(details: RequestDetails) => Blocking | Promise<Blocking> | void>;
    readonly onCompleted: Event<(details: RequestDetails) => void>;
    readonly onErrorOccurred: Event<(details: RequestDetails) => void>;
    filterResponseData?(requestId: string): StreamFilter;
    handlerBehaviorChanged(): Promise<void>;
  };
  readonly webNavigation: {
    readonly onCommitted: Event<(details: { tabId: number; frameId: number; url: string }) => void>;
    readonly onDOMContentLoaded: Event<(details: { tabId: number; frameId: number; url: string }) => void>;
  };
  readonly tabs: {
    readonly onRemoved: Event<(tabId: number) => void>;
    query(query: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    reload(tabId: number, options: { bypassCache: boolean }): Promise<void>;
  };
  readonly scripting: {
    executeScript<T>(injection: { target: { tabId: number }; func: () => T }): Promise<{ result?: Awaited<T> }[]>;
  };
  readonly storage: {
    readonly local: StorageArea;
    readonly session: StorageArea;
    readonly onChanged: Event<(changes: Record<string, unknown>, area: string) => void>;
  };
  readonly alarms: {
    create(name: string, options: { periodInMinutes: number }): void;
    readonly onAlarm: Event<() => void>;
  };
  readonly permissions: { request(wanted: { origins: string[] }): Promise<boolean> };
  readonly runtime: { getURL(path: string): string; openOptionsPage(): Promise<void> };
  readonly action?: Action;
  /** The name of `action` in Firefox's Manifest V2. */
  readonly browserAction?: Action;
}

const names = globalThis as unknown as { browser?: Api; chrome?: Api };
/** Undefined outside an extension, as in the tests. */
export const api = (names.browser ?? names.chrome) as Api;
