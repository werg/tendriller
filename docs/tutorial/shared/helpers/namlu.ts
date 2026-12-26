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

import { NamluError, createSpaces, parseJson } from './namlu-space.ts';
import type { QueryAnswer } from './namlu-space.ts';
import type { MoneyLedger } from '../vendor/namlu-money/page.js';
import type {
  NamluConnection,
  NamluGranted,
  NamluMoney,
  NamluOptions,
  NamluPlatform,
  NamluReturned,
  NamluSpace,
  NamluWindow,
} from './namlu-types.d.mts';
import type { Connection, Windows } from './namlu-window.ts';
import type { Purse } from './namlu-purse.ts';

// Namlu's window is in namlu-window.mjs and money in namlu-purse.mjs. Each comes when it is used, or before a click that
// will use it, once what the page shows is drawn. A page that only shows a Space loads neither.

export { NamluError, statement } from './namlu-space.ts';
export type { NamluOptions, NamluGranted, NamluMoney, NamluReturned, NamluConnection, NamluWindow, NamluPlatform };

const EXPIRY_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** How long Namlu's addresses are taken as they are. */
const DISCOVERY_MS = 300_000;
const ADDRESSES = ['issuer', 'gateway', 'authorize', 'token', 'approve'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

/** The browser facilities the client uses; tests replace them. */
function browserPlatform(): NamluPlatform {
  const g = globalThis as typeof globalThis & {
    navigator?: Navigator & { userAgentData?: { mobile?: boolean } };
    matchMedia?: typeof window.matchMedia;
    localStorage: Storage;
    sessionStorage: Storage;
    location: Location;
    open: typeof window.open;
    BroadcastChannel?: typeof BroadcastChannel;
    window?: Window;
    document?: Document;
  };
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

/** What this origin stores about its connection. */
export interface TokenRecord {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  connection?: string;
  sources: Record<string, NamluGranted>;
}

export interface Discovery {
  issuer: string;
  gateway: string;
  authorize: string;
  token: string;
  approve: string;
  money?: MoneyLedger[];
}

/**
 * A session for each Space the page names in `sources`, at once: before the person has allowed any, too.
 * All share one connection, its tokens and its windows.
 */
export function openSpaces<Name extends string>(
  options: NamluOptions<Name>,
): { spaces: Record<Name, NamluSpace>; connection: NamluConnection } {
  if (!options?.url) throw new TypeError('openSpaces needs the address of Namlu');
  const service = new URL(options.url).origin;
  const p: NamluPlatform = { ...browserPlatform(), ...options.platform };
  const origin = p.location.origin;
  const storeKey = `namlu:v1:${service}`, discoveryKey = `namlu:v1:discovery:${service}`;

  let discovered: { value: Discovery; at: number } | null = null;
  let renewing: Promise<Discovery> | null = null;
  let refreshing: Promise<string> | null = null;
  /** Why the last visit to Namlu gave no connection. */
  let refused: NamluError | null = null;
  let networkDown = false;

  // --- storage -------------------------------------------------------------
  const read = (): TokenRecord | null => {
    const record = asObject(parseJson(p.storage.getItem(storeKey)));
    return record && typeof record.refresh_token === 'string' && record.sources ? record as unknown as TokenRecord : null;
  };
  const write = (record: TokenRecord): void => p.storage.setItem(storeKey, JSON.stringify(record));
  /** The connection is over: so are the keys the page's Worker had for it, and whatever they could still spend. */
  const forget = (): void => {
    const connection = read()?.connection;
    p.storage.removeItem(storeKey);
    if (connection && options.session) access.withMoney(found => found.forget(connection)).catch(() => {});
  };

  // --- status --------------------------------------------------------------
  /** The Spaces that the person chose, by the page's names. */
  const granted = (): Record<string, NamluGranted> => read()?.sources ?? {};
  const reachable = (): boolean => p.online() && !networkDown;

  /** The stored connection changed: here, or in another tab. */
  const changed = (): void => { opened.connectionChanged(); expectClick(); };

  // --- HTTP ----------------------------------------------------------------
  async function send(
    url: string,
    init: RequestInit,
    timeout = REQUEST_TIMEOUT_MS,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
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

  function failure(status_: number, body: unknown): NamluError {
    const obj = asObject(body);
    const code = typeof obj?.error === 'string' ? obj.error : `http_${status_}`;
    const message = typeof obj?.message === 'string' && obj.message ? obj.message : `Namlu request failed: ${code}`;
    const sqlstate = typeof obj?.code === 'string' ? obj.code : undefined;
    return new NamluError(code, message, { status: status_, sqlstate });
  }

  /** The addresses an earlier visit kept. */
  const kept = (): Discovery | null => {
    const value = asObject(parseJson(p.storage.getItem(discoveryKey)));
    return value && ADDRESSES.every(name => typeof value[name] === 'string') ? value as unknown as Discovery : null;
  };

  function renew(): Promise<Discovery> {
    return renewing ??= (async () => {
      const response = await send(`${service}/.well-known/namlu.json`, {});
      if (!response.ok) throw failure(response.status, response.body);
      const value = asObject(response.body);
      if (!value || !ADDRESSES.every(name => typeof value[name] === 'string')) {
        throw new NamluError('bad_discovery', `${service} did not describe itself as a Namlu service.`);
      }
      const typed = value as unknown as Discovery;
      p.storage.setItem(discoveryKey, JSON.stringify(typed));
      discovered = { value: typed, at: Date.now() };
      return typed;
    })().finally(() => { renewing = null; });
  }

  /** Where Namlu is. What an earlier visit kept serves at once and is renewed beside it; `sure` waits for that. */
  async function discovery(sure = false): Promise<Discovery> {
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
   */
  async function addressed<T>(use: (addresses: Discovery) => Promise<T>, repeatable: boolean): Promise<T> {
    const known = await discovery();
    try { return await use(known); }
    catch (error) {
      const { code = '' } = error as { code?: string };
      if (!/^http_/u.test(code) && !(repeatable && ['offline', 'timeout'].includes(code))) throw error;
      const now = await discovery(true);
      if (ADDRESSES.every(name => now[name] === known[name])) throw error;
      return use(now);
    }
  }

  function tokenRequest(fields: Record<string, string>) {
    return addressed(async ({ token }) => {
      const response = await send(token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: String(new URLSearchParams({ client_id: origin, ...fields })),
      });
      if (!response.ok && typeof asObject(response.body)?.error !== 'string') throw failure(response.status, response.body);
      return response;
    }, true);
  }

  const tokenRecord = (body: unknown): TokenRecord => {
    const obj = asObject(body);
    if (typeof obj?.access_token !== 'string' || typeof obj.refresh_token !== 'string') throw new NamluError('bad_token_response');
    return {
      access_token: obj.access_token,
      refresh_token: obj.refresh_token,
      expires_at: Date.now() + Number(obj.expires_in || 300) * 1000,
      connection: typeof obj.connection === 'string' ? obj.connection : undefined,
      sources: (obj.sources ?? {}) as Record<string, NamluGranted>,
    };
  };

  const usable = (record: TokenRecord, rejected: string | undefined): boolean =>
    record.access_token !== rejected && record.expires_at - EXPIRY_MARGIN_MS > Date.now();

  /** One refresh at a time: across tabs with Web Locks; without them the service's grace period covers a race. */
  function locked<T>(work: () => Promise<T>): Promise<T> {
    return p.locks?.request ? p.locks.request(`namlu:${service}`, work) : work();
  }

  async function refresh(rejected?: string): Promise<string> {
    return locked(async () => {
      const record = read();
      if (!record) throw new NamluError('disconnected', 'Not connected to Namlu.');
      if (usable(record, rejected)) return record.access_token;
      const response = await tokenRequest({ grant_type: 'refresh_token', refresh_token: record.refresh_token });
      // Without a lock another tab may have rotated or disconnected meanwhile: its record wins.
      const current = read();
      const unchanged = current?.refresh_token === record.refresh_token;
      if (!response.ok) {
        if (asObject(response.body)?.error !== 'invalid_grant') throw failure(response.status, response.body);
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

  async function accessToken(rejected?: string): Promise<string> {
    const record = read();
    if (!record) throw new NamluError('disconnected', 'Not connected to Namlu. Ask with join() from a click.');
    if (usable(record, rejected)) return record.access_token;
    refreshing ??= refresh(rejected).finally(() => { refreshing = null; });
    const token = await refreshing;
    return token === rejected ? refresh(rejected) : token;
  }

  /** An authorised JSON request; a 401 refreshes and retries once. */
  async function api(
    url: string,
    { method = 'GET', json = undefined }: { method?: string; json?: unknown } = {},
  ): Promise<{ status: number; body: unknown }> {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    let token = await accessToken();
    const attempt = () => send(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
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
      return body as QueryAnswer;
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
      const { space } = options.sources[name as Name];
      if (space === '*' || UUID_RE.test(space)) throw new NamluError('no_app', `Extras belong to an app, and ${name} names none.`);
      return space;
    },
    join: request => connect(request),
    leave: disconnect,
    rules: async source => (await windows.load()).rules(source),
    closed: stop,
  });

  // --- the person ----------------------------------------------------------
  const openBlank = (): NamluWindow | null => {
    try { return p.open('', '_blank', 'popup,width=480,height=720') || null; } catch { return null; }
  };
  const wantsRedirect = (): boolean => options.redirect ?? p.prefersRedirect();
  /** The window for a request that may need one, where only the click itself can open it. */
  const early = (): NamluWindow | null => p.online() && !wantsRedirect() && p.strictPopups() ? openBlank() : null;

  /**
   * A part of this helper that comes when it is used. `soon` has it ready before somebody clicks, and in the way of
   * nothing: what is shown now is drawn first.
   */
  function part<P>(bring: () => Promise<P>) {
    let coming: Promise<P> | null = null;
    const load = (): Promise<P> => coming ??= bring().catch(() => {
      coming = null;
      throw new NamluError('offline', 'A part of this page could not be loaded.');
    });
    return {
      load,
      soon(): void {
        if (!coming) globalThis.requestAnimationFrame?.(() => setTimeout(() => { load().catch(() => {}); }));
      },
    };
  }

  /** What the parts need of this connection. */
  const access: Connection = {
    NamluError,
    parseJson,
    p,
    origin,
    service,
    options,
    read,
    granted,
    discovery,
    api,
    tokenRequest,
    accessToken,
    failure,
    openBlank,
    wantsRedirect,
    early,
    connected: (body: unknown) => locked(async () => write(tokenRecord(body))),
    async disconnected() { await locked(async () => forget()); changed(); },
    answered(error) {
      refused = error;
      if (error) { opened.statusChanged(); return; }
      networkDown = false;
      changed();
    },
    withMoney: async use => use(await purses.load()),
  };
  let person: Windows | null = null;
  const windows = part(async () => person = (await import('./namlu-window.ts')).createWindows(access));
  const purses = part(async () => {
    const [{ createPurses }, shown] = await Promise.all([import('./namlu-purse.ts'), windows.load()]);
    return createPurses(access, shown);
  });
  /** Whoever has not allowed all of the page's Spaces is asked by a click. */
  const expectClick = (): void => {
    if (Object.keys(options.sources).some(name => !granted()[name])) windows.soon();
  };

  /**
   * Call from a click: asks for all of `sources`, since the answer replaces what was allowed before.
   * `choose` shows the choice even when nothing new is asked. `allow` goes on to ask, in the same
   * window, to let this page spend by itself; whatever the person says, the page is connected.
   */
  const connect: NamluConnection['connect'] = (request = {}) => {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const popup = wantsRedirect() ? null : openBlank();   // synchronous, while the click still counts
    if (request.allow) purses.load().catch(() => {});
    return windows.load().then(shown => shown.connect(popup, request), error => { popup?.close?.(); throw error; });
  };

  async function disconnect(): Promise<void> {
    if (read()) await (await windows.load()).disconnect();
  }

  /**
   * Authenticate directly with Chronolog "Sign in with Home" (Named seat OR Keyless ZK Pseudonym).
   * Fetches a `chronolog/home-signin/v1` challenge from Namlu, asks the user's Tendriller Home
   * (or headless `signChallenge` callback) to answer with a chosen Facet, and exchanges the verified
   * Chronolog proof for a Space/API access token — no centralized OAuth login or cookies.
   */
  const signInWithHome: NamluConnection['signInWithHome'] = async (request = {}) => {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    const sourceEntries = Object.entries(options.sources) as [string, NamluOptions<Name>['sources'][Name]][];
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
    const challengeBody = asObject(challengeRes.body);
    if (!challengeRes.ok || !challengeBody?.challenge) {
      throw failure(challengeRes.status, challengeRes.body);
    }
    const challenge = challengeBody.challenge as JsonObject;
    let assertion: JsonObject;
    if (typeof request.signChallenge === 'function') {
      assertion = await request.signChallenge(challenge);
    } else if (request.homeUrl) {
      const { requestHomeSignIn } = await import('./home-signin.ts');
      const win = p.window;
      if (!win) throw new NamluError('no_window', 'Sign in with Home popup requires a browser window.');
      assertion = await requestHomeSignIn(win as Window, {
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
    const verifyBody = asObject(verifyRes.body);
    if (!verifyRes.ok || typeof verifyBody?.access_token !== 'string') {
      throw failure(verifyRes.status, verifyRes.body);
    }
    if (firstSpaceId && request.joinKey) {
      await send(`${service}/spaces/${encodeURIComponent(firstSpaceId)}/enrollments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${verifyBody.access_token}` },
        body: JSON.stringify({ joinKey: request.joinKey, ...(request.displayLabel ? { displayLabel: request.displayLabel } : {}) }),
      });
    }
    const identity = asObject(verifyBody.identity);
    const caps = asObject(identity?.caps);
    const grantedSources: Record<string, NamluGranted> = {};
    for (const [name, src] of sourceEntries) {
      const id = UUID_RE.test(src.space) ? src.space : firstSpaceId;
      if (id) {
        grantedSources[name] = {
          id,
          name,
          rights: src.rights === 'write' && caps?.write !== false ? 'write' : 'read',
        };
      }
    }
    await locked(async () => write({
      access_token: verifyBody.access_token as string,
      refresh_token: typeof verifyBody.refresh_token === 'string' ? verifyBody.refresh_token : '',
      expires_at: Date.now() + Number(verifyBody.expires_in || 300) * 1000,
      sources: grantedSources,
    }));
    refused = null;
    networkDown = false;
    changed();
    return {
      authMode: String(identity?.authMode ?? 'chronolog_zk_pseudonym'),
      subjectId: String(identity?.subjectId ?? ''),
      markHex: typeof identity?.markHex === 'string' ? identity.markHex : null,
    };
  };

  /**
   * The person's money in one of the Spaces, and what this page may spend of it.
   * `source`: the page's name for that Space.
   */
  function money(source: string, unit?: string): NamluMoney {
    let ku: Purse | undefined;
    purses.soon();
    const purse = async (): Promise<Purse> => ku ??= (await purses.load()).of(source, unit);
    const calls: NamluMoney = Object.freeze<NamluMoney>({
      info: async () => (await purse()).info(),
      balance: async () => (await purse()).balance(),
      account: async party => (await purse()).account(party),
      payment: async id => (await purse()).payment(id),
      findHold: async id => (await purse()).findHold(id),
      holds: async filter => (await purse()).holds(filter),
      allow: async p => (await purse()).allow(p),
      allowances: async () => (await purse()).allowances(),
      // These may need Namlu's window, which some browsers open only in the click itself
      pay: request => {
        const popup = early();
        return purse().then(found => found.pay(request, popup), error => { popup?.close?.(); throw error; });
      },
      hold: request => {
        const popup = early();
        return purse().then(found => found.hold(request, popup), error => { popup?.close?.(); throw error; });
      },
      offer: request => {
        const popup = early();
        return purse().then(found => found.offer(request, popup), error => { popup?.close?.(); throw error; });
      },
      onChange(listener) {
        let stop: (() => void) | null = null;
        let stopped = false;
        purse().then(found => { if (!stopped) stop = found.onChange(listener); }, () => {});
        return () => { stopped = true; stop?.(); };
      },
    });
    return calls;
  }

  // --- the page's life -----------------------------------------------------
  const listeners: [EventTarget | undefined, string, (event: Event) => void][] = [
    [p.window, 'online', () => { networkDown = false; opened.statusChanged(); opened.nudge(); }],
    [p.window, 'offline', () => { opened.restart(); opened.statusChanged(); }],
    [p.window, 'storage', changedElsewhere => {
      const event = changedElsewhere as StorageEvent;
      if (event.key !== storeKey && event.key !== null) return;
      const before = asObject(parseJson(event.oldValue))?.sources;
      const after = asObject(parseJson(event.newValue))?.sources;
      // Another tab's routine refresh is not a change here.
      if (event.key === storeKey && JSON.stringify(before) === JSON.stringify(after)) return;
      changed();
    }],
    [p.document, 'visibilitychange', () => opened.visibilityChanged()],
  ];
  for (const [target, type, listener] of listeners) target?.addEventListener?.(type, listener);
  function stop(): void {
    person?.close();
    for (const [target, type, listener] of listeners) target?.removeEventListener?.(type, listener);
  }

  /** The outcome of a full-page redirect that just returned, else null. */
  const ready: Promise<NamluReturned | null> = asObject(parseJson(p.session.getItem('namlu:pending')))?.service === service
    ? windows.load().then(shown => shown.returned())
    : Promise.resolve(null);
  expectClick();

  return {
    spaces: opened.spaces as Record<Name, NamluSpace>,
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
