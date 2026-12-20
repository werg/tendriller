// SPDX-License-Identifier: MIT
/**
 * Reusable in-browser `/src` rebuild, sandboxed `srcdoc` Live Preview, WASI `/api/*` request
 * bridge, and branch preview/publish helpers for any self-hosted Tendriller page.
 */

export const PREVIEW_BRIDGE_CHANNEL = 'chronolog-live-preview/v1';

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

function escapeInlineScript(code) {
  return String(code ?? '').replace(/<\/script/giu, '<\\/script');
}

/**
 * Build the sandboxed `srcdoc` HTML for a VFS web app, rewriting `/_tendril/sdk/*` bare
 * importmap/module URLs to absolute `sdkOrigin`, inlining relative CSS/JS assets read from VFS,
 * and injecting the `window.fetch` bridge + error telemetry.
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
  const assetMap = new Map();
  for (const [k, v] of Object.entries(assets)) {
    const clean = k.replace(/^\.\//u, '').replace(/^\/+/u, '');
    const text = originBase && /\.(?:mjs|js|json)$/iu.test(clean)
      ? String(v ?? '').replace(/(['"])(\/_tendril\/sdk\/[^'"]+)\1/gu, (_, q, p) => `${q}${originBase}${p}${q}`)
      : String(v ?? '');
    assetMap.set(clean, text);
    assetMap.set(`./${clean}`, text);
  }

  if (originBase) {
    html = html.replace(
      /<script\b([^>]*\btype=["']importmap["'][^>]*)>([\s\S]*?)<\/script>/giu,
      (full, attrs, jsonBody) => {
        const rewritten = jsonBody.replace(/(")(\/_tendril\/sdk\/[^"]+)(")/gu, (_, q1, p, q2) => `${q1}${originBase}${p}${q2}`);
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

  const rel = decoded === '/' ? 'index.html' : (decoded.endsWith('/') ? `${decoded.replace(/^\/+/u, '')}index.html` : decoded.replace(/^\/+/u, ''));
  const vfsPath = normalizeVfsPath(appDir, rel);
  const text = await os.file(vfsPath).readText().catch(() => null);
  const ms = Math.round(performance.now() - started);
  if (text === null || text === undefined) {
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: `Not Found: ${vfsPath}`, ms, mode: 'static' };
  }
  const ext = vfsPath.slice(vfsPath.lastIndexOf('.')).toLowerCase();
  return { status: 200, headers: { 'content-type': PREVIEW_MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8' }, body: text, ms, mode: 'static' };
}

/**
 * Fetch and cache the live host `/_tendril/sdk/importmap.json` into VFS for `/src` rebuilds,
 * falling back to the packaged offline importmap when offline or non-HTTP.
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

/** Recursively read all built text files under `outDir` in VFS as `{ path, text }[]`. */
export async function readBuiltVfsFiles(os, outDir) {
  const cleanRoot = String(outDir).replace(/\/+$/u, '');
  const walk = async dir => {
    const list = await os.tree(dir).list().catch(() => []);
    const files = [];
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

/** Read current `/src` commit SHA from the `source` topic, falling back to a VFS listing digest. */
export async function currentSourceHeadSha(os, session = null, srcDir = '/src') {
  if (typeof session?.query === 'function') {
    try {
      const refs = await session.query('source', { query: 'refs', arguments: {} });
      const head = refs?.head ?? refs?.refs?.['refs/heads/main'] ?? null;
      if (typeof head === 'string' && head) return head;
    } catch { /* fall through */ }
  }
  const entries = await os.tree(srcDir).list().catch(() => []);
  return entries.map(e => `${e.path}:${e.size ?? 0}:${e.version ?? ''}`).sort().join('|');
}

/** Rebuild a self-hosted `/src` page inside the guest WASI runtime with incremental caching. */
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
