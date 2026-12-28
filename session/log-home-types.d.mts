// Types of session/log-home.ts, which exports them under the same names: a type-only file, so that the
// declarations of other packages name `@tendriller/core/log-home` for them.
import type { LogApplicationSession } from './log-primitives.ts';
import type { HomeSeal, PageAccessSummary } from './log-home.ts';
import type { HomeSealAnswer } from './log-home-keyring.ts';

/** The host's word that a device is an account's. */
type JoinAttestation = NonNullable<NonNullable<Parameters<LogApplicationSession['requestRecovery']>[0]>['attestation']>;

/** What the host answers on each route of an account's page Home reads. */
export interface HomePageAnswers {
  'access': PageAccessSummary;
  'home-seal': { readonly seal: HomeSeal | null } & HomeSealAnswer;
  'hold-devices': { readonly held: readonly string[], readonly access: PageAccessSummary };
  'attest': JoinAttestation;
  'invite-email': { readonly link: string };
}

export interface HomePageJson {
  <K extends keyof HomePageAnswers>(pageId: string, sub: K, body?: unknown): Promise<HomePageAnswers[K]>;
  (pageId: string, sub: 'home-seal', body: unknown, method: 'PUT'): Promise<{ readonly stored?: boolean, readonly seal?: { readonly keyring: string, readonly inbox: string } | null }>;
}

/** Why Home's list did not go out. */
export interface HomeListFailure { readonly code: string | null; readonly message: string }

/** Why a page, or Home, still has a device being removed. */
export type OpenReason = 'waiting' | 'approves' | 'quorum' | 'unclear' | 'unreachable' | 'unlinked' | 'made-here' | 'new-here' | 'home-first' | 'refused' | 'relink' | 'turned-down' | 'unkeyed';
/** An entry of a page nobody can match to a device yet. */
export interface UnclearEntry { readonly publicKey: string; readonly browser: string | null; readonly label: string; readonly notedAtMs: number | null }
export interface ListedPage { readonly id: string; readonly title: string | null; readonly url: string }
export interface RemovalPage {
  readonly pageId: string;
  readonly url: string | null;
  readonly title: string | null;
  readonly state: 'waiting' | 'working' | 'done' | 'open';
  readonly reason?: OpenReason;
  readonly message?: string;
  readonly unclear?: readonly UnclearEntry[];
  /** The person's other devices there. */
  readonly left?: number;
  readonly invites?: number;
}
/** How the removal of one of the person's devices stands. */
export interface RemovalView {
  readonly device: string;
  readonly label: string;
  readonly startedAtMs: number;
  readonly running: boolean;
  readonly home: { readonly state: 'waiting' | 'done' | 'open'; readonly reason?: OpenReason; readonly message?: string };
  readonly pages: readonly RemovalPage[];
  /** Other people's pages the person is on. */
  readonly others: readonly ListedPage[];
  readonly done: boolean;
  /** Nobody noted which browser it is, so every other one was signed out. */
  readonly everyBrowser: boolean;
}
