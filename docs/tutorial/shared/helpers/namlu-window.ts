/**
 * Namlu's window, to connect and to approve, or the whole page's way there and back. namlu.mjs loads this once it is
 * needed, or before a click that will need it, and hands over the connection. A page that only shows a Space never does.
 */

// Nothing is imported at runtime: what this shared with namlu.mjs would become a file of its own there, which every page then waits for.

import type {
  NamluAllow,
  NamluAllowance,
  NamluConnection,
  NamluGranted,
  NamluOptions,
  NamluPlatform,
  NamluReturned,
  NamluRules,
  NamluWindow,
} from './namlu-types.d.mts';
import type { NamluError as NamluErrorClass, parseJson as parseJsonFn } from './namlu-space.ts';
import type { Discovery } from './namlu.ts';
import type { Purses } from './namlu-purse.ts';

export type NamluError = NamluErrorClass;
export interface Attempt {
  verifier: string;
  state: string;
  allow?: NamluAllow;
}

/** The page's connection, as namlu.mjs keeps it. */
export interface Connection {
  NamluError: typeof NamluErrorClass;
  parseJson: typeof parseJsonFn;
  p: NamluPlatform;
  origin: string;
  service: string;
  options: NamluOptions<string>;
  read(): { connection?: string } | null;
  granted(): Record<string, NamluGranted>;
  discovery(sure?: boolean): Promise<Discovery>;
  api(url: string, request?: { method?: string; json?: unknown }): Promise<{ status: number; body: unknown }>;
  send(url: string, init: RequestInit): Promise<{ status: number; ok: boolean; body: unknown }>;
  tokenRequest(fields: Record<string, string>): Promise<{ status: number; ok: boolean; body: unknown }>;
  accessToken(rejected?: string): Promise<string>;
  failure(status: number, body: unknown): NamluError;
  openBlank(): NamluWindow | null;
  wantsRedirect(): boolean;
  early(): NamluWindow | null;
  connected(body: unknown): Promise<void>;
  homeSignedIn(record: { access_token: string; refresh_token: string; expires_at: number; sources: Record<string, NamluGranted> }): Promise<void>;
  disconnected(): Promise<void>;
  answered(error: NamluError | null): void;
  withMoney<T>(use: (money: Purses) => Promise<T>): Promise<T>;
}

export type Windows = ReturnType<typeof createWindows>;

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
const encodeBase64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
const randomToken = (): string => encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
const never = (): Promise<never> => new Promise<never>(() => {});

export function createWindows({
  NamluError,
  parseJson,
  p,
  origin,
  service,
  options,
  granted,
  discovery,
  api,
  send,
  tokenRequest,
  failure,
  openBlank,
  wantsRedirect,
  connected,
  homeSignedIn,
  disconnected,
  answered,
  withMoney,
}: Connection) {
  const callbackUrl = `${origin}${CALLBACK_PATH}`;
  let popupAttempt: { cancel(error: NamluError): void } | null = null;

  // --- windows -------------------------------------------------------------
  /** A full-page round trip through Namlu; this document is left, so the promise never settles. */
  function redirectTo(url: string, pending: Record<string, unknown>): Promise<never> {
    p.session.removeItem(RESULT_KEY);
    p.session.setItem(PENDING_KEY, JSON.stringify({ ...pending, service }));
    p.session.setItem(RETURN_KEY, p.location.href);
    p.location.assign(url);
    return never();
  }

  /** The callback parameters in a message or a stored result, when they are the ones expected. */
  function callbackParams(
    message: { type?: unknown; url?: unknown } | null | undefined,
    expected: (params: URLSearchParams) => boolean,
  ): URLSearchParams | null {
    if (message?.type !== 'namlu' || typeof message.url !== 'string') return null;
    let url: URL;
    try { url = new URL(message.url); } catch { return null; }
    if (url.origin !== origin || url.pathname !== CALLBACK_PATH) return null;
    return expected(url.searchParams) ? url.searchParams : null;
  }

  /**
   * Sends the window to Namlu and waits for its callback. `poll` may settle it from the API.
   * Returns `params` unless `poll` settled it.
   */
  function inWindow<P = never>(
    popup: NamluWindow,
    url: string,
    expected: (params: URLSearchParams) => boolean,
    poll?: () => Promise<P | null>,
    go: (url: string) => void = to => { popup.location.href = to; popup.focus?.(); },
  ): Promise<{ params?: URLSearchParams; polled?: P }> {
    popupAttempt?.cancel(new NamluError('superseded', 'Another Namlu window replaced this one.'));
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    return new Promise((resolve, reject) => {
      const channel = p.BroadcastChannel ? new p.BroadcastChannel(CHANNEL) : null;
      let closedAt = 0;
      let done = false;
      let polled = Date.now();
      const finish = <V>(settle: (value: V) => void, value: V) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        channel?.close();
        if (popupAttempt === attempt) popupAttempt = null;
        settle(value);
      };
      const attempt = { cancel: (error: NamluError) => { popup.close?.(); finish(reject, error); } };
      popupAttempt = attempt;
      if (channel) {
        channel.onmessage = event => {
          const params = callbackParams(event.data, expected);
          if (params) finish(resolve, { params });
        };
      }
      const timer = setInterval(async () => {
        if (popup.closed) {
          closedAt ||= Date.now();
          if (Date.now() - closedAt >= CLOSED_GRACE_MS) {
            finish(reject, new NamluError('window_closed', 'The Namlu window was closed.'));
          }
        } else if (poll && Date.now() - polled >= APPROVAL_POLL_MS) {
          polled = Date.now();
          const polledResult = await poll().catch(() => null);
          if (polledResult && !done) {
            popup.close?.();
            finish(resolve, { polled: polledResult });
          }
        }
      }, CLOSED_POLL_MS);
      go(url);
    });
  }

  // --- connecting ----------------------------------------------------------
  async function exchange(params: URLSearchParams, attempt: Attempt): Promise<void> {
    try {
      const answer = params.get('error');
      if (answer) throw new NamluError(answer, answer === 'access_denied' ? 'The connection was not allowed.' : 'Namlu refused the connection.');
      const response = await tokenRequest({
        grant_type: 'authorization_code',
        code: params.get('code') ?? '',
        redirect_uri: callbackUrl,
        code_verifier: attempt.verifier,
      });
      if (!response.ok) throw failure(response.status, response.body);
      await connected(response.body);
    } catch (error) {
      answered(error as NamluError);
      throw error;
    }
    answered(null);
  }

  /** `NamluConnection.connect`, in the window that the click opened; without one the whole page goes. */
  async function connect(
    popup: NamluWindow | null,
    request: { choose?: boolean; allow?: NamluAllow },
  ): Promise<{ allowance?: NamluAllowance }> {
    try {
      const { authorize } = await discovery(true);
      // `next.` keeps the window open after the callback
      const { allow } = request;
      const attempt = { verifier: randomToken(), state: `${popup && allow ? 'next.' : ''}${randomToken()}` };
      const challenge = encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))));
      const url = new URL(authorize);
      for (const [name, value] of Object.entries({
        response_type: 'code',
        client_id: origin,
        redirect_uri: callbackUrl,
        scope: 'namlu:page',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: attempt.state,
      })) {
        url.searchParams.set(name, value);
      }
      url.searchParams.set('sources', JSON.stringify(options.sources));
      if (request.choose) url.searchParams.set('prompt', 'select');
      if (!popup) return await redirectTo(url.toString(), { type: 'connect', ...attempt, allow });
      const { params } = await inWindow(popup, url.toString(), found => found.get('state') === attempt.state);
      await exchange(params as URLSearchParams, attempt);
      return allow ? { allowance: await withMoney(money => money.allowanceIn(popup, attempt.state, allow)) } : {};
    } catch (error) {
      popup?.close?.();
      throw error;
    }
  }

  async function disconnect(): Promise<void> {
    const { issuer } = await discovery();
    try {
      await api(`${issuer}/page`, { method: 'DELETE' });
    } catch (thrown) {
      const error = thrown as NamluError;
      // Still connected there: keep the credential so it can be tried again.
      if (error.status !== 401 && error.code !== 'disconnected') throw error;
    }
    await disconnected();
  }

  // --- approvals -----------------------------------------------------------
  const approvalId = (url: string): string | undefined => new URL(url).pathname.split('/').filter(Boolean).pop();
  const approvalAddress = (url: string): string => {
    const address = new URL(url);
    address.searchParams.set('return', callbackUrl);
    return address.toString();
  };
  const isApproval = (id: string | undefined) => (params: URLSearchParams): boolean => params.get('approval') === id;

  /** `space`: its id. */
  async function pendingRules(space: string): Promise<{ pending?: NamluRules['pending']; approveUrl?: string }> {
    const { issuer } = await discovery();
    return (await api(`${issuer}/page/rules?space=${encodeURIComponent(space)}`)).body as { pending?: NamluRules['pending']; approveUrl?: string };
  }

  async function rules(source: string): Promise<NamluRules> {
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
        const url = approvalAddress(found.approveUrl);
        const approval = approvalId(found.approveUrl);
        if (!popup) return redirectTo(url, { type: 'rules', id: approval });
        return (async () => {
          try {
            const { params } = await inWindow(popup, url, isApproval(approval));
            return { status: (params as URLSearchParams).get('status'), pending: (await pendingRules(id)).pending ?? [] };
          } finally {
            popup.close?.();
          }
        })();
      },
    };
  }

  type PendingRedirect =
    | { type: 'connect'; state: string; verifier: string; allow?: NamluAllow & { source?: string; unit?: string } }
    | { type: 'rules'; id?: string }
    | { type: 'payment' | 'hold' | 'capture' | 'allowance'; id?: string; source: string; command?: string };

  async function returned(): Promise<NamluReturned | null> {
    const pending = parseJson(p.session.getItem(PENDING_KEY)) as PendingRedirect;
    const message = parseJson(p.session.getItem(RESULT_KEY)) as { type?: unknown; url?: unknown } | null | undefined;
    for (const key of [RESULT_KEY, RETURN_KEY, PENDING_KEY]) p.session.removeItem(key);
    const params = callbackParams(message, found => pending.type === 'connect' ? found.get('state') === pending.state : found.get('approval') === pending.id);
    if (!params) return null;
    try {
      if (pending.type === 'connect') {
        await exchange(params, pending);
        // Off to Namlu once more, as soon as the page has its session
        if (pending.allow && options.session) {
          const { source = Object.keys(granted())[0], unit, ...terms } = pending.allow;
          if (source) withMoney(money => money.of(source, unit).offer(terms, null)).catch(() => {});
        }
        return { type: 'connect', status: 'connected' };
      }
      if (pending.type === 'rules') return { type: 'rules', status: params.get('status') };
      return { type: pending.type, status: params.get('status'), source: pending.source, id: pending.command };
    } catch (error) {
      return { type: pending.type, status: 'failed', error: error as NamluError };
    }
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  const asObject = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

  /**
   * Authenticate directly with Chronolog "Sign in with Home" (Named seat OR Keyless ZK Pseudonym).
   */
  const signInWithHome: NamluConnection['signInWithHome'] = async (request = {}) => {
    if (!p.online()) throw new NamluError('offline', 'This device is offline.');
    const sourceEntries = Object.entries(options.sources);
    const firstSpaceId = request.spaceId ?? sourceEntries.find(([, s]) => UUID_RE.test(s.space))?.[1].space;
    const place = firstSpaceId ? `space:${firstSpaceId}` : 'namlu:api';
    const postJson = (path: string, body: unknown, token?: string) => send(`${service}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const challengeRes = await postJson('/auth/home/challenge', {
      place,
      spaceId: firstSpaceId ?? null,
      allowNamed: request.preferredFacetKind !== 'zk_pseudonym',
      allowZkPseudonym: true,
    });
    const challengeBody = asObject(challengeRes.body);
    if (!challengeRes.ok || !challengeBody?.challenge) {
      throw failure(challengeRes.status, challengeRes.body);
    }
    const challenge = challengeBody.challenge as Record<string, unknown>;
    let assertion: Record<string, unknown>;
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

    const verifyRes = await postJson('/auth/home/verify', {
      challenge,
      assertion,
      spaceId: firstSpaceId ?? null,
    });
    const verifyBody = asObject(verifyRes.body);
    if (!verifyRes.ok || typeof verifyBody?.access_token !== 'string') {
      throw failure(verifyRes.status, verifyRes.body);
    }
    if (firstSpaceId && request.joinKey) {
      await postJson(`/spaces/${encodeURIComponent(firstSpaceId)}/enrollments`, {
        joinKey: request.joinKey,
        ...(request.displayLabel ? { displayLabel: request.displayLabel } : {}),
      }, verifyBody.access_token);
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
    await homeSignedIn({
      access_token: verifyBody.access_token,
      refresh_token: typeof verifyBody.refresh_token === 'string' ? verifyBody.refresh_token : '',
      expires_at: Date.now() + Number(verifyBody.expires_in || 300) * 1000,
      sources: grantedSources,
    });
    return {
      authMode: String(identity?.authMode ?? 'chronolog_zk_pseudonym'),
      subjectId: String(identity?.subjectId ?? ''),
      markHex: typeof identity?.markHex === 'string' ? identity.markHex : null,
    };
  };

  return {
    connect,
    signInWithHome,
    disconnect,
    rules,
    returned,
    inWindow,
    redirectTo,
    approvalId,
    approvalAddress,
    isApproval,
    close: () => popupAttempt?.cancel(new NamluError('closed')),
  };
}
