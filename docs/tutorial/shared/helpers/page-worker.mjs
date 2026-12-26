// Shared browser Worker composition helper for Tendriller pages.
// Uses WebAssembly.compileStreaming (or the modules the document compiled for a Worker it
// started early), an eager QuickJS compile at Worker start, heavy builtins loaded on demand
// (SQLite-CAS and the machine bridge, through one BuiltinRuntime per Worker), inline boot
// configuration (zero configuration.json round-trip when provided), the profile's IndexedDB store
// shared by its tabs, and the page's log service (`/_tendril/log/*`) for every read and write it syncs.
import quickJsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import zkSeatWasmUrl from '@chronolog/peer-session/zk-seat.wasm';
import { createBrowserWasiRunLane, isReducerWorkerScope, preloadMLDSA65 } from '@chronolog/peer-session/worker';
import {
  IndexedDbBytesStore,
  createBuiltinRuntime,
  fetchWasmModule,
  machineProvider,
  notaryPolicy,
  perfCounters,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { serveBrowserOwner, TAB_OWNER_PROTOCOL } from '@tendriller/core/worker-owner';
import { deviceLogIdentity, fetchPageLog, openLogPage, watchAccountRoles } from '@tendriller/core/log-page';
import { forkExtensions, receiveForkSeed } from '@tendriller/core/log-forks';
import { prewarmPrivateRelease, privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions } from '@tendriller/core/publication';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { builtinExtensions } from '@tendriller/core/log-builtins';
import { logPeerExtensions } from '@tendriller/core/log-peers';
import { mark, measure, now, span } from '@tendriller/core/timeline';
import { browserProfileId } from './browser-profile.mjs';
import { pageApiBase } from './page-api.mjs';
import { countingFetch, lazyCounters } from './lazy-counters.mjs';
import { demandExtensions } from './demand-worker.mjs';
import { savesData } from './demand.mjs';
import { MONEY_ACCESS } from './namlu-money.mjs';
import { fetchBootJsonOnce, fetchBootResponse, startPageLookup, pageRequestUrl, pageRequestCache } from './boot-fetch.mjs';

/** @typedef {import('./boot-fetch.mjs').PageConfiguration} PageConfiguration */

// A Worker the page runtime started from the document (runtime/src/prestart.ts) gets the WASM
// compiled there, from the document's preloaded responses: first `wasm-plan` (the URLs it will
// send), then one `wasm` message per URL with its module (null when the document failed).
const PRESTART_NAME = 'tendriller-prestart', PRESTART_PROTOCOL = 'tendriller/prestart';
/** How long after a round that brought something a copy asks its parent again. Rounds that bring nothing double it, up to ten minutes; a tab that comes back asks at once (`onWake`). */
const FOLLOW_INTERVAL_MS = 60_000, FOLLOW_IDLE_MS = 10 * 60_000;

/** @typedef {import('@tendriller/core/log-page').OpenLogPageOptions} OpenLogPageOptions */
/** @typedef {import('@tendriller/core/log-page').OpenedLogPage} OpenedLogPage */
/** @typedef {OpenedLogPage['app']} App */
/** @typedef {NonNullable<Parameters<typeof pageOwnerExtensions>[1]>} PageOwnerOptions */
/** @typedef {'read' | 'write' | 'admin'} Access what an attached tab needs to call a method */
/** @typedef {(...args: never[]) => unknown} Method */
/**
 * Owner methods a page adds: what `servePageWorker`'s `extensions`, `localSandbox` and a
 * `worker-extensions.mjs` module answer.
 * @typedef {object} PageWorkerExtension
 * @property {Record<string, Method>} [methods]
 * @property {Record<string, Access>} [access]
 * @property {(domain?: string | null, topic?: string) => Promise<unknown>} [exportTopicToApp]
 * @property {() => unknown} [close]
 */
/**
 * What those are built from.
 * @typedef {object} PageWorkerContext
 * @property {App} app
 * @property {OpenedLogPage['identity']} identity
 * @property {OpenedLogPage['names']} names
 * @property {string} base
 * @property {PageConfiguration} configuration
 * @property {import('@chronolog/peer-session/sandbox').QuickJsSandbox} sandbox
 * @property {ReturnType<typeof createBuiltinRuntime>} builtins
 * @property {() => unknown} warmRunLane
 */
/** @typedef {{ osTopic?: string, vfsTopic?: string, driveDirs?: string[] }} OsToolsConfig */
/** `configuration.worker` (`tendril.json`): the declarative options of `servePageWorker`.
 * @typedef {{ derive?: OpenLogPageOptions['derive'], settlement?: OpenLogPageOptions['settlement'] | 'os', localSandbox?: true | null, osTools?: boolean | OsToolsConfig | null, home?: boolean,
 *   extensions?: unknown, prefetch?: OpenLogPageOptions['prefetch'], idlePrefetch?: OpenLogPageOptions['idlePrefetch'], residentTopics?: OpenLogPageOptions['residentTopics'],
 *   topicAffinity?: OpenLogPageOptions['topicAffinity'], processProofs?: OpenLogPageOptions['processProofs'] | true }} PageWorkerConfiguration */
const documentPrestart = (() => {
  if (self.name !== PRESTART_NAME) return null;
  /** @type {Map<string, { promise: Promise<WebAssembly.Module | null>, resolve: (module: WebAssembly.Module | null) => void }>} */
  const modules = new Map();
  const slot = (/** @type {string} */ href) => {
    let entry = modules.get(href);
    if (!entry) {
      /** @type {(module: WebAssembly.Module | null) => void} */
      let resolve = () => {};
      const promise = new Promise(/** @param {(module: WebAssembly.Module | null) => void} done */ done => { resolve = done; });
      modules.set(href, entry = { promise, resolve });
    }
    return entry;
  };
  /** @type {(plan: { urls: Set<unknown>, pageLogUrl: string | null }) => void} */
  let planned = () => {};
  const plan = new Promise(/** @param {(value: { urls: Set<unknown>, pageLogUrl: string | null }) => void} resolve */ resolve => { planned = resolve; });
  /** @type {Map<string, { promise: Promise<unknown>, resolve: (data: unknown) => void }>} */
  const pageLogs = new Map();
  const pageLogSlot = (/** @type {string} */ href) => {
    let entry = pageLogs.get(href);
    if (!entry) {
      /** @type {(data: unknown) => void} */
      let resolve = () => {};
      const promise = new Promise(/** @param {(data: unknown) => void} done */ done => { resolve = done; });
      pageLogs.set(href, entry = { promise, resolve });
    }
    return entry;
  };
  let pageLogConsumed = false;
  self.addEventListener('message', ({ data }) => {
    // The plan is the first message; any other first message means there is none.
    if (data?.protocol !== PRESTART_PROTOCOL) { planned({ urls: new Set(), pageLogUrl: null }); return; }
    if (data.type === 'wasm-plan') {
      planned({
        urls: new Set(Array.isArray(data.urls) ? data.urls : []),
        pageLogUrl: typeof data.pageLogUrl === 'string' ? data.pageLogUrl : null,
      });
    } else if (data.type === 'wasm' && typeof data.url === 'string') {
      slot(data.url).resolve(data.module instanceof WebAssembly.Module ? data.module : null);
    } else if (data.type === 'page-log' && typeof data.url === 'string') {
      pageLogSlot(data.url).resolve(data.data && typeof data.data === 'object' ? data.data : null);
    }
  });
  return {
    wasm: async (/** @type {string} */ href) => (await plan).urls.has(href) ? slot(href).promise : null,
    pageLog: async (/** @type {string} */ href) => {
      if (pageLogConsumed) return null;
      const { pageLogUrl } = await plan;
      if (pageLogUrl !== href) return null;
      pageLogConsumed = true;
      return pageLogSlot(href).promise;
    },
  };
})();
const documentWasm = documentPrestart?.wasm ?? null;
const documentPageLog = documentPrestart?.pageLog ?? null;

const WASM_CODE_CACHE = 'tendriller-wasm-code-v1';
const IMMUTABLE_WASM_URL_RE = /(?:\/_tendril\/(?:runtime|assets)\/[^/]+\/|\/_publications\/[^/]+\/|-[A-Za-z0-9_-]{8,}\.wasm(?:$|\?))/u;

/** @param {string} href */
const isImmutableWasmUrl = href => /^https?:/u.test(href) && IMMUTABLE_WASM_URL_RE.test(href);

/** @param {string} href */
async function openWasmCodeCache(href) {
  if (!isImmutableWasmUrl(href)) return null;
  try {
    if (typeof globalThis.caches?.open !== 'function') return null;
    return await globalThis.caches.open(WASM_CODE_CACHE);
  } catch {
    return null;
  }
}

/** @param {Response} response */
async function compileWasmResponse(response) {
  // Streaming needs the exact media type (the host serves every published .wasm with it).
  if (typeof WebAssembly.compileStreaming === 'function' && /^application\/wasm\b/iu.test(response.headers.get('Content-Type') ?? '')) {
    return await WebAssembly.compileStreaming(response);
  }
  return await WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Compile an immutable `.wasm` entry directly from `CacheStorage` via `WebAssembly.compileStreaming`
 * so V8/SpiderMonkey can hit their persistent on-disk machine-code cache across Worker reloads.
 * @param {string} href
 * @param {Cache | null} [providedCache]
 * @returns {Promise<WebAssembly.Module | null>}
 */
async function readCachedWasm(href, providedCache = undefined) {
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

const downloadWasm = async (/** @type {string} */ href) => {
  const cache = await openWasmCodeCache(href);
  const cached = await readCachedWasm(href, cache);
  if (cached) return cached;
  // A 5xx or a dropped connection is a transient owner failure: the tab opens a new Worker on backoff.
  const response = await fetchBootResponse(href);
  const hasWasmMime = /^application\/wasm\b/iu.test(response.headers.get('Content-Type') ?? '');
  const forCache = cache && typeof response.clone === 'function' ? response.clone() : null;
  /** @type {WebAssembly.Module} */
  let mod;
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
    };
    void store().catch(() => { void forCache.body?.cancel?.().catch(() => {}); });
  }
  return mod;
};

const compileWasm = async (/** @type {string | URL} */ url) => {
  const href = new URL(url, self.location.href).href;
  const compiled = await documentWasm?.(href);
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  return downloadWasm(href);
};

// This same script also runs as the session's reducer workers (nested Workers that run reducer
// calls, so a long call never stalls sync, storage or signing). Those get the compiled modules
// from the session and compile nothing themselves.
const REDUCER_WORKER = isReducerWorkerScope(self);
// A page build turns a `.wasm` import into its URL; reducer programs' types name a module
const quickJsUrl = /** @type {string} */ (/** @type {unknown} */ (quickJsWasmUrl));
// Only eager-compile QuickJS WASM inside a Worker scope (never when `@tendriller/kit`
// re-exports `servePageWorker` on the main Window thread).
const IN_WORKER_SCOPE = typeof self !== 'undefined' && typeof document === 'undefined';
let quickJsWasmPromise = (REDUCER_WORKER || !IN_WORKER_SCOPE) ? null : span('worker:quickjs-compile', () => compileWasm(quickJsUrl));
// Precompile ML-DSA-65 WASM eagerly alongside QuickJS so log open never stalls on crypto init.
let mldsaWasmPromise = (REDUCER_WORKER || !IN_WORKER_SCOPE) ? null : span('worker:mldsa-compile', () => preloadMLDSA65().catch(() => {}));

/**
 * The SQLite-CAS module, when a program first needs it or a hint asks: the module the document
 * compiled for this Worker if supplied by an earlier host, else fetched
 * here with byte progress (the tab shows it while a fold waits on it).
 */
const SQLITE_HINT_KEY = 'tendriller/uses-sqlite';
/** @type {Promise<WebAssembly.Module> | null} */
let prewarmedSqliteWasm = null;
/** @type {{ put?: (key: string, value: Uint8Array) => Promise<void> } | null} */
let sqliteHintStore = null;

/** @param {Parameters<typeof fetchWasmModule>[1]} context */
async function loadSqliteWasm(context) {
  if (prewarmedSqliteWasm) {
    try { return await prewarmedSqliteWasm; } catch { prewarmedSqliteWasm = null; }
  }
  const href = new URL(/** @type {string} */ (/** @type {unknown} */ (sqliteWasmUrl)), self.location.href).href;
  const compiled = await documentWasm?.(href);
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  const cached = await readCachedWasm(href);
  if (cached) {
    void sqliteHintStore?.put?.(SQLITE_HINT_KEY, new Uint8Array([1])).catch(() => {});
    return cached;
  }
  const mod = await span('worker:sqlite-fetch', () => fetchWasmModule(href, context));
  void sqliteHintStore?.put?.(SQLITE_HINT_KEY, new Uint8Array([1])).catch(() => {});
  return mod;
}

function prewarmSqliteIfHinted() {
  if (REDUCER_WORKER || !IN_WORKER_SCOPE || prewarmedSqliteWasm) return;
  const href = new URL(/** @type {string} */ (/** @type {unknown} */ (sqliteWasmUrl)), self.location.href).href;
  prewarmedSqliteWasm = (async () => {
    const compiled = await documentWasm?.(href);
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
/** @type {ReturnType<typeof createBuiltinRuntime> | null} */
let builtinRuntime = null;
const workerBuiltins = () => (builtinRuntime ??= createBuiltinRuntime({
  providers: [sqliteProvider({ load: loadSqliteWasm }), machineProvider()],
  // No prefetch under data saver or on a 2G link (Chronolog's default reads only `saveData`)
  saveData: () => savesData(),
}));

/**
 * The Worker's run lane, shared by every session it opens: a one-shot run that a write or preview
 * prepares with an AbortSignal (Interrupt, closing a window) runs on a nested Worker of this script
 * (`chronolog-reducer:run`), which an abort terminates at once. It starts no Worker until such a run.
 */
/** @type {ReturnType<typeof createBrowserWasiRunLane> | null} */
let runLane = null;
const workerRunLane = () => (runLane ??= createBrowserWasiRunLane());

const LAZY_SANDBOX_METHODS = Object.freeze([
  'sandbox.warm', 'sandbox.abort', 'sandbox.submit', 'sandbox.simulate',
  'sandbox.previewProvisional', 'sandbox.resolveConflict', 'sandbox.query',
  'sandbox.topicState', 'sandbox.content', 'sandbox.info', 'sandbox.reset', 'sandbox.shareDesktopProcess',
]);

// Inline copy of `@chronolog/wasm-os/browser` `osSettlement` so cold-booting a Worker with
// `settlement: 'os'` never pulls in `/_tendril/sdk/kit-os-settlement.mjs` and its 50 shared SDK chunks.
const OS_OWNER_SETTLEMENT = Object.freeze({
  signers: Object.freeze({ roles: Object.freeze(/** @type {const} */ (['owner', 'admin'])) }),
  quorum: /** @type {const} */ ('majority'),
});
/**
 * @param {{ anchorKeyHex?: string | null, voterId?: string | null } | null | undefined} info
 * @param {Parameters<typeof notaryPolicy>[1]} [overrides]
 * @returns {import('@chronolog/peer-session/log-service').SettlementPolicy}
 */
function defaultOsSettlement(info, overrides = {}) {
  const key = info?.voterId || info?.anchorKeyHex;
  if (typeof key !== 'string' || !key) return Object.keys(overrides).length ? { ...OS_OWNER_SETTLEMENT, ...overrides } : OS_OWNER_SETTLEMENT;
  return notaryPolicy(key, overrides);
}

/** @typedef {import('@tendriller/core/log-forks').ForkConfiguration} ForkConfiguration */
/** @typedef {{ path?: unknown, bytes?: unknown }} ReleaseFile */
/** What `privatePub.open` answers, as far as a release's Worker extensions are read. @typedef {{ files?: unknown, lazy?: readonly { readonly path: string }[], treeRoot?: string }} OpenedRelease */
/** @param {unknown} error */
const codeOf = error => /** @type {{ code?: string } | null | undefined} */ (error)?.code;

/**
 * Load an optional helper (`local-sandbox`, `wasm-os/browser`)
 * lazily without forcing minimal consumers (such as isolated review bundles) to install or bundle Wasm OS.
 * @template M The module's type.
 * @param {string} sdkFile
 * @param {string} fallbackSpec
 * @returns {Promise<M>}
 */
async function importOptionalHelper(sdkFile, fallbackSpec) {
  const sdkBase = import.meta.url.match(/^(https?:\/\/[^/]+\/_tendril\/(?:runtime\/[^/]+\/)?sdk\/)/u);
  if (sdkBase) {
    return import(`${sdkBase[1]}${sdkFile}`);
  }
  if (typeof self !== 'undefined' && /^https?:/u.test(self.location?.origin ?? '')) {
    return import(new URL(`/_tendril/sdk/${sdkFile}`, self.location.origin).href);
  }
  return import(fallbackSpec);
}

/**
 * Lazy local-sandbox wrapper: loads `./local-sandbox.mjs` only when a `sandbox.*` method is called.
 * @param {Pick<Parameters<typeof import('./local-sandbox.mjs').localSandboxExtensions>[0], 'app' | 'names'>} options
 */
function lazyLocalSandbox({ app, names }) {
  /** @typedef {ReturnType<typeof import('./local-sandbox.mjs').localSandboxExtensions>} Sandbox */
  /** @type {Sandbox | null} */
  let instance = null;
  /** @type {Promise<Sandbox> | null} */
  let pending = null;
  const ensure = () => {
    if (instance) return Promise.resolve(instance);
    pending ??= /** @type {Promise<typeof import('./local-sandbox.mjs')>} */ (importOptionalHelper('kit-local-sandbox.mjs', './local-sandbox.mjs')).then(({ localSandboxExtensions }) => {
      // Each private run on the session's timeline, with the work Chronolog did for it
      instance = localSandboxExtensions({ app, names, trace: { now, measure, counters: perfCounters } });
      return instance;
    });
    return pending;
  };
  const methods = Object.fromEntries(LAZY_SANDBOX_METHODS.map(name => [
    name,
    // Each method's own arguments, passed on to it
    async (/** @type {unknown[]} */ ...args) => (/** @type {Record<string, (...args: unknown[]) => unknown>} */ (/** @type {unknown} */ ((await ensure()).methods))[name])(...args),
  ]));
  const access = Object.fromEntries(LAZY_SANDBOX_METHODS.map(name => [name, /** @type {const} */ ('read')]));
  return {
    methods,
    access,
    /** @param {string | null} [domain] @param {string} [topic] */
    async exportTopicToApp(domain = null, topic = 'vfs') {
      if (!instance) return null;
      return instance.exportTopicToApp(domain, topic);
    },
    async close() {
      if (instance) await instance.close();
    },
  };
}

/**
 * Money on a ledger (`namlu.money`): its keys and copy of the ledger stay in this Worker. Loaded when it is first used.
 * @param {import('../vendor/namlu-money/worker.js').MoneyWorkerOptions} options
 */
function lazyMoney(options) {
  /** @type {Promise<import('../vendor/namlu-money/worker.js').MoneyWorker> | null} */
  let instance = null;
  const open = () => instance ??= /** @type {Promise<typeof import('./namlu-money-worker.mjs')>} */ (importOptionalHelper('kit-namlu-money-worker.mjs', './namlu-money-worker.mjs'))
    .then(({ moneyWorker }) => moneyWorker(options))
    .catch(error => { instance = null; throw error; });
  return {
    methods: Object.fromEntries(Object.keys(MONEY_ACCESS).map(name => [name, async (/** @type {any[]} */ ...args) => /** @type {Record<string, (...args: any[]) => unknown>} */ ((await open()).methods)[name](...args)])),
    access: MONEY_ACCESS,
    async close() { await (await instance)?.close(); },
  };
}

/**
 * Always-available lazy `os.*` methods (zero bytes downloaded until first call).
 * @param {App} app
 * @param {OsToolsConfig | null} [cfg]
 */
function lazyOsTools(app, cfg = null) {
  /** @typedef {typeof import('@chronolog/wasm-os/browser')} OsBrowser */
  /** @type {Promise<OsBrowser> | null} */
  let modPromise = null;
  const loadOs = () => (modPromise ??= /** @type {Promise<OsBrowser>} */ (importOptionalHelper('wasm-os-browser.mjs', '@chronolog/wasm-os/browser')));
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
      /** @param {OsToolsConfig & { warmWorker?: boolean }} [options] */
      async 'os.prefetchShell'({ warmWorker = false, osTopic, vfsTopic, driveDirs } = {}) {
        const { prefetchOsShell } = await loadOs();
        return prefetchOsShell(app, {
          osTopic: osTopic ?? discoverOsTopic(),
          vfsTopic: vfsTopic ?? cfg?.vfsTopic ?? 'vfs',
          driveDirs: driveDirs ?? cfg?.driveDirs ?? ['/', '/shared'],
          warmCompute: warmWorker,
        });
      },
      /** @param {Parameters<OsBrowser['prefetchOsProcess']>[1]} request */
      async 'os.prefetchProcess'(request) {
        const { prefetchOsProcess } = await loadOs();
        return prefetchOsProcess(app, request);
      },
      /** @param {Partial<Parameters<OsBrowser['installWasiToolPackage']>[1]> & { osTopic?: string, domain?: string }} [request] */
      async 'os.installWasiTool'(request = {}) {
        const { installWasiToolPackage } = await loadOs();
        const osTopic = request.osTopic ?? discoverOsTopic();
        const domain = request.domain ?? app.session?.domainOfTopic?.(osTopic) ?? 'os';
        // The package refuses a request that names no tool
        return installWasiToolPackage(app, /** @type {Parameters<OsBrowser['installWasiToolPackage']>[1]} */ ({ ...request, osTopic, domain }));
      },
    },
    access: {
      'os.prefetchShell': /** @type {const} */ ('read'),
      'os.prefetchProcess': /** @type {const} */ ('read'),
      'os.installWasiTool': /** @type {const} */ ('admin'),
    },
  };
}

/**
 * Start the page's dedicated browser owner Worker: it opens the page's log application session
 * (`openLogPage`) over the profile's IndexedDB store and serves it to the tab. SQL and machine
 * programs load their builtins when they first run; the tab shows that while a fold waits on one.
 * Declarative options may be passed directly or via `configuration.worker` in `tendril.json`:
 * `derive`, `settlement` (`'os'` or function), `localSandbox` (`true` or factory), `osTools`,
 * `processProofs` (`true` or `{ loadVerifier }`), `prefetch`, `idlePrefetch`, `residentTopics`,
 * and `topicAffinity`. Encrypted releases can also ship a `worker-extensions.mjs` module that
 * registers custom Worker methods inside the Worker after decryption.
 * @param {object} [options]
 * @param {(import('@chronolog/peer-session').ApplicationDefinition & Pick<OpenLogPageOptions, 'imports' | 'topics'>) | null} [options.definition]
 * @param {OpenLogPageOptions['imports']} [options.imports]
 * @param {OpenLogPageOptions['topics']} [options.topics]
 * @param {PageOwnerOptions['groups']} [options.groups]
 * @param {((context: PageWorkerContext) => PageWorkerExtension | void | Promise<PageWorkerExtension | void>) | null} [options.extensions]
 * @param {((context: PageWorkerContext, owner: Readonly<Record<string, Method>>) => Promise<Required<Pick<PageWorkerExtension, 'methods'>> & { subscribe(tell: (message: unknown) => void): () => void, close(): unknown }>) | null} [options.only]
 *   The tab may call these methods, hand over an invitation to the page (`admission.redeem`) and call what only reads, and nothing else: neither the session's writes nor the page owner's. No code of the page runs in the Worker then (`extensions`).
 *   `owner`: the page owner's methods, for what this does with them itself.
 * @param {string} [options.configUrl]
 * @param {OpenLogPageOptions['derive']} [options.derive]
 * @param {OpenLogPageOptions['builders']} [options.builders]
 * @param {OpenLogPageOptions['compute']} [options.compute]
 * @param {OpenLogPageOptions['settlement'] | 'os'} [options.settlement] `'os'`: Chronolog OS's policy.
 * @param {true | ((context: { app: App, names: OpenedLogPage['names'] }) => PageWorkerExtension) | null} [options.localSandbox]
 * @param {boolean | OsToolsConfig | null} [options.osTools]
 * @param {boolean} [options.home]
 * @param {OpenLogPageOptions['prefetch']} [options.prefetch]
 * @param {OpenLogPageOptions['idlePrefetch']} [options.idlePrefetch]
 * @param {OpenLogPageOptions['residentTopics']} [options.residentTopics]
 * @param {OpenLogPageOptions['topicAffinity']} [options.topicAffinity]
 * @param {OpenLogPageOptions['processProofs'] | true | { loadVerifier: () => Promise<unknown> }} [options.processProofs]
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
  prefetch, idlePrefetch, residentTopics, topicAffinity,
  // `true` (built-in host sequence verifier) or `{ loadVerifier }`; loaded on first use.
  processProofs,
} = {}) {
  return serveBrowserOwner({
    async load({ signal, configuration: inlineConfig }) {
      let configuration = /** @type {PageConfiguration} */ (inlineConfig);
      if (!configuration || typeof configuration !== 'object' || !configuration.applicationId) {
        // Transient failures (5xx, network, truncated JSON) reject with a `host_*` code, which
        // `openBrowserOwner` retries with a new Worker; a 404 is final.
        configuration = /** @type {PageConfiguration} */ (await span('worker:configuration-fetch', () => fetchBootJsonOnce(new URL(configUrl, self.location.href), { signal })));
      }
      const cfgWorker = (configuration.worker && typeof configuration.worker === 'object' && !Array.isArray(configuration.worker))
        ? configuration.worker
        : {};
      const effDerive = derive !== undefined ? derive : cfgWorker.derive;
      const effSettlement = settlement !== undefined ? settlement : cfgWorker.settlement;
      const effLocalSandbox = localSandbox !== null ? localSandbox : (cfgWorker.localSandbox ?? null);
      const effOsTools = osTools !== null ? osTools : (cfgWorker.osTools ?? null);
      const effHome = home === true || cfgWorker.home === true;
      const effExtensionsUrl = typeof cfgWorker.extensions === 'string' && cfgWorker.extensions.trim() ? cfgWorker.extensions.trim() : null;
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
          const pageInfo = startPageLookup(async () => {
            const pageLogHref = new URL('_tendril/log/page', base).href;
            const prestarted = documentPageLog ? await documentPageLog(pageLogHref) : null;
            const info = /** @type {import('@tendriller/core/log-page').PageLogInfo} */ (prestarted ?? await fetchPageLog(base, { signal: openSignal }));
            if (prestarted) mark('worker:page-log-from-document');
            if (info && !info.logId && (info.role === 'owner' || info.mayCreate === true)) {
              try { self.postMessage?.({ protocol: TAB_OWNER_PROTOCOL, type: 'status', stage: 'creating-log' }); } catch {}
            }
            return info;
          });
          quickJsWasmPromise ??= span('worker:quickjs-compile', () => compileWasm(quickJsUrl));
          mldsaWasmPromise ??= span('worker:mldsa-compile', () => preloadMLDSA65().catch(() => {}));
          const [store, quickJsWasm, , { QuickJsSandbox }] = await Promise.all([openStore(), quickJsWasmPromise, mldsaWasmPromise, import('@chronolog/peer-session/sandbox')]);
          sqliteHintStore = store;
          // On a warm reopen of a private SQLite page (whose host stays blind to private builtins),
          // start compiling cached `sqlite-cas.wasm` immediately in parallel with `openLogPage`.
          void store.get(SQLITE_HINT_KEY).then(hint => { if (hint) prewarmSqliteIfHinted(); }).catch(() => {});
          try {
            const builtins = workerBuiltins();
            // Each log has one of its own: a session disposes its sandbox when it closes
            const makeSandbox = () => new QuickJsSandbox({ wasmModule: quickJsWasm, builtins });
            const sandbox = makeSandbox();
            // Counted, so `lazy.counters` can tell what this device fetched
            const logFetch = countingFetch((url, init) => fetch(pageRequestUrl(base,url,init?.method), { ...init, cache: /** @type {RequestCache} */ (pageRequestCache(base, url, init?.method)) }));
            const resolvedSettlement = effSettlement === 'os' ? defaultOsSettlement : effSettlement;
            // Chronolog 0.4.0 loads the receipt verifier itself when a run or proof needs it.
            const resolvedProcessProofs = effProcessProofs === true ? {} : (effProcessProofs && 'trustedJetImages' in effProcessProofs ? { trustedJetImages: effProcessProofs.trustedJetImages } : undefined);
            const opened = await span('worker:log-open', () => openLogPage({
              base, pageInfo, prefetch: effPrefetch, idlePrefetch: effIdlePrefetch, residentTopics: effResidentTopics, topicAffinity: effTopicAffinity,
              fetch: logFetch,
              store,
              imports: definition?.imports ?? imports,
              topics: definition?.topics ?? topics,
              ...(groups ? { groups } : {}),
              privateLog: configuration.privateLog !== false, builders, compute,
              ...(resolvedSettlement ? { settlement: resolvedSettlement } : {}),
              sandbox,
              builtins,
              ...(effDerive !== undefined ? { derive: effDerive } : {}),
              runLane: workerRunLane(),
              ...(resolvedProcessProofs ? { processProofs: resolvedProcessProofs } : {}),
              ...(definition ? { definition } : {}),
              // A copy of another page: its data arrives from the source page's tab
              ...(configuration.forkHandoff ? { forkSeed: ({ identity }) => receiveForkSeed({ configuration: /** @type {ForkConfiguration} */ (configuration), identity, signal: openSignal }) } : {}),
              // The peer mesh: links signed and signalled here, connected by the tab (none when
              // the tab has no WebRTC: `rtc: false` in the configuration it hands over)
              peers: configuration.rtc === false ? false : { endpoint: rtcEndpoint },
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
            // referencing the host's shared OS image in the background (0 OS bytes uploaded).
            let provisioned = /** @type {Promise<unknown>} */ (Promise.resolve());
            if (opened.created && configuration.sandbox !== false && !effHome) {
              provisioned = import('./browser-os-setup.mjs')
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
            const page = pageOwnerExtensions(opened.app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, invitesAt: opened.page.invitesAt, inviteSignIn: opened.inviteSignIn, departures: opened.departures, refresh: opened.refreshRoles, home: effHome, signIn: opened.signIn, names: opened.names, store, groups: groups ?? null, upstreams: { sandbox: makeSandbox, builtins } });
            // A page made by "Use this app" (/fork?mode=use): its source starts here, as nothing but a
            // tendril.json over that app. Tried on each open until it is there; the page runs meanwhile
            const upstreamStart = /** @type {{ log?: unknown } | undefined} */ (configuration.upstreamStart);
            if (upstreamStart?.log && opened.app.can('admin')) {
              void provisioned.then(() => /** @type {Record<string, (options: object) => Promise<unknown>>} */ (/** @type {unknown} */ (page.methods))['upstreams.start']({ ...upstreamStart, ...(configuration.config !== undefined ? { config: configuration.config } : {}) }))
                .then((/** @type {any} */ result) => { if (result.started) mark('worker:upstream-started', { commitSha: result.commitSha }); })
                .catch(error => mark('worker:upstream-start-failed', { error: error?.code ?? String(error?.message ?? error) }));
            }
            const local = typeof effLocalSandbox === 'function'
              ? effLocalSandbox({ app: opened.app, names: opened.names })
              : effLocalSandbox === true
                ? lazyLocalSandbox({ app: opened.app, names: opened.names })
                : null;
            const osExt = lazyOsTools(opened.app, effOsTools && typeof effOsTools === 'object' ? effOsTools : null);
            const exportPrivateTopics = local?.exportTopicToApp
              ? async () => {
                  const vfs = await /** @type {Required<PageWorkerExtension>} checked above */ (local).exportTopicToApp(null, 'vfs').catch(() => null);
                  return vfs ? { vfs } : null;
                }
              : null;
            const forks = forkExtensions(opened.app, { configuration: /** @type {ForkConfiguration} */ (configuration), store, exportPrivateTopics }), releases = privateReleaseExtensions(opened.app), branches = branchExtensions(opened.app, { base });
            // Which heavy builtin a fold waits on, for the tab's loading line
            const loading = builtinExtensions(opened.app);
            const { follower } = forks;
            if (follower && opened.app.can('admin')) {
              /** @type {ReturnType<typeof setTimeout> | undefined} */
              let timer;
              let wait = FOLLOW_INTERVAL_MS, stopped = false;
              const follow = async () => {
                const round = await follower.follow().catch(error => { mark('worker:follow-failed', { error: error?.code ?? 'follow_failed' }); return null; });
                wait = round?.imported ? FOLLOW_INTERVAL_MS : Math.min(wait * 2, FOLLOW_IDLE_MS);
                if (!stopped) timer = setTimeout(follow, wait);
              };
              void follow();
              stopFollowing = () => { stopped = true; clearTimeout(timer); };
            }
            // Links the tab holds beside the mesh's own (a call's participants), and the ICE policy
            const rtc = logPeerExtensions(opened.app, { ice: opened.ice, endpoint: configuration.rtc === false ? null : rtcEndpoint });
            // What this device ran and fetched (`lazy.counters`): every page stays lazy, and shows it
            const lazy = lazyCounters(opened.app, { fetch: logFetch });
            // Leases, Verify, attestation, costs, evidence and previews from Chronolog's session (`demand.*`, `previews.*`)
            const demand = demandExtensions(opened.app);
            const methods = { ...page.methods, ...forks.methods, ...releases.methods, ...branches.methods, ...rtc.methods, ...loading.methods, ...lazy.methods, ...demand.methods, ...osExt.methods, ...(local?.methods ?? {}), 'worker.trimIdle': () => { runLane?.trimIdle?.(); return { ok: true }; } };
            const access = { ...page.access, ...forks.access, ...releases.access, ...branches.access, ...rtc.access, ...loading.access, ...lazy.access, ...demand.access, ...osExt.access, ...(local?.access ?? {}), 'worker.trimIdle': /** @type {const} */ ('read') };
            /** @type {(() => unknown)[]} */
            const dynamicClosers = [];
            /** @type {Set<unknown>} */
            const loadedPlugins = new Set();
            const extensionCtx = () => ({ app: opened.app, identity: opened.identity, names: opened.names, base, configuration, sandbox, builtins, warmRunLane: () => workerRunLane().warm?.() });
            const attachRegistered = (/** @type {PageWorkerExtension | null | undefined | void} */ extension) => {
              const registered = /** @type {PageWorkerExtension | null | undefined} */ (extension);
              if (registered?.methods) Object.assign(methods, registered.methods);
              if (registered?.access) Object.assign(access, registered.access);
              if (typeof registered?.close === 'function') dynamicClosers.push(registered.close);
            };
            attachRegistered(lazyMoney({ sandbox, builtins }));
            // Declarative Home extensions (`worker: { home: true }` in tendril.json or `home: true` option)
            /** @type {ReturnType<typeof import('@tendriller/core/log-home').homeExtensions> | null} */
            let home = null;
            if (effHome) {
              const {
                centralAccessRoute, homeExtensions, homeGuardianRoutes, homeInboxRoute,
                homePageRoutes, homeRecoveryBackup, hostKeysRoute, rosterDelegationSource, deviceNote,
              } = await import('@tendriller/core/log-home');
              let zkSeatReady = /** @type {Promise<void> | null} */ (null);
              const ensureZkSeatWasm = () => {
                zkSeatReady ??= (async () => {
                  const href = new URL(/** @type {string} */ (/** @type {unknown} */ (zkSeatWasmUrl)), self.location.href).href;
                  const [bytes, { installZkSeatWasm }] = await Promise.all([
                    fetch(href).then(r => { if (!r.ok) throw new Error(`zk-seat.wasm fetch failed (${r.status})`); return r.arrayBuffer(); }),
                    import('@chronolog/peer-session/zk-seat'),
                  ]);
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
                roster: rosterDelegationSource(base),
                guardians: homeGuardianRoutes(base),
                ensureZkSeatWasm,
                sandbox: makeSandbox,
                ready: opened.background, notes: { list: deviceNote(store, 'tendriller:home-list'), cameBack: deviceNote(store, 'tendriller:home-came-back') },
              }));
            }
            // Public page `worker-extensions.mjs` loading (mirrors encrypted release post-decrypt loading)
            if (!only && effExtensionsUrl && !configuration.privateApp) {
              try {
                const plugin = await import(/* @vite-ignore */ new URL(effExtensionsUrl, self.location.href).href);
                const register = typeof plugin?.default === 'function' ? plugin.default : typeof plugin?.register === 'function' ? plugin.register : null;
                if (register) attachRegistered(await register(extensionCtx()));
              } catch (error) {
                mark('worker:extensions-failed', { url: effExtensionsUrl, error: codeOf(error) ?? String(/** @type {{ message?: unknown } | null | undefined} */ (error)?.message ?? error) });
              }
            }
            // Post-decrypt Worker extension loading for encrypted releases: if the decrypted
            // release contains `worker-extensions.mjs`, load it inside the Worker so keys stay
            // strictly in Worker RAM while custom methods (e.g. `compute.*`) register seamlessly.
            const origPrivateOpen = /** @type {((...args: unknown[]) => Promise<OpenedRelease | null | undefined>) | undefined} */ (/** @type {Record<string, unknown>} */ (methods)['privatePub.open']);
            if (typeof origPrivateOpen === 'function') {
              /** @type {Record<string, Method>} */ (methods)['privatePub.open'] = async (/** @type {unknown[]} */ ...args) => {
                const res = await origPrivateOpen(...args);
                const extName = effExtensionsUrl ? effExtensionsUrl.replace(/^\.\//u, '') : 'worker-extensions.mjs';
                let extEntry = null;
                if (Array.isArray(res?.files)) {
                  extEntry = /** @type {ReleaseFile[]} */ (res.files).find(f => f && typeof f.path === 'string' && f.path.replace(/^\.\//u, '') === extName) ?? null;
                } else if (res?.files && typeof res.files === 'object' && Object.hasOwn(res.files, extName)) {
                  extEntry = /** @type {Record<string, ReleaseFile | Uint8Array>} */ (res.files)[extName];
                }
                // A release opens with its small files only: a larger extension is read on demand
                const large = extEntry ? null : res?.lazy?.find(f => f.path.replace(/^\.\//u, '') === extName);
                if (res && large && !loadedPlugins.has(res.treeRoot ?? extName)) extEntry = await methods['privatePub.readFile']({ .../** @type {object | undefined} */ (args[0]), path: large.path });
                if (res && extEntry && !loadedPlugins.has(res.treeRoot ?? extName)) {
                  loadedPlugins.add(res.treeRoot ?? extName);
                  const bytes = extEntry instanceof Uint8Array ? extEntry : extEntry.bytes instanceof Uint8Array ? extEntry.bytes : null;
                  if (bytes) {
                    const url = URL.createObjectURL(new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)], { type: 'text/javascript; charset=utf-8' }));
                    try {
                      const plugin = await import(/* @vite-ignore */ url);
                      const register = typeof plugin?.default === 'function' ? plugin.default : typeof plugin?.register === 'function' ? plugin.register : null;
                      if (register) attachRegistered(await register(extensionCtx()));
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
              subscribe: (/** @type {(message: unknown) => void} */ emit) => { const stopPage = page.subscribe(emit), stopRtc = rtc.subscribe(emit), stopLoading = loading.subscribe(emit), stopHome = home?.subscribe(emit); return () => { stopPage(); stopRtc(); stopLoading(); stopHome?.(); }; },
            };
            // A template's own owner methods (when passed directly to servePageWorker)
            if (extra) attachRegistered(await extra(extensionCtx()));
            const alone = only ? await only(extensionCtx(), methods) : null;
            if (alone) {
              dynamicClosers.push(alone.close);
              // Whoever was invited has the invitation in the address, which only the tab sees. All it does is let this device in
              alone.methods['admission.redeem'] = async (/** @type {string} */ invitation) => { await methods['admission.redeem'](invitation); };
            }
            return {
              session: opened.app,
              ...(alone ? { access: /** @type {const} */ ('read'), extensions: { methods: alone.methods, access: Object.fromEntries(Object.keys(alone.methods).map(name => [name, /** @type {const} */ ('read')])), subscribe: alone.subscribe } }
                : { extensions: owned }),
              onWake() { void opened.app.sync().catch(() => {}); if (follower && opened.app.can('admin')) void follower.follow().catch(() => {}); },
              async close() {
                stopPrewarm(); stopRoles(); stopFollowing(); loading.close(); runLane?.trimIdle?.();
                for (const fn of dynamicClosers) await Promise.resolve().then(fn).catch(() => {});
                await Promise.resolve(page.close?.()).catch(() => {}); await /** @type {Promise<unknown> | undefined} */ (local?.close?.())?.catch(() => {}); rtc.close(); await follower?.close().catch(() => {}); store.close?.();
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
