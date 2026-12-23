/**
 * Boot downloads that must survive a flaky first visit: the page's public `configuration.json`
 * and anything else a page or its Worker fetches once before it can open.
 *
 * A network error, a 408/429/5xx and a truncated or malformed JSON body are transient. In a page,
 * `loadPublicConfiguration` / `fetchBootJson` retry them by themselves with jittered backoff from
 * 1 s doubling to 30 s (as `openBrowserOwner` does), show "Opening retries in N s…", and retry at
 * once when the device comes back online. Only a 404 (or another 4xx) is permanent. In the owner
 * Worker, `fetchBootResponse` makes one attempt and throws a transient failure with a
 * `host_unavailable` / `host_unreachable` code, so the tab's `openBrowserOwner` opens a new Worker
 * on its own backoff (and its `onRetry` notice).
 */

// 0: a `no-cors` fetch was led to another origin (a network's sign-in page)
const TRANSIENT_STATUS = (/** @type {number} */ status) => status === 0 || status === 408 || status === 429 || status >= 500;
const HARD_LIMIT_CODES = new Set([
  'do_daily_quota_exceeded',
  'storage_quota_exceeded',
  'page_limit_exceeded',
  'account_quota_exceeded',
  'plan_limit_exceeded',
]);
const QUOTA_WARNING_HEADER = 'X-Tendril-Quota-Warning';

/** A response of `fetch`, or a test's stand-in. @typedef {(input: string | URL, init?: RequestInit) => Promise<Response>} BootFetch */
/**
 * The page's public `configuration.json`: what the host and the build state for the page. Fields
 * a given page lacks are undefined; pages may carry more than these.
 * @typedef {{
 *   applicationId: string,
 *   pageId?: string,
 *   serviceOrigin?: string,
 *   page_url?: string,
 *   homeUrl?: string,
 *   params?: { title?: string, accent?: string, slug?: string, scope?: string, goal?: string, description?: string, question?: string, [name: string]: unknown },
 *   worker?: import('./page-worker.mjs').PageWorkerConfiguration,
 *   privateLog?: boolean,
 *   privateApp?: boolean,
 *   rtc?: boolean,
 *   sandbox?: boolean,
 *   paranoid?: boolean,
 *   transitoryRoom?: boolean,
 *   passkey?: unknown,
 *   homeSetup?: import('./home-setup.mjs').HomeReservation,
 *   theme_color?: string,
 *   optionalAnalysisPeer?: string,
 *   expiresAt?: number | null,
 *   forkHandoff?: import('@tendriller/core/browser-forks').BrowserForkConfiguration['forkHandoff'],
 *   forkReceiverPresent?: boolean,
 *   [key: string]: unknown,
 * }} PageConfiguration `params` and `worker` are `tendril.json`'s,
 * `rtc` is false when the tab has no WebRTC, `expiresAt` is an ephemeral page's deletion time.
 */
/**
 * A failed boot download.
 * @typedef {Error & { code: string, transient: boolean, status?: number, cause?: unknown, limit?: Record<string, unknown>, retryAfterMs?: number }} BootError
 */
/** The status line `createBootNotice` shows. @typedef {{ show: (text: string) => void, hide: () => void }} BootNotice */

/** @param {string} type @param {unknown} detail */
function emitPlatformEvent(type, detail) {
  if (!detail) return;
  try {
    if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent(type, { detail }));
    }
  } catch { /* Non-DOM realm. */ }
  try {
    if (typeof globalThis.BroadcastChannel === 'function') {
      const ch = new BroadcastChannel('tendril:limits');
      ch.postMessage({ type, detail });
      ch.close();
    }
  } catch { /* BroadcastChannel unavailable. */ }
}

/** @param {unknown} raw */
function parseWarningHeader(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  /** @type {Record<string, string>} */
  const p = {};
  for (const seg of raw.split(';')) {
    const eq = seg.indexOf('=');
    if (eq > 0) p[seg.slice(0, eq).trim()] = seg.slice(eq + 1).trim();
  }
  const level = Number(p.level), used = Number(p.used), limit = Number(p.limit), pct = Number(p.pct);
  if (!Number.isFinite(level) || !p.metric || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null;
  return { level, scope: p.scope || 'account', metric: p.metric, used, limit, pct: Number.isFinite(pct) ? pct : Math.round((used / limit) * 100), resetsAt: p.resetsAt || null, actionUrl: p.actionUrl || '/_tendril/manage' };
}

/** @param {unknown} error */
const messageOf = error => /** @type {{ message?: unknown } | null | undefined} */ (error)?.message ?? error;

/** Jittered exponential backoff: 1 s doubling to 30 s. @param {number} attempt @param {() => number} [random] */
export function bootRetryDelay(attempt, random = Math.random) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.5 + random() * 0.5));
}

/** Whether a boot download failure may succeed by itself later. @param {unknown} error */
export const transientBootError = error => /** @type {{ transient?: unknown } | null | undefined} */ (error)?.transient === true;

/**
 * @param {string} message
 * @param {{ code: string, status?: number, transient: boolean, cause?: unknown, limit?: Record<string, unknown>, retryAfterMs?: number | null }} options
 * @returns {BootError}
 */
const failure = (message, { code, status, transient, cause, limit, retryAfterMs }) => /** @type {BootError} */ (
  Object.assign(Error(message), {
    code, transient,
    ...(status === undefined ? {} : { status }),
    ...(cause === undefined ? {} : { cause }),
    ...(limit === undefined ? {} : { limit }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }));

/**
 * One attempt: the response when it is ok, else a classified error (`transient`, `status`,
 * `code`: `host_unreachable` for a network error, `host_unavailable` for 408/429/5xx,
 * `boot_resource_missing` for 404, `boot_resource_refused` for any other status).
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @param {{ fetch?: BootFetch }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchBootResponse(url, init = {}, { fetch: fetchImpl = globalThis.fetch } = {}) {
  let response;
  try { response = await fetchImpl(url, init); }
  catch (error) {
    if (init.signal?.aborted) throw error;
    throw failure(`${url} could not be reached: ${messageOf(error)}`, { code: 'host_unreachable', transient: true, cause: error });
  }
  const warnRaw = response.headers?.get?.(QUOTA_WARNING_HEADER);
  if (warnRaw) {
    const warning = parseWarningHeader(warnRaw);
    if (warning) emitPlatformEvent('tendril:quota-warning', warning);
  }
  if (response.ok) return response;
  if (response.status === 404) throw failure(`${url} is missing (404)`, { code: 'boot_resource_missing', status: 404, transient: false });
  if (response.status === 429 || response.status === 402) {
    const body = await response.clone().json().catch(() => null);
    const nested = body?.error && typeof body.error === 'object' ? body.error : null;
    const code = nested?.code ?? body?.code ?? (response.status === 402 ? 'plan_limit_exceeded' : null);
    if (code && (HARD_LIMIT_CODES.has(code) || response.status === 402)) {
      const retryAfter = Number(response.headers?.get?.('Retry-After'));
      const retryAfterMs = Number.isFinite(Number(nested?.retryAfterMs)) ? Number(nested.retryAfterMs)
        : (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null);
      const message = nested?.message ?? body?.message ?? 'Daily page service quota reached.';
      const limit = {
        code, message, kind: 'hard-quota', transient: false,
        scope: nested?.scope ?? 'account', metric: nested?.metric ?? null,
        used: Number.isFinite(Number(nested?.used)) ? Number(nested.used) : null,
        limit: Number.isFinite(Number(nested?.limit)) ? Number(nested.limit) : null,
        resetsAt: nested?.resetsAt ?? null, retryAfterMs, actionUrl: nested?.actionUrl ?? '/_tendril/manage',
      };
      emitPlatformEvent('tendril:limit', limit);
      throw failure(message, { code, status: response.status, transient: false, limit, ...(retryAfterMs ? { retryAfterMs } : {}) });
    }
  }
  const transient = TRANSIENT_STATUS(response.status);
  throw failure(`${url} answered ${response.status}`, { code: transient ? 'host_unavailable' : 'boot_resource_refused', status: response.status, transient });
}

/**
 * One attempt at a JSON boot resource; a body that does not parse (truncated) is transient.
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @param {{ fetch?: BootFetch }} [options]
 * @returns {Promise<unknown>} the parsed JSON, whatever the host sent
 */
export async function fetchBootJsonOnce(url, init = {}, options = {}) {
  const response = await fetchBootResponse(url, init, options);
  let text;
  try { text = await response.text(); }
  catch (error) {
    if (init.signal?.aborted) throw error;
    throw failure(`${url} was cut off: ${messageOf(error)}`, { code: 'host_unreachable', transient: true, cause: error });
  }
  try { return JSON.parse(text); }
  catch (error) { throw failure(`${url} arrived incomplete`, { code: 'host_unavailable', transient: true, cause: error }); }
}

/**
 * The page's boot notice (a status line in its own shadow root), or null outside a document.
 * @param {Document} [doc]
 * @returns {BootNotice | null}
 */
export function createBootNotice(doc = globalThis.document) {
  if (!doc?.createElement) return null;
  /** @type {HTMLElement | null} */
  let host = null;
  /** @type {HTMLElement | null} */
  let line = null;
  return {
    /** @param {string} text */
    show(text) {
      if (!host) {
        host = doc.createElement('tendril-boot-notice');
        host.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 32px)';
        line = doc.createElement('p');
        line.setAttribute('role', 'status');
        line.style.cssText = 'margin:0;padding:10px 14px;border-radius:10px;font:14px/1.4 system-ui,sans-serif;background:#1f2933;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25)';
        host.attachShadow({ mode: 'open' }).append(line);
        (doc.body ?? doc.documentElement).append(host);
      }
      // The line is made with the host
      /** @type {HTMLElement} */ (line).textContent = text;
    },
    hide() { host?.remove(); host = line = null; },
  };
}

/** @param {number} ms @param {AbortSignal} [signal] @returns {Promise<void>} */
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); signal?.removeEventListener('abort', aborted); resolve(); };
    const aborted = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); reject(signal?.reason); };
    const timer = setTimeout(done, ms);
    globalThis.addEventListener?.('online', done, { once: true });
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * @typedef {object} BootRetryOptions
 * @property {RequestInit} [init] What each attempt passes to `fetch`.
 * @property {AbortSignal} [signal]
 * @property {(retry: { attempt: number, delayMs: number, error: unknown }) => void} [onRetry]
 * @property {BootNotice | null} [notice] Default: the page's boot notice; null shows none.
 * @property {BootFetch} [fetch]
 * @property {() => number} [random] The backoff's jitter.
 */

/**
 * Fetch a JSON boot resource, retrying transient failures until it arrives or `signal` aborts.
 * `onRetry({ attempt, delayMs, error })` reports each wait; `notice` (default: the page's boot
 * notice, `null` for none) shows the countdown. Permanent failures (404, other 4xx) reject.
 * @param {string | URL} url
 * @param {BootRetryOptions} [options]
 * @returns {Promise<unknown>} the parsed JSON, whatever the host sent
 */
export async function fetchBootJson(url, { init, signal, onRetry, notice = createBootNotice(), fetch: fetchImpl, random } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      // Retries bypass the HTTP cache so a cached failure or partial body is never reused.
      const value = await fetchBootJsonOnce(url, { ...init, ...(signal ? { signal } : {}), ...(attempt > 1 ? { cache: 'reload' } : {}) }, fetchImpl ? { fetch: fetchImpl } : {});
      notice?.hide();
      return value;
    } catch (error) {
      if (signal?.aborted || !transientBootError(error)) { notice?.hide(); throw error; }
      const delayMs = bootRetryDelay(attempt, random);
      try { onRetry?.({ attempt, delayMs, error }); } catch {}
      const due = Date.now() + delayMs;
      const render = () => notice?.show(`This page could not load its configuration. Opening retries in ${Math.max(1, Math.ceil((due - Date.now()) / 1000))} s…`);
      render();
      const countdown = notice ? setInterval(render, 1_000) : undefined;
      try { await wait(delayMs, signal); } finally { clearInterval(countdown); }
    }
  }
}

/**
 * The page's public `configuration.json` (next to the page module unless `url` says otherwise), retried as above.
 * @param {BootRetryOptions & { url?: string | URL }} [options]
 * @returns {Promise<PageConfiguration>}
 */
export function loadPublicConfiguration({ url = new URL('./configuration.json', globalThis.document?.baseURI ?? globalThis.location?.href), ...options } = {}) {
  const privConfig = /** @type {Partial<Window>} */ (/** @type {unknown} */ (globalThis)).__TENDRIL_PRIVATE__?.configuration;
  const href = typeof url === 'string' ? url : url?.href ?? '';
  if (privConfig && typeof privConfig === 'object' && (!href || /(?:^|\/)configuration\.json(?:[?#]|$)/u.test(href))) {
    return Promise.resolve(/** @type {PageConfiguration} */ (structuredClone(privConfig)));
  }
  // The document preloads its own one, and no browser loads it twice when it is asked for in just this way
  const here = globalThis.document?.baseURI, own = here && new URL(url, here).origin === new URL(here).origin;
  return /** @type {Promise<PageConfiguration>} */ (fetchBootJson(url, { ...(own ? { init: { mode: 'no-cors', credentials: 'include' } } : {}), ...options }));
}

/**
 * Start one read alongside the device store and Wasm compilation. A later
 * role refresh must always ask the host again, even after an offline open.
 * @template T
 * @param {() => Promise<T>} read
 * @returns {() => Promise<T>}
 */
export function startPageLookup(read) {
  /** @type {Promise<T> | null} */
  let first = read();
  // Compilation may fail before the caller can consume the pending lookup.
  first.catch(() => {});
  return () => {
    const pending = first;
    first = null;
    return pending ?? read();
  };
}

/** The log service makes only complete, unsigned public content responses
 * cacheable. Let the browser enforce its Cache-Control and Vary headers.
 * Preserve fresh host reads for identity, authority and mutable tails. */
/**
 * @param {string | URL} base
 * @param {string | URL | Request} input
 * @param {string} [method]
 * @returns {RequestCache}
 */
export function pageRequestCache(base, input, method) {
  if (method !== 'GET') return 'no-store';
  const url = new URL(/** @type {string | URL} */ (input),base);
  const content = new URL('_tendril/log/getContent',base);
  return url.origin === content.origin && url.pathname === content.pathname ? 'default' : 'no-store';
}

// A host notice identifies a set of facts, not the anchors that make them final.
// Even a pull with no new facts must reach the host so new anchors arrive.
// Keep coalescing simultaneous public reads on hosts with a long edge TTL.
/**
 * @template {string | URL | Request} I
 * @param {string | URL} base
 * @param {I} input
 * @param {string} [method]
 * @param {number} [now]
 * @returns {I | string}
 */
export function pageRequestUrl(base, input, method, now = Date.now()) {
  if (method !== 'GET') return input;
  const url = new URL(/** @type {string | URL} */ (input),base);
  const pull = new URL('_tendril/log/pullAfter',base);
  if (url.origin !== pull.origin || url.pathname !== pull.pathname || !url.searchParams.has('s')) return input;
  url.searchParams.set('s',url.searchParams.get('s')+'.'+Math.floor(now/1000));
  return url.href;
}
