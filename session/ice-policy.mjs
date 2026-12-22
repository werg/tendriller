// The page's one ICE policy: the host's answer to `_tendril/peers/ice` (STUN, TURN credentials
// within the owner's media plan, whether the call SFU is available), cached until its credentials
// lapse. Every direct link a page opens takes its configuration from here: the peer mesh
// (`LogApplicationSession.open({ peers: { ice: policy.ice } })`), so the call room's media links
// too, and the call SFU's own connection. No other ICE configuration exists in Tendriller.

/**
 * The host's `peers/ice` answer, checked.
 * @typedef {object} IceAnswer
 * @property {Readonly<{ iceServers: RTCIceServer[] }>} configuration
 * @property {boolean} turn
 * @property {boolean} sfuAvailable
 * @property {number} expiresAtMs
 * @property {Record<string, unknown> | null} mediaQuota
 */
/**
 * @typedef {object} IcePolicyStatus
 * @property {boolean} turn Fresh TURN credentials are in the configuration dials use.
 * @property {boolean} sfuAvailable The deployment has the call SFU and the owner's plan includes it.
 * @property {number | null} expiresAtMs
 * @property {Record<string, unknown> | null} mediaQuota
 * @property {{ readonly code: 'ICE_POLICY_UNAVAILABLE', readonly cause: string, readonly message: string } | null} error
 *   Why the host's policy could not be fetched (dials then use STUN without TURN).
 */
/**
 * @typedef {object} IcePolicy
 * @property {() => Promise<RTCConfiguration>} ice The configuration for the next dial (the mesh's `peers.ice`).
 * @property {() => Promise<RTCConfiguration>} refresh
 * @property {() => Readonly<IcePolicyStatus>} status
 * @property {(listener: (status: Readonly<IcePolicyStatus>) => void) => () => void} onChange
 */

/** Ask again this long before the answer's credentials lapse, so a dial never gets a stale one. */
export const ICE_REFRESH_MARGIN_MS = 5 * 60_000;
/** After a failed fetch, dials use the fallback this long before the host is asked again. */
export const ICE_RETRY_MS = 15_000;

const ICE_UNAVAILABLE = 'ICE_POLICY_UNAVAILABLE';

/**
 * Whether an ICE server entry carries credentials (TURN): those lapse, STUN entries do not.
 * @param {RTCIceServer} server
 */
const hasCredentials = server => server?.username !== undefined || server?.credential !== undefined;

/**
 * Check the host's answer field by field: the result becomes an `RTCConfiguration`.
 * @param {unknown} answer
 * @param {number} [_now]
 * @returns {Readonly<IceAnswer>}
 */
export function parseIceAnswer(answer, _now = Date.now()) {
  const body = /** @type {Partial<Record<'iceServers' | 'expiresAtMs' | 'turnEnabled' | 'sfuAvailable' | 'mediaQuota', unknown>> | null | undefined} */ (answer);
  if (!body || typeof body !== 'object' || !Array.isArray(body.iceServers) || body.iceServers.length > 16)
    throw Object.assign(Error('The ICE policy answer has no ICE server list'), { code: 'ICE_POLICY_INVALID' });
  const iceServers = body.iceServers.map((/** @type {Partial<Record<keyof RTCIceServer, unknown>> | null} */ server) => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    if (!urls.length || urls.length > 8 || !urls.every(url => typeof url === 'string' && /^(stun|stuns|turn|turns):/u.test(url)))
      throw Object.assign(Error('The ICE policy answer names an ICE server that is not STUN or TURN'), { code: 'ICE_POLICY_INVALID' });
    /** @type {RTCIceServer} */
    const entry = { urls: Array.isArray(server?.urls) ? [...urls] : /** @type {string} */ (urls[0]) };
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
    mediaQuota: body.mediaQuota && typeof body.mediaQuota === 'object' ? /** @type {Record<string, unknown>} */ (body.mediaQuota) : null,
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
 * @param {{ fetchIce?: () => Promise<unknown>, now?: () => number, refreshMarginMs?: number, retryMs?: number }} [options] `fetchIce` is required.
 * @returns {Readonly<IcePolicy>}
 */
export function createIcePolicy({ fetchIce, now = Date.now, refreshMarginMs = ICE_REFRESH_MARGIN_MS, retryMs = ICE_RETRY_MS } = {}) {
  if (typeof fetchIce !== 'function') throw TypeError('createIcePolicy needs fetchIce');
  const askHost = fetchIce;
  let /** @type {IceAnswer | null} */ answer = null, /** @type {IcePolicyStatus['error']} */ failure = null, failedAtMs = -Infinity,
    /** @type {Promise<RTCConfiguration> | null} */ pending = null;
  /** @type {Set<(status: Readonly<IcePolicyStatus>) => void>} */
  const listeners = new Set();

  const status = () => Object.freeze({
    turn: failure === null && answer !== null && answer.turn && now() < answer.expiresAtMs,
    sfuAvailable: failure === null && answer?.sfuAvailable === true,
    expiresAtMs: answer?.expiresAtMs ?? null,
    mediaQuota: answer?.mediaQuota ?? null,
    error: failure,
  });
  const emit = () => {
    const value = status();
    for (const listener of [...listeners]) { try { listener(value); } catch { /* Observers are isolated. */ } }
  };
  // Without the host's answer, links still gather host and STUN candidates; TURN needs fresh credentials
  const fallback = () => Object.freeze({ iceServers: (answer?.configuration.iceServers ?? []).filter(server => !hasCredentials(server)) });
  const fresh = () => answer !== null && now() < answer.expiresAtMs - refreshMarginMs;

  function refresh() {
    return pending ??= (async () => {
      try {
        const next = parseIceAnswer(await askHost(), now());
        answer = next;
        failure = null;
      } catch (caught) {
        const error = /** @type {import('./log-primitives.mjs').Caught} */ (caught);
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

  async function ice() {
    if (answer && fresh()) return answer.configuration;
    if (failure !== null && now() - failedAtMs < retryMs) return fallback();
    return refresh();
  }

  return Object.freeze({
    ice,
    refresh,
    status,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
}

/**
 * A page origin's `peers/ice` fetch (`base`: the page's API base, `fetch`: the page's fetch).
 * @param {string | URL} base
 * @param {typeof fetch} [doFetch]
 * @returns {() => Promise<unknown>}
 */
export function pageIceFetch(base, doFetch = fetch) {
  return async () => {
    const response = await doFetch(new URL('_tendril/peers/ice', base), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    if (!response.ok) throw Object.assign(Error(`the host answered ${response.status}`), { status: response.status, code: `http_${response.status}` });
    return response.json();
  };
}
