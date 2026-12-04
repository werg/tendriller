// Browser-side loader for a private page's private release.
//
// The public `$publications` release is only the generic Tendriller shell, Worker and shared
// runtime chunks. Once the session holds a key group, its `chronolog.publications.<group>` names
// the private release: files that are that group's private content. The page Worker reads them
// (from peers or the host's CAS mirror, which keeps the ciphertext for `$publications.retain`),
// decrypts and checks every file's SHA-256 (epoch keys never leave the Worker); this loader mounts
// them in the Service Worker at `/_tendril/private/<treeRoot>/*` (a Blob URL fallback on a cold
// first visit), hydrates the private HTML, CSS and params, and runs the private application.
import { collectDecryptedPublications, openPrivateRelease, resolveEncryptedBranch } from '@tendriller/core/private-publication';

function parseFragmentBranch() {
  if (typeof location === 'undefined') return null;
  const hash = location.hash || '';
  const m = /^#~([a-z0-9][a-z0-9_-]{0,47})(?:\/.*)?$/u.exec(hash);
  return m ? m[1] : null;
}

async function ensureServiceWorkerController(timeoutMs = 350) {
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
    // wait briefly for it to claim this tab on a cold first visit, then fall back to Blob URLs.
    navigator.serviceWorker.ready.then(() => {
      if (navigator.serviceWorker.controller) finish(navigator.serviceWorker.controller);
    }).catch(() => {});
  });
}

async function mountInServiceWorker(releaseId, filesMap, controller) {
  // Content can take longer than the bounded claim wait. Prefer a controller
  // that arrived meanwhile instead of needlessly choosing the Blob fallback.
  const sw = (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) || await controller;
  if (!sw) return false;
  const files = [...filesMap.entries()].map(([path, entry]) => ({
    path,
    bytes: entry.bytes,
    type: entry.type,
  }));
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1000);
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
  return collectDecryptedPublications(session);
}

/**
 * Wait until at least one decrypted publication is available in `chronolog.publications.<group>`
 * (or until `timeoutMs` elapses). Emits status hints via `onStatus` while waiting for admission/sync.
 */
export async function waitForEncryptedPublication(session, { timeoutMs = 60_000, onStatus } = {}) {
  return new Promise(resolve => {
    let settled = false, checking = false, dirty = false;
    const stops = [];
    const submit = stop => { if (typeof stop === 'function') stops.push(stop); };
    const finish = value => {
      if (settled) return;
      settled = true;
      for (const stop of stops) stop();
      resolve(value);
    };
    const probe = async () => {
      if (settled) return;
      if (checking) { dirty = true; return; }
      checking = true;
      do {
        dirty = false;
        try {
          const publicationsByGroup = await readDecryptedPublications(session);
          if (resolveEncryptedBranch({publicationsByGroup, selfPublicKey:session.identity?.publicKey, fragmentBranch:parseFragmentBranch()})) {
            finish(publicationsByGroup);
          }
        } catch { /* Retry when state or connectivity changes. */ }
      } while (dirty && !settled);
      checking = false;
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const poll = setInterval(probe, 5000);
    submit(() => { clearTimeout(timer); clearInterval(poll); });
    submit(session.onChange?.(probe));
    submit(session.onStatus?.(probe));
    submit(session.extensions?.subscribe?.(message => {
      if (message?.topic !== 'admission') return;
      const hint = {
        'waiting-approval':'Approve this device to open the encrypted page.',
        'waiting-keys':'Device admitted. Retrieving the encrypted page keys…',
        'waiting-admission':'Checking access for this browser…',
        removed:'This device was removed from the page.',
      }[message.state?.phase];
      if (hint) onStatus?.(hint);
      void probe();
    }));
    const abort = () => finish(null);
    session.signal?.addEventListener('abort', abort, {once:true});
    submit(() => session.signal?.removeEventListener('abort', abort));
    if (session.signal?.aborted) abort();
    else void probe();
  });
}

const rootHashOf = treeRoot => String(treeRoot).replace(/^cas:sha256-/u, '');

async function openReleaseViaSession({ session, release }) {
  const toBytes = value => (value instanceof Uint8Array ? value : new Uint8Array(value));
  let opened;
  if (typeof session?.extensions?.call === 'function') {
    try {
      const listed = await session.extensions.call('privatePub.open', [{ release }]);
      const files = new Map(listed.files.map(item => [item.path, { bytes: toBytes(item.bytes), type: item.type }]));
      opened = {
        ...listed,
        files,
        async readFile(path) {
          if (files.has(path)) return files.get(path);
          const res = await session.extensions.call('privatePub.readFile', [{ release, path }]);
          return res ? { bytes: toBytes(res.bytes), type: res.type } : null;
        },
      };
    } catch (err) {
      if (err?.code !== 'EXTENSION_UNKNOWN') throw err;
    }
  }
  // A session in this realm (tests, native shells) opens the release itself.
  opened ??= await openPrivateRelease(session, release);
  return { ...opened, rootHash: rootHashOf(opened.treeRoot) };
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
  sharedModules = {},
  context = {},
  publicationsByGroup: providedPublications = null,
} = {}) {
  const absBaseUrl = resolveAbsoluteBase(baseUrl);
  // A cold service worker can claim this tab while publication selection and
  // verified content reads run, rather than adding a fresh wait after them.
  const controller = ensureServiceWorkerController();
  const publicationsByGroup = providedPublications ?? await readDecryptedPublications(session);
  const selfPublicKey = typeof session.identity?.publicKey === 'string' ? session.identity.publicKey : undefined;
  const resolved = resolveEncryptedBranch({
    publicationsByGroup,
    selfPublicKey,
    fragmentBranch: parseFragmentBranch(),
  });
  if (!resolved) return null;

  const { group, branch, record: release, available } = resolved;
  const opened = await openReleaseViaSession({ session, release });

  const swMounted = await mountInServiceWorker(opened.rootHash, opened.files, controller);
  const blobUrls = new Map();
  const styleNodes = [];

  const assetUrl = async path => {
    const clean = String(path).replace(/^\.\//u, '');
    if (swMounted && opened.files.has(clean)) {
      return new URL(`_tendril/private/${opened.rootHash}/${clean}`, absBaseUrl).href;
    }
    if (blobUrls.has(clean)) return blobUrls.get(clean);
    const entry = await opened.readFile(clean);
    if (!entry) return null;
    const url = URL.createObjectURL(new Blob([entry.bytes], { type: entry.type }));
    blobUrls.set(clean, url);
    return url;
  };

  const readAsset = async path => {
    const clean = String(path).replace(/^\.\//u, '');
    const entry = await opened.readFile(clean);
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
      location.hash = `#~${targetBranch}`;
      location.reload();
    }
  };

  const moduleBaseUrl = typeof document !== 'undefined' ? document.baseURI : absBaseUrl;
  const api = {
    branch,
    group,
    treeRoot: opened.treeRoot,
    moduleBaseUrl,
    params: Object.freeze({ ...opened.params }),
    configuration: mergedConfiguration,
    available,
    files: [...opened.files.keys()],
    lazy: opened.lazy.map(f => f.path),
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
    const defaultBranchTarget = resolveEncryptedBranch({ publicationsByGroup, selfPublicKey })?.branch ?? null;
    window.addEventListener('hashchange', () => {
      const next = parseFragmentBranch();
      const target = next ? (available.some(b => b.branch === next) ? next : null) : defaultBranchTarget;
      if (target && target !== branch) {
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
    entryUrl = new URL(`_tendril/private/${opened.rootHash}/${opened.entry}`, absBaseUrl).href;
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

  if (typeof document !== 'undefined') document.dispatchEvent(new Event('tendril:private-ready'));
  return { ...api, unmount };
}
