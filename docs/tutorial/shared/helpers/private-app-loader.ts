// Browser-side loader for a private page's private release.
//
// The page's public release is only the generic Tendriller shell, Worker and shared runtime
// chunks. Once the session holds a key group, its encrypted releases topic names the private
// release: files that are that group's private content (@tendriller/core/private-publication).
// The page Worker reads them from the log service (`privatePub.*`), decrypts and checks every
// file's SHA-256 (epoch keys never leave the Worker); this loader mounts
// them in the Service Worker at `/_tendril/private/<treeRoot>/*` (a Blob URL fallback on a cold
// first visit), hydrates the private HTML, CSS and params, and runs the private application.
import { isReleasesTopic, resolveEncryptedBranch } from '@tendriller/core/private-publication-pure';
import { browserProfileId } from './browser-profile.ts';
import { openPageStorage } from './page-storage.ts';
import { waitingApprovalWords } from './approval-words.ts';
import type { ApprovalNeeded } from '@tendriller/core/log-admission';
import type { PageConfiguration } from './boot-fetch.ts';
import type { PageExtensionMethods, PageSession } from '@tendriller/core/page-session';
import type {
  OpenedPrivateRelease,
  PrivateRelease,
  PrivateReleasesState,
  selfAdmissionContext,
} from '@tendriller/core/private-publication';
import type { BrowserOwnerAttachment } from '@tendriller/core/browser-owner';

/** Releases states by key group (`default` for the page's own). */
export type Publications = Readonly<Record<string, PrivateReleasesState>>;

/** Who this device is, as release routes name it. */
export type IdentityContext = ReturnType<typeof selfAdmissionContext> & { readonly selfLinkId?: string };

/** A file of an opened release. */
export interface LoadedReleaseFile {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly type: string;
}

/** A release's files as far as they are on this device, and how to fetch the rest. */
export interface LoadedRelease {
  files: Map<string, LoadedReleaseFile>;
  /** Files the release has and has not fetched. */
  readonly lazy?: readonly { readonly path: string }[];
  readFile(path: string): Promise<LoadedReleaseFile | null | undefined>;
}

/** `privatePub.open`'s answer as the loader serves it. */
export type SessionRelease = Omit<OpenedPrivateRelease, 'files' | 'readFile'> & LoadedRelease & {
  files: Map<string, LoadedReleaseFile>;
  lazy: OpenedPrivateRelease['lazy'];
  rootHash: string;
};

function parseFragmentBranch(): string | null {
  if (typeof location === 'undefined') return null;
  const hash = location.hash || '';
  const m = /^#~([a-z0-9][a-z0-9_-]{0,47})(?:\/.*)?$/u.exec(hash);
  return m?.[1] ?? null;
}

async function ensureServiceWorkerController(timeoutMs = 350): Promise<ServiceWorker | null> {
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
  return new Promise<ServiceWorker | null>(resolve => {
    let done = false;
    const finish = (sw: ServiceWorker | null) => {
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
  });
}

/** Hand a release's files to the Service Worker; false when this tab has none or it does not answer. */
async function mountInServiceWorker(
  releaseId: string,
  filesMap: Map<string, LoadedReleaseFile>,
  controller: Promise<ServiceWorker | null>,
  patch?: (path: string, text: string) => string,
): Promise<boolean> {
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
  return new Promise<boolean>(resolve => {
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

const STATIC_IMPORT = /(\b(?:from|import)\s*['"])((?:\.\.?\/|\/)[^'"]+)(['"])/gu;
// The page builder's minifier writes import(`./x.mjs`)
const DYNAMIC_IMPORT = /(\bimport\s*\(\s*['"`])((?:\.\.?\/|\/)[^'"`$]+)(['"`]\s*\))/gu;
const CSS_URL = /\burl\(\s*(['"]?)((?!\/|#|[a-z][a-z\d+.-]*:)[^'"()?#\s]+)\1\s*\)/giu;

function resolveRelativePath(fromFile: string, spec: string): string {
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
 */
export function releaseModules(opened: LoadedRelease) {
  const { files } = opened;
  const lazy = new Set((opened.lazy ?? []).map(f => f.path));
  const imports = new Map<string, string[]>();
  const importsOf = (path: string, dynamic = false): string[] => {
    const key = `${path}${dynamic ? ' dynamic' : ''}`;
    let found = imports.get(key);
    if (!found) {
      const text = /\.m?js$/u.test(path) ? new TextDecoder().decode((files.get(path) as LoadedReleaseFile).bytes) : ''; // only files that are here are asked for
      found = [...text.matchAll(STATIC_IMPORT), ...(dynamic ? text.matchAll(DYNAMIC_IMPORT) : [])]
        .map(m => m[2])
        .filter((spec): spec is string => Boolean(spec && !spec.startsWith('/')))
        .map(spec => resolveRelativePath(path, spec));
      imports.set(key, found);
    }
    return found;
  };
  const complete = (path: string): boolean => {
    const seen = new Set([path]);
    for (const p of seen) {
      if (!files.has(p)) { if (lazy.has(p)) return false; continue; }
      for (const next of importsOf(p)) seen.add(next);
    }
    return true;
  };
  return {
    has: (path: string) => files.has(path) || lazy.has(path),
    /** Whether anything had to be fetched. `dynamic`: also what it may import later. */
    async read(path: string, { dynamic = false }: { dynamic?: boolean } = {}): Promise<boolean> {
      if (lazy.size === 0) return false;
      let fetched = false;
      const seen = new Set<string>();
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
    patch: (path: string, text: string): string => lazy.size === 0 ? text : text.replace(DYNAMIC_IMPORT, (whole, _, spec) => {
      const target = resolveRelativePath(path, spec);
      return spec.startsWith('/') || complete(target) ? whole : `window.__TENDRIL_PRIVATE__.importModule(${JSON.stringify(target)})`;
    }),
  };
}

const LIST_CONTEXT = new WeakMap<Publications, IdentityContext>();

/** What a change of the releases looks like (one that names no topics may be one). */
const mayChangeReleases = (change: { readonly changedTopics?: readonly string[] } | null | undefined): boolean =>
  !change?.changedTopics || change.changedTopics.some(isReleasesTopic);
/** How often each session's releases changed since its first list was asked for. */
const RELEASE_CHANGES = new WeakMap<PageSession, { count: number }>();
/** `RELEASE_CHANGES` as it stood when a list was asked for. */
const LISTED_AT = new WeakMap<Publications, number>();

function releaseChanges(session: PageSession): { count: number } {
  let seen = RELEASE_CHANGES.get(session);
  if (!seen) {
    const made = { count: 0 };
    RELEASE_CHANGES.set(session, seen = made);
    session.onChange?.(change => { if (mayChangeReleases(change)) made.count++; });
  }
  return seen;
}

async function readPrivateList(session: PageSession) {
  const changes = releaseChanges(session), at = changes.count;
  const listed = await session.extensions.call('privatePub.list', []);
  const publicationsByGroup: Publications = listed && typeof listed.publicationsByGroup === 'object' ? listed.publicationsByGroup : {};
  const ctx: IdentityContext = {
    selfPublicKey: typeof listed?.selfPublicKey === 'string' ? listed.selfPublicKey : undefined,
    selfAccountId: typeof listed?.selfAccountId === 'string' ? listed.selfAccountId : undefined,
    selfInviteId: typeof listed?.selfInviteId === 'string' ? listed.selfInviteId : undefined,
    selfInviteIds: Array.isArray(listed?.selfInviteIds) ? listed.selfInviteIds : undefined,
  };
  if (publicationsByGroup && typeof publicationsByGroup === 'object') {
    LIST_CONTEXT.set(publicationsByGroup, ctx);
    LISTED_AT.set(publicationsByGroup, at);
  }
  return { publicationsByGroup, ...ctx };
}

function resolveIdentityContext(
  session: PageSession,
  /** What the Worker said. */
  ctx: IdentityContext = {},
  /** What the caller said, which wins. */
  explicit: IdentityContext = {},
) {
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

function hasAnyRoutes(publicationsByGroup: Publications | null | undefined): boolean {
  for (const state of Object.values(publicationsByGroup ?? {})) {
    if (state?.routes && typeof state.routes === 'object' && Object.keys(state.routes).length > 0) return true;
  }
  return false;
}

/**
 * Every private releases state this session's Worker can read, by key group (`default` plus any
 * declared group it holds).
 */
export async function readDecryptedPublications(session: PageSession): Promise<Publications> {
  return (await readPrivateList(session)).publicationsByGroup;
}

/**
 * Wait until at least one decrypted publication is available in the group's `tendriller.releases` topic
 * (or until `timeoutMs` elapses). Emits status hints via `onStatus` while waiting for admission/sync,
 * and what goes wrong meanwhile via `onTrouble`: a list that fails or gets no answer, a sync that failed.
 */
export async function waitForEncryptedPublication(
  session: PageSession,
  { timeoutMs = 60_000, onStatus, onTrouble, probeMs = 5_000, answerMs = 15_000 }: {
    timeoutMs?: number;
    /** `waits`: only a person or another device can end this wait. */
    onStatus?: (hint: string, waits: boolean) => void;
    onTrouble?: (error: unknown) => void;
    /** How often it looks without being told of a change: a change that nobody reported is found then. */
    readonly probeMs?: number;
    /** After how long the Worker's answer is no longer waited for. */
    readonly answerMs?: number;
  } = {},
): Promise<Publications | null> {
  return new Promise(resolve => {
    let settled = false;
    let checking = false;
    let dirty = false;
    const stops: (() => unknown)[] = [];
    const submit = (stop: unknown) => { if (typeof stop === 'function') stops.push(stop as () => unknown); };
    const finish = (value: Publications | null) => {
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
          // An answer that never comes must not stop the next look
          let late: ReturnType<typeof setTimeout> | undefined;
          const { publicationsByGroup, ...listCtx } = await Promise.race([
            readPrivateList(session),
            new Promise<never>((_, reject) => { late = setTimeout(() => reject(Object.assign(new Error('The page’s Worker did not answer'), { code: 'OWNER_UNREACHABLE' })), answerMs); }),
          ]).finally(() => clearTimeout(late));
          const idCtx = resolveIdentityContext(session, listCtx);
          if (resolveEncryptedBranch({ publicationsByGroup, ...idCtx, fragmentBranch: parseFragmentBranch() })) {
            finish(publicationsByGroup);
          }
        } catch (error) {
          // The next look, by a change or by the clock, tries again
          if (!settled) onTrouble?.(error);
        }
      } while (dirty && !settled);
      checking = false;
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    submit(() => clearTimeout(timer));
    const looking = setInterval(() => { void probe(); }, probeMs);
    submit(() => clearInterval(looking));
    // A release becomes readable only through a fold (onChange: new facts, or the group key that
    // decrypts them), a status change or an admission step; each one probes again.
    submit(session.onChange?.(probe));
    let told: string | null = null;
    const syncTrouble = (status: { readonly syncError?: string | null } | null | undefined): void => {
      const error = status?.syncError ?? null;
      if (error !== told && error && !settled) onTrouble?.(new Error(error));
      told = error;
    };
    submit(session.onStatus?.(status => { syncTrouble(status as { syncError?: string | null }); void probe(); }));
    syncTrouble(session.status as { syncError?: string | null } | undefined);
    submit(session.extensions?.subscribe?.(value => {
      const message = value as { topic?: unknown; state?: { phase?: string; waitingForKeys?: boolean; approval?: ApprovalNeeded | null } } | null | undefined;
      if (message?.topic !== 'admission') return;
      const st = message.state;
      const key = st?.phase === 'admitted' && st?.waitingForKeys ? 'waiting-keys' : st?.phase;
      const hints: Record<string, string> = {
        'waiting-approval': waitingApprovalWords(st?.approval).detail,
        'waiting-keys': 'Browser admitted. Retrieving the encrypted page keys…',
        'waiting-admission': 'Waiting for one of your devices or your agent to let this browser in.',
        removed: 'This browser was removed from the page.',
      };
      const hint = hints[key ?? ''];
      if (hint) onStatus?.(hint, key !== 'waiting-keys');
      void probe();
    }));
    const abort = () => finish(null);
    session.signal?.addEventListener('abort', abort, { once: true });
    submit(() => session.signal?.removeEventListener('abort', abort));
    if (session.signal?.aborted) abort();
    else void probe();
  });
}

const rootHashOf = (treeRoot: string): string => String(treeRoot).replace(/^tree:sha256-/u, '');

async function openReleaseViaSession({ session, release }: { session: PageSession; release: PrivateRelease }): Promise<SessionRelease> {
  const toBytes = (value: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> =>
    (value instanceof Uint8Array ? value : new Uint8Array(value)) as Uint8Array<ArrayBuffer>;
  const listed = await session.extensions.call('privatePub.open', [{ release }]);
  const files = new Map<string, LoadedReleaseFile>(listed.files.map(item => [item.path, { bytes: toBytes(item.bytes), type: item.type }]));
  const opened = {
    ...listed,
    files,
    async readFile(path: string): Promise<LoadedReleaseFile | null | undefined> {
      if (files.has(path)) return files.get(path);
      const res = await session.extensions.call('privatePub.readFile', [{ release, path }]);
      return res ? { bytes: toBytes(res.bytes), type: res.type } : null;
    },
  };
  return { ...opened, rootHash: rootHashOf(opened.treeRoot) };
}

/** What a failed call threw, as far as it is read here. */
const thrown = (error: unknown) => error as { code?: unknown; message?: unknown } | null | undefined;
/** A release whose files this device has not fetched yet (`private_content_missing`). */
const contentMissing = (error: unknown): boolean =>
  thrown(error)?.code === 'private_content_missing' || /private_content_missing|is not available yet/u.test(String(thrown(error)?.message ?? error));

/** A device's sealed reference to a release (`privatePub.remember`). */
export type ReleaseRef = PageExtensionMethods['privatePub.remember']['result'];
/** The part of a page's storage the remembered releases use. */
export type ReleaseStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * The private releases this device opened, newest first (at most `REMEMBERED_RELEASES` per group
 * and branch). A device that started from a checkpoint holds no command older than it, and the
 * releases program keeps only each branch's current release, so the log alone cannot name a
 * release this device ran before. Each record is sealed under its group's key in the device's
 * local content store (`privatePub.remember`); the page's own storage (removed with the page's
 * local data) keeps only the sealed references, so it tells no more than the log at rest.
 */
export const REMEMBERED_RELEASES = 2;
const rememberedKey = (group: string, branch: string): string => `private-releases:${group}:${branch}`;
const sameRef = (a: ReleaseRef, b: ReleaseRef): boolean => JSON.stringify(a) === JSON.stringify(b);

function rememberedRefs(storage: ReleaseStorage | null | undefined, group: string, branch: string): ReleaseRef[] {
  try {
    const list = JSON.parse(storage?.getItem(rememberedKey(group, branch)) ?? '[]');
    return Array.isArray(list) ? list.filter((ref): ref is ReleaseRef => Boolean(ref && typeof ref === 'object')) : [];
  } catch { return []; }
}

/** The releases this device remembers for `group` and `branch`, newest first (those it can still open). */
export async function rememberedReleases(
  session: PageSession,
  storage: ReleaseStorage | null | undefined,
  group: string,
  branch: string,
): Promise<PrivateRelease[]> {
  const out: PrivateRelease[] = [];
  for (const ref of rememberedRefs(storage, group, branch)) {
    const release = await session.extensions.call('privatePub.recall', [{ ref }]).catch(() => null);
    if (release && typeof release.treeRoot === 'string' && Array.isArray(release.files)) out.push(release);
  }
  return out;
}

/** Remember `release` as opened on this device (sealed; see `rememberedReleases`). */
export async function rememberRelease(
  session: PageSession,
  storage: ReleaseStorage | null | undefined,
  group: string,
  branch: string,
  release: PrivateRelease | null | undefined,
): Promise<void> {
  if (!storage || !release || typeof release.treeRoot !== 'string') return;
  let ref: ReleaseRef | null | undefined;
  try {
    ref = await session.extensions.call('privatePub.remember', [{ release, group }]);
  } catch (error) {
    if (typeof window !== 'undefined' && window.__TENDRIL_PRIVATE_BOOT__) {
      window.__TENDRIL_PRIVATE_BOOT__.rememberError = String(thrown(error)?.code ?? thrown(error)?.message ?? error).slice(0, 200);
    }
    return;
  }
  if (!ref) return;
  // Sealing is convergent: the same release has the same reference
  const list = [ref, ...rememberedRefs(storage, group, branch).filter(other => !sameRef(other, ref))];
  try { storage.setItem(rememberedKey(group, branch), JSON.stringify(list.slice(0, REMEMBERED_RELEASES))); } catch { return; }
  for (const dropped of list.slice(REMEMBERED_RELEASES)) void session.extensions.call('privatePub.forget', [{ ref: dropped }]).catch(() => {});
}

/** This page's storage for the remembered releases, or null without a page configuration or storage. */
function releaseStorage(configuration: { readonly applicationId?: string } | null | undefined): ReleaseStorage | null {
  try { return configuration?.applicationId ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : null; }
  catch { return null; }
}

/**
 * Open `release`, or, while its files are not on this device yet (it was published while the device
 * was offline, or the device has not fetched it), the newest earlier release of its branch whose
 * files are: a page that opens offline right after a publish runs the release it already had, never
 * an error. The newer release is fetched once the device is online, and the page then switches to it
 * (`followPrivateRelease`) or opens it on its next load.
 *
 * Returns `newer` as the newest release when an earlier one was opened in its place.
 */
export async function openReadableRelease<T = SessionRelease>({
  session,
  release,
  group = 'default',
  branch = 'main',
  open = openReleaseViaSession as (input: { session: PageSession; release: PrivateRelease }) => Promise<T>,
  storage = null,
}: {
  session: PageSession;
  release: PrivateRelease;
  group?: string;
  branch?: string;
  open?: (input: { session: PageSession; release: PrivateRelease }) => Promise<T>;
  storage?: ReleaseStorage | null;
}): Promise<{ opened: T; release: PrivateRelease; newer: PrivateRelease | null }> {
  // What this boot tried, for diagnosis (`window.__TENDRIL_PRIVATE_BOOT__`)
  const record: {
    newest: string;
    tried: { treeRoot: string; opened?: true; error?: string }[];
    history: unknown;
    remembered?: string[];
    storage?: number | null;
  } = { newest: release.treeRoot, tried: [], history: null };
  if (typeof window !== 'undefined') window.__TENDRIL_PRIVATE_BOOT__ = record;
  const attempt = async (candidate: PrivateRelease): Promise<T> => {
    try {
      const opened = await open({ session, release: candidate });
      record.tried.push({ treeRoot: candidate.treeRoot, opened: true });
      // Seal the remembered release in the background without contending with immediate app boot.
      const saveRemembered = () => { void rememberRelease(session, storage, group, branch, candidate); };
      if (typeof setTimeout === 'function') setTimeout(saveRemembered, 250);
      else saveRemembered();
      return opened;
    } catch (error) {
      record.tried.push({ treeRoot: candidate.treeRoot, error: String(thrown(error)?.code ?? thrown(error)?.message ?? error).slice(0, 200) });
      throw error;
    }
  };
  try { return { opened: await attempt(release), release, newer: null }; }
  catch (error) {
    if (!contentMissing(error)) throw error;
    // The releases this device opened before, then the earlier ones its log still holds
    const remembered = await rememberedReleases(session, storage, group, branch);
    record.remembered = remembered.map(r => r.treeRoot);
    record.storage = storage ? rememberedRefs(storage, group, branch).length : null;
    let history: PrivateRelease[] = [];
    try { history = await session.extensions.call('privatePub.history', [{ group, branch }]); }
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

/** The page runtime's publication updates, as far as a switch is held. */
export interface HeldPublication {
  onBeforeReload(hook: () => Promise<boolean | void>): (() => void) | void;
  hold(reason: string): () => void;
  privateRelease?(newer: boolean): void;
}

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
 */
export function followPrivateRelease({
  session,
  publication,
  group,
  branch,
  running,
  initialLook = true,
  newest = async () => (await readDecryptedPublications(session))[group]?.branches?.[branch]?.current ?? null,
  fetchRelease = release => openReleaseViaSession({ session, release }),
  target = typeof window !== 'undefined' ? window : null,
}: {
  session: PageSession;
  publication: Partial<HeldPublication> | null | undefined;
  group: string;
  branch: string;
  /** The tree root of the release this page runs. */
  running: string;
  /** False skips the immediate `privatePub.list`: nothing changed since the list `running` came from. */
  initialLook?: boolean;
  newest?: () => Promise<PrivateRelease | null>;
  fetchRelease?: (release: PrivateRelease) => Promise<unknown>;
  target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null;
}): () => void {
  if (!publication || typeof publication.onBeforeReload !== 'function' || typeof publication.hold !== 'function') return () => {};
  const updates = publication as HeldPublication;
  const local = new Set([running]);
  let release: (() => void) | null = null;
  let fetching: Promise<void> | null = null;
  let again: ReturnType<typeof setTimeout> | undefined;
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
  const stopChange = session.onChange?.(change => { if (release || mayChangeReleases(change)) look(); });
  // One that reached the log while this release was opening, or that this boot could not open yet
  if (initialLook) look();
  return () => {
    stopped = true;
    clearTimeout(again);
    (stopBefore as (() => unknown) | undefined)?.();
    stopChange?.();
    target?.removeEventListener?.('online', look);
    letGo();
  };
}

export interface ReleaseAssets {
  files: Map<string, LoadedReleaseFile>;
  has(path: string): boolean;
  assetUrl(path: string): Promise<string | null>;
}

/**
 * Put `css` into `style`, with the images it names (relative to `cssPath`) from the release. The
 * page does not wait for images it did not open with: they follow.
 */
async function fillStyle(
  style: HTMLStyleElement,
  css: string,
  cssPath: string,
  { files, has, assetUrl }: ReleaseAssets,
): Promise<void> {
  const urls = new Map<string, string>();
  const targetOf = (spec: string) => resolveRelativePath(cssPath, spec);
  const write = () => {
    style.textContent = css.replace(CSS_URL, (whole, _, spec) => {
      const target = targetOf(spec);
      return has(target) ? `url("${urls.get(target) ?? 'data:,'}")` : whole;
    });
  };
  const read = async (path: string) => { const url = await assetUrl(path).catch(() => null); if (url) urls.set(path, url); };
  const named = [...new Set([...css.matchAll(CSS_URL)].map(m => m[2]).filter((v): v is string => v !== undefined).map(targetOf))].filter(has);
  await Promise.all(named.filter(p => files.has(p)).map(read));
  write();
  const later = named.filter(p => !files.has(p));
  if (later.length) void Promise.all(later.map(read)).then(write);
}

async function hydrateEncryptedHtml(
  htmlText: string,
  { files, has, assetUrl, styleNodes }: ReleaseAssets & { styleNodes: Element[] },
): Promise<void> {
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
        const entry = files.get(cleanPath) as LoadedReleaseFile;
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
  const show = async (img: HTMLImageElement) => {
    const path = img.dataset.tendrilPrivateSrc as string; // only images marked above
    delete img.dataset.tendrilPrivateSrc;
    const url = await assetUrl(path).catch(() => null);
    if (url) img.setAttribute('src', url);
  };
  const images = [...document.body.querySelectorAll<HTMLImageElement>('img[data-tendril-private-src]')];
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
function resolveAbsoluteBase(rawBase: string | undefined): string {
  if (typeof location === 'undefined') return rawBase || './';
  try {
    return new URL(rawBase || './', location.href).href;
  } catch {
    return location.href;
  }
}

/** What `bootPrivateApp` needs: the page's session, and what the shell already read. */
export interface BootPrivateAppOptions {
  session: PageSession;
  /** The shell's Worker attachment, handed to the app. */
  attachment?: BrowserOwnerAttachment | null;
  configuration?: PageConfiguration | null;
  /** Where a `mount()` app renders. */
  root?: Element | null;
  baseUrl?: string;
  sharedModules?: Record<string, unknown>;
  /** Passed to `mount()` beside `session` and `privateApp`. */
  context?: Record<string, unknown>;
  publicationsByGroup?: Publications | null;
  selfPublicKey?: string | null;
  selfAccountId?: string | null;
  selfInviteId?: string | null;
  selfInviteIds?: readonly string[] | null;
  selfLinkId?: string | null;
}

/** What the private app is given (`window.tendril.privateApp`). */
export interface PrivateAppApi {
  branch: string;
  group: string;
  treeRoot: string;
  moduleBaseUrl: string;
  params: Readonly<Record<string, unknown>>;
  configuration: PageConfiguration | null;
  available: readonly { readonly group: string; readonly branch: string }[];
  files: string[];
  lazy: string[];
  sharedModules: Record<string, unknown>;
  readAsset(path: string): Promise<Uint8Array | null>;
  assetUrl(path: string): Promise<string | null>;
  moduleUrl(path: string): Promise<string | null>;
  importModule(path: string): Promise<any>;
  workerUrl(path: string): Promise<string | null>;
  switchBranch(branch: string): void;
  readonly definition: unknown;
  registerDefinition(definition: unknown): void;
  registerDefinitionLoader?(loader: () => Promise<unknown>): void;
  loadDefinition?(): Promise<unknown>;
  registerObservations(observations: unknown): void;
  takeOwner(options?: { applicationId?: string }): BrowserOwnerAttachment | null;
}

/**
 * Preload static external SDK/import-map module imports across all decrypted private-app scripts
 * in parallel right after decryption, eliminating serial discovery across `app.mjs` -> `page.mjs` -> SDK.
 */
function preloadExternalImports(files: Map<string, LoadedReleaseFile>, absBaseUrl: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  const imports: Record<string, string> = {};
  for (const el of document.querySelectorAll('script[type="importmap"]')) {
    try {
      const parsed = JSON.parse(el.textContent || '{}');
      if (parsed && typeof parsed.imports === 'object' && parsed.imports) Object.assign(imports, parsed.imports);
    } catch { /* ignore malformed import map */ }
  }
  const prefixes = Object.keys(imports).filter(k => k.endsWith('/')).sort((a, b) => b.length - a.length);
  const existing = new Set<string>();
  for (const link of document.head.querySelectorAll('link[rel="modulepreload"][href]')) {
    try { existing.add(new URL(link.getAttribute('href') || '', document.baseURI).href); } catch { /* ignore */ }
  }
  const decoder = new TextDecoder();
  const externalImport = /\b(?:from|import)\s*['"]([^'"]+)['"]/gu;
  const urls = new Set<string>();
  for (const [path, file] of files) {
    if (!/\.m?js$/u.test(path) || path === 'domain.mjs') continue;
    const text = decoder.decode(file.bytes);
    externalImport.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = externalImport.exec(text)) !== null) {
      const spec = m[1];
      if (!spec || spec.startsWith('./') || spec.startsWith('../')) continue;
      let target: string | null = null;
      if (spec.startsWith('/_tendril/')) target = spec;
      else if (Object.hasOwn(imports, spec)) target = imports[spec] ?? null;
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

/** Returns null when no release is readable here. */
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
}: BootPrivateAppOptions = {} as BootPrivateAppOptions): Promise<(PrivateAppApi & { unmount: () => void }) | null> {
  const absBaseUrl = resolveAbsoluteBase(baseUrl);
  // A cold service worker can claim this tab while publication selection and
  // verified content reads run, rather than adding a fresh wait after them.
  const controller = ensureServiceWorkerController();
  let publicationsByGroup = providedPublications;
  let listCtx: IdentityContext | null = providedPublications ? (LIST_CONTEXT.get(providedPublications) ?? null) : null;
  if (!publicationsByGroup) {
    const listed = await readPrivateList(session);
    publicationsByGroup = listed.publicationsByGroup;
    listCtx = listed;
  } else if (!listCtx && hasAnyRoutes(publicationsByGroup) && typeof session?.extensions?.call === 'function') {
    listCtx = await readPrivateList(session).catch(() => ({} as IdentityContext));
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
  /** The files the Service Worker has; `mountAll` hands it all that are here, one call after another. */
  const served = new Set<string>();
  let mounting: Promise<unknown> = Promise.resolve();
  const mountAll = (): Promise<boolean> => {
    const run = mounting.then(async () => {
      const paths = [...opened.files.keys()];
      const mounted = await mountInServiceWorker(opened.rootHash, opened.files, controller, (opened.lazy?.length ?? 0) > 0 ? modules.patch : undefined);
      if (mounted) for (const path of paths) served.add(path);
      return mounted;
    });
    mounting = run.catch(() => {});
    return run;
  };
  const swMounted = await mountAll();
  // The browser stops an idle Service Worker, which held these files in memory only: it asks for them again
  if (swMounted) navigator.serviceWorker.addEventListener('message', event => {
    const asked = event.data as { t?: unknown; releaseId?: unknown } | null;
    if (asked?.t !== 'private_remount' || asked.releaseId !== opened.rootHash) return;
    void mountAll().then(mounted => event.ports[0]?.postMessage({ ok: mounted }), () => event.ports[0]?.postMessage({ ok: false }));
  });
  const blobUrls = new Map<string, string>();
  const styleNodes: Element[] = [];

  const assetUrl = async (path: string): Promise<string | null> => {
    const clean = String(path).replace(/^\.\//u, '');
    if (swMounted && served.has(clean)) {
      return new URL(`_tendril/private/${opened.rootHash}/${clean}`, absBaseUrl).href;
    }
    if (blobUrls.has(clean)) return blobUrls.get(clean) as string;
    const entry = await opened.readFile(clean);
    if (!entry) return null;
    const url = URL.createObjectURL(new Blob([entry.bytes], { type: entry.type }));
    blobUrls.set(clean, url);
    return url;
  };

  const readAsset = async (path: string): Promise<Uint8Array | null> => {
    const clean = String(path).replace(/^\.\//u, '');
    const entry = await opened.readFile(clean);
    return entry ? entry.bytes : null;
  };

  // Support multi-file relative ESM trees (e.g. Oxc `tendril-build.wasm` output) even on cold
  // visits before the Service Worker has claimed: recursively rewrite relative module imports
  // inside `opened.files` to Blob URLs.
  const moduleBaseUrl = typeof document !== 'undefined' ? document.baseURI : absBaseUrl;
  const moduleUrls = new Map<string, string>();
  const buildBlobModule = (
    filePath: string,
    visiting: Set<string> = new Set(),
    built: Map<string, string> = moduleUrls,
  ): string | null => {
    if (built.has(filePath)) return built.get(filePath) as string;
    const file = opened.files.get(filePath);
    if (!file) return null;
    if (visiting.has(filePath)) return null;
    visiting.add(filePath);
    const raw = new TextDecoder().decode(file.bytes);
    const rewriteSpec = (spec: string): string => {
      if (spec.startsWith('/')) {
        try { return new URL(spec, absBaseUrl).href; } catch { return spec; }
      }
      if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
      const resolvedPath = resolveRelativePath(filePath, spec);
      if (!opened.files.has(resolvedPath)) {
        try { return new URL(resolvedPath, absBaseUrl).href; } catch { return spec; }
      }
      return buildBlobModule(resolvedPath, visiting, built) ?? spec;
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
  const moduleUrl = async (path: string): Promise<string | null> => {
    const clean = String(path).replace(/^\.\//u, '');
    if (!modules.has(clean)) return null;
    await modules.read(clean);
    // The Service Worker serves what it was given: what was read since then, here or for a worker, has to go there too
    if (swMounted && ([...opened.files.keys()].every(file => served.has(file)) || await mountAll())) return assetUrl(clean);
    return buildBlobModule(clean);
  };
  /**
   * Where a worker of the release can be started from. A worker cannot ask this page for modules, so
   * everything it may import is read first; it needs no Service Worker.
   */
  const workerUrl = async (path: string): Promise<string | null> => {
    const clean = String(path).replace(/^\.\//u, '');
    if (!modules.has(clean)) return null;
    await modules.read(clean, { dynamic: true });
    // Built apart from the page's modules: those may ask the page for what was not here then
    return buildBlobModule(clean, new Set(), new Map());
  };
  // A module that is not in the release fails the import itself
  const importModule = async (path: string) => import(/* @vite-ignore */ (await moduleUrl(path)) as string);

  const mergedConfiguration = configuration && typeof configuration === 'object'
    ? {
        ...configuration,
        ...(opened.params && Object.keys(opened.params).length > 0 ? { params: { ...(configuration.params ?? {}), ...opened.params } } : {}),
      }
    : null;

  let registeredDefinition: unknown = null;
  let definitionLoader: (() => Promise<unknown>) | null = null;
  let ownerHandedOff = false;

  const switchBranch = (targetBranch: string) => {
    if (typeof location !== 'undefined') {
      location.hash = `#~${targetBranch}`;
      location.reload();
    }
  };

  const api: PrivateAppApi = {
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
    registerDefinition(def: unknown) { registeredDefinition = def; },
    registerDefinitionLoader(loader: () => Promise<unknown>) { definitionLoader = loader; },
    async loadDefinition() {
      if (registeredDefinition) return registeredDefinition;
      if (!definitionLoader) return null;
      const loaded = await definitionLoader();
      if (loaded && !registeredDefinition) registeredDefinition = loaded;
      return registeredDefinition ?? loaded ?? null;
    },
    registerObservations(obs: unknown) {
      if (obs && typeof obs === 'object') {
        void session.extensions?.call?.('observations.configure', [obs]).catch(() => {});
      }
    },
    takeOwner(opts?: { applicationId?: string }) {
      if (!attachment || ownerHandedOff) return null;
      if (opts?.applicationId && session.applicationId && opts.applicationId !== session.applicationId) return null;
      ownerHandedOff = true;
      return attachment;
    },
  };

  // A release published after the list this boot read from, or one it could not open yet
  const listedAt = LISTED_AT.get(publicationsByGroup);
  followPrivateRelease({
    session,
    publication: (globalThis as unknown as { tendril?: { publication?: Partial<HeldPublication> } }).tendril?.publication,
    group,
    branch,
    running: opened.treeRoot,
    initialLook: Boolean(newer) || listedAt === undefined || releaseChanges(session).count !== listedAt,
  });

  if (typeof window !== 'undefined') {
    window.__TENDRIL_PRIVATE__ = api as unknown as Window['__TENDRIL_PRIVATE__'];
    if (window.tendril && typeof window.tendril === 'object' && Object.isExtensible(window.tendril)) {
      (window.tendril as unknown as { privateApp?: PrivateAppApi }).privateApp = api;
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

  let entryUrl: string | null;
  if (swMounted) {
    entryUrl = new URL(`_tendril/private/${opened.rootHash}/${opened.entry}`, absBaseUrl).href;
  } else {
    entryUrl = buildBlobModule(opened.entry);
  }
  if (!entryUrl) {
    throw Object.assign(new Error(`Encrypted entry ${opened.entry} was not found`), { code: 'private_app_entry_missing' });
  }

  const mod = await import(/* @vite-ignore */ entryUrl);
  let teardown: unknown = null;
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
