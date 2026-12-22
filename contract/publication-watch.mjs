// Reconnect policy: equal-jitter exponential backoff (1 s doubling to 60 s), never shorter than a
// host's Retry-After on a 429/503 probe, and reset only once a socket stayed open STABLE_MS. A
// socket that opens, delivers its initial snapshot and drops again keeps backing off.
const BASE_RETRY_MS = 1000, MAX_RETRY_MS = 60_000, MAX_RETRY_AFTER_MS = 600_000;
export const PUBLICATION_WATCH_STABLE_MS = 30_000;

/** Retry-After (delta-seconds or HTTP-date) in milliseconds, or null when absent or invalid. */
export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const ms = /^[0-9]+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : null;
}

/** Equal jitter: half the exponential step is fixed, half is random, so peers never synchronize. */
export function reconnectDelayMs(failures, { retryAfter = null, random = Math.random } = {}) {
  const step = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(failures, 16));
  const jittered = Math.round(step / 2 + random() * step / 2);
  return retryAfter === null ? jittered : Math.max(jittered, retryAfter);
}

/** Page-origin metadata only, shared by holding pages and published-page utilities. */
export function watchPublicationUpdates(/** @type {{ base?: string, branch?: string, onCurrent?: (notice: any) => void, onAgents?: (notice: any) => void, onMcpSync?: (notice: any) => void, onStatus?: (status: any) => void, signal?: AbortSignal }} */ { base, branch, onCurrent, onAgents = () => {}, onMcpSync = () => {}, onStatus = () => {}, signal }) {
  const protocol = 'tendriller.publication.v1';
  const endpoint = new URL('_tendril/publication-ready', base);
  if (endpoint.origin !== location.origin || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw Error('INVALID_PUBLICATION_WATCH');
  if (typeof branch === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(branch)) {
    endpoint.searchParams.set('branch', branch);
  }
  let socket, timer, probe, stopped = false, paused = false, recovering = false, epoch = 0, failures = 0;
  // When the current socket delivered its first notice; no timer measures a healthy socket.
  let openedAt = null;
  function notify(value) {
    if (!value || typeof value !== 'object') throw Error('INVALID_PUBLICATION_NOTICE');
    if (value.type === 'agents' && value.version === 1 && Array.isArray(value.agents)) {
      onAgents(value);
      return;
    }
    if (value.type === 'mcp-sync' && value.version === 1 && Object.keys(value).length === 2) {
      onMcpSync(value);
      return;
    }
    if (Object.keys(value).sort().join() !== 'current,type,version' || value.type !== 'publication' || value.version !== 1 ||
        !Number.isSafeInteger(value.current) || value.current < 0) throw Error('INVALID_PUBLICATION_NOTICE');
    onCurrent(value);
  }
  function stopTransport() {
    epoch++; clearTimeout(timer); timer = undefined; probe?.abort(); probe = undefined; recovering = false;
    if (openedAt !== null && Date.now() - openedAt >= PUBLICATION_WATCH_STABLE_MS) failures = 0;
    openedAt = null;
    const previous = socket; socket = undefined;
    try { previous?.close(); } catch { /* already closed */ }
  }
  function close() {
    if (stopped) return;
    stopped = true; stopTransport();
    window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show);
    window.removeEventListener('offline', offline); window.removeEventListener('online', connect);
    signal?.removeEventListener('abort', close);
  }
  async function recover(attempt, code) {
    if (stopped || paused || attempt !== epoch || recovering) return;
    recovering = true; clearTimeout(timer);
    // Only a socket that stayed open for a while proves the host healthy again.
    if (openedAt !== null && Date.now() - openedAt >= PUBLICATION_WATCH_STABLE_MS) failures = 0;
    openedAt = null;
    const previous = socket; socket = undefined;
    try { previous?.close(); } catch { /* already closed */ }
    // A policy close (1008/4001/4003) may mean an expired sign-in or lost access; the one
    // probe below tells them apart.
    const policyClose = [1008, 4001, 4003].includes(code);
    if (!policyClose) onStatus({ state: 'reconnecting' });
    const controller = probe = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let retryAfter = null;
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
      if ([202, 204].includes(response.status) && header !== null && /^(0|[1-9][0-9]*)$/.test(header))
        notify({ type: 'publication', version: 1, current: Number(header) });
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
  function connect() {
    if (stopped || paused || !navigator.onLine || socket || recovering) return;
    clearTimeout(timer);
    const attempt = ++epoch, url = new URL(endpoint);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      const stream = socket = new WebSocket(url, [protocol]);
      // Only a dial/initial-snapshot deadline. A healthy subscription owns no timer.
      timer = setTimeout(() => { void recover(attempt); }, 8000);
      stream.onmessage = event => {
        if (stopped || paused || socket !== stream || attempt !== epoch || recovering) return;
        try {
          if (typeof event.data !== 'string' || event.data.length > 16384) throw Error('INVALID_PUBLICATION_NOTICE');
          notify(JSON.parse(event.data)); clearTimeout(timer); timer = undefined; openedAt ??= Date.now();
          onStatus({ state: 'connected' });
        } catch { close(); onStatus({ state: 'protocol_error' }); }
      };
      stream.onclose = event => { if (socket === stream) void recover(attempt, event.code); };
      stream.onerror = () => { if (socket === stream) void recover(attempt); };
    } catch { void recover(attempt); }
  }
  function hide() { paused = true; stopTransport(); }
  function show() { if (!stopped) { paused = false; connect(); } }
  function offline() { stopTransport(); }
  window.addEventListener('pagehide', hide); window.addEventListener('pageshow', show);
  window.addEventListener('offline', offline); window.addEventListener('online', connect);
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close(); else connect();
  return Object.freeze({ close });
}
