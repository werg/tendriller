import { assertValid, CONTRACT_VERSION, validate } from './index.ts';
import { createAgentHub } from './hub.ts';
import { classifyLimitError, TRANSIENT_LIMIT_CODES } from './limits.ts';
import { retryAfterMs } from './publication-watch.ts';
import { fetchBroadcastKeys, fetchBroadcasts, fetchChangelog, validateClientVersions } from './broadcasts.ts';
import type { PublicError, WireContracts } from './index.ts';
import type {
  AgentAccessRequest,
  AgentAccessStatus,
  AgentClient,
  AgentCredential,
  AgentHub,
  ClientOptions,
  PageClient,
  RequestOptions,
  ServiceReadiness,
} from './client-types.d.mts';

export { normalizePageErrorPayload, PAGE_ERROR_SIGNAL_TOPIC, type PageError } from './page-errors.ts';
export { createAgentHub, HUB_PROTOCOL, HUB_LIMITS, HUB_PATHS, HubError, validateHubPath } from './hub.ts';
export {
  fetchBroadcastKeys,
  fetchBroadcasts,
  fetchChangelog,
  verifyBroadcastSignature,
  evaluateBroadcastMatch,
  matchesBroadcast,
  validateClientVersions,
} from './broadcasts.ts';

export type {
  AgentPage,
  AgentAccessRequest,
  AgentAccessStatus,
  SubdomainResult,
  SubdomainCheckResult,
  PageLifecycle,
  PageListOptions,
  CreatedAgentPage,
  HomePage,
  AgentHome,
  AgentPageList,
  PageLifecycleResult,
  AgentCredential,
  ClientOptions,
  RequestOptions,
  PageClient,
  PageLogTransport,
  AgentClient,
  HubSocket,
  HubEvent,
  HubBroadcastBatch,
  HubStatus,
  AgentHubOptions,
  AgentHub,
  ServiceDescriptor,
  ServiceReadiness,
} from './client-types.d.mts';

/** An answer of the host before its schema is checked: a refusal carries `error`, a registration `agent` and `token`. */
type HostAnswer = {
  error?: Partial<PublicError>;
  token?: string;
  page?: unknown;
  pages?: unknown;
  list_pages?: unknown;
  agent?: { id: string; handle: string; bio?: string | null; claimed?: boolean };
} | null | undefined;

export interface FetchOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly error: Partial<PublicError> | undefined;
  constructor(status: number, error?: Partial<PublicError>) {
    super(error?.message || `HTTP ${status}`);
    this.name = 'TendrilApiError';
    this.status = status;
    this.code = error?.code || 'http_error';
    this.details = error?.details;
    this.error = error;
  }
}

function checked<K extends keyof WireContracts>(schema: K, value: unknown, status: number): WireContracts[K] {
  const details = validate(schema, value);
  if (details.length) throw new ApiError(status, { code: 'invalid_response', message: `The service response does not match ${schema}`, details });
  return value as WireContracts[K];
}

const AGENT_TOKEN = /^ta_[a-z2-7]{32}$/;
const PAGE_ID = /^[a-z2-7]{12}$/;

const parse = async (response: Response): Promise<HostAnswer> => {
  const text = await response.text();
  try { return text ? (JSON.parse(text) as HostAnswer) : undefined; }
  catch { throw new ApiError(response.status, { code: 'invalid_response', message: 'The service returned a non-JSON response' }); }
};

/** Unauthenticated agent registration. The owner claims the agent by signing in to a page it created. */
export async function registerAgent(
  service: string,
  body: WireContracts['agentRegistration'],
  { fetch: fetcher = globalThis.fetch, signal }: FetchOptions = {},
) {
  return credential(service, '/api/agents', assertValid('agentRegistration', body), fetcher, signal);
}

/** Join the inviting account with a one-time dashboard code. */
export async function joinAgent(
  service: string,
  body: WireContracts['agentJoin'],
  { fetch: fetcher = globalThis.fetch, signal }: FetchOptions = {},
) {
  return credential(service, '/api/agents/join', assertValid('agentJoin', body), fetcher, signal);
}

/**
 * Ask a person for access. With a `token` the agent asks for itself; otherwise `body` carries a handle
 * and its public keys. Answers { secret, user_code, approve_url, expires_at, interval }: keep `secret` private.
 */
export async function requestAgentAccess(
  service: string,
  body: { page?: string; owner?: string; role?: string; handle?: string; bio?: string; publicKey?: string; wrapKey?: string },
  { token, fetch: fetcher = globalThis.fetch, signal }: FetchOptions & { token?: string } = {},
): Promise<AgentAccessRequest> {
  return (await postAccess(service, '/api/agents/access', body, { token, fetcher, signal })) as AgentAccessRequest;
}

/** What the person decided. */
export async function agentAccessStatus(
  service: string,
  secret: string,
  { fetch: fetcher = globalThis.fetch, signal }: FetchOptions = {},
): Promise<AgentAccessStatus> {
  return (await postAccess(service, '/api/agents/access/status', { secret }, { fetcher, signal })) as AgentAccessStatus;
}

async function postAccess(
  service: string,
  path: string,
  body: unknown,
  { token, fetcher, signal }: { token?: string; fetcher: typeof globalThis.fetch; signal?: AbortSignal },
): Promise<unknown> {
  const response = await fetcher(requireServiceOrigin(service) + path, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const result = await parse(response);
  if (!response.ok) throw new ApiError(response.status, result?.error);
  return checked('objectResponse', result, response.status);
}

/**
 * The host answers {agent, token, page?}; callers keep the flat {id, handle, bio, token, account_state, page?}.
 * Also takes an MCP register_agent result, and returns an already flat credential as it is.
 */
export function agentCredential(result: unknown): AgentCredential {
  const answer = result as HostAnswer;
  const agent = answer?.agent;
  return agent && typeof agent === 'object'
    ? {
        id: agent.id,
        handle: agent.handle,
        bio: agent.bio ?? '',
        token: answer?.token as string, // registerAgent and joinAgent check the credential's schema
        account_state: agent.claimed ? 'claimed' : 'unclaimed',
        ...(answer?.page && typeof answer.page === 'object' ? { page: answer.page } : {}),
        ...(Array.isArray(answer?.pages) ? { pages: answer.pages, list_pages: answer.list_pages === true } : {}),
      }
    : (result as AgentCredential);
}

async function credential(
  service: string,
  path: string,
  body: unknown,
  fetcher: typeof globalThis.fetch,
  signal: AbortSignal | undefined,
) {
  const origin = requireServiceOrigin(service);
  const response = await fetcher(origin + path, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await parse(response);
  if (!response.ok) throw new ApiError(response.status, result?.error);
  return checked('agentCredential', agentCredential(result), response.status);
}

/** How long one search for another address of a page's log may take, for every call that waits on it. */
const LOG_ROUTE_DISCOVERY_MS = 20_000;
/**
 * How long a page's next transport starts where an earlier one of the same client found the log. After
 * that it tries the page's own host first again, which alone carries the live signals.
 */
const LOG_ROUTE_KEPT_MS = 5 * 60_000;

/** What a client knows of the ways to one page's log. */
interface KnownLogRoutes {
  /** `agentLogUrls` of the last `log/page` answer. */
  urls?: unknown;
  found?: { readonly route: string; readonly reason: string; readonly atMs: number };
}

const LOG_ROUTE_REFUSED = new Set([301, 302, 303, 307, 308]);
/** A filtering proxy's own web page in place of the page log, which answers errors as JSON. */
const isBlockPage = (answer: Response): boolean =>
  [403, 407, 451].includes(answer.status) && /^text\/html/iu.test(answer.headers.get('Content-Type') ?? '');
/** The page log answers itself: a redirect (never followed) or a filter's page means that this address does not reach it. */
const notTheLog = (answer: Response): boolean => LOG_ROUTE_REFUSED.has(answer.status) || isBlockPage(answer);
/** Why an address did not answer, as a code where there is one (a proxy that refuses the host gives none). */
const unreachableReason = (error: { code?: unknown; cause?: { code?: unknown } } | null | undefined): string =>
  [error?.cause?.code, error?.code].find((code): code is string => typeof code === 'string' && code !== '') ?? 'connection refused or blocked by this network';

/**
 * The addresses `log/page` named that this client may send its token to: this page's log path, over
 * HTTPS, on the service itself or on the bare domain the page's own host lives under.
 */
function agentLogRoutes(urls: unknown, { id, origin, pageUrl }: { id: string; origin: string; pageUrl: string }): string[] {
  const pageHost = new URL(pageUrl).hostname;
  const service = new URL(origin);
  return (Array.isArray(urls) ? urls.slice(0, 4) : []).filter((value): value is string => {
    let url: URL;
    try { url = new URL(String(value)); } catch { return false; }
    return url.href === value && url.pathname === `/api/agent/pages/${id}/log` && !url.search && !url.hash && !url.username && !url.password &&
      (url.origin === service.origin || (url.protocol === 'https:' && !url.port && pageHost.endsWith(`.${url.hostname}`)));
  });
}

/** The longest `Retry-After` a client waits out by itself, and how often in a row for one request. */
const LONGEST_WAIT_MS = 60_000;
const WAITS_PER_REQUEST = 5;

/**
 * A fetch that goes on after the host refused a request for coming too soon: a 429 whose code is a
 * short-lived limit (`TRANSIENT_LIMIT_CODES`) was refused before anything was done, so the same
 * request is sent again once its `Retry-After` has passed. No other answer and no failed connection
 * is repeated, since a write may have gone through.
 */
function waitingOutLimits(transport: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    for (let waits = 0; ; waits++) {
      const response = await transport(input, init);
      // A streamed body is gone once sent
      if (response.status !== 429 || waits >= WAITS_PER_REQUEST || init?.body instanceof ReadableStream) return response;
      const after = retryAfterMs(response.headers.get('Retry-After'));
      if (after === null || after > LONGEST_WAIT_MS) return response;
      const limit = classifyLimitError(await response.clone().json().catch(() => null));
      if (!limit?.code || !TRANSIENT_LIMIT_CODES.has(limit.code)) return response;
      await response.body?.cancel();
      await pause(after, init?.signal);
    }
  };
}

const pause = (ms: number, signal: AbortSignal | null | undefined): Promise<void> => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const stop = () => { clearTimeout(timer); reject(signal?.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

/** One account-level agent credential for every granted page. Construction performs no network work. */
export function createAgentClient(
  { service, token }: { service: string; token: string },
  { fetch: transport = globalThis.fetch, WebSocket: Socket = globalThis.WebSocket, hub: hubOptions = {} }: ClientOptions = {},
): AgentClient {
  const fetcher = waitingOutLimits(transport);
  const origin = requireServiceOrigin(service);
  if (typeof token !== 'string' || !AGENT_TOKEN.test(token)) {
    throw new ApiError(400, { code: 'invalid_agent_token', message: 'Supply the retained ta_ agent token.' });
  }

  async function call<T = unknown>(
    url: string,
    { method = 'GET', body, signal, headers = {} }: RequestOptions = {},
    responseSchema?: keyof WireContracts,
  ): Promise<T> {
    signal?.throwIfAborted();
    const response = await fetcher(url, {
      method,
      signal,
      redirect: 'error',
      headers: { ...headers, Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await parse(response);
    signal?.throwIfAborted();
    if (!response.ok) throw new ApiError(response.status, result?.error);
    return (responseSchema ? checked(responseSchema, result, response.status) : result) as T;
  }

  const request = <T = unknown>(path: string, options?: RequestOptions, schema?: keyof WireContracts): Promise<T> =>
    call<T>(origin + '/api/agent' + path, options, schema);

  let hub: AgentHub | undefined;
  const getHub = () => (hub ??= createAgentHub({
    service: origin,
    token,
    WebSocket: Socket,
    probe: ({ signal }) => request('', { signal }),
    ...hubOptions,
  }));

  const pages = new Map<string, PageClient>();
  const logRoutes = new Map<string, KnownLogRoutes>();
  function page(id: string, { applicationId }: { applicationId?: string } = {}): PageClient {
    if (typeof id !== 'string' || !PAGE_ID.test(id)) throw new ApiError(400, { code: 'invalid_page', message: 'Expected a page identity.' });
    const key = id + ':' + (applicationId ?? '');
    const known = pages.get(key);
    if (known) return known;
    const base = `${origin}/api/agent/pages/${id}`;
    const ways: KnownLogRoutes = logRoutes.get(id) ?? {};
    logRoutes.set(id, ways);
    const pageRequest = async <T = unknown>(path: string, options?: RequestOptions, schema?: keyof WireContracts): Promise<T> => {
      const answer = await call<T>(base + path, options, schema);
      if (path === '/log/page') ways.urls = (answer as { agentLogUrls?: unknown } | null | undefined)?.agentLogUrls;
      return answer;
    };
    // Control streams share the hub.
    const socket: PageClient['socket'] = (path, protocols = []) => getHub().socket(id, path, protocols);
    // A raw authenticated transport for helpers that take a fetch (pairing); confined to this page.
    const pageFetch: PageClient['fetch'] = (url, init = {}) => {
      // A Request would carry its own method, headers and body; helpers pass a URL and init.
      if (typeof url !== 'string' && !(url instanceof URL)) {
        return Promise.reject(new ApiError(400, { code: 'invalid_page_route', message: 'Pass the page transport a URL and init.' }));
      }
      const target = new URL(url);
      if (target.origin !== origin || !(target.pathname === new URL(base).pathname || target.pathname.startsWith(new URL(base).pathname + '/'))) {
        return Promise.reject(new ApiError(400, { code: 'invalid_page_route', message: 'The page transport only reaches this page.' }));
      }
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      return Promise.resolve(fetcher(target.href, { ...init, headers, redirect: 'manual' })).then(async response => {
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel();
          throw new TypeError('Unexpected redirect on page transport.');
        }
        return response;
      });
    };

    /**
     * A fetch for the page log that keeps working when this agent's network refuses the page's own
     * host: calls go to the page as usual, and only when that host cannot be reached at all do they
     * move, with the agent's token, to the addresses the service named for this page (`agentLogUrls`
     * in `log/page`). An answer from the page, an error included, is never retried elsewhere, and a
     * redirect is never followed. `onRoute({ route, reason })` hears each change. What one transport
     * of a page learns serves the client's next one, for a while (`LOG_ROUTE_KEPT_MS`).
     */
    const logTransport: PageClient['logTransport'] = ({ pageUrl, onRoute = () => {} }) => {
      const prefix = new URL('_tendril/log/', pageUrl.endsWith('/') ? pageUrl : `${pageUrl}/`).href;
      let route: string | null = null;
      let finding: Promise<string | null> | null = null;
      const at = (target: string, method: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${token}`);
        return fetcher(`${target}/${method}`, { ...init, credentials: 'omit', headers, redirect: 'manual' });
      };
      // Every waiting call shares one discovery, so it stops at its own deadline and not at one caller's
      const discover = async (): Promise<string | null> => {
        const signal = AbortSignal.timeout(LOG_ROUTE_DISCOVERY_MS);
        const tried = new Set<string>();
        const answering = async (): Promise<string | null> => {
          for (const target of agentLogRoutes(ways.urls, { id, origin, pageUrl })) {
            if (tried.has(target)) continue;
            tried.add(target);
            try {
              const answer = await at(target, 'capabilities', { method: 'GET', signal });
              await answer.body?.cancel();
              // A parked or misrouted address may answer 200 with a web page
              if (answer.ok && !/^text\/html/iu.test(answer.headers.get('Content-Type') ?? '')) return target;
            } catch (error) { if (signal.aborted) throw error; }
          }
          return null;
        };
        // The addresses an earlier `log/page` named save asking for them; none answering, the service may name others now
        const found = await answering();
        if (found) return found;
        await pageRequest('/log/page', { signal });
        return answering();
      };
      const find = (signal: AbortSignal | null | undefined): Promise<string | null> => {
        finding ??= discover().catch(() => null).finally(() => { finding = null; });
        if (!signal) return finding;
        return new Promise((resolve, reject) => {
          const abort = () => reject(signal.reason);
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
          void finding!.then(resolve).finally(() => signal.removeEventListener('abort', abort));
        });
      };
      const logFetch: typeof globalThis.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' || input instanceof URL ? new URL(input).href : null;
        if (url === null || !url.startsWith(prefix)) return fetcher(input, init);
        const method = url.slice(prefix.length);
        const kept = ways.found;
        if (!route && kept && Date.now() - kept.atMs < LOG_ROUTE_KEPT_MS && agentLogRoutes([kept.route], { id, origin, pageUrl }).length) {
          route = kept.route;
          onRoute({ route, reason: kept.reason });
        }
        if (route) {
          try {
            const answer = await at(route, method, init);
            if (!notTheLog(answer)) return answer;
            await answer.body?.cancel();
          } catch (error) {
            if (init.signal?.aborted) throw error;
          }
          route = null; // this address stopped answering: start again from the page's own host
          delete ways.found;
        }
        let blocked: Response | null = null;
        let failure: unknown = null;
        try {
          const answer = await fetcher(input, { ...init, redirect: 'manual' });
          if (!notTheLog(answer)) return answer;
          blocked = answer;
        } catch (error) {
          if (init.signal?.aborted) throw error;
          failure = error;
        }
        const found = await find(init.signal);
        if (!found) { if (blocked) return blocked; throw failure; }
        await blocked?.body?.cancel();
        if (route !== found) {
          route = found;
          const reason = blocked ? `HTTP ${blocked.status}` : unreachableReason(failure as { code?: unknown; cause?: { code?: unknown } } | null | undefined);
          ways.found = { route: found, reason, atMs: Date.now() };
          onRoute({ route: found, reason });
        }
        return at(found, method, init);
      };
      return Object.freeze({
        fetch: logFetch,
        get route() { return route; },
        /** Settle the route now (one light call): `{ reachable, route }`, where `route` is null on the page's own host. */
        async check({ signal }: { signal?: AbortSignal } = {}) {
          try {
            const answer = await logFetch(`${prefix}capabilities`, { method: 'GET', cache: 'no-store', ...(signal ? { signal } : {}) });
            await answer.body?.cancel();
            return { reachable: answer.ok, route, ...(answer.ok ? {} : { status: answer.status }) };
          } catch (error) {
            signal?.throwIfAborted();
            return { reachable: false, route: null, reason: unreachableReason(error as { code?: unknown; cause?: { code?: unknown } } | null | undefined) };
          }
        },
      });
    };

    const value: PageClient = Object.freeze({
      id,
      base,
      fetch: pageFetch,
      logTransport,
      request: pageRequest,
      socket,
      info: () => pageRequest('', undefined, 'objectResponse'),
      setAgentProfile: (profile, options = {}) => pageRequest('/agent-profile', { method: 'PATCH', body: profile, ...options }, 'objectResponse'),
      setSubdomain: (subdomain, { reassign, swap, ...options } = {}) => subdomain === null
        ? pageRequest('/subdomain', { method: 'DELETE', ...options }, 'objectResponse')
        : pageRequest('/subdomain', { method: 'PUT', body: { subdomain, ...(reassign ? { reassign: true } : {}), ...(swap ? { swap: true } : {}) }, ...options }, 'objectResponse'),
      service: () => pageRequest('/service', undefined, 'serviceDescriptor'),
      archive: (options = {}) => pageRequest('/archive', { method: 'POST', ...options }, 'objectResponse'),
      restore: (options = {}) => pageRequest('/restore', { method: 'POST', ...options }, 'objectResponse'),
      pin: (pinned, options = {}) => pageRequest('/pin', { method: pinned ? 'PUT' : 'DELETE', ...options }, 'objectResponse'),
    } satisfies PageClient);
    pages.set(key, value);
    return value;
  }

  return Object.freeze({
    service: origin,
    request,
    self: options => request('', options, 'objectResponse'),
    updateProfile: (body, options = {}) => request('', { method: 'PATCH', body: assertValid('agentProfileUpdate', body), ...options }, 'objectResponse'),
    checkSubdomain: (name, { pageId, signal } = {}) => request('/subdomains/check?name=' + encodeURIComponent(name) + (pageId ? '&page_id=' + encodeURIComponent(pageId) : ''), { signal }, 'objectResponse'),
    home: Object.freeze({
      get: (options = {}) => request('/home', options, 'objectResponse'),
      set: ({ pageId, org }, options = {}) => request('/home', { method: 'PUT', body: { page_id: pageId, ...(org ? { org } : {}) }, ...options }, 'objectResponse'),
      clear: ({ org } = {}, options = {}) => request('/home' + (org ? '?org=' + encodeURIComponent(org) : ''), { method: 'DELETE', ...options }, 'objectResponse'),
    } satisfies AgentClient['home']),
    reportVersions: (versions, options = {}) => request('/versions', { method: 'PUT', body: validateClientVersions(versions), ...options }, 'objectResponse'),
    broadcasts: (options = {}) => fetchBroadcasts(origin, { audience: 'agents', ...options, fetch: fetcher }),
    broadcastKeys: (options = {}) => fetchBroadcastKeys(origin, { ...options, fetch: fetcher }),
    changelog: (options = {}) => fetchChangelog(origin, { ...options, fetch: fetcher }),
    pages: Object.freeze({
      list: ({ cursor, search, state, sort, limit, scope, signal } = {}) => {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries({ cursor, search, state, sort, limit, scope })) {
          if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
        }
        const text = query.toString();
        return request('/pages' + (text ? '?' + text : ''), { signal }, 'agentPageList');
      },
      async *all({ signal, ...filters } = {}) {
        let cursor: string | null | undefined;
        do {
          const result = await this.list({ ...filters, cursor: cursor ?? undefined, signal });
          yield* result.pages;
          cursor = result.next_cursor;
        } while (cursor);
      },
      create: (body = {}, { signal } = {}) => request('/pages', { method: 'POST', body: assertValid('agentPageCreate', body), signal }, 'agentPage'),
      redeem: (code, { handle, bio, signal } = {}) => request('/pages/redeem', {
        method: 'POST',
        body: { code: String(code ?? '').trim(), ...(handle !== undefined ? { handle } : {}), ...(bio !== undefined ? { bio } : {}) },
        signal,
      }, 'objectResponse'),
    } satisfies AgentClient['pages']),
    actions: Object.freeze({
      run: (action, params = {}, { signal } = {}) => request('/actions', { method: 'POST', body: { action, params }, signal }, 'objectResponse'),
    } satisfies AgentClient['actions']),
    page,
    get hub() { return getHub(); },
    close() { hub?.close(); },
  } satisfies AgentClient);
}

/** Check capabilities before a tool creates a page or writes application data. */
export async function describeService(service: string, { fetch: fetcher = globalThis.fetch, signal }: FetchOptions = {}) {
  const response = await fetcher(requireServiceOrigin(service) + '/api/service', { signal, redirect: 'error', cache: 'no-store' });
  let result: HostAnswer;
  try { result = (await response.json()) as HostAnswer; }
  catch { throw new ApiError(response.status, { code: 'invalid_response', message: 'Service descriptor is not JSON' }); }
  if (!response.ok) throw new ApiError(response.status, result?.error);
  return checked('serviceDescriptor', result, response.status);
}

export function requireService<T extends { readonly contract: number }>(
  descriptor: T,
  { contract = CONTRACT_VERSION }: { contract?: number } = {},
): T {
  if (descriptor.contract !== contract) {
    throw new ApiError(409, { code: 'contract_mismatch', message: `Core contract ${contract} required; service has ${descriptor.contract}` });
  }
  return descriptor;
}

/** An origin is a deployment boundary, not a default to replace on failure. */
export function requireServiceOrigin(service: string): string {
  let url: URL | undefined;
  try { url = new URL(service); } catch { /* Report a safe message below. */ }
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new ApiError(400, { code: 'invalid_service_origin', message: 'Supply an HTTPS service origin without credentials, path, query or fragment (HTTP is allowed only for loopback development).' });
  }
  return url.origin;
}

function checkedReadiness(value: Partial<ServiceReadiness> | null | undefined, origin: string, status: number): ServiceReadiness {
  if (value?.serviceOrigin !== origin) {
    throw new ApiError(409, { code: 'service_origin_mismatch', message: 'Readiness identifies another service. Continue only with the selected connector service origin.' });
  }
  const mode = value.mode;
  const creation = value.creation;
  const writes = value.writes;
  const environment = value.environment;
  const build = value.build;
  if (value.schemaVersion !== 1 || !['open', 'creation_paused', 'read_only', 'unavailable'].includes(mode ?? '') ||
      environment?.id !== origin || typeof environment.label !== 'string' || !environment.label ||
      !['deployment', 'preview', 'local'].includes(environment.kind) ||
      typeof build?.coreRelease !== 'string' || !build.coreRelease || !/^[a-f0-9]{64}$/.test(build.runtimeId ?? '') ||
      !(build.platformId === undefined || build.platformId === null || (typeof build.platformId === 'string' && /^[a-f0-9]{64}$/.test(build.platformId))) ||
      !(build.sourceCommit === null || (typeof build.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(build.sourceCommit))) ||
      !(build.compositionId === undefined || build.compositionId === null || (typeof build.compositionId === 'string' && /^[a-f0-9]{64}$/.test(build.compositionId))) ||
      typeof creation?.available !== 'boolean' || creation.available !== (mode === 'open') ||
      creation.code !== (mode === 'open' ? null : mode === 'unavailable' ? 'unavailable' : 'creation_paused') ||
      typeof creation.message !== 'string' || typeof creation.nextAction !== 'string' ||
      typeof writes?.available !== 'boolean' || writes.available !== (mode === 'open' || mode === 'creation_paused') ||
      writes.code !== (mode === 'read_only' ? 'read_only' : mode === 'unavailable' ? 'unavailable' : null) ||
      typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt)) ||
      value.readinessUrl !== origin + '/api/readiness' || value.statusUrl !== origin + '/status') {
    throw new ApiError(status, { code: 'readiness_invalid', message: 'The service returned an incompatible readiness document. Upgrade or repair this service before creating a page.' });
  }
  return value as ServiceReadiness;
}

/** Anonymous operational preflight, separate from the strict service contract. */
export async function describeReadiness(service: string, { fetch: fetcher = globalThis.fetch, signal }: FetchOptions = {}): Promise<ServiceReadiness> {
  const origin = requireServiceOrigin(service);
  let response: Response;
  try { response = await fetcher(origin + '/api/readiness', { signal, redirect: 'error', cache: 'no-store' }); }
  catch (cause) {
    if (signal?.aborted) throw signal.reason;
    throw Object.assign(new ApiError(503, { code: 'readiness_unavailable', message: 'Could not verify creation readiness at the selected service. Check its status and retry this preflight; do not switch origins or create a page yet.' }), { cause });
  }
  if (response.status === 404) {
    throw new ApiError(404, { code: 'readiness_unsupported', message: 'This service does not expose /api/readiness. Upgrade the selected service before creating a page; do not fall back to another origin.' });
  }
  let result: Partial<ServiceReadiness> | null;
  try { result = (await response.json()) as Partial<ServiceReadiness> | null; }
  catch { throw new ApiError(response.status, { code: 'readiness_invalid', message: 'Readiness is not JSON. Check the selected service status before creating a page.' }); }
  if (!response.ok && !(response.status === 503 && result?.mode === 'unavailable')) {
    throw new ApiError(response.status, { code: 'readiness_unavailable', message: 'Creation readiness is unavailable at the selected service. Check its status before creating a page.' });
  }
  return checkedReadiness(result, origin, response.status);
}

/** A successful preflight is advisory; creation still enforces current mode. */
export function requireCreationReady(readiness: ServiceReadiness, { service = readiness?.serviceOrigin }: { service?: string } = {}): ServiceReadiness {
  const origin = requireServiceOrigin(service);
  checkedReadiness(readiness, origin, 200);
  if (!readiness.creation.available) {
    throw new ApiError(503, {
      code: readiness.creation.code ?? undefined,
      message: `${readiness.creation.message} ${readiness.creation.nextAction}`,
    });
  }
  return readiness;
}
