import { branded } from "./brand";
/**
 * Stateless, zero-cookie isolated preview sandbox origin (`preview-<id>.<PAGE_BASE_DOMAIN>`
 * or `preview-<id>.localhost`) for end-to-end encrypted live local webapp tunnels.
 *
 * Security model:
 * - Served ONLY on reserved `preview` / `preview-*` labels under `PAGE_BASE_DOMAIN` (or loopback
 *   `*.localhost`), strictly separate from Tendriller's service origin and every Tendril page origin.
 * - Zero Tendriller auth cookies, zero access to any Tendril's IndexedDB or epoch keys.
 * - The host stays 100% blind: `tunnel-bridge.html` and `tunnel-sw.js` are generic static shims.
 *   All tunneled HTTP & WebSocket bytes travel exclusively over the parent Tendril's E2EE
 *   Chronolog peer session via `MessageChannel`.
 */
import type { Env } from "./env";
import { parsePageHostLabel } from "./urls";

const PREVIEW_LABEL_RE = /^preview(?:-[a-z0-9]{1,24})?$/;

export function isTunnelPreviewHost(url: URL, env: Env): boolean {
  const host = url.hostname.toLowerCase();
  if (/^preview(?:-[a-z0-9]{1,24})?\.localhost$/.test(host)) return true;
  const label = parsePageHostLabel(url, env);
  return label !== null && PREVIEW_LABEL_RE.test(label);
}

const PREVIEW_HTML_SHIM = `<script>(function(){
if(window.__tendrilTunnelShim)return;
window.__tendrilTunnelShim=true;
var P=window.parent;
if(!P||P===window)return;
var post=function(m){try{P.postMessage(Object.assign({__tendrilTunnelInner:1},m),location.origin);}catch(_){}};
var reportNav=function(){post({t:'nav',path:location.pathname+location.search+location.hash,title:document.title||''});};
var reportErr=function(kind,message,detail){post({t:'console',level:'error',kind:kind,message:String(message||'').slice(0,2000),detail:String(detail||'').slice(0,4000),path:location.pathname+location.search,at:Date.now()});};

// 1. History & title tracking for the parent URL bar.
var origPush=history.pushState,origReplace=history.replaceState;
history.pushState=function(){var r=origPush.apply(this,arguments);reportNav();return r;};
history.replaceState=function(){var r=origReplace.apply(this,arguments);reportNav();return r;};
addEventListener('popstate',reportNav);
addEventListener('hashchange',reportNav);
addEventListener('DOMContentLoaded',reportNav,{once:true});
addEventListener('load',reportNav,{once:true});

// 2. Console & uncaught runtime error tap for one-click "Send to @agent".
var origErr=console.error;
console.error=function(){
  try{
    var msg=[].map.call(arguments,function(a){
      if(a&&typeof a==='object'){if(a.stack)return a.stack;try{return JSON.stringify(a);}catch(_){}}
      return String(a);
    }).join(' ');
    reportErr('console.error',msg,'');
  }catch(_){}
  return origErr.apply(this,arguments);
};
addEventListener('error',function(e){
  reportErr('error',e.message||'Uncaught error',e.error&&e.error.stack?e.error.stack:(e.filename?e.filename+':'+e.lineno:''));
});
addEventListener('unhandledrejection',function(e){
  var r=e.reason;
  reportErr('unhandledrejection',r&&r.message?r.message:String(r||'Unhandled rejection'),r&&r.stack?r.stack:'');
});

// 3. WebSocket shim so Vite HMR / Next Fast Refresh / live-reload tunnel over E2EE peer link!
var NativeWS=window.WebSocket;
var sockets=new Map();
var seq=0;
window.addEventListener('message',function(ev){
  if(ev.origin!==location.origin||!ev.data||!ev.data.__tendrilTunnelOuter)return;
  var d=ev.data;
  if(d.t==='ws'){
    var s=sockets.get(d.id);
    if(!s)return;
    s._handle(d);
  }
});
function TunneledWebSocket(rawUrl,protocols){
  var u;
  try{u=new URL(String(rawUrl),location.href);}catch(_){throw new DOMException('Invalid WebSocket URL','SyntaxError');}
  var sameHost=u.hostname===location.hostname||u.hostname==='localhost'||u.hostname==='127.0.0.1';
  if(!sameHost&&NativeWS)return protocols!==undefined?new NativeWS(rawUrl,protocols):new NativeWS(rawUrl);
  this._id='w-'+(++seq)+'-'+Math.random().toString(36).slice(2,8);
  this.url=u.href;
  this.readyState=0;
  this.bufferedAmount=0;
  this.extensions='';
  this.protocol='';
  this.binaryType='blob';
  this.onopen=null;this.onmessage=null;this.onerror=null;this.onclose=null;
  this._listeners=Object.create(null);
  sockets.set(this._id,this);
  var protos=typeof protocols==='string'?[protocols]:Array.isArray(protocols)?protocols:[];
  post({t:'ws_open',id:this._id,path:u.pathname+u.search,protocols:protos});
}
TunneledWebSocket.CONNECTING=0;TunneledWebSocket.OPEN=1;TunneledWebSocket.CLOSING=2;TunneledWebSocket.CLOSED=3;
TunneledWebSocket.prototype.CONNECTING=0;TunneledWebSocket.prototype.OPEN=1;TunneledWebSocket.prototype.CLOSING=2;TunneledWebSocket.prototype.CLOSED=3;
TunneledWebSocket.prototype.addEventListener=function(type,fn){(this._listeners[type]=this._listeners[type]||[]).push(fn);};
TunneledWebSocket.prototype.removeEventListener=function(type,fn){var l=this._listeners[type];if(l)this._listeners[type]=l.filter(function(f){return f!==fn;});};
TunneledWebSocket.prototype.dispatchEvent=function(ev){
  var fn=this['on'+ev.type];if(typeof fn==='function')try{fn.call(this,ev);}catch(_){}
  var l=this._listeners[ev.type]||[];for(var i=0;i<l.length;i++)try{l[i].call(this,ev);}catch(_){}
  return true;
};
TunneledWebSocket.prototype.send=function(data){
  if(this.readyState!==1)throw new DOMException('WebSocket is not open','InvalidStateError');
  if(typeof data==='string'){post({t:'ws_send',id:this._id,data:data,binary:false});}
  else if(data instanceof ArrayBuffer){post({t:'ws_send',id:this._id,data:new Uint8Array(data),binary:true});}
  else if(ArrayBuffer.isView(data)){post({t:'ws_send',id:this._id,data:new Uint8Array(data.buffer,data.byteOffset,data.byteLength),binary:true});}
  else if(typeof Blob!=='undefined'&&data instanceof Blob){
    var self=this;data.arrayBuffer().then(function(buf){post({t:'ws_send',id:self._id,data:new Uint8Array(buf),binary:true});});
  }
};
TunneledWebSocket.prototype.close=function(code,reason){
  if(this.readyState>=2)return;
  this.readyState=2;
  post({t:'ws_close',id:this._id,code:typeof code==='number'?code:1000,reason:String(reason||'')});
};
TunneledWebSocket.prototype._handle=function(d){
  if(d.ev==='open'){
    this.readyState=1;this.protocol=d.protocol||'';
    this.dispatchEvent(new Event('open'));
  }else if(d.ev==='message'){
    var payload=d.data;
    if(d.binary){
      var u8=payload instanceof Uint8Array?payload:new Uint8Array(payload||0);
      payload=this.binaryType==='arraybuffer'?u8.buffer.slice(u8.byteOffset,u8.byteOffset+u8.byteLength):new Blob([u8]);
    }
    this.dispatchEvent(new MessageEvent('message',{data:payload}));
  }else if(d.ev==='error'){
    this.dispatchEvent(new Event('error'));
  }else if(d.ev==='close'){
    sockets.delete(this._id);
    this.readyState=3;
    this.dispatchEvent(new CloseEvent('close',{code:d.code||1000,reason:d.reason||'',wasClean:(d.code||1000)===1000}));
  }
};
window.WebSocket=TunneledWebSocket;
})();</script>`;

const TUNNEL_SW_JS = `// Stateless Tendriller E2EE Live Tunnel Preview Service Worker.
const BRIDGE_PATH = '/_tendril/tunnel-bridge.html';
const SW_PATH = '/_tendril/tunnel-sw.js';
const HTML_SHIM = ${JSON.stringify(PREVIEW_HTML_SHIM)};
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

let tunnelPort = null;
let bridgeClientId = null;
const appClients = new Set();
let initialPath = null;
let reqSeq = 0;
const pending = new Map();
const memCache = new Map(); // path -> { status, headers, bytes, etag, size }
let memCacheBytes = 0;

function clearCache() {
  memCache.clear();
  memCacheBytes = 0;
}

function cachePut(path, entry) {
  if (entry.size > 4 * 1024 * 1024) return;
  const old = memCache.get(path);
  if (old) { memCacheBytes -= old.size; memCache.delete(path); }
  while (memCacheBytes + entry.size > MAX_CACHE_BYTES && memCache.size > 0) {
    const oldestKey = memCache.keys().next().value;
    const oldest = memCache.get(oldestKey);
    memCache.delete(oldestKey);
    if (oldest) memCacheBytes -= oldest.size;
  }
  memCache.set(path, entry);
  memCacheBytes += entry.size;
}

function injectHtmlShim(bytes) {
  const html = new TextDecoder().decode(bytes);
  const headMatch = /<head\\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return new TextEncoder().encode(html.slice(0, idx) + HTML_SHIM + html.slice(idx));
  }
  return new TextEncoder().encode(HTML_SHIM + html);
}

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', ev => { ev.waitUntil(self.clients.claim()); });

self.addEventListener('message', ev => {
  const data = ev.data || {};
  if (data.t === 'claim') {
    ev.waitUntil(self.clients.claim().then(() => {
      ev.ports[0]?.postMessage({ t: 'claimed' });
    }));
    return;
  }
  if (data.t === 'clear_cache' && ev.source?.id === bridgeClientId) {
    clearCache();
    ev.ports[0]?.postMessage({ t: 'cleared' });
    return;
  }
  if (data.t === 'bind_tunnel' && ev.ports[0] && !tunnelPort && ev.source?.id
    && new URL(ev.source.url).pathname === BRIDGE_PATH
    && typeof data.initialPath === 'string' && data.initialPath.startsWith('/') && !data.initialPath.startsWith('//')) {
    bridgeClientId = ev.source.id;
    const initial = new URL(data.initialPath, self.location.origin);
    initialPath = initial.pathname + initial.search;
    tunnelPort = ev.ports[0];
    tunnelPort.onmessage = msgEv => {
      const m = msgEv.data;
      if (!m || m.t !== 'http_res') return;
      const waiter = pending.get(m.id);
      if (!waiter) return;
      pending.delete(m.id);
      clearTimeout(waiter.timer);
      waiter.resolve(m);
    };
    tunnelPort.start?.();
    ev.ports[1]?.postMessage({ t: 'bound' });
  }
});

self.addEventListener('fetch', ev => {
  const req = ev.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === BRIDGE_PATH || url.pathname === SW_PATH) return;

  ev.respondWith((async () => {
    if (!tunnelPort) {
      return new Response('Waiting for Tendril E2EE tunnel bridge…', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    const method = req.method.toUpperCase();
    const path = url.pathname + url.search;
    const navigating = req.mode === 'navigate' && !!ev.resultingClientId;
    const isInitial = navigating && initialPath === path;
    const fromApp = appClients.has(ev.clientId) || appClients.has(ev.replacesClientId);
    const fromBridge = navigating && ev.clientId === bridgeClientId;
    if (!fromApp && !fromBridge && !isInitial) return new Response('Preview client is disconnected.', { status: 403 });
    if (navigating) {
      initialPath = null;
      if (appClients.size >= 128) appClients.delete(appClients.values().next().value);
      appClients.add(ev.resultingClientId);
    }
    const reqHeaders = [];
    for (const [k, v] of req.headers.entries()) reqHeaders.push([k, v]);

    const cacheable = method === 'GET' && !req.headers.has('authorization') && !req.headers.has('cookie');
    const cached = cacheable ? memCache.get(path) : null;
    if (cached && cached.etag && !req.headers.has('if-none-match')) {
      reqHeaders.push(['if-none-match', cached.etag]);
    }

    let body = null;
    if (!['GET', 'HEAD'].includes(method)) {
      const buf = await req.arrayBuffer();
      if (buf.byteLength) body = new Uint8Array(buf);
    }

    const id = 'sw-' + (++reqSeq);
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Tunnel response timed out'));
      }, 35_000);
      pending.set(id, { resolve, reject, timer });
      try {
        tunnelPort.postMessage(
          { t: 'http_req', id, method, path, headers: reqHeaders, body },
          body ? [body.buffer] : [],
        );
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    }).catch(err => ({
      status: 504,
      headers: [['content-type', 'text/plain; charset=utf-8']],
      body: new TextEncoder().encode(err.message || 'Tunnel request failed'),
    }));

    if (res.status === 304 && cached) {
      const headers = new Headers(cached.headers);
      let outBytes = cached.bytes;
      if (/^text\\/html\\b/i.test(headers.get('content-type') || '')) outBytes = injectHtmlShim(outBytes);
      return new Response(outBytes, { status: cached.status, headers });
    }

    const outHeaders = new Headers();
    for (const [k, v] of (res.headers || [])) {
      try { outHeaders.append(k, v); } catch {}
    }
    let outBytes = res.body instanceof Uint8Array ? res.body : new Uint8Array(res.body || 0);
    const ct = outHeaders.get('content-type') || '';

    if (cacheable && res.status === 200 && !outHeaders.has('set-cookie') && !outHeaders.has('vary')) {
      const etag = outHeaders.get('etag');
      const cc = outHeaders.get('cache-control') || '';
      if (!/no-store|private/i.test(cc) && (etag || /immutable/i.test(cc))) {
        cachePut(path, { status: res.status, headers: res.headers || [], bytes: outBytes.slice(), etag, size: outBytes.byteLength });
      }
    }

    if (/^text\\/html\\b/i.test(ct) && method !== 'HEAD') {
      outBytes = injectHtmlShim(outBytes);
    }
    const status = typeof res.status === 'number' && res.status >= 100 && res.status <= 599 ? res.status : 502;
    const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
    return new Response(nullBody ? null : outBytes, { status, headers: outHeaders });
  })());
});
`;

const TUNNEL_BRIDGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Tendril Live Preview</title>
<style>
html,body{margin:0;height:100%;background:#faf8f4;color:#141817;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;overflow:hidden}
#status{display:grid;place-items:center;height:100%;padding:24px;text-align:center;color:#55605b}
#app{position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;display:none}
</style>
</head>
<body>
<div id="status">Connecting to encrypted local tunnel…</div>
<iframe id="app" title="Tunneled local application"></iframe>
<script>
(async function(){
  var params = new URLSearchParams((location.hash || '').replace(/^#/, ''));
  var nonce = params.get('nonce') || '';
  var parentOrigin = params.get('parent') || '';
  var initialPath = params.get('path') || '/';
  if (!initialPath.startsWith('/') || initialPath.startsWith('//')) initialPath = '/';
  var statusEl = document.getElementById('status');
  var appFrame = document.getElementById('app');

  function validOrigin(o) {
    try {
      var u = new URL(o);
      return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname.endsWith('.localhost')));
    } catch (_) { return false; }
  }
  if (!nonce || !validOrigin(parentOrigin) || !window.parent || window.parent === window) {
    statusEl.textContent = 'Open this isolated preview sandbox from your Tendriller page.';
    return;
  }

  var parentPort = null;
  var swReady = false;
  var boundTunnelId = null;

  async function ensureSw() {
    if (!('serviceWorker' in navigator)) throw new Error('Service Worker unavailable in this browser context.');
    var reg = await navigator.serviceWorker.register('/_tendril/tunnel-sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      var target = reg.active || reg.waiting || reg.installing;
      if (target) {
        await new Promise(function(resolve) {
          var ch = new MessageChannel();
          var t = setTimeout(resolve, 1500);
          ch.port1.onmessage = function() { clearTimeout(t); resolve(); };
          try { target.postMessage({ t: 'claim' }, [ch.port2]); } catch (_) { clearTimeout(t); resolve(); }
        });
      }
      if (!navigator.serviceWorker.controller) {
        await new Promise(function(resolve) {
          var t = setTimeout(resolve, 1500);
          navigator.serviceWorker.addEventListener('controllerchange', function() { clearTimeout(t); resolve(); }, { once: true });
        });
      }
    }
    swReady = Boolean(navigator.serviceWorker.controller);
    if (!swReady) throw new Error('Preview Service Worker did not take control.');
  }

  async function bindSwPort() {
    var sw = navigator.serviceWorker.controller;
    if (!sw) throw new Error('Preview Service Worker not controlling frame.');
    var ch = new MessageChannel();
    var ack = new MessageChannel();
    ch.port1.onmessage = function(ev) {
      var d = ev.data;
      if (!d || d.t !== 'http_req' || !parentPort) return;
      parentPort.postMessage(d, d.body ? [d.body.buffer] : []);
    };
    ch.port1.start();
    await new Promise(function(resolve, reject) {
      var timer = setTimeout(function() { reject(new Error('SW bind timed out')); }, 3000);
      ack.port1.onmessage = function() { clearTimeout(timer); resolve(); };
      sw.postMessage({ t: 'bind_tunnel', initialPath }, [ch.port2, ack.port2]);
    });
    return ch.port1;
  }

  var swPort = null;

  // Relay WebSocket, console & nav events from the inner app frame to parentPort.
  window.addEventListener('message', function(ev) {
    if (ev.source !== appFrame.contentWindow || ev.origin !== location.origin || !ev.data || !ev.data.__tendrilTunnelInner || !parentPort) return;
    parentPort.postMessage(ev.data);
  });

  window.addEventListener('message', async function(ev) {
    if (ev.source !== window.parent || ev.origin !== parentOrigin || parentPort) return;
    var d = ev.data;
    if (!d || d.t !== 'tendril_tunnel_bind' || d.nonce !== nonce || !ev.ports[0]) return;
    parentPort = ev.ports[0];
    boundTunnelId = d.tunnelId || 'dev';
    try {
      await ensureSw();
      swPort = await bindSwPort();
      parentPort.onmessage = function(pe) {
        var m = pe.data;
        if (!m) return;
        if (m.t === 'http_res' && swPort) {
          swPort.postMessage(m, m.body ? [m.body.buffer] : []);
        } else if (m.t === 'ws') {
          try { appFrame.contentWindow?.postMessage(Object.assign({ __tendrilTunnelOuter: 1 }, m), location.origin); } catch (_) {}
        } else if (m.t === 'nav_go' && typeof m.path === 'string' && m.path.startsWith('/') && !m.path.startsWith('//')) {
          appFrame.src = m.path;
        } else if (m.t === 'nav_reload') {
          var sw = navigator.serviceWorker.controller;
          if (sw) {
            var ch = new MessageChannel();
            sw.postMessage({ t: 'clear_cache' }, [ch.port2]);
          }
          try { appFrame.contentWindow?.location.reload(); } catch (_) { appFrame.src = appFrame.src; }
        } else if (m.t === 'nav_back') {
          try { appFrame.contentWindow?.history.back(); } catch (_) {}
        } else if (m.t === 'nav_forward') {
          try { appFrame.contentWindow?.history.forward(); } catch (_) {}
        }
      };
      parentPort.start();
      statusEl.style.display = 'none';
      appFrame.style.display = 'block';
      appFrame.src = initialPath;
      parentPort.postMessage({ t: 'bridge_ready', tunnelId: boundTunnelId });
    } catch (err) {
      statusEl.textContent = 'Preview sandbox error: ' + (err && err.message ? err.message : String(err));
      parentPort.postMessage({ t: 'bridge_error', message: err && err.message ? err.message : String(err) });
    }
  });

  window.parent.postMessage({ t: 'tendril_tunnel_ready', nonce: nonce }, parentOrigin);
})();
</script>
</body>
</html>`;

const SANDBOX_INFO_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Tendriller Preview Sandbox</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#faf8f4;color:#222;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;padding:24px;text-align:center}code{background:#ebe7de;padding:2px 6px;border-radius:6px}</style></head><body><div><h2>Isolated Tendriller Preview Origin</h2><p>This origin renders end-to-end encrypted local tunnels with zero access to your Tendriller account or page keys.<br>Open your Tendril page to view a live tunnel.</p></div></body></html>`;

export function routeTunnelPreview(req: Request, url: URL): Response {
  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
  };
  if (url.protocol === "https:") {
    baseHeaders["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload";
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (url.pathname === "/_tendril/tunnel-sw.js") {
    return new Response(req.method === "HEAD" ? null : TUNNEL_SW_JS, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "Service-Worker-Allowed": "/",
      },
    });
  }

  if (url.pathname === "/_tendril/tunnel-bridge.html") {
    return new Response(req.method === "HEAD" ? null : branded(TUNNEL_BRIDGE_HTML), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
      },
    });
  }

  return new Response(req.method === "HEAD" ? null : branded(SANDBOX_INFO_HTML), {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
    },
  });
}
