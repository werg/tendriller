import { requestHomeSharing } from './home-sharing.mjs';
// Zero-server cross-origin pre-cleared admission handoff between a canonical Personal/Org Home
// Tendril and any child Tendril page.
//
// Two first-party browser transports (avoiding third-party iframe storage partitioning):
//   1. `window.open` + `postMessage` when launching a page directly from Home (secret never touches URL history).
//   2. Top-level `#fragment` bounce (`P -> Home#home-admit=... -> P#home-unlock=...`) when opening a
//      page from an external bookmark/link (URL fragments are never transmitted to any server).
//
// The owner-only recovery group holds independent random credentials for each enrolled child.
// Resolve a credential only for the exact opening origin and application ID.
export const HOME_UNLOCK_SOURCE = 'tendriller-home-unlock';
export const HOME_ADMIT_HASH_PREFIX = '#home-admit=';
export const HOME_UNLOCK_HASH_PREFIX = '#home-unlock=';
export const HOME_ORIGIN_HASH_PREFIX = '#home-origin=';
export const HOME_ENROLL_HASH_PREFIX = '#home-enroll=';
const HOME_ORIGIN_SESSION_KEY = 'tendril:home-origin';
const HEX32 = /^[0-9a-f]{64}$/u;
const NONCE_RE = /^[A-Za-z0-9_-]{16,96}$/u;

const utf8 = s => new TextEncoder().encode(s);
const toHex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');

function normalizeHomeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Remove a returned Home unlock or enrollment credential from the address bar before waiting for a browser owner. */
export function takeHomeUnlockFragment(targetWindow = globalThis) {
  const hash = targetWindow.location?.hash ?? '';
  if (!hash.startsWith(HOME_UNLOCK_HASH_PREFIX) && !hash.startsWith(HOME_ENROLL_HASH_PREFIX)) return null;
  try {
    targetWindow.history.replaceState(null, '', targetWindow.location.pathname + targetWindow.location.search);
  } catch { /* The fragment is still available if history is unavailable. */ }
  return hash;
}

/** Detect whether the current window arrived with a Home unlock or enrollment handoff (fragment or opener). */
export function peekHomeUnlockHint(targetWindow = globalThis) {
  const hash = targetWindow?.location?.hash ?? '';
  if (typeof hash === 'string' && (hash.startsWith(HOME_UNLOCK_HASH_PREFIX) || hash.startsWith(HOME_ORIGIN_HASH_PREFIX) || hash.startsWith(HOME_ENROLL_HASH_PREFIX))) {
    return true;
  }
  return Boolean(targetWindow?.opener);
}

function resolveHomeOriginHint({ homeOrigin, targetWindow }) {
  const explicit = normalizeHomeOrigin(homeOrigin);
  if (explicit) return explicit;
  const hash = targetWindow?.location?.hash ?? '';
  if (typeof hash === 'string' && hash.startsWith(HOME_ORIGIN_HASH_PREFIX)) {
    let decoded = null;
    try { decoded = decodeURIComponent(hash.slice(HOME_ORIGIN_HASH_PREFIX.length)); } catch {}
    try {
      const cleanUrl = `${targetWindow.location.pathname}${targetWindow.location.search}`;
      targetWindow.history?.replaceState?.(null, '', cleanUrl);
    } catch { /* non-browser test stub */ }
    const normalized = normalizeHomeOrigin(decoded);
    if (normalized) {
      try { targetWindow.sessionStorage?.setItem?.(HOME_ORIGIN_SESSION_KEY, normalized); } catch {}
      return normalized;
    }
  }
  try {
    const stored = normalizeHomeOrigin(targetWindow?.sessionStorage?.getItem?.(HOME_ORIGIN_SESSION_KEY));
    if (stored) return stored;
  } catch {}
  const fromReferrer = normalizeHomeOrigin(targetWindow?.document?.referrer);
  if (fromReferrer) return fromReferrer;
  return null;
}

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

/**
 * Home-side controller: handles both `window.open` + `postMessage` handoffs for pages launched
 * from Home and top-level `#home-admit=...` bounces from allowlisted linked pages.
 */
export function attachHomeUnlockResponder({
  getPageSecret,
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
    const secret = await getPageSecret(event.origin, data.logId);
    if (!HEX32.test(secret ?? '')) return;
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
    if (!normalizeHomeOrigin(parsed.href)) throw new Error('Expected a secure page origin.');
    const selfOrigin = normalizeHomeOrigin(targetWindow?.location?.origin);
    if (selfOrigin && !parsed.hash) {
      parsed.hash = `${HOME_ORIGIN_HASH_PREFIX}${encodeURIComponent(selfOrigin)}`;
    }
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
    if (!normalizeHomeOrigin(parsedReturn.href)) return { handled: true, reason: 'invalid_return_url' };
    const secret = await getPageSecret(parsedReturn.origin, req.logId);
    if (!HEX32.test(secret ?? '')) return { handled: true, reason: 'credential_missing' };
    parsedReturn.hash = `${HOME_UNLOCK_HASH_PREFIX}${encodePayload({ logId: req.logId, nonce: req.nonce, secret })}`;
    return { handled: true, redirectUrl: parsedReturn.href };
  }

  /**
   * Browser-to-browser enrollment of a child page's `keyring:home` member:
   * opens the child page with a one-time `#home-enroll=` fragment (never sent to any server)
   * and waits for the child page's administrator session to enroll the credential and return
   * `{ keyring }` over `postMessage` from the exact expected origin.
   */
  async function enrollPage(url, { logId, secret, source, custody, timeoutMs = 25_000 } = {}) {
    if (!HEX32.test(logId ?? '')) throw new Error('Valid 64-hex logId required.');
    if (!HEX32.test(secret ?? '')) throw new Error('Valid 64-hex secret required.');
    if (!custody?.packet || custody.source !== source) throw new Error('Verified Home custody packet required.');
    const parsed = new URL(url);
    if (!normalizeHomeOrigin(parsed.href)) throw new Error('Expected a secure page origin.');
    const selfOrigin = normalizeHomeOrigin(targetWindow?.location?.origin);
    if (!selfOrigin) throw new Error('Home origin unavailable.');
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
    parsed.hash = `${HOME_ENROLL_HASH_PREFIX}${encodePayload({ logId, nonce, secret, source, homeOrigin: selfOrigin })}`;
    const child = targetWindow.open?.(parsed.href, '_blank');
    if (!child) throw new Error('Allow pop-ups to enroll this page from your browser.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for the child page to confirm enrollment.')); }, timeoutMs);
      const onEnrollMessage = event => {
        if (event.origin !== parsed.origin || event.source !== child) return;
        const data = event.data;
        if (data?.source !== HOME_UNLOCK_SOURCE || data.logId !== logId || data.nonce !== nonce) return;
        if (data.type === 'enroll-evidence-request') {
          child.postMessage({ source: HOME_UNLOCK_SOURCE, type: 'enroll-evidence', logId, nonce, custody }, parsed.origin);
          return;
        }
        if (data.type === 'enrolled' && /^[0-9a-f]{3904}$/u.test(data.keyring ?? '')) {
          cleanup();
          resolve({ keyring: data.keyring });
        } else if (data.type === 'enroll-error') {
          cleanup();
          reject(new Error(typeof data.reason === 'string' ? data.reason : 'Child page refused Home enrollment.'));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        targetWindow.removeEventListener?.('message', onEnrollMessage);
      };
      targetWindow.addEventListener?.('message', onEnrollMessage);
    });
  }

  return {
    openPage,
    enrollPage,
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
  fragment = takeHomeUnlockFragment(targetWindow),
} = {}) {
  if (!HEX32.test(logId ?? '')) return { unlocked: false, reason: 'invalid_log_id' };

  // 1. Check top-level `#home-unlock=...` return fragment (never sent to server).
  if (fragment !== null && fragment.startsWith(HOME_UNLOCK_HASH_PREFIX)) {
    const payload = decodePayload(fragment.slice(HOME_UNLOCK_HASH_PREFIX.length));
    const expectedNonce = (() => {
      try { return targetWindow.sessionStorage?.getItem?.(`tendril:home-unlock-nonce:${logId}`) ?? null; }
      catch { return null; }
    })();
    try { targetWindow.sessionStorage?.removeItem?.(`tendril:home-unlock-nonce:${logId}`); } catch {}
    if (payload && payload.logId === logId && HEX32.test(payload.secret ?? '') && (expectedNonce !== null && payload.nonce === expectedNonce)) {
      await unlock(payload.secret, 'home');
      return { unlocked: true, via: 'fragment' };
    }
    return { unlocked: false, reason: 'invalid_fragment' };
  }

  // 2. Check `window.opener` postMessage handoff when launched from Home.
  const expectedHomeOrigin = resolveHomeOriginHint({ homeOrigin, targetWindow });
  if (!targetWindow.opener || !expectedHomeOrigin) return { unlocked: false, reason: 'no_opener' };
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
  const target = new URL(homeUrl);
  if (!normalizeHomeOrigin(target.href) || !normalizeHomeOrigin(returnUrl)) throw new Error('Home unlock requires secure origins.');
  targetWindow.sessionStorage.setItem(`tendril:home-unlock-nonce:${logId}`, nonce);
  target.hash = `${HOME_ADMIT_HASH_PREFIX}${encodePayload({ logId, nonce, returnUrl: new URL(returnUrl).href })}`;
  return target.href;
}

// Start the handoff once per opening, before an encrypted bundle or any domain view is available.
export function attachChildHomeUnlock(session, targetWindow = globalThis, fragment = takeHomeUnlockFragment(targetWindow)) {
  if ((!fragment && !peekHomeUnlockHint(targetWindow)) || !session.extensions) return;
  let attempted = false;
  // Browser-to-browser enrollment from Home (`#home-enroll=...`) when this browser is an administrator.
  const enrollPayload = typeof fragment === 'string' && fragment.startsWith(HOME_ENROLL_HASH_PREFIX)
    ? decodePayload(fragment.slice(HOME_ENROLL_HASH_PREFIX.length))
    : null;
  const check = state => {
    if (attempted || !state) return;
    if (enrollPayload && state.phase === 'admitted') {
      const targetHome = normalizeHomeOrigin(enrollPayload.homeOrigin);
      if (!targetHome || !HEX32.test(enrollPayload.logId ?? '') || !HEX32.test(enrollPayload.secret ?? '') || !NONCE_RE.test(enrollPayload.nonce ?? '')) {
        attempted = true; stop(); return;
      }
      if (state.logId !== enrollPayload.logId) return;
      attempted = true;
      stop();
      if (!state.administrator) {
        try { targetWindow.opener?.postMessage?.({ source: HOME_UNLOCK_SOURCE, type: 'enroll-error', logId: enrollPayload.logId, nonce: enrollPayload.nonce, reason: 'Administrator access on this browser is required to enroll Home unlock.' }, targetHome); } catch {}
        return;
      }
      void (async()=>{
        if (!HEX32.test(enrollPayload.source??'')) throw new Error('A source Chronolog is required for Home enrollment.');
        // An origin-bound opener proves where a request came from, not authority to
        // choose this page's trusted source. Only an explicit target-side decision does.
        if (typeof targetWindow.confirm !== 'function' || !targetWindow.confirm('Allow ' + targetHome + ' to manage this page’s devices and recovery keys? Continue only if this is your Home Tendril.')) throw new Error('Home enrollment was not approved on this page.');
        const custody = await new Promise((resolve, reject) => {
          const onEvidence = event => {
            const d = event.data;
            if (event.source !== targetWindow.opener || event.origin !== targetHome || d?.source !== HOME_UNLOCK_SOURCE ||
                d.type !== 'enroll-evidence' || d.logId !== enrollPayload.logId || d.nonce !== enrollPayload.nonce) return;
            cleanup(); resolve(d.custody);
          };
          const request = () => targetWindow.opener?.postMessage({source:HOME_UNLOCK_SOURCE,type:'enroll-evidence-request',logId:enrollPayload.logId,nonce:enrollPayload.nonce},targetHome);
          const cleanup = () => {clearInterval(retry);clearTimeout(timer);targetWindow.removeEventListener('message',onEvidence);};
          const retry = setInterval(request,1000),timer = setTimeout(()=>{cleanup();reject(new Error('Home custody evidence timed out.'));},20000);
          targetWindow.addEventListener('message',onEvidence);request();
        });
        const enrolled=await session.extensions.call('admission.keyring.enroll', [enrollPayload.secret, { scope: 'home', custody }]);
        await session.extensions.call('admission.sharing.configure',[{source:enrollPayload.source}]);
        return enrolled;
      })()
        .then(res => {
          try { targetWindow.opener?.postMessage?.({ source: HOME_UNLOCK_SOURCE, type: 'enrolled', logId: enrollPayload.logId, nonce: enrollPayload.nonce, keyring: res?.keyring }, targetHome); } catch {}
          // Show a calm completion banner so the user knows they can close this tab and return to Home.
          try {
            const doc = targetWindow.document;
            if (doc?.body) {
              const bar = doc.createElement('div');
              bar.setAttribute('role', 'status');
              bar.style.cssText = 'position:fixed;inset:1rem 1rem auto;z-index:99999;max-width:34rem;margin:0 auto;padding:.9rem 1.1rem;border-radius:14px;background:#165c43;color:#fff;font:600 .95rem/1.4 system-ui,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:.75rem;box-shadow:0 12px 32px rgba(0,0,0,.22)';
              const msg = doc.createElement('span');
              msg.textContent = 'Instant unlock enabled! You can close this tab and return to Home.';
              const btn = doc.createElement('button');
              btn.type = 'button';
              btn.textContent = 'Close tab';
              btn.style.cssText = 'border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.15);color:#fff;border-radius:8px;padding:.4rem .75rem;font:inherit;cursor:pointer;white-space:nowrap';
              btn.onclick = () => { try { targetWindow.close?.(); } catch {} bar.remove(); };
              bar.append(msg, btn);
              doc.body.append(bar);
            }
          } catch {}
          // Home activates the recovery record after this acknowledgement; the request retries until then.
          if (res?.created) void requestHomeSharing(session,targetHome,{targetWindow,homeWindow:targetWindow.opener}).ready.catch(()=>{});
        })
        .catch(err => {
          try { targetWindow.opener?.postMessage?.({ source: HOME_UNLOCK_SOURCE, type: 'enroll-error', logId: enrollPayload.logId, nonce: enrollPayload.nonce, reason: err?.message || String(err) }, targetHome); } catch {}
        });
      return;
    }
    if (!['waiting-admission','admitted','access-unavailable','removed'].includes(state.phase) ||
        !state.keyrings?.some(keyring => keyring.scope === 'home')) return;
    attempted = true;
    stop();
    const homeOrigin=resolveHomeOriginHint({targetWindow});
    if (homeOrigin && targetWindow.opener) void requestHomeSharing(session,homeOrigin,{targetWindow,homeWindow:targetWindow.opener}).ready.catch(()=>{});
  };
  let unsubscribe;
  const stop = () => { unsubscribe?.(); session.signal?.removeEventListener('abort', stop); };
  unsubscribe = session.extensions.subscribe(message => { if (message.topic === 'admission') check(message.state); });
  session.signal?.addEventListener('abort', stop, { once: true });
  void session.extensions.call('admission.state', []).then(check).catch(() => {});
}
