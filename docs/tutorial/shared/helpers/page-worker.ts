// Shared browser Worker composition helper for Tendriller pages.
// Uses WebAssembly.compileStreaming (or the modules the document compiled for a Worker it
// started early), an eager QuickJS compile at Worker start, heavy builtins loaded on demand
// (SQLite-CAS and the machine bridge, through one BuiltinRuntime per Worker), inline boot
// configuration (zero configuration.json round-trip when provided), the profile's IndexedDB store
// shared by its tabs, and the page's log service (`/_tendril/log/*`) for every read and write it syncs.
import quickJsWasmUrl from '@chronolog/peer-session/quickjs.wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { createBrowserWasiRunLane, isReducerWorkerScope, preloadMLDSA65, provideQuickJsWasm } from '@chronolog/peer-session/worker';
import {
  IndexedDbBytesStore,
  createBuiltinRuntime,
  fetchWasmModule,
  notaryPolicy,
  perfCounters,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import type { SettlementPolicy } from '@chronolog/peer-session/log-service';
import type { ApplicationDefinition, LogBranch } from '@chronolog/peer-session';
import type { QuickJsSandbox } from '@chronolog/peer-session/sandbox';
import { serveBrowserOwner, TAB_OWNER_PROTOCOL } from '@tendriller/core/worker-owner';
import { deviceLogIdentity, fetchPageLog, openLogPage, watchAccountRoles } from '@tendriller/core/log-page';
import type { OpenedLogPage, OpenLogPageOptions, PageLogInfo } from '@tendriller/core/log-page';
import type { ForkConfiguration } from '@tendriller/core/log-forks';
import type { RelayedPageOptions } from '@tendriller/core/relay-path';
import { prewarmPrivateRelease, privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions } from '@tendriller/core/publication';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { builtinExtensions } from '@tendriller/core/log-builtins';
import { logPeerExtensions } from '@tendriller/core/log-peers';
import { mark, measure, now, span } from '@tendriller/core/timeline';
import { browserProfileId } from './browser-profile.ts';
import { pageApiBase } from './page-api.ts';
import { countingFetch, lazyCounters } from './lazy-counters.ts';
import { demandExtensions } from './demand-worker.ts';
import { loadedOnce } from './loaded-once.ts';
import { savesData } from './demand.ts';
import { fetchBootJsonOnce, fetchBootResponse, startPageLookup, pageRequestUrl, pageRequestCache } from './boot-fetch.ts';
import type { PageConfiguration } from './boot-fetch.ts';

// A Worker the page runtime started from the document (runtime/src/prestart.ts) gets the WASM
// compiled there, from the document's preloaded responses: first `wasm-plan` (the URLs it will
// send), then one `wasm` message per URL with its module (null when the document failed).
const PRESTART_NAME = 'tendriller-prestart', PRESTART_PROTOCOL = 'tendriller/prestart';
/** How long after a round that brought something a copy asks its parent again. Rounds that bring nothing double it, up to ten minutes; a tab that comes back asks at once (`onWake`). */
const FOLLOW_INTERVAL_MS = 60_000, FOLLOW_IDLE_MS = 10 * 60_000;

export type { OpenLogPageOptions, OpenedLogPage };
export type App = OpenedLogPage['app'];
export type PageOwnerOptions = NonNullable<Parameters<typeof pageOwnerExtensions>[1]>;
/** What an attached tab needs to call a method. */
export type Access = 'read' | 'write' | 'admin';
export type Method = (...args: never[]) => unknown;

/**
 * Owner methods a page adds: what `servePageWorker`'s `extensions`, `localSandbox` and a
 * `worker-extensions.mjs` module answer.
 */
export interface PageWorkerExtension {
  methods?: Record<string, Method>;
  access?: Record<string, Access>;
  exportTopicToApp?: (topic?: string) => Promise<unknown>;
  /** The visitor's private workspace, or the private fork with that id (`localSandbox`). */
  branch?: (fork?: string | null) => Promise<LogBranch>;
  close?: () => unknown;
}

/** What those are built from. */
export interface PageWorkerContext {
  app: App;
  identity: OpenedLogPage['identity'];
  names: OpenedLogPage['names'];
  base: string;
  configuration: PageConfiguration;
  sandbox: QuickJsSandbox;
  builtins: ReturnType<typeof createBuiltinRuntime>;
  warmRunLane: () => unknown;
  /** The visitor's private workspace, or the private fork with that id. */
  privateBranch: (fork?: string | null) => Promise<LogBranch>;
}

export interface OsToolsConfig {
  osTopic?: string;
  vfsTopic?: string;
  driveDirs?: string[];
}

/** `configuration.worker` (`tendril.json`): the declarative options of `servePageWorker`. */
/** The log is asked over a relay, which hides this device's address from the page's host (docs/RELAY.md). `true`: Tendriller's relay. */
export type PageRelay = Pick<RelayedPageOptions, 'path' | 'relays' | 'service'>;

export interface PageWorkerConfiguration {
  derive?: OpenLogPageOptions['derive'];
  settlement?: OpenLogPageOptions['settlement'] | 'os';
  localSandbox?: true | null;
  osTools?: boolean | OsToolsConfig | null;
  home?: boolean;
  extensions?: unknown;
  relay?: true | PageRelay;
  prefetch?: OpenLogPageOptions['prefetch'];
  idlePrefetch?: OpenLogPageOptions['idlePrefetch'];
  residentTopics?: OpenLogPageOptions['residentTopics'];
  topicAffinity?: OpenLogPageOptions['topicAffinity'];
  processProofs?: OpenLogPageOptions['processProofs'] | true;
}

export interface RawReleaseFile {
  path?: unknown;
  bytes?: unknown;
}

/** What `privatePub.open` answers, as far as a release's Worker extensions are read. */
export interface OpenedRelease {
  files?: unknown;
  lazy?: readonly { readonly path: string }[];
  treeRoot?: string;
}
const documentPrestart = (() => {
  if (self.name !== PRESTART_NAME) return null;
  const modules = new Map<string, { promise: Promise<WebAssembly.Module | null>; resolve: (module: WebAssembly.Module | null) => void }>();
  const slot = (href: string) => {
    let entry = modules.get(href);
    if (!entry) {
      let resolve: (module: WebAssembly.Module | null) => void = () => {};
      const promise = new Promise<WebAssembly.Module | null>(done => { resolve = done; });
      modules.set(href, entry = { promise, resolve });
    }
    return entry;
  };
  interface Plan { urls: Set<unknown>; pageLogUrl: string | null; firstReadUrl: string | null }
  let planned: (plan: Plan) => void = () => {};
  const plan = new Promise<Plan>(resolve => { planned = resolve; });
  let firstReadCame: (answer: { bytes: ArrayBuffer; type: string | null } | null) => void = () => {};
  const firstRead = new Promise<{ bytes: ArrayBuffer; type: string | null } | null>(resolve => { firstReadCame = resolve; });
  let firstReadTaken = false;
  const pageLogs = new Map<string, { promise: Promise<unknown>; resolve: (data: unknown) => void }>();
  const pageLogSlot = (href: string) => {
    let entry = pageLogs.get(href);
    if (!entry) {
      let resolve: (data: unknown) => void = () => {};
      const promise = new Promise<unknown>(done => { resolve = done; });
      pageLogs.set(href, entry = { promise, resolve });
    }
    return entry;
  };
  const wasmKey = (u: string): string => {
    try {
      const p = new URL(u, self.location.href).pathname;
      return p.startsWith('/_tendril/runtime/') ? p : u;
    } catch {
      return u;
    }
  };
  let pageLogConsumed = false;
  self.addEventListener('message', ({ data }) => {
    // The plan is the first message; any other first message means there is none.
    if (data?.protocol !== PRESTART_PROTOCOL) { planned({ urls: new Set(), pageLogUrl: null, firstReadUrl: null }); return; }
    if (data.type === 'wasm-plan') {
      const urls = new Set<unknown>();
      if (Array.isArray(data.urls)) {
        for (const u of data.urls) {
          urls.add(u);
          if (typeof u === 'string') urls.add(wasmKey(u));
        }
      }
      planned({
        urls,
        pageLogUrl: typeof data.pageLogUrl === 'string' ? data.pageLogUrl : null,
        firstReadUrl: typeof data.firstReadUrl === 'string' ? data.firstReadUrl : null,
      });
    } else if (data.type === 'wasm' && typeof data.url === 'string') {
      const mod = data.module instanceof WebAssembly.Module ? data.module : null;
      slot(data.url).resolve(mod);
      const k = wasmKey(data.url);
      if (k !== data.url) slot(k).resolve(mod);
    } else if (data.type === 'page-log' && typeof data.url === 'string') {
      pageLogSlot(data.url).resolve(data.data && typeof data.data === 'object' ? data.data : null);
    } else if (data.type === 'first-read') {
      firstReadCame(data.answer?.bytes instanceof ArrayBuffer ? data.answer : null);
    }
  });
  return {
    wasm: async (href: string) => {
      const p = await plan;
      if (p.urls.has(href)) return slot(href).promise;
      const k = wasmKey(href);
      return p.urls.has(k) ? slot(k).promise : null;
    },
    pageLog: async (href: string) => {
      if (pageLogConsumed) return null;
      const { pageLogUrl } = await plan;
      if (pageLogUrl !== href) return null;
      pageLogConsumed = true;
      return pageLogSlot(href).promise;
    },
    /** The answer to a visitor's first read of the log, once, for the request that asks the same. */
    firstRead: async (href: string): Promise<Response | null> => {
      if (firstReadTaken) return null;
      const { firstReadUrl } = await plan;
      if (firstReadTaken || firstReadUrl !== href) return null;
      firstReadTaken = true;
      const answer = await firstRead;
      return answer && new Response(answer.bytes, { headers: answer.type ? { 'content-type': answer.type } : {} });
    },
  };
})();
/** How long this Worker waits for something the document asked for on its behalf before it asks itself. */
const DOCUMENT_ANSWER_MS = 6_000, DOCUMENT_WASM_MS = 20_000;
const orNull = <T>(asked: Promise<T | null>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([asked, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
};
const documentWasm = documentPrestart?.wasm ?? null;
const documentPageLog = documentPrestart?.pageLog ?? null;
const documentFirstRead = documentPrestart?.firstRead ?? null;

const WASM_CODE_CACHE = 'tendriller-wasm-code-v1';
const IMMUTABLE_WASM_URL_RE = /(?:\/_tendril\/(?:runtime|assets)\/[^/]+\/|\/_publications\/[^/]+\/|-[A-Za-z0-9_-]{8,}\.wasm(?:$|\?))/u;

const isImmutableWasmUrl = (href: string): boolean => /^https?:/u.test(href) && IMMUTABLE_WASM_URL_RE.test(href);

/** The file's name without the content hash a build puts in it. */
const wasmName = (href: string): string => new URL(href).pathname.split('/').pop()!.replace(/-[A-Za-z0-9_]{8,}\.wasm$/u, '.wasm');

async function openWasmCodeCache(href: string): Promise<Cache | null> {
  if (!isImmutableWasmUrl(href)) return null;
  try {
    if (typeof globalThis.caches?.open !== 'function') return null;
    return await globalThis.caches.open(WASM_CODE_CACHE);
  } catch {
    return null;
  }
}

async function compileWasmResponse(response: Response): Promise<WebAssembly.Module> {
  // Streaming needs the exact media type (the host serves every published .wasm with it).
  if (typeof WebAssembly.compileStreaming === 'function' && /^application\/wasm\b/iu.test(response.headers.get('Content-Type') ?? '')) {
    return await WebAssembly.compileStreaming(response);
  }
  return await WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Compile an immutable `.wasm` entry directly from `CacheStorage` via `WebAssembly.compileStreaming`
 * so V8/SpiderMonkey can hit their persistent on-disk machine-code cache across Worker reloads.
 */
async function readCachedWasm(href: string, providedCache: Cache | null | undefined = undefined): Promise<WebAssembly.Module | null> {
  const cache = providedCache !== undefined ? providedCache : await openWasmCodeCache(href);
  if (!cache) return null;
  try {
    const cached = await cache.match(href);
    if (!cached) return null;
    const mod = await compileWasmResponse(cached);
    mark('worker:wasm-from-cache', { url: href });
    return mod;
  } catch {
    // Corrupted or unreadable cache entry: evict and fall back to network fetch.
    void cache.delete(href).catch(() => {});
    return null;
  }
}

const downloadWasm = async (href: string): Promise<WebAssembly.Module> => {
  const cache = await openWasmCodeCache(href);
  const cached = await readCachedWasm(href, cache);
  if (cached) return cached;
  // A 5xx or a dropped connection is a transient owner failure: the tab opens a new Worker on backoff.
  const response = await fetchBootResponse(href);
  const hasWasmMime = /^application\/wasm\b/iu.test(response.headers.get('Content-Type') ?? '');
  const forCache = cache && typeof response.clone === 'function' ? response.clone() : null;
  let mod: WebAssembly.Module;
  try {
    mod = await compileWasmResponse(response);
  } catch (cause) {
    void forCache?.body?.cancel?.().catch(() => {});
    // A truncated download does not compile; that is a transient host failure too.
    throw Object.assign(Error(`WASM ${href} arrived incomplete`), { code: 'host_unavailable', transient: true, cause });
  }
  if (cache && forCache) {
    const store = async () => {
      const cacheRes = hasWasmMime
        ? forCache
        : new Response(forCache.body ?? await forCache.arrayBuffer(), {
            status: forCache.status,
            statusText: forCache.statusText,
            headers: { 'Content-Type': 'application/wasm' },
          });
      await cache.put(href, cacheRes);
      // An earlier build's file of the same name is never asked for again
      const name = wasmName(href);
      for (const { url } of await cache.keys()) if (url !== href && wasmName(url) === name) await cache.delete(url);
    };
    void store().catch(() => { void forCache.body?.cancel?.().catch(() => {}); });
  }
  return mod;
};

const resolveRuntimeUrl = (url: string | URL): string => {
  const base = typeof url === 'string' && url.startsWith('/_tendril/runtime/') && typeof import.meta?.url === 'string' && /^https?:/u.test(import.meta.url)
    ? import.meta.url
    : self.location.href;
  return new URL(url, base).href;
};

const compileWasm = async (url: string | URL): Promise<WebAssembly.Module> => {
  // When the shared SDK Worker module loaded from `static.<PAGE_BASE_DOMAIN>`, resolve shared
  // `/_tendril/runtime/...` WASM URLs against `import.meta.url` so fallback downloads (such as
  // lazy `sqlite-cas.wasm`) also hit the shared cross-page HTTP cache.
  const href = resolveRuntimeUrl(url);
  const compiled = documentWasm ? await orNull(documentWasm(href), DOCUMENT_WASM_MS) : null;
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  return downloadWasm(href);
};

// This same script also runs as the session's reducer workers (nested Workers that run reducer
// calls, so a long call never stalls sync, storage or signing). Those take QuickJS as this script
// says below, and SQLite's compiled module from the session.
const REDUCER_WORKER = isReducerWorkerScope(self);
// A page build turns a `.wasm` import into its URL; reducer programs' types name a module
const quickJsUrl = quickJsWasmUrl as unknown as string;
// Only eager-compile QuickJS WASM inside a Worker scope (never when `@tendriller/kit`
// re-exports `servePageWorker` on the main Window thread).
const IN_WORKER_SCOPE = typeof self !== 'undefined' && typeof document === 'undefined';
const quickJsWasm = loadedOnce(() => span('worker:quickjs-compile', () => compileWasm(quickJsUrl)));
// Without it a sandbox looks for QuickJS beside its own code, where a page serves none
provideQuickJsWasm(quickJsWasm);
// Precompile ML-DSA-65 WASM eagerly alongside QuickJS so log open never stalls on crypto init.
let mldsaWasmPromise = (REDUCER_WORKER || !IN_WORKER_SCOPE) ? null : span('worker:mldsa-compile', () => preloadMLDSA65().catch(() => {}));
// Lazily load QuickJsSandbox only when a page Worker extension actually requests `ctx.sandbox`.
const sandboxModule = loadedOnce(() => import('@chronolog/peer-session/sandbox'));
// A failure here is met again, and tried again, by the first reducer call
if (!REDUCER_WORKER && IN_WORKER_SCOPE) {
  void quickJsWasm().catch(() => {});
}

const LAZY_FORK_ACCESS = Object.freeze({
  'forks.describe': 'read' as const,
  'page.branch.prepare': 'read' as const,
  'forks.familyFacts': 'read' as const,
  'forks.importFamily': 'admin' as const,
  'forks.followParent': 'admin' as const,
});

/**
 * The SQLite-CAS module, when a program first needs it or a hint asks: the module the document
 * compiled for this Worker if supplied by an earlier host, else fetched
 * here with byte progress (the tab shows it while a fold waits on it).
 */
const SQLITE_HINT_KEY = 'tendriller/uses-sqlite';
let prewarmedSqliteWasm: Promise<WebAssembly.Module> | null = null;
let sqliteHintStore: { put?: (key: string, value: Uint8Array) => Promise<void> } | null = null;

let sqliteWasmBytes: Uint8Array | null = null;
async function loadSqliteWasmBytes(): Promise<Uint8Array | null> {
  if (sqliteWasmBytes !== null) return sqliteWasmBytes;
  const href = resolveRuntimeUrl(sqliteWasmUrl as unknown as string);
  try {
    const res = await fetch(href);
    if (!res.ok) return null;
    sqliteWasmBytes = new Uint8Array(await res.arrayBuffer());
    return sqliteWasmBytes;
  } catch {
    return null;
  }
}

async function loadSqliteWasm(context: Parameters<typeof fetchWasmModule>[1]): Promise<WebAssembly.Module> {
  if (prewarmedSqliteWasm) {
    try { return await prewarmedSqliteWasm; } catch { prewarmedSqliteWasm = null; }
  }
  const href = resolveRuntimeUrl(sqliteWasmUrl as unknown as string);
  const compiled = documentWasm ? await orNull(documentWasm(href), DOCUMENT_WASM_MS) : null;
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  const cached = await readCachedWasm(href);
  if (cached) {
    void sqliteHintStore?.put?.(SQLITE_HINT_KEY, new Uint8Array([1])).catch(() => {});
    return cached;
  }
  const mod = await span('worker:sqlite-fetch', () => fetchWasmModule(href, context, fetch, bytes => { sqliteWasmBytes = bytes; }));
  void sqliteHintStore?.put?.(SQLITE_HINT_KEY, new Uint8Array([1])).catch(() => {});
  return mod;
}

function prewarmSqliteIfHinted(): void {
  if (REDUCER_WORKER || !IN_WORKER_SCOPE || prewarmedSqliteWasm) return;
  const href = resolveRuntimeUrl(sqliteWasmUrl as unknown as string);
  prewarmedSqliteWasm = (async () => {
    const compiled = documentWasm ? await orNull(documentWasm(href), DOCUMENT_WASM_MS) : null;
    if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
    return span('worker:sqlite-fetch', () => downloadWasm(href));
  })();
  prewarmedSqliteWasm.catch(() => { prewarmedSqliteWasm = null; });
}

/**
 * The Worker's heavy builtins, shared by every session it opens: SQLite-CAS and the machine bridge
 * load the first time a program needs them (or a hint asks), so every page can run SQL once a
 * binding needs it (the `source` topic binds on the first push) without opting in.
 */
let builtinRuntime: ReturnType<typeof createBuiltinRuntime> | null = null;
const workerBuiltins = () => (builtinRuntime ??= createBuiltinRuntime({
  providers: [sqliteProvider({ load: loadSqliteWasm, bytes: loadSqliteWasmBytes })],
  // No prefetch under data saver or on a 2G link (Chronolog's default reads only `saveData`)
  saveData: () => savesData(),
}));

/**
 * The Worker's run lane, shared by every session it opens: a one-shot run that a write or preview
 * prepares with an AbortSignal (Interrupt, closing a window) runs on a nested Worker of this script
 * (`chronolog-reducer:run`), which an abort terminates at once. It starts no Worker until such a run.
 * Keep the idle Worker warm for 5 minutes so repeated `cc`/`node`/`python3` runs keep compiled modules.
 */
let runLane: ReturnType<typeof createBrowserWasiRunLane> | null = null;
const workerRunLane = () => (runLane ??= createBrowserWasiRunLane({ idleMs: 300_000 }));

const LAZY_SANDBOX_METHODS = Object.freeze([
  'sandbox.warm', 'sandbox.abort', 'sandbox.submit', 'sandbox.simulate',
  'sandbox.query', 'sandbox.topics',
  'sandbox.topicState', 'sandbox.content', 'sandbox.info', 'sandbox.tmpGet', 'sandbox.tmpSet', 'sandbox.reset', 'sandbox.shareDesktopProcess',
  'sandbox.fork', 'sandbox.forkClose',
]);

// Inline copy of `@chronolog/wasm-os/browser` `osSettlement` so cold-booting a Worker with
// `settlement: 'os'` never pulls in `/_tendril/sdk/kit-os-settlement.mjs` and its 50 shared SDK chunks.
const OS_OWNER_SETTLEMENT = Object.freeze({
  signers: Object.freeze({ roles: Object.freeze(['owner', 'admin'] as const) }),
  quorum: 'majority' as const,
});
function defaultOsSettlement(
  info: { anchorKeyHex?: string | null; voterId?: string | null } | null | undefined,
  overrides: Parameters<typeof notaryPolicy>[1] = {},
): SettlementPolicy {
  const key = info?.voterId || info?.anchorKeyHex;
  if (typeof key !== 'string' || !key) return Object.keys(overrides).length ? { ...OS_OWNER_SETTLEMENT, ...overrides } : OS_OWNER_SETTLEMENT;
  return notaryPolicy(key, overrides);
}

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

/**
 * Load an optional helper (`local-sandbox`, `wasm-os/browser`)
 * lazily without forcing minimal consumers (such as isolated review bundles) to install or bundle Wasm OS.
 */
async function importOptionalHelper<M>(sdkFile: string, fallbackSpec: string): Promise<M> {
  const sdkBase = import.meta.url.match(/^(https?:\/\/[^/]+\/_tendril\/(?:runtime\/[^/]+\/)?sdk\/)/u);
  if (sdkBase) {
    return import(`${sdkBase[1]}${sdkFile}`);
  }
  if (typeof self !== 'undefined' && /^https?:/u.test(self.location?.origin ?? '')) {
    return import(new URL(`/_tendril/sdk/${sdkFile}`, self.location.origin).href);
  }
  return import(fallbackSpec);
}

/** Lazy local-sandbox wrapper: loads `./local-sandbox.ts` only when a `sandbox.*` method is called. */
function lazyLocalSandbox({ app, names, store }: Pick<Parameters<typeof import('./local-sandbox.ts').localSandboxExtensions>[0], 'app' | 'names' | 'store'>) {
  type Sandbox = ReturnType<typeof import('./local-sandbox.ts').localSandboxExtensions>;
  let instance: Sandbox | null = null;
  let pending: Promise<Sandbox> | null = null;
  const ensure = () => {
    if (instance) return Promise.resolve(instance);
    pending ??= importOptionalHelper<typeof import('./local-sandbox.ts')>('kit-local-sandbox.mjs', './local-sandbox.ts').then(({ localSandboxExtensions }) => {
      // Each private run on the session's timeline, with the work Chronolog did for it
      instance = localSandboxExtensions({ app, names, store, trace: { now, measure, counters: perfCounters } });
      return instance;
    });
    return pending;
  };
  const methods = Object.fromEntries(LAZY_SANDBOX_METHODS.map(name => [
    name,
    // Each method's own arguments, passed on to it
    async (...args: unknown[]) => {
      const fn = Reflect.get((await ensure()).methods, name);
      if (typeof fn !== 'function') throw new Error(`Sandbox method unavailable: ${name}`);
      return fn(...args);
    },
  ]));
  const access = Object.fromEntries(LAZY_SANDBOX_METHODS.map(name => [name, 'read' as const]));
  return {
    methods,
    access,
    branch: async (fork: string | null = null) => (await ensure()).branch(fork),
    async exportTopicToApp(topic: string = 'vfs') {
      if (!instance) return null;
      return instance.exportTopicToApp(topic);
    },
    async close(): Promise<void> {
      if (instance) await instance.close();
    },
  };
}

/** Always-available lazy `os.*` methods (zero bytes downloaded until first call). */
function lazyOsTools(app: App, cfg: OsToolsConfig | null = null) {
  type OsBrowser = typeof import('@chronolog/wasm-os/browser');
  let modPromise: Promise<OsBrowser> | null = null;
  const loadOs = () => (modPromise ??= importOptionalHelper<OsBrowser>('wasm-os-browser.mjs', '@chronolog/wasm-os/browser'));
  const discoverOsTopic = () => {
    if (typeof cfg?.osTopic === 'string' && cfg.osTopic) return cfg.osTopic;
    const bindings = app.session?.authority?.latest?.()?.registers?.bindings;
    if (bindings) {
      for (const name of bindings.keys()) {
        if (name.startsWith('os/')) return name;
      }
    }
    return 'os/dev';
  };
  return {
    methods: {
      async 'os.prefetchShell'({ warmWorker = false, osTopic, vfsTopic, driveDirs }: OsToolsConfig & { warmWorker?: boolean } = {}) {
        const { prefetchOsShell } = await loadOs();
        return prefetchOsShell(app, {
          osTopic: osTopic ?? discoverOsTopic(),
          vfsTopic: vfsTopic ?? cfg?.vfsTopic ?? 'vfs',
          driveDirs: driveDirs ?? cfg?.driveDirs ?? ['/', '/shared'],
          warmCompute: warmWorker,
        });
      },
      async 'os.prefetchProcess'(request: Parameters<OsBrowser['prefetchOsProcess']>[1]) {
        const { prefetchOsProcess } = await loadOs();
        return prefetchOsProcess(app, request);
      },
      async 'os.prefetchNode'(request: { osTopic?: string; priority?: string } = {}) {
        const mod = await loadOs() as OsBrowser & { prefetchOsNode?: (a: typeof app, opts?: { osTopic?: string; priority?: string }) => Promise<{ queued: number }> };
        if (typeof mod.prefetchOsNode !== 'function') return { queued: 0 };
        return mod.prefetchOsNode(app, {
          osTopic: request.osTopic ?? discoverOsTopic(),
          priority: request.priority ?? 'idle',
        });
      },
      async 'os.installWasiTool'({ name, bytes, description, operationId, osTopic = discoverOsTopic() }: { name?: string; bytes?: Uint8Array | ArrayBuffer; description?: string; operationId?: string; osTopic?: string } = {}) {
        const { installOsPackage } = await loadOs();
        // The package refuses a request that names no tool or brings no program
        return installOsPackage(app, {
          name: osTopic.slice('os/'.length), pkgName: name as string, wasmBytes: bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes ?? null,
          ...(description ? { description } : {}), ...(operationId ? { operationId } : {}),
        });
      },
    },
    access: {
      'os.prefetchShell': 'read' as const,
      'os.prefetchProcess': 'read' as const,
      'os.prefetchNode': 'read' as const,
      'os.installWasiTool': 'admin' as const,
    },
  };
}

export interface ServePageWorkerOptions {
  definition?: (ApplicationDefinition & Pick<OpenLogPageOptions, 'imports' | 'topics'>) | null;
  imports?: OpenLogPageOptions['imports'];
  topics?: OpenLogPageOptions['topics'];
  groups?: PageOwnerOptions['groups'];
  extensions?: ((context: PageWorkerContext) => PageWorkerExtension | void | Promise<PageWorkerExtension | void>) | null;
  /**
   * The tab may call these methods, hand over an invitation to the page (`admission.redeem`) and
   * call what only reads, and nothing else: neither the session's writes nor the page owner's. No
   * code of the page runs in the Worker then (`extensions`).
   * `owner`: the page owner's methods, for what this does with them itself.
   */
  only?: ((context: PageWorkerContext, owner: Readonly<Record<string, Method>>) => Promise<Required<Pick<PageWorkerExtension, 'methods'>> & { subscribe(tell: (message: unknown) => void): () => void; close(): unknown }>) | null;
  configUrl?: string;
  derive?: OpenLogPageOptions['derive'];
  builders?: OpenLogPageOptions['builders'];
  compute?: OpenLogPageOptions['compute'];
  /** `'os'`: Chronolog OS's policy. */
  settlement?: OpenLogPageOptions['settlement'] | 'os';
  localSandbox?: true | ((context: { app: App; names: OpenedLogPage['names'] }) => PageWorkerExtension) | null;
  osTools?: boolean | OsToolsConfig | null;
  home?: boolean;
  relay?: true | PageRelay;
  prefetch?: OpenLogPageOptions['prefetch'];
  idlePrefetch?: OpenLogPageOptions['idlePrefetch'];
  residentTopics?: OpenLogPageOptions['residentTopics'];
  topicAffinity?: OpenLogPageOptions['topicAffinity'];
  processProofs?: OpenLogPageOptions['processProofs'] | true;
}

/**
 * Start the page's dedicated browser owner Worker: it opens the page's log application session
 * (`openLogPage`) over the profile's IndexedDB store and serves it to the tab. SQL and machine
 * programs load their builtins when they first run; the tab shows that while a fold waits on one.
 * Declarative options may be passed directly or via `configuration.worker` in `tendril.json`:
 * `derive`, `settlement` (`'os'` or function), `localSandbox` (`true` or factory), `osTools`,
 * `processProofs` (`true`, or Chronolog's options), `relay` (`true`, or a path), `prefetch`, `idlePrefetch`, `residentTopics`,
 * and `topicAffinity`. Encrypted releases can also ship a `worker-extensions.mjs` module that
 * registers custom Worker methods inside the Worker after decryption.
 */
export function servePageWorker({
  definition,
  imports,
  topics,
  groups,
  extensions: extra = null, only = null,
  configUrl = './configuration.json',
  derive = undefined, builders, compute, settlement,
  localSandbox = null,
  osTools = null,
  home = false,
  relay,
  prefetch, idlePrefetch, residentTopics, topicAffinity,
  // `true` (built-in host sequence verifier) or `{ loadVerifier }`; loaded on first use.
  processProofs,
}: ServePageWorkerOptions = {}) {
  return serveBrowserOwner({
    async load({ signal, configuration: inlineConfig }) {
      let configuration = inlineConfig as PageConfiguration;
      if (!configuration || typeof configuration !== 'object' || !configuration.applicationId) {
        // Transient failures (5xx, network, truncated JSON) reject with a `host_*` code, which
        // `openBrowserOwner` retries with a new Worker; a 404 is final.
        configuration = await span('worker:configuration-fetch', () => fetchBootJsonOnce(new URL(configUrl, self.location.href), { signal })) as PageConfiguration;
      }
      const cfgWorker: PageWorkerConfiguration = (configuration.worker && typeof configuration.worker === 'object' && !Array.isArray(configuration.worker))
        ? configuration.worker
        : {};
      const effDerive = derive !== undefined ? derive : cfgWorker.derive;
      const effSettlement = settlement !== undefined ? settlement : cfgWorker.settlement;
      const effLocalSandbox = localSandbox !== null ? localSandbox : (cfgWorker.localSandbox ?? null);
      const effOsTools = osTools !== null ? osTools : (cfgWorker.osTools ?? null);
      const effHome = home === true || cfgWorker.home === true;
      const effExtensionsUrl = typeof cfgWorker.extensions === 'string' && cfgWorker.extensions.trim() ? cfgWorker.extensions.trim() : null;
      const effRelay = relay !== undefined ? relay : cfgWorker.relay;
      const effPrefetch = prefetch !== undefined ? prefetch : cfgWorker.prefetch;
      const effIdlePrefetch = idlePrefetch !== undefined ? idlePrefetch : cfgWorker.idlePrefetch;
      const effResidentTopics = residentTopics !== undefined ? residentTopics : cfgWorker.residentTopics;
      const effTopicAffinity = topicAffinity !== undefined ? topicAffinity : cfgWorker.topicAffinity;
      const effProcessProofs = processProofs !== undefined ? processProofs : cfgWorker.processProofs;
      const profileId = browserProfileId(configuration.applicationId);
      const openStore = () => span('worker:store-open', () => IndexedDbBytesStore.open(profileId));
      return {
        profileId,
        async createIdentity() {
          const store = await openStore();
          try { return (await deviceLogIdentity(store)).publicKeyHex; } finally { store.close?.(); }
        },
        async openSession({ signal: openSignal, rtcEndpoint }) {
          const base = pageApiBase(configuration);
          // Before anything is asked: where no path can be had, the page doesn't open
          const relayed = effRelay ? (await import('@tendriller/core/relay-path')).relayedPage(base, effRelay === true ? {} : effRelay).options : null;
          const pageInfo = startPageLookup(async () => {
            if (relayed) return fetchPageLog(base, { fetch: relayed.fetch, signal: openSignal });
            const pageLogHref = new URL('_tendril/log/page', base).href;
            const prestarted = documentPageLog ? await orNull(documentPageLog(pageLogHref), DOCUMENT_ANSWER_MS) : null;
            const info = (prestarted ?? await fetchPageLog(base, { signal: openSignal })) as PageLogInfo;
            if (prestarted) mark('worker:page-log-from-document');
            if (info && !info.logId && (info.role === 'owner' || info.mayCreate === true)) {
              try { self.postMessage?.({ protocol: TAB_OWNER_PROTOCOL, type: 'status', stage: 'creating-log' }); } catch {}
            }
            return info;
          });
          void quickJsWasm().catch(() => {});
          mldsaWasmPromise ??= span('worker:mldsa-compile', () => preloadMLDSA65().catch(() => {}));
          // Do NOT block `openLogPage` (`pageInfo`, `attest`, `selfAdmit`, `boot`) on QuickJS
          // module/WASM downloads: only await IndexedDB + ML-DSA while QuickJS streams & compiles
          // in the background behind `createLazySandbox`.
          const [store] = await Promise.all([openStore(), mldsaWasmPromise]);
          sqliteHintStore = store;
          // On a warm reopen of a private SQLite page (whose host stays blind to private builtins),
          // start compiling cached `sqlite-cas.wasm` immediately in parallel with `openLogPage`.
          void store.get(SQLITE_HINT_KEY).then(hint => { if (hint) prewarmSqliteIfHinted(); }).catch(() => {});
          try {
            const builtins = workerBuiltins();
            // For what the page's own Worker code runs outside the log, which runs its programs on the owner's reducer workers
            let extensionSandbox: QuickJsSandbox | null = null;
            const sandbox = loadedOnce(async () => extensionSandbox = new (await sandboxModule()).QuickJsSandbox({ builtins }));
            // Counted, so `lazy.counters` can tell what this device fetched
            const askLog: typeof fetch = async (url, init) => {
              if (documentFirstRead && init?.method === 'GET') {
                const given = await orNull(documentFirstRead(new URL(url instanceof Request ? url.url : url, base).href), DOCUMENT_ANSWER_MS);
                if (given) { mark('worker:first-read-from-document'); return given; }
              }
              return fetch(pageRequestUrl(base, url, init?.method), { ...init, cache: init?.cache === 'no-store' ? 'no-store' : pageRequestCache(base, url, init?.method) });
            };
            const logFetch = countingFetch(askLog);
            const resolvedSettlement = effSettlement === 'os' ? defaultOsSettlement : effSettlement;
            const opened = await span('worker:log-open', () => openLogPage({
              base, pageInfo, prefetch: effPrefetch, idlePrefetch: effIdlePrefetch, residentTopics: effResidentTopics, topicAffinity: effTopicAffinity,
              fetch: logFetch,
              store,
              imports: definition?.imports ?? imports,
              topics: definition?.topics ?? topics,
              ...(groups ? { groups } : {}),
              privateLog: configuration.privateLog !== false, builders, compute,
              ...(resolvedSettlement ? { settlement: resolvedSettlement } : {}),
              builtins,
              ...(effDerive !== undefined ? { derive: effDerive } : {}),
              // What the log's signers published of its first screen: the tab draws it while the log opens
              onPictures: set => { try { self.postMessage?.({ protocol: TAB_OWNER_PROTOCOL, type: 'pictures', set }); } catch {} },
              runLane: workerRunLane(),
              ...(effProcessProofs ? { processProofs: effProcessProofs === true ? {} : effProcessProofs } : {}),
              ...(definition ? { definition } : {}),
              // A new Home takes the person's choice at once (`home.ready` says when all of it is there)
              ...(effHome ? { bindLater: true } : {}),
              // A copy of another page: its data arrives from the source page's tab
              ...(configuration.forkHandoff ? { forkSeed: async ({ identity }) => (await import('@tendriller/core/log-forks')).receiveForkSeed({
                configuration: configuration as ForkConfiguration,
                identity,
                signal: openSignal,
                onProgress: stage => { try { self.postMessage?.({ protocol: TAB_OWNER_PROTOCOL, type: 'status', stage }); } catch {} },
              }) } : {}),
              // The peer mesh: links signed and signalled here, connected by the tab (none when
              // the tab has no WebRTC: `rtc: false` in the configuration it hands over)
              peers: configuration.rtc === false ? false : { endpoint: rtcEndpoint },
              ...relayed,
              signal: openSignal,
            }));
            mark('worker:log-opened', { created: opened.created, joined: opened.joined });
            // Speculatively batch-prefetch & decrypt the encrypted UI while the Worker completes
            // its ready handshake to the tab so `privatePub.open` resolves immediately from RAM.
            // On a cold visit where checkpoints install asynchronously, trigger prewarm the moment
            // `tendriller.releases` first becomes readable.
            let stopPrewarm = () => {};
            if (configuration.privateApp === true && !prewarmPrivateRelease(opened.app)) {
              stopPrewarm = opened.app.onChange(() => {
                if (prewarmPrivateRelease(opened.app)) stopPrewarm();
              });
            }
            // Browser-first lazy Chronolog OS setup: when the browser itself just created a brand-new
            // page log (and sandbox is not opted out), bind `source`, `vfs`, `procs`, and `os/dev`
            // referencing the host's shared OS image in the background (0 OS bytes uploaded). It goes
            // at once: only the first open of a new log does this, and one closed early would never.
            const upstreamStart = configuration.upstreamStart as { log?: unknown } | undefined;
            let provisioned: Promise<unknown> = Promise.resolve();
            if (opened.created && configuration.sandbox !== false && !effHome) {
              provisioned = import('./browser-os-setup.ts')
                .then(({ provisionBrowserOsFromHost }) => provisionBrowserOsFromHost(opened.app, { base }))
                .then(res => { if (res?.provisioned) mark('worker:browser-os-provisioned', res); })
                .catch(error => mark('worker:browser-os-skipped', { error: error?.code ?? String(error?.message ?? error) }));
            }
            // Chronolog's boot work so far (QuickJS calls, SQLite, CBOR, hashing), which the
            // performance gate holds to budgets
            mark('worker:perf-counters', perfCounters());
            // The owner's device gives newly granted agents their role (and an agent that
            // prepared the page, the owner's account its own)
            const stopRoles = watchAccountRoles(opened.app, opened.refreshRoles, { onError: error => { mark('worker:roles-failed', { error: codeOf(error) ?? 'roles_failed' }); } });
            // A copy that follows its parent takes the parent's later commands while it is open
            let stopFollowing = () => {};
            const page = pageOwnerExtensions(opened.app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, invitesAt: opened.page.invitesAt, inviteSignIn: opened.inviteSignIn, departures: opened.departures, refresh: opened.refreshRoles, home: effHome, signIn: opened.signIn, names: opened.names, store, groups: groups ?? null, upstreams: { builtins } });
            // A page made by "Use this app" (/fork?mode=use): its source starts here, as nothing but a
            // tendril.json over that app. Tried on each open until it is there; the page runs meanwhile
            if (upstreamStart?.log && opened.app.can('govern')) {
              void provisioned.then(() => {
                const start = Reflect.get(page.methods, 'upstreams.start') as ((options: object) => Promise<unknown>) | undefined;
                return start ? start({ ...upstreamStart, ...(configuration.config !== undefined ? { config: configuration.config } : {}) }) : { started: false };
              })
                .then(raw => { const result = raw as { started?: boolean; commitSha?: string }; if (result.started) mark('worker:upstream-started', { commitSha: result.commitSha }); })
                .catch(error => mark('worker:upstream-start-failed', { error: error?.code ?? String(error?.message ?? error) }));
            }
            const local = typeof effLocalSandbox === 'function'
              ? effLocalSandbox({ app: opened.app, names: opened.names })
              : effLocalSandbox === true
                ? lazyLocalSandbox({ app: opened.app, names: opened.names, store })
                : null;
            const osExt = lazyOsTools(opened.app, effOsTools && typeof effOsTools === 'object' ? effOsTools : null);
            const exportPrivateTopics = local?.exportTopicToApp
              ? async () => {
                  const vfs = await (local as Required<PageWorkerExtension>).exportTopicToApp('vfs').catch(() => null);
                  return vfs ? { vfs } : null;
                }
              : null;
            let forksLoaded: Promise<ReturnType<typeof import('@tendriller/core/log-forks').forkExtensions>> | null = null;
            const ensureForks = () => (forksLoaded ??= import('@tendriller/core/log-forks').then(({ forkExtensions }) =>
              forkExtensions(opened.app, { configuration: configuration as ForkConfiguration, store, exportPrivateTopics })));
            const forks = {
              methods: Object.fromEntries(Object.keys(LAZY_FORK_ACCESS).map(name => [
                name,
                async (...args: unknown[]) => {
                  const mod = await ensureForks();
                  const fn = Reflect.get(mod.methods, name);
                  if (typeof fn !== 'function') throw new Error(`Fork method unavailable: ${name}`);
                  return fn(...args);
                },
              ])),
              access: LAZY_FORK_ACCESS,
            };
            const releases = privateReleaseExtensions(opened.app), branches = branchExtensions(opened.app, { base });
            // Which heavy builtin a fold waits on, for the tab's loading line
            const loading = builtinExtensions(opened.app);
            let follower: ReturnType<typeof import('@tendriller/core/log-forks').forkExtensions>['follower'] = null;
            let closed = false;
            if ((opened.app.genesis.origin || configuration.forkHandoff) && opened.app.can('govern')) {
              void ensureForks().then(loaded => {
                follower = loaded.follower;
                // The page may have closed while the module came: then nothing starts to follow
                if (!follower || closed) return void follower?.close().catch(() => {});
                let timer: ReturnType<typeof setTimeout> | undefined;
                let wait = FOLLOW_INTERVAL_MS, stopped = false;
                const follow = async () => {
                  const round = await follower!.follow().catch(error => { mark('worker:follow-failed', { error: error?.code ?? 'follow_failed' }); return null; });
                  wait = round?.imported ? FOLLOW_INTERVAL_MS : Math.min(wait * 2, FOLLOW_IDLE_MS);
                  if (!stopped) timer = setTimeout(follow, wait);
                };
                void follow();
                stopFollowing = () => { stopped = true; clearTimeout(timer); };
              }).catch(() => {});
            }
            // Links the tab holds beside the mesh's own (a call's participants), and the ICE policy
            const rtc = logPeerExtensions(opened.app, { ice: opened.ice, endpoint: configuration.rtc === false ? null : rtcEndpoint });
            // What this device ran and fetched (`lazy.counters`): every page stays lazy, and shows it
            const lazy = lazyCounters(opened.app, { fetch: logFetch });
            // Program builds bridge (`builds.*`) for the page Worker
            const demand = demandExtensions(opened.app);
            const methods = { ...page.methods, ...forks.methods, ...releases.methods, ...branches.methods, ...rtc.methods, ...loading.methods, ...lazy.methods, ...demand.methods, ...osExt.methods, ...(local?.methods ?? {}), 'worker.trimIdle': () => { runLane?.trimIdle?.(); return { ok: true }; } };
            const access = { ...page.access, ...forks.access, ...releases.access, ...branches.access, ...rtc.access, ...loading.access, ...lazy.access, ...demand.access, ...osExt.access, ...(local?.access ?? {}), 'worker.trimIdle': 'read' as const };
            const methodMap = methods as Record<string, Method>;
            const dynamicClosers: (() => unknown)[] = [];
            const loadedPlugins = new Set<unknown>();
            const extensionCtx = async (): Promise<PageWorkerContext> => ({ app: opened.app, identity: opened.identity, names: opened.names, base, configuration, sandbox: await sandbox(), builtins, warmRunLane: () => workerRunLane().warm?.(),
              privateBranch: fork => local?.branch?.(fork) ?? Promise.reject(new Error('This page has no private workspace.')) });
            const attachRegistered = (extension: PageWorkerExtension | null | undefined | void) => {
              const registered = extension as PageWorkerExtension | null | undefined;
              if (registered?.methods) Object.assign(methods, registered.methods);
              if (registered?.access) Object.assign(access, registered.access);
              if (typeof registered?.close === 'function') dynamicClosers.push(registered.close);
            };
            // Declarative Home extensions (`worker: { home: true }` in tendril.json or `home: true` option)
            let home: ReturnType<typeof import('@tendriller/core/log-home').homeExtensions> | null = null;
            if (effHome) {
              const {
                assistantsRoute, centralAccessRoute, homeExtensions, homeGuardianRoutes, homeInboxRoute,
                homePageRoutes, homeRecoveryBackup, hostKeysRoute, rosterDelegationSource, deviceNote,
              } = await import('@tendriller/core/log-home');
              let zkSeatReady: Promise<void> | null = null;
              const ensureZkSeatWasm = () => {
                zkSeatReady ??= (async () => {
                  const [{ default: zkSeatWasmUrl }, { installZkSeatWasm }] = await Promise.all([
                    import('@chronolog/peer-session/zk-seat.wasm'),
                    import('@chronolog/peer-session/zk-seat'),
                  ]);
                  const href = new URL(zkSeatWasmUrl as unknown as string, self.location.href).href;
                  const bytes = await fetch(href).then(r => { if (!r.ok) throw new Error(`zk-seat.wasm fetch failed (${r.status})`); return r.arrayBuffer(); });
                  const mod = await WebAssembly.compile(bytes);
                  installZkSeatWasm(mod);
                })().catch(error => { zkSeatReady = null; throw error; });
                return zkSeatReady;
              };
              attachRegistered(home = homeExtensions(opened.app, {
                identity: opened.identity,
                backup: homeRecoveryBackup(base),
                inbox: homeInboxRoute(base),
                pages: homePageRoutes(base, undefined, opened.page.invitesAt),
                central: centralAccessRoute(new URL('_tendril/log/central-access', base).href),
                hostKeys: hostKeysRoute(base),
                assistants: assistantsRoute(base),
                roster: rosterDelegationSource(base),
                guardians: homeGuardianRoutes(base),
                ensureZkSeatWasm,
                builtins,
                ready: opened.background, notes: { list: deviceNote(store, 'tendriller:home-list'), cameBack: deviceNote(store, 'tendriller:home-came-back') },
              }));
              attachRegistered({ methods: { 'home.ready': () => opened.bound.catch(() => opened.bindTopics()) }, access: { 'home.ready': 'read' } });
            }
            // Public page `worker-extensions.mjs` loading (mirrors encrypted release post-decrypt loading)
            if (!only && effExtensionsUrl && !configuration.privateApp) {
              try {
                const plugin = await import(/* @vite-ignore */ new URL(effExtensionsUrl, self.location.href).href);
                const register = typeof plugin?.default === 'function' ? plugin.default : typeof plugin?.register === 'function' ? plugin.register : null;
                if (register) attachRegistered(await register(await extensionCtx()));
              } catch (error) {
                mark('worker:extensions-failed', { url: effExtensionsUrl, error: codeOf(error) ?? String((error as { message?: unknown } | null | undefined)?.message ?? error) });
              }
            }
            // Post-decrypt Worker extension loading for encrypted releases: if the decrypted
            // release contains `worker-extensions.mjs`, load it inside the Worker so keys stay
            // strictly in Worker RAM while custom methods (e.g. `compute.*`) register seamlessly.
            const origPrivateOpen = (methods as Record<string, unknown>)['privatePub.open'] as ((...args: unknown[]) => Promise<OpenedRelease | null | undefined>) | undefined;
            if (typeof origPrivateOpen === 'function') {
              methodMap['privatePub.open'] = async (...args: unknown[]) => {
                const res = await origPrivateOpen(...args);
                const extName = effExtensionsUrl ? effExtensionsUrl.replace(/^\.\//u, '') : 'worker-extensions.mjs';
                let extEntry: RawReleaseFile | Uint8Array | null | undefined = null;
                if (Array.isArray(res?.files)) {
                  extEntry = (res.files as RawReleaseFile[]).find(f => f && typeof f.path === 'string' && f.path.replace(/^\.\//u, '') === extName) ?? null;
                } else if (res?.files && typeof res.files === 'object' && Object.hasOwn(res.files, extName)) {
                  extEntry = (res.files as Record<string, RawReleaseFile | Uint8Array>)[extName];
                }
                // A release opens with its small files only: a larger extension is read on demand
                const large = extEntry ? null : res?.lazy?.find(f => f.path.replace(/^\.\//u, '') === extName);
                if (res && large && !loadedPlugins.has(res.treeRoot ?? extName)) {
                  extEntry = await (methodMap['privatePub.readFile'] as (arg: object) => Promise<RawReleaseFile | Uint8Array | null | undefined>)({ ...(args[0] as object | undefined), path: large.path });
                }
                if (res && extEntry && !loadedPlugins.has(res.treeRoot ?? extName)) {
                  loadedPlugins.add(res.treeRoot ?? extName);
                  const bytes = extEntry instanceof Uint8Array ? extEntry : extEntry.bytes instanceof Uint8Array ? extEntry.bytes : null;
                  if (bytes) {
                    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'text/javascript; charset=utf-8' }));
                    try {
                      const plugin = await import(/* @vite-ignore */ url);
                      const register = typeof plugin?.default === 'function' ? plugin.default : typeof plugin?.register === 'function' ? plugin.register : null;
                      if (register) attachRegistered(await register(await extensionCtx()));
                    } catch (error) {
                      loadedPlugins.delete(res.treeRoot ?? extName); // the next open tries again, and never passes without it
                      throw error;
                    } finally {
                      URL.revokeObjectURL(url);
                    }
                  }
                }
                return res;
              };
            }
            const owned = {
              methods,
              access,
              subscribe: (emit: (message: unknown) => void) => { const stopPage = page.subscribe(emit), stopRtc = rtc.subscribe(emit), stopLoading = loading.subscribe(emit), stopHome = home?.subscribe(emit); return () => { stopPage(); stopRtc(); stopLoading(); stopHome?.(); }; },
            };
            // A template's own owner methods (when passed directly to servePageWorker)
            if (extra) attachRegistered(await extra(await extensionCtx()));
            const alone = only ? await only(await extensionCtx(), methodMap) : null;
            if (alone) {
              dynamicClosers.push(alone.close);
              // Whoever was invited has the invitation in the address, which only the tab sees. All it does is let this device in
              alone.methods['admission.redeem'] = async (invitation: string) => { await methods['admission.redeem'](invitation); };
            }
            return {
              session: opened.app,
              ...(alone ? { access: 'read' as const, extensions: { methods: alone.methods, access: Object.fromEntries(Object.keys(alone.methods).map(name => [name, 'read' as const])), subscribe: alone.subscribe } }
                : { extensions: owned }),
              onWake() { void opened.app.sync().catch(() => {}); if (follower && opened.app.can('govern')) void follower.follow().catch(() => {}); },
              async close() {
                closed = true; stopPrewarm(); stopRoles(); stopFollowing(); loading.close(); runLane?.trimIdle?.(); extensionSandbox?.dispose();
                for (const fn of dynamicClosers) await Promise.resolve().then(fn).catch(() => {});
                await Promise.resolve(page.close?.()).catch(() => {}); await (local?.close?.() as Promise<unknown> | undefined)?.catch(() => {}); rtc.close(); await follower?.close().catch(() => {}); store.close?.();
              },
            };
          } catch (error) {
            store.close?.();
            throw error;
          }
        },
      };
    },
  });
}
