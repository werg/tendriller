// Linking pages to a Personal Home, and opening them through it, between two browser windows.
//
// A page links to Home with a keyring `keyring:home` on the page's log (contract/keyring.mjs): Home
// makes the secret, keeps it in its access group (session/log-home.mjs) and hands it once to the
// page's administrator tab, whose Worker enrolls the keyring. A device of the owner's account that
// joined the page but holds no key yet asks Home: Home hands the secret only to the origin it linked
// for that page log, and the device opens the keys sealed to the keyring (`admission.keyring.unlock`).
//
// Both flows run with the page in one window and Home in a pop-up the page opened. Every message
// names the page log and a request nonce, and goes only to the other window's exact origin.
export const HOME_LINK_SOURCE = 'tendriller-home-link';
const HEX64 = /^[0-9a-f]{64}$/u;
const NONCE = /^[0-9a-f]{32}$/u;
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

function secureOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return null;
  return url.origin;
}

/**
 * Open Home in a pop-up for `purpose` (`connect` or `unlock`) and answer it from this page:
 * `onSecret(secret)` enrolls or unlocks with the secret Home sends, then Home is told it is done.
 * Returns `{ ready, close }`; `ready` settles when Home confirmed (or failed, or closed).
 * @param {any} win
 * @param {{ homeUrl?: any, purpose?: any, logId?: any, pageId?: any, onSecret?: any, onState?: (...args: any[]) => any }} options
 */
function askHome(win, { homeUrl, purpose, logId, pageId, onSecret, onState = () => {} }) {
  const home = new URL(homeUrl);
  const homeOrigin = secureOrigin(home.href);
  if (!homeOrigin) throw Object.assign(Error('Enter the address of your Home, starting with https://.'), { code: 'HOME_ORIGIN_INVALID' });
  if (!HEX64.test(logId ?? '')) throw Object.assign(Error('This page has no log yet.'), { code: 'HOME_LOG_UNKNOWN' });
  const request = nonce();
  home.hash = new URLSearchParams({ [`${purpose}-page`]: pageId ?? logId, log: logId, request, from: win.location.origin }).toString();
  const popup = win.open(home.href, '_blank');
  if (!popup) throw Object.assign(Error('Allow pop-ups to use your Home.'), { code: 'HOME_POPUP_BLOCKED' });
  onState('opening');
  let timer, settle;
  const ready = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const post = payload => popup.postMessage({ source: HOME_LINK_SOURCE, logId, request, ...payload }, homeOrigin);
  const finish = error => {
    clearInterval(timer);
    win.removeEventListener('message', onMessage);
    if (error) settle.reject(error); else settle.resolve();
  };
  let busy = false;
  async function onMessage(event) {
    const data = event.data;
    if (event.source !== popup || event.origin !== homeOrigin || data?.source !== HOME_LINK_SOURCE || data.request !== request || data.logId !== logId) return;
    if (data.type === 'check') { post({ type: 'approved', purpose }); onState('waiting-approval'); return; }
    if (data.type === 'secret' && HEX64.test(data.secret ?? '') && !busy) {
      busy = true;
      onState('checking');
      try {
        await onSecret(data.secret);
        post({ type: 'done' });
        finish();
      } catch (error) {
        post({ type: 'failed', message: error?.message ?? String(error) });
        finish(error);
      }
      return;
    }
    if (data.type === 'error') finish(Object.assign(Error(typeof data.message === 'string' ? data.message : 'Home could not do this.'), { code: 'HOME_REFUSED' }));
  }
  win.addEventListener('message', onMessage);
  timer = setInterval(() => { if (popup.closed) finish(Object.assign(Error('Home closed before confirming.'), { code: 'HOME_CLOSED' })); }, 500);
  return {
    ready,
    close() {
      // Home already sent the secret and this page is using it: the keys it opens are what closes the
      // view asking here, so finish and tell Home rather than leave its window waiting
      if (busy) return;
      try { popup.close(); } catch {}
      finish(Object.assign(Error('Cancelled.'), { code: 'HOME_CANCELLED' }));
    },
  };
}

/**
 * The owner's Home for this page (`{ homeUrl, pageId }`), as the host names it to the page's
 * signed-in owner once Home is set up, or null.
 */
export async function pageHome(configuration, win = globalThis) {
  if (!configuration?.page_url) return null;
  const pageBase = win.tendril?.identity?.base || new URL(configuration.page_url, win.location.href).pathname;
  const endpoint = new URL('_tendril/home-connection', new URL(pageBase.replace(/\/?$/u, '/'), win.location.origin));
  if (endpoint.origin !== win.location.origin) return null;
  const response = await win.fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' });
  const home = response.ok ? await response.json() : null;
  return home?.homeUrl ? home : null;
}

/**
 * Ask Home to open this page on this device (it waits for keys; the page is linked to Home).
 * `pageId`: this page's id, which Home checks with the host for a page linked while Home was closed.
 * `logId`: this page's log, when the caller knows it (Home then opens at once).
 * @param {any} session
 * @param {any} homeUrl
 * @param {{ onState?: any, pageId?: any, logId?: any, win?: any }} [options]
 */
export function requestHomeUnlock(session, homeUrl, { onState, pageId, logId = null, win = globalThis } = {}) {
  const ask = id => askHome(win, { homeUrl, purpose: 'unlock', logId: id, pageId, onState,
    onSecret: secret => session.extensions.call('admission.keyring.unlock', [secret]) });
  // With the page log known (`logId`), Home opens within the click that asked: a browser may block a
  // pop-up opened after waiting on the page's Worker
  let asked;
  if (HEX64.test(logId ?? '')) {
    try { asked = Promise.resolve(ask(logId)); } catch (error) { asked = Promise.reject(error); }
  } else asked = session.extensions.call('admission.state', []).then(state => ask(state.logId));
  let current;
  return {
    ready: asked.then(a => { current = a; return a.ready; }),
    close() { void asked.then(a => a.close()).catch(() => {}); current?.close(); },
  };
}

/** Offer to connect this page to the owner's Home once an administrator's device is in, without changing its URL. */
export function offerHomeConnection(session, configuration, win = globalThis) {
  const doc = win.document;
  if (!doc?.body || !configuration?.page_url || configuration.homeSetup || !session.extensions?.subscribe) return;
  let panel, attempted = false, disposed = false, connected = false, asking = null, state;
  const key = () => `tendril:home-offer:${state.logId}`;
  const savedChoice = () => { try { return win.localStorage.getItem(key()); } catch { return null; } };
  const remember = value => { try { win.localStorage.setItem(key(), value); } catch {} };
  async function check(next) {
    state = next;
    if (!state || state.phase !== 'admitted' || !state.canConnectHome || (state.homeSharing && !asking)) {
      if (!asking && !connected) panel?.remove();
      return;
    }
    if (attempted || panel || win.navigator?.onLine === false || savedChoice() === 'dismissed') return;
    attempted = true;
    const offer = await pageHome(configuration, win);
    if (!offer || disposed || !state?.canConnectHome || state.homeSharing) return;
    const button = doc.createElement('button'), dismiss = doc.createElement('button'), status = doc.createElement('span');
    button.type = dismiss.type = 'button';
    button.textContent = 'Connect to Home';
    dismiss.textContent = 'Dismiss';
    panel = doc.createElement('aside');
    panel.setAttribute('aria-label', 'Personal Home access');
    panel.style.cssText = 'position:fixed;bottom:1rem;right:1rem;max-width:calc(100vw - 2rem);z-index:1000;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;padding:.8rem;border:1px solid GrayText;border-radius:.75rem;background:Canvas;color:CanvasText;font:normal .9rem system-ui;box-sizing:border-box';
    status.setAttribute('role', 'status');
    dismiss.onclick = () => { remember('dismissed'); asking?.close(); panel.remove(); panel = null; };
    button.onclick = () => {
      try {
        asking = askHome(win, { homeUrl: offer.homeUrl, purpose: 'connect', logId: state.logId, pageId: offer.pageId,
          onSecret: secret => session.extensions.call('admission.keyring.enroll', [secret, { scope: 'home' }]) });
      } catch (error) { status.textContent = error.message; return; }
      button.disabled = true;
      status.textContent = 'Connecting…';
      asking.ready.then(() => {
        connected = true;
        button.remove();
        dismiss.remove();
        status.textContent = 'Connected to Home';
      }, error => {
        button.disabled = false;
        status.textContent = error?.code === 'HOME_CLOSED' ? 'Home closed before confirming.' : error?.message || 'Could not connect. Try again.';
      }).finally(() => { asking = null; });
    };
    panel.append(button, dismiss, status);
    doc.body.append(panel);
  }
  let live = false;
  const run = value => { void check(value).catch(() => { attempted = false; }); };
  const stop = session.extensions.subscribe(message => { if (message?.topic === 'admission') { live = true; run(message.state); } });
  void session.extensions.call('admission.state', []).then(value => { if (!live && !disposed) run(value); }).catch(() => {});
  win.addEventListener('online', () => { if (!panel && state) { attempted = false; run(state); } }, { signal: session.signal });
  session.signal?.addEventListener('abort', () => { disposed = true; stop?.(); asking?.close(); panel?.remove(); }, { once: true });
}

/** The request in a Home pop-up's address (`#connect-page=…` or `#unlock-page=…`), if it is one. */
export function homeLinkRequest(hash, opener) {
  const params = new URLSearchParams(String(hash ?? '').replace(/^#/u, ''));
  const purpose = params.has('connect-page') ? 'connect' : params.has('unlock-page') ? 'unlock' : null;
  if (!purpose || !opener) return null;
  const request = params.get('request'), logId = params.get('log'), from = secureOrigin(params.get('from') ?? '');
  const pageId = params.get(`${purpose}-page`);
  if (!NONCE.test(request ?? '') || !HEX64.test(logId ?? '') || !from || !/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(pageId ?? '')) return null;
  return { purpose, request, logId, origin: from, pageId };
}

/**
 * Answer a page's request in Home: confirm the page asked (it answers `approved` for this exact
 * request), then hand the page log's secret to that page origin and wait until the page used it.
 * `secretFor()` returns the secret (it prepares the link, or reads the one Home keeps).
 */
export function answerHomeLink(win, { purpose, request, logId, origin }, secretFor, { timeoutMs = 60_000 } = {}) {
  const page = win.opener;
  return new Promise((resolve, reject) => {
    const post = payload => page.postMessage({ source: HOME_LINK_SOURCE, logId, request, ...payload }, origin);
    let timer = setTimeout(() => finish(Object.assign(Error('The page did not answer. Start again from the page.'), { code: 'HOME_PAGE_SILENT' })), 8000);
    const finish = (error, value) => {
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      if (error) { try { post({ type: 'error', message: error.message }); } catch {} reject(error); } else resolve(value);
    };
    let sent = false;
    async function onMessage(event) {
      const data = event.data;
      if (event.source !== page || event.origin !== origin || data?.source !== HOME_LINK_SOURCE || data.request !== request || data.logId !== logId) return;
      if (data.type === 'approved' && data.purpose === purpose && !sent) {
        sent = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish(Object.assign(Error('The page did not finish. Try again from the page.'), { code: 'HOME_PAGE_SILENT' })), timeoutMs);
        try { post({ type: 'secret', secret: (await secretFor()).secret }); } catch (error) { finish(error); }
      } else if (data.type === 'done' && sent) finish(null, { done: true });
      else if (data.type === 'failed') finish(Object.assign(Error(typeof data.message === 'string' ? data.message : 'The page could not use Home.'), { code: 'HOME_PAGE_FAILED' }));
    }
    win.addEventListener('message', onMessage);
    post({ type: 'check' });
  });
}
