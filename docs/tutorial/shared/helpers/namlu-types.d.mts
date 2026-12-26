/** The shapes of the Namlu page client (namlu.mjs). */
import type { NamluError } from './namlu.mjs';
import type { Hold, Money, Offer, Offered, Payment } from '../vendor/namlu-money/page.js';

/** What the client uses of a page's session. */
export interface NamluSession { readonly extensions: { call(name: string, args?: readonly unknown[]): Promise<unknown> } }
/** A Space the page asks for, as in `tendril.json`. */
export interface NamluSource {
  /** An app's name: a Space that has it. Or one Space's id, or `*` for any. */
  readonly space: string;
  /** `read` when left out. Namlu sees to it. */
  readonly rights?: 'read' | 'write';
  /** Shown to the person who is asked: up to 200 characters on one line. */
  readonly why: string;
}
export interface NamluOptions<Name extends string = string> {
  /** The Namlu service, e.g. `https://namlu.example`. */
  readonly url: string;
  /** The Spaces this page works with, by its own names for them. */
  readonly sources: Readonly<Record<Name, NamluSource>>;
  /** The page's session, or a function that answers it: money needs its Worker, which holds the keys. */
  readonly session?: NamluSession | (() => NamluSession | Promise<NamluSession>);
  /** Force (or forbid) a full-page redirect instead of a window. Phones redirect by default. */
  readonly redirect?: boolean;
  /** Replaces browser facilities in tests. */
  readonly platform?: Record<string, unknown>;
}

/** The Space that the person chose for a source, its name, and what the page may do there. */
export interface NamluGranted { readonly id: string; readonly name: string; readonly rights: 'read' | 'write' }
export type NamluRows<T> = T[] & { readonly rowCount: number };

export interface NamluStatement { readonly sql: string; readonly params: readonly unknown[] }
export interface NamluExtra<T = unknown> { readonly key: string; readonly value: T; readonly owner: string; readonly mine: boolean }
export interface NamluExtras {
  set(collection: string, key: string, value: unknown): Promise<void>;
  get<T = any>(collection: string, key: string, options?: { owner?: string }): Promise<T | undefined>;
  list<T = any>(collection: string): Promise<NamluExtra<T>[]>;
  remove(collection: string, key: string): Promise<void>;
  /** `person` is that person's id in this Space: their alias id, as in `nml_owner`, not their principal. Resolves to the grant id. */
  share(collection: string, key: string, person: string, options?: { edit?: boolean }): Promise<string>;
}

/** What a change notice says: the tables in which rows changed that the session has shown, or none named when it may be any. */
export interface NamluChange { readonly kind: 'materialized'; readonly changedTables?: readonly string[] }
/** The words a page's own log has, so that `syncState` and `zeroRecordState` work for a Space as well. */
export interface NamluSpaceStatus {
  readonly phase: 'ready' | 'closed';
  /** Connected, and Namlu can be reached. */
  readonly online: boolean;
  readonly extensions: {
    /**
     * `awaiting-admission`: this page is not connected, or was not allowed this Space. `unknown`: offline.
     * `current`: what was read contains every change so far, and the next one will be told.
     */
    readonly history: 'awaiting-admission' | 'unknown' | 'catching-up' | 'current';
  };
  /** Why the last visit to Namlu gave no Space here: `access_denied` is the person's no. */
  readonly error?: { readonly code: string; readonly message: string };
}
/** Reading for a live view. */
export interface NamluView {
  /** The same as long as the rows are. Complete once everything asked has been answered. */
  readonly revision: { readonly digest: string };
  /** One statement, read only. Those asked in one go are read in one transaction. */
  sql<T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<NamluRows<T>>;
  release(): void;
}

/** A Space as a session: `createLiveView(space, view => view.sql`…`)` shows rows and keeps them current. */
export interface NamluSpace {
  /** Those of the Space that the person chose; null until then. */
  readonly id: string | null;
  readonly name: string | null;
  readonly rights: 'read' | 'write' | null;
  /** One statement in its own transaction; interpolated values are parameters. Done once it resolves. */
  sql<T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<NamluRows<T>>;
  stmt(strings: TemplateStringsArray, ...values: unknown[]): NamluStatement;
  /** All statements in one transaction; one array of rows each. */
  transaction(statements: readonly NamluStatement[]): Promise<NamluRows<Record<string, any>>[]>;
  readonly extras: NamluExtras;
  /** The sharing rules that wait for the person here. */
  rules(): Promise<NamluRules>;
  /** Whether this page is connected and was allowed this Space. */
  isMember(): boolean;
  /** Call from a click: Namlu's window, for all of the page's Spaces at once. `choose` shows the choice also when nothing new is asked. */
  join(request?: { choose?: boolean }): Promise<void>;
  /** Ends the page's connection to Namlu, for all of its Spaces. */
  leave(): Promise<void>;
  readView(): Promise<NamluView>;
  onChange(listener: (change: NamluChange) => void): () => void;
  onStatus(listener: (status: NamluSpaceStatus) => void): () => void;
  readonly status: NamluSpaceStatus;
  /** Ends what follows this session. The page stays connected. */
  close(): void;
}

/**
 * Money of the person in one Space. Amounts are whole numbers. `pay`, `hold` and `offer`, and `capture`,
 * `release` and `revoke` on what the others answer, are called from a click: Namlu's window opens when the page may not do it by itself. They answer once the person has
 * decided; `approval` means that they closed the window, and may still decide.
 */
export interface NamluMoney extends Money {
  /** `to`: an account, or someone in the Space (`@ben`, their name there, or the id its rows carry). */
  pay(request: { to: string; amount: number; id?: string }): Promise<Payment>;
  /** `for`: what it is for (the `id` when left out). It goes on the ledger as a digest, `hold.reference`. */
  hold(request: { to: string; amount: number; until: number | Date; for?: string; id?: string }): Promise<Hold>;
  /** Asks the person to let this page spend by itself, for `days` (1 to 90). The same terms are answered once; `again: true` asks anew, for a click on that very button. */
  offer(terms: Offer): Promise<Offered>;
}
/** An allowance to ask for on connecting. `source`: the first one allowed when left out. */
export type NamluAllow = Offer & { source?: string; unit?: string };
/** What became of it. `failed`: the page is connected and nothing was allowed. */
export interface NamluAllowance { readonly status: Offered['status'] | 'failed'; readonly error?: Error & { code?: string } }

export interface NamluRules {
  readonly pending: { readonly app?: string; readonly rule: string; readonly text: string; readonly required: boolean }[];
  readonly approveUrl: string | undefined;
  /** Call from a click: opens Namlu's screen for them. */
  open(): Promise<{ status: string | null; pending: NamluRules['pending'] }>;
}

/** What a full-page redirect was for, once it has returned. */
export type NamluReturned =
  | { type: 'connect'; status: 'connected' }
  /** `id`: look it up with `connection.money(source).payment(id)` or `.findHold(id)`. */
  | { type: 'payment' | 'hold' | 'capture' | 'allowance'; status: string | null; source: string; id?: string }
  | { type: 'rules'; status: string | null }
  | { type: 'connect' | 'payment' | 'hold' | 'capture' | 'allowance' | 'rules'; status: 'failed'; error: NamluError };

/** Options for Chronolog "Sign in with Home" (named seat OR keyless ZK pseudonym facet). */
export interface NamluHomeSignInRequest {
  /** Address of the user's Tendriller Personal Home (opens popup), unless `signChallenge` is supplied directly. */
  readonly homeUrl?: string;
  /** Target Space id (defaults to the first Space in `sources` whose `space` is a UUID, or `'namlu:api'`). */
  readonly spaceId?: string;
  /** Preferred facet mode offered to Home. */
  readonly preferredFacetKind?: 'named' | 'zk_pseudonym';
  /** Optional display label for a ZK pseudonym inside the Space. */
  readonly displayLabel?: string;
  /** Optional Space join key to enroll explicitly via `POST /spaces/:id/enrollments` after sign-in. */
  readonly joinKey?: string;
  /** Optional headless / worker callback that answers a `chronolog/home-signin/v1` challenge directly. */
  readonly signChallenge?: (challenge: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

/** What belongs to all Spaces of the page. */
export interface NamluConnection {
  /** What a full-page redirect was for, once at start-up; null without one. */
  readonly ready: Promise<NamluReturned | null>;
  /**
   * Call from a click: like `join`. `allow` goes on in the same window to ask whether this page may spend by itself; whatever
   * the person says, the page is connected.
   */
  connect(request?: { choose?: boolean; allow?: NamluAllow }): Promise<{ allowance?: NamluAllowance }>;
  /**
   * Authenticate directly with Chronolog "Sign in with Home" (Named seat path proof OR Keyless ZK Pseudonym proof),
   * bypassing centralized OAuth redirects and cookies.
   */
  signInWithHome(request?: NamluHomeSignInRequest): Promise<{ readonly authMode: string; readonly subjectId: string; readonly markHex: string | null }>;
  disconnect(): Promise<void>;
  readonly connected: boolean;
  /** The person's money in one of the Spaces. `unit` by name, else the service's first. */
  money(source: string, unit?: string): NamluMoney;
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
