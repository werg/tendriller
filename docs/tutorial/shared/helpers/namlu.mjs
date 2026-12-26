/**
 * Shared Postgres databases ("Spaces") on Namlu, from a page. The page is its own OAuth client
 * (authorization code with PKCE; its origin is the client id), the browser talks to Namlu and the
 * Space gateway directly, and the credential stays in this origin's storage: the page's host sees
 * neither. Namlu's `docs/pages-protocol.md` is the contract.
 *
 *   const { spaces: { club }, connection } = openSpaces({ url: 'https://namlu.example', sources: {
 *     club: { space: 'trips', rights: 'write', why: 'Who has booked what' } } });
 *   button.onclick = () => club.join();          // Namlu's window, for all of `sources` at once
 *   await club.sql`insert into trips.bookings (id, trip_id) values (${id}, ${trip})`;
 *   const live = createLiveView(club, view => view.sql`select * from trips.bookings`);
 *   live.subscribe(({ value }) => render(value));
 *
 *   const ku = connection.money('club');         // needs `session` in the options
 *   await ku.pay({ to: '@ben', amount: 40, id: orderId });
 *
 * Space data is online only: offline, calls reject with `code: 'offline'` and nothing is queued.
 */

import { NamluError, createSpaces, parseJson } from './namlu-space.mjs';

// Namlu's window is in namlu-window.mjs and money in namlu-purse.mjs. Each comes when it is used, or before a click that
// will use it, once what the page shows is drawn. A page that only shows a Space loads neither.

export { NamluError, statement } from './namlu-space.mjs';

/**
 * @template {string} [Name=string]
 * @typedef {import('./namlu-types.d.mts').NamluOptions<Name>} NamluOptions
 */
/** @typedef {import('./namlu-types.d.mts').NamluGranted} NamluGranted */
/** @typedef {import('./namlu-types.d.mts').NamluMoney} NamluMoney */
/** @typedef {import('./namlu-types.d.mts').NamluReturned} NamluReturned */
/** @typedef {import('./namlu-types.d.mts').NamluConnection} NamluConnection */
/** @typedef {import('./namlu-types.d.mts').NamluWindow} NamluWindow */
/** @typedef {import('./namlu-types.d.mts').NamluPlatform} NamluPlatform */

const EXPIRY_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** How long Namlu's addresses are taken as they are. */
const DISCOVERY_MS = 300_000;
const ADDRESSES = /** @type {const} */ (['issuer', 'gateway', 'authorize', 'token', 'approve']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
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
 * @typedef {{ access_token: string, refresh_token: string, expires_at: number, connection?: string, sources: Record<string, NamluGranted> }} TokenRecord
 */
/** @typedef {{ issuer: string, gateway: string, authorize: string, token: string, approve: string,
 *   money?: import('../vendor/namlu-money/page.js').MoneyLedger[] }} Discovery */

/**
 * A session for each Space the page names in `sources`, at once: before the person has allowed any, too.
 * All share one connection, its tokens and its windows.
 * @template {string} Name
 * @param {NamluOptions<Name>} options
 * @returns {{ spaces: Record<Name, import('./namlu-types.d.mts').NamluSpace>, connection: NamluConnection }}
 */
export function openSpaces(options) {
  if (!options?.url) throw new TypeError('openSpaces needs the address of Namlu');
  const service = new URL(options.url).origin;
  const p = /** @type {NamluPlatform} */ ({ ...browserPlatform(), ...options.platform });
  const origin = p.location.origin;
  const storeKey = `namlu:v1:${service}`, discoveryKey = `namlu:v1:discovery:${service}`;

  /** @type {{ value: Discovery, at: number } | null} */
  let discovered = null;
  /** @type {Promise<Discovery> | null} */
  let renewing = null;
  /** @type {Promise<string> | null} */
  let refreshing = null;
  /** Why the last visit to Namlu gave no connection. @type {NamluError | null} */
  let refused = null;
  let networkDown = false;

  // --- storage -------------------------------------------------------------
  /** @returns {TokenRecord | null} */
  const read = () => {
    const record = parseJson(p.storage.getItem(storeKey));
    return record && typeof record.refresh_token === 'string' && record.sources ? record : null;
  };
  const write = (/** @type {TokenRecord} */ record) => p.storage.setItem(storeKey, JSON.stringify(record));
  /** The connection is over: so are the keys the page's Worker had for it, and whatever they could still spend. */
  const forget = () => {
    const connection = read()?.connection;
    p.storage.removeItem(storeKey);
    if (connection && options.session) access.withMoney(found => found.forget(connection)).catch(() => {});
  };

  // --- status --------------------------------------------------------------
  /** The Spaces that the person chose, by the page's names. */
  const granted = () => read()?.sources ?? {};
  const reachable = () => p.online() && !networkDown;

  /** The stored connection changed: here, or in another tab. */
  const changed = () => { opened.connectionChanged(); expectClick(); };

  // --- HTTP ----------------------------------------------------------------
  /** @param {string} url @param {RequestInit} init */
  async function send(url, init, timeout = REQUEST_TIMEOUT_MS) {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await p.fetch(url, { ...init, credentials: 'omit', signal: controller.signal });
      const text = await response.text();
      if (networkDown) { networkDown = false; opened.statusChanged(); }
      return { status: response.status, ok: response.ok, body: parseJson(text) };
    } catch {
      if (controller.signal.aborted) throw new NamluError('timeout', 'Namlu did not answer in time. A write may or may not have happened.');
      networkDown = true;
      opened.statusChanged();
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
   * @param {{ access_token?: unknown, refresh_token?: unknown, expires_in?: unknown, connection?: unknown, sources?: unknown } | null | undefined} body
   * @returns {TokenRecord}
   */
  const tokenRecord = body => {
    if (typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new NamluError('bad_token_response');
    return {
      access_token: body.access_token, refresh_token: body.refresh_token,
      expires_at: Date.now() + Number(body.expires_in || 300) * 1000,
      connection: typeof body.connection === 'string' ? body.connection : undefined,
      sources: /** @type {Record<string, NamluGranted>} */ (body.sources ?? {}),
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
      const next = tokenRecord(response.body);
      if (unchanged) {
        write(next);
        // Somebody may have left a Space, or may only read there now
        if (JSON.stringify(next.sources) !== JSON.stringify(record.sources)) queueMicrotask(changed);
      }
      return next.access_token;
    });
  }

  /** @param {string} [rejected] */
  async function accessToken(rejected) {
    const record = read();
    if (!record) throw new NamluError('disconnected', 'Not connected to Namlu. Ask with join() from a click.');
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
  const opened = createSpaces(Object.keys(options.sources), {
    granted: name => granted()[name] ?? null,
    connected: () => Boolean(read()),
    refused: () => refused,
    async query(id, statements, readOnly) {
      const json = { statements: statements.map(({ sql, params, tag }) => ({ sql, params, tag })), ...(readOnly ? { readOnly: true } : {}) };
      const { body } = await addressed(({ gateway }) => api(`${gateway}/spaces/${id}/query`, { method: 'POST', json }), readOnly);
      if (options.session) purses.soon();
      return body;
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
      if (networkDown) { networkDown = false; opened.statusChanged(); }
      return response;
    },
    online: reachable,
    hidden: () => p.document?.visibilityState === 'hidden',
    /** `extras` stand under the app the page asked for. With one Space by its id, or any, there is none. */
    app(name) {
      const { space } = options.sources[/** @type {Name} */ (name)];
      if (space === '*' || UUID_RE.test(space)) throw new NamluError('no_app', `Extras belong to an app, and ${name} names none.`);
      return space;
    },
    join: connect,
    leave: disconnect,
    rules: async source => (await windows.load()).rules(source),
    closed: stop,
  });

  // --- the person ----------------------------------------------------------
  /** @returns {NamluWindow | null} */
  const openBlank = () => {
    try { return p.open('', '_blank', 'popup,width=480,height=720') || null; } catch { return null; }
  };
  const wantsRedirect = () => options.redirect ?? p.prefersRedirect();
  /** The window for a request that may need one, where only the click itself can open it. */
  const early = () => p.online() && !wantsRedirect() && p.strictPopups() ? openBlank() : null;

  /**
   * A part of this helper that comes when it is used. `soon` has it ready before somebody clicks, and in the way of
   * nothing: what is shown now is drawn first.
   * @template P
   * @param {() => Promise<P>} bring
   */
  function part(bring) {
    /** @type {Promise<P> | null} */
    let coming = null;
    const load = () => coming ??= bring().catch(() => {
      coming = null;
      throw new NamluError('offline', 'A part of this page could not be loaded.');
    });
    return { load, soon() { if (!coming) globalThis.requestAnimationFrame?.(() => setTimeout(() => { load().catch(() => {}); })); } };
  }

  /** What the parts need of this connection. @type {import('./namlu-window.mjs').Connection} */
  const access = {
    NamluError, parseJson, p, origin, service, options, read, granted, discovery, api, tokenRequest, accessToken, failure, openBlank, wantsRedirect, early,
    connected: body => locked(async () => write(tokenRecord(body))),
    async disconnected() { await locked(async () => forget()); changed(); },
    answered(error) {
      refused = error;
      if (error) { opened.statusChanged(); return; }
      networkDown = false;
      changed();
    },
    withMoney: async use => use(await purses.load()),
  };
  /** @type {import('./namlu-window.mjs').Windows | null} */
  let person = null;
  const windows = part(async () => person = (await import('./namlu-window.mjs')).createWindows(access));
  const purses = part(async () => {
    const [{ createPurses }, shown] = await Promise.all([import('./namlu-purse.mjs'), windows.load()]);
    return createPurses(access, shown);
  });
  /** Whoever has not allowed all of the page's Spaces is asked by a click. */
  const expectClick = () => { if (Object.keys(options.sources).some(name => !granted()[name])) windows.soon(); };

  /**
   * Call from a click: asks for all of `sources`, since the answer replaces what was allowed before.
   * `choose` shows the choice even when nothing new is asked. `allow` goes on to ask, in the same
   * window, to let this page spend by itself; whatever the person says, the page is connected.
   * @type {NamluConnection['connect']}
   */
  function connect(request = {}) {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const popup = wantsRedirect() ? null : openBlank();   // synchronous, while the click still counts
    if (request.allow) purses.load().catch(() => {});
    return windows.load().then(shown => shown.connect(popup, request), error => { popup?.close?.(); throw error; });
  }

  async function disconnect() { if (read()) await (await windows.load()).disconnect(); }

  /**
   * Authenticate directly with Chronolog "Sign in with Home" (Named seat OR Keyless ZK Pseudonym).
   * Fetches a `chronolog/home-signin/v1` challenge from Namlu, asks the user's Tendriller Home
   * (or headless `signChallenge` callback) to answer with a chosen Facet, and exchanges the verified
   * Chronolog proof for a Space/API access token — no centralized OAuth login or cookies.
   * @type {NamluConnection['signInWithHome']}
   */
  async function signInWithHome(request = {}) {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    const sourceEntries = Object.entries(options.sources);
    const firstSpaceId = request.spaceId ?? sourceEntries.find(([, s]) => UUID_RE.test(s.space))?.[1].space;
    const place = firstSpaceId ? `space:${firstSpaceId}` : 'namlu:api';
    const challengeRes = await send(`${service}/auth/home/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        place,
        spaceId: firstSpaceId ?? null,
        allowNamed: request.preferredFacetKind !== 'zk_pseudonym',
        allowZkPseudonym: true,
      }),
    });
    if (!challengeRes.ok || !challengeRes.body?.challenge) {
      throw failure(challengeRes.status, challengeRes.body);
    }
    const challenge = /** @type {Record<string, unknown>} */ (challengeRes.body.challenge);
    /** @type {Record<string, unknown>} */
    let assertion;
    if (typeof request.signChallenge === 'function') {
      assertion = await request.signChallenge(challenge);
    } else if (request.homeUrl) {
      const { requestHomeSignIn } = await import('./home-signin.mjs');
      const win = p.window;
      if (!win) throw new NamluError('no_window', 'Sign in with Home popup requires a browser window.');
      assertion = await requestHomeSignIn(/** @type {Window} */ (win), {
        homeUrl: request.homeUrl,
        challenge,
        preferredFacetKind: request.preferredFacetKind,
        displayLabel: request.displayLabel,
      }).ready;
    } else {
      throw new NamluError('home_required', 'Provide homeUrl or signChallenge for Sign in with Home.');
    }

    const verifyRes = await send(`${service}/auth/home/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge,
        assertion,
        spaceId: firstSpaceId ?? null,
      }),
    });
    if (!verifyRes.ok || typeof verifyRes.body?.access_token !== 'string') {
      throw failure(verifyRes.status, verifyRes.body);
    }
    if (firstSpaceId && request.joinKey) {
      await send(`${service}/spaces/${encodeURIComponent(firstSpaceId)}/enrollments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${verifyRes.body.access_token}` },
        body: JSON.stringify({ joinKey: request.joinKey, ...(request.displayLabel ? { displayLabel: request.displayLabel } : {}) }),
      });
    }
    /** @type {Record<string, NamluGranted>} */
    const grantedSources = {};
    for (const [name, src] of sourceEntries) {
      const id = UUID_RE.test(src.space) ? src.space : firstSpaceId;
      if (id) {
        grantedSources[name] = {
          id,
          name,
          rights: src.rights === 'write' && verifyRes.body?.identity?.caps?.write !== false ? 'write' : 'read',
        };
      }
    }
    await locked(async () => write({
      access_token: verifyRes.body.access_token,
      refresh_token: typeof verifyRes.body.refresh_token === 'string' ? verifyRes.body.refresh_token : '',
      expires_at: Date.now() + Number(verifyRes.body.expires_in || 300) * 1000,
      sources: grantedSources,
    }));
    refused = null;
    networkDown = false;
    changed();
    return {
      authMode: String(verifyRes.body.identity?.authMode ?? 'chronolog_zk_pseudonym'),
      subjectId: String(verifyRes.body.identity?.subjectId ?? ''),
      markHex: typeof verifyRes.body.identity?.markHex === 'string' ? verifyRes.body.identity.markHex : null,
    };
  }

  /**
   * The person's money in one of the Spaces, and what this page may spend of it.
   * @param {string} source The page's name for that Space @param {string} [unit] @returns {NamluMoney}
   */
  function money(source, unit) {
    /** @type {any} */
    let ku;
    purses.soon();
    const purse = async () => ku ??= (await purses.load()).of(source, unit);
    /** @type {Record<string, (...args: any[]) => unknown>} */
    const calls = {
      /** @param {() => void} listener */
      onChange(listener) {
        let stop = /** @type {(() => void) | null} */ (null), stopped = false;
        purse().then(found => { if (!stopped) stop = found.onChange(listener); }, () => {});
        return () => { stopped = true; stop?.(); };
      },
    };
    for (const name of ['info', 'balance', 'account', 'payment', 'findHold', 'holds', 'allow', 'allowances']) calls[name] = async (...args) => (await purse())[name](...args);
    // These may need Namlu's window, which some browsers open only in the click itself
    for (const name of ['pay', 'hold', 'offer']) {
      calls[name] = request => {
        const popup = early();
        return purse().then(found => found[name](request, popup), error => { popup?.close?.(); throw error; });
      };
    }
    return /** @type {NamluMoney} */ (/** @type {unknown} */ (Object.freeze(calls)));
  }

  // --- the page's life -----------------------------------------------------
  /** @type {[EventTarget | undefined, string, (event: Event) => void][]} */
  const listeners = [
    [p.window, 'online', () => { networkDown = false; opened.statusChanged(); opened.nudge(); }],
    [p.window, 'offline', () => { opened.restart(); opened.statusChanged(); }],
    [p.window, 'storage', changedElsewhere => {
      const event = /** @type {StorageEvent} */ (changedElsewhere);
      if (event.key !== storeKey && event.key !== null) return;
      const before = parseJson(event.oldValue)?.sources, after = parseJson(event.newValue)?.sources;
      // Another tab's routine refresh is not a change here.
      if (event.key === storeKey && JSON.stringify(before) === JSON.stringify(after)) return;
      changed();
    }],
    [p.document, 'visibilitychange', () => opened.visibilityChanged()],
  ];
  for (const [target, type, listener] of listeners) target?.addEventListener?.(type, listener);
  function stop() {
    person?.close();
    for (const [target, type, listener] of listeners) target?.removeEventListener?.(type, listener);
  }

  /** The outcome of a full-page redirect that just returned, else null. @type {Promise<NamluReturned | null>} */
  const ready = parseJson(p.session.getItem('namlu:pending'))?.service === service ? windows.load().then(shown => shown.returned()) : Promise.resolve(null);
  expectClick();

  return {
    spaces: /** @type {Record<Name, import('./namlu-types.d.mts').NamluSpace>} */ (opened.spaces),
    connection: Object.freeze({
      /** Await it at start-up: it completes a connection or approval that came back by redirect. */
      ready,
      connect,
      signInWithHome,
      disconnect,
      get connected() { return Boolean(read()); },
      /** `source`: the page's name for a Space; `unit` by name, else the service's first. */
      money,
      /** Closes all sessions; the page stays connected. */
      close: opened.close,
    }),
  };
}
