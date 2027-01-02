// General-purpose browser helper & UI widget for E2EE live local webapp tunnels.
// Works inside ANY Tendril page (home-lab dashboards, Jupyter/ComfyUI, client demos,
// OR the Project Command Center `#/tools/live-preview`).
import {
  TUNNEL_ANNOUNCE_TOPIC,
  TUNNEL_REQ_TOPIC,
  TUNNEL_RES_TOPIC,
  TUNNEL_WS_TOPIC,
  createTunnelClient,
  normalizeTunnelId,
  previewOriginForTunnel,
  sanitizeTunnelPath,
  watchTunnels,
} from '@tendriller/core/tunnel';
import type { TunnelDescriptor, TunnelPeers, TunnelSession } from '@tendriller/core/tunnel';

export {
  TUNNEL_ANNOUNCE_TOPIC,
  TUNNEL_REQ_TOPIC,
  TUNNEL_RES_TOPIC,
  TUNNEL_WS_TOPIC,
  createTunnelClient,
  normalizeTunnelId,
  previewOriginForTunnel,
  sanitizeTunnelPath,
  watchTunnels,
};

export type { TunnelDescriptor, TunnelSession };

const STYLES = `
.tp-root{display:grid;grid-template-rows:auto minmax(0,1fr) auto;background:var(--ds-surface);color:var(--ds-ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;min-height:460px}
.tp-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid var(--ds-line);background:var(--ds-surface-2)}
.tp-group{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.tp-url-form{display:flex;align-items:center;gap:6px;flex:1 1 220px;min-width:160px}
.tp-url{flex:1 1 auto;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.8rem;padding:6px 10px;border-radius:9px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink)}
.tp-select{font:inherit;font-size:.8rem;font-weight:650;padding:5px 9px;border-radius:9px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);max-width:200px}
.tp-btn{font:inherit;font-size:.78rem;font-weight:650;padding:5px 10px;border-radius:8px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);cursor:pointer;white-space:nowrap}
.tp-btn:hover:not(:disabled){border-color:var(--ds-accent);background:var(--ds-surface-2)}
.tp-btn:disabled{opacity:.45;cursor:default}
.tp-btn[aria-pressed="true"]{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent)}
.tp-btn-primary{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent)}
.tp-btn-primary:hover:not(:disabled){filter:brightness(1.07);background:var(--ds-accent)}
.tp-seg{display:inline-flex;border:1px solid var(--ds-line-strong);border-radius:9px;overflow:hidden;background:var(--ds-surface)}
.tp-seg button{border:0;border-radius:0;padding:5px 9px;font-size:.75rem;font-weight:650;background:transparent;color:var(--ds-muted);cursor:pointer}
.tp-seg button[aria-pressed="true"]{background:var(--ds-accent);color:var(--ds-on-accent)}
.tp-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:.73rem;font-weight:700;background:var(--ds-surface);border:1px solid var(--ds-line);color:var(--ds-muted);white-space:nowrap}
.tp-pill[data-tone="ok"]{background:var(--ds-ok-soft);color:var(--ds-ok);border-color:transparent}
.tp-pill[data-tone="warn"]{background:var(--ds-warn-soft);color:var(--ds-warn);border-color:var(--ds-warn-line)}
.tp-pill[data-tone="err"]{background:var(--ds-danger-soft);color:var(--ds-danger);border-color:transparent}
.tp-stage{position:relative;display:flex;justify-content:center;align-items:stretch;background:var(--ds-paper);min-height:420px;overflow:auto;padding:0}
.tp-stage[data-viewport="tablet"],.tp-stage[data-viewport="phone"]{padding:16px}
.tp-frame-wrap{flex:1 1 auto;display:flex;flex-direction:column;min-height:420px;max-width:100%;background:#fff;transition:width .18s ease}
.tp-stage[data-viewport="tablet"] .tp-frame-wrap{flex:0 0 768px;max-width:100%;border:1px solid var(--ds-line-strong);border-radius:14px;overflow:hidden;box-shadow:0 8px 28px rgba(0,0,0,.08)}
.tp-stage[data-viewport="phone"] .tp-frame-wrap{flex:0 0 390px;max-width:100%;border:1px solid var(--ds-line-strong);border-radius:20px;overflow:hidden;box-shadow:0 8px 28px rgba(0,0,0,.1)}
.tp-frame{width:100%;height:clamp(400px,56vh,640px);border:0;display:block;background:#fff}
.tp-empty{padding:36px 24px;max-width:560px;margin:auto;text-align:center;display:grid;gap:12px;color:var(--ds-muted)}
.tp-empty h4{margin:0;color:var(--ds-ink);font-size:1rem}
.tp-empty pre{margin:0;padding:11px 14px;border-radius:10px;background:var(--ds-surface-2);border:1px solid var(--ds-line);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.78rem;text-align:left;overflow-x:auto;color:var(--ds-ink)}
.tp-errors{border-top:1px solid var(--ds-line);background:var(--ds-surface);padding:12px 14px;display:grid;gap:8px}
.tp-errors[hidden]{display:none}
.tp-errors-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.tp-errors-list{display:grid;gap:6px;max-height:170px;overflow-y:auto}
.tp-err-row{padding:8px 10px;border-radius:9px;background:var(--ds-danger-soft);color:var(--ds-danger);font-size:.79rem;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-word}
@media(max-width:720px){.tp-seg{display:none}.tp-frame{height:440px}}
`;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string | null): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
};

/** A tunnel as `watchTunnels` lists it, or one a page names itself. */
export type PreviewTunnel = Partial<TunnelDescriptor> & Pick<TunnelDescriptor, 'tunnelId'>;

/** A runtime or console error the preview captured. */
export type PreviewError = {
  kind?: string;
  path?: string;
  message?: string;
  detail?: string;
};

/** What "Send to agent" passes on. */
export interface PreviewReport {
  tunnel: PreviewTunnel | null;
  path: string;
  errors: PreviewError[];
  markdown: string;
}

export interface PreviewOptions {
  tunnel?: PreviewTunnel | null;
  tunnels?: readonly PreviewTunnel[] | null;
  peers?: TunnelPeers | null;
  previewOrigin?: string | null;
  initialPath?: string;
  mode?: 'bridge' | 'direct';
  emptyCommand?: string;
  targetHandle?: string | null;
  onSendToAgent?: ((report: PreviewReport) => unknown) | null;
  onSelectTunnel?: ((tunnel: PreviewTunnel) => unknown) | null;
  onNavigate?: ((path: string) => unknown) | null;
  onSnapshotFallback?: (() => unknown) | null;
}
/**
 * What the preview origin's bridge page sends; the fields beside `t` depend on it.
 */
export interface BridgeMessage extends PreviewError {
  t: string;
  id: string;
  method?: string;
  headers?: readonly (readonly [string, string])[];
  body?: Uint8Array | ArrayBuffer | null;
  protocols?: readonly string[];
  data?: string | Uint8Array | ArrayBuffer;
  code?: number;
  reason?: string;
  path: string;
}

/**
 * Mount a responsive, E2EE live local webapp preview inside any Tendril page.
 *
 * Uses an isolated `preview-<id>.<domain>` sandbox origin + Service Worker bridge by default
 * (zero cookie/IndexedDB sharing, full `/` root paths, and live WebSocket/HMR tunneling).
 * Set `mode: 'direct'` for single-origin / test fixtures without a separate preview origin.
 */
export function mountTunnelPreview(
  container: HTMLElement,
  session: TunnelSession,
  {
    tunnel = null,
    tunnels = [],
    peers = null,
    previewOrigin = null,
    initialPath = '/',
    mode = 'bridge',
    emptyCommand = 'tendril tunnel start <slug> --port 5173 --cmd "npm run dev"',
    targetHandle = null,
    onSendToAgent = null,
    onSelectTunnel = null,
    onNavigate = null,
    onSnapshotFallback = null,
  }: PreviewOptions = {},
) {
  let activeTunnels: PreviewTunnel[] = Array.isArray(tunnels) && tunnels.length ? [...tunnels] : (tunnel ? [tunnel] : []);
  let currentTunnel: PreviewTunnel | null = tunnel ?? activeTunnels[0] ?? null;
  let currentPath = sanitizeTunnelPath(initialPath || currentTunnel?.basePath || '/');
  let viewport = 'full';
  let consoleErrors: PreviewError[] = [];
  let errorsOpen = false;
  let client: ReturnType<typeof createTunnelClient> | null = null;
  let bridgePort: MessagePort | null = null;
  let bridgeNonce: string | null = null;
  let bridgeOrigin: string | null = null;
  const openResponses = new Map<string, AbortController>(); // the bridge's request id -> its response
  const openWsMap = new Map<string, ReturnType<ReturnType<typeof createTunnelClient>['openWebSocket']>>();
  let destroyed = false;

  const styleEl = document.createElement('style');
  styleEl.textContent = STYLES;
  const root = el('div', 'tp-root');

  const bar = el('div', 'tp-bar');
  const leftGroup = el('div', 'tp-group');
  const tunnelSelect = el('select', 'tp-select');
  tunnelSelect.setAttribute('aria-label', 'Active local tunnel');
  const backBtn = el('button', 'tp-btn', '←');
  backBtn.type = 'button'; backBtn.title = 'Back';
  const fwdBtn = el('button', 'tp-btn', '→');
  fwdBtn.type = 'button'; fwdBtn.title = 'Forward';
  const reloadBtn = el('button', 'tp-btn', '↻');
  reloadBtn.type = 'button'; reloadBtn.title = 'Reload';
  leftGroup.append(tunnelSelect, backBtn, fwdBtn, reloadBtn);

  const urlForm = el('form', 'tp-url-form');
  const urlInput = el('input', 'tp-url');
  urlInput.type = 'text';
  urlInput.value = currentPath;
  urlInput.setAttribute('aria-label', 'Tunneled URL path');
  urlForm.append(urlInput);

  const rightGroup = el('div', 'tp-group');
  const vpSeg = el('div', 'tp-seg');
  const vpBtns = [
    ['full', 'Desktop'],
    ['tablet', 'Tablet'],
    ['phone', 'Phone'],
  ].map(([key, label]) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.vp = key;
    b.setAttribute('aria-pressed', String(viewport === key));
    b.addEventListener('click', () => {
      viewport = key ?? 'desktop';
      stage.dataset.viewport = viewport;
      for (const btn of vpBtns) btn.setAttribute('aria-pressed', String(btn.dataset.vp === viewport));
    });
    vpSeg.append(b);
    return b;
  });

  const statusPill = el('span', 'tp-pill', 'Offline');
  const errToggleBtn = el('button', 'tp-btn', 'Console (0)');
  errToggleBtn.type = 'button';
  errToggleBtn.hidden = true;
  rightGroup.append(vpSeg, statusPill, errToggleBtn);
  bar.append(leftGroup, urlForm, rightGroup);

  const stage = el('div', 'tp-stage');
  stage.dataset.viewport = viewport;
  const frameWrap = el('div', 'tp-frame-wrap');
  const iframe = el('iframe', 'tp-frame');
  iframe.setAttribute('title', 'Live E2EE tunneled preview');
  frameWrap.append(iframe);
  const emptyBox = el('div', 'tp-empty');
  stage.append(frameWrap, emptyBox);

  const errorsBox = el('div', 'tp-errors');
  errorsBox.hidden = true;
  const errorsHead = el('div', 'tp-errors-head');
  const errorsTitle = el('strong', '', 'Captured runtime & console errors');
  const errorsActions = el('div', 'tp-group');
  const clearErrBtn = el('button', 'tp-btn', 'Clear');
  clearErrBtn.type = 'button';
  const sendErrBtn = el('button', 'tp-btn tp-btn-primary', targetHandle ? `Send to @${targetHandle}` : 'Send to agent');
  sendErrBtn.type = 'button';
  errorsActions.append(clearErrBtn, sendErrBtn);
  errorsHead.append(errorsTitle, errorsActions);
  const errorsList = el('div', 'tp-errors-list');
  errorsBox.append(errorsHead, errorsList);

  root.append(bar, stage, errorsBox);
  container.replaceChildren(styleEl, root);

  function renderErrors(): void {
    const count = consoleErrors.length;
    errToggleBtn.hidden = count === 0;
    errToggleBtn.textContent = `Errors (${count})`;
    errToggleBtn.setAttribute('aria-pressed', String(errorsOpen));
    errorsBox.hidden = !errorsOpen || count === 0;
    sendErrBtn.hidden = typeof onSendToAgent !== 'function';
    sendErrBtn.textContent = (currentTunnel?.handle || targetHandle)
      ? `Send to @${currentTunnel?.handle || targetHandle}`
      : 'Send to agent';
    errorsList.replaceChildren();
    for (const err of consoleErrors.slice(-12)) {
      const row = el('div', 'tp-err-row');
      row.textContent = `[${err.kind || 'error'} @ ${err.path || currentPath}] ${err.message}${err.detail ? `\n${err.detail}` : ''}`;
      errorsList.append(row);
    }
  }

  function recordError(err: PreviewError): void {
    consoleErrors.push(err);
    if (consoleErrors.length > 50) consoleErrors.splice(0, consoleErrors.length - 50);
    renderErrors();
  }

  function updateStatusPill(): void {
    if (!currentTunnel) {
      statusPill.textContent = 'Offline';
      delete statusPill.dataset.tone;
      return;
    }
    const st = client?.stats?.();
    const lane = st?.transport === 'webrtc' ? 'P2P · E2EE' : 'E2EE';
    const lat = st?.latencyMs ? ` · ${st.latencyMs}ms` : '';
    const hostLabel = currentTunnel.hostname ? `${currentTunnel.hostname}:` : 'localhost:';
    statusPill.textContent = `Live · ${hostLabel}${currentTunnel.port ?? '?'} · ${lane}${lat}`;
    statusPill.dataset.tone = 'ok';
  }

  function teardownConnection(): void {
    for (const ws of openWsMap.values()) { try { ws.close(); } catch {} }
    openWsMap.clear();
    openResponses.clear(); // the client's close ends each
    if (bridgePort) { try { bridgePort.close(); } catch {} bridgePort = null; }
    if (client) { try { client.close(); } catch {} client = null; }
    bridgeNonce = null;
    bridgeOrigin = null;
  }

  const tunnelKey = (tunnel: PreviewTunnel): string => tunnel.key ?? JSON.stringify([tunnel.peer, tunnel.tunnelId, tunnel.relayKey]);
  function renderTunnelSelect(): void {
    tunnelSelect.replaceChildren();
    if (!activeTunnels.length) {
      tunnelSelect.hidden = true;
      return;
    }
    tunnelSelect.hidden = activeTunnels.length === 1;
    for (const t of activeTunnels) {
      const opt = el('option', '', `${t.title || t.tunnelId}${t.port ? ` (:${t.port})` : ''}${t.hostname ? ` · ${t.hostname}` : ''}`);
      opt.value = tunnelKey(t);
      tunnelSelect.append(opt);
    }
    if (currentTunnel) tunnelSelect.value = tunnelKey(currentTunnel);
  }

  function renderOffline(): void {
    teardownConnection();
    frameWrap.hidden = true;
    emptyBox.hidden = false;
    urlInput.disabled = true;
    backBtn.disabled = true;
    fwdBtn.disabled = true;
    reloadBtn.disabled = true;
    updateStatusPill();
    emptyBox.replaceChildren(
      el('h4', '', 'No live local tunnel connected'),
      el('p', '', 'Start any local web server (`npm run dev`, Storybook, Jupyter, ComfyUI, Grafana) and tunnel it end-to-end encrypted straight into this Tendril:'),
      el('pre', '', emptyCommand),
    );
    if (typeof onSnapshotFallback === 'function') {
      const snapBtn = el('button', 'tp-btn tp-btn-primary', 'Open last frozen CAS snapshot');
      snapBtn.type = 'button';
      snapBtn.style.justifySelf = 'center';
      snapBtn.addEventListener('click', () => onSnapshotFallback());
      emptyBox.append(snapBtn);
    }
  }

  // Direct single-origin / test mode: fetches HTML over E2EE `client.fetch()` and renders
  // inside a sandboxed `srcdoc` frame (no separate preview domain required).
  async function loadDirectPath(path: string): Promise<void> {
    const from = client;
    if (!from) return;
    currentPath = sanitizeTunnelPath(path);
    urlInput.value = currentPath;
    statusPill.textContent = 'Loading…';
    statusPill.dataset.tone = 'warn';
    try {
      const res = await from.fetch({ method: 'GET', path: currentPath, headers: [['accept', 'text/html,*/*']] });
      if (client !== from) return;
      updateStatusPill();
      const html = new TextDecoder().decode(res.body);
      // Inject lightweight console/nav tap into srcdoc frame (isolated opaque origin: allow-scripts only).
      const directShim = `<script>(function(){
        var p=function(m){try{parent.postMessage(Object.assign({__tendrilDirect:1,nonce:${JSON.stringify(bridgeNonce)}},m),'*');}catch(_){}};
        var oe=console.error;console.error=function(){p({t:'console',kind:'console.error',message:[].map.call(arguments,String).join(' '),path:${JSON.stringify(currentPath)}});return oe.apply(this,arguments);};
        addEventListener('error',function(e){p({t:'console',kind:'error',message:e.message||'Error',path:${JSON.stringify(currentPath)}});});
        document.addEventListener('click',function(e){
          var a=e.target&&e.target.closest&&e.target.closest('a[href]');
          if(!a)return;var h=a.getAttribute('href')||'';
          if(h.startsWith('/')&&!h.startsWith('//')){e.preventDefault();p({t:'nav_click',path:h});}
        });
      })();</script>`;
      const injected = /<head\b[^>]*>/i.test(html)
        ? html.replace(/<head\b[^>]*>/i, m => m + directShim)
        : directShim + html;
      iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
      iframe.srcdoc = injected;
      onNavigate?.(currentPath);
    } catch (err) {
      // Closing a connection refuses its requests: that says nothing of the one shown now
      if (client !== from) return;
      statusPill.textContent = 'Error';
      statusPill.dataset.tone = 'err';
      recordError({ kind: 'tunnel', message: (err as Error).message || 'Tunnel request failed', path: currentPath });
    }
  }

  function handleWindowMessage(ev: MessageEvent): void {
    if (destroyed) return;
    const d = ev.data as Record<string, unknown> | null | undefined;
    if (!d || ev.source !== iframe.contentWindow) return;

    // Direct mode telemetry from sandboxed `srcdoc` frame (verified by per-mount nonce).
    if (mode === 'direct' && d.__tendrilDirect && d.nonce === bridgeNonce) {
      if (d.t === 'console') recordError(d as PreviewError);
      else if (d.t === 'nav_click' && typeof d.path === 'string') void loadDirectPath(d.path);
      return;
    }

    // Isolated preview origin bridge handshake (strict origin + nonce check!).
    if (d.t === 'tendril_tunnel_ready' && bridgeOrigin && ev.origin === bridgeOrigin && d.nonce === bridgeNonce && client && currentTunnel && !bridgePort) {
      const ch = new MessageChannel();
      const port = bridgePort = ch.port1;
      const connected = client;
      const post = (message: Record<string, unknown>, transfer: Transferable[] = []): void => { if (bridgePort === port) port.postMessage(message, transfer); };
      port.onmessage = async msgEv => {
        const m = msgEv.data as BridgeMessage | null | undefined;
        if (!m || bridgePort !== port) return;
        if (m.t === 'http_req') {
          const abort = new AbortController();
          openResponses.set(m.id, abort);
          let answered = false;
          try {
            const res = await connected.stream({
              method: m.method,
              path: m.path,
              headers: m.headers,
              body: m.body,
              signal: abort.signal,
            });
            answered = true;
            updateStatusPill();
            if (res.error || res.status >= 500) {
              recordError({ kind: `HTTP ${res.status}`, message: `${m.method} ${m.path}`, path: m.path });
            }
            post({ t: 'http_res', id: m.id, status: res.status, headers: res.headers });
            const reader = res.body.getReader();
            for (let part = await reader.read(); !part.done; part = await reader.read()) {
              const data = part.value.slice();
              post({ t: 'http_data', id: m.id, data }, [data.buffer]);
            }
            post({ t: 'http_end', id: m.id });
          } catch (err) {
            if (abort.signal.aborted) return; // The app wanted no more of it
            const message = (err as Error).message || 'Tunnel request failed';
            if (!answered) {
              post({ t: 'http_res', id: m.id, status: 504, headers: [['content-type', 'text/plain; charset=utf-8']] });
              post({ t: 'http_data', id: m.id, data: new TextEncoder().encode(message) });
            }
            post({ t: 'http_end', id: m.id, ...(answered ? { error: message } : {}) });
          } finally { openResponses.delete(m.id); }
        } else if (m.t === 'http_cancel') {
          openResponses.get(m.id)?.abort();
        } else if (m.t === 'ws_open') {
          const handle = connected.openWebSocket(m.path, m.protocols, {
            onOpen: ({ protocol }) => post({ t: 'ws', id: m.id, ev: 'open', protocol }),
            onMessage: ({ data, binary }) => post({ t: 'ws', id: m.id, ev: 'message', data, binary }),
            onError: message => post({ t: 'ws', id: m.id, ev: 'error', message }),
            onClose: ({ code, reason }) => {
              openWsMap.delete(m.id);
              post({ t: 'ws', id: m.id, ev: 'close', code, reason });
            },
          });
          openWsMap.set(m.id, handle);
        } else if (m.t === 'ws_send') {
          openWsMap.get(m.id)?.send(m.data as string | Uint8Array | ArrayBuffer); // a `ws_send` carries it
        } else if (m.t === 'ws_close') {
          const h = openWsMap.get(m.id);
          openWsMap.delete(m.id);
          h?.close(m.code, m.reason);
        } else if (m.t === 'nav' && typeof m.path === 'string') {
          currentPath = m.path;
          urlInput.value = currentPath;
          onNavigate?.(currentPath);
        } else if (m.t === 'console') {
          recordError(m);
        } else if (m.t === 'bridge_ready') {
          updateStatusPill();
        } else if (m.t === 'bridge_error') {
          statusPill.textContent = 'Sandbox error';
          statusPill.dataset.tone = 'err';
          recordError({ kind: 'sandbox', message: m.message || 'Bridge error', path: currentPath });
        }
      };
      bridgePort.start();
      iframe.contentWindow?.postMessage(
        { t: 'tendril_tunnel_bind', nonce: bridgeNonce, tunnelId: currentTunnel.tunnelId },
        bridgeOrigin,
        [ch.port2],
      );
    }
  }
  window.addEventListener('message', handleWindowMessage);

  function connectTunnel(nextTunnel: PreviewTunnel | null, nextPath: string | null = null): void {
    teardownConnection();
    currentTunnel = nextTunnel;
    renderTunnelSelect();
    if (!currentTunnel) {
      renderOffline();
      return;
    }
    currentPath = sanitizeTunnelPath(nextPath || currentTunnel.basePath || '/');
    urlInput.value = currentPath;
    urlInput.disabled = false;
    backBtn.disabled = false;
    fwdBtn.disabled = false;
    reloadBtn.disabled = false;
    emptyBox.hidden = true;
    frameWrap.hidden = false;
    statusPill.textContent = 'Connecting…';
    statusPill.dataset.tone = 'warn';

    client = createTunnelClient(session, {
      tunnelId: currentTunnel.tunnelId,
      peer: currentTunnel.peer || null,
      relayKey: currentTunnel.relayKey ?? null,
      ...(peers ? { peers } : {}),
    });
    bridgeNonce = crypto.randomUUID().replace(/-/g, '');

    if (mode === 'direct') {
      void loadDirectPath(currentPath);
      return;
    }

    bridgeOrigin = previewOriginForTunnel(currentTunnel.tunnelId, { previewOrigin, instanceId: bridgeNonce.slice(0, 24) });
    iframe.removeAttribute('srcdoc');
    iframe.removeAttribute('sandbox');
    const frag = new URLSearchParams({
      nonce: bridgeNonce,
      parent: location.origin,
      path: currentPath,
    }).toString();
    iframe.src = `${bridgeOrigin}/_tendril/tunnel-bridge.html#${frag}`;
  }

  tunnelSelect.addEventListener('change', () => {
    const next = activeTunnels.find(t => tunnelKey(t) === tunnelSelect.value) ?? null;
    if (next) {
      onSelectTunnel?.(next);
      connectTunnel(next);
    }
  });

  urlForm.addEventListener('submit', ev => {
    ev.preventDefault();
    let targetPath: string;
    try { targetPath = sanitizeTunnelPath(urlInput.value.trim() || '/'); }
    catch { targetPath = '/'; }
    currentPath = targetPath;
    urlInput.value = currentPath;
    if (mode === 'direct') void loadDirectPath(currentPath);
    else bridgePort?.postMessage({ t: 'nav_go', path: currentPath });
  });

  reloadBtn.addEventListener('click', () => {
    if (mode === 'direct') void loadDirectPath(currentPath);
    else bridgePort?.postMessage({ t: 'nav_reload' });
  });
  backBtn.addEventListener('click', () => bridgePort?.postMessage({ t: 'nav_back' }));
  fwdBtn.addEventListener('click', () => bridgePort?.postMessage({ t: 'nav_forward' }));
  errToggleBtn.addEventListener('click', () => { errorsOpen = !errorsOpen; renderErrors(); });
  clearErrBtn.addEventListener('click', () => { consoleErrors = []; errorsOpen = false; renderErrors(); });
  sendErrBtn.addEventListener('click', () => {
    if (!consoleErrors.length || typeof onSendToAgent !== 'function') return;
    const summaryLines = consoleErrors.slice(-6).map(e => `- \`${e.kind || 'error'}\` on \`${e.path || currentPath}\`: ${e.message}`).join('\n');
    const markdown = `Captured ${consoleErrors.length} runtime error${consoleErrors.length === 1 ? '' : 's'} in live preview (**${currentTunnel?.title || 'Live Preview'}**, \`${currentPath}\`):\n\n${summaryLines}`;
    onSendToAgent({
      tunnel: currentTunnel,
      path: currentPath,
      errors: [...consoleErrors],
      markdown,
    });
  });

  renderErrors();
  if (currentTunnel) connectTunnel(currentTunnel, currentPath);
  else renderOffline();

  return Object.freeze({
    update({
      tunnels: nextTunnels,
      tunnel: nextTunnel,
      targetHandle: nextHandle,
    }: {
      tunnels?: readonly PreviewTunnel[] | null;
      tunnel?: PreviewTunnel | null;
      targetHandle?: string | null;
    } = {}): void {
      if (nextHandle !== undefined) targetHandle = nextHandle;
      if (Array.isArray(nextTunnels)) activeTunnels = [...nextTunnels];
      const active = currentTunnel;
      const preferred = nextTunnel
        ?? (active ? activeTunnels.find(t => tunnelKey(t) === tunnelKey(active)) : null)
        ?? activeTunnels[0]
        ?? null;
      renderTunnelSelect();
      renderErrors();
      if (!preferred && currentTunnel) {
        // Forget it, so the pill reads offline and the same tunnel reconnects when it is back
        currentTunnel = null;
        renderOffline();
      } else if (preferred && (!currentTunnel || tunnelKey(preferred) !== tunnelKey(currentTunnel))) {
        connectTunnel(preferred);
      } else {
        updateStatusPill();
      }
    },
    navigate(path: string): void {
      const clean = sanitizeTunnelPath(path);
      currentPath = clean;
      urlInput.value = clean;
      if (mode === 'direct') void loadDirectPath(clean);
      else bridgePort?.postMessage({ t: 'nav_go', path: clean });
    },
    unmount(): void {
      destroyed = true;
      window.removeEventListener('message', handleWindowMessage);
      teardownConnection();
      container.replaceChildren();
    },
  });
}
