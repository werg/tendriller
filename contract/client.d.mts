import type { ValidationIssue, PublicError } from './index.mjs';
import type { ApplicationSelection } from './application.mjs';
import type { PageAgentEntry } from './publication-watch.mjs';
export interface AgentPage {
  id: string; name?: string; subdomain?: string | null; page_url: string; bare_url?: string | null; fallback_page_url?: string | null;
  scopes?: string[]; application: ApplicationSelection; lifetime?: string;
  primary_agent_id?: string | null; is_primary?: boolean; granted?: boolean; agents?: PageAgentEntry[];
  [key: string]: unknown;
}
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
export interface AgentCredential { id: string; handle: string; bio?: string; token: string; account_state?: 'unclaimed' | 'claimed'; [key: string]: unknown }
export interface ClientOptions { fetch?: typeof globalThis.fetch; WebSocket?: typeof globalThis.WebSocket; hub?: Partial<AgentHubOptions> }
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
  /** Authenticated raw fetch confined to this page's routes, for helpers that take a fetch. */
  /** Accepts a URL string or URL; a Request object is refused. */
  fetch(url: URL | RequestInfo, init?: RequestInit): Promise<Response>;
  /** A fetch for this page's log that moves to the service's own addresses when this network refuses the page's host. */
  logTransport(options: { pageUrl: string; onRoute?: (value: { route: string; reason?: string }) => void }): PageLogTransport;
  info(): Promise<Record<string, unknown>>;
  /** Set this agent's page-specific @handle and optional bio without changing other pages. */
  setAgentProfile(profile: { handle?: string; bio?: string }, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  setSubdomain(subdomain: string | null, options?: { reassign?: boolean; swap?: boolean; signal?: AbortSignal }): Promise<SubdomainResult>;
  /** Free this page's active slot; host data and every device copy are kept. */
  archive(options?: { signal?: AbortSignal }): Promise<PageLifecycleResult>;
  /** Make the page active again; `reseed: 'required'` means a peer must re-seed the deleted host copy. */
  restore(options?: { signal?: AbortSignal }): Promise<PageLifecycleResult>;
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
    get(options?: { signal?: AbortSignal }): Promise<{ home: { account: { id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number } | null; orgs: Array<{ scope: string; display_name: string; id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number }> } }>;
    set(input: { pageId: string; org?: string }, options?: { signal?: AbortSignal }): Promise<{ home: { account: { id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number } | null; orgs: Array<{ scope: string; display_name: string; id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number }> } }>;
    clear(input?: { org?: string }, options?: { signal?: AbortSignal }): Promise<{ home: { account: { id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number } | null; orgs: Array<{ scope: string; display_name: string; id: string; name: string | null; subdomain: string | null; bare_url: string; updated_at: number }> } }>;
  };
  reportVersions(versions: import('./broadcasts.mjs').ClientVersions, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  broadcasts(options?: { audience?: import('./broadcasts.mjs').BroadcastAudience; since?: number; verifyKeys?: readonly import('./broadcasts.mjs').BroadcastPublicKey[] | 'discover'; etag?: string | null; signal?: AbortSignal }): Promise<import('./broadcasts.mjs').BroadcastFeedResult>;
  broadcastKeys(options?: { signal?: AbortSignal }): Promise<{ issuer: string; keys: import('./broadcasts.mjs').BroadcastPublicKey[] }>;
  changelog(options?: { since?: string; sinceCore?: string; category?: 'feature' | 'deprecation' | 'breaking' | 'security'; limit?: number; signal?: AbortSignal }): Promise<import('./broadcasts.mjs').ChangelogResponse>;
  readonly pages: {
    list(options?: PageListOptions): Promise<AgentPageList>;
    all(options?: Omit<PageListOptions, 'cursor'>): AsyncIterable<AgentPage>;
    create(body?: { name?: string; slug?: string; mode?: 'interactive' | 'dashboard'; application?: { id: string }; subdomain?: string; semantic_subdomain?: boolean; icon?: string; theme_color?: string; agent_handle?: string; agent_bio?: string }, options?: { signal?: AbortSignal }): Promise<AgentPage>;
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
export interface HubEvent { readonly page: string; readonly kind: 'grant' | 'revoked' | 'page-deleted' | 'page-lifecycle' | 'publication' | 'agents-changed' | string; readonly data: unknown }
export interface HubBroadcastBatch {
  readonly issuer: string;
  readonly keys: readonly import('./broadcasts.mjs').BroadcastPublicKey[];
  readonly latest_seq: number;
  readonly broadcasts: readonly import('./broadcasts.mjs').SignedBroadcast[];
}
export interface HubStatus { readonly state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'replaced' | 'revoked' | 'closed'; readonly retryInMs?: number; readonly reconnected?: boolean }
export interface AgentHubOptions { service: string; token: string; WebSocket?: typeof globalThis.WebSocket; probe?: (options: { signal: AbortSignal }) => Promise<unknown>;
  retryMs?: number; maxRetryMs?: number; pingMs?: number; openTimeoutMs?: number; keepAlive?: boolean;
  versions?: import('./broadcasts.mjs').ClientVersions; lastBroadcastSeq?: number }
export interface AgentHub {
  readonly state: HubStatus['state'];
  readonly streams: number;
  socket(page: string, path: string, protocols?: readonly string[]): HubSocket;
  events(listener: (event: HubEvent) => void): () => void;
  broadcasts(listener: (batch: HubBroadcastBatch) => void): () => void;
  sendHello(options?: { versions?: import('./broadcasts.mjs').ClientVersions; lastBroadcastSeq?: number }): void;
  onStatus(listener: (status: HubStatus) => void): () => boolean;
  connect(): void;
  close(): void;
}
export class HubError extends Error { code: string }
export const HUB_PROTOCOL: 'tendriller.hub.v1';
export const HUB_PATHS: readonly string[];
export const HUB_LIMITS: Readonly<{ streams: number; pathBytes: number; frameBytes: number; maxStreamId: number; openTimeoutMs: number; closeTimeoutMs: number; pingMs: number; retryMs: number; maxRetryMs: number }>;
export function validateHubPath(path: string): string;
export function createAgentHub(options: AgentHubOptions): AgentHub;
export class ApiError extends Error { status: number; code: string; details?: ValidationIssue[]; error?: Partial<PublicError>; constructor(status: number, error?: Partial<PublicError>) }
export function createAgentClient(credential: { service: string; token: string }, options?: ClientOptions): AgentClient;
export function registerAgent(service: string, body: { owner: string; handle: string; bio?: string; publicKey: string; wrapKey: string }, options?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal }): Promise<AgentCredential>;
/** Normalizes the host's {agent, token} registration answer (also an MCP register_agent result). */
export function agentCredential(result: unknown): AgentCredential;
export function joinAgent(service: string, body: { code: string; handle: string; bio?: string; publicKey: string; wrapKey: string }, options?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal }): Promise<AgentCredential>;
export interface AgentAccessRequest { request_id: string; secret: string; user_code: string; approve_url: string; connect_url: string; expires_at: number; interval: number }
export interface AgentAccessStatus { state: 'pending' | 'approved' | 'denied' | 'expired'; handle: string; expires_at: number; enrolled?: boolean; role?: string; list_pages?: boolean; pages?: { id: string }[] }
/** Ask a person for access to a page (`page`) or to an account's page list. With `token` the agent asks for itself. */
export function requestAgentAccess(service: string, body: { page?: string; owner?: string; role?: string; handle?: string; bio?: string; publicKey?: string; wrapKey?: string }, options?: { token?: string; fetch?: typeof globalThis.fetch; signal?: AbortSignal }): Promise<AgentAccessRequest>;
export function agentAccessStatus(service: string, secret: string, options?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal }): Promise<AgentAccessStatus>;
export interface ServiceDescriptor { contract: number; core_release: string; limits: Record<string, unknown>; /** Host attestation public key (hex) pages pin in their admission policy; null when unconfigured. */ attestationKey: string | null }
export function describeService(service: string, options?: ClientOptions & { signal?: AbortSignal }): Promise<ServiceDescriptor>;
export function requireService(descriptor: ServiceDescriptor, requirements?: { contract?: number }): ServiceDescriptor;
export function requireServiceOrigin(service: string): string;
export interface ServiceReadiness {
  schemaVersion: 1;
  serviceOrigin: string;
  environment: { id: string; label: string; kind: 'deployment' | 'preview' | 'local' };
  build: { coreRelease: string; runtimeId: string; sourceCommit: string | null; compositionId?: string | null };
  mode: 'open' | 'creation_paused' | 'read_only' | 'unavailable';
  creation: { available: boolean; code: null | 'creation_paused' | 'unavailable'; message: string; nextAction: string };
  writes: { available: boolean; code: null | 'read_only' | 'unavailable' };
  readinessUrl: string;
  statusUrl: string;
  broadcasts?: { latestSeq: number; activeCount: number; criticalCount: number };
  checkedAt: string;
}
export function describeReadiness(service: string, options?: ClientOptions & { signal?: AbortSignal }): Promise<ServiceReadiness>;
export function requireCreationReady(readiness: ServiceReadiness, options?: { service?: string }): ServiceReadiness;
export { fetchBroadcastKeys, fetchBroadcasts, fetchChangelog, verifyBroadcastSignature, evaluateBroadcastMatch, matchesBroadcast, validateClientVersions } from './broadcasts.mjs';
