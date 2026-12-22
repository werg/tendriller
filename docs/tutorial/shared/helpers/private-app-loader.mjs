// Browser-side loader for a private page's private release.
//
// The page's public release is only the generic Tendriller shell, Worker and shared runtime
// chunks. Once the session holds a key group, its encrypted releases topic names the private
// release: files that are that group's private content (@tendriller/core/private-publication).
// The page Worker reads them from the log service (`privatePub.*`), decrypts and checks every
// file's SHA-256 (epoch keys never leave the Worker); this loader mounts
// them in the Service Worker at `/_tendril/private/<treeRoot>/*` (a Blob URL fallback on a cold
// first visit), hydrates the private HTML, CSS and params, and runs the private application.
import { resolveEncryptedBranch } from '@tendriller/core/private-publication';
import { browserProfileId } from './browser-profile.mjs';
import { openPageStorage } from './page-storage.mjs';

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

const LIST_CONTEXT = new WeakMap();

async function readPrivateList(session) {
  const listed = await session.extensions.call('privatePub.list', []);
  const publicationsByGroup = listed && typeof listed.publicationsByGroup === 'object' ? listed.publicationsByGroup : {};
  const ctx = {
    selfPublicKey: typeof listed?.selfPublicKey === 'string' ? listed.selfPublicKey : undefined,
    selfAccountId: typeof listed?.selfAccountId === 'string' ? listed.selfAccountId : undefined,
    selfInviteId: typeof listed?.selfInviteId === 'string' ? listed.selfInviteId : undefined,
    selfInviteIds: Array.isArray(listed?.selfInviteIds) ? listed.selfInviteIds : undefined,
  };
  if (publicationsByGroup && typeof publicationsByGroup === 'object') {
    LIST_CONTEXT.set(publicationsByGroup, ctx);
  }
  return { publicationsByGroup, ...ctx };
}

function resolveIdentityContext(session, ctx = {}, explicit = {}) {
  const selfPublicKey = explicit.selfPublicKey ?? ctx.selfPublicKey
    ?? (typeof session?.identity?.publicKey === 'string' ? session.identity.publicKey : undefined);
  // The account the page Worker reads off the log (`privatePub.list`), unless the caller names one
  const selfAccountId = explicit.selfAccountId ?? ctx.selfAccountId;
  const inviteIds = [...new Set([
    ...(Array.isArray(explicit.selfInviteIds) ? explicit.selfInviteIds : []),
    ...(explicit.selfInviteId ? [explicit.selfInviteId] : []),
    ...(Array.isArray(ctx.selfInviteIds) ? ctx.selfInviteIds : []),
    ...(ctx.selfInviteId ? [ctx.selfInviteId] : []),
  ])];
  const selfLinkId = explicit.selfLinkId;
  return {
    selfPublicKey,
    selfAccountId,
    selfInviteId: inviteIds[0],
    selfInviteIds: inviteIds,
    selfLinkId,
  };
}

function hasAnyRoutes(publicationsByGroup) {
  for (const state of Object.values(publicationsByGroup ?? {})) {
    if (state?.routes && typeof state.routes === 'object' && Object.keys(state.routes).length > 0) return true;
  }
  return false;
}

/**
 * Every private releases state this session's Worker can read, by key group (`default` plus any
 * declared group it holds).
 */
export async function readDecryptedPublications(session) {
  return (await readPrivateList(session)).publicationsByGroup;
}

/**
 * Wait until at least one decrypted publication is available in the group's `tendriller.releases` topic
 * (or until `timeoutMs` elapses). Emits status hints via `onStatus` while waiting for admission/sync.
 * @param {any} session
 * @param {{ timeoutMs?: number, onStatus?: any }} [options]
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
          const { publicationsByGroup, ...listCtx } = await readPrivateList(session);
          const idCtx = resolveIdentityContext(session, listCtx);
          if (resolveEncryptedBranch({ publicationsByGroup, ...idCtx, fragmentBranch: parseFragmentBranch() })) {
            finish(publicationsByGroup);
          }
        } catch { /* Retry when state or connectivity changes. */ }
      } while (dirty && !settled);
      checking = false;
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    submit(() => clearTimeout(timer));
    // A release becomes readable only through a fold (onChange: new facts, or the group key that
    // decrypts them), a status change or an admission step; each one probes again.
    submit(session.onChange?.(probe));
    submit(session.onStatus?.(probe));
    submit(session.extensions?.subscribe?.(message => {
      if (message?.topic !== 'admission') return;
      const st = message.state;
      const key = st?.phase === 'admitted' && st?.waitingForKeys ? 'waiting-keys' : st?.phase;
      const hint = {
        'waiting-approval': 'Approve this browser on one of your devices to open this encrypted page.',
        'waiting-keys': 'Browser admitted. Retrieving the encrypted page keys…',
        'waiting-admission': 'Waiting for one of your devices or your agent to let this browser in.',
        removed: 'This browser was removed from the page.',
      }[key];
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

const rootHashOf = treeRoot => String(treeRoot).replace(/^tree:sha256-/u, '');

async function openReleaseViaSession({ session, release }) {
  const toBytes = value => (value instanceof Uint8Array ? value : new Uint8Array(value));
  const listed = await session.extensions.call('privatePub.open', [{ release }]);
  const files = new Map(listed.files.map(item => [item.path, { bytes: toBytes(item.bytes), type: item.type }]));
  const opened = {
    ...listed,
    files,
    async readFile(path) {
      if (files.has(path)) return files.get(path);
      const res = await session.extensions.call('privatePub.readFile', [{ release, path }]);
      return res ? { bytes: toBytes(res.bytes), type: res.type } : null;
    },
  };
  return { ...opened, rootHash: rootHashOf(opened.treeRoot) };
}

/** A release whose files this device has not fetched yet (`private_content_missing`). */
const contentMissing = error => error?.code === 'private_content_missing' || /private_content_missing|is not available yet/u.test(String(error?.message ?? error));

/**
 * The private releases this device opened, newest first (at most `REMEMBERED_RELEASES` per group
 * and branch). A device that started from a checkpoint holds no command older than it, and the
 * releases program keeps only each branch's current release, so the log alone cannot name a
 * release this device ran before. Each record is sealed under its group's key in the device's
 * local content store (`privatePub.remember`); the page's own storage (removed with the page's
 * local data) keeps only the sealed references, so it tells no more than the log at rest.
 */
export const REMEMBERED_RELEASES = 2;
const rememberedKey = (group, branch) => `private-releases:${group}:${branch}`;
const sameRef = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function rememberedRefs(storage, group, branch) {
  try {
    const list = JSON.parse(storage?.getItem(rememberedKey(group, branch)) ?? '[]');
    return Array.isArray(list) ? list.filter(ref => ref && typeof ref === 'object') : [];
  } catch { return []; }
}
/** The releases this device remembers for `group` and `branch`, newest first (those it can still open). */
export async function rememberedReleases(session, storage, group, branch) {
  const out = [];
  for (const ref of rememberedRefs(storage, group, branch)) {
    const release = await session.extensions.call('privatePub.recall', [{ ref }]).catch(() => null);
    if (release && typeof release.treeRoot === 'string' && Array.isArray(release.files)) out.push(release);
  }
  return out;
}
/** Remember `release` as opened on this device (sealed; see `rememberedReleases`). */
export async function rememberRelease(session, storage, group, branch, release) {
  if (!storage || !release || typeof release.treeRoot !== 'string') return;
  let ref;
  try { ref = await session.extensions.call('privatePub.remember', [{ release, group }]); }
  catch (error) { if (typeof window !== 'undefined' && window.__TENDRIL_PRIVATE_BOOT__) window.__TENDRIL_PRIVATE_BOOT__.rememberError = String(error?.code ?? error?.message ?? error).slice(0, 200); return; }
  if (!ref) return;
  // Sealing is convergent: the same release has the same reference
  const list = [ref, ...rememberedRefs(storage, group, branch).filter(other => !sameRef(other, ref))];
  try { storage.setItem(rememberedKey(group, branch), JSON.stringify(list.slice(0, REMEMBERED_RELEASES))); } catch { return; }
  for (const dropped of list.slice(REMEMBERED_RELEASES)) void session.extensions.call('privatePub.forget', [{ ref: dropped }]).catch(() => {});
}

/** This page's storage for the remembered releases, or null without a page configuration or storage. */
function releaseStorage(configuration) {
  try { return configuration?.applicationId ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : null; }
  catch { return null; }
}

/**
 * Open `release`, or, while its files are not on this device yet (it was published while the device
 * was offline, or the device has not fetched it), the newest earlier release of its branch whose
 * files are: a page that opens offline right after a publish runs the release it already had, never
 * an error. The newer release opens on a later load; meanwhile it is fetched once the device is online.
 */
export async function openReadableRelease({ session, release, group = 'default', branch = 'main', open = openReleaseViaSession, storage = null }) {
  // What this boot tried, for diagnosis (`window.__TENDRIL_PRIVATE_BOOT__`)
  const record = { newest: release.treeRoot, tried: [], history: null };
  if (typeof window !== 'undefined') window.__TENDRIL_PRIVATE_BOOT__ = record;
  const attempt = async candidate => {
    try {
      const opened = await open({ session, release: candidate });
      record.tried.push({ treeRoot: candidate.treeRoot, opened: true });
      void rememberRelease(session, storage, group, branch, candidate);
      return opened;
    }
    catch (error) { record.tried.push({ treeRoot: candidate.treeRoot, error: String(error?.code ?? error?.message ?? error).slice(0, 200) }); throw error; }
  };
  try { return { opened: await attempt(release), release, newer: null }; }
  catch (error) {
    if (!contentMissing(error)) throw error;
    // The releases this device opened before, then the earlier ones its log still holds
    const remembered = await rememberedReleases(session, storage, group, branch);
    record.remembered = remembered.map(r => r.treeRoot);
    record.storage = storage ? rememberedRefs(storage, group, branch).length : null;
    let history = [];
    try { history = await session.extensions.call('privatePub.history', [{ group, branch }]); }
    catch (failure) { record.history = String(failure?.code ?? failure?.message ?? failure).slice(0, 200); }
    if (Array.isArray(history)) record.history = history.map(h => h?.treeRoot);
    const seen = new Set([release.treeRoot]);
    for (const earlier of [...remembered, ...[...(Array.isArray(history) ? history : [])].reverse()]) {
      if (!earlier || seen.has(earlier.treeRoot) || !Array.isArray(earlier.files)) continue;
      seen.add(earlier.treeRoot);
      try { return { opened: await attempt(earlier), release: earlier, newer: release }; }
      catch (failure) { if (!contentMissing(failure)) throw failure; }
    }
    throw error;
  }
}

/** The reason a private page gives while it holds a release switch (see `guardPrivateSwitch`). */
export const PRIVATE_RELEASE_PENDING = 'Waiting to fetch the new private release on this device';

/**
 * Hold `publication`'s release switches (window.tendril.publication) until the newest private
 * release of `branch` is on this device: a page never reloads into a release whose private files it
 * cannot open. `running` is the release this page runs. Before a switch, the newest release is
 * fetched (its eager files, as a boot reads them; lazy files stay lazy); while it is not on the
 * device the switch is held, and the fetch is retried when the device is back online or the log
 * changes. Returns a stop function.
 * @param {{ session?: any, publication?: any, group?: any, branch?: any, running?: any, newest?: (...args: any[]) => any, fetchRelease?: (...args: any[]) => any, target?: any }} options
 */
export function guardPrivateSwitch({ session, publication, group, branch, running, newest = async () => {
  const resolved = resolveEncryptedBranch({ publicationsByGroup: await readDecryptedPublications(session), fragmentBranch: branch });
  return resolved && resolved.group === group && resolved.branch === branch ? resolved.record : null;
}, fetchRelease = release => openReleaseViaSession({ session, release }), target = typeof window !== 'undefined' ? window : null }) {
  if (!publication || typeof publication.onBeforeReload !== 'function' || typeof publication.hold !== 'function') return () => {};
  const local = new Set([running]);
  let release = null, fetching = null, stopped = false;
  const fetchNewest = async () => {
    const record = await newest().catch(() => null);
    if (!record || local.has(record.treeRoot)) return true;
    fetching ??= fetchRelease(record).then(() => { local.add(record.treeRoot); }).finally(() => { fetching = null; });
    await fetching;
    return true;
  };
  const retry = () => {
    if (stopped || !release) return;
    void fetchNewest().then(() => { const done = release; release = null; done?.(); }, () => {});
  };
  const stopBefore = publication.onBeforeReload(async () => {
    const record = await newest().catch(() => null);
    if (!record || local.has(record.treeRoot)) return;
    // Held until the newest release is fetched; its release lets the switch go ahead
    release ??= publication.hold(PRIVATE_RELEASE_PENDING);
    retry();
    return false;
  });
  target?.addEventListener?.('online', retry);
  const stopChange = session.onChange?.(retry);
  return () => {
    stopped = true;
    stopBefore?.(); stopChange?.();
    target?.removeEventListener?.('online', retry);
    const done = release; release = null; done?.();
  };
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

/**
 * @param {{ session?: any, attachment?: any, configuration?: any, root?: any, baseUrl?: any, sharedModules?: Record<string, any>, context?: Record<string, any>, publicationsByGroup?: any, selfPublicKey?: any, selfAccountId?: any, selfInviteId?: any, selfInviteIds?: any, selfLinkId?: any }} [options]
 */
export async function bootPrivateApp({
  session,
  attachment = null,
  configuration = null,
  root = typeof document !== 'undefined' ? document.getElementById('app') || document.body : null,
  baseUrl = typeof window !== 'undefined' ? resolveAbsoluteBase(window.__TENDRIL__?.base || './') : './',
  sharedModules = {},
  context = {},
  publicationsByGroup: providedPublications = null,
  selfPublicKey: providedPublicKey = null,
  selfAccountId: providedAccountId = null,
  selfInviteId: providedInviteId = null,
  selfInviteIds: providedInviteIds = null,
  selfLinkId: providedLinkId = null,
} = {}) {
  const absBaseUrl = resolveAbsoluteBase(baseUrl);
  // A cold service worker can claim this tab while publication selection and
  // verified content reads run, rather than adding a fresh wait after them.
  const controller = ensureServiceWorkerController();
  let publicationsByGroup = providedPublications;
  let listCtx = providedPublications ? (LIST_CONTEXT.get(providedPublications) ?? null) : null;
  if (!publicationsByGroup) {
    const listed = await readPrivateList(session);
    publicationsByGroup = listed.publicationsByGroup;
    listCtx = listed;
  } else if (!listCtx && hasAnyRoutes(publicationsByGroup) && typeof session?.extensions?.call === 'function') {
    listCtx = await readPrivateList(session).catch(() => ({}));
  }
  const idCtx = resolveIdentityContext(session, listCtx ?? {}, {
    ...(providedPublicKey ? { selfPublicKey: providedPublicKey } : {}),
    ...(providedAccountId ? { selfAccountId: providedAccountId } : {}),
    ...(providedInviteId ? { selfInviteId: providedInviteId } : {}),
    ...(providedInviteIds ? { selfInviteIds: providedInviteIds } : {}),
    ...(providedLinkId ? { selfLinkId: providedLinkId } : {}),
  });
  const resolved = resolveEncryptedBranch({
    publicationsByGroup,
    ...idCtx,
    fragmentBranch: parseFragmentBranch(),
  });
  if (!resolved) return null;

  const { group, branch, record: newest, available } = resolved;
  const { opened, newer } = await openReadableRelease({ session, release: newest, group, branch, storage: releaseStorage(configuration) });
  // The newest release waits on this device's network: fetch it once online, for the next load
  if (newer && typeof window !== 'undefined') {
    const fetchNewer = () => { void openReleaseViaSession({ session, release: newer }).catch(() => {}); };
    if (typeof navigator !== 'undefined' && navigator.onLine !== false) fetchNewer();
    else window.addEventListener('online', fetchNewer, { once: true });
  }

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
    registerObservations(obs) {
      if (obs && typeof obs === 'object') {
        void session.extensions?.call?.('observations.configure', [obs]).catch(() => {});
      }
    },
    takeOwner(opts) {
      if (!attachment || ownerHandedOff) return null;
      if (opts?.applicationId && session.applicationId && opts.applicationId !== session.applicationId) return null;
      ownerHandedOff = true;
      return attachment;
    },
  };

  guardPrivateSwitch({ session, publication: globalThis.tendril?.publication, group, branch, running: opened.treeRoot });

  if (typeof window !== 'undefined') {
    window.__TENDRIL_PRIVATE__ = api;
    if (window.tendril && typeof window.tendril === 'object' && Object.isExtensible(window.tendril)) {
      window.tendril.privateApp = api;
    }
    const defaultBranchTarget = resolveEncryptedBranch({ publicationsByGroup, ...idCtx })?.branch ?? null;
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
    // Support multi-file relative ESM trees (e.g. Oxc `tendril-build.wasm` output) even on cold
    // visits before the Service Worker has claimed: recursively rewrite relative module imports
    // inside `opened.files` to Blob URLs.
    const resolveRelativePath = (fromFile, spec) => {
      const baseParts = fromFile.split('/').slice(0, -1);
      for (const seg of spec.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') baseParts.pop();
        else baseParts.push(seg);
      }
      return baseParts.join('/');
    };
    const moduleUrls = new Map();
    const buildBlobModule = (filePath, visiting = new Set()) => {
      if (moduleUrls.has(filePath)) return moduleUrls.get(filePath);
      const file = opened.files.get(filePath);
      if (!file) return null;
      if (visiting.has(filePath)) return null;
      visiting.add(filePath);
      const raw = new TextDecoder().decode(file.bytes);
      const rewriteSpec = spec => {
        if (spec.startsWith('/')) {
          try { return new URL(spec, absBaseUrl).href; } catch { return spec; }
        }
        if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
        const resolved = resolveRelativePath(filePath, spec);
        if (!opened.files.has(resolved)) {
          try { return new URL(spec, absBaseUrl).href; } catch { return spec; }
        }
        return buildBlobModule(resolved, visiting) ?? spec;
      };
      const patched = raw
        .replaceAll('import.meta.url', 'window.__TENDRIL_PRIVATE__.moduleBaseUrl')
        .replace(/(\b(?:from|import)\s*['"])((?:\.\.?\/|\/)[^'"]+)(['"])/gu, (_, pre, spec, post) => `${pre}${rewriteSpec(spec)}${post}`)
        .replace(/(\bimport\s*\(\s*['"])((?:\.\.?\/|\/)[^'"]+)(['"]\s*\))/gu, (_, pre, spec, post) => `${pre}${rewriteSpec(spec)}${post}`);
      visiting.delete(filePath);
      const url = URL.createObjectURL(new Blob([patched], { type: 'text/javascript; charset=utf-8' }));
      moduleUrls.set(filePath, url);
      blobUrls.set(`__mod__:${filePath}`, url);
      return url;
    };
    entryUrl = buildBlobModule(opened.entry);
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
