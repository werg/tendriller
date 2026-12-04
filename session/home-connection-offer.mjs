import {attachChildHomeUnlock, HOME_UNLOCK_SOURCE} from './home-unlock.mjs';

/** Offer a connection after local admission, without delaying page startup or changing its URL. */
export function offerHomeConnection(session, configuration, win = globalThis) {
  const doc = win.document;
  if (!doc?.body || !configuration?.page_url || configuration.homeSetup || !session.extensions?.subscribe) return;
  if (doc.getElementById('tendril-private-shell')) {
    doc.addEventListener('tendril:private-ready', () => offerHomeConnection(session, configuration, win),
      {once:true, signal:session.signal});
    return;
  }
  const pageBase = win.tendril?.identity?.base || new URL(configuration.page_url, win.location.href).pathname;
  const endpoint = new URL('_tendril/home-connection', new URL(pageBase.replace(/\/?$/u, '/'), win.location.origin));
  if (endpoint.origin !== win.location.origin) return;
  let panel, popup, timer, bridge, attempted = false, pending, state, disposed = false, connected = false;
  const key = () => 'tendril:home-offer:' + state.logId + ':' + state.publicKey;
  function savedChoice() { try { return win.localStorage.getItem(key()); } catch { return null; } }
  function remember(value) { try { win.localStorage.setItem(key(), value); } catch {} }
  function cancel() {
    clearInterval(timer);
    win.removeEventListener('message', message);
    bridge?.close();
    bridge = pending = popup = undefined;
  }
  function message(event) {
    const data = event.data;
    if (!pending || event.origin !== pending.origin || event.source !== popup || data?.source !== HOME_UNLOCK_SOURCE ||
        data.arrivalNonce !== pending.nonce || data.logId !== state.logId) return;
    if (data.type === 'connect-check') {
      popup.postMessage({...data, type:'connect-approved'}, pending.origin);
    } else if (data.type === 'enroll-start' && !bridge && data.fragment?.startsWith('#home-enroll=')) {
      bridge = attachChildHomeUnlock(session, win, data.fragment, {homeWindow:popup, expectedHomeOrigin:pending.origin,
        onConnected:() => { connected = true; remember('connected'); pending.success(); cancel(); },
        onError:error => pending?.failed(error.message),
      });
    } else if (data.type === 'connect-error') pending.failed('Could not connect. Try again from this page.');
  }
  async function check(next) {
    state = next;
    if (!state?.canConnectHome || (state.homeSharing && savedChoice() !== 'connecting')) {
      if ((!pending && !connected) || state?.phase !== 'admitted' || !state.administrator) { cancel(); panel?.remove(); }
      return;
    }
    if (attempted || win.navigator?.onLine === false) return;
    if (savedChoice() === 'dismissed') return;
    attempted = true;
    const response = await win.fetch(endpoint, {credentials:'same-origin'});
    const offer = response.ok && await response.json();
    if (!offer || disposed || !state?.canConnectHome || (state.homeSharing && savedChoice() !== 'connecting')) return;
    const home = new URL(offer.homeUrl);
    const button = doc.createElement('button'), dismiss = doc.createElement('button'), status = doc.createElement('span');
    button.type = dismiss.type = 'button';
    button.textContent = 'Connect to Home';
    dismiss.textContent = 'Dismiss';
    panel = doc.createElement('aside');
    panel.setAttribute('aria-label', 'Personal Home access');
    panel.style.cssText = 'position:fixed;bottom:1rem;right:1rem;max-width:calc(100vw - 2rem);z-index:1000;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;padding:.8rem;border:1px solid GrayText;border-radius:.75rem;background:Canvas;color:CanvasText;font:normal .9rem system-ui;box-sizing:border-box';
    status.setAttribute('role','status');
    dismiss.onclick = () => { remember('dismissed'); cancel(); panel.remove(); };
    button.onclick = () => {
      const nonce = win.crypto.randomUUID().replaceAll('-', '');
      home.hash = new URLSearchParams({'connect-page':offer.pageId, request:nonce, from:win.location.origin}).toString();
      popup = win.open(home.href, '_blank');
      if (!popup) { status.textContent = 'Allow pop-ups to connect this Tendril.'; return; }
      const failed = text => { cancel(); button.disabled = false; status.textContent = text; };
      pending = {origin:home.origin, nonce, failed, success:() => { button.remove(); status.textContent = 'Connected to Home'; }};
      remember('connecting');
      button.disabled = true;
      status.textContent = 'Connecting…';
      win.addEventListener('message', message);
      timer = setInterval(() => { if (popup?.closed) failed('Home closed before confirming.'); }, 500);
    };
    panel.append(button, dismiss, status);
    doc.body.append(panel);
  }
  let live = false;
  const run = value => { void check(value).catch(() => { attempted = false; }); };
  const stop = session.extensions.subscribe(message => {
    if (message?.topic === 'admission') { live = true; run(message.state); }
  });
  void session.extensions.call('admission.state', []).then(value => { if (!live && !disposed) run(value); }).catch(() => {});
  win.addEventListener('online', () => { if (!panel && state) { attempted = false; run(state); } }, {signal:session.signal});
  session.signal?.addEventListener('abort', () => { disposed = true; stop?.(); cancel(); panel?.remove(); }, {once:true});
}
