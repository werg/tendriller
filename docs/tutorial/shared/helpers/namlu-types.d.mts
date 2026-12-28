/** The shapes of the Namlu page client (namlu.mjs). */
import type { NamluError } from './namlu.ts';

/** A unit people can pay with, as Namlu's `/.well-known/namlu.json` lists it under `money`. */
export interface MoneyLedger {
  name: string;
  ledger: { logId: string; domain: string };
  unit: string;
  decimals: number;
  service: string;
  /** Where the module that pays on it is. It runs in the page. */
  code?: string;
}

// Money, as Namlu's module answers it (its `packages/money`). Amounts are whole numbers, times are
// milliseconds since 1970, and accounts, transactions, holds and allowances are 64 hex characters.

/**
 * `approval`: the person decides in Namlu's window. `waiting`: signed, and the ledger has not taken it
 * so far; don't pay again under another id. `accepted`: it may still change. `final`: it can't.
 * `refused`: it never will happen. `declined`: the person's no. `expired`: nobody answered within a day.
 */
export type Status = 'approval' | 'waiting' | 'accepted' | 'final' | 'refused' | 'declined' | 'expired';
export interface Standing {
  status: Status;
  /** Why it was refused; or, while `waiting`, why the ledger refuses it for now. */
  reason?: string;
  approveUrl?: string;
  /** What the person was asked about a hold or an allowance that is there already. */
  question?: string;
}
type Settled<T> = T & {
  /** Resolves when it can no longer change. */
  settled(options?: { signal?: AbortSignal }): Promise<T>;
  /** The same as it is now. */
  refresh(): Promise<T>;
};
export interface PaymentState extends Standing {
  id: string;
  /** Null while the person has no account: their first signature makes it. */
  from: string | null;
  to: string;
  amount: number;
  tx?: string;
}
export interface Payment extends PaymentState {
  settled(options?: { signal?: AbortSignal }): Promise<Payment>;
  refresh(): Promise<Payment>;
  /** Proof for the payee, or null while there is none. */
  receipt(): Promise<string | null>;
}
export interface HoldState extends Standing {
  command?: string;
  id?: string;
  from: string | null;
  to: string;
  amount: number;
  /** Until then only the payee decides; afterwards it can only go back to the payer. */
  until: number;
  /** The digest of what it is for, or null. */
  reference: string | null;
  open: boolean;
  /** Once it is closed, where known: how much the payee kept. */
  captured?: number;
  inexact?: true;
}
export interface Hold extends HoldState {
  settled(options?: { signal?: AbortSignal }): Promise<Hold>;
  refresh(): Promise<Hold>;
  /** The payee keeps this much, or all; the rest returns to the payer. */
  capture(amount?: number): Promise<Hold>;
  release(): Promise<Hold>;
}
export interface AllowanceTerms {
  /** The key that may spend. */
  who: string;
  perPayment?: number;
  /** In any one day, counted from midnight UTC. */
  perDay?: number;
  perPeriod?: { amount: number; length: number };
  total?: number;
  start?: number;
  until?: number;
  recipients?: string[];
}
export interface Allowance extends AllowanceTerms, Standing {
  command?: string;
  id?: string;
  from: string | null;
  parent?: string;
  units?: string[];
  revoked: boolean;
  used: number;
  usedInPeriod: number;
  inexact?: true;
  settled(options?: { signal?: AbortSignal }): Promise<Allowance>;
  refresh(): Promise<Allowance>;
  /** Ends it, with everything passed on from it. */
  revoke(): Promise<Allowance>;
}
export interface Balance {
  available: number;
  held: number;
  owed: number;
  /** False while any of this may still change. */
  final: boolean;
  inexact?: true;
}
export interface MoneyInfo {
  ledger: { logId: string; domain: string };
  unit: string;
  decimals: number;
  /** This page's key, and the account it spends from: null before the person first signs something. */
  key: string;
  account: string | null;
}
/** What a page asks to spend by itself. */
export type Offer = Pick<AllowanceTerms, 'perPayment' | 'perDay' | 'total'> & {
  /** For how long: 1 to 90. */
  days: number;
  /** For a click on the very button that asks for this: ask anew although they said no. */
  again?: boolean;
};
export interface Offered {
  status: 'approval' | 'signed' | 'declined' | 'stopped' | 'used_up';
  approveUrl?: string;
}
export interface Money {
  info(): Promise<MoneyInfo>;
  balance(): Promise<Balance>;
  /** The account behind a name, or behind the id a Space's rows carry. */
  account(party: string): Promise<string>;
  /** Pass an `id` of your own and send the same again after any failure: it is paid at most once. */
  pay(p: { to: string; amount: number; id?: string }): Promise<Payment>;
  payment(id: string): Promise<Payment | null>;
  /** Sets money aside for `to`, who captures it until then. `for` names what it is for, or else the `id`. */
  hold(p: { to: string; amount: number; until: number | Date; for?: string; id?: string }): Promise<Hold>;
  findHold(id: string): Promise<Hold | null>;
  /**
   * The open holds from and for this account. With `for`: every hold that says it is for this, also the
   * closed ones unless `open`, so that nobody pays twice. Anyone may write any `for`: check the rest too.
   */
  holds(filter?: { for: string; open?: boolean }): Promise<Hold[]>;
  /** Lets another key spend from this account, within limits the ledger counts. */
  allow(p: Omit<AllowanceTerms, 'start' | 'until' | 'recipients'> & { start?: number | Date; until?: number | Date; recipients?: string[]; id?: string }): Promise<Allowance>;
  allowances(): Promise<Allowance[]>;
  /** Calls back after every change, and once at the start. Returns how to stop. */
  onChange(listener: () => void): () => void;
}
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
 * `to`: an account, or someone in the Space (`@ben`, their name there, or the id its rows carry).
 */
export interface NamluMoney extends Money {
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
  /** Imports a module by its address. */
  load(address: string): Promise<unknown>;
  open(url: string, name: string, features: string): NamluWindow | null;
  readonly BroadcastChannel?: typeof BroadcastChannel;
  readonly locks?: LockManager;
  online(): boolean;
  readonly window?: EventTarget;
  readonly document?: EventTarget & { readonly visibilityState?: string };
  prefersRedirect(): boolean;
  strictPopups(): boolean;
}
