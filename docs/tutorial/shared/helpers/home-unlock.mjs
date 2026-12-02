// Zero-server cross-origin pre-cleared admission handoff between a canonical Personal/Org Home
// Tendril and any child Tendril page.
//
// Two first-party browser transports (avoiding third-party iframe storage partitioning):
//   1. `window.open` + `postMessage` when launching a page directly from Home (secret never touches URL history).
//   2. Top-level `#fragment` bounce (`P -> Home#home-admit=... -> P#home-unlock=...`) when opening a
//      page from an external bookmark/link (URL fragments are never transmitted to any server).
//
// Security invariant: Home derives ONLY the single target page's secret
//   `HKDF(homeSeed, salt = pageOrigin, info = "tendriller/home-keyring/v1\0" || pageOrigin || logId)`
// so a child page never learns the Home seed or any other page's secret. The child page passes that
// 64-hex secret directly into `session.admission.keyring.unlock(secret)` (existing 1-RTT PQ keyring).

export const HOME_UNLOCK_SOURCE = 'tendriller-home-unlock';
export const HOME_ADMIT_HASH_PREFIX = '#home-admit=';
export const HOME_UNLOCK_HASH_PREFIX = '#home-unlock=';
const HEX32 = /^[0-9a-f]{64}$/u;
const NONCE_RE = /^[A-Za-z0-9_-]{16,96}$/u;

const utf8 = s => new TextEncoder().encode(s);
const toHex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const fromHex = hex => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));

function encodePayload(obj) {
  const bytes = utf8(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function decodePayload(raw) {
  try {
    const padded = raw.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (raw.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** Generate a fresh 32-byte (64-hex) E2EE Home Keyring seed stored inside the Home Tendril. */
export function generateHomeKeyringSeed() {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Derive a single target page's 32-byte keyring secret (64 lowercase hex) from the Home seed,
 * exact page origin, and page logId. Identical to `deriveHomePageSecret` in `@tendriller/core/admission`.
 */
export async function deriveHomePageSecret(homeSeedHex, pageOrigin, logId) {
  if (!HEX32.test(homeSeedHex ?? '')) throw new Error('Home keyring seed must be 64 lowercase hex characters.');
  if (!HEX32.test(logId ?? '')) throw new Error('Valid 64-hex logId required.');
  const origin = new URL(pageOrigin).origin;
  const key = await crypto.subtle.importKey('raw', fromHex(homeSeedHex), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8(origin), info: utf8(`tendriller/home-keyring/v1\0${origin}\0${logId}`) },
    key,
    256,
  );
  const bytes = new Uint8Array(bits);
  try { return toHex(bytes); } finally { bytes.fill(0); }
}

/**
 * Home-side controller: handles both `window.open` + `postMessage` handoffs for pages launched
 * from Home and top-level `#home-admit=...` bounces from allowlisted linked pages.
 */
export function attachHomeUnlockResponder({
  getSeed,
  isAllowedOrigin,
  confirmOrigin,
  targetWindow = globalThis,
} = {}) {
  const launched = new WeakMap(); // Window -> { origin, logId? }

  const onMessage = async event => {
    const data = event?.data;
    if (!data || data.source !== HOME_UNLOCK_SOURCE || data.type !== 'request') return;
    if (!HEX32.test(data.logId ?? '') || !NONCE_RE.test(data.nonce ?? '')) return;
    const expected = launched.get(event.source);
    const allowed = expected
      ? expected.origin === event.origin && (!expected.logId || expected.logId === data.logId)
      : Boolean(await isAllowedOrigin?.(event.origin, data.logId));
    if (!allowed) return;
    const seed = await getSeed?.();
    if (!HEX32.test(seed ?? '')) return;
    const secret = await deriveHomePageSecret(seed, event.origin, data.logId);
    event.source?.postMessage?.({
      source: HOME_UNLOCK_SOURCE,
      type: 'secret',
      logId: data.logId,
      nonce: data.nonce,
      secret,
    }, event.origin);
  };

  targetWindow.addEventListener?.('message', onMessage);

  /** Open a linked Tendril page in a new top-level tab pre-authorized for zero-server unlock. */
  function openPage(url, { logId } = {}) {
    const parsed = new URL(url);
    const child = targetWindow.open?.(parsed.href, '_blank');
    if (child) launched.set(child, { origin: parsed.origin, ...(logId ? { logId } : {}) });
    return child;
  }

  /**
   * Process an incoming `#home-admit=<payload>` top-level bounce on the Home Tendril.
   * Returns `{ handled: boolean, redirectUrl?: string, reason?: string }`.
   */
  async function handleBounceHash(hash = targetWindow.location?.hash ?? '') {
    if (typeof hash !== 'string' || !hash.startsWith(HOME_ADMIT_HASH_PREFIX)) return { handled: false };
    const req = decodePayload(hash.slice(HOME_ADMIT_HASH_PREFIX.length));
    if (!req || !HEX32.test(req.logId ?? '') || !NONCE_RE.test(req.nonce ?? '') || typeof req.returnUrl !== 'string') {
      return { handled: true, reason: 'invalid_request' };
    }
    let parsedReturn;
    try { parsedReturn = new URL(req.returnUrl); } catch { return { handled: true, reason: 'invalid_return_url' }; }
    const allowed = Boolean(await isAllowedOrigin?.(parsedReturn.origin, req.logId))
      || Boolean(await confirmOrigin?.({ origin: parsedReturn.origin, logId: req.logId, returnUrl: parsedReturn.href }));
    if (!allowed) return { handled: true, reason: 'origin_denied' };
    const seed = await getSeed?.();
    if (!HEX32.test(seed ?? '')) return { handled: true, reason: 'seed_missing' };
    const secret = await deriveHomePageSecret(seed, parsedReturn.origin, req.logId);
    parsedReturn.hash = `${HOME_UNLOCK_HASH_PREFIX}${encodePayload({ logId: req.logId, nonce: req.nonce, secret })}`;
    return { handled: true, redirectUrl: parsedReturn.href };
  }

  return {
    openPage,
    handleBounceHash,
    close() { targetWindow.removeEventListener?.('message', onMessage); },
  };
}

/**
 * Child-page-side helper: checks for a `#home-unlock=...` bounce return (immediately stripping it
 * from browser history) OR requests a one-time per-page secret from `window.opener` if launched
 * from Home. Passes the secret directly to `unlock(secret)` and never persists it.
 */
export async function tryHomeUnlock({
  logId,
  homeOrigin,
  unlock,
  timeoutMs = 2500,
  targetWindow = globalThis,
} = {}) {
  if (!HEX32.test(logId ?? '')) return { unlocked: false, reason: 'invalid_log_id' };

  // 1. Check top-level `#home-unlock=...` return fragment (never sent to server).
  const hash = targetWindow.location?.hash ?? '';
  if (typeof hash === 'string' && hash.startsWith(HOME_UNLOCK_HASH_PREFIX)) {
    const payload = decodePayload(hash.slice(HOME_UNLOCK_HASH_PREFIX.length));
    try {
      const cleanUrl = `${targetWindow.location.pathname}${targetWindow.location.search}`;
      targetWindow.history?.replaceState?.(null, '', cleanUrl);
    } catch { /* non-browser test stub */ }
    const expectedNonce = (() => {
      try { return targetWindow.sessionStorage?.getItem?.(`tendril:home-unlock-nonce:${logId}`) ?? null; }
      catch { return null; }
    })();
    try { targetWindow.sessionStorage?.removeItem?.(`tendril:home-unlock-nonce:${logId}`); } catch {}
    if (payload && payload.logId === logId && HEX32.test(payload.secret ?? '') && (!expectedNonce || payload.nonce === expectedNonce)) {
      await unlock(payload.secret, 'home');
      return { unlocked: true, via: 'fragment' };
    }
    return { unlocked: false, reason: 'invalid_fragment' };
  }

  // 2. Check `window.opener` postMessage handoff when launched from Home.
  if (!targetWindow.opener || !homeOrigin) return { unlocked: false, reason: 'no_opener' };
  const expectedHomeOrigin = new URL(homeOrigin).origin;
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const secret = await new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    const onMessage = event => {
      if (event.origin !== expectedHomeOrigin || event.source !== targetWindow.opener) return;
      const data = event.data;
      if (data?.source !== HOME_UNLOCK_SOURCE || data.type !== 'secret') return;
      if (data.logId !== logId || data.nonce !== nonce || !HEX32.test(data.secret ?? '')) return;
      cleanup();
      resolve(data.secret);
    };
    const cleanup = () => {
      clearTimeout(timer);
      targetWindow.removeEventListener?.('message', onMessage);
    };
    targetWindow.addEventListener?.('message', onMessage);
    try {
      targetWindow.opener.postMessage({ source: HOME_UNLOCK_SOURCE, type: 'request', logId, nonce }, expectedHomeOrigin);
    } catch {
      cleanup();
      resolve(null);
    }
  });
  if (!secret) return { unlocked: false, reason: 'timeout' };
  await unlock(secret, 'home');
  return { unlocked: true, via: 'opener' };
}

/** Build the top-level bounce URL `Home#home-admit=...` for opening a page from an external link. */
export function buildHomeBounceUrl({ homeUrl, logId, returnUrl, targetWindow = globalThis }) {
  if (!HEX32.test(logId ?? '')) throw new Error('Valid 64-hex logId required.');
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
  try { targetWindow.sessionStorage?.setItem?.(`tendril:home-unlock-nonce:${logId}`, nonce); } catch {}
  const target = new URL(homeUrl);
  target.hash = `${HOME_ADMIT_HASH_PREFIX}${encodePayload({ logId, nonce, returnUrl: new URL(returnUrl).href })}`;
  return target.href;
}
