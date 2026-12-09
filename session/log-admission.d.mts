import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** Owner extensions a page Worker or the agent program serves beside its session. */
export interface OwnerExtensions {
  readonly methods: Readonly<Record<string, (...args: any[]) => unknown>>;
  readonly access: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  readonly subscribe?: unknown;
}
export declare function admissionState(app: LogApplicationSession, options?: { readonly now?: number }): Promise<Record<string, unknown>>;
export declare function admissionExtensions(app: LogApplicationSession, options?: { readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown }): OwnerExtensions;
/** `signIn()` returns the host's fresh sign-in attestation for this device (a recovery request carries it). */
export declare function pageOwnerExtensions(app: LogApplicationSession, options?: { readonly definition?: unknown; readonly onJoined?: () => Promise<void>; readonly inviteEmail?: unknown; readonly signIn?: () => Promise<unknown> }): OwnerExtensions;
export declare function groupExtensions(app: LogApplicationSession): OwnerExtensions;
/** Where this device's content stands on the page log: `content.status`, `content.retry`, `content.release`. */
export declare function contentExtensions(app: LogApplicationSession): OwnerExtensions;
