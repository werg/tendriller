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
 *   trips.live`select * from trips.bookings`.subscribe(rows => render(rows));
 *
 * Space data is online only: offline, calls reject with `code: 'offline'` and nothing is queued.
 */

const CALLBACK_PATH = '/_tendril/namlu/callback';
const CHANNEL = 'namlu';
/** sessionStorage: the callback's result, where to return to, and what a full-page redirect was for. */
const RESULT_KEY = 'namlu', RETURN_KEY = 'namlu:return', PENDING_KEY = 'namlu:pending';
const EXPIRY_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** The gateway pings every 20 seconds; a stream this quiet is dead. */
const STREAM_SILENCE_MS = 50_000;
const DEBOUNCE_MS = 80;
const CLOSED_POLL_MS = 400;
/**
 * `closed` is not a refusal by itself: a sign-in provider can sever the window from its opener, and a
 * closing window may be seen as closed before its message arrives. Only silence for this long is.
 */
const CLOSED_GRACE_MS = 5_000;
const APPROVAL_POLL_MS = 3_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STATEMENT = Symbol('namlu.statement');

export class NamluError extends Error {
  /**
   * @param {string} code @param {string} [message]
   * @param {{ status?: number, sqlstate?: string, payment?: { id: string, approveUrl: string } }} [details]
   */
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'NamluError';
    this.code = code;
    this.status = details.status;
    this.sqlstate = details.sqlstate;
    this.payment = details.payment;
  }
}

const encodeBase64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
const randomToken = () => encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
const never = () => new Promise(() => {});

function parseJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function parameter(value) {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return String(value);
  if (value && value[STATEMENT]) throw new TypeError('A statement cannot be used as a value; pass it to transaction()');
  return value;
}

/** A tagged template as one statement with `$1` parameters. Values are never part of the SQL text. */
export function statement(strings, ...values) {
  if (!Array.isArray(strings) || !('raw' in strings)) throw new TypeError('Use it as a tagged template: sql`select ${value}`');
  let text = strings[0];
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
  return Object.freeze({ sql: text, params: values.map(parameter), [STATEMENT]: true });
}

function rowsOf(result) {
  const rows = result?.rows ?? [];
  Object.defineProperty(rows, 'rowCount', { value: result?.rowCount ?? rows.length });
  return rows;
}

/** The browser facilities the client uses; tests replace them. */
function browserPlatform() {
  const g = /** @type {any} */ (globalThis);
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
 * @param {{ url: string, app?: string, redirect?: boolean, platform?: object }} options
 */
export function createNamlu(options) {
  if (!options?.url) throw new TypeError('createNamlu needs the Namlu service url');
  const service = new URL(options.url).origin;
  const p = /** @type {ReturnType<typeof browserPlatform>} */ ({ ...browserPlatform(), ...options.platform });
  const origin = p.location.origin;
  const callbackUrl = `${origin}${CALLBACK_PATH}`;
  const storeKey = `namlu:v1:${service}`, discoveryKey = `namlu:v1:discovery:${service}`;

  const statusListeners = new Set();
  const hubs = new Map();          // space id -> change stream and its live queries
  const waiting = new Set();       // live queries whose Space is not connected
  const handles = new Map();
  let discovered = null, refreshing = null, popupAttempt = null, networkDown = false, lastStatus = '';

  // --- storage -------------------------------------------------------------
  const read = () => {
    const record = parseJson(p.storage.getItem(storeKey));
    return record && typeof record.refresh_token === 'string' ? record : null;
  };
  const write = record => p.storage.setItem(storeKey, JSON.stringify(record));
  const forget = () => p.storage.removeItem(storeKey);

  // --- status --------------------------------------------------------------
  const spaces = () => (read()?.spaces ?? []).map(({ id, name }) => ({ id, name }));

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

  function status(key) {
    if (!read()) return 'disconnected';
    if (key !== undefined) { try { resolveSpace(key); } catch { return 'disconnected'; } }
    return !p.online() || networkDown ? 'offline' : 'online';
  }

  function emitStatus() {
    const signature = `${status()}|${spaces().map(space => space.id + space.name).join()}|${networkDown}`;
    if (signature === lastStatus) return;
    lastStatus = signature;
    for (const listener of [...statusListeners]) listener();
  }

  function onStatus(key, listener) {
    let previous = status(key);
    const check = () => { const next = status(key); if (next !== previous) { previous = next; listener(next); } };
    statusListeners.add(check);
    return () => statusListeners.delete(check);
  }

  /** The stored connection changed: here, or in another tab. */
  function changed() {
    for (const [id, hub] of hubs) {
      if (spaces().some(space => space.id === id)) { hub.restart(); continue; }
      hub.stop();
      hubs.delete(id);
      for (const query of hub.queries) { query.hub = null; activate(query); }
    }
    for (const query of [...waiting]) activate(query);
    emitStatus();
  }

  // --- HTTP ----------------------------------------------------------------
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

  function failure(status_, body) {
    const code = typeof body?.error === 'string' ? body.error : `http_${status_}`;
    return new NamluError(code, body?.message || `Namlu request failed: ${code}`, { status: status_, sqlstate: body?.code });
  }

  async function discovery() {
    if (discovered && Date.now() - discovered.at < 300_000) return discovered.value;
    let value;
    try {
      const response = await send(`${service}/.well-known/namlu.json`, {});
      if (!response.ok) throw failure(response.status, response.body);
      value = response.body;
      for (const name of ['issuer', 'gateway', 'authorize', 'token', 'approve']) {
        if (typeof value?.[name] !== 'string') throw new NamluError('bad_discovery', `${service} did not describe itself as a Namlu service.`);
      }
      p.storage.setItem(discoveryKey, JSON.stringify(value));
    } catch (error) {
      value = parseJson(p.storage.getItem(discoveryKey));
      if (!value) throw error;
    }
    discovered = { value, at: Date.now() };
    return value;
  }

  async function tokenRequest(fields) {
    const { token } = await discovery();
    return send(token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams({ client_id: origin, ...fields })) });
  }

  const tokenRecord = (body, previous) => {
    if (typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new NamluError('bad_token_response');
    return {
      ...previous,
      access_token: body.access_token, refresh_token: body.refresh_token,
      expires_at: Date.now() + Number(body.expires_in || 300) * 1000,
      spaces: Array.isArray(body.spaces) ? body.spaces : previous?.spaces ?? [],
    };
  };

  const usable = (record, rejected) => record.access_token !== rejected && record.expires_at - EXPIRY_MARGIN_MS > Date.now();

  /** One refresh at a time: across tabs with Web Locks; without them the service's grace period covers a race. */
  function locked(work) {
    return p.locks?.request ? p.locks.request(`namlu:${service}`, work) : work();
  }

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

  async function accessToken(rejected) {
    const record = read();
    if (!record) throw new NamluError('disconnected', 'Not connected to Namlu. Call namlu.connect() from a click.');
    if (usable(record, rejected)) return record.access_token;
    refreshing ??= refresh(rejected).finally(() => { refreshing = null; });
    const token = await refreshing;
    return token === rejected ? refresh(rejected) : token;
  }

  /** An authorised JSON request; a 401 refreshes and retries once. */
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

  async function query(spaceId, statements, readOnly) {
    const { gateway } = await discovery();
    const body = { statements: statements.map(({ sql, params }) => ({ sql, params })), ...(readOnly ? { readOnly: true } : {}) };
    return (await api(`${gateway}/spaces/${spaceId}/query`, { method: 'POST', json: body })).body;
  }

  // --- live queries --------------------------------------------------------
  const hidden = () => p.document?.visibilityState === 'hidden';

  function notify(liveQuery) {
    for (const { onRows, onError } of [...liveQuery.subscribers]) {
      try {
        if (liveQuery.error) onError?.(liveQuery.error);
        else onRows(liveQuery.rows);
      } catch (error) { setTimeout(() => { throw error; }); }
    }
  }

  function setError(liveQuery, error) {
    if (liveQuery.error?.code === error.code && liveQuery.error.message === error.message) return;
    liveQuery.error = error;
    notify(liveQuery);
  }

  async function runQuery(hub, liveQuery) {
    liveQuery.timer = null;
    if (liveQuery.running) { liveQuery.again = true; return; }
    liveQuery.running = true;
    do {
      liveQuery.again = false;
      try {
        const answer = await query(hub.id, [liveQuery.statement], true);
        liveQuery.tables = answer.tables ?? null;
        const rows = rowsOf(answer.results?.[0]);
        const json = JSON.stringify(rows);
        if (json !== liveQuery.json || liveQuery.error) {
          liveQuery.json = json;
          liveQuery.rows = rows;
          liveQuery.error = undefined;
          notify(liveQuery);
        }
      } catch (error) { setError(liveQuery, error); }
    } while (liveQuery.again && liveQuery.hub === hub);
    liveQuery.running = false;
  }

  function schedule(hub, liveQuery) {
    if (liveQuery.running) liveQuery.again = true;
    else liveQuery.timer ??= setTimeout(() => runQuery(hub, liveQuery), DEBOUNCE_MS);
  }

  /** One change stream per Space, shared by its live queries. */
  function createHub(id) {
    let generation = 0, controller = null, ready = false, wake = null, running = false;
    const queries = new Set();

    const onEvent = (event, data) => {
      if (event === 'ready') {
        ready = true;
        for (const liveQuery of queries) schedule(hub, liveQuery);
      } else if (event === 'changes') {
        const tables = parseJson(data)?.tables;
        for (const liveQuery of queries) {
          if (!liveQuery.tables || !Array.isArray(tables) || tables.some(table => liveQuery.tables.includes(table))) schedule(hub, liveQuery);
        }
      }
    };

    async function listen(current) {
      if (!p.online()) throw new NamluError('offline', 'This device is offline.');
      const { gateway } = await discovery();
      let token = await accessToken();
      controller = new AbortController();
      const open = () => p.fetch(`${gateway}/spaces/${id}/changes`, { headers: { authorization: `Bearer ${token}` }, credentials: 'omit', signal: controller.signal });
      let silence = setTimeout(() => controller.abort(), STREAM_SILENCE_MS);
      try {
        let response = await open();
        if (response.status === 401) {
          await response.body?.cancel();
          token = await accessToken(token);
          response = await open();
        }
        if (!response.ok) throw failure(response.status, parseJson(await response.text()));
        if (networkDown) { networkDown = false; emitStatus(); }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = '';
        while (current === generation) {
          const { done, value } = await reader.read();
          if (done) return;
          clearTimeout(silence);
          silence = setTimeout(() => controller.abort(), STREAM_SILENCE_MS);
          buffered += decoder.decode(value, { stream: true });
          const blocks = buffered.split(/\r?\n\r?\n/u);
          buffered = blocks.pop();
          for (const block of blocks) {
            let event = 'message', data = '';
            for (const line of block.split(/\r?\n/u)) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (current === generation) onEvent(event, data);
          }
        }
      } finally { clearTimeout(silence); }
    }

    async function loop(current) {
      let failures = 0;
      while (current === generation) {
        const started = Date.now();
        try {
          await listen(current);
        } catch (thrown) {
          if (current !== generation) return;
          const error = thrown instanceof NamluError ? thrown : new NamluError(p.online() ? 'stream_lost' : 'offline', 'The change stream was interrupted.');
          // A stream that was never ready leaves its queries stale: say so.
          if (!ready) for (const liveQuery of queries) setError(liveQuery, error);
          if (['disconnected', 'not_a_member', 'not_connected', 'unknown_space'].includes(error.code)) { running = false; return; }
        }
        if (current !== generation) return;
        // A healthy stream that ended (its token expired) comes straight back; failures back off.
        failures = ready && Date.now() - started > 5_000 ? 0 : failures + 1;
        ready = false;
        const delay = (failures ? Math.min(30_000, 500 * 2 ** failures) : 400) * (0.5 + Math.random() / 2);
        await new Promise(resolve => { const timer = setTimeout(resolve, delay); wake = () => { clearTimeout(timer); resolve(undefined); }; });
        wake = null;
      }
    }

    const hub = {
      id, queries,
      start() {
        if (running || !queries.size || hidden()) return;
        running = true;
        loop(++generation);
      },
      stop() {
        generation += 1;
        running = false;
        ready = false;
        controller?.abort();
        wake?.();
        for (const liveQuery of queries) { clearTimeout(liveQuery.timer); liveQuery.timer = null; }
      },
      restart() { hub.stop(); hub.start(); },
      /** Try again now, if it is waiting out a failure. */
      nudge() { if (!running) hub.start(); else wake?.(); },
      add(liveQuery) {
        queries.add(liveQuery);
        liveQuery.hub = hub;
        if (ready) schedule(hub, liveQuery);
        hub.start();
      },
      remove(liveQuery) {
        clearTimeout(liveQuery.timer);
        liveQuery.timer = null;
        queries.delete(liveQuery);
        liveQuery.hub = null;
        if (!queries.size) { hub.stop(); hubs.delete(id); }
      },
    };
    return hub;
  }

  function activate(liveQuery) {
    let id;
    try { id = resolveSpace(liveQuery.space); }
    catch (error) { waiting.add(liveQuery); setError(liveQuery, error); return; }
    waiting.delete(liveQuery);
    let hub = hubs.get(id);
    if (!hub) hubs.set(id, hub = createHub(id));
    hub.add(liveQuery);
  }

  function liveStatement(space, built) {
    const liveQuery = { space, statement: built, subscribers: new Set(), rows: undefined, error: undefined, json: undefined, tables: undefined, hub: null, timer: null, running: false, again: false };
    const state = target => Object.defineProperties(target, {
      rows: { get: () => liveQuery.rows, enumerable: true },
      error: { get: () => liveQuery.error, enumerable: true },
    });
    return state({
      subscribe(onRows, onError) {
        const subscriber = { onRows, onError };
        const first = !liveQuery.subscribers.size;
        liveQuery.subscribers.add(subscriber);
        if (liveQuery.rows !== undefined && !liveQuery.error) queueMicrotask(() => liveQuery.subscribers.has(subscriber) && onRows(liveQuery.rows));
        if (first) activate(liveQuery);
        const stop = () => {
          if (!liveQuery.subscribers.delete(subscriber) || liveQuery.subscribers.size) return;
          waiting.delete(liveQuery);
          liveQuery.hub?.remove(liveQuery);
          // Anything may change while nobody listens.
          liveQuery.json = undefined;
        };
        return state(stop);
      },
    });
  }

  // --- windows -------------------------------------------------------------
  const openBlank = () => {
    try { return p.open('', '_blank', 'popup,width=480,height=720') || null; } catch { return null; }
  };
  const wantsRedirect = () => options.redirect ?? p.prefersRedirect();

  /** A full-page round trip through Namlu; this document is left, so the promise never settles. */
  function redirectTo(url, pending) {
    p.session.removeItem(RESULT_KEY);
    p.session.setItem(PENDING_KEY, JSON.stringify({ ...pending, service }));
    p.session.setItem(RETURN_KEY, p.location.href);
    p.location.assign(url);
    return never();
  }

  /** The callback parameters in a message or a stored result, when they are the ones expected. */
  function callbackParams(message, expected) {
    if (message?.type !== 'namlu' || typeof message.url !== 'string') return null;
    let url;
    try { url = new URL(message.url); } catch { return null; }
    if (url.origin !== origin || url.pathname !== CALLBACK_PATH) return null;
    return expected(url.searchParams) ? url.searchParams : null;
  }

  /**
   * Sends the window to Namlu and waits for its callback. `poll` may settle it from the API.
   * @param {any} popup @param {string} url @param {(params: URLSearchParams) => boolean} expected
   * @param {() => Promise<unknown>} [poll]
   */
  function inWindow(popup, url, expected, poll) {
    popupAttempt?.cancel(new NamluError('superseded', 'Another Namlu window replaced this one.'));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    return new Promise((resolve, reject) => {
      const channel = p.BroadcastChannel ? new p.BroadcastChannel(CHANNEL) : null;
      let closedAt = 0, done = false, polled = Date.now();
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        channel?.close();
        if (popupAttempt === attempt) popupAttempt = null;
        settle(value);
      };
      const attempt = { cancel: error => { popup.close?.(); finish(reject, error); } };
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
      popup.location.href = url;
      popup.focus?.();
    });
  }

  // --- connecting ----------------------------------------------------------
  async function exchange(params, attempt) {
    if (params.get('error')) throw new NamluError(params.get('error'), params.get('error') === 'access_denied' ? 'The connection was not allowed.' : 'Namlu refused the connection.');
    const response = await tokenRequest({ grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: callbackUrl, code_verifier: attempt.verifier });
    if (!response.ok) throw failure(response.status, response.body);
    await locked(async () => write({ ...tokenRecord(response.body, null), ...(attempt.app ? { app: attempt.app } : {}) }));
    networkDown = false;
    changed();
    return { spaces: spaces() };
  }

  /**
   * Call from a click. Resolves once connected.
   * `choose` shows the Space picker even when the page is already connected.
   * @param {{ app?: string, spaces?: string[], choose?: boolean }} [request]
   */
  function connect(request = {}) {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const popup = wantsRedirect() ? null : openBlank();   // synchronous, while the click still counts
    return (async () => {
      try {
        const { authorize } = await discovery();
        const attempt = { verifier: randomToken(), state: randomToken(), app: request.app ?? options.app };
        const challenge = encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))));
        const url = new URL(authorize);
        for (const [name, value] of Object.entries({ response_type: 'code', client_id: origin, redirect_uri: callbackUrl, scope: 'namlu:page', code_challenge: challenge, code_challenge_method: 'S256', state: attempt.state })) url.searchParams.set(name, value);
        for (const space of request.spaces ?? []) url.searchParams.append('space', space);
        if (attempt.app) url.searchParams.set('app', attempt.app);
        if (request.choose) url.searchParams.set('prompt', 'select');
        if (!popup) return await redirectTo(url.toString(), { type: 'connect', ...attempt });
        const { params } = /** @type {any} */ (await inWindow(popup, url.toString(), found => found.get('state') === attempt.state));
        return await exchange(params, attempt);
      } catch (error) {
        popup?.close?.();
        throw error;
      }
    })();
  }

  async function disconnect() {
    if (!read()) return;
    const { issuer } = await discovery();
    try { await api(`${issuer}/page`, { method: 'DELETE' }); }
    catch (error) {
      // Still connected there: keep the credential so it can be tried again.
      if (error.status !== 401 && error.code !== 'disconnected') throw error;
    }
    await locked(async () => forget());
    changed();
  }

  // --- approvals -----------------------------------------------------------
  const approvalId = url => new URL(url).pathname.split('/').filter(Boolean).pop();
  const approvalAddress = url => {
    const address = new URL(url);
    address.searchParams.set('return', callbackUrl);
    return address.toString();
  };
  const isApproval = id => params => params.get('approval') === id;

  async function payment(id) {
    const { issuer } = await discovery();
    return (await api(`${issuer}/page/payments/${encodeURIComponent(id)}`)).body;
  }

  /**
   * @param {{ to: { space?: string, person?: string, account?: string }, amount: number, memo?: string,
   *   kind?: 'transfer' | 'tip', idempotencyKey?: string }} request
   */
  function pay(request) {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const redirect = wantsRedirect();
    const early = !redirect && p.strictPopups() ? openBlank() : null;
    return (async () => {
      let popup = early;
      try {
        const { issuer } = await discovery();
        const to = request.to?.space ? { space: resolveSpace(request.to.space), person: request.to.person } : request.to;
        const { body } = await api(`${issuer}/page/payments`, { method: 'POST', json: {
          to, amount: request.amount, kind: request.kind ?? 'transfer', ...(request.memo ? { memo: request.memo } : {}),
          idempotencyKey: request.idempotencyKey ?? randomToken(),
        } });
        if (body.status !== 'pending') return body;
        const url = approvalAddress(body.approveUrl), id = approvalId(body.approveUrl);
        if (!redirect) popup ??= openBlank();
        if (!popup) return await redirectTo(url, { type: 'payment', id, payment: body.id });
        const settled = async () => { const now = await payment(body.id); return now.status === 'pending' ? null : now; };
        try {
          const outcome = /** @type {any} */ (await inWindow(popup, url, isApproval(id), settled));
          if (outcome.polled) return outcome.polled;
        } catch (error) {
          if (error.code !== 'window_closed') throw error;
        }
        // The callback is only a hint.
        const final = await payment(body.id);
        if (final.status !== 'pending') return final;
        throw new NamluError('window_closed', 'The payment is still waiting for approval.', { payment: { id: body.id, approveUrl: body.approveUrl } });
      } finally { popup?.close?.(); }
    })();
  }

  async function pendingRules(spaceKey) {
    const { issuer } = await discovery();
    return (await api(`${issuer}/page/rules?space=${encodeURIComponent(resolveSpace(spaceKey))}`)).body;
  }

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
            const { params } = /** @type {any} */ (await inWindow(popup, url, isApproval(id)));
            return { status: params.get('status'), pending: (await pendingRules(key)).pending ?? [] };
          } finally { popup.close?.(); }
        })();
      },
    };
  }

  // --- Spaces --------------------------------------------------------------
  function space(key) {
    let handle = handles.get(key);
    if (handle) return handle;
    const run = async (statements, readOnly) => query(resolveSpace(key), statements, readOnly);
    const sql = async (strings, ...values) => rowsOf((await run([statement(strings, ...values)], false)).results?.[0]);
    const appName = () => options.app ?? read()?.app ?? '';
    const extras = {
      async set(collection, name, value) {
        await run([statement`insert into namlu.extras (app, collection, key, value)
          values (${appName()}, ${collection}, ${name}, ${JSON.stringify(value ?? null)}::text::jsonb)
          on conflict (nml_owner, app, collection, key) do update set value = excluded.value`], false);
      },
      /** Your own value; with `owner`, the one that person shared with you. */
      async get(collection, name, { owner } = {}) {
        const rows = await run([owner
          ? statement`select value from namlu.extras where app = ${appName()} and collection = ${collection} and key = ${name} and nml_owner = ${owner}`
          : statement`select value from namlu.extras where app = ${appName()} and collection = ${collection} and key = ${name} and nml_owner = namlu.owner_self()`], true);
        return rows.results[0].rows[0]?.value;
      },
      /** Yours and those shared with you. */
      async list(collection) {
        const answer = await run([statement`select key, value, nml_owner as owner, nml_owner = namlu.owner_self() as mine
          from namlu.extras where app = ${appName()} and collection = ${collection} order by key, nml_owner`], true);
        return answer.results[0].rows;
      },
      async remove(collection, name) {
        await run([statement`delete from namlu.extras where app = ${appName()} and collection = ${collection} and key = ${name} and nml_owner = namlu.owner_self()`], false);
      },
      /** Lets `person` (their id in this Space) read your entry, or with `edit` also change it. */
      async share(collection, name, person, { edit = false } = {}) {
        const answer = await run([statement`select namlu.grant_to(${person}::uuid, ${edit ? 'editor' : 'viewer'},
          jsonb_build_object('table', 'namlu.extras', 'pk', extra_id::text), ${JSON.stringify(edit ? { select: true, update: true } : { select: true })}::text::jsonb) as grant_id
          from namlu.extras where app = ${appName()} and collection = ${collection} and key = ${name} and nml_owner = namlu.owner_self()`], false);
        const grant = answer.results[0].rows[0]?.grant_id;
        if (!grant) throw new NamluError('not_found', 'You have no such entry to share.');
        return grant;
      },
    };
    handle = Object.freeze({
      get id() { return resolveSpace(key); },
      sql,
      stmt: statement,
      async transaction(statements) { return (await run(statements, false)).results.map(rowsOf); },
      live: (strings, ...values) => liveStatement(key, statement(strings, ...values)),
      get status() { return status(key); },
      onStatus: listener => onStatus(key, listener),
      extras: Object.freeze(extras),
    });
    handles.set(key, handle);
    return handle;
  }

  // --- the page's life -----------------------------------------------------
  const nudge = () => { for (const hub of hubs.values()) hub.nudge(); };
  const listeners = [
    [p.window, 'online', () => { networkDown = false; emitStatus(); nudge(); }],
    [p.window, 'offline', () => { for (const hub of hubs.values()) { hub.stop(); hub.start(); } emitStatus(); }],
    [p.window, 'storage', event => {
      if (event.key !== storeKey && event.key !== null) return;
      const before = parseJson(event.oldValue)?.spaces, after = parseJson(event.newValue)?.spaces;
      // Another tab's routine refresh is not a change here.
      if (event.key === storeKey && JSON.stringify(before) === JSON.stringify(after)) return;
      changed();
    }],
    // A hidden tab holds no stream; on return it reconnects, and `ready` re-runs every query.
    [p.document, 'visibilitychange', () => { for (const hub of hubs.values()) { if (hidden()) hub.stop(); else hub.start(); } }],
  ];
  for (const [target, type, listener] of listeners) target?.addEventListener?.(type, listener);
  emitStatus();

  /** The outcome of a full-page redirect that just returned, else null. */
  async function returned() {
    const pending = parseJson(p.session.getItem(PENDING_KEY));
    if (!pending || pending.service !== service) return null;
    const message = parseJson(p.session.getItem(RESULT_KEY));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    const params = callbackParams(message, found => pending.type === 'connect' ? found.get('state') === pending.state : found.get('approval') === pending.id);
    if (!params) return null;
    try {
      if (pending.type === 'connect') return { type: 'connect', status: 'connected', ...await exchange(params, pending) };
      if (pending.type === 'payment') return { type: 'payment', ...await payment(pending.payment) };
      return { type: 'rules', status: params.get('status') };
    } catch (error) {
      return { type: pending.type, status: 'failed', error };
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
    onStatus: listener => onStatus(undefined, listener),
    space,
    pay,
    payment,
    rules,
    /** Stops streams and listeners; the connection is kept. */
    close() {
      for (const hub of hubs.values()) hub.stop();
      hubs.clear();
      waiting.clear();
      statusListeners.clear();
      popupAttempt?.cancel(new NamluError('closed'));
      for (const [target, type, listener] of listeners) target?.removeEventListener?.(type, listener);
    },
  });
}
