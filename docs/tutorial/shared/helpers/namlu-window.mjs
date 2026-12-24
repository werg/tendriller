/**
 * Namlu's window, to connect and to approve, or the whole page's way there and back. namlu.mjs loads this once it is
 * needed, or before a click that will need it, and hands over the connection. A page that only shows a Space never does.
 */

// Nothing is imported: what this shared with namlu.mjs would become a file of its own there, which every page then waits for.

/** @typedef {import('./namlu-types.d.mts').NamluAllow} NamluAllow */
/** @typedef {import('./namlu-types.d.mts').NamluAllowance} NamluAllowance */
/** @typedef {import('./namlu-types.d.mts').NamluReturned} NamluReturned */
/** @typedef {import('./namlu-types.d.mts').NamluRules} NamluRules */
/** @typedef {import('./namlu-types.d.mts').NamluWindow} NamluWindow */
/** @typedef {import('./namlu-space.mjs').NamluError} NamluError */
/** @typedef {{ verifier: string, state: string, allow?: NamluAllow }} Attempt */
/**
 * The page's connection, as namlu.mjs keeps it.
 * @typedef {{
 *   NamluError: typeof import('./namlu-space.mjs').NamluError, parseJson: typeof import('./namlu-space.mjs').parseJson,
 *   p: import('./namlu-types.d.mts').NamluPlatform, origin: string, service: string, options: import('./namlu-types.d.mts').NamluOptions<string>,
 *   read(): { connection?: string } | null, granted(): Record<string, import('./namlu-types.d.mts').NamluGranted>,
 *   discovery(sure?: boolean): Promise<import('./namlu.mjs').Discovery>,
 *   api(url: string, request?: { method?: string, json?: unknown }): Promise<{ status: number, body: any }>,
 *   tokenRequest(fields: Record<string, string>): Promise<{ status: number, ok: boolean, body: any }>,
 *   accessToken(rejected?: string): Promise<string>, failure(status: number, body: any): NamluError,
 *   openBlank(): NamluWindow | null, wantsRedirect(): boolean, early(): NamluWindow | null,
 *   connected(body: any): Promise<void>, disconnected(): Promise<void>, answered(error: NamluError | null): void,
 *   withMoney<T>(use: (money: import('./namlu-purse.mjs').Purses) => Promise<T>): Promise<T>,
 * }} Connection
 */
/** @typedef {ReturnType<typeof createWindows>} Windows */

const CALLBACK_PATH = '/_tendril/namlu/callback';
const CHANNEL = 'namlu';
/** sessionStorage: the callback's result, where to return to, and what a full-page redirect was for. */
const RESULT_KEY = 'namlu', RETURN_KEY = 'namlu:return', PENDING_KEY = 'namlu:pending';
const CLOSED_POLL_MS = 400;
/**
 * `closed` is not a refusal by itself: a sign-in provider can sever the window from its opener, and a
 * closing window may be seen as closed before its message arrives. Only silence for this long is.
 */
const CLOSED_GRACE_MS = 5_000;
const APPROVAL_POLL_MS = 3_000;
const encodeBase64url = (/** @type {Uint8Array} */ bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
const randomToken = () => encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
const never = () => new Promise(() => {});

/** @param {Connection} connection */
export function createWindows({ NamluError, parseJson, p, origin, service, options, granted, discovery, api, tokenRequest, failure, openBlank, wantsRedirect, connected, disconnected, answered, withMoney }) {
  const callbackUrl = `${origin}${CALLBACK_PATH}`;
  /** @type {{ cancel(error: NamluError): void } | null} */
  let popupAttempt = null;

  // --- windows -------------------------------------------------------------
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
    try {
      const answer = params.get('error');
      if (answer) throw new NamluError(answer, answer === 'access_denied' ? 'The connection was not allowed.' : 'Namlu refused the connection.');
      const response = await tokenRequest({ grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: callbackUrl, code_verifier: attempt.verifier });
      if (!response.ok) throw failure(response.status, response.body);
      await connected(response.body);
    } catch (error) {
      answered(/** @type {NamluError} */ (error));
      throw error;
    }
    answered(null);
  }

  /**
   * `NamluConnection.connect`, in the window that the click opened; without one the whole page goes.
   * @param {NamluWindow | null} popup @param {{ choose?: boolean, allow?: NamluAllow }} request
   * @returns {Promise<{ allowance?: NamluAllowance }>}
   */
  async function connect(popup, request) {
    try {
      const { authorize } = await discovery(true);
      // `next.` keeps the window open after the callback
      const { allow } = request, attempt = { verifier: randomToken(), state: `${popup && allow ? 'next.' : ''}${randomToken()}` };
      const challenge = encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))));
      const url = new URL(authorize);
      for (const [name, value] of Object.entries({ response_type: 'code', client_id: origin, redirect_uri: callbackUrl, scope: 'namlu:page', code_challenge: challenge, code_challenge_method: 'S256', state: attempt.state })) url.searchParams.set(name, value);
      url.searchParams.set('sources', JSON.stringify(options.sources));
      if (request.choose) url.searchParams.set('prompt', 'select');
      if (!popup) return await redirectTo(url.toString(), { type: 'connect', ...attempt, allow });
      const { params } = await inWindow(popup, url.toString(), found => found.get('state') === attempt.state);
      await exchange(/** @type {URLSearchParams} */ (params), attempt);
      return allow ? { allowance: await withMoney(money => money.allowanceIn(popup, attempt.state, allow)) } : {};
    } catch (error) {
      popup?.close?.();
      throw error;
    }
  }

  async function disconnect() {
    const { issuer } = await discovery();
    try { await api(`${issuer}/page`, { method: 'DELETE' }); }
    catch (thrown) {
      const error = /** @type {NamluError} */ (thrown);
      // Still connected there: keep the credential so it can be tried again.
      if (error.status !== 401 && error.code !== 'disconnected') throw error;
    }
    await disconnected();
  }

  // --- approvals -----------------------------------------------------------
  const approvalId = (/** @type {string} */ url) => new URL(url).pathname.split('/').filter(Boolean).pop();
  const approvalAddress = (/** @type {string} */ url) => {
    const address = new URL(url);
    address.searchParams.set('return', callbackUrl);
    return address.toString();
  };
  const isApproval = (/** @type {string | undefined} */ id) => (/** @type {URLSearchParams} */ params) => params.get('approval') === id;

  /** @param {string} space Its id @returns {Promise<{ pending?: NamluRules['pending'], approveUrl?: string }>} */
  async function pendingRules(space) {
    const { issuer } = await discovery();
    return (await api(`${issuer}/page/rules?space=${encodeURIComponent(space)}`)).body;
  }

  /** @param {string} source @returns {Promise<NamluRules>} */
  async function rules(source) {
    const id = granted()[source]?.id;
    if (!id) throw new NamluError('not_connected', `This page was not allowed a Space for ${source}.`);
    const found = await pendingRules(id);
    return {
      pending: found.pending ?? [],
      approveUrl: found.approveUrl,
      /** Call from a click: Namlu's screen for these rules. */
      open() {
        if (!found.approveUrl) return Promise.resolve({ status: 'approved', pending: [] });
        const popup = wantsRedirect() ? null : openBlank();
        const url = approvalAddress(found.approveUrl), approval = approvalId(found.approveUrl);
        if (!popup) return redirectTo(url, { type: 'rules', id: approval });
        return (async () => {
          try {
            const { params } = await inWindow(popup, url, isApproval(approval));
            return { status: /** @type {URLSearchParams} */ (params).get('status'), pending: (await pendingRules(id)).pending ?? [] };
          } finally { popup.close?.(); }
        })();
      },
    };
  }

  /** @returns {Promise<NamluReturned | null>} */
  async function returned() {
    const pending = parseJson(p.session.getItem(PENDING_KEY));
    const message = parseJson(p.session.getItem(RESULT_KEY));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    const params = callbackParams(message, found => pending.type === 'connect' ? found.get('state') === pending.state : found.get('approval') === pending.id);
    if (!params) return null;
    try {
      if (pending.type === 'connect') {
        await exchange(params, pending);
        // Off to Namlu once more, as soon as the page has its session
        if (pending.allow && options.session) {
          const { source = Object.keys(granted())[0], unit, ...terms } = pending.allow;
          withMoney(money => money.of(source, unit).offer(terms, null)).catch(() => {});
        }
        return { type: 'connect', status: 'connected' };
      }
      if (pending.type === 'rules') return { type: 'rules', status: params.get('status') };
      return { type: pending.type, status: params.get('status'), source: pending.source, id: pending.command };
    } catch (error) {
      return { type: pending.type, status: 'failed', error: /** @type {NamluError} */ (error) };
    }
  }

  return {
    connect, disconnect, rules, returned, inWindow, redirectTo, approvalId, approvalAddress, isApproval,
    close: () => popupAttempt?.cancel(new NamluError('closed')),
  };
}
