/** The shapes of the Namlu page client (namlu.mjs). */
import type { NamluError } from './namlu.mjs';

export interface NamluOptions {
  /** The Namlu service, e.g. `https://namlu.example`. */
  readonly url: string;
  /** The app package name: offered Spaces, and the `app` of `extras` entries. */
  readonly app?: string;
  /** Force (or forbid) a full-page redirect instead of a window. Phones redirect by default. */
  readonly redirect?: boolean;
  /** Replaces browser facilities in tests. */
  readonly platform?: Record<string, unknown>;
}

export interface NamluPaymentRef { readonly id: string; readonly approveUrl: string }
export interface NamluSpaceRef { readonly id: string; readonly name: string }
export type NamluStatus = 'online' | 'offline' | 'disconnected';
export type NamluRows<T> = T[] & { readonly rowCount: number };

export interface NamluStatement { readonly sql: string; readonly params: readonly unknown[] }
export interface NamluStop<T> {
  (): void;
  readonly rows: NamluRows<T> | undefined;
  readonly error: NamluError | undefined;
}
export interface NamluLive<T = Record<string, any>> {
  /** Calls back with the rows now and whenever they change. Returns the function that stops it. */
  subscribe(onRows: (rows: NamluRows<T>) => void, onError?: (error: NamluError) => void): NamluStop<T>;
  readonly rows: NamluRows<T> | undefined;
  readonly error: NamluError | undefined;
}

export interface NamluExtra<T = unknown> { readonly key: string; readonly value: T; readonly owner: string; readonly mine: boolean }
export interface NamluExtras {
  set(collection: string, key: string, value: unknown): Promise<void>;
  get<T = any>(collection: string, key: string, options?: { owner?: string }): Promise<T | undefined>;
  list<T = any>(collection: string): Promise<NamluExtra<T>[]>;
  remove(collection: string, key: string): Promise<void>;
  /** `person` is that person's id in this Space: their alias id, as in `nml_owner`, not their principal. Resolves to the grant id. */
  share(collection: string, key: string, person: string, options?: { edit?: boolean }): Promise<string>;
}

export interface NamluSpace {
  readonly id: string;
  /** One statement in its own transaction; interpolated values are parameters. */
  sql<T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<NamluRows<T>>;
  stmt(strings: TemplateStringsArray, ...values: unknown[]): NamluStatement;
  /** All statements in one transaction; one array of rows each. */
  transaction(statements: NamluStatement[]): Promise<NamluRows<Record<string, any>>[]>;
  live<T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): NamluLive<T>;
  readonly status: NamluStatus;
  onStatus(listener: (status: NamluStatus) => void): () => void;
  readonly extras: NamluExtras;
}

export interface NamluPayment { readonly id: string; readonly status: 'pending' | 'paid' | 'declined' | 'expired'; readonly entryId?: string }
export interface NamluPayRequest {
  readonly to: { space: string; person: string; account?: undefined } | { account: string; space?: undefined; person?: undefined };
  /** Whole ku. */
  readonly amount: number;
  readonly memo?: string;
  readonly kind?: 'transfer' | 'tip';
  /** Repeating it returns the same payment. Random when omitted. */
  readonly idempotencyKey?: string;
}

export interface NamluRules {
  readonly pending: { readonly app?: string; readonly rule: string; readonly text: string; readonly required: boolean }[];
  readonly approveUrl: string | undefined;
  /** Call from a click: opens Namlu's screen for them. */
  open(): Promise<{ status: string | null; pending: NamluRules['pending'] }>;
}

/** What a full-page redirect was for, once it has returned. */
export type NamluReturned =
  | { type: 'connect'; status: 'connected'; spaces: NamluSpaceRef[] }
  | ({ type: 'payment' } & NamluPayment)
  | { type: 'rules'; status: string | null }
  | { type: 'connect' | 'payment' | 'rules'; status: 'failed'; error: NamluError };

export interface Namlu {
  readonly ready: Promise<NamluReturned | null>;
  /** Call from a click: opens Namlu's window and resolves once connected. `choose` shows the Space picker even when already connected. */
  connect(request?: { app?: string; spaces?: string[]; choose?: boolean }): Promise<{ spaces: NamluSpaceRef[] }>;
  disconnect(): Promise<void>;
  readonly connected: boolean;
  readonly spaces: NamluSpaceRef[];
  readonly status: NamluStatus;
  onStatus(listener: (status: NamluStatus) => void): () => void;
  /** By name or id. */
  space(nameOrId: string): NamluSpace;
  /** Call from a click: Namlu's window opens only when the amount is not within the page's allowance. */
  pay(request: NamluPayRequest): Promise<NamluPayment>;
  payment(id: string): Promise<NamluPayment>;
  rules(space: string | NamluSpaceRef | NamluSpace): Promise<NamluRules>;
  close(): void;
}

/** The window opened for Namlu. */
export interface NamluWindow {
  readonly closed: boolean;
  readonly location: { href: string };
  close?(): void;
  focus?(): void;
}

/** The browser facilities the client uses; `NamluOptions.platform` replaces them. */
export interface NamluPlatform {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly location: Pick<Location, 'origin' | 'href' | 'assign'>;
  open(url: string, name: string, features: string): NamluWindow | null;
  readonly BroadcastChannel?: typeof BroadcastChannel;
  readonly locks?: LockManager;
  online(): boolean;
  readonly window?: EventTarget;
  readonly document?: EventTarget & { readonly visibilityState?: string };
  prefersRedirect(): boolean;
  strictPopups(): boolean;
}
