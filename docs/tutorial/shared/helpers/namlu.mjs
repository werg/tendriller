/**
 * Shared Postgres databases ("Spaces") on Namlu, from a page. The page is its own OAuth client
 * (authorization code with PKCE; its origin is the client id), the browser talks to Namlu and the
 * Space gateway directly, and the credential stays in this origin's storage: the page's host sees
 * neither. Namlu's `docs/pages-protocol.md` is the contract.
 *
 *   const namlu = createNamlu({ url: 'https://namlu.example' });
 *   button.onclick = () => namlu.connect({ app: 'trips' });
 *   const trips = namlu.space('Trips');
 *   await trips.sql`insert into trips.bookings (id, trip_id) values (${id}, ${trip})`;
 *   const live = createLiveView(trips, view => view.sql`select * from trips.bookings`);
 *   live.subscribe(({ value }) => render(value));
 *
 *   const ku = namlu.money('Trips');                       // needs `session` in the options
 *   await ku.pay({ to: '@ben', amount: 40, id: orderId });
 *
 * Space data is online only: offline, calls reject with `code: 'offline'` and nothing is queued.
 */

import { forgetMoney, pageMoney } from './namlu-money.mjs';
import { NamluError, createSpaces, parseJson } from './namlu-space.mjs';

export { NamluError, statement } from './namlu-space.mjs';

/** @typedef {import('./namlu-types.d.mts').NamluOptions} NamluOptions */
/** @typedef {import('./namlu-types.d.mts').NamluSpaceRef} NamluSpaceRef */
/** @typedef {import('./namlu-types.d.mts').NamluStatus} NamluStatus */
/** @typedef {import('./namlu-types.d.mts').NamluStatement} NamluStatement */
/** @typedef {import('./namlu-types.d.mts').NamluSpace} NamluSpace */
/** @typedef {import('./namlu-types.d.mts').NamluMoney} NamluMoney */
/** @typedef {import('../vendor/namlu-money/page.js').Hold} Hold */
/** @typedef {import('../vendor/namlu-money/page.js').Allowance} Allowance */
/** @typedef {import('./namlu-types.d.mts').NamluAllow} NamluAllow */
/** @typedef {import('./namlu-types.d.mts').NamluAllowance} NamluAllowance */
/** @typedef {import('./namlu-types.d.mts').NamluSession} NamluSession */
/** @typedef {import('./namlu-types.d.mts').NamluRules} NamluRules */
/** @typedef {import('./namlu-types.d.mts').NamluReturned} NamluReturned */
/** @typedef {import('./namlu-types.d.mts').Namlu} Namlu */
/** @typedef {import('./namlu-types.d.mts').NamluWindow} NamluWindow */
/** @typedef {import('./namlu-types.d.mts').NamluPlatform} NamluPlatform */

const CALLBACK_PATH = '/_tendril/namlu/callback';
const CHANNEL = 'namlu';
/** sessionStorage: the callback's result, where to return to, and what a full-page redirect was for. */
const RESULT_KEY = 'namlu', RETURN_KEY = 'namlu:return', PENDING_KEY = 'namlu:pending';
const EXPIRY_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** How long Namlu's addresses are taken as they are. */
const DISCOVERY_MS = 300_000;
const ADDRESSES = /** @type {const} */ (['issuer', 'gateway', 'authorize', 'token', 'approve']);
const CLOSED_POLL_MS = 400;
/**
 * `closed` is not a refusal by itself: a sign-in provider can sever the window from its opener, and a
 * closing window may be seen as closed before its message arrives. Only silence for this long is.
 */
const CLOSED_GRACE_MS = 5_000;
const APPROVAL_POLL_MS = 3_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const encodeBase64url = (/** @type {Uint8Array} */ bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
const randomToken = () => encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
const never = () => new Promise(() => {});

/** The browser facilities the client uses; tests replace them. */
/** @returns {NamluPlatform} */
function browserPlatform() {
  const g = /** @type {Window & typeof globalThis & { navigator?: Navigator & { userAgentData?: { mobile?: boolean } } }} */ (globalThis);
  const touch = () => Boolean(g.matchMedia?.('(pointer: coarse)')?.matches && g.matchMedia?.('(max-width: 820px)')?.matches);
  return {
    fetch: (input, init) => g.fetch(input, init),
    storage: g.localStorage,
    session: g.sessionStorage,
    location: g.location,
    open: (url, name, features) => g.open(url, name, features),
    BroadcastChannel: g.BroadcastChannel,
    locks: g.navigator?.locks,
    online: () => g.navigator?.onLine !== false,
    window: g.window,
    document: g.document,
    /** Phones, and installed apps whose popups open in another browser's storage, redirect the whole page. */
    prefersRedirect: () => g.navigator?.userAgentData?.mobile === true || /Android.+Mobile|iPhone|iPod/u.test(g.navigator?.userAgent ?? '')
      || touch() || g.matchMedia?.('(display-mode: standalone)')?.matches === true,
    /** Safari refuses a window opened after a request, even one made from a click. */
    strictPopups: () => /Apple/u.test(g.navigator?.vendor ?? ''),
  };
}

/**
 * What this origin stores about its connection.
 * @typedef {{ access_token: string, refresh_token: string, expires_at: number, connection?: string, spaces?: NamluSpaceRef[], app?: string }} TokenRecord
 */
/** @typedef {{ issuer: string, gateway: string, authorize: string, token: string, approve: string,
 *   money?: import('../vendor/namlu-money/page.js').MoneyLedger[] }} Discovery */
/** @typedef {{ verifier: string, state: string, app: string | undefined, allow?: NamluAllow }} Attempt */

/**
 * @param {NamluOptions} options
 * @returns {Namlu}
 */
export function createNamlu(options) {
  if (!options?.url) throw new TypeError('createNamlu needs the Namlu service url');
  const service = new URL(options.url).origin;
  const p = /** @type {NamluPlatform} */ ({ ...browserPlatform(), ...options.platform });
  const origin = p.location.origin;
  const callbackUrl = `${origin}${CALLBACK_PATH}`;
  const storeKey = `namlu:v1:${service}`, discoveryKey = `namlu:v1:discovery:${service}`;

  /** @type {Set<() => void>} */
  const statusListeners = new Set();
  /** @type {{ value: Discovery, at: number } | null} */
  let discovered = null;
  /** @type {Promise<Discovery> | null} */
  let renewing = null;
  /** @type {Promise<string> | null} */
  let refreshing = null;
  /** @type {{ cancel(error: NamluError): void } | null} */
  let popupAttempt = null;
  let networkDown = false, lastStatus = '';

  // --- storage -------------------------------------------------------------
  /** @returns {TokenRecord | null} */
  const read = () => {
    const record = parseJson(p.storage.getItem(storeKey));
    return record && typeof record.refresh_token === 'string' ? record : null;
  };
  const write = (/** @type {TokenRecord} */ record) => p.storage.setItem(storeKey, JSON.stringify(record));
  /** The connection is over: so are the keys the page's Worker had for it, and whatever they could still spend. */
  const forget = () => {
    const connection = read()?.connection;
    p.storage.removeItem(storeKey);
    if (connection && options.session) forgetMoney(callWorker, connection).catch(() => {});
  };

  // --- status --------------------------------------------------------------
  const spaces = () => (read()?.spaces ?? []).map(({ id, name }) => ({ id, name }));

  /** @param {string} key */
  function resolveSpace(key) {
    const list = spaces();
    if (!read()) throw new NamluError('disconnected', 'Not connected to Namlu. Call namlu.connect() from a click.');
    const byId = list.find(space => space.id === String(key).toLowerCase());
    if (byId) return byId.id;
    let named = list.filter(space => space.name === key);
    if (!named.length) named = list.filter(space => space.name.toLowerCase() === String(key).toLowerCase());
    if (named.length === 1) return named[0].id;
    if (named.length) throw new NamluError('ambiguous_space', `Several connected Spaces are named ${key}; use the id from namlu.spaces.`);
    if (UUID_RE.test(String(key))) throw new NamluError('not_connected', 'This page was not allowed that Space. Connect again and allow it.');
    throw new NamluError('unknown_space', `No connected Space is named ${key}. Connect again and allow it.`);
  }

  const reachable = () => p.online() && !networkDown;
  /** @returns {NamluStatus} */
  const status = () => (!read() ? 'disconnected' : reachable() ? 'online' : 'offline');

  function emitStatus() {
    const signature = `${status()}|${spaces().map(space => space.id + space.name).join()}|${networkDown}`;
    if (signature === lastStatus) return;
    lastStatus = signature;
    for (const listener of [...statusListeners]) listener();
    opened.statusChanged();
  }

  /** @param {(status: NamluStatus) => void} listener */
  function onStatus(listener) {
    let previous = status();
    const check = () => { const next = status(); if (next !== previous) { previous = next; listener(next); } };
    statusListeners.add(check);
    return () => statusListeners.delete(check);
  }

  /** The stored connection changed: here, or in another tab. */
  function changed() {
    opened.connectionChanged();
    emitStatus();
  }

  // --- HTTP ----------------------------------------------------------------
  /** @param {string} url @param {RequestInit} init */
  async function send(url, init, timeout = REQUEST_TIMEOUT_MS) {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await p.fetch(url, { ...init, credentials: 'omit', signal: controller.signal });
      const text = await response.text();
      if (networkDown) { networkDown = false; emitStatus(); }
      return { status: response.status, ok: response.ok, body: parseJson(text) };
    } catch {
      if (controller.signal.aborted) throw new NamluError('timeout', 'Namlu did not answer in time. A write may or may not have happened.');
      networkDown = true;
      emitStatus();
      throw new NamluError('offline', 'Namlu could not be reached.');
    } finally { clearTimeout(timer); }
  }

  /** @param {number} status_ @param {{ error?: unknown, message?: string, code?: string } | null | undefined} body */
  function failure(status_, body) {
    const code = typeof body?.error === 'string' ? body.error : `http_${status_}`;
    return new NamluError(code, body?.message || `Namlu request failed: ${code}`, { status: status_, sqlstate: body?.code });
  }

  /** The addresses an earlier visit kept. */
  /** @returns {Discovery | null} */
  const kept = () => {
    const value = parseJson(p.storage.getItem(discoveryKey));
    return value && ADDRESSES.every(name => typeof value[name] === 'string') ? value : null;
  };

  /** @returns {Promise<Discovery>} */
  function renew() {
    return renewing ??= (async () => {
      const response = await send(`${service}/.well-known/namlu.json`, {});
      if (!response.ok) throw failure(response.status, response.body);
      const value = response.body;
      if (!ADDRESSES.every(name => typeof value?.[name] === 'string')) throw new NamluError('bad_discovery', `${service} did not describe itself as a Namlu service.`);
      p.storage.setItem(discoveryKey, JSON.stringify(value));
      discovered = { value, at: Date.now() };
      return value;
    })().finally(() => { renewing = null; });
  }

  /** Where Namlu is. What an earlier visit kept serves at once and is renewed beside it; `sure` waits for that. */
  /** @returns {Promise<Discovery>} */
  async function discovery(sure = false) {
    if (discovered && Date.now() - discovered.at < DISCOVERY_MS) return discovered.value;
    const copy = discovered?.value ?? kept(), renewed = renew();
    if (copy && !sure) { renewed.catch(() => {}); return copy; }
    try { return await renewed; }
    catch (error) { if (!copy) throw error; return copy; }
  }

  /**
   * Runs `use` with the addresses. When kept ones led nowhere and Namlu names others now, it runs
   * again with those: always after an answer that is not Namlu's, and after none only if `use` can
   * be repeated, since a write may have arrived all the same.
   * @template T
   * @param {(addresses: Discovery) => Promise<T>} use @param {boolean} repeatable
   */
  async function addressed(use, repeatable) {
    const known = await discovery();
    try { return await use(known); }
    catch (error) {
      const { code = '' } = /** @type {{ code?: string }} */ (error);
      if (!/^http_/u.test(code) && !(repeatable && ['offline', 'timeout'].includes(code))) throw error;
      const now = await discovery(true);
      if (ADDRESSES.every(name => now[name] === known[name])) throw error;
      return use(now);
    }
  }

  /** @param {Record<string, string>} fields */
  function tokenRequest(fields) {
    return addressed(async ({ token }) => {
      const response = await send(token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams({ client_id: origin, ...fields })) });
      if (!response.ok && typeof response.body?.error !== 'string') throw failure(response.status, response.body);
      return response;
    }, true);
  }

  /**
   * @param {{ access_token?: unknown, refresh_token?: unknown, expires_in?: unknown, connection?: unknown, spaces?: unknown } | null | undefined} body
   * @param {TokenRecord | null} previous
   * @returns {TokenRecord}
   */
  const tokenRecord = (body, previous) => {
    if (typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new NamluError('bad_token_response');
    return {
      ...previous,
      access_token: body.access_token, refresh_token: body.refresh_token,
      expires_at: Date.now() + Number(body.expires_in || 300) * 1000,
      connection: typeof body.connection === 'string' ? body.connection : undefined,
      spaces: Array.isArray(body.spaces) ? body.spaces : previous?.spaces ?? [],
    };
  };

  const usable = (/** @type {TokenRecord} */ record, /** @type {string | undefined} */ rejected) => record.access_token !== rejected && record.expires_at - EXPIRY_MARGIN_MS > Date.now();

  /** One refresh at a time: across tabs with Web Locks; without them the service's grace period covers a race. */
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  function locked(work) {
    return p.locks?.request ? p.locks.request(`namlu:${service}`, work) : work();
  }

  /** @param {string} [rejected] @returns {Promise<string>} */
  async function refresh(rejected) {
    return locked(async () => {
      const record = read();
      if (!record) throw new NamluError('disconnected', 'Not connected to Namlu.');
      if (usable(record, rejected)) return record.access_token;
      const response = await tokenRequest({ grant_type: 'refresh_token', refresh_token: record.refresh_token });
      // Without a lock another tab may have rotated or disconnected meanwhile: its record wins.
      const current = read();
      const unchanged = current?.refresh_token === record.refresh_token;
      if (!response.ok) {
        if (response.body?.error !== 'invalid_grant') throw failure(response.status, response.body);
        if (!unchanged && current) return current.access_token;
        if (current) { forget(); queueMicrotask(changed); }
        throw new NamluError('disconnected', 'This page is no longer connected to Namlu. Connect again.');
      }
      const next = tokenRecord(response.body, record);
      if (unchanged) { write(next); queueMicrotask(emitStatus); }
      return next.access_token;
    });
  }

  /** @param {string} [rejected] */
  async function accessToken(rejected) {
    const record = read();
    if (!record) throw new NamluError('disconnected', 'Not connected to Namlu. Call namlu.connect() from a click.');
    if (usable(record, rejected)) return record.access_token;
    refreshing ??= refresh(rejected).finally(() => { refreshing = null; });
    const token = await refreshing;
    return token === rejected ? refresh(rejected) : token;
  }

  /** An authorised JSON request; a 401 refreshes and retries once. */
  /** @param {string} url @param {{ method?: string, json?: unknown }} [request] */
  async function api(url, { method = 'GET', json = undefined } = {}) {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    let token = await accessToken();
    const attempt = () => send(url, { method, headers: { authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
    let response = await attempt();
    if (response.status === 401) {
      token = await accessToken(token);
      response = await attempt();
    }
    if (!response.ok) throw failure(response.status, response.body);
    return { status: response.status, body: response.body };
  }

  // --- Spaces --------------------------------------------------------------
  /** Everything a Space session needs of this connection (namlu-space.mjs). */
  const opened = createSpaces({
    resolve: resolveSpace,
    async query(id, statements, readOnly) {
      const json = { statements: statements.map(({ sql, params }) => ({ sql, params })), ...(readOnly ? { readOnly: true } : {}) };
      return (await addressed(({ gateway }) => api(`${gateway}/spaces/${id}/query`, { method: 'POST', json }), readOnly)).body;
    },
    async stream(id, signal, sure) {
      if (!p.online()) throw new NamluError('offline', 'This device is offline.');
      const { gateway } = await discovery(sure);
      let token = await accessToken();
      const ask = () => p.fetch(`${gateway}/spaces/${id}/changes`, { headers: { authorization: `Bearer ${token}` }, credentials: 'omit', signal });
      let response = await ask();
      if (response.status === 401) {
        await response.body?.cancel();
        token = await accessToken(token);
        response = await ask();
      }
      if (!response.ok) throw failure(response.status, parseJson(await response.text()));
      if (networkDown) { networkDown = false; emitStatus(); }
      return response;
    },
    online: reachable,
    hidden: () => p.document?.visibilityState === 'hidden',
    app: () => options.app ?? read()?.app ?? '',
    /** One window for all Spaces this page has named. */
    join: () => connect({ spaces: opened.names.filter(name => UUID_RE.test(name)) }),
    rules: key => rules(key),
  });

  // --- windows -------------------------------------------------------------
  /** @returns {NamluWindow | null} */
  const openBlank = () => {
    try { return p.open('', '_blank', 'popup,width=480,height=720') || null; } catch { return null; }
  };
  const wantsRedirect = () => options.redirect ?? p.prefersRedirect();

  /** A full-page round trip through Namlu; this document is left, so the promise never settles. */
  /** @param {string} url @param {Record<string, unknown>} pending */
  function redirectTo(url, pending) {
    p.session.removeItem(RESULT_KEY);
    p.session.setItem(PENDING_KEY, JSON.stringify({ ...pending, service }));
    p.session.setItem(RETURN_KEY, p.location.href);
    p.location.assign(url);
    return never();
  }

  /** The callback parameters in a message or a stored result, when they are the ones expected. */
  /** @param {{ type?: unknown, url?: unknown } | null | undefined} message @param {(params: URLSearchParams) => boolean} expected */
  function callbackParams(message, expected) {
    if (message?.type !== 'namlu' || typeof message.url !== 'string') return null;
    let url;
    try { url = new URL(message.url); } catch { return null; }
    if (url.origin !== origin || url.pathname !== CALLBACK_PATH) return null;
    return expected(url.searchParams) ? url.searchParams : null;
  }

  /**
   * Sends the window to Namlu and waits for its callback. `poll` may settle it from the API.
   * @template [P=never]
   * @param {NamluWindow} popup @param {string} url @param {(params: URLSearchParams) => boolean} expected
   * @param {() => Promise<P | null>} [poll]
   * @param {(url: string) => void} [go] How the window gets there
   * @returns {Promise<{ params?: URLSearchParams, polled?: P }>} `params` unless `poll` settled it
   */
  function inWindow(popup, url, expected, poll, go = to => { popup.location.href = to; popup.focus?.(); }) {
    popupAttempt?.cancel(new NamluError('superseded', 'Another Namlu window replaced this one.'));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    return new Promise((resolve, reject) => {
      const channel = p.BroadcastChannel ? new p.BroadcastChannel(CHANNEL) : null;
      let closedAt = 0, done = false, polled = Date.now();
      /** @template V @param {(value: V) => void} settle @param {V} value */
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        channel?.close();
        if (popupAttempt === attempt) popupAttempt = null;
        settle(value);
      };
      const attempt = { cancel: (/** @type {NamluError} */ error) => { popup.close?.(); finish(reject, error); } };
      popupAttempt = attempt;
      if (channel) channel.onmessage = event => {
        const params = callbackParams(event.data, expected);
        if (params) finish(resolve, { params });
      };
      const timer = setInterval(async () => {
        if (popup.closed) {
          closedAt ||= Date.now();
          if (Date.now() - closedAt >= CLOSED_GRACE_MS) finish(reject, new NamluError('window_closed', 'The Namlu window was closed.'));
        } else if (poll && Date.now() - polled >= APPROVAL_POLL_MS) {
          polled = Date.now();
          const polledResult = await poll().catch(() => null);
          if (polledResult && !done) { popup.close?.(); finish(resolve, { polled: polledResult }); }
        }
      }, CLOSED_POLL_MS);
      go(url);
    });
  }

  // --- connecting ----------------------------------------------------------
  /** @param {URLSearchParams} params @param {Attempt} attempt */
  async function exchange(params, attempt) {
    const refused = params.get('error');
    if (refused) throw new NamluError(refused, refused === 'access_denied' ? 'The connection was not allowed.' : 'Namlu refused the connection.');
    const response = await tokenRequest({ grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: callbackUrl, code_verifier: attempt.verifier });
    if (!response.ok) throw failure(response.status, response.body);
    await locked(async () => write({ ...tokenRecord(response.body, null), ...(attempt.app ? { app: attempt.app } : {}) }));
    networkDown = false;
    changed();
    return { spaces: spaces() };
  }

  /**
   * Call from a click. Resolves once connected.
   * `choose` shows the Space picker even when the page is already connected. `allow` goes on to ask, in
   * the same window, to let this page spend by itself; whatever the person says, the page is connected.
   * @param {{ app?: string, spaces?: string[], choose?: boolean,
   *   allow?: { perDay?: number, perPayment?: number, total?: number, days: number, space?: string, unit?: string } }} [request]
   */
  function connect(request = {}) {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const popup = wantsRedirect() ? null : openBlank();   // synchronous, while the click still counts
    return (async () => {
      try {
        const { authorize } = await discovery(true);
        // `next.` keeps the window open after the callback
        const { allow } = request, attempt = { verifier: randomToken(), state: `${popup && allow ? 'next.' : ''}${randomToken()}`, app: request.app ?? options.app };
        const challenge = encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))));
        const url = new URL(authorize);
        for (const [name, value] of Object.entries({ response_type: 'code', client_id: origin, redirect_uri: callbackUrl, scope: 'namlu:page', code_challenge: challenge, code_challenge_method: 'S256', state: attempt.state })) url.searchParams.set(name, value);
        for (const space of request.spaces ?? []) url.searchParams.append('space', space);
        if (attempt.app) url.searchParams.set('app', attempt.app);
        if (request.choose) url.searchParams.set('prompt', 'select');
        if (!popup) return await redirectTo(url.toString(), { type: 'connect', ...attempt, allow });
        const { params } = await inWindow(popup, url.toString(), found => found.get('state') === attempt.state);
        const connected = await exchange(/** @type {URLSearchParams} */ (params), attempt);
        return allow ? { ...connected, allowance: await allowanceIn(popup, attempt.state, allow) } : connected;
      } catch (error) {
        popup?.close?.();
        throw error;
      }
    })();
  }

  /**
   * Goes on in the window that connected the page: to Namlu's screen for this allowance, or it closes.
   * @param {NamluWindow} popup @param {string} state @param {NamluAllow} allow @returns {Promise<NamluAllowance>}
   */
  async function allowanceIn(popup, state, { space = spaces()[0]?.id, unit, again, ...terms }) {
    const go = (/** @type {string | null} */ url) => {
      if (!p.BroadcastChannel) return; // then the window closed by itself
      const channel = new p.BroadcastChannel(CHANNEL);
      channel.postMessage({ type: 'namlu-next', state, url });
      channel.close();
    };
    try {
      const ku = purse(space, unit), offered = await ku.offer({ ...terms, again });
      if (offered.status !== 'approval' || !offered.approveUrl) { go(null); return { status: offered.status }; }
      const answered = async () => { const now = await ku.offer(terms); return now.status === 'approval' ? null : now; };
      try { await inWindow(popup, approvalAddress(offered.approveUrl), isApproval(approvalId(offered.approveUrl)), answered, go); }
      catch (error) { if (/** @type {NamluError} */ (error).code !== 'window_closed') throw error; }
      return { status: (await ku.offer(terms)).status };
    } catch (error) {
      go(null);
      popup.close?.();
      return { status: 'failed', error: /** @type {NamluError} */ (error) };
    }
  }

  async function disconnect() {
    if (!read()) return;
    const { issuer } = await discovery();
    try { await api(`${issuer}/page`, { method: 'DELETE' }); }
    catch (thrown) {
      const error = /** @type {NamluError} */ (thrown);
      // Still connected there: keep the credential so it can be tried again.
      if (error.status !== 401 && error.code !== 'disconnected') throw error;
    }
    await locked(async () => forget());
    changed();
  }

  // --- approvals -----------------------------------------------------------
  const approvalId = (/** @type {string} */ url) => new URL(url).pathname.split('/').filter(Boolean).pop();
  const approvalAddress = (/** @type {string} */ url) => {
    const address = new URL(url);
    address.searchParams.set('return', callbackUrl);
    return address.toString();
  };
  const isApproval = (/** @type {string | undefined} */ id) => (/** @type {URLSearchParams} */ params) => params.get('approval') === id;

  // --- money ---------------------------------------------------------------
  /**
   * Makes `state` of money: what `send` answers, once the person decided about it when they had to.
   * Closing Namlu's window without an answer leaves it at `approval`.
   * @template {{ status: string, approveUrl?: string, id?: string, command?: string | null }} T
   * @param {'payment' | 'hold' | 'capture' | 'allowance'} kind @param {string} space
   * @param {() => Promise<T>} send @param {(state: any) => Promise<T>} [again] How to look at it again
   * @returns {Promise<T>}
   */
  function decided(kind, space, send, again = state => state.refresh()) {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const redirect = wantsRedirect();
    const early = !redirect && p.strictPopups() ? openBlank() : null;
    return (async () => {
      let popup = early;
      try {
        const state = await send();
        if (state.status !== 'approval' || !state.approveUrl) return state;
        const url = approvalAddress(state.approveUrl), id = approvalId(state.approveUrl);
        if (!redirect) popup ??= openBlank();
        if (!popup) return await redirectTo(url, { type: kind, id, space, command: state.command ?? state.id });
        const now = () => again(state);
        const answered = async () => { const found = await now(); return found.status === 'approval' ? null : found; };
        try {
          const outcome = await inWindow(popup, url, isApproval(id), answered);
          if (outcome.polled) return outcome.polled;
        } catch (error) {
          if (/** @type {NamluError} */ (error).code !== 'window_closed') throw error;
        }
        return await now(); // the callback is only a hint
      } finally { popup?.close?.(); }
    })();
  }

  /** @param {string} name @param {readonly unknown[]} args @returns {Promise<any>} from the page's Worker, which holds the keys */
  async function callWorker(name, args) {
    const session = await (typeof options.session === 'function' ? options.session() : options.session);
    if (!session?.extensions?.call) throw new NamluError('no_session', 'Pass the page\'s session to createNamlu to use money.');
    return session.extensions.call(name, args);
  }

  /** @param {string} space @param {string} [unit] */
  function purse(space, unit) {
    const whose = async () => {
      const connection = read()?.connection;
      if (!connection) throw new NamluError('disconnected', 'Connect to Namlu first.');
      const { issuer, money: units = [] } = await discovery(), id = resolveSpace(space);
      const found = unit === undefined ? units[0] : units.find(one => one.name === unit);
      if (!found) throw new NamluError('no_money', unit === undefined ? 'This Namlu service has no money.' : `This Namlu service has no ${unit}.`);
      return { namlu: issuer, connection, space: id, money: found };
    };
    return pageMoney({ call: callWorker, whose, token: accessToken });
  }

  /**
   * The person's money in one connected Space, and what this page may spend of it.
   * @param {string} space @param {string} [unit] @returns {NamluMoney}
   */
  function money(space, unit) {
    const ku = purse(space, unit);
    // Whoever a hold is for, and whoever gave an allowance, may have to say so in Namlu's window too
    /** @param {Hold} found @returns {Hold} */
    const hold = found => ({
      ...found,
      settled: async options => hold(await found.settled(options)),
      refresh: async () => hold(await found.refresh()),
      capture: amount => decided('capture', space, async () => hold(await found.capture(amount))),
      release: () => decided('capture', space, async () => hold(await found.release())),
    });
    /** @param {Allowance} found @returns {Allowance} */
    const allowance = found => ({
      ...found,
      settled: async options => allowance(await found.settled(options)),
      refresh: async () => allowance(await found.refresh()),
      revoke: () => decided('allowance', space, async () => allowance(await found.revoke())),
    });
    /** @type {NamluMoney} */
    const asking = {
      ...ku,
      pay: request => decided('payment', space, () => ku.pay(request)),
      hold: request => decided('hold', space, async () => hold(await ku.hold(request))),
      findHold: async id => { const found = await ku.findHold(id); return found && hold(found); },
      holds: async filter => (await ku.holds(filter)).map(hold),
      allowances: async () => (await ku.allowances()).map(allowance),
      /** Asks the person to let this page spend by itself. The same terms are answered once; `again` asks anew, and looking doesn't. */
      offer: ({ again, ...terms }) => decided('allowance', space, () => ku.offer({ ...terms, again }), () => ku.offer(terms)),
    };
    return Object.freeze(asking);
  }

  /** @param {string} spaceKey @returns {Promise<{ pending?: NamluRules['pending'], approveUrl?: string }>} */
  async function pendingRules(spaceKey) {
    const { issuer } = await discovery();
    return (await api(`${issuer}/page/rules?space=${encodeURIComponent(resolveSpace(spaceKey))}`)).body;
  }

  /** @param {string | NamluSpaceRef | NamluSpace} space @returns {Promise<NamluRules>} */
  async function rules(space) {
    const key = typeof space === 'string' ? space : space.id;
    const found = await pendingRules(key);
    return {
      pending: found.pending ?? [],
      approveUrl: found.approveUrl,
      /** Call from a click: Namlu's screen for these rules. */
      open() {
        if (!found.approveUrl) return Promise.resolve({ status: 'approved', pending: [] });
        const popup = wantsRedirect() ? null : openBlank();
        const url = approvalAddress(found.approveUrl), id = approvalId(found.approveUrl);
        if (!popup) return redirectTo(url, { type: 'rules', id });
        return (async () => {
          try {
            const { params } = await inWindow(popup, url, isApproval(id));
            return { status: /** @type {URLSearchParams} */ (params).get('status'), pending: (await pendingRules(key)).pending ?? [] };
          } finally { popup.close?.(); }
        })();
      },
    };
  }

  // --- the page's life -----------------------------------------------------
  /** @type {[EventTarget | undefined, string, (event: Event) => void][]} */
  const listeners = [
    [p.window, 'online', () => { networkDown = false; emitStatus(); opened.nudge(); }],
    [p.window, 'offline', () => { opened.restart(); emitStatus(); }],
    [p.window, 'storage', changedElsewhere => {
      const event = /** @type {StorageEvent} */ (changedElsewhere);
      if (event.key !== storeKey && event.key !== null) return;
      const before = parseJson(event.oldValue)?.spaces, after = parseJson(event.newValue)?.spaces;
      // Another tab's routine refresh is not a change here.
      if (event.key === storeKey && JSON.stringify(before) === JSON.stringify(after)) return;
      changed();
    }],
    [p.document, 'visibilitychange', () => opened.visibilityChanged()],
  ];
  for (const [target, type, listener] of listeners) target?.addEventListener?.(type, listener);
  emitStatus();

  /** The outcome of a full-page redirect that just returned, else null. */
  /** @returns {Promise<NamluReturned | null>} */
  async function returned() {
    const pending = parseJson(p.session.getItem(PENDING_KEY));
    if (!pending || pending.service !== service) return null;
    const message = parseJson(p.session.getItem(RESULT_KEY));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    const params = callbackParams(message, found => pending.type === 'connect' ? found.get('state') === pending.state : found.get('approval') === pending.id);
    if (!params) return null;
    try {
      if (pending.type === 'connect') {
        const connected = await exchange(params, pending);
        // Off to Namlu once more, as soon as the page has its session
        if (pending.allow && options.session) {
          const { space = connected.spaces[0]?.id, unit, ...terms } = pending.allow;
          money(space, unit).offer(terms).catch(() => {});
        }
        return { type: 'connect', status: 'connected', ...connected };
      }
      if (pending.type === 'rules') return { type: 'rules', status: params.get('status') };
      return { type: pending.type, status: params.get('status'), space: pending.space, id: pending.command };
    } catch (error) {
      return { type: pending.type, status: 'failed', error: /** @type {NamluError} */ (error) };
    }
  }

  return Object.freeze({
    /** Await it at start-up: it completes a connection or approval that came back by redirect. */
    ready: returned(),
    connect,
    disconnect,
    get connected() { return Boolean(read()); },
    get spaces() { return spaces(); },
    get status() { return status(); },
    onStatus,
    /** By name or id: a session a live view can follow. */
    space: opened.space,
    /** `space` by name or id; `unit` by name, else the service's first. */
    money,
    rules,
    /** Stops streams and listeners; the connection is kept. */
    close() {
      opened.close();
      statusListeners.clear();
      popupAttempt?.cancel(new NamluError('closed'));
      for (const [target, type, listener] of listeners) target?.removeEventListener?.(type, listener);
    },
  });
}
