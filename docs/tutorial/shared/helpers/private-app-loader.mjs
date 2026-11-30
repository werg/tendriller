// Browser-side encrypted app & encrypted branch loader for two-layer private Tendrils.
//
// The public `$publications` layer serves only the generic Tendriller shell, generic Worker/WASM,
// `@tendriller/kit`, and shared public dependencies (all preloaded in parallel). Once the
// session decrypts `chronolog.publications.<group>`, this loader fetches the opaque ciphertext
// bundle from `/_tendril/blobs/<cipherHash>` (falling back to P2P `session.content.get`) and
// decrypts + verifies every plaintext file hash inside the Worker (epoch keys never leave the
// Worker), mounts the decrypted files in the Service Worker (with instant Blob URL fallback on
// cold first visit), hydrates decrypted HTML/CSS/params, and runs the private application.
import { privatePublicationsTopic } from '@chronolog/peer-session';
import { openEncryptedRelease, resolveEncryptedBranch } from '@tendriller/core/private-publication';

function parseFragmentBranch() {
  if (typeof location === 'undefined') return null;
  const hash = location.hash || '';
  const m = /^#~([a-z0-9][a-z0-9_-]{0,47})(?:\/.*)?$/u.exec(hash);
  return m ? m[1] : null;
}

async function ensureServiceWorkerController(timeoutMs = 5000) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
  return new Promise(resolve => {
    let done = false;
    const finish = sw => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
      resolve(sw);
    };
    const onChange = () => finish(navigator.serviceWorker.controller ?? null);
    const timer = setTimeout(() => finish(navigator.serviceWorker.controller ?? null), timeoutMs);
    navigator.serviceWorker.addEventListener('controllerchange', onChange);
    // The page runtime registers `_tendril/sw.js` with skipWaiting + clients.claim();
    // wait briefly for it to claim this tab on a cold first visit.
    navigator.serviceWorker.ready.then(() => {
      if (navigator.serviceWorker.controller) finish(navigator.serviceWorker.controller);
    }).catch(() => {});
  });
}

async function mountInServiceWorker(releaseId, filesMap) {
  const sw = await ensureServiceWorkerController();
  if (!sw) return false;
  const files = [...filesMap.entries()].map(([path, entry]) => ({
    path,
    bytes: entry.bytes,
    type: entry.type,
  }));
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 3000);
    channel.port1.onmessage = ev => {
      clearTimeout(timer);
      resolve(ev.data?.status === 'ready');
    };
    try {
      sw.postMessage({ t: 'private_mount', releaseId, files }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

async function fetchEncryptedBlobDirect(cipherHash, { baseUrl = './', session } = {}) {
  const url = new URL(`_tendril/blobs/${cipherHash}`, baseUrl).href;
  try {
    const resp = await fetch(url, { credentials: 'same-origin' });
    if (resp.ok) return new Uint8Array(await resp.arrayBuffer());
  } catch { /* fall back to P2P content */ }
  if (session?.content?.get) {
    try {
      const data = await session.content.get(cipherHash);
      if (data instanceof Uint8Array) return data;
      if (data?.bytes instanceof Uint8Array) return data.bytes;
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Collect all decrypted `chronolog.publications.<group>` states across every key group
 * this session holds (`default` plus any confidential branch subgroups).
 */
export async function readDecryptedPublications(session) {
  if (typeof session?.extensions?.call === 'function') {
    try {
      const listed = await session.extensions.call('privatePub.list', []);
      if (listed && typeof listed.publicationsByGroup === 'object') {
        return listed.publicationsByGroup;
      }
    } catch { /* fall back to direct session reads */ }
  }
  const groups = new Set(['default']);
  if (typeof session.groups?.list === 'function') {
    const listed = await Promise.resolve(session.groups.list()).catch(() => []);
    for (const g of listed ?? []) if (typeof g === 'string') groups.add(g);
  }
  const byGroup = {};
  for (const group of groups) {
    const state = await Promise.resolve(session.topic?.(privatePublicationsTopic(group))).catch(() => null);
    if (state && typeof state === 'object' && state.branches && Object.keys(state.branches).length > 0) {
      byGroup[group] = state;
    }
  }
  return byGroup;
}

/**
 * Wait until at least one decrypted publication is available in `chronolog.publications.<group>`
 * (or until `timeoutMs` elapses). Emits status hints via `onStatus` while waiting for admission/sync.
 */
export async function waitForEncryptedPublication(session, { timeoutMs = 60_000, onStatus } = {}) {
  const check = async () => {
    const byGroup = await readDecryptedPublications(session);
    return Object.keys(byGroup).length > 0 ? byGroup : null;
  };
  const immediate = await check();
  if (immediate) return immediate;

  return new Promise(resolve => {
    let settled = false;
    let checking = false;
    let stopChange = null;
    let stopStatus = null;
    let stopExt = null;
    let poll = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      try { stopChange?.(); } catch {}
      try { stopStatus?.(); } catch {}
      try { stopExt?.(); } catch {}
      resolve(value);
    };
    const probe = async () => {
      if (settled || checking) return;
      checking = true;
      try {
        const found = await check();
        if (found) finish(found);
      } catch { /* retry on next change */ } finally {
        checking = false;
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    poll = setInterval(() => { void probe(); }, 1500);
    if (typeof session.onChange === 'function') stopChange = session.onChange(() => { void probe(); });
    if (typeof session.onStatus === 'function') {
      stopStatus = session.onStatus(status => {
        if (status?.phase === 'awaiting-keys') onStatus?.('Admitted — waiting for encrypted group keys…');
        else if (status?.canAuthor === false && status?.connectedPeers === 0) onStatus?.('Connecting to peers to unlock this encrypted page…');
        void probe();
      });
    }
    if (typeof session.extensions?.subscribe === 'function') {
      stopExt = session.extensions.subscribe(msg => {
        if (msg?.topic === 'admission' && msg.state) {
          const phase = msg.state.phase;
          if (phase === 'waiting-approval') onStatus?.('Waiting for device approval in Paranoid Mode…');
          else if (phase === 'waiting-keys') onStatus?.('Device admitted — waiting for encrypted page keys…');
          else if (phase === 'removed') onStatus?.('This device was removed from the page.');
        }
      });
    }
    void probe();
  });
}

async function openReleaseViaSession({ session, release, group, baseUrl }) {
  if (typeof session?.extensions?.call === 'function') {
    try {
      const opened = await session.extensions.call('privatePub.open', [{ release, group, baseUrl }]);
      if (opened && Array.isArray(opened.files)) {
        const files = new Map();
        for (const item of opened.files) {
          const bytes = item.bytes instanceof Uint8Array ? item.bytes : new Uint8Array(item.bytes);
          files.set(item.path, { bytes, type: item.type });
        }
        return {
          plainRootHash: opened.plainRootHash,
          entry: opened.entry,
          css: opened.css ?? [],
          params: opened.params ?? {},
          files,
          blobs: opened.blobs ?? {},
          async readBlob(path) {
            if (files.has(path)) return files.get(path);
            const blob = opened.blobs?.[path];
            if (!blob) return null;
            const res = await session.extensions.call('privatePub.readBlob', [{ blob, group, baseUrl }]);
            if (!res) return null;
            return {
              bytes: res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes),
              type: res.type || blob.type || 'application/octet-stream',
            };
          },
        };
      }
    } catch (err) {
      if (err?.code !== 'EXTENSION_UNKNOWN') throw err;
    }
  }
  const epochKey = typeof session.epochKey === 'function'
    ? await Promise.resolve(session.epochKey(release.bundle.epoch, group))
    : typeof session.groups?.key === 'function'
      ? await Promise.resolve(session.groups.key(group, release.bundle.epoch))
      : null;
  if (!(epochKey instanceof Uint8Array)) {
    throw Object.assign(new Error(`Missing epoch key for group ${group} epoch ${release.bundle.epoch}`), { code: 'private_app_key_missing' });
  }
  const logId = session.logId || session.applicationId;
  return openEncryptedRelease({
    release,
    logId,
    epochKey,
    fetchBlob: hash => fetchEncryptedBlobDirect(hash, { baseUrl, session }),
  });
}

async function hydrateEncryptedHtml(htmlText, { files, assetUrl, styleNodes }) {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(htmlText, 'text/html');
  const title = parsed.title?.trim();
  if (title) document.title = title;

  // Replace shell inline style with the decrypted page's head styles & stylesheets.
  const shellStyle = document.getElementById('tendril-shell-style');
  if (shellStyle) shellStyle.remove();

  for (const node of [...parsed.head.querySelectorAll('style, link[rel="stylesheet"]')]) {
    if (node.tagName === 'STYLE') {
      const style = document.createElement('style');
      style.dataset.tendrilPrivateHtmlStyle = '1';
      style.textContent = node.textContent;
      document.head.appendChild(style);
      styleNodes.push(style);
    } else if (node.tagName === 'LINK') {
      const rawHref = node.getAttribute('href') || '';
      const cleanPath = rawHref.replace(/^\.\//u, '');
      if (files.has(cleanPath)) {
        const entry = files.get(cleanPath);
        const style = document.createElement('style');
        style.dataset.tendrilPrivateCss = cleanPath;
        style.textContent = new TextDecoder().decode(entry.bytes);
        document.head.appendChild(style);
        styleNodes.push(style);
      } else if (rawHref) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = rawHref;
        document.head.appendChild(link);
        styleNodes.push(link);
      }
    }
  }

  // Strip the original page.mjs script tag (we load encrypted app.mjs ourselves).
  for (const script of [...parsed.body.querySelectorAll('script')]) {
    const src = script.getAttribute('src') || '';
    if (!src || /(?:^|\/)page\.mjs(?:[?#]|$)/u.test(src)) script.remove();
  }

  // Copy body attributes (classes, data-* theme attributes) and decrypted DOM markup.
  document.body.className = parsed.body.className;
  for (const attr of [...parsed.body.attributes]) {
    if (attr.name !== 'class') document.body.setAttribute(attr.name, attr.value);
  }
  document.body.innerHTML = parsed.body.innerHTML;

  // Rewrite any <img src="./..."> pointing to encrypted files.
  for (const img of [...document.body.querySelectorAll('img[src]')]) {
    const rawSrc = img.getAttribute('src') || '';
    const cleanPath = rawSrc.replace(/^\.\//u, '');
    if (files.has(cleanPath)) {
      const url = await assetUrl(cleanPath);
      if (url) img.setAttribute('src', url);
    }
  }
}

/**
 * Boot, decrypt, verify, and mount a two-layer private Tendriller application.
 *
 * Supports both:
 * 1. Standard Tendriller `index.html` + top-level `page.mjs` apps (zero rewrite: decrypted
 *    `app.html` DOM + CSS + merged `configuration.params` are hydrated and the shell's live
 *    Worker attachment is handed directly to `openBrowserOwner` via `takeOwner`).
 * 2. Modern `export function mount(root, { session, privateApp })` modules.
 */
function resolveAbsoluteBase(rawBase) {
  if (typeof location === 'undefined') return rawBase || './';
  try {
    return new URL(rawBase || './', location.href).href;
  } catch {
    return location.href;
  }
}

export async function bootPrivateApp({
  session,
  attachment = null,
  configuration = null,
  root = typeof document !== 'undefined' ? document.getElementById('app') || document.body : null,
  baseUrl = typeof window !== 'undefined' ? resolveAbsoluteBase(window.__TENDRIL__?.base || './') : './',
  sharedModules = typeof window !== 'undefined' ? (window.__TENDRIL_SHARED__ || {}) : {},
  context = {},
  publicationsByGroup: providedPublications = null,
} = {}) {
  const absBaseUrl = resolveAbsoluteBase(baseUrl);
  const publicationsByGroup = providedPublications ?? await readDecryptedPublications(session);
  const selfPublicKey = typeof session.identity?.publicKey === 'string' ? session.identity.publicKey : undefined;
  const resolved = resolveEncryptedBranch({
    publicationsByGroup,
    selfPublicKey,
    fragmentBranch: parseFragmentBranch(),
  });
  if (!resolved) return null;

  const { group, branch, record, available } = resolved;
  const { release } = record;
  const opened = await openReleaseViaSession({ session, release, group, baseUrl: absBaseUrl });

  const swMounted = await mountInServiceWorker(opened.plainRootHash, opened.files);
  const blobUrls = new Map();
  const styleNodes = [];

  const assetUrl = async path => {
    const clean = String(path).replace(/^\.\//u, '');
    if (swMounted && opened.files.has(clean)) {
      return new URL(`_tendril/private/${opened.plainRootHash}/${clean}`, absBaseUrl).href;
    }
    if (blobUrls.has(clean)) return blobUrls.get(clean);
    const entry = await opened.readBlob(clean);
    if (!entry) return null;
    const url = URL.createObjectURL(new Blob([entry.bytes], { type: entry.type }));
    blobUrls.set(clean, url);
    return url;
  };

  const readAsset = async path => {
    const clean = String(path).replace(/^\.\//u, '');
    const entry = await opened.readBlob(clean);
    return entry ? entry.bytes : null;
  };

  const mergedConfiguration = configuration && typeof configuration === 'object'
    ? {
        ...configuration,
        ...(opened.params && Object.keys(opened.params).length > 0 ? { params: { ...(configuration.params ?? {}), ...opened.params } } : {}),
      }
    : null;

  let registeredDefinition = null;
  let ownerHandedOff = false;

  const switchBranch = targetBranch => {
    if (typeof location !== 'undefined') {
      location.hash = targetBranch === 'main' ? '' : `#~${targetBranch}`;
      location.reload();
    }
  };

  const moduleBaseUrl = typeof document !== 'undefined' ? document.baseURI : absBaseUrl;
  const api = {
    branch,
    group,
    plainRootHash: opened.plainRootHash,
    moduleBaseUrl,
    params: Object.freeze({ ...opened.params }),
    configuration: mergedConfiguration,
    available,
    files: [...opened.files.keys()],
    blobs: Object.keys(opened.blobs),
    sharedModules,
    readAsset,
    assetUrl,
    switchBranch,
    get definition() { return registeredDefinition; },
    registerDefinition(def) { registeredDefinition = def; },
    takeOwner(opts) {
      if (!attachment || ownerHandedOff) return null;
      if (opts?.applicationId && session.applicationId && opts.applicationId !== session.applicationId) return null;
      ownerHandedOff = true;
      return attachment;
    },
  };

  if (typeof window !== 'undefined') {
    window.__TENDRIL_PRIVATE__ = api;
    if (window.tendril && typeof window.tendril === 'object' && Object.isExtensible(window.tendril)) {
      window.tendril.privateApp = api;
    }
    window.addEventListener('hashchange', () => {
      const next = parseFragmentBranch();
      if (next && next !== branch && available.some(b => b.branch === next)) {
        location.reload();
      }
    });
  }

  if (typeof document !== 'undefined') {
    const appHtml = opened.files.get('app.html');
    if (appHtml) {
      await hydrateEncryptedHtml(new TextDecoder().decode(appHtml.bytes), {
        files: opened.files,
        assetUrl,
        styleNodes,
      });
    } else if (typeof opened.params?.title === 'string' && opened.params.title.trim()) {
      document.title = opened.params.title;
    }
    for (const cssPath of opened.css) {
      const cssFile = opened.files.get(cssPath);
      if (!cssFile) continue;
      const style = document.createElement('style');
      style.dataset.tendrilPrivateCss = cssPath;
      style.textContent = new TextDecoder().decode(cssFile.bytes);
      document.head.appendChild(style);
      styleNodes.push(style);
    }
  }

  let entryUrl;
  if (swMounted) {
    entryUrl = new URL(`_tendril/private/${opened.plainRootHash}/${opened.entry}`, absBaseUrl).href;
  } else {
    const entryFile = opened.files.get(opened.entry);
    if (entryFile) {
      // Relative `new URL('./...', import.meta.url)` fails against `blob:` URLs; rewrite to
      // `window.__TENDRIL_PRIVATE__.moduleBaseUrl` when running without a controlling SW.
      const patched = new TextDecoder().decode(entryFile.bytes).replaceAll('import.meta.url', 'window.__TENDRIL_PRIVATE__.moduleBaseUrl');
      entryUrl = URL.createObjectURL(new Blob([patched], { type: 'text/javascript; charset=utf-8' }));
      blobUrls.set(`__entry__:${opened.entry}`, entryUrl);
    }
  }
  if (!entryUrl) {
    throw Object.assign(new Error(`Encrypted entry ${opened.entry} was not found`), { code: 'private_app_entry_missing' });
  }

  const mod = await import(/* @vite-ignore */ entryUrl);
  let teardown = null;
  const mountRoot = typeof document !== 'undefined' ? (document.getElementById('app') || root || document.body) : root;
  if (typeof mod?.mount === 'function') {
    teardown = await mod.mount(mountRoot, { session, privateApp: api, ...context });
  } else if (typeof mod?.default === 'function') {
    teardown = await mod.default(mountRoot, { session, privateApp: api, ...context });
  }

  const unmount = () => {
    try { if (typeof teardown === 'function') teardown(); } catch { /* ignore */ }
    for (const style of styleNodes) style.remove();
    for (const url of blobUrls.values()) URL.revokeObjectURL(url);
    blobUrls.clear();
  };

  return { ...api, unmount };
}
