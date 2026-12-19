// SPDX-License-Identifier: MIT
/**
 * Full-stack Live Preview inside the Chronolog Desktop UI.
 *
 * Serves static HTML/CSS/JS/SVG assets directly from the shared VFS (`/shared/app` by default)
 * inside a sandboxed iframe (`sandbox="allow-scripts"`) and bridges `fetch('/api/...')` and
 * `fetch('http://localhost/...')` calls over `postMessage` into deterministic in-guest WASI
 * handlers (`node` or `python3`), using the same `cl_preview_req` JSON contract as
 * `@chronolog/wasm-os`'s `serveOsPreview()`.
 */

const BRIDGE_CHANNEL = 'chronolog-live-preview/v1';

const MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
});

function normalizeVfsPath(baseDir, rawPath) {
  const base = String(baseDir || '/shared/app').replace(/\/+$/u, '') || '/';
  const joined = rawPath.startsWith('/') ? rawPath : `${base}/${rawPath.replace(/^\.\//u, '')}`;
  const parts = [];
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join('/')}`;
}

function escapeInlineScript(code) {
  return String(code ?? '').replace(/<\/script/giu, '<\\/script');
}

/**
 * Build the sandboxed `srcdoc` HTML for a VFS web app, injecting the `window.fetch` bridge
 * and inlining relative CSS/JS assets read from VFS so the preview runs with zero host server.
 */
export function buildPreviewDocument(rawHtml, {
  assets = {},
  apiPrefix = '/api',
  bridgeId = 'preview',
} = {}) {
  let html = String(rawHtml ?? '<!doctype html><html><body><p>Empty index.html</p></body></html>');
  const assetMap = new Map();
  for (const [k, v] of Object.entries(assets)) {
    const clean = k.replace(/^\.\//u, '').replace(/^\/+/u, '');
    assetMap.set(clean, String(v ?? ''));
    assetMap.set(`./${clean}`, String(v ?? ''));
  }

  // Inline relative <link rel="stylesheet" href="./..."> from VFS assets (supporting either attribute order)
  html = html.replace(
    /<link\b([^>]*)>/giu,
    (full, attrs) => {
      if (!/\brel=["']stylesheet["']/iu.test(attrs)) return full;
      const hm = /\bhref=["']([^"']+)["']/iu.exec(attrs);
      if (!hm) return full;
      const href = hm[1];
      const css = assetMap.get(href) ?? assetMap.get(href.replace(/^\.\//u, ''));
      return css !== undefined ? `<style data-vfs-href="${href.replace(/"/gu, '&quot;')}">${css}</style>` : full;
    },
  );

  // Inline relative <script ... src="./..."> from VFS assets, or render an explicit error when missing
  // (an opaque srcdoc iframe cannot resolve relative URLs and would otherwise hang on "Loading…").
  html = html.replace(
    /<script\b([^>]*)src=["']([^"']+)["']([^>]*)>\s*<\/script>/giu,
    (full, pre, src, post) => {
      const js = assetMap.get(src) ?? assetMap.get(src.replace(/^\.\//u, ''));
      if (js !== undefined) {
        const attrs = `${pre} ${post}`.trim();
        return `<script ${attrs} data-vfs-src="${src}">${escapeInlineScript(js)}</script>`;
      }
      if (/^(?:https?:|data:|blob:)/iu.test(src)) return full;
      const msg = `Preview script not found in VFS: ${src}. Click "Build & Reload" if this app has TypeScript/JSX (page.tsx / page.ts), or create ${src} in Files.`;
      return `<script data-vfs-missing="${src.replace(/"/gu, '&quot;')}">window.__tendrilPreviewError?.(${JSON.stringify(msg)});</script>`;
    },
  );

  const bridgeScript = `<script>(function(){
const CH=${JSON.stringify(BRIDGE_CHANNEL)},BID=${JSON.stringify(bridgeId)},PFX=${JSON.stringify(apiPrefix)};
function reportTelemetry(level,msg){
  try{parent.postMessage({channel:CH,bridgeId:BID,kind:'telemetry',level:level==='warn'?'warn':'error',message:String(msg||'').slice(0,500),at:Date.now()},'*');}catch{}
}
function showPreviewError(msg){
  reportTelemetry('error',msg);
  const run=()=>{
    const host=document.getElementById('app')||document.body||document.documentElement;
    if(!host)return;
    const box=document.createElement('div');
    box.setAttribute('role','alert');
    box.style.cssText='padding:12px 14px;border-radius:8px;border:1px solid #b45309;background:#2b1d0e;color:#fde68a;font:13px/1.45 system-ui,sans-serif;white-space:pre-wrap';
    box.textContent=String(msg||'Preview script error');
    host.replaceChildren(box);
  };
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run,{once:true});
  else run();
}
window.__tendrilPreviewError=showPreviewError;
for(const lvl of ['error','warn']){
  const orig=console[lvl]?.bind(console);
  console[lvl]=function(...args){
    const text=args.map(a=>{if(typeof a==='string')return a;try{return JSON.stringify(a);}catch{return String(a);}}).join(' ');
    if(text)reportTelemetry(lvl,text);
    if(orig)orig(...args);
  };
}
window.addEventListener('error',ev=>{showPreviewError('Preview error: '+(ev.error?.message||ev.message||'Script failed to load'));});
window.addEventListener('unhandledrejection',ev=>{showPreviewError('Unhandled rejection: '+(ev.reason?.message||String(ev.reason||'Unknown error')));});
const origFetch=globalThis.fetch?globalThis.fetch.bind(globalThis):null;
const pending=new Map();
let seq=0;
globalThis.addEventListener('message',ev=>{
  const d=ev.data;
  if(!d||d.channel!==CH||d.bridgeId!==BID||d.kind!=='response')return;
  const slot=pending.get(d.id);
  if(!slot)return;
  pending.delete(d.id);
  if(d.error)slot.reject(new TypeError(String(d.error)));
  else slot.resolve(new Response(d.body??'',{status:d.status||200,headers:d.headers||{}}));
});
function shouldBridge(urlStr){
  if(typeof urlStr!=='string')return false;
  if(urlStr===PFX||urlStr.startsWith(PFX+'/')||urlStr.startsWith(PFX+'?'))return true;
  if(/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?\\//u.test(urlStr))return true;
  if(urlStr.startsWith('./')||urlStr.startsWith('/'))return true;
  return false;
}
function normalizeUrl(urlStr){
  const m=/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?(\\/.*)$/u.exec(urlStr);
  if(m)return m[1];
  if(urlStr.startsWith('./'))return '/'+urlStr.slice(2);
  return urlStr;
}
globalThis.fetch=async function(input,init){
  const urlStr=typeof input==='string'?input:input&&typeof input.url==='string'?input.url:String(input);
  if(!shouldBridge(urlStr))return origFetch?origFetch(input,init):Promise.reject(new TypeError('Blocked external fetch in preview: '+urlStr));
  const method=(init&&init.method)||(input&&input.method)||'GET';
  const headers={};
  const srcHeaders=(init&&init.headers)||(input&&input.headers);
  if(srcHeaders&&typeof srcHeaders.forEach==='function')srcHeaders.forEach((v,k)=>{headers[k]=v;});
  else if(srcHeaders&&typeof srcHeaders==='object')Object.assign(headers,srcHeaders);
  let body='';
  if(init&&init.body!=null)body=typeof init.body==='string'?init.body:String(init.body);
  const id='req-'+(++seq);
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(new TypeError('Preview request timed out'));},30000);
    pending.set(id,{
      resolve:r=>{clearTimeout(timer);resolve(r);},
      reject:e=>{clearTimeout(timer);reject(e);},
    });
    parent.postMessage({channel:CH,bridgeId:BID,kind:'request',id,method:String(method).toUpperCase(),url:normalizeUrl(urlStr),headers,body},'*');
  });
};
})();</script>`;

  if (/<head\b[^>]*>/iu.test(html)) {
    return html.replace(/<head\b[^>]*>/iu, m => `${m}\n${bridgeScript}`);
  }
  if (/<html\b[^>]*>/iu.test(html)) {
    return html.replace(/<html\b[^>]*>/iu, m => `${m}\n<head>${bridgeScript}</head>`);
  }
  return `<!doctype html><html><head>${bridgeScript}</head><body>${html}</body></html>`;
}

/**
 * Execute one preview HTTP request against the guest WASI runtime (dynamic JS/Python handler)
 * or serve a static file directly from the shared VFS.
 */
export async function dispatchPreviewRequest(os, req, {
  appDir = '/shared/app',
  handlerPath = '',
  runtime = 'auto',
  apiPrefix = '/api',
} = {}) {
  const started = performance.now();
  const fullUrl = String(req?.url || '/');
  const rawPath = fullUrl.split('?', 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'Bad Request', ms: Math.round(performance.now() - started), mode: 'error' };
  }
  if (decoded.includes('\0') || decoded.split('/').includes('..')) {
    return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'Bad Request', ms: Math.round(performance.now() - started), mode: 'error' };
  }

  const isApi = decoded === apiPrefix || decoded.startsWith(`${apiPrefix}/`);
  if (handlerPath && isApi) {
    const cleanHandler = handlerPath.startsWith('/mnt') ? handlerPath : `/mnt${handlerPath.startsWith('/') ? handlerPath : '/' + handlerPath}`;
    const resolvedRuntime = runtime === 'python3' || (runtime === 'auto' && /\.py$/u.test(cleanHandler)) ? 'python3' : 'node';
    const payload = JSON.stringify({
      method: String(req?.method || 'GET').toUpperCase(),
      url: fullUrl,
      headers: req?.headers && typeof req.headers === 'object' ? req.headers : {},
      body: typeof req?.body === 'string' ? req.body : '',
    });
    const cmd = resolvedRuntime === 'python3'
      ? `python3 -c 'import importlib.util, json, os, sys; s = importlib.util.spec_from_file_location("_h", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); req = json.loads(os.environ["cl_preview_req"]); print(json.dumps(m.handle(req)))' ${JSON.stringify(cleanHandler)}`
      : `js -e 'import(${JSON.stringify(cleanHandler)}).then(async m => { const fn = m.default || m.handle || m.fetch; const req = JSON.parse(process.env.cl_preview_req); const out = await fn(req); console.log(JSON.stringify(out)); })'`;
    const res = await os.run(cmd, { mode: 'ephemeral', env: { cl_preview_req: payload } });
    const ms = Math.round(performance.now() - started);
    if (!res?.ok) {
      return {
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'PREVIEW_HANDLER_FAILED', stderr: res?.stderr ?? res?.reason ?? 'Handler failed' }),
        ms,
        mode: 'error',
      };
    }
    const lastLine = String(res.stdout ?? '').trim().split('\n').at(-1) || '{}';
    let reply;
    try {
      reply = JSON.parse(lastLine);
    } catch {
      return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: String(res.stdout ?? ''), ms, mode: 'dynamic' };
    }
    const status = Number.isInteger(reply?.status) ? reply.status : 200;
    const headers = { 'content-type': 'application/json; charset=utf-8', ...(reply?.headers && typeof reply.headers === 'object' ? reply.headers : {}) };
    const body = typeof reply?.body === 'string' ? reply.body : JSON.stringify(reply?.body ?? '');
    return { status, headers, body, ms, mode: 'dynamic' };
  }

  // Static VFS file lookup rooted under appDir
  const rel = decoded === '/' ? 'index.html' : (decoded.endsWith('/') ? `${decoded.replace(/^\/+/u, '')}index.html` : decoded.replace(/^\/+/u, ''));
  const vfsPath = normalizeVfsPath(appDir, rel);
  const text = await os.file(vfsPath).readText().catch(() => null);
  const ms = Math.round(performance.now() - started);
  if (text === null || text === undefined) {
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: `Not Found: ${vfsPath}`, ms, mode: 'static' };
  }
  const ext = vfsPath.slice(vfsPath.lastIndexOf('.')).toLowerCase();
  return { status: 200, headers: { 'content-type': MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8' }, body: text, ms, mode: 'static' };
}

/**
 * Mount the interactive Full-Stack Live Preview Desktop window.
 */
export function createLivePreview(container, {
  os,
  canWrite = () => true,
  initialDir = '/shared/app',
  onOpenFile = null,
  onTelemetry = null,
} = {}) {
  const bridgeId = `lp-${Math.random().toString(36).slice(2, 10)}`;
  let appDir = initialDir;
  let handlerPath = '';
  let autoReload = true;
  let lastDigest = '';
  let lastAutoBuildDigest = '';
  let loading = false;
  const reqLog = [];
  let consoleErrors = [];
  let telemetryTimer = null;
  let lastTelemetrySig = '';
  const emitTelemetry = (payload, { immediate = false } = {}) => {
    if (!onTelemetry) return;
    const sig = JSON.stringify([payload.appDir, payload.status, payload.buildError ?? null, payload.consoleErrors]);
    if (sig === lastTelemetrySig) return;
    clearTimeout(telemetryTimer);
    const send = () => {
      telemetryTimer = null;
      lastTelemetrySig = sig;
      try { void onTelemetry(payload); } catch {}
    };
    if (immediate) send();
    else telemetryTimer = setTimeout(send, 450);
  };

  const root = document.createElement('div');
  root.className = 'lp-wrap';
  root.style.cssText = 'display:flex;flex-direction:column;height:100%;min-height:0;background:var(--deck-surface,#111815);color:var(--deck-text,#e8f0ec);font:13px/1.4 system-ui,sans-serif';

  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--deck-line,#24332b);background:var(--deck-panel,#16211c)';

  const dirIn = document.createElement('input');
  dirIn.type = 'text';
  dirIn.value = appDir;
  dirIn.placeholder = '/shared/app';
  dirIn.title = 'App directory in VFS';
  dirIn.setAttribute('aria-label', 'App directory');
  dirIn.style.cssText = 'width:140px;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:6px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';

  const apiIn = document.createElement('input');
  apiIn.type = 'text';
  apiIn.value = '';
  apiIn.placeholder = 'API handler (auto: api.mjs / api.py)';
  apiIn.title = 'Optional dynamic WASI /api/* handler in VFS';
  apiIn.setAttribute('aria-label', 'API handler path');
  apiIn.style.cssText = 'flex:1 1 180px;min-width:140px;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:6px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';

  const mkBtn = (label, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'os-btn sm';
    b.textContent = label;
    if (title) b.title = title;
    return b;
  };
  const buildBtn = mkBtn('Build & Reload', 'Compile TypeScript/JSX or self-hosted /src with Oxc Wasm (tendril-build) and reload');
  const reloadBtn = mkBtn('↻ Reload', 'Reload preview from VFS');
  const srcToggleBtn = mkBtn('/src', 'Switch between /shared/app and self-hosted /src page preview');
  srcToggleBtn.setAttribute('aria-pressed', String(initialDir === '/src'));
  srcToggleBtn.onclick = () => {
    const next = dirIn.value.trim() === '/src' ? '/shared/app' : '/src';
    dirIn.value = next;
    srcToggleBtn.textContent = next === '/src' ? '/shared/app' : '/src';
    srcToggleBtn.setAttribute('aria-pressed', String(next === '/src'));
    void runBuildAndReload();
  };
  const editBtn = onOpenFile ? mkBtn('Edit code', 'Open this app’s source file in File Explorer') : null;
  const statusEl = document.createElement('span');
  statusEl.setAttribute('role', 'status');
  statusEl.style.cssText = 'font-size:11.5px;color:var(--deck-muted,#9bb2a6);margin-left:auto';

  bar.append(dirIn, srcToggleBtn, apiIn, buildBtn, reloadBtn, ...(editBtn ? [editBtn] : []), statusEl);

  const iframe = document.createElement('iframe');
  iframe.title = 'Live App Preview';
  iframe.sandbox = 'allow-scripts';
  iframe.style.cssText = 'flex:1;min-height:140px;width:100%;border:0;background:var(--deck-surface,#fff)';

  // Collapsible API tester & request log
  const apiDrawer = document.createElement('details');
  apiDrawer.style.cssText = 'border-top:1px solid var(--deck-line,#24332b);background:var(--deck-panel,#16211c);max-height:220px;display:flex;flex-direction:column';
  const apiSummary = document.createElement('summary');
  apiSummary.style.cssText = 'padding:5px 8px;cursor:pointer;font-size:12px;color:var(--deck-muted,#9bb2a6);user-select:none';
  apiSummary.textContent = 'API & Network (0 requests)';

  const apiForm = document.createElement('form');
  apiForm.style.cssText = 'display:flex;gap:5px;padding:4px 8px;align-items:center';
  const methodSel = document.createElement('select');
  methodSel.style.cssText = 'padding:2px 6px;border:1px solid var(--deck-line,#2a3b33);border-radius:5px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    methodSel.append(opt);
  }
  const routeIn = document.createElement('input');
  routeIn.type = 'text';
  routeIn.value = '/api/health';
  routeIn.placeholder = '/api/...';
  routeIn.style.cssText = 'flex:1;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:5px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';
  const sendBtn = mkBtn('Test route', 'Send a request through the in-guest WASI handler');
  sendBtn.type = 'submit';
  apiForm.append(methodSel, routeIn, sendBtn);

  const logEl = document.createElement('div');
  logEl.style.cssText = 'overflow:auto;padding:0 8px 6px;font:11.5px/1.35 var(--mono,monospace);max-height:130px';
  apiDrawer.append(apiSummary, apiForm, logEl);

  root.append(bar, iframe, apiDrawer);
  container.replaceChildren(root);

  function renderLog() {
    apiSummary.textContent = `API & Network (${reqLog.length} ${reqLog.length === 1 ? 'request' : 'requests'})`;
    logEl.replaceChildren(...reqLog.slice(0, 20).map(item => {
      const row = document.createElement('div');
      row.style.cssText = 'padding:2px 0;border-bottom:1px solid #ffffff12;display:flex;gap:8px;align-items:baseline';
      const tone = item.status >= 500 ? '#f28b82' : item.status >= 400 ? '#e3b45a' : '#6ed39f';
      const statusSpan = document.createElement('span');
      statusSpan.style.cssText = `color:${tone};font-weight:600`;
      statusSpan.textContent = String(item.status);
      const reqSpan = document.createElement('span');
      reqSpan.textContent = `${item.method} ${item.url}`;
      const metaSpan = document.createElement('span');
      metaSpan.style.color = '#9bb2a6';
      metaSpan.textContent = `${item.mode} · ${item.ms}ms`;
      const prevSpan = document.createElement('span');
      prevSpan.style.cssText = 'color:#b8cfc4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';
      prevSpan.textContent = String(item.preview ?? '');
      row.append(statusSpan, reqSpan, metaSpan, prevSpan);
      return row;
    }));
  }

  async function detectHandler(dir, entries = null) {
    if (apiIn.value.trim()) return apiIn.value.trim();
    const candidates = [`${dir}/api.mjs`, `${dir}/api.js`, `${dir}/api.py`];
    if (Array.isArray(entries)) {
      const files = new Set(entries.filter(e => e.kind === 'file').map(e => e.path));
      return candidates.find(c => files.has(c)) ?? '';
    }
    const stats = await Promise.all(candidates.map(c => os.file(c).stat().catch(() => null)));
    const idx = stats.findIndex(Boolean);
    return idx >= 0 ? candidates[idx] : '';
  }

  const SRC_PREVIEW_OUT = '/shared/builds/src-preview';
  const effectiveServeDir = raw => (raw === '/src' ? SRC_PREVIEW_OUT : raw);

  async function loadApp({ force = false } = {}) {
    if (loading) return;
    loading = true;
    const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
    appDir = effectiveServeDir(rawDir);
    srcToggleBtn.textContent = rawDir === '/src' ? '/shared/app' : '/src';
    srcToggleBtn.setAttribute('aria-pressed', String(rawDir === '/src'));
    try {
      const entries = await os.tree(appDir).list().catch(() => []);
      const digest = entries.map(e => `${e.path}:${e.size ?? 0}:${e.version ?? ''}`).sort().join('|');
      handlerPath = await detectHandler(appDir, entries);
      if (!force && digest && digest === lastDigest) { loading = false; return; }
      lastDigest = digest;

      const assetEntries = entries.filter(e => e.kind === 'file' && /\.(css|js|mjs|json|svg)$/iu.test(e.name ?? e.path.split('/').pop()));
      const [html, ...assetTexts] = await Promise.all([
        os.file(`${appDir}/index.html`).readText().catch(() => null),
        ...assetEntries.map(entry => os.file(entry.path).readText().catch(() => null)),
      ]);
      if (!html) {
        const displayDir = rawDir === '/src' ? '/src' : appDir;
        statusEl.textContent = rawDir === '/src' ? '/src not built yet' : `No index.html in ${appDir}`;
        const hint = rawDir === '/src'
          ? 'Click <strong>Build &amp; Reload</strong> to compile <code>/src</code> with Oxc Wasm (<code>tendril-build</code>).'
          : 'Create one in Files or Terminal, then click Reload.';
        iframe.srcdoc = `<!doctype html><html style="color-scheme:light dark"><body style="margin:0;font-family:system-ui,sans-serif;padding:18px;background:Canvas;color:CanvasText"><p>No built <code>${displayDir.replace(/</gu, '&lt;')}/index.html</code> found yet.</p><p style="opacity:.75">${hint}</p></body></html>`;
        emitTelemetry({ appDir: displayDir, status: 'missing', handlerPath: handlerPath || null, buildError: null, consoleErrors: [] }, { immediate: true });
        return;
      }
      const assets = {};
      assetEntries.forEach((entry, idx) => {
        const name = entry.name ?? entry.path.split('/').pop();
        if (typeof assetTexts[idx] === 'string') assets[name] = assetTexts[idx];
      });
      // If index.html loads ./page.mjs and it has not been built yet while page.tsx/page.ts exists, build once automatically.
      const needsPageMjs = /<script\b[^>]*src=["'](?:\.\/)?page\.mjs["']/iu.test(html) && !assets['page.mjs'];
      const hasTsSource = entries.some(e => e.kind === 'file' && /^(?:page\.tsx|page\.ts)$/u.test(e.name ?? e.path.split('/').pop()));
      if (needsPageMjs && hasTsSource && lastAutoBuildDigest !== digest) {
        lastAutoBuildDigest = digest;
        loading = false;
        await runBuildAndReload();
        return;
      }
      consoleErrors = [];
      iframe.srcdoc = buildPreviewDocument(html, { assets, apiPrefix: '/api', bridgeId });
      statusEl.textContent = handlerPath
        ? `Live · ${appDir} + ${handlerPath.split('/').pop()}`
        : `Live · ${appDir}`;
      emitTelemetry({ appDir, status: 'ok', handlerPath: handlerPath || null, buildError: null, consoleErrors: [] });
    } catch (err) {
      statusEl.textContent = `Preview error: ${err?.message ?? err}`;
      emitTelemetry({ appDir, status: 'runtime_error', handlerPath: handlerPath || null, buildError: null, consoleErrors: [{ level: 'error', message: String(err?.message ?? err), at: Date.now() }] }, { immediate: true });
    } finally {
      loading = false;
    }
  }

  async function runBuildAndReload() {
    const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
    appDir = effectiveServeDir(rawDir);
    statusEl.textContent = rawDir === '/src' ? 'Building /src with Oxc Wasm…' : 'Building with Oxc Wasm…';
    buildBtn.disabled = true;
    try {
      if (rawDir === '/src') {
        const res = await os.run(
          `tendril-build page /src --out /mnt${SRC_PREVIEW_OUT} --importmap /pkg/tendriller-sdk/lib/importmap.json --incremental`,
          { mode: canWrite() ? 'commit' : 'ephemeral' },
        );
        if (!res?.ok) {
          const detail = String(res?.stderr || res?.reason || 'Build failed');
          statusEl.textContent = `/src build failed: ${detail.slice(0, 72)}`;
          iframe.srcdoc = `<!doctype html><body style="margin:0;padding:16px;background:#1a1512;color:#fde68a;font:13px/1.45 system-ui,sans-serif"><strong>Build failed for /src</strong><pre style="white-space:pre-wrap;margin:8px 0 0;font-family:monospace">${detail.replace(/</gu, '&lt;')}</pre></body>`;
          emitTelemetry({ appDir: '/src', status: 'build_error', handlerPath: null, buildError: detail.slice(0, 2000), consoleErrors: [] }, { immediate: true });
          return;
        }
        await loadApp({ force: true });
        return;
      }
      const tsx = await os.file(`${appDir}/page.tsx`).stat().catch(() => null);
      const ts = tsx ? null : await os.file(`${appDir}/page.ts`).stat().catch(() => null);
      const src = tsx ? `${appDir}/page.tsx` : ts ? `${appDir}/page.ts` : null;
      if (src) {
        const res = await os.run(`tendril-build /mnt${src} -o /mnt${appDir}/page.mjs`, { mode: canWrite() ? 'commit' : 'ephemeral' });
        if (!res?.ok) {
          const detail = String(res?.stderr || res?.reason || 'Build failed');
          statusEl.textContent = `Build failed: ${detail.slice(0, 80)}`;
          iframe.srcdoc = `<!doctype html><body style="margin:0;padding:16px;background:#1a1512;color:#fde68a;font:13px/1.45 system-ui,sans-serif"><strong>Build failed for ${src}</strong><pre style="white-space:pre-wrap;margin:8px 0 0;font-family:monospace">${detail.replace(/</gu, '&lt;')}</pre></body>`;
          emitTelemetry({ appDir, status: 'build_error', handlerPath: handlerPath || null, buildError: detail.slice(0, 2000), consoleErrors: [] }, { immediate: true });
          return;
        }
      }
      await loadApp({ force: true });
    } finally {
      buildBtn.disabled = false;
    }
  }

  const onMessage = async ev => {
    const data = ev.data;
    if (!data || data.channel !== BRIDGE_CHANNEL || data.bridgeId !== bridgeId) return;
    if (ev.source !== iframe.contentWindow) return;
    if (data.kind === 'telemetry') {
      const msg = String(data.message || '').trim().slice(0, 500);
      if (msg) {
        consoleErrors = [...consoleErrors.slice(-15), { level: data.level === 'warn' ? 'warn' : 'error', message: msg, at: Number(data.at) || Date.now() }];
        const hasErr = consoleErrors.some(e => e.level === 'error');
        if (hasErr) statusEl.textContent = `Runtime error · ${msg.slice(0, 72)}`;
        emitTelemetry({ appDir, status: hasErr ? 'runtime_error' : 'ok', handlerPath: handlerPath || null, buildError: null, consoleErrors });
      }
      return;
    }
    if (data.kind !== 'request') return;
    handlerPath = await detectHandler(appDir);
    const out = await dispatchPreviewRequest(os, data, { appDir, handlerPath, apiPrefix: '/api' });
    reqLog.unshift({ method: data.method, url: data.url, status: out.status, ms: out.ms, mode: out.mode, preview: String(out.body ?? '').slice(0, 140) });
    if (reqLog.length > 50) reqLog.length = 50;
    renderLog();
    iframe.contentWindow?.postMessage({
      channel: BRIDGE_CHANNEL,
      bridgeId,
      kind: 'response',
      id: data.id,
      status: out.status,
      headers: out.headers,
      body: out.body,
    }, '*');
  };
  window.addEventListener('message', onMessage);

  reloadBtn.onclick = () => void loadApp({ force: true });
  buildBtn.onclick = () => void runBuildAndReload();
  if (editBtn) {
    editBtn.onclick = async () => {
      const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
      if (rawDir === '/src') {
        void onOpenFile('/src/page.mjs');
        return;
      }
      const targetDir = effectiveServeDir(rawDir);
      const candidates = [`${targetDir}/page.tsx`, `${targetDir}/page.ts`, `${targetDir}/page.mjs`, `${targetDir}/index.html`];
      const stats = await Promise.all(candidates.map(p => os.file(p).stat().catch(() => null)));
      const found = candidates[stats.findIndex(Boolean)] ?? `${targetDir}/index.html`;
      void onOpenFile(found);
    };
  }
  dirIn.onchange = () => void loadApp({ force: true });
  apiIn.onchange = () => void loadApp({ force: true });
  apiForm.onsubmit = async ev => {
    ev.preventDefault();
    sendBtn.disabled = true;
    try {
      handlerPath = await detectHandler(appDir);
      const method = methodSel.value;
      const url = routeIn.value.trim() || '/api/health';
      const out = await dispatchPreviewRequest(os, { method, url, headers: {}, body: '' }, { appDir, handlerPath, apiPrefix: '/api' });
      reqLog.unshift({ method, url, status: out.status, ms: out.ms, mode: out.mode, preview: String(out.body ?? '').slice(0, 200) });
      apiDrawer.open = true;
      renderLog();
    } finally {
      sendBtn.disabled = false;
    }
  };

  void loadApp({ force: true });

  return {
    update() {
      if (autoReload) void loadApp({ force: false });
    },
    reload: () => loadApp({ force: true }),
    openPath(path) {
      if (onOpenFile) void onOpenFile(path);
    },
    destroy() {
      clearTimeout(telemetryTimer);
      window.removeEventListener('message', onMessage);
      iframe.srcdoc = '';
    },
  };
}
