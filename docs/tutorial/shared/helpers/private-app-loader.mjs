// Browser-side loader for a private page's private release.
//
// The page's public release is only the generic Tendriller shell, Worker and shared runtime
// chunks. Once the session holds a key group, its encrypted releases topic names the private
// release: files that are that group's private content (@tendriller/core/private-publication).
// The page Worker reads them from the log service (`privatePub.*`), decrypts and checks every
// file's SHA-256 (epoch keys never leave the Worker); this loader mounts
// them in the Service Worker at `/_tendril/private/<treeRoot>/*` (a Blob URL fallback on a cold
// first visit), hydrates the private HTML, CSS and params, and runs the private application.
import { isReleasesTopic, resolveEncryptedBranch } from '@tendriller/core/private-publication';
import { browserProfileId } from './browser-profile.mjs';
import { openPageStorage } from './page-storage.mjs';
import { waitingApprovalWords } from './approval-words.mjs';

/** @typedef {import('@tendriller/core/page-session').PageSession} PageSession */
/** @typedef {import('@tendriller/core/private-publication').PrivateRelease} PrivateRelease */
/** @typedef {import('@tendriller/core/private-publication').PrivateReleasesState} PrivateReleasesState */
/** Releases states by key group (`default` for the page's own). @typedef {Readonly<Record<string, PrivateReleasesState>>} Publications */
/** @typedef {ReturnType<typeof import('@tendriller/core/private-publication').selfAdmissionContext> & { readonly selfLinkId?: string }} IdentityContext Who this device is, as release routes name it. */
/** @typedef {import('@tendriller/core/browser-owner').BrowserOwnerAttachment} BrowserOwnerAttachment */
/** A file of an opened release. @typedef {{ readonly bytes: Uint8Array<ArrayBuffer>, readonly type: string }} ReleaseFile */
/**
 * A release's files as far as they are on this device, and how to fetch the rest.
 * @typedef {object} LoadedRelease
 * @property {Map<string, ReleaseFile>} files
 * @property {readonly { readonly path: string }[]} [lazy] Files the release has and has not fetched.
 * @property {(path: string) => Promise<ReleaseFile | null | undefined>} readFile
 */
/**
 * `privatePub.open`'s answer as the loader serves it.
 * @typedef {Omit<import('@tendriller/core/private-publication').OpenedPrivateRelease, 'files' | 'readFile'> & LoadedRelease & { files: Map<string, ReleaseFile>, lazy: import('@tendriller/core/private-publication').OpenedPrivateRelease['lazy'], rootHash: string }} SessionRelease
 */

function parseFragmentBranch() {
  if (typeof location === 'undefined') return null;
  const hash = location.hash || '';
  const m = /^#~([a-z0-9][a-z0-9_-]{0,47})(?:\/.*)?$/u.exec(hash);
  return m ? m[1] : null;
}

async function ensureServiceWorkerController(timeoutMs = 350) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
  // On a cold visit, the Service Worker's `install` handler precaches the publication before it
  // activates and claims. If no active or waiting worker exists yet, waiting 350 ms just stalls
  // first paint before falling back to Blob URLs anyway.
  if (typeof navigator.serviceWorker.getRegistration === 'function') {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
      if (!reg || (!reg.active && !reg.waiting)) return null;
    } catch { /* fall through to bounded wait */ }
  }
  return /** @type {Promise<ServiceWorker | null>} */ (new Promise(resolve => {
    let done = false;
    const finish = (/** @type {ServiceWorker | null} */ sw) => {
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
    // wait briefly for an active/waiting worker to claim this tab, then fall back to Blob URLs.
    navigator.serviceWorker.ready.then(() => {
      if (navigator.serviceWorker.controller) finish(navigator.serviceWorker.controller);
    }).catch(() => {});
  }));
}

/**
 * Hand a release's files to the Service Worker; false when this tab has none or it does not answer.
 * @param {string} releaseId
 * @param {Map<string, ReleaseFile>} filesMap
 * @param {Promise<ServiceWorker | null>} controller
 * @param {(path: string, text: string) => string} [patch]
 * @returns {Promise<boolean>}
 */
async function mountInServiceWorker(releaseId, filesMap, controller, patch) {
  // Content can take longer than the bounded claim wait. Prefer a controller
  // that arrived meanwhile instead of needlessly choosing the Blob fallback.
  const sw = (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) || await controller;
  if (!sw) return false;
  const files = [...filesMap.entries()].map(([path, entry]) => {
    let bytes = entry.bytes;
    if (patch && /\.m?js$/u.test(path)) {
      const source = new TextDecoder().decode(entry.bytes);
      const patched = patch(path, source);
      if (patched !== source) bytes = new TextEncoder().encode(patched);
    }
    return { path, bytes, type: entry.type };
  });
  return /** @type {Promise<boolean>} */ (new Promise(resolve => {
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
  }));
}

const STATIC_IMPORT = /(\b(?:from|import)\s*['"])((?:\.\.?\/|\/)[^'"]+)(['"])/gu;
// The page builder's minifier writes import(`./x.mjs`)
const DYNAMIC_IMPORT = /(\bimport\s*\(\s*['"`])((?:\.\.?\/|\/)[^'"`$]+)(['"`]\s*\))/gu;
const CSS_URL = /\burl\(\s*(['"]?)((?!\/|#|[a-z][a-z\d+.-]*:)[^'"()?#\s]+)\1\s*\)/giu;

function resolveRelativePath(/** @type {string} */ fromFile, /** @type {string} */ spec) {
  const baseParts = fromFile.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') baseParts.pop();
    else baseParts.push(seg);
  }
  return baseParts.join('/');
}

/**
 * The modules of a private release. It opens with its first small files only (2 MiB, see
 * `openPrivateRelease`), while a module runs only once everything it imports is there: `read(path)`
 * fetches what `path` still lacks, and a dynamic import of a module that is not here yet is
 * rewritten to ask for it (`importModule`) at the time.
 * @param {LoadedRelease} opened
 */
export function releaseModules(opened) {
  const { files } = opened;
  const lazy = new Set((opened.lazy ?? []).map(f => f.path));
  /** @type {Map<string, string[]>} */
  const imports = new Map();
  const importsOf = (/** @type {string} */ path, dynamic = false) => {
    const key = `${path}${dynamic ? ' dynamic' : ''}`;
    let found = imports.get(key);
    if (!found) {
      const text = /\.m?js$/u.test(path) ? new TextDecoder().decode(/** @type {ReleaseFile} */ (files.get(path)).bytes) : ''; // only files that are here are asked for
      imports.set(key, found = [...text.matchAll(STATIC_IMPORT), ...(dynamic ? text.matchAll(DYNAMIC_IMPORT) : [])].filter(m => !m[2].startsWith('/')).map(m => resolveRelativePath(path, m[2])));
    }
    return found;
  };
  const complete = (/** @type {string} */ path) => {
    const seen = new Set([path]);
    for (const p of seen) {
      if (!files.has(p)) { if (lazy.has(p)) return false; continue; }
      for (const next of importsOf(p)) seen.add(next);
    }
    return true;
  };
  return {
    has: (/** @type {string} */ path) => files.has(path) || lazy.has(path),
    /** Whether anything had to be fetched. `dynamic`: also what it may import later. */
    async read(/** @type {string} */ path, { dynamic = false } = {}) {
      if (lazy.size === 0) return false;
      let fetched = false;
      /** @type {Set<string>} */
      const seen = new Set();
      for (let level = [path]; level.length;) {
        for (const p of level) seen.add(p);
        await Promise.all(level.filter(p => !files.has(p) && lazy.has(p)).map(async p => {
          const file = await opened.readFile(p);
          if (!file) throw Object.assign(new Error(`${p} of this release could not be read`), { code: 'private_content_missing' });
          files.set(p, file);
          fetched = true;
        }));
        level = [...new Set(level.filter(p => files.has(p)).flatMap(p => importsOf(p, dynamic)))].filter(p => !seen.has(p));
      }
      return fetched;
    },
    /** `text` of module `path`, where dynamic imports wait for what is not here yet. */
    patch: (/** @type {string} */ path, /** @type {string} */ text) => lazy.size === 0 ? text : text.replace(DYNAMIC_IMPORT, (whole, _, spec) => {
      const target = resolveRelativePath(path, spec);
      return spec.startsWith('/') || complete(target) ? whole : `window.__TENDRIL_PRIVATE__.importModule(${JSON.stringify(target)})`;
    }),
  };
}

/** @type {WeakMap<Publications, IdentityContext>} */
const LIST_CONTEXT = new WeakMap();

/** @param {PageSession} session */
async function readPrivateList(session) {
  const listed = /** @type {(IdentityContext & { publicationsByGroup?: Publications }) | null | undefined} */ (await session.extensions.call('privatePub.list', []));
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

/**
 * @param {PageSession} session
 * @param {IdentityContext} [ctx] What the Worker said.
 * @param {IdentityContext} [explicit] What the caller said, which wins.
 */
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

function hasAnyRoutes(/** @type {Publications | null | undefined} */ publicationsByGroup) {
  for (const state of Object.values(publicationsByGroup ?? {})) {
    if (state?.routes && typeof state.routes === 'object' && Object.keys(state.routes).length > 0) return true;
  }
  return false;
}

/**
 * Every private releases state this session's Worker can read, by key group (`default` plus any
 * declared group it holds).
 * @param {PageSession} session
 * @returns {Promise<Publications>}
 */
export async function readDecryptedPublications(session) {
  return (await readPrivateList(session)).publicationsByGroup;
}

/**
 * Wait until at least one decrypted publication is available in the group's `tendriller.releases` topic
 * (or until `timeoutMs` elapses). Emits status hints via `onStatus` while waiting for admission/sync.
 * @param {PageSession} session
 * @param {{ timeoutMs?: number, onStatus?: (hint: string) => void }} [options]
 * @returns {Promise<Publications | null>}
 */
export async function waitForEncryptedPublication(session, { timeoutMs = 60_000, onStatus } = {}) {
  return new Promise(resolve => {
    let settled = false, checking = false, dirty = false;
    /** @type {Function[]} */
    const stops = [];
    const submit = (/** @type {unknown} */ stop) => { if (typeof stop === 'function') stops.push(stop); };
    const finish = (/** @type {Publications | null} */ value) => {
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
    submit(session.extensions?.subscribe?.(value => {
      const message = /** @type {{ topic?: unknown, state?: { phase?: string, waitingForKeys?: boolean, approval?: import('./approval-words.mjs').ApprovalNeeded | null } } | null | undefined} */ (value);
      if (message?.topic !== 'admission') return;
      const st = message.state;
      const key = st?.phase === 'admitted' && st?.waitingForKeys ? 'waiting-keys' : st?.phase;
      const hint = /** @type {Record<string, string>} */ ({
        'waiting-approval': waitingApprovalWords(st?.approval).detail,
        'waiting-keys': 'Browser admitted. Retrieving the encrypted page keys…',
        'waiting-admission': 'Waiting for one of your devices or your agent to let this browser in.',
        removed: 'This browser was removed from the page.',
      })[key ?? ''];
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

const rootHashOf = (/** @type {string} */ treeRoot) => String(treeRoot).replace(/^tree:sha256-/u, '');

/**
 * @param {{ session: PageSession, release: PrivateRelease }} input
 * @returns {Promise<SessionRelease>}
 */
async function openReleaseViaSession({ session, release }) {
  const toBytes = (/** @type {Uint8Array | ArrayBuffer} */ value) => /** @type {Uint8Array<ArrayBuffer>} */ (value instanceof Uint8Array ? value : new Uint8Array(value));
  const listed = /** @type {Omit<import('@tendriller/core/private-publication').OpenedPrivateRelease, 'readFile'>} */ (await session.extensions.call('privatePub.open', [{ release }]));
  const files = new Map(listed.files.map(item => [item.path, { bytes: toBytes(item.bytes), type: item.type }]));
  const opened = {
    ...listed,
    files,
    async readFile(/** @type {string} */ path) {
      if (files.has(path)) return files.get(path);
      const res = /** @type {import('@tendriller/core/private-publication').OpenedFile | null} */ (await session.extensions.call('privatePub.readFile', [{ release, path }]));
      return res ? { bytes: toBytes(res.bytes), type: res.type } : null;
    },
  };
  return { ...opened, rootHash: rootHashOf(opened.treeRoot) };
}

/** A release whose files this device has not fetched yet (`private_content_missing`). */
const contentMissing = (/** @type {unknown} */ error) => thrown(error)?.code === 'private_content_missing' || /private_content_missing|is not available yet/u.test(String(thrown(error)?.message ?? error));
/** What a failed call threw, as far as it is read here. */
const thrown = (/** @type {unknown} */ error) => /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (error);
/** A device's sealed reference to a release (`privatePub.remember`). @typedef {object} ReleaseRef */
/** The part of a page's storage the remembered releases use. @typedef {Pick<Storage, 'getItem' | 'setItem'>} ReleaseStorage */

/**
 * The private releases this device opened, newest first (at most `REMEMBERED_RELEASES` per group
 * and branch). A device that started from a checkpoint holds no command older than it, and the
 * releases program keeps only each branch's current release, so the log alone cannot name a
 * release this device ran before. Each record is sealed under its group's key in the device's
 * local content store (`privatePub.remember`); the page's own storage (removed with the page's
 * local data) keeps only the sealed references, so it tells no more than the log at rest.
 */
export const REMEMBERED_RELEASES = 2;
const rememberedKey = (/** @type {string} */ group, /** @type {string} */ branch) => `private-releases:${group}:${branch}`;
const sameRef = (/** @type {ReleaseRef} */ a, /** @type {ReleaseRef} */ b) => JSON.stringify(a) === JSON.stringify(b);
/**
 * @param {ReleaseStorage | null | undefined} storage
 * @param {string} group
 * @param {string} branch
 * @returns {ReleaseRef[]}
 */
function rememberedRefs(storage, group, branch) {
  try {
    const list = JSON.parse(storage?.getItem(rememberedKey(group, branch)) ?? '[]');
    return Array.isArray(list) ? list.filter(ref => ref && typeof ref === 'object') : [];
  } catch { return []; }
}
/**
 * The releases this device remembers for `group` and `branch`, newest first (those it can still open).
 * @param {PageSession} session
 * @param {ReleaseStorage | null | undefined} storage
 * @param {string} group
 * @param {string} branch
 * @returns {Promise<PrivateRelease[]>}
 */
export async function rememberedReleases(session, storage, group, branch) {
  /** @type {PrivateRelease[]} */
  const out = [];
  for (const ref of rememberedRefs(storage, group, branch)) {
    const release = /** @type {PrivateRelease | null} */ (await session.extensions.call('privatePub.recall', [{ ref }]).catch(() => null));
    if (release && typeof release.treeRoot === 'string' && Array.isArray(release.files)) out.push(release);
  }
  return out;
}
/**
 * Remember `release` as opened on this device (sealed; see `rememberedReleases`).
 * @param {PageSession} session
 * @param {ReleaseStorage | null | undefined} storage
 * @param {string} group
 * @param {string} branch
 * @param {PrivateRelease | null | undefined} release
 * @returns {Promise<void>}
 */
export async function rememberRelease(session, storage, group, branch, release) {
  if (!storage || !release || typeof release.treeRoot !== 'string') return;
  let ref;
  try { ref = /** @type {ReleaseRef | null | undefined} */ (await session.extensions.call('privatePub.remember', [{ release, group }])); }
  catch (error) { if (typeof window !== 'undefined' && window.__TENDRIL_PRIVATE_BOOT__) window.__TENDRIL_PRIVATE_BOOT__.rememberError = String(thrown(error)?.code ?? thrown(error)?.message ?? error).slice(0, 200); return; }
  if (!ref) return;
  // Sealing is convergent: the same release has the same reference
  const list = [ref, ...rememberedRefs(storage, group, branch).filter(other => !sameRef(other, ref))];
  try { storage.setItem(rememberedKey(group, branch), JSON.stringify(list.slice(0, REMEMBERED_RELEASES))); } catch { return; }
  for (const dropped of list.slice(REMEMBERED_RELEASES)) void session.extensions.call('privatePub.forget', [{ ref: dropped }]).catch(() => {});
}

/** This page's storage for the remembered releases, or null without a page configuration or storage. */
function releaseStorage(/** @type {{ readonly applicationId?: string } | null | undefined} */ configuration) {
  try { return configuration?.applicationId ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : null; }
  catch { return null; }
}

/**
 * Open `release`, or, while its files are not on this device yet (it was published while the device
 * was offline, or the device has not fetched it), the newest earlier release of its branch whose
 * files are: a page that opens offline right after a publish runs the release it already had, never
 * an error. The newer release is fetched once the device is online, and the page then switches to it
 * (`followPrivateRelease`) or opens it on its next load.
 * @template [T=SessionRelease]
 * @param {{
 *   session: PageSession,
 *   release: PrivateRelease,
 *   group?: string,
 *   branch?: string,
 *   open?: (input: { session: PageSession, release: PrivateRelease }) => Promise<T>,
 *   storage?: ReleaseStorage | null,
 * }} input
 * @returns {Promise<{ opened: T, release: PrivateRelease, newer: PrivateRelease | null }>} `newer`: the
 *   newest release, when an earlier one was opened in its place.
 */
export async function openReadableRelease({ session, release, group = 'default', branch = 'main', open = /** @type {(input: { session: PageSession, release: PrivateRelease }) => Promise<T>} */ (openReleaseViaSession), storage = null }) {
  // What this boot tried, for diagnosis (`window.__TENDRIL_PRIVATE_BOOT__`)
  /** @type {{ newest: string, tried: { treeRoot: string, opened?: true, error?: string }[], history: unknown, remembered?: string[], storage?: number | null }} */
  const record = { newest: release.treeRoot, tried: [], history: null };
  if (typeof window !== 'undefined') window.__TENDRIL_PRIVATE_BOOT__ = record;
  const attempt = async (/** @type {PrivateRelease} */ candidate) => {
    try {
      const opened = await open({ session, release: candidate });
      record.tried.push({ treeRoot: candidate.treeRoot, opened: true });
      // Seal the remembered release in the background without contending with immediate app boot.
      const saveRemembered = () => { void rememberRelease(session, storage, group, branch, candidate); };
      if (typeof setTimeout === 'function') setTimeout(saveRemembered, 250);
      else saveRemembered();
      return opened;
    }
    catch (error) { record.tried.push({ treeRoot: candidate.treeRoot, error: String(thrown(error)?.code ?? thrown(error)?.message ?? error).slice(0, 200) }); throw error; }
  };
  try { return { opened: await attempt(release), release, newer: null }; }
  catch (error) {
    if (!contentMissing(error)) throw error;
    // The releases this device opened before, then the earlier ones its log still holds
    const remembered = await rememberedReleases(session, storage, group, branch);
    record.remembered = remembered.map(r => r.treeRoot);
    record.storage = storage ? rememberedRefs(storage, group, branch).length : null;
    /** @type {PrivateRelease[]} */
    let history = [];
    try { history = /** @type {PrivateRelease[]} */ (await session.extensions.call('privatePub.history', [{ group, branch }])); }
    catch (failure) { record.history = String(thrown(failure)?.code ?? thrown(failure)?.message ?? failure).slice(0, 200); }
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

/** The reason a private page gives while it holds a release switch (see `followPrivateRelease`). */
export const PRIVATE_RELEASE_PENDING = 'Waiting to fetch the new private release on this device';

/** When a private release that could not be fetched is tried again, unless something else asks sooner. */
const PRIVATE_FETCH_RETRY_MS = 30_000;

/**
 * Bring this page to the newest private release of its branch, through the page runtime's
 * publication updates (window.tendril.publication), so drafts, holds and calls defer the switch as
 * they do for any release:
 * - A release that reaches the log is fetched (its eager files, as a boot reads them; lazy files stay
 *   lazy) and then announced (`privateRelease`). The host announces only the public shell, which a new
 *   private release usually leaves as it is.
 * - A switch the host announced is held until the newest private release is on this device: a page
 *   never reloads into a release whose private files it cannot open.
 * A failed fetch is tried again when the device is back online, when the log changes while a switch
 * is held, and after `PRIVATE_FETCH_RETRY_MS`. Returns a stop function.
 * @typedef {object} HeldPublication The page runtime's publication updates, as far as a switch is held.
 * @property {(hook: () => Promise<boolean | void>) => (() => void) | void} onBeforeReload
 * @property {(reason: string) => () => void} hold
 * @property {(newer: boolean) => void} [privateRelease]
 */
/**
 * @param {object} options
 * @param {PageSession} options.session
 * @param {Partial<HeldPublication> | null | undefined} options.publication
 * @param {string} options.group
 * @param {string} options.branch
 * @param {string} options.running The tree root of the release this page runs.
 * @param {() => Promise<PrivateRelease | null>} [options.newest]
 * @param {(release: PrivateRelease) => Promise<unknown>} [options.fetchRelease]
 * @param {Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null} [options.target]
 * @returns {() => void}
 */
export function followPrivateRelease({ session, publication, group, branch, running,
  newest = async () => (await readDecryptedPublications(session))[group]?.branches?.[branch]?.current ?? null,
  fetchRelease = release => openReleaseViaSession({ session, release }), target = typeof window !== 'undefined' ? window : null }) {
  if (!publication || typeof publication.onBeforeReload !== 'function' || typeof publication.hold !== 'function') return () => {};
  const updates = /** @type {HeldPublication} */ (publication);
  const local = new Set([running]);
  /** @type {(() => void) | null} */
  let release = null;
  /** @type {Promise<void> | null} */
  let fetching = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let again;
  let stopped = false;
  const letGo = () => { const done = release; release = null; done?.(); };
  /** The newest release once it is on this device (another may be published while one is fetched). */
  const fetchNewest = async () => {
    for (;;) {
      const record = await newest().catch(() => null);
      if (!record || local.has(record.treeRoot)) return record;
      fetching ??= fetchRelease(record).then(() => { local.add(record.treeRoot); }).finally(() => { fetching = null; });
      await fetching;
    }
  };
  const look = () => {
    if (stopped) return;
    void fetchNewest().then(record => {
      if (stopped) return;
      clearTimeout(again);
      letGo();
      if (record) updates.privateRelease?.(record.treeRoot !== running);
    }, () => {
      clearTimeout(again);
      if (!stopped) again = setTimeout(look, PRIVATE_FETCH_RETRY_MS);
    });
  };
  const stopBefore = updates.onBeforeReload(async () => {
    const record = await newest().catch(() => null);
    if (!record || local.has(record.treeRoot)) return;
    // Held until the newest release is fetched; its release lets the switch go ahead
    release ??= updates.hold(PRIVATE_RELEASE_PENDING);
    look();
    return false;
  });
  target?.addEventListener?.('online', look);
  const stopChange = session.onChange?.(change => { if (release || !change?.changedTopics || change.changedTopics.some(isReleasesTopic)) look(); });
  // One that reached the log while this release was opening, or that this boot could not open yet
  look();
  return () => {
    stopped = true;
    clearTimeout(again);
    /** @type {(() => unknown) | undefined} */ (stopBefore)?.(); stopChange?.();
    target?.removeEventListener?.('online', look);
    letGo();
  };
}

/**
 * Put `css` into `style`, with the images it names (relative to `cssPath`) from the release. The
 * page does not wait for images it did not open with: they follow.
 */
/**
 * @typedef {object} ReleaseAssets
 * @property {Map<string, ReleaseFile>} files
 * @property {(path: string) => boolean} has
 * @property {(path: string) => Promise<string | null>} assetUrl
 */
/**
 * @param {HTMLStyleElement} style
 * @param {string} css
 * @param {string} cssPath
 * @param {ReleaseAssets} assets
 */
async function fillStyle(style, css, cssPath, { files, has, assetUrl }) {
  /** @type {Map<string, string>} */
  const urls = new Map();
  const targetOf = (/** @type {string} */ spec) => resolveRelativePath(cssPath, spec);
  const write = () => {
    style.textContent = css.replace(CSS_URL, (whole, _, spec) => {
      const target = targetOf(spec);
      return has(target) ? `url("${urls.get(target) ?? 'data:,'}")` : whole;
    });
  };
  const read = async (/** @type {string} */ path) => { const url = await assetUrl(path).catch(() => null); if (url) urls.set(path, url); };
  const named = [...new Set([...css.matchAll(CSS_URL)].map(m => targetOf(m[2])))].filter(has);
  await Promise.all(named.filter(p => files.has(p)).map(read));
  write();
  const later = named.filter(p => !files.has(p));
  if (later.length) void Promise.all(later.map(read)).then(write);
}

/**
 * @param {string} htmlText
 * @param {ReleaseAssets & { styleNodes: Element[] }} assets
 */
async function hydrateEncryptedHtml(htmlText, { files, has, assetUrl, styleNodes }) {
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
      await fillStyle(style, node.textContent ?? '', 'index.html', { files, has, assetUrl });
      document.head.appendChild(style);
      styleNodes.push(style);
    } else if (node.tagName === 'LINK') {
      const rawHref = node.getAttribute('href') || '';
      const cleanPath = rawHref.replace(/^\.\//u, '');
      if (files.has(cleanPath)) {
        const entry = /** @type {ReleaseFile} */ (files.get(cleanPath));
        const style = document.createElement('style');
        style.dataset.tendrilPrivateCss = cleanPath;
        await fillStyle(style, new TextDecoder().decode(entry.bytes), cleanPath, { files, has, assetUrl });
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
  // An <img src="./..."> of the release never asks the network for it: it is not published there.
  for (const img of parsed.body.querySelectorAll('img[src]')) {
    const cleanPath = (img.getAttribute('src') || '').replace(/^\.\//u, '');
    if (!has(cleanPath)) continue;
    img.removeAttribute('src');
    img.dataset.tendrilPrivateSrc = cleanPath;
  }
  document.body.innerHTML = parsed.body.innerHTML;
  const show = async (/** @type {HTMLImageElement} */ img) => {
    const path = /** @type {string} */ (img.dataset.tendrilPrivateSrc); // only images marked above
    delete img.dataset.tendrilPrivateSrc;
    const url = await assetUrl(path).catch(() => null);
    if (url) img.setAttribute('src', url);
  };
  const images = [...document.body.querySelectorAll(/** @type {'img'} */ ('img[data-tendril-private-src]'))];
  const later = images.filter(img => !files.has(img.dataset.tendrilPrivateSrc ?? ''));
  await Promise.all(images.filter(img => !later.includes(img)).map(show));
  for (const img of later) void show(img);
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
function resolveAbsoluteBase(/** @type {string | undefined} */ rawBase) {
  if (typeof location === 'undefined') return rawBase || './';
  try {
    return new URL(rawBase || './', location.href).href;
  } catch {
    return location.href;
  }
}

/**
 * What `bootPrivateApp` needs: the page's session, and what the shell already read.
 * @typedef {object} BootPrivateAppOptions
 * @property {PageSession} session
 * @property {BrowserOwnerAttachment | null} [attachment] The shell's Worker attachment, handed to the app.
 * @property {import('./boot-fetch.mjs').PageConfiguration | null} [configuration]
 * @property {Element | null} [root] Where a `mount()` app renders.
 * @property {string} [baseUrl]
 * @property {Record<string, unknown>} [sharedModules]
 * @property {Record<string, unknown>} [context] Passed to `mount()` beside `session` and `privateApp`.
 * @property {Publications | null} [publicationsByGroup]
 * @property {string | null} [selfPublicKey]
 * @property {string | null} [selfAccountId]
 * @property {string | null} [selfInviteId]
 * @property {readonly string[] | null} [selfInviteIds]
 * @property {string | null} [selfLinkId]
 */
/**
 * @typedef {object} PrivateAppApi What the private app is given (`window.tendril.privateApp`).
 * @property {string} branch
 * @property {string} group
 * @property {string} treeRoot
 * @property {string} moduleBaseUrl
 * @property {Readonly<Record<string, unknown>>} params
 * @property {import('./boot-fetch.mjs').PageConfiguration | null} configuration
 * @property {readonly { readonly group: string, readonly branch: string }[]} available
 * @property {string[]} files
 * @property {string[]} lazy
 * @property {Record<string, unknown>} sharedModules
 * @property {(path: string) => Promise<Uint8Array | null>} readAsset
 * @property {(path: string) => Promise<string | null>} assetUrl
 * @property {(path: string) => Promise<string | null>} moduleUrl
 * @property {(path: string) => Promise<any>} importModule `any`: the module's own exports.
 * @property {(path: string) => Promise<string | null>} workerUrl
 * @property {(branch: string) => void} switchBranch
 * @property {unknown} definition
 * @property {(definition: unknown) => void} registerDefinition
 * @property {(observations: unknown) => void} registerObservations
 * @property {(options?: { applicationId?: string }) => BrowserOwnerAttachment | null} takeOwner
 */
/**
 * Preload static external SDK/import-map module imports across all decrypted private-app scripts
 * in parallel right after decryption, eliminating serial discovery across `app.mjs` -> `page.mjs` -> SDK.
 * @param {Map<string, ReleaseFile>} files
 * @param {string} absBaseUrl
 */
function preloadExternalImports(files, absBaseUrl) {
  if (typeof document === 'undefined' || !document.head) return;
  /** @type {Record<string, string>} */
  const imports = {};
  for (const el of document.querySelectorAll('script[type="importmap"]')) {
    try {
      const parsed = JSON.parse(el.textContent || '{}');
      if (parsed && typeof parsed.imports === 'object' && parsed.imports) Object.assign(imports, parsed.imports);
    } catch { /* ignore malformed import map */ }
  }
  const prefixes = Object.keys(imports).filter(k => k.endsWith('/')).sort((a, b) => b.length - a.length);
  /** @type {Set<string>} */
  const existing = new Set();
  for (const link of document.head.querySelectorAll('link[rel="modulepreload"][href]')) {
    try { existing.add(new URL(link.getAttribute('href') || '', document.baseURI).href); } catch { /* ignore */ }
  }
  const decoder = new TextDecoder();
  const externalImport = /\b(?:from|import)\s*['"]([^'"]+)['"]/gu;
  /** @type {Set<string>} */
  const urls = new Set();
  for (const [path, file] of files) {
    if (!/\.m?js$/u.test(path)) continue;
    const text = decoder.decode(file.bytes);
    externalImport.lastIndex = 0;
    let m;
    while ((m = externalImport.exec(text)) !== null) {
      const spec = m[1];
      if (!spec || spec.startsWith('./') || spec.startsWith('../')) continue;
      let target = null;
      if (spec.startsWith('/_tendril/')) target = spec;
      else if (Object.hasOwn(imports, spec)) target = imports[spec];
      else {
        const prefix = prefixes.find(p => spec.startsWith(p));
        if (prefix) target = imports[prefix] + spec.slice(prefix.length);
      }
      if (!target) continue;
      try {
        const href = new URL(target, absBaseUrl).href;
        if (!existing.has(href)) urls.add(href);
      } catch { /* ignore */ }
    }
  }
  for (const href of urls) {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = href;
    document.head.appendChild(link);
  }
}

/**
 * @param {BootPrivateAppOptions} options
 * @returns {Promise<(PrivateAppApi & { unmount: () => void }) | null>} Null when no release is readable here.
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
} = /** @type {BootPrivateAppOptions} */ ({})) {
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
    listCtx = await readPrivateList(session).catch(() => /** @type {IdentityContext} */ ({}));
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

  const modules = releaseModules(opened);
  await modules.read(opened.entry);
  const swMounted = await mountInServiceWorker(opened.rootHash, opened.files, controller, (opened.lazy?.length ?? 0) > 0 ? modules.patch : undefined);
  /** @type {Map<string, string>} */
  const blobUrls = new Map();
  /** @type {Element[]} */
  const styleNodes = [];

  /** @returns {Promise<string | null>} */
  const assetUrl = async (/** @type {string} */ path) => {
    const clean = String(path).replace(/^\.\//u, '');
    if (swMounted && opened.files.has(clean)) {
      return new URL(`_tendril/private/${opened.rootHash}/${clean}`, absBaseUrl).href;
    }
    if (blobUrls.has(clean)) return /** @type {string} */ (blobUrls.get(clean));
    const entry = await opened.readFile(clean);
    if (!entry) return null;
    const url = URL.createObjectURL(new Blob([entry.bytes], { type: entry.type }));
    blobUrls.set(clean, url);
    return url;
  };

  const readAsset = async (/** @type {string} */ path) => {
    const clean = String(path).replace(/^\.\//u, '');
    const entry = await opened.readFile(clean);
    return entry ? entry.bytes : null;
  };

  // Support multi-file relative ESM trees (e.g. Oxc `tendril-build.wasm` output) even on cold
  // visits before the Service Worker has claimed: recursively rewrite relative module imports
  // inside `opened.files` to Blob URLs.
  const moduleBaseUrl = typeof document !== 'undefined' ? document.baseURI : absBaseUrl;
  /** @type {Map<string, string>} */
  const moduleUrls = new Map();
  /** @returns {string | null} */
  const buildBlobModule = (/** @type {string} */ filePath, /** @type {Set<string>} */ visiting = new Set(), built = moduleUrls) => {
    if (built.has(filePath)) return /** @type {string} */ (built.get(filePath));
    const file = opened.files.get(filePath);
    if (!file) return null;
    if (visiting.has(filePath)) return null;
    visiting.add(filePath);
    const raw = new TextDecoder().decode(file.bytes);
    const rewriteSpec = (/** @type {string} */ spec) => {
      if (spec.startsWith('/')) {
        try { return new URL(spec, absBaseUrl).href; } catch { return spec; }
      }
      if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
      const resolved = resolveRelativePath(filePath, spec);
      if (!opened.files.has(resolved)) {
        try { return new URL(resolved, absBaseUrl).href; } catch { return spec; }
      }
      return buildBlobModule(resolved, visiting, built) ?? spec;
    };
    const patched = modules.patch(filePath, raw)
      .replaceAll('import.meta.url', JSON.stringify(moduleBaseUrl))
      .replace(STATIC_IMPORT, (_, pre, spec, post) => `${pre}${rewriteSpec(spec)}${post}`)
      .replace(DYNAMIC_IMPORT, (_, pre, spec, post) => `${pre}${rewriteSpec(spec)}${post}`);
    visiting.delete(filePath);
    const url = URL.createObjectURL(new Blob([patched], { type: 'text/javascript; charset=utf-8' }));
    built.set(filePath, url);
    blobUrls.set(`__mod__:${filePath}${built === moduleUrls ? '' : `:${url}`}`, url);
    return url;
  };
  /** Where a module of the release can be imported from. */
  const moduleUrl = async (/** @type {string} */ path) => {
    const clean = String(path).replace(/^\.\//u, '');
    if (!modules.has(clean)) return null;
    // The Service Worker serves what it was given: a module read since then has to go there too
    if (await modules.read(clean) && swMounted) await mountInServiceWorker(opened.rootHash, opened.files, controller, modules.patch);
    return swMounted ? assetUrl(clean) : buildBlobModule(clean);
  };
  /**
   * Where a worker of the release can be started from. A worker cannot ask this page for modules, so
   * everything it may import is read first; it needs no Service Worker.
   */
  const workerUrl = async (/** @type {string} */ path) => {
    const clean = String(path).replace(/^\.\//u, '');
    if (!modules.has(clean)) return null;
    await modules.read(clean, { dynamic: true });
    // Built apart from the page's modules: those may ask the page for what was not here then
    return buildBlobModule(clean, new Set(), new Map());
  };
  // A module that is not in the release fails the import itself
  const importModule = async (/** @type {string} */ path) => import(/* @vite-ignore */ /** @type {string} */ (await moduleUrl(path)));

  const mergedConfiguration = configuration && typeof configuration === 'object'
    ? {
        ...configuration,
        ...(opened.params && Object.keys(opened.params).length > 0 ? { params: { ...(configuration.params ?? {}), ...opened.params } } : {}),
      }
    : null;

  /** @type {unknown} */
  let registeredDefinition = null;
  let ownerHandedOff = false;

  const switchBranch = (/** @type {string} */ targetBranch) => {
    if (typeof location !== 'undefined') {
      location.hash = `#~${targetBranch}`;
      location.reload();
    }
  };

  /** @type {PrivateAppApi} */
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
    moduleUrl,
    importModule,
    workerUrl,
    switchBranch,
    get definition() { return registeredDefinition; },
    registerDefinition(/** @type {unknown} */ def) { registeredDefinition = def; },
    registerObservations(/** @type {unknown} */ obs) {
      if (obs && typeof obs === 'object') {
        void session.extensions?.call?.('observations.configure', [obs]).catch(() => {});
      }
    },
    takeOwner(/** @type {{ applicationId?: string } | undefined} */ opts) {
      if (!attachment || ownerHandedOff) return null;
      if (opts?.applicationId && session.applicationId && opts.applicationId !== session.applicationId) return null;
      ownerHandedOff = true;
      return attachment;
    },
  };

  followPrivateRelease({ session, publication: /** @type {{ tendril?: { publication?: Partial<HeldPublication> } }} */ (/** @type {unknown} */ (globalThis)).tendril?.publication, group, branch, running: opened.treeRoot });

  if (typeof window !== 'undefined') {
    window.__TENDRIL_PRIVATE__ = /** @type {Window['__TENDRIL_PRIVATE__']} */ (/** @type {unknown} */ (api));
    if (window.tendril && typeof window.tendril === 'object' && Object.isExtensible(window.tendril)) {
      /** @type {{ privateApp?: PrivateAppApi }} */ (/** @type {unknown} */ (window.tendril)).privateApp = api;
    }
    const defaultBranchTarget = resolveEncryptedBranch({ publicationsByGroup, ...idCtx })?.branch ?? null;
    window.addEventListener('hashchange', () => {
      const next = parseFragmentBranch();
      if (!next) {
        if (defaultBranchTarget && defaultBranchTarget !== branch) location.reload();
        return;
      }
      if (next === branch) return;
      if (available.some(b => b.branch === next)) {
        location.reload();
        return;
      }
      // Re-check live releases so confidential branches published or synced after boot switch without a manual refresh.
      void readPrivateList(session).then(latest => {
        const refreshed = resolveEncryptedBranch({
          publicationsByGroup: latest.publicationsByGroup,
          ...resolveIdentityContext(session, latest, idCtx),
          fragmentBranch: next,
        });
        if (refreshed?.branch === next && parseFragmentBranch() === next) location.reload();
      }).catch(() => {});
    });
  }

  if (typeof document !== 'undefined') {
    preloadExternalImports(opened.files, absBaseUrl);
    const appHtml = opened.files.get('app.html');
    if (appHtml) {
      await hydrateEncryptedHtml(new TextDecoder().decode(appHtml.bytes), {
        files: opened.files,
        has: modules.has,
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
      await fillStyle(style, new TextDecoder().decode(cssFile.bytes), cssPath, { files: opened.files, has: modules.has, assetUrl });
      document.head.appendChild(style);
      styleNodes.push(style);
    }
  }

  /** @type {string | null} */
  let entryUrl;
  if (swMounted) {
    entryUrl = new URL(`_tendril/private/${opened.rootHash}/${opened.entry}`, absBaseUrl).href;
  } else {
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

  // `teardown` is whatever the app's mount answered
  const unmount = () => {
    try { if (typeof teardown === 'function') teardown(); } catch { /* ignore */ }
    for (const style of styleNodes) style.remove();
    for (const url of blobUrls.values()) URL.revokeObjectURL(url);
    blobUrls.clear();
  };

  if (typeof document !== 'undefined') document.dispatchEvent(new Event('tendril:private-ready'));
  return { ...api, unmount };
}
