export interface PublicationSelectionNotice {
  readonly type: 'publication';
  readonly version: 1;
  readonly current: number;
}

/**
 * `granted_by`: `creator`, `owner`, or `member:<account>` for a member's own agent. `sponsor`: the
 * member whose own agent this is (by account), shown under that person.
 */
export interface PageAgentEntry {
  readonly id: string;
  readonly handle: string;
  readonly bio: string;
  readonly public_key: string;
  readonly kind: 'workspace' | 'hosted-mcp';
  readonly is_primary: boolean;
  readonly granted_at: number;
  readonly granted_by?: string;
  readonly sponsor?: string;
}

export interface AgentsRosterNotice {
  readonly type: 'agents';
  readonly version: 1;
  readonly primary_agent_id: string | null;
  readonly agents: readonly PageAgentEntry[];
}

export interface McpSyncNotice {
  readonly type: 'mcp-sync';
  readonly version: 1;
}

export interface PublicationWatchStatus {
  readonly state: 'connected' | 'reconnecting' | 'session_expired' | 'access_ended' | 'protocol_error';
  readonly retryInMs?: number;
}

// Reconnect policy: equal-jitter exponential backoff (1 s doubling to 60 s), never shorter than a
// host's Retry-After on a 429/503 probe, and reset only once a socket stayed open STABLE_MS. A
// socket that opens, delivers its initial snapshot and drops again keeps backing off.
const BASE_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRY_AFTER_MS = 600_000;

/** How long a socket must stay open before reconnect backoff resets. */
export const PUBLICATION_WATCH_STABLE_MS = 30_000;

/** Retry-After (delta-seconds or HTTP-date) in milliseconds, or null when absent or invalid. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const ms = /^[0-9]+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : null;
}

/** Equal jitter: half the exponential step is fixed, half is random, so peers never synchronize. */
export function reconnectDelayMs(
  failures: number,
  { retryAfter = null, random = Math.random }: { readonly retryAfter?: number | null; readonly random?: () => number } = {},
): number {
  const step = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(failures, 16));
  const jittered = Math.round(step / 2 + random() * step / 2);
  return retryAfter === null ? jittered : Math.max(jittered, retryAfter);
}

export interface WatchPublicationUpdatesOptions {
  readonly base: string;
  readonly branch?: string;
  readonly signal?: AbortSignal;
  onCurrent(notice: PublicationSelectionNotice): void;
  onAgents?(notice: AgentsRosterNotice): void;
  onMcpSync?(notice: McpSyncNotice): void;
  onStatus?(status: PublicationWatchStatus): void;
}

/**
 * Page-origin metadata only, shared by holding pages and published-page utilities.
 */
export function watchPublicationUpdates({
  base,
  branch,
  onCurrent,
  onAgents = () => {},
  onMcpSync = () => {},
  onStatus = () => {},
  signal,
}: WatchPublicationUpdatesOptions): Readonly<{ close(): void }> {
  const protocol = 'tendriller.publication.v1';
  const endpoint = new URL('_tendril/publication-ready', base);
  if (endpoint.origin !== location.origin || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw Error('INVALID_PUBLICATION_WATCH');
  }
  if (typeof branch === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(branch)) {
    endpoint.searchParams.set('branch', branch);
  }
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probe: AbortController | undefined;
  let stopped = false;
  let paused = false;
  let recovering = false;
  let epoch = 0;
  let failures = 0;
  // When the current socket delivered its first notice; no timer measures a healthy socket.
  let openedAt: number | null = null;

  function notify(notice: Partial<PublicationSelectionNotice | AgentsRosterNotice | McpSyncNotice> | null | undefined): void {
    if (!notice || typeof notice !== 'object') throw Error('INVALID_PUBLICATION_NOTICE');
    const value = notice as PublicationSelectionNotice | AgentsRosterNotice | McpSyncNotice;
    if (value.type === 'agents' && value.version === 1 && Array.isArray(value.agents)) {
      onAgents(value);
      return;
    }
    if (value.type === 'mcp-sync' && value.version === 1 && Object.keys(value).length === 2) {
      onMcpSync(value);
      return;
    }
    if (Object.keys(value).sort().join() !== 'current,type,version' || value.type !== 'publication' || value.version !== 1 ||
        !Number.isSafeInteger(value.current) || value.current < 0) {
      throw Error('INVALID_PUBLICATION_NOTICE');
    }
    onCurrent(value);
  }

  function stopTransport(): void {
    epoch++;
    clearTimeout(timer);
    timer = undefined;
    probe?.abort();
    probe = undefined;
    recovering = false;
    if (openedAt !== null && Date.now() - openedAt >= PUBLICATION_WATCH_STABLE_MS) failures = 0;
    openedAt = null;
    const previous = socket;
    socket = undefined;
    try { previous?.close(); } catch { /* already closed */ }
  }

  function close(): void {
    if (stopped) return;
    stopped = true;
    stopTransport();
    window.removeEventListener('pagehide', hide);
    window.removeEventListener('pageshow', show);
    window.removeEventListener('offline', offline);
    window.removeEventListener('online', connect);
    signal?.removeEventListener('abort', close);
  }

  async function recover(attempt: number, code?: number): Promise<void> {
    if (stopped || paused || attempt !== epoch || recovering) return;
    recovering = true;
    clearTimeout(timer);
    // Only a socket that stayed open for a while proves the host healthy again.
    if (openedAt !== null && Date.now() - openedAt >= PUBLICATION_WATCH_STABLE_MS) failures = 0;
    openedAt = null;
    const previous = socket;
    socket = undefined;
    try { previous?.close(); } catch { /* already closed */ }
    // A policy close (1008/4001/4003) may mean an expired sign-in or lost access; the one
    // probe below tells them apart.
    const policyClose = code !== undefined && [1008, 4001, 4003].includes(code);
    if (!policyClose) onStatus({ state: 'reconnecting' });
    const controller = probe = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let retryAfter: number | null = null;
    try {
      // One observation after failure, never a healthy polling or heartbeat lease.
      const response = await fetch(endpoint, { method: 'HEAD', cache: 'no-store', redirect: 'manual', signal: controller.signal });
      if (stopped || paused || attempt !== epoch) return;
      // Only the sign-in session lapsed (the page itself still exists): the page keeps
      // working locally and offers sign-in. No further probing until it does.
      if (response.status === 401 || response.type === 'opaqueredirect') { close(); onStatus({ state: 'session_expired' }); return; }
      if ([403, 404, 410].includes(response.status)) { close(); onStatus({ state: 'access_ended' }); return; }
      // A browser cannot read a refused WebSocket handshake; this probe carries the host's backoff.
      if ([429, 503].includes(response.status)) retryAfter = retryAfterMs(response.headers.get('Retry-After'));
      const header = response.headers.get('Tendril-Publication-Version');
      if ([202, 204].includes(response.status) && header !== null && /^(0|[1-9][0-9]*)$/.test(header)) {
        notify({ type: 'publication', version: 1, current: Number(header) });
      }
    } catch { /* The bounded reconnect reconciles state missed during network failure. */ }
    finally { clearTimeout(timeout); if (probe === controller) probe = undefined; }
    if (stopped || paused || attempt !== epoch) return;
    recovering = false;
    if (navigator.onLine) {
      const retryInMs = reconnectDelayMs(failures++, { retryAfter });
      onStatus({ state: 'reconnecting', retryInMs });
      timer = setTimeout(connect, retryInMs);
    }
  }

  function connect(): void {
    if (stopped || paused || !navigator.onLine || socket || recovering) return;
    clearTimeout(timer);
    const attempt = ++epoch;
    const url = new URL(endpoint);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      const stream = socket = new WebSocket(url, [protocol]);
      // Only a dial/initial-snapshot deadline. A healthy subscription owns no timer.
      timer = setTimeout(() => { void recover(attempt); }, 8000);
      stream.onmessage = event => {
        if (stopped || paused || socket !== stream || attempt !== epoch || recovering) return;
        try {
          if (typeof event.data !== 'string' || event.data.length > 16384) throw Error('INVALID_PUBLICATION_NOTICE');
          notify(JSON.parse(event.data));
          clearTimeout(timer);
          timer = undefined;
          openedAt ??= Date.now();
          onStatus({ state: 'connected' });
        } catch { close(); onStatus({ state: 'protocol_error' }); }
      };
      stream.onclose = event => { if (socket === stream) void recover(attempt, event.code); };
      stream.onerror = () => { if (socket === stream) void recover(attempt); };
    } catch { void recover(attempt); }
  }

  function hide(): void { paused = true; stopTransport(); }
  function show(): void { if (!stopped) { paused = false; connect(); } }
  function offline(): void { stopTransport(); }
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);
  window.addEventListener('offline', offline);
  window.addEventListener('online', connect);
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close(); else connect();
  return Object.freeze({ close });
}
