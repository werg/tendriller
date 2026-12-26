// Sign in with Home (`chronolog/home-signin/v1`): expanding Tendriller's Personal Home
// from page keyring unlock (`session/home-link.mjs`) into a universal Chronolog identity
// provider supporting BOTH Named seats (~1.5 KB state-tree path proof) and Keyless ZK
// Pseudonym Facets (Plonky3 BLAKE3 STARK proof bound to a device's unlinkable derived key).
//
// Security discipline matches `home-link.mjs`:
//   - Strict `https:` (or loopback `http:`) origin validation.
//   - Exact `event.source` and `event.origin` enforcement on every `postMessage`.
//   - Single-use request nonce + challenge nonce binding.
//   - Zero raw Home secrets or `s_lasting` ever leave Home's window.

export const HOME_SIGNIN_SOURCE = 'tendriller-home-signin';
export const HOME_SIGNIN_PROTOCOL = 'chronolog/home-signin/v1';

const NONCE_RE = /^[0-9a-f]{32}$/u;

/** @param {string} raw */
function secureOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return null;
  return url.origin;
}

const randomNonce = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * Relying-party side: open the user's Tendriller Personal Home popup to answer a
 * `chronolog/home-signin/v1` challenge. Home lets the user pick a Facet (Named `@handle`
 * or a Keyless ZK Pseudonym Facet authorized for this device) and returns a signed
 * `HomeSignInAssertion` (`named` | `zk_pseudonym` | `agent`).
 *
 * @param {Window} win
 * @param {{
 *   homeUrl: string | URL,
 *   challenge: Record<string, unknown>,
 *   preferredFacetKind?: 'named' | 'zk_pseudonym',
 *   displayLabel?: string,
 *   onState?: (state: 'opening' | 'waiting-approval' | 'ready') => void,
 * }} options
 * @returns {{ ready: Promise<Record<string, unknown>>, close(): void }}
 */
export function requestHomeSignIn(win, { homeUrl, challenge, preferredFacetKind, displayLabel, onState = () => {} }) {
  const home = new URL(homeUrl);
  const homeOrigin = secureOrigin(home.href);
  if (!homeOrigin) {
    throw Object.assign(Error('Enter the address of your Home, starting with https://.'), { code: 'HOME_ORIGIN_INVALID' });
  }
  if (!challenge || challenge.protocol !== HOME_SIGNIN_PROTOCOL || typeof challenge.nonce !== 'string') {
    throw Object.assign(Error('Invalid Sign in with Home challenge.'), { code: 'HOME_CHALLENGE_INVALID' });
  }

  const request = randomNonce();
  home.hash = new URLSearchParams({
    'signin-with-home': String(challenge.place ?? ''),
    request,
    from: win.location.origin,
  }).toString();

  const popup = win.open(home.href, '_blank', 'popup,width=480,height=680');
  if (!popup) {
    throw Object.assign(Error('Allow pop-ups to sign in with your Home.'), { code: 'HOME_POPUP_BLOCKED' });
  }
  onState('opening');

  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  /** @type {{ resolve(v: Record<string, unknown>): void, reject(e: unknown): void }} */
  let settle;
  const ready = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const post = (/** @type {object} */ payload) =>
    popup.postMessage({ source: HOME_SIGNIN_SOURCE, request, ...payload }, homeOrigin);

  let settled = false;
  const finish = (/** @type {unknown} */ error, /** @type {Record<string, unknown> | undefined} */ assertion = undefined) => {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    win.removeEventListener('message', onMessage);
    if (error) settle.reject(error);
    else settle.resolve(/** @type {Record<string, unknown>} */ (assertion));
  };

  /** @param {MessageEvent} event */
  function onMessage(event) {
    const data = event.data;
    if (event.source !== popup || event.origin !== homeOrigin || data?.source !== HOME_SIGNIN_SOURCE || data.request !== request) return;
    if (data.type === 'ready') {
      post({
        type: 'challenge',
        challenge,
        preferredFacetKind: preferredFacetKind ?? null,
        displayLabel: displayLabel ?? null,
      });
      onState('waiting-approval');
      return;
    }
    if (data.type === 'assertion' && data.assertion && typeof data.assertion === 'object') {
      const a = /** @type {Record<string, unknown>} */ (data.assertion);
      if (a.protocol !== HOME_SIGNIN_PROTOCOL || a.challengeNonce !== challenge.nonce) {
        post({ type: 'failed', message: 'Assertion did not match challenge.' });
        finish(Object.assign(Error('Home returned an assertion for a different challenge.'), { code: 'HOME_ASSERTION_MISMATCH' }));
        return;
      }
      post({ type: 'done' });
      onState('ready');
      finish(null, a);
      return;
    }
    if (data.type === 'error') {
      finish(Object.assign(Error(typeof data.message === 'string' ? data.message : 'Home refused sign-in.'), { code: 'HOME_REFUSED' }));
    }
  }

  win.addEventListener('message', onMessage);
  timer = setInterval(() => {
    if (popup.closed) finish(Object.assign(Error('Home closed before signing in.'), { code: 'HOME_CLOSED' }));
  }, 500);

  return {
    ready,
    close() {
      try { popup.close(); } catch {}
      finish(Object.assign(Error('Cancelled.'), { code: 'HOME_CANCELLED' }));
    },
  };
}

/**
 * Parse a `#signin-with-home=...` request inside a Personal Home popup window.
 * @param {string | null | undefined} hash
 * @param {unknown} opener
 * @returns {{ request: string, place: string, origin: string } | null}
 */
export function homeSignInRequest(hash, opener) {
  const params = new URLSearchParams(String(hash ?? '').replace(/^#/u, ''));
  if (!params.has('signin-with-home') || !opener) return null;
  const request = params.get('request') ?? '';
  const place = params.get('signin-with-home') ?? '';
  const from = secureOrigin(params.get('from') ?? '');
  if (!NONCE_RE.test(request) || !place || !from) return null;
  return { request, place, origin: from };
}

/**
 * Personal Home side: receive the challenge from the relying-party opener, invoke
 * `onChallenge(challenge, opts)` (which presents the user's Facet picker & device keys),
 * and post back the signed `HomeSignInAssertion` only to `origin`.
 *
 * @param {Window} win
 * @param {{ request: string, place: string, origin: string }} req
 * @param {(input: { challenge: Record<string, unknown>, preferredFacetKind: string | null, displayLabel: string | null, origin: string }) => Promise<Record<string, unknown>>} onChallenge
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ done: true }>}
 */
export function answerHomeSignIn(win, { request, place, origin }, onChallenge, { timeoutMs = 120_000 } = {}) {
  const relyingParty = win.opener;
  return new Promise((resolve, reject) => {
    const post = (/** @type {object} */ payload) =>
      relyingParty.postMessage({ source: HOME_SIGNIN_SOURCE, request, ...payload }, origin);

    let timer = setTimeout(() => {
      finish(Object.assign(Error('The site did not send its challenge. Try again from the site.'), { code: 'HOME_SITE_SILENT' }));
    }, 8_000);

    let settled = false;
    /** @param {Error | null} error @param {{ done: true }} [value] */
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      if (error) {
        try { post({ type: 'error', message: error.message }); } catch {}
        reject(error);
      } else {
        resolve(/** @type {{ done: true }} */ (value));
      }
    };

    let answered = false;
    /** @param {MessageEvent} event */
    async function onMessage(event) {
      const data = event.data;
      if (event.source !== relyingParty || event.origin !== origin || data?.source !== HOME_SIGNIN_SOURCE || data.request !== request) return;
      if (data.type === 'challenge' && !answered) {
        answered = true;
        clearTimeout(timer);
        timer = setTimeout(() => {
          finish(Object.assign(Error('Sign-in timed out.'), { code: 'HOME_TIMEOUT' }));
        }, timeoutMs);
        try {
          const challenge = /** @type {Record<string, unknown>} */ (data.challenge);
          if (!challenge || challenge.protocol !== HOME_SIGNIN_PROTOCOL || challenge.place !== place) {
            throw Object.assign(Error('Challenge did not match requested place.'), { code: 'HOME_CHALLENGE_MISMATCH' });
          }
          const assertion = await onChallenge({
            challenge,
            preferredFacetKind: typeof data.preferredFacetKind === 'string' ? data.preferredFacetKind : null,
            displayLabel: typeof data.displayLabel === 'string' ? data.displayLabel : null,
            origin,
          });
          post({ type: 'assertion', assertion });
        } catch (error) {
          finish(/** @type {Error} */ (error));
        }
      } else if (data.type === 'done' && answered) {
        finish(null, { done: true });
      } else if (data.type === 'failed') {
        finish(Object.assign(Error(typeof data.message === 'string' ? data.message : 'Sign-in was rejected.'), { code: 'HOME_REJECTED' }));
      }
    }

    win.addEventListener('message', onMessage);
    post({ type: 'ready' });
  });
}
