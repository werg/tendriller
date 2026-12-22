import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** Owner extensions a page Worker or the agent program serves beside its session. */
export interface OwnerExtensions {
  readonly methods: Readonly<Record<string, (...args: any[]) => unknown>>;
  readonly access: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  /** Hear the owner's notices (`emit(message)`); returns the stop. */
  readonly subscribe?: (emit: (message: any) => void) => () => void;
  /** Stop what the extensions run (watches, subscriptions). */
  readonly close?: () => Promise<unknown>;
}
/**
 * Page access levels (`admission.access`) as the page's grants: the role `@anyone` and `@signed-in`
 * hold on the page, and who writes as a guest (`writer` on the public domains: `@signed-in`,
 * `@anyone` or nobody).
 */
export declare const ACCESS_LEVELS: Readonly<Record<'private' | 'read' | 'write' | 'write-anonymous', {
  readonly anyone: 'reader' | null;
  readonly signedIn: 'reader' | 'writer';
  readonly guests: '@signed-in' | '@anyone' | null;
}>>;
/** Set the page's access level on its log (owner or admin device); a private log takes only `private`. */
export declare function setAccess(app: LogApplicationSession, level: 'private' | 'read' | 'write' | 'write-anonymous', options?: { newlyCreated?: boolean; /** Declared key groups (`tendril.json` "groups"), fixed when the log is created. */ groups?: Readonly<Record<string, unknown>> | null }): Promise<void>;
/** Who writes without joining, where, and how much (`admission.guests`); null: nobody. */
export declare function guestsOf(app: LogApplicationSession): { readonly who: 'signed-in' | 'anyone'; readonly topics: readonly string[] | null; readonly limits: unknown } | null;
/** The role the owner's accounts hold on the page (the owner grant): `grp:owners`'s, else `owner`. */
export declare function ownerGrantOf(registers: unknown): string;
/** Set the owner grant: the role the owner's accounts hold on the page, on every device they sign in with. */
export declare function setOwnerGrant(app: LogApplicationSession, role: string): Promise<void>;
/** Which guests decide derivations: `anyone`, `signed-in` or `none` (members decide by their role). */
export declare function guestDecidersOf(registers: unknown): 'anyone' | 'signed-in' | 'none';
/** Let guests decide derivations (`anyone`, `signed-in`) or stop (`none`); needs `govern` (an owner's device). No fact when the log already says so. */
export declare function setGuestDeciders(app: LogApplicationSession, who: 'anyone' | 'signed-in' | 'none'): Promise<void>;
/** The access level the log's registers give. */
export declare function accessOf(app: LogApplicationSession): 'private' | 'read' | 'write' | 'write-anonymous';
export declare function admissionState(app: LogApplicationSession, options?: { readonly now?: number }): Promise<Record<string, unknown>>;
export declare function admissionExtensions(app: LogApplicationSession, options?: { readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown; readonly joinName?: () => Promise<string | undefined> }): OwnerExtensions;
/** `signIn()` returns the host's fresh sign-in attestation for this device (a recovery request carries it). */
export declare function pageOwnerExtensions(app: LogApplicationSession, options?: {
  readonly definition?: unknown; readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown; readonly signIn?: () => Promise<unknown>;
  readonly names?: import('./log-names.mjs').PageNames | null;
  /** The page's declaration of verified observations (exports, connections, outbox), applied on open. */
  readonly observations?: unknown;
  /** The device store the owner opened the session over: where connections keep their source page's address. */
  readonly store?: unknown;
  readonly verifier?: unknown;
  /** Declared key groups (`tendril.json` "groups"). */
  readonly groups?: Readonly<Record<string, unknown>> | null;
  /** What `upstreams.*` runs other pages' logs in, and how it reaches them (session/log-upstreams.mjs). */
  readonly upstreams?: import('./log-upstreams.mjs').UpstreamReach;
}): OwnerExtensions;
export declare function groupExtensions(app: LogApplicationSession): OwnerExtensions;
/** Where this device's content stands on the page log: `content.status`, `content.retry`, `content.release`. */
export declare function contentExtensions(app: LogApplicationSession): OwnerExtensions;
