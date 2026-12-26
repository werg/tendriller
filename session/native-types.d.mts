// The types of session/native.mjs, which exports each of them under the same name.
import type { LogOwnerPort, connectLogApplication } from '@chronolog/peer-session/log-service';
import type { LocalIpcDescriptor } from './ipc.mjs';
import type { BlobCapableSession } from './publication-blobs.mjs';
import type { PublicationAsset } from './publication.mjs';
import type { TunnelPeers } from './tunnel-types.mjs';

export type NativeCapability = 'commands' | 'queries' | 'events' | 'content' | 'signals' | 'operations' | 'diagnostics' | 'admission' | 'extensions' | 'publish' | 'replication';
/** What a binding's clients may do on the owner they attach to. */
export interface NativeAttachmentPolicy {
  readonly capabilities?: readonly NativeCapability[];
  readonly commands?: readonly string[];
  readonly queries?: readonly string[];
  readonly identity?: { readonly principalId?: string; readonly agentBindingId?: string; readonly deviceProfileId?: string };
  readonly context?: { readonly viewId?: string; readonly documentPath?: string; readonly publicationId?: string; readonly runId?: string };
  readonly contextEvidence?: 'caller-asserted' | 'owner-validated';
  readonly maxRequests?: number;
  readonly maxViews?: number;
  readonly rawSubmit?: boolean;
  readonly rawSql?: boolean;
  /** Keep the client's operation IDs as they are instead of scoping them to the binding. */
  readonly preserveOperationId?: boolean;
}
/** The port the log owner protocol runs over. */
export type NativeEndpoint = LogOwnerPort;
/** Publishing through the owner's process. */
export interface NativeControlProxy {
  definition(): Promise<unknown>;
  publication(): Promise<unknown>;
  preparePublication(input: unknown): Promise<unknown>;
  publish(publication: unknown, assets: readonly PublicationAsset[]): Promise<unknown>;
}
/** The one process that holds the page's signer, as the supervisor serves it. */
export interface NativeSessionOwner {
  readonly session: BlobCapableSession & {
    readonly applicationId: string;
    readonly identity: { readonly publicKey: string };
    readonly signal?: AbortSignal;
    /** Looks a retained operation up by its fact id. */
    readonly operations?: { get?(id: string): Promise<{ readonly operationId?: string } | null | undefined> };
  };
  readonly control?: NativeControlProxy;
  readonly rtc?: TunnelPeers;
  attach(endpoint: NativeEndpoint, policy?: NativeAttachmentPolicy): () => void;
  close(): Promise<void>;
}
export interface NativeBinding { readonly id: string; revision: number; active: boolean; readonly policy: NativeAttachmentPolicy }
/** A binding as `bindings.json` keeps it: `hash` is its token's SHA-256. */
export interface NativeBindingRecord extends NativeBinding { hash: string }
/** A binding given at startup: a name, its token (`createNativeAttachmentKey`) and what it may do. */
export interface NativeBindingInput { readonly id: string; readonly token: string; readonly policy?: NativeAttachmentPolicy }
/** A binding's credential, shown once. */
export interface NativeBindingCredential { readonly id: string; readonly token: string; readonly revision: number }
/** The signer and application a profile is pinned to. */
export interface NativeProfile { readonly version: 1; readonly profileId: string; readonly applicationId: string; readonly publicKey: string }

/** What both kinds of supervisor offer. */
export interface NativeSupervisorBase {
  readonly socketPath: string;
  readonly endpoint: Readonly<LocalIpcDescriptor>;
  readonly activeClients: number;
  /** Close once the last client has detached (now, when there is none). */
  markCloseWhenIdle(): Promise<void> | undefined;
  close(): Promise<void>;
  bindings(): NativeBinding[];
  createBinding(options?: { readonly id?: string; readonly policy?: NativeAttachmentPolicy }): Promise<NativeBindingCredential>;
  rotateBinding(id: string, token?: string): Promise<NativeBindingCredential>;
  revokeBinding(id: string): Promise<void>;
}
export interface NativeSessionSupervisor extends NativeSupervisorBase {
  readonly profile: NativeProfile;
}
export interface NativeWorkspaceSupervisor extends NativeSupervisorBase {
  readonly workspaceId: string;
  /** Admit an opened page owner; its profile pins signer and application. */
  addPage(pageId: string, owner: NativeSessionOwner): Promise<NativeProfile>;
  removePage(pageId: string): Promise<boolean>;
  pages(): { page: string; profile: NativeProfile }[];
}
export interface NativeSupervisorLimits {
  readonly bindings?: readonly NativeBindingInput[];
  readonly maxClients?: number;
  readonly maxClientsPerBinding?: number;
  readonly maxBindings?: number;
  readonly handshakeTimeoutMs?: number;
  readonly preferredTransport?: 'auto' | 'loopback-tcp';
  readonly signal?: AbortSignal;
}
/** Opens the page's owner, once the profile's fence is held. */
export type OpenNativeOwner = (options: { readonly signal?: AbortSignal; readonly profileId: string }) => NativeSessionOwner | Promise<NativeSessionOwner>;
export interface NativeSessionSupervisorOptions extends NativeSupervisorLimits {
  readonly directory: string;
  readonly profileId: string;
  readonly openOwner: OpenNativeOwner;
}
export interface NativeWorkspaceSupervisorOptions extends NativeSupervisorLimits {
  readonly directory: string;
  readonly workspaceId: string;
}

/** What attaching needs of the session `connect` opens: `connectPageOwner`'s, or a caller's own. */
export interface NativeAttachedSession {
  readonly applicationId: string;
  readonly signal: AbortSignal;
  close(): unknown;
}
/** Stable authenticated binding namespace; the supervisor separately enforces it. */
export interface NativeOperationScope { readonly scopeOperationId: (localOperationId: string) => string }
/** How to reach the owner at `endpoint` (default `connectPageOwner`: the page's session). */
export type ConnectNativeOwner<Session> = (endpoint: NativeEndpoint, options: { readonly applicationId: string; readonly context?: NativeAttachmentPolicy['context'] }) => Promise<Session>;
export interface NativeAttachOptions<Session> {
  readonly directory: string;
  readonly token: string;
  readonly connect?: ConnectNativeOwner<Session>;
  readonly applicationId: string;
  /** Required for a workspace supervisor; omitted for a single-profile supervisor. */
  readonly page?: string;
  readonly context?: NativeAttachmentPolicy['context'];
  readonly preserveOperationId?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
export interface NativeAttachment<Session> {
  readonly session: Session & NativeOperationScope;
  readonly control: NativeControlProxy;
  readonly rtc?: TunnelPeers;
  readonly mode: 'attach';
  readonly transport: LocalIpcDescriptor['transport'];
  detach(): Promise<void>;
}
export interface NativeConnectOptions<Session> {
  readonly directory: string;
  readonly profileId: string;
  readonly openOwner: OpenNativeOwner;
  readonly connect?: ConnectNativeOwner<Session>;
  readonly applicationId: string;
  /** Open the owner in this process under the fence, with no socket. */
  readonly bounded?: boolean;
  readonly preferredTransport?: 'auto' | 'loopback-tcp';
  readonly context?: NativeAttachmentPolicy['context'];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
/** A connection to the page's owner: attached to one already running, to one started here, or the owner itself (`bounded`). */
export interface NativeConnection<Session> {
  readonly session: Session;
  readonly mode: 'attach' | 'shared-owner' | 'bounded';
  readonly control?: NativeControlProxy;
  readonly transport?: LocalIpcDescriptor['transport'];
  readonly startedSupervisor?: boolean;
  readonly supervisor?: NativeSessionSupervisor;
  readonly owner?: NativeSessionOwner;
  detach(): Promise<void>;
  close(): Promise<void>;
}
export type ConnectOwnerOptions = { readonly applicationId?: string } & Pick<NonNullable<Parameters<typeof connectLogApplication>[1]>, 'timeoutMs'>;

/** A frame a client sends, its fields read one by one: `attach` first, then `frame` and `control`. */
export interface SupervisorFrame {
  readonly type?: unknown;
  readonly protocol?: unknown;
  readonly token?: unknown;
  readonly page?: unknown;
  readonly loopbackToken?: unknown;
  readonly applicationId?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly args?: unknown;
  readonly value?: unknown;
  readonly peerId?: unknown;
  readonly streamId?: unknown;
  readonly label?: unknown;
  readonly ordered?: unknown;
  readonly data?: unknown;
}
/** A `control` frame, once checked. */
export interface ControlFrame { readonly id: number; readonly method: string; readonly args: readonly unknown[] }
/** A request of the log owner protocol, once checked. */
export interface OwnerFrame { readonly protocol: string; readonly id: number; readonly method: string; readonly args: readonly unknown[] }
/** An owner's failed control request, as the supervisor's reply carries it. */
export interface ControlError {
  readonly name?: string;
  readonly message?: string;
  readonly code?: string;
  readonly status?: number;
  readonly outcome?: unknown;
  readonly phase?: unknown;
  readonly receipt?: unknown;
  readonly operationId?: string;
  readonly publicationId?: string;
}
/** A frame the supervisor answers with. */
export interface SupervisorReply {
  readonly type?: string;
  readonly code?: string;
  readonly bindingId?: string;
  readonly rtcAvailable?: boolean;
  readonly id?: number;
  readonly error?: ControlError;
  readonly value?: unknown;
  readonly event?: 'connected' | 'disconnected';
  readonly peerId?: string;
  readonly streamId?: string;
  readonly label?: string;
  readonly data?: Uint8Array | string;
}
