import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** Owner extensions a page Worker or the agent program serves beside its session. */
export interface OwnerExtensions {
  readonly methods: Readonly<Record<string, (...args: any[]) => unknown>>;
  readonly access: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  readonly subscribe?: unknown;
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
export declare function setAccess(app: LogApplicationSession, level: 'private' | 'read' | 'write' | 'write-anonymous', options?: { newlyCreated?: boolean }): Promise<void>;
/** The access level the log's registers give. */
export declare function accessOf(app: LogApplicationSession): 'private' | 'read' | 'write' | 'write-anonymous';
export declare function admissionState(app: LogApplicationSession, options?: { readonly now?: number }): Promise<Record<string, unknown>>;
export declare function admissionExtensions(app: LogApplicationSession, options?: { readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown; readonly joinName?: () => Promise<string | undefined> }): OwnerExtensions;
/** `signIn()` returns the host's fresh sign-in attestation for this device (a recovery request carries it). */
export declare function pageOwnerExtensions(app: LogApplicationSession, options?: { readonly definition?: unknown; readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown; readonly signIn?: () => Promise<unknown>; readonly names?: import('./log-names.mjs').PageNames | null }): OwnerExtensions;
export declare function groupExtensions(app: LogApplicationSession): OwnerExtensions;
/** Where this device's content stands on the page log: `content.status`, `content.retry`, `content.release`. */
export declare function contentExtensions(app: LogApplicationSession): OwnerExtensions;
