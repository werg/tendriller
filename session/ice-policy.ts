// The page's one ICE policy: the host's answer to `_tendril/peers/ice` (STUN, TURN credentials
// within the owner's media plan, whether the call SFU is available), cached until its credentials
// lapse. Every direct link a page opens takes its configuration from here: the peer mesh
// (`LogApplicationSession.open({ peers: { ice: policy.ice } })`), so the call room's media links
// too, and the call SFU's own connection. No other ICE configuration exists in Tendriller.

import type { Caught } from './log-primitives.ts';

/** The host's `peers/ice` answer, checked. */
export interface IceAnswer {
  readonly configuration: Readonly<{ iceServers: RTCIceServer[] }>;
  readonly turn: boolean;
  readonly sfuAvailable: boolean;
  readonly expiresAtMs: number;
  readonly mediaQuota: Record<string, unknown> | null;
}

export interface IcePolicyStatus {
  /** Fresh TURN credentials are in the configuration dials use. */
  readonly turn: boolean;
  /** The deployment has the call SFU and the owner's plan includes it. */
  readonly sfuAvailable: boolean;
  readonly expiresAtMs: number | null;
  readonly mediaQuota: Record<string, unknown> | null;
  /** Why the host's policy could not be fetched (dials then use STUN without TURN). */
  readonly error: { readonly code: 'ICE_POLICY_UNAVAILABLE'; readonly cause: string; readonly message: string } | null;
}

export interface IcePolicy {
  /** The configuration for the next dial (the mesh's `peers.ice`). */
  readonly ice: () => Promise<RTCConfiguration>;
  readonly refresh: () => Promise<RTCConfiguration>;
  readonly status: () => Readonly<IcePolicyStatus>;
  readonly onChange: (listener: (status: Readonly<IcePolicyStatus>) => void) => () => void;
}

export interface CreateIcePolicyOptions {
  readonly fetchIce?: () => Promise<unknown>;
  readonly now?: () => number;
  readonly refreshMarginMs?: number;
  readonly retryMs?: number;
}

/** Ask again this long before the answer's credentials lapse, so a dial never gets a stale one. */
export const ICE_REFRESH_MARGIN_MS = 5 * 60_000;
/** After a failed fetch, dials use the fallback this long before the host is asked again. */
export const ICE_RETRY_MS = 15_000;

const ICE_UNAVAILABLE = 'ICE_POLICY_UNAVAILABLE';

/** Whether an ICE server entry carries credentials (TURN): those lapse, STUN entries do not. */
const hasCredentials = (server: RTCIceServer): boolean =>
  server?.username !== undefined || server?.credential !== undefined;

/** Check the host's answer field by field: the result becomes an `RTCConfiguration`. */
export function parseIceAnswer(answer: unknown, _now: number = Date.now()): Readonly<IceAnswer> {
  const body = answer as Partial<Record<'iceServers' | 'expiresAtMs' | 'turnEnabled' | 'sfuAvailable' | 'mediaQuota', unknown>> | null | undefined;
  if (!body || typeof body !== 'object' || !Array.isArray(body.iceServers) || body.iceServers.length > 16)
    throw Object.assign(Error('The ICE policy answer has no ICE server list'), { code: 'ICE_POLICY_INVALID' });
  const iceServers = body.iceServers.map((server: Partial<Record<keyof RTCIceServer, unknown>> | null) => {
    const rawUrls: unknown[] = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    const urls = rawUrls.filter((url): url is string => typeof url === 'string' && /^(stun|stuns|turn|turns):/u.test(url));
    const firstUrl = urls[0];
    if (!rawUrls.length || rawUrls.length > 8 || urls.length !== rawUrls.length || firstUrl === undefined)
      throw Object.assign(Error('The ICE policy answer names an ICE server that is not STUN or TURN'), { code: 'ICE_POLICY_INVALID' });
    const entry: RTCIceServer = { urls: Array.isArray(server?.urls) ? [...urls] : firstUrl };
    if (typeof server?.username === 'string') entry.username = server.username;
    if (typeof server?.credential === 'string') entry.credential = server.credential;
    return entry;
  });
  if (typeof body.expiresAtMs !== 'number' || !Number.isSafeInteger(body.expiresAtMs))
    throw Object.assign(Error('The ICE policy answer has no expiresAtMs'), { code: 'ICE_POLICY_INVALID' });
  const expiresAtMs = body.expiresAtMs;
  return Object.freeze({
    configuration: Object.freeze({ iceServers }),
    turn: body.turnEnabled === true && iceServers.some(hasCredentials),
    sfuAvailable: body.sfuAvailable === true,
    expiresAtMs,
    mediaQuota: body.mediaQuota && typeof body.mediaQuota === 'object' ? (body.mediaQuota as Record<string, unknown>) : null,
  });
}

/**
 * The ICE policy of one page session. `fetchIce()` returns the host's `peers/ice` JSON.
 * - `ice()` is the mesh's `peers.ice`: the cached configuration, refreshed `ICE_REFRESH_MARGIN_MS`
 *   before the answer lapses; concurrent dials share one fetch.
 * - When the host cannot be asked, dials get the last answer's STUN servers without its TURN
 *   credentials (none at all before a first answer) and `status().error` says why, in words; the
 *   host is asked again after `ICE_RETRY_MS`.
 * - `status()` / `onChange(listener)`: `{ turn, sfuAvailable, expiresAtMs, error }`.
 * `fetchIce` is required.
 */
export function createIcePolicy({ fetchIce, now = Date.now, refreshMarginMs = ICE_REFRESH_MARGIN_MS, retryMs = ICE_RETRY_MS }: CreateIcePolicyOptions = {}): Readonly<IcePolicy> {
  if (typeof fetchIce !== 'function') throw TypeError('createIcePolicy needs fetchIce');
  const askHost = fetchIce;
  let answer: IceAnswer | null = null;
  let failure: IcePolicyStatus['error'] = null;
  let failedAtMs = -Infinity;
  let pending: Promise<RTCConfiguration> | null = null;
  const listeners = new Set<(status: Readonly<IcePolicyStatus>) => void>();

  const status = (): Readonly<IcePolicyStatus> => Object.freeze({
    turn: failure === null && answer !== null && answer.turn && now() < answer.expiresAtMs,
    sfuAvailable: failure === null && answer?.sfuAvailable === true,
    expiresAtMs: answer?.expiresAtMs ?? null,
    mediaQuota: answer?.mediaQuota ?? null,
    error: failure,
  });
  const emit = (): void => {
    const value = status();
    for (const listener of [...listeners]) { try { listener(value); } catch { /* Observers are isolated. */ } }
  };
  // Without the host's answer, links still gather host and STUN candidates; TURN needs fresh credentials
  const fallback = (): Readonly<RTCConfiguration> => Object.freeze({ iceServers: (answer?.configuration.iceServers ?? []).filter(server => !hasCredentials(server)) });
  const fresh = (): boolean => answer !== null && now() < answer.expiresAtMs - refreshMarginMs;

  function refresh(): Promise<RTCConfiguration> {
    return pending ??= (async () => {
      try {
        const next = parseIceAnswer(await askHost(), now());
        answer = next;
        failure = null;
      } catch (caught) {
        const error = caught as Caught;
        failedAtMs = now();
        failure = Object.freeze({
          code: ICE_UNAVAILABLE,
          cause: String(error?.code ?? error?.status ?? error?.name ?? 'fetch_failed').slice(0, 80),
          message: `The page host's ICE policy is unavailable (${String(error?.message ?? error).slice(0, 160)}): direct links use host and STUN candidates without TURN, so members behind strict networks fall back to the log service.`,
        });
      } finally {
        pending = null;
      }
      emit();
      return failure === null && answer ? answer.configuration : fallback();
    })();
  }

  async function ice(): Promise<RTCConfiguration> {
    if (answer && fresh()) return answer.configuration;
    if (failure !== null && now() - failedAtMs < retryMs) return fallback();
    return refresh();
  }

  return Object.freeze({
    ice,
    refresh,
    status,
    onChange(listener: (status: Readonly<IcePolicyStatus>) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
}

/** A page origin's `peers/ice` fetch (`base`: the page's API base, `doFetch`: the page's fetch). */
export function pageIceFetch(base: string | URL, doFetch: typeof fetch = fetch): () => Promise<unknown> {
  return async () => {
    const response = await doFetch(new URL('_tendril/peers/ice', base), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    if (!response.ok) throw Object.assign(Error(`the host answered ${response.status}`), { status: response.status, code: `http_${response.status}` });
    return response.json();
  };
}
