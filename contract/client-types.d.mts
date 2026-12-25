import type { ServiceDescriptor, WireContracts } from './index.mjs';
import type { ApplicationSelection } from './application.mjs';
import type { BroadcastAudience, BroadcastFeedResult, BroadcastPublicKey, ChangelogResponse, ClientVersions, SignedBroadcast } from './broadcasts.mjs';
/** A page as the host lists it: name, page_url and application are null while the page's details are momentarily unavailable. */
export type AgentPage = WireContracts['agentPage'] & { granted?: boolean };
/** A page the host has just created or granted. */
export type CreatedAgentPage = AgentPage & { page_url: string; application: ApplicationSelection };
/** The page an account or organization opens as its home. */
export interface HomePage { id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number }
export interface AgentHome { home: { account: HomePage | null; orgs: Array<HomePage & { scope: string; display_name: string }> } }
export interface SubdomainResult {
  id: string;
  subdomain: string | null;
  page_url: string;
  bare_url: string;
  fallback_page_url: string;
  fallback_bare_url: string;
  previous_tendril_id?: string | null;
  swapped_subdomain?: string | null;
}
export interface SubdomainCheckResult {
  subdomain: string | null;
  available: boolean;
  reason?: 'invalid' | 'in_use';
  preview_url?: string;
}
/** Page lifecycle: archived pages free an active slot; host_data_deleted keeps only a tombstone. */
export type PageLifecycle = 'active' | 'restoring' | 'archived' | 'host_data_deleted' | 'held';
export interface PageListOptions {
  cursor?: string; search?: string; state?: 'all' | 'active' | 'archived' | 'host_data_deleted' | 'pinned';
  sort?: 'last_active' | 'created' | 'size'; limit?: number; scope?: 'granted' | 'account'; signal?: AbortSignal;
}
export interface AgentPageList { pages: AgentPage[]; next_cursor?: string | null; total?: number }
export interface PageLifecycleResult { id: string; lifecycle: PageLifecycle; pinned: boolean; reseed?: 'none' | 'required'; [key: string]: unknown }
export type AgentCredential = WireContracts['agentCredential'];
export interface ClientOptions { fetch?: typeof globalThis.fetch; WebSocket?: HubTransportConstructor; hub?: Partial<AgentHubOptions> }
export interface RequestOptions { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> }
export interface PageLogTransport {
  fetch: typeof globalThis.fetch;
  /** The service address in use, or null while calls go to the page's own host. */
  readonly route: string | null;
  check(options?: { signal?: AbortSignal }): Promise<{ reachable: boolean; route: string | null; status?: number; reason?: string }>;
}
/** A page client, based at /api/agent/pages/<id>. */
export interface PageClient {
  readonly id: string;
  readonly base: string;
  request<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  /** A hub stream onto one page socket endpoint (setup/watch). */
  socket(path: string, protocols?: readonly string[]): HubSocket;
  /** Authenticated raw fetch confined to this page's routes, for helpers that take a fetch. Accepts a URL string or URL; a Request object is refused. */
  fetch(url: URL | RequestInfo, init?: RequestInit): Promise<Response>;
  /** A fetch for this page's log that moves to the service's own addresses when this network refuses the page's host. */
  logTransport(options: { pageUrl: string; onRoute?: (value: { route: string; reason?: string }) => void }): PageLogTransport;
  info(): Promise<Record<string, unknown>>;
  /** Set this agent's page-specific @handle and optional bio without changing other pages. */
  setAgentProfile(profile: { handle?: string; bio?: string }, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  setSubdomain(subdomain: string | null, options?: { reassign?: boolean; swap?: boolean; signal?: AbortSignal }): Promise<SubdomainResult>;
  /** Free this page's active slot; host data and every device copy are kept. */
  archive(options?: { signal?: AbortSignal }): Promise<PageLifecycleResult>;
  /** Make the page active again; `reseed: 'required'` means a peer must re-seed the deleted host copy. `start_over` gives up on a log no device holds: the page gets a new, empty one. */
  restore(options?: { signal?: AbortSignal; body?: { start_over?: boolean } }): Promise<PageLifecycleResult>;
  /** Pinned pages are never archived or deleted automatically. */
  pin(pinned: boolean, options?: { signal?: AbortSignal }): Promise<PageLifecycleResult>;
  service(): Promise<ServiceDescriptor>;
}
export interface AgentClient {
  readonly service: string;
  request<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  self(options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  updateProfile(body: { handle?: string; bio?: string }, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  checkSubdomain(name: string, options?: { pageId?: string; signal?: AbortSignal }): Promise<SubdomainCheckResult>;
  readonly home: {
    get(options?: { signal?: AbortSignal }): Promise<AgentHome>;
    set(input: { pageId: string; org?: string }, options?: { signal?: AbortSignal }): Promise<AgentHome>;
    clear(input?: { org?: string }, options?: { signal?: AbortSignal }): Promise<AgentHome>;
  };
  reportVersions(versions: ClientVersions, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  broadcasts(options?: { audience?: BroadcastAudience; since?: number; verifyKeys?: readonly BroadcastPublicKey[] | 'discover'; etag?: string | null; signal?: AbortSignal }): Promise<BroadcastFeedResult>;
  broadcastKeys(options?: { signal?: AbortSignal }): Promise<{ issuer: string; keys: BroadcastPublicKey[] }>;
  changelog(options?: { since?: string; sinceCore?: string; category?: 'feature' | 'deprecation' | 'breaking' | 'security'; limit?: number; signal?: AbortSignal }): Promise<ChangelogResponse>;
  readonly pages: {
    list(options?: PageListOptions): Promise<AgentPageList>;
    all(options?: Omit<PageListOptions, 'cursor'>): AsyncIterable<AgentPage>;
    create(body?: WireContracts['agentPageCreate'], options?: { signal?: AbortSignal }): Promise<CreatedAgentPage>;
    redeem(code: string, options?: { handle?: string; bio?: string; signal?: AbortSignal }): Promise<{ agent: Record<string, unknown>; page: AgentPage & { granted: true; role?: string }; service: string }>;
  };
  readonly actions: {
    run(action: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  };
  page(id: string, options?: { applicationId?: string }): PageClient;
  readonly hub: AgentHub;
  close(): void;
}
export interface HubSocket extends EventTarget {
  readonly readyState: number; readonly protocol: string; readonly page: string; readonly path: string; readonly bufferedAmount: number;
  binaryType: 'arraybuffer' | 'blob';
  onopen: ((event: Event) => void) | null; onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null; onerror: ((event: Event) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}
export interface HubEvent { readonly page: string; readonly kind: 'grant' | 'revoked' | 'page-deleted' | 'page-lifecycle' | 'publication' | 'agents-changed' | (string & {}); readonly data: unknown }
export interface HubBroadcastBatch {
  readonly issuer: string;
  readonly keys: readonly BroadcastPublicKey[];
  readonly latest_seq: number;
  readonly broadcasts: readonly SignedBroadcast[];
}
export interface HubStatus { readonly state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'replaced' | 'revoked' | 'closed'; readonly retryInMs?: number; readonly reconnected?: boolean }
/** What the hub uses of a WebSocket implementation. */
export type HubTransport = Pick<WebSocket, 'send' | 'close' | 'addEventListener'> & { readonly readyState: number };
export type HubTransportConstructor = new (url: string, protocols: string[]) => HubTransport;
export interface AgentHubOptions { service: string; token: string; WebSocket?: HubTransportConstructor; probe?: (options: { signal: AbortSignal }) => Promise<unknown>;
  retryMs?: number; maxRetryMs?: number; pingMs?: number; openTimeoutMs?: number; keepAlive?: boolean;
  versions?: ClientVersions; lastBroadcastSeq?: number }
export interface AgentHub {
  readonly state: HubStatus['state'];
  readonly streams: number;
  socket(page: string, path: string, protocols?: readonly string[]): HubSocket;
  events(listener: (event: HubEvent) => void): () => void;
  broadcasts(listener: (batch: HubBroadcastBatch) => void): () => void;
  sendHello(options?: { versions?: ClientVersions; lastBroadcastSeq?: number }): void;
  onStatus(listener: (status: HubStatus) => void): () => boolean;
  connect(): void;
  close(): void;
}
export type { ServiceDescriptor };
/** What `requestAgentAccess` answers; `secret` stays on this machine. */
export interface AgentAccessRequest { request_id: string; secret: string; user_code: string; approve_url: string; connect_url: string; expires_at: number; interval: number }
export interface AgentAccessStatus { state: 'pending' | 'approved' | 'denied' | 'expired'; handle: string; expires_at: number; enrolled?: boolean; role?: string; list_pages?: boolean; pages?: { id: string }[] }
export interface ServiceReadiness {
  schemaVersion: 1;
  serviceOrigin: string;
  environment: { id: string; label: string; kind: 'deployment' | 'preview' | 'local' };
  build: { coreRelease: string; runtimeId: string; platformId?: string | null; sourceCommit: string | null; compositionId?: string | null };
  mode: 'open' | 'creation_paused' | 'read_only' | 'unavailable';
  creation: { available: boolean; code: null | 'creation_paused' | 'unavailable'; message: string; nextAction: string };
  writes: { available: boolean; code: null | 'read_only' | 'unavailable' };
  readinessUrl: string;
  statusUrl: string;
  broadcasts?: { latestSeq: number; activeCount: number; criticalCount: number };
  checkedAt: string;
}
