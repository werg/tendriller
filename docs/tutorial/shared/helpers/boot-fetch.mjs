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

const TRANSIENT_STATUS = status => status === 408 || status === 429 || status >= 500;

/** Jittered exponential backoff: 1 s doubling to 30 s. */
export function bootRetryDelay(attempt, random = Math.random) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.5 + random() * 0.5));
}

/** Whether a boot download failure may succeed by itself later. */
export const transientBootError = error => error?.transient === true;

const failure = (message, { code, status, transient, cause }) =>
  Object.assign(Error(message), { code, transient, ...(status === undefined ? {} : { status }), ...(cause === undefined ? {} : { cause }) });

/**
 * One attempt: the response when it is ok, else a classified error (`transient`, `status`,
 * `code`: `host_unreachable` for a network error, `host_unavailable` for 408/429/5xx,
 * `boot_resource_missing` for 404, `boot_resource_refused` for any other status).
 */
export async function fetchBootResponse(url, init = {}, { fetch: fetchImpl = globalThis.fetch } = {}) {
  let response;
  try { response = await fetchImpl(url, init); }
  catch (error) {
    if (init.signal?.aborted) throw error;
    throw failure(`${url} could not be reached: ${error?.message ?? error}`, { code: 'host_unreachable', transient: true, cause: error });
  }
  if (response.ok) return response;
  if (response.status === 404) throw failure(`${url} is missing (404)`, { code: 'boot_resource_missing', status: 404, transient: false });
  if (response.status === 429) {
    const body = await response.clone().json().catch(() => null);
    const code = body?.error?.code ?? body?.code ?? null;
    if (code === 'do_daily_quota_exceeded') {
      throw failure(body?.error?.message ?? body?.message ?? 'Daily page service quota reached.', { code, status: 429, transient: false });
    }
  }
  const transient = TRANSIENT_STATUS(response.status);
  throw failure(`${url} answered ${response.status}`, { code: transient ? 'host_unavailable' : 'boot_resource_refused', status: response.status, transient });
}

/** One attempt at a JSON boot resource; a body that does not parse (truncated) is transient. */
export async function fetchBootJsonOnce(url, init = {}, options = {}) {
  const response = await fetchBootResponse(url, init, options);
  let text;
  try { text = await response.text(); }
  catch (error) {
    if (init.signal?.aborted) throw error;
    throw failure(`${url} was cut off: ${error?.message ?? error}`, { code: 'host_unreachable', transient: true, cause: error });
  }
  try { return JSON.parse(text); }
  catch (error) { throw failure(`${url} arrived incomplete`, { code: 'host_unavailable', transient: true, cause: error }); }
}

/** The page's boot notice (a status line in its own shadow root), or null outside a document. */
export function createBootNotice(doc = globalThis.document) {
  if (!doc?.createElement) return null;
  let host = null, line = null;
  return {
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
      line.textContent = text;
    },
    hide() { host?.remove(); host = line = null; },
  };
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); signal?.removeEventListener('abort', aborted); resolve(); };
    const aborted = () => { clearTimeout(timer); globalThis.removeEventListener?.('online', done); reject(signal.reason); };
    const timer = setTimeout(done, ms);
    globalThis.addEventListener?.('online', done, { once: true });
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Fetch a JSON boot resource, retrying transient failures until it arrives or `signal` aborts.
 * `onRetry({ attempt, delayMs, error })` reports each wait; `notice` (default: the page's boot
 * notice, `null` for none) shows the countdown. Permanent failures (404, other 4xx) reject.
 */
export async function fetchBootJson(url, { signal, onRetry, notice = createBootNotice(), fetch: fetchImpl, random } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      // Retries bypass the HTTP cache so a cached failure or partial body is never reused.
      const value = await fetchBootJsonOnce(url, { ...(signal ? { signal } : {}), ...(attempt > 1 ? { cache: 'reload' } : {}) }, fetchImpl ? { fetch: fetchImpl } : {});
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

/** The page's public `configuration.json` (next to the page module unless `url` says otherwise), retried as above. */
export function loadPublicConfiguration({ url = new URL('./configuration.json', globalThis.document?.baseURI ?? globalThis.location?.href), ...options } = {}) {
  const privConfig = globalThis.__TENDRIL_PRIVATE__?.configuration;
  const href = typeof url === 'string' ? url : url?.href ?? '';
  if (privConfig && typeof privConfig === 'object' && (!href || /(?:^|\/)configuration\.json(?:[?#]|$)/u.test(href))) {
    return Promise.resolve(structuredClone(privConfig));
  }
  return fetchBootJson(url, options);
}

/** Start one read alongside the device store and Wasm compilation. A later
 * role refresh must always ask the host again, even after an offline open. */
export function startPageLookup(read) {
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
export function pageRequestCache(base, input, method) {
  if (method !== 'GET') return 'no-store';
  const url = new URL(input,base);
  const content = new URL('_tendril/log/getContent',base);
  return url.origin === content.origin && url.pathname === content.pathname ? 'default' : 'no-store';
}

// A host notice identifies a set of facts, not the anchors that make them final.
// Even a pull with no new facts must reach the host so new anchors arrive.
// Keep coalescing simultaneous public reads on hosts with a long edge TTL.
export function pageRequestUrl(base, input, method, now = Date.now()) {
  if (method !== 'GET') return input;
  const url = new URL(input,base);
  const pull = new URL('_tendril/log/pullAfter',base);
  if (url.origin !== pull.origin || url.pathname !== pull.pathname || !url.searchParams.has('s')) return input;
  url.searchParams.set('s',url.searchParams.get('s')+'.'+Math.floor(now/1000));
  return url.href;
}
