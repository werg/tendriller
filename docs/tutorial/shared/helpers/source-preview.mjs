// SPDX-License-Identifier: MIT
/**
 * Reusable in-browser `/src` rebuild, sandboxed `srcdoc` Live Preview, WASI `/api/*` request
 * bridge, and branch preview/publish helpers for any self-hosted Tendriller page.
 */
import { followOutput, readStepOutput } from '@chronolog/wasm-os/run-output';
import { withProcessWrites } from '@tendriller/core/process-writes';

export const PREVIEW_BRIDGE_CHANNEL = 'chronolog-live-preview/v1';
export const VIRTUAL_PORTS_DIR = '/var/run/ports';

export const PREVIEW_MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
});

/** The OS handle of a page (`createOsBridge`), as far as previews use it. @typedef {Pick<ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>, 'run' | 'file' | 'tree' | 'writeFiles'>} PreviewOs */
/** A request a preview's frame, or a virtual port's client, made. @typedef {{ method?: string, url?: string, headers?: Record<string, string>, body?: string, port?: number | string | null }} PreviewRequest */
/** @typedef {{ status: number, headers: Record<string, string>, body: string, ms: number, mode: string }} PreviewReply */
/** @typedef {{ appDir?: string, handlerPath?: string, runtime?: string, apiPrefix?: string }} PreviewAppOptions */
/**
 * @typedef {object} VirtualPort
 * @property {'chronolog-virtual-port/v1'} format
 * @property {number} port
 * @property {'ephemeral' | 'resident'} mode
 * @property {string} pid
 * @property {string} procsTopic
 * @property {string} appDir
 * @property {string} handlerPath
 * @property {string} runtime
 * @property {string} apiPrefix
 * @property {string} label
 * @property {number} registeredAtMs
 */
/** A page's session, as far as a resident port and the source head need it. @typedef {Pick<import('@chronolog/peer-session').LogApplicationSession, 'query'> & Partial<Pick<import('@chronolog/peer-session').LogApplicationSession, 'submit' | 'genesis'>>} PreviewSession */

/**
 * @param {string | null | undefined} baseDir
 * @param {string} rawPath
 */
export function normalizeVfsPath(baseDir, rawPath) {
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

function escapeInlineScript(/** @type {unknown} */ code) {
  return String(code ?? '').replace(/<\/script/giu, '<\\/script');
}

/**
 * Build the sandboxed `srcdoc` HTML for a VFS web app, rewriting `/_tendril/sdk/*` bare
 * importmap/module URLs to absolute `sdkOrigin`, inlining relative CSS/JS assets read from VFS,
 * and injecting the `window.fetch` bridge + error telemetry.
 *
 * @param {string | null | undefined} rawHtml
 * @param {{ assets?: Readonly<Record<string, string | null | undefined>>, apiPrefix?: string, bridgeId?: string, sdkOrigin?: string }} [options]
 */
export function buildPreviewDocument(rawHtml, {
  assets = {},
  apiPrefix = '/api',
  bridgeId = 'preview',
  sdkOrigin = '',
} = {}) {
  let html = String(rawHtml ?? '<!doctype html><html><body><p>Empty index.html</p></body></html>');
  const originBase = typeof sdkOrigin === 'string' && /^https?:\/\//iu.test(sdkOrigin)
    ? sdkOrigin.replace(/\/+$/u, '')
    : '';
  const assetMap = /** @type {Map<string, string>} */ (new Map());
  for (const [k, v] of Object.entries(assets)) {
    const clean = k.replace(/^\.\//u, '').replace(/^\/+/u, '');
    const text = originBase && /\.(?:mjs|js|json)$/iu.test(clean)
      ? String(v ?? '').replace(/(['"])(\/_tendril\/sdk\/[^'"]+)\1/gu, (/** @type {string} */ _, /** @type {string} */ q, /** @type {string} */ p) => `${q}${originBase}${p}${q}`)
      : String(v ?? '');
    assetMap.set(clean, text);
    assetMap.set(`./${clean}`, text);
  }

  if (originBase) {
    html = html.replace(
      /<script\b([^>]*\btype=["']importmap["'][^>]*)>([\s\S]*?)<\/script>/giu,
      (_full, attrs, jsonBody) => {
        const rewritten = jsonBody.replace(/(")(\/_tendril\/sdk\/[^"]+)(")/gu, (/** @type {string} */ _, /** @type {string} */ q1, /** @type {string} */ p, /** @type {string} */ q2) => `${q1}${originBase}${p}${q2}`);
        return `<script${attrs}>${rewritten}</script>`;
      },
    );
  }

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
const CH=${JSON.stringify(PREVIEW_BRIDGE_CHANNEL)},BID=${JSON.stringify(bridgeId)},PFX=${JSON.stringify(apiPrefix)};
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
const sockets=new Map();
let seq=0;
function applyHmrPatch(patch){
  if(!patch||typeof patch!=='object')return;
  if(Array.isArray(patch.css)){
    for(const item of patch.css){
      const href=String(item.path||'').replace(/^\\.\\//u,'');
      let el=document.querySelector('style[data-vfs-href="'+href.replace(/"/gu,'\\\\"')+'"]')
        ||document.querySelector('style[data-vfs-href="./'+href.replace(/"/gu,'\\\\"')+'"]');
      if(!el){el=document.createElement('style');el.setAttribute('data-vfs-href',href);(document.head||document.documentElement).appendChild(el);}
      el.textContent=String(item.text??'');
    }
  }
  if(Array.isArray(patch.modules)&&patch.modules.length>0){
    if(typeof window.__tendrilHmrUpdate==='function'){
      try{window.__tendrilHmrUpdate(patch);}catch(err){showPreviewError('HMR update error: '+(err?.message||err));}
    }else{
      for(const mod of patch.modules){
        try{
          const blob=new Blob([String(mod.text??'')],{type:'text/javascript'});
          const url=URL.createObjectURL(blob);
          import(url).finally(()=>URL.revokeObjectURL(url));
        }catch(err){showPreviewError('HMR module error: '+(err?.message||err));}
      }
    }
  }
  parent.postMessage({channel:CH,bridgeId:BID,kind:'hmr-ack',at:Date.now(),cssCount:(patch.css||[]).length,moduleCount:(patch.modules||[]).length},'*');
}
globalThis.addEventListener('message',ev=>{
  const d=ev.data;
  if(!d||d.channel!==CH||d.bridgeId!==BID)return;
  if(d.kind==='hmr-patch'){applyHmrPatch(d.patch);return;}
  if(d.kind==='ws-open-ack'||d.kind==='ws-message'||d.kind==='ws-close'||d.kind==='ws-error'){
    const ws=sockets.get(d.id);
    if(!ws)return;
    if(d.kind==='ws-open-ack'){ws.readyState=1;ws.dispatchEvent(new Event('open'));if(typeof ws.onopen==='function')ws.onopen(new Event('open'));}
    else if(d.kind==='ws-message'){const me=new MessageEvent('message',{data:d.data});ws.dispatchEvent(me);if(typeof ws.onmessage==='function')ws.onmessage(me);}
    else if(d.kind==='ws-error'){const ee=new Event('error');ws.dispatchEvent(ee);if(typeof ws.onerror==='function')ws.onerror(ee);}
    else if(d.kind==='ws-close'){ws.readyState=3;sockets.delete(d.id);const ce=new CloseEvent('close',{code:d.code||1000,reason:d.reason||''});ws.dispatchEvent(ce);if(typeof ws.onclose==='function')ws.onclose(ce);}
    return;
  }
  if(d.kind!=='response')return;
  const slot=pending.get(d.id);
  if(!slot)return;
  pending.delete(d.id);
  if(d.error)slot.reject(new TypeError(String(d.error)));
  else slot.resolve(new Response(d.body??'',{status:d.status||200,headers:d.headers||{}}));
});
function parseLoopbackUrl(urlStr){
  const m=/^(?:https?|wss?):\\/\\/(?:localhost|127\\.0\\.0\\.1)(?::(\\d+))?(\\/.*)?$/iu.exec(urlStr);
  if(!m)return null;
  return {port:m[1]?Number(m[1]):null,path:m[2]||'/'};
}
function shouldBridge(urlStr){
  if(typeof urlStr!=='string')return false;
  if(urlStr===PFX||urlStr.startsWith(PFX+'/')||urlStr.startsWith(PFX+'?'))return true;
  if(parseLoopbackUrl(urlStr))return true;
  if(urlStr.startsWith('./')||urlStr.startsWith('/'))return true;
  return false;
}
function normalizeUrl(urlStr){
  const lb=parseLoopbackUrl(urlStr);
  if(lb)return lb.path;
  if(urlStr.startsWith('./'))return '/'+urlStr.slice(2);
  return urlStr;
}
globalThis.fetch=async function(input,init){
  const urlStr=typeof input==='string'?input:input&&typeof input.url==='string'?input.url:String(input);
  if(!shouldBridge(urlStr))return origFetch?origFetch(input,init):Promise.reject(new TypeError('Blocked external fetch in preview: '+urlStr));
  const lb=parseLoopbackUrl(urlStr);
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
    parent.postMessage({channel:CH,bridgeId:BID,kind:'request',id,port:lb?.port??null,method:String(method).toUpperCase(),url:normalizeUrl(urlStr),headers,body},'*');
  });
};
const OrigWS=globalThis.WebSocket;
if(OrigWS){
  globalThis.WebSocket=class VirtualLoopbackWebSocket extends EventTarget{
    constructor(url,protocols){
      const lb=parseLoopbackUrl(String(url));
      if(!lb)return new OrigWS(url,protocols);
      super();
      this.url=String(url);
      this.readyState=0;
      this._id='ws-'+(++seq);
      sockets.set(this._id,this);
      parent.postMessage({channel:CH,bridgeId:BID,kind:'ws-open',id:this._id,port:lb.port,path:lb.path,protocols:protocols??null},'*');
    }
    send(data){if(this.readyState!==1)throw new DOMException('WebSocket not open','InvalidStateError');parent.postMessage({channel:CH,bridgeId:BID,kind:'ws-send',id:this._id,data:typeof data==='string'?data:String(data)},'*');}
    close(code=1000,reason=''){if(this.readyState>=2)return;this.readyState=2;parent.postMessage({channel:CH,bridgeId:BID,kind:'ws-close',id:this._id,code,reason},'*');}
  };
  globalThis.WebSocket.CONNECTING=0;globalThis.WebSocket.OPEN=1;globalThis.WebSocket.CLOSING=2;globalThis.WebSocket.CLOSED=3;
}
})();</script>`;

  if (/<head\b[^>]*>/iu.test(html)) {
    return html.replace(/<head\b[^>]*>/iu, m => `${m}\n${bridgeScript}`);
  }
  if (/<html\b[^>]*>/iu.test(html)) {
    return html.replace(/<html\b[^>]*>/iu, m => `${m}\n<head>${bridgeScript}</head>`);
  }
  return `<!doctype html><html><head>${bridgeScript}</head><body>${html}</body></html>`;
}

/** What a request handler answers with. @typedef {{ status?: number, headers?: Record<string, string>, body?: unknown }} HandlerReply */

/**
 * Execute one preview HTTP request against the guest WASI runtime (dynamic JS/Python handler)
 * or serve a static file directly from the shared VFS.
 *
 * @param {PreviewOs} os
 * @param {PreviewRequest | null | undefined} req
 * @param {PreviewAppOptions} [options]
 * @returns {Promise<PreviewReply>}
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
    let reply = /** @type {HandlerReply | null | undefined} */ (undefined);
    try {
      reply = JSON.parse(lastLine);
    } catch {
      return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: String(res.stdout ?? ''), ms, mode: 'dynamic' };
    }
    const status = Number.isInteger(reply?.status) ? /** @type {number} */ (reply?.status) : 200;
    const headers = { 'content-type': 'application/json; charset=utf-8', ...(reply?.headers && typeof reply.headers === 'object' ? reply.headers : {}) };
    const body = typeof reply?.body === 'string' ? reply.body : JSON.stringify(reply?.body ?? '');
    return { status, headers, body, ms, mode: 'dynamic' };
  }

  const rel = decoded === '/' ? 'index.html' : (decoded.endsWith('/') ? `${decoded.replace(/^\/+/u, '')}index.html` : decoded.replace(/^\/+/u, ''));
  const vfsPath = normalizeVfsPath(appDir, rel);
  const text = await os.file(vfsPath).readText().catch(() => null);
  const ms = Math.round(performance.now() - started);
  if (text === null || text === undefined) {
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: `Not Found: ${vfsPath}`, ms, mode: 'static' };
  }
  const ext = vfsPath.slice(vfsPath.lastIndexOf('.')).toLowerCase();
  return { status: 200, headers: { 'content-type': /** @type {Readonly<Record<string, string>>} */ (PREVIEW_MIME_BY_EXT)[ext] ?? 'text/plain; charset=utf-8' }, body: text, ms, mode: 'static' };
}

/**
 * Fetch and cache the live host `/_tendril/sdk/importmap.json` into VFS for `/src` rebuilds,
 * falling back to the packaged offline importmap when offline or non-HTTP.
 *
 * @param {PreviewOs} os
 * @param {{ cachePath?: string, fallbackPath?: string, origin?: string, fetcher?: typeof fetch | null }} [options]
 */
export async function resolveSdkImportmapPath(os, {
  cachePath = '/shared/builds/.sdk-importmap.json',
  fallbackPath = '/pkg/tendriller-sdk/lib/importmap.json',
  origin = typeof location !== 'undefined' && /^https?:$/u.test(location.protocol) ? location.origin : '',
  fetcher = typeof fetch === 'function' ? fetch : null,
} = {}) {
  try {
    if (fetcher && origin) {
      const resp = await fetcher(`${origin.replace(/\/+$/u, '')}/_tendril/sdk/importmap.json`, { credentials: 'same-origin' });
      if (resp.ok) {
        const mapText = await resp.text();
        if (mapText.includes('"imports"')) {
          await os.file(cachePath).writeText(mapText);
          return `/mnt${cachePath}`;
        }
      }
    }
  } catch { /* offline fallback */ }
  return fallbackPath;
}

/**
 * Recursively read all built text files under `outDir` in VFS as `{ path, text }[]`.
 * @param {PreviewOs} os
 * @param {string} outDir
 */
export async function readBuiltVfsFiles(os, outDir) {
  const cleanRoot = String(outDir).replace(/\/+$/u, '');
  const walk = async (/** @type {string} */ dir) => {
    const list = await os.tree(dir).list().catch(() => []);
    const files = /** @type {{ path: string, text: string }[]} */ ([]);
    for (const entry of list) {
      if (entry.kind === 'dir') files.push(...(await walk(entry.path)));
      else if (entry.kind === 'file') {
        const text = await os.file(entry.path).readText().catch(() => null);
        if (typeof text === 'string') {
          const rel = entry.path.slice(cleanRoot.length).replace(/^\/+/u, '');
          files.push({ path: rel, text });
        }
      }
    }
    return files;
  };
  return walk(cleanRoot);
}

/**
 * Read current `/src` commit SHA from the `source` topic, falling back to a VFS listing digest.
 * @param {PreviewOs} os
 * @param {Partial<PreviewSession> | null} [session]
 * @param {string} [srcDir]
 * @returns {Promise<string>}
 */
export async function currentSourceHeadSha(os, session = null, srcDir = '/src') {
  if (typeof session?.query === 'function') {
    try {
      // The source program reads `kind`; its summary names the default branch's head
      const summary = /** @type {{ head?: string | null } | null} */ (await session.query('source', { kind: 'summary' }));
      const head = summary?.head ?? null;
      if (typeof head === 'string' && head) return head;
    } catch { /* fall through */ }
  }
  const entries = await os.tree(srcDir).list().catch(() => []);
  return entries.map(e => `${e.path}:${e.size ?? 0}:${/** @type {{ version?: unknown }} */ (e).version ?? ''}`).sort().join('|');
}

/**
 * Register a virtual in-VM loopback port (`localhost:<port>`) in `/var/run/ports/<port>.json`
 * so any sandboxed Live Preview iframe on the page can route `fetch('http://localhost:<port>/...')`
 * and `new WebSocket('ws://localhost:<port>/...')` directly to an in-VM handler or static dir.
 * @param {PreviewOs} os
 * @param {PreviewAppOptions & { port?: number | string, mode?: string, pid?: string, procsTopic?: string, label?: string }} [options]
 * @returns {Promise<VirtualPort>}
 */
export async function registerVirtualPort(os, {
  port,
  appDir = '/shared/app',
  handlerPath = '',
  runtime = 'auto',
  apiPrefix = '/api',
  mode = 'ephemeral', // 'ephemeral' | 'resident'
  pid = '',
  procsTopic = 'procs',
  label = '',
} = {}) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new RangeError(`Invalid virtual port: ${port}`);
  }
  const entry = /** @type {VirtualPort} */ ({
    format: 'chronolog-virtual-port/v1',
    port: num,
    mode: mode === 'resident' && pid ? 'resident' : 'ephemeral',
    pid: String(pid || ''),
    procsTopic: String(procsTopic || 'procs'),
    appDir: String(appDir || '/shared/app'),
    handlerPath: String(handlerPath || ''),
    runtime: String(runtime || 'auto'),
    apiPrefix: String(apiPrefix || '/api'),
    label: String(label || `localhost:${num}`),
    registeredAtMs: Date.now(),
  });
  await os.writeFiles([{
    path: `${VIRTUAL_PORTS_DIR}/${num}.json`,
    text: JSON.stringify(entry, null, 2) + '\n',
    mediaType: 'application/json',
  }]);
  return entry;
}

/**
 * List all registered in-VM virtual loopback ports from `/var/run/ports/*.json`.
 * @param {PreviewOs} os
 */
export async function listVirtualPorts(os) {
  const list = await os.tree(VIRTUAL_PORTS_DIR).list().catch(() => []);
  const ports = /** @type {VirtualPort[]} */ ([]);
  for (const item of list) {
    if (item?.kind !== 'file' || !String(item.path).endsWith('.json')) continue;
    const raw = await os.file(item.path).readText().catch(() => null);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed?.port)) ports.push(parsed);
    } catch {}
  }
  ports.sort((a, b) => a.port - b.port);
  return ports;
}

/**
 * Dispatch a request into a stateful resident `procs` server process over its stdin/stdout JSON-line
 * loop (`{ method, url, headers, body }\n` -> `{ status, headers, body }\n`), preserving all
 * in-memory server state across requests with zero cold restart per request.
 *
 * @param {PreviewSession} session
 * @param {VirtualPort} svc
 * @param {PreviewRequest | null | undefined} req
 * @param {number} started
 * @returns {Promise<PreviewReply>}
 */
async function dispatchResidentVirtualPort(session, svc, req, started) {
  /** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */
  const procsTopic = svc.procsTopic || 'procs';
  const pid = svc.pid;
  const before = /** @type {ProcRecord | null} */ (await session.query(procsTopic, { query: 'get', arguments: { pid } }).catch(() => null));
  if (!before || before.status === 'exited' || before.status === 'killed') {
    return {
      status: 503,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'RESIDENT_PORT_DOWN', pid, status: before?.status ?? 'missing' }),
      ms: Math.round(performance.now() - started),
      mode: 'resident-error',
    };
  }
  const seen = followOutput(null, before);
  const line = JSON.stringify({
    method: String(req?.method || 'GET').toUpperCase(),
    url: String(req?.url || '/'),
    headers: req?.headers && typeof req.headers === 'object' ? req.headers : {},
    body: typeof req?.body === 'string' ? req.body : '',
  }) + '\n';
  const domain = session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain ?? session?.genesis?.domains?.[0]?.domain;
  const app = /** @type {import('@chronolog/peer-session').LogApplicationSession} a resident port takes writes */ (session);
  const { submission } = await withProcessWrites(/** @type {import('@chronolog/wasm-os/shapes').OsSubmission} */ ({
    domain,
    operationId: `vport.${svc.port}.${globalThis.crypto.randomUUID()}`,
    updates: [{
      topic: procsTopic,
      command: 'deliver',
      input: { command: 'deliver', arguments: { pid, kind: 'stdin', data: line, step: true } },
    }],
  }), app);
  const op = await app.submit({ ...submission, attest: true });
  const mat = await op.materialized();
  if (mat?.outcome !== 'accepted') {
    return {
      status: 502,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'RESIDENT_DELIVER_REFUSED', reason: mat?.rejectionCode }),
      ms: Math.round(performance.now() - started),
      mode: 'resident-error',
    };
  }
  const after = /** @type {ProcRecord | null} */ (await session.query(procsTopic, { query: 'get', arguments: { pid } }).catch(() => null));
  // An answer longer than the record keeps is whole in the blob beside it
  const delta = after?.stdoutDeltaRef ? await readStepOutput(/** @type {import('@chronolog/peer-session').LogApplicationSession} as above */ (session), after) : followOutput(seen, after).added;
  const lastLine = delta.trim().split('\n').filter(Boolean).at(-1) || '{}';
  const ms = Math.round(performance.now() - started);
  try {
    const reply = JSON.parse(lastLine);
    return {
      status: Number.isInteger(reply?.status) ? /** @type {number} */ (reply?.status) : 200,
      headers: { 'content-type': 'application/json; charset=utf-8', ...(reply?.headers && typeof reply.headers === 'object' ? reply.headers : {}) },
      body: typeof reply?.body === 'string' ? reply.body : JSON.stringify(reply?.body ?? ''),
      ms,
      mode: 'resident',
    };
  } catch {
    return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: delta, ms, mode: 'resident' };
  }
}

/**
 * Dispatch a preview request with virtual loopback port resolution (`req.port` -> `/var/run/ports/<port>.json`).
 * @param {PreviewOs} os
 * @param {PreviewRequest | null | undefined} req
 * @param {PreviewAppOptions & { session?: PreviewSession | null }} [fallbackOptions]
 * @returns {Promise<PreviewReply>}
 */
export async function dispatchVirtualPortRequest(os, req, fallbackOptions = {}) {
  const started = performance.now();
  const port = Number(req?.port);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) {
    const raw = await os.file(`${VIRTUAL_PORTS_DIR}/${port}.json`).readText().catch(() => null);
    if (raw) {
      try {
        const svc = JSON.parse(raw);
        if (svc.mode === 'resident' && svc.pid && fallbackOptions.session) {
          return dispatchResidentVirtualPort(fallbackOptions.session, svc, req, started);
        }
        const isRootApi = svc.handlerPath && (!svc.apiPrefix || svc.apiPrefix === '/');
        return dispatchPreviewRequest(os, req, {
          appDir: svc.appDir || fallbackOptions.appDir || '/shared/app',
          handlerPath: svc.handlerPath || '',
          runtime: svc.runtime || 'auto',
          apiPrefix: isRootApi ? '/' : (svc.apiPrefix || '/api'),
        });
      } catch {}
    }
  }
  return dispatchPreviewRequest(os, req, fallbackOptions);
}

/**
 * Send a zero-reload HMR patch (`{ css: [{ path, text }], modules: [{ path, text }] }`) into a Live Preview iframe.
 * @param {Pick<Window, 'postMessage'> | null | undefined} iframeWindow
 * @param {{ bridgeId?: string, css?: readonly { path: string, text: string }[], modules?: readonly { path: string, text: string }[] }} [patch]
 */
export function postHmrPatch(iframeWindow, { bridgeId = 'preview', css = [], modules = [] } = {}) {
  if (!iframeWindow || typeof iframeWindow.postMessage !== 'function') return false;
  iframeWindow.postMessage({
    channel: PREVIEW_BRIDGE_CHANNEL,
    bridgeId,
    kind: 'hmr-patch',
    patch: { css, modules },
  }, '*');
  return true;
}

/**
 * Rebuild a self-hosted `/src` page inside the guest WASI runtime with incremental caching.
 * @param {PreviewOs} os
 * @param {{ session?: Partial<PreviewSession> | null, srcDir?: string, outDir?: string, canWrite?: boolean, origin?: string, fetcher?: typeof fetch | null }} [options]
 */
export async function buildSelfHostedSource(os, {
  session = null,
  srcDir = '/src',
  outDir = '/shared/builds/src-preview',
  canWrite = true,
  origin,
  fetcher,
} = {}) {
  const started = performance.now();
  const commitSha = await currentSourceHeadSha(os, session, srcDir);
  const importmapArg = await resolveSdkImportmapPath(os, { origin, fetcher });
  const res = await os.run(
    `tendril-build page ${srcDir} --out /mnt${outDir} --importmap ${importmapArg} --incremental`,
    { mode: canWrite ? 'commit' : 'ephemeral' },
  );
  const buildMs = Math.round(performance.now() - started);
  if (!res?.ok) {
    return { ok: false, commitSha, buildMs, error: String(res?.stderr || res?.reason || 'Build failed') };
  }
  return { ok: true, commitSha, buildMs, outDir };
}
