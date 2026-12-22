import type { LogApplicationSession } from '@chronolog/peer-session';

export declare const RELEASES_MODULE: 'tendriller/releases';
export declare const RELEASES_SOURCE: string;
export declare const EAGER_FILE_BYTES: number;
export declare const PRIVATE_RELEASE_MAX_FILES: number;

export interface PrivateReleaseFile {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
  readonly content: { readonly id: string; readonly [key: string]: unknown };
}

export interface PrivateRelease {
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly treeRoot: string;
  readonly timestampMs: number;
  readonly files: readonly PrivateReleaseFile[];
}

export interface PrivateReleasesState {
  readonly branches: Readonly<Record<string, { readonly current: PrivateRelease; readonly revision: number }>>;
  readonly routes?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
}

export interface PublishPrivateReleaseOptions {
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array; readonly type?: string }[];
  readonly entry: string;
  readonly css?: readonly string[];
  readonly params?: Record<string, unknown>;
  /** `default` (the page's own key group), a declared group's id, or its label. */
  readonly group?: string;
  readonly branch?: string;
  readonly timestampMs?: number;
  readonly buildAttestation?: unknown;
  readonly signal?: AbortSignal;
}

export interface OpenedPrivateRelease {
  readonly treeRoot: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array; readonly type: string }[];
  readonly lazy: readonly { readonly path: string; readonly size: number; readonly type: string }[];
  readFile(path: string): Promise<{ readonly path: string; readonly bytes: Uint8Array; readonly type: string } | null>;
}

export declare function releasesTopic(domain: string): string;
export declare function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string>;
export declare function privateReleaseTreeRoot(files: readonly PrivateReleaseFile[]): Promise<string>;
export declare function selfAdmissionContext(app: LogApplicationSession): {
  readonly selfPublicKey?: string;
  readonly selfAccountId?: string;
  readonly selfInviteId?: string;
  readonly selfInviteIds?: readonly string[];
};
export declare function resolveEncryptedBranch(input: {
  readonly publicationsByGroup: Readonly<Record<string, PrivateReleasesState>> | null | undefined;
  readonly selfPublicKey?: string | null;
  readonly selfAccountId?: string | null;
  readonly selfInviteId?: string | null;
  readonly selfInviteIds?: readonly string[] | null;
  readonly selfLinkId?: string | null;
  readonly fragmentBranch?: string | null;
}): (Record<string, unknown> & { readonly group: string; readonly branch: string; readonly record: PrivateRelease; readonly available: readonly { readonly group: string; readonly branch: string }[] }) | null;
export declare function setPrivateReleaseRoute(app: LogApplicationSession, options: {
  readonly target: string;
  readonly branch?: string | null;
  readonly group?: string;
}): Promise<{ readonly target: string; readonly branch: string | null; readonly group: string; readonly opId?: string | null }>;
export declare function setPrivateDefaultBranch(app: LogApplicationSession, options: {
  readonly branch: string;
  readonly group?: string;
}): Promise<{ readonly defaultBranch: string; readonly group: string; readonly opId?: string | null }>;
export declare function publishPrivateRelease(app: LogApplicationSession, options: PublishPrivateReleaseOptions): Promise<{
  readonly branch: string; readonly group: string; readonly treeRoot: string; readonly revision: number; readonly unchanged?: true; readonly opId?: string | null;
}>;
export declare function readPrivateReleases(app: LogApplicationSession): Record<string, PrivateReleasesState>;
export declare function privateReleaseHistory(app: LogApplicationSession, options?: { readonly group?: string; readonly branch?: string }): (PrivateRelease & { readonly revision: number; readonly publishedAtMs: number })[];
export declare function unpublishPrivateRelease(app: LogApplicationSession, options: { readonly group?: string; readonly branch: string }): Promise<{ readonly unpublished: boolean; readonly branch: string }>;
export declare function openPrivateRelease(app: LogApplicationSession, release: PrivateRelease, options?: { readonly eagerBytes?: number; readonly eagerTotalBytes?: number }): Promise<OpenedPrivateRelease>;
export declare function isPrivatePage(app: LogApplicationSession): boolean;
/** Seal a release record under its group's key in this device's local content store (pinned, never sent to the service); returns its reference. */
export declare function sealRememberedRelease(app: LogApplicationSession, options: { readonly release: PrivateRelease; readonly group?: string }): Promise<unknown>;
/** The release a sealed reference holds on this device, or null when absent or unreadable here. */
export declare function openRememberedRelease(app: LogApplicationSession, options: { readonly ref: unknown }): Promise<PrivateRelease | null>;
export declare function forgetRememberedRelease(app: LogApplicationSession, options: { readonly ref: unknown }): Promise<true>;
export declare function prewarmPrivateRelease(app: LogApplicationSession): Promise<OpenedPrivateRelease> | null;
export declare function privateReleaseExtensions(app: LogApplicationSession): { readonly methods: Record<string, (...args: any[]) => unknown>; readonly access: Record<string, 'read' | 'write'> };
/** Every private release this device can read, opened for a copy of the page. */
export declare function capturePrivateReleases(app: LogApplicationSession, options?: { readonly maxBytes?: number; readonly pageOnly?: boolean }): Promise<{ readonly releases: any[]; readonly unreadable: string[]; readonly withheld: string[] }>;
/** Seal a captured release again under this copy's key groups. */
export declare function copyPrivateRelease(app: LogApplicationSession, copy: any): Promise<any>;
/** Whether `topic` holds a domain's private releases. */
export declare const isReleasesTopic: (topic: unknown) => boolean;
