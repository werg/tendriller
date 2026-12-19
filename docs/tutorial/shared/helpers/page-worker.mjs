// Shared browser Worker composition helper for Tendriller pages.
// Uses WebAssembly.compileStreaming (or the modules the document compiled for a Worker it
// started early), an eager QuickJS compile at Worker start, heavy builtins loaded on demand
// (SQLite-CAS and the machine bridge, through one BuiltinRuntime per Worker), inline boot
// configuration (zero configuration.json round-trip when provided), the profile's IndexedDB store
// shared by its tabs, and the page's log service (`/_tendril/log/*`) for every read and write it syncs.
import quickJsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { createBrowserWasiRunLane, isReducerWorkerScope } from '@chronolog/peer-session/worker';
import {
  IndexedDbBytesStore,
  QuickJsSandbox,
  createBuiltinRuntime,
  fetchWasmModule,
  machineProvider,
  perfCounters,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { serveBrowserOwner } from '@tendriller/core/worker-owner';
import { deviceLogIdentity, fetchPageLog, openLogPage, watchAccountRoles } from '@tendriller/core/log-page';
import { forkExtensions, receiveForkSeed } from '@tendriller/core/log-forks';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions } from '@tendriller/core/publication';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { builtinExtensions } from '@tendriller/core/log-builtins';
import { logPeerExtensions } from '@tendriller/core/log-peers';
import { mark, span } from '@tendriller/core/timeline';
import { browserProfileId } from './browser-profile.mjs';
import { pageApiBase } from './page-api.mjs';
import { countingFetch, lazyCounters } from './lazy-counters.mjs';
import { demandExtensions } from './demand-worker.mjs';
import { savesData } from './demand.mjs';
import { fetchBootJsonOnce, fetchBootResponse, startPageLookup, pageRequestUrl, pageRequestCache } from './boot-fetch.mjs';

// A Worker the page runtime started from the document (runtime/src/prestart.ts) gets the WASM
// compiled there, from the document's preloaded responses: first `wasm-plan` (the URLs it will
// send), then one `wasm` message per URL with its module (null when the document failed).
const PRESTART_NAME = 'tendriller-prestart', PRESTART_PROTOCOL = 'tendriller/prestart';
/** How often an open copy that follows its parent takes the parent's later commands. */
const FOLLOW_INTERVAL_MS = 60_000;
const documentWasm = (() => {
  if (self.name !== PRESTART_NAME) return null;
  const modules = new Map();
  const slot = href => {
    let entry = modules.get(href);
    if (!entry) { let resolve; const promise = new Promise(done => { resolve = done; }); modules.set(href, entry = { promise, resolve }); }
    return entry;
  };
  let planned;
  const plan = new Promise(resolve => { planned = resolve; });
  self.addEventListener('message', ({ data }) => {
    // The plan is the first message; any other first message means there is none.
    if (data?.protocol !== PRESTART_PROTOCOL) { planned(new Set()); return; }
    if (data.type === 'wasm-plan') planned(new Set(Array.isArray(data.urls) ? data.urls : []));
    else if (data.type === 'wasm' && typeof data.url === 'string') slot(data.url).resolve(data.module instanceof WebAssembly.Module ? data.module : null);
  });
  return async href => (await plan).has(href) ? slot(href).promise : null;
})();

const downloadWasm = async href => {
  // A 5xx or a dropped connection is a transient owner failure: the tab opens a new Worker on backoff.
  const response = await fetchBootResponse(href);
  try {
    // Streaming needs the exact media type (the host serves every published .wasm with it).
    if (typeof WebAssembly.compileStreaming === 'function' && /^application\/wasm\b/iu.test(response.headers.get('Content-Type') ?? '')) {
      return await WebAssembly.compileStreaming(response);
    }
    return await WebAssembly.compile(await response.arrayBuffer());
  } catch (cause) {
    // A truncated download does not compile; that is a transient host failure too.
    throw Object.assign(Error(`WASM ${href} arrived incomplete`), { code: 'host_unavailable', transient: true, cause });
  }
};

const compileWasm = async url => {
  const href = new URL(url, self.location.href).href;
  const compiled = await documentWasm?.(href);
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  return downloadWasm(href);
};

// This same script also runs as the session's reducer workers (nested Workers that run reducer
// calls, so a long call never stalls sync, storage or signing). Those get the compiled modules
// from the session and compile nothing themselves.
const REDUCER_WORKER = isReducerWorkerScope(self);
// Only eager-compile QuickJS WASM inside a Worker scope (never when `@tendriller/kit`
// re-exports `servePageWorker` on the main Window thread).
const IN_WORKER_SCOPE = typeof self !== 'undefined' && typeof document === 'undefined';
let quickJsWasmPromise = (REDUCER_WORKER || !IN_WORKER_SCOPE) ? null : span('worker:quickjs-compile', () => compileWasm(quickJsWasmUrl));

/**
 * The SQLite-CAS module, when a program first needs it or a hint asks: the module the document
 * compiled for this Worker if supplied by an earlier host, else fetched
 * here with byte progress (the tab shows it while a fold waits on it).
 */
async function loadSqliteWasm(context) {
  const href = new URL(sqliteWasmUrl, self.location.href).href;
  const compiled = await documentWasm?.(href);
  if (compiled) { mark('worker:wasm-from-document', { url: href }); return compiled; }
  return span('worker:sqlite-fetch', () => fetchWasmModule(href, context));
}

/**
 * The Worker's heavy builtins, shared by every session it opens: SQLite-CAS and the machine bridge
 * load the first time a program needs them (or a hint asks), so every page can run SQL once a
 * binding needs it (the `source` topic binds on the first push) without opting in.
 */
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
let runLane = null;
const workerRunLane = () => (runLane ??= createBrowserWasiRunLane());

/**
 * Start the page's dedicated browser owner Worker: it opens the page's log application session
 * (`openLogPage`) over the profile's IndexedDB store and serves it to the tab. SQL and machine
 * programs load their builtins when they first run; the tab shows that while a fold waits on one.
 * A page with machines passes `derive: 'submitters'`: the tab runs the commands it submits and
 * signs their results, and takes the results others signed for theirs. `settlement` sets the
 * windows of a log this tab creates, or is a function of the page info that returns the app's own
 * policy (a Chronolog OS page passes `osSettlement`; `openLogPage`, docs/TIME_AND_FINALITY.md).
 */
export function servePageWorker({
  definition,
  imports,
  topics,
  groups,
  observations,
  extensions: extra = null,
  configUrl = './configuration.json',
  derive = undefined, builders, compute, settlement,
  localSandbox = null,
  prefetch, idlePrefetch, residentTopics, topicAffinity,
  // `{ loadVerifier }` to check process proofs (`@chronolog/wasm-os/zk-verifier`); loaded on first use.
  processProofs,
} = {}) {
  return serveBrowserOwner({
    async load({ signal, configuration: inlineConfig }) {
      let configuration = inlineConfig;
      if (!configuration || typeof configuration !== 'object' || !configuration.applicationId) {
        // Transient failures (5xx, network, truncated JSON) reject with a `host_*` code, which
        // `openBrowserOwner` retries with a new Worker; a 404 is final.
        configuration = await span('worker:configuration-fetch', () => fetchBootJsonOnce(new URL(configUrl, self.location.href), { signal }));
      }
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
            const info = await fetchPageLog(base, { signal: openSignal });
            if (info && !info.logId && (info.role === 'owner' || info.mayCreate === true)) {
              try { self.postMessage?.({ protocol: 'tendriller/tab-owner', type: 'status', stage: 'creating-log' }); } catch {}
            }
            return info;
          });
          const store = await openStore();
          try {
            quickJsWasmPromise ??= span('worker:quickjs-compile', () => compileWasm(quickJsWasmUrl));
            const builtins = workerBuiltins();
            const sandbox = new QuickJsSandbox({ wasmModule: await quickJsWasmPromise, builtins });
            // Counted, so `lazy.counters` can tell what this device fetched
            const logFetch = countingFetch((url, init) => fetch(pageRequestUrl(base,url,init?.method), { ...init, cache: pageRequestCache(base, url, init?.method) }));
            const opened = await span('worker:log-open', () => openLogPage({
              base, pageInfo, prefetch, idlePrefetch, residentTopics, topicAffinity,
              fetch: logFetch,
              store,
              imports: definition?.imports ?? imports,
              topics: definition?.topics ?? topics,
              ...(groups ? { groups } : {}),
              privateLog: configuration.privateLog !== false, builders, compute,
              ...(settlement ? { settlement } : {}),
              sandbox,
              builtins,
              ...(derive !== undefined ? { derive } : {}),
              runLane: workerRunLane(),
              ...(processProofs ? { processProofs } : {}),
              ...(definition ? { definition } : {}),
              // A copy of another page: its data arrives from the source page's tab
              ...(configuration.forkHandoff ? { forkSeed: ({ identity }) => receiveForkSeed({ configuration, identity, signal: openSignal }) } : {}),
              // The peer mesh: links signed and signalled here, connected by the tab (none when
              // the tab has no WebRTC: `rtc: false` in the configuration it hands over)
              peers: configuration.rtc === false ? false : { endpoint: rtcEndpoint },
              signal: openSignal,
            }));
            mark('worker:log-opened', { created: opened.created, joined: opened.joined });
            // Chronolog's boot work so far (QuickJS calls, SQLite, CBOR, hashing), which the
            // performance gate holds to budgets
            mark('worker:perf-counters', perfCounters());
            // The owner's device gives newly granted agents their role (and an agent that
            // prepared the page, the owner's account its own)
            const stopRoles = watchAccountRoles(opened.app, opened.refreshRoles, { onError: error => mark('worker:roles-failed', { error: error?.code ?? 'roles_failed' }) });
            // A copy that follows its parent takes the parent's later commands while it is open
            let stopFollowing = () => {};
            // The pinned sequence verifier, from the page's own host when a proof first needs it (the
              // session checks its hash: the host can withhold it, never substitute it)
              const verifier = async () => new Uint8Array(await (await fetch(new URL('_tendril/sequence-verifier.wasm', pageApiBase(configuration)))).arrayBuffer());
              const page = pageOwnerExtensions(opened.app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, signIn: opened.signIn, names: opened.names, observations: observations ?? null, store, verifier });
            const local = typeof localSandbox === 'function' ? localSandbox({ app: opened.app, names: opened.names }) : null;
            const exportPrivateTopics = local?.exportTopicToApp
              ? async () => {
                  const vfs = await local.exportTopicToApp(null, 'vfs').catch(() => null);
                  return vfs ? { vfs } : null;
                }
              : null;
            const forks = forkExtensions(opened.app, { configuration, store, exportPrivateTopics }), releases = privateReleaseExtensions(opened.app), branches = branchExtensions(opened.app, { base });
            // Which heavy builtin a fold waits on, for the tab's loading line
            const loading = builtinExtensions(opened.app);
            if (forks.follower && opened.app.can('admin')) {
              const follow = () => void forks.follower.follow().catch(error => mark('worker:follow-failed', { error: error?.code ?? 'follow_failed' }));
              follow();
              const timer = setInterval(follow, FOLLOW_INTERVAL_MS);
              stopFollowing = () => clearInterval(timer);
            }
            // Links the tab holds beside the mesh's own (a call's participants), and the ICE policy
            const rtc = logPeerExtensions(opened.app, { ice: opened.ice, endpoint: configuration.rtc === false ? null : rtcEndpoint });
            // What this device ran and fetched (`lazy.counters`): every page stays lazy, and shows it
            const lazy = lazyCounters(opened.app, { fetch: logFetch });
            // Leases, Verify, attestation, costs, evidence and previews from Chronolog's session (`demand.*`, `previews.*`)
            const demand = demandExtensions(opened.app);
            const owned = { methods: { ...page.methods, ...forks.methods, ...releases.methods, ...branches.methods, ...rtc.methods, ...loading.methods, ...lazy.methods, ...demand.methods, ...(local?.methods ?? {}), 'worker.trimIdle': () => { runLane?.trimIdle?.(); return { ok: true }; } }, access: { ...page.access, ...forks.access, ...releases.access, ...branches.access, ...rtc.access, ...loading.access, ...lazy.access, ...demand.access, ...(local?.access ?? {}), 'worker.trimIdle': 'read' },
              subscribe: emit => { const stopPage = page.subscribe(emit), stopRtc = rtc.subscribe(emit), stopLoading = loading.subscribe(emit); return () => { stopPage(); stopRtc(); stopLoading(); }; } };
            // A template's own owner methods (Home's recovery), beside the page's
            const more = extra ? extra({ app: opened.app, identity: opened.identity, names: opened.names, base: pageApiBase(configuration), configuration, sandbox, builtins, warmRunLane: () => workerRunLane().warm?.() }) : null;
            return {
              session: opened.app,
              extensions: more ? { ...owned, methods: { ...owned.methods, ...more.methods }, access: { ...owned.access, ...more.access } } : owned,
              onWake() { void opened.app.sync().catch(() => {}); if (forks.follower && opened.app.can('admin')) void forks.follower.follow().catch(() => {}); },
              async close() { stopRoles(); stopFollowing(); loading.close(); runLane?.trimIdle?.(); await page.close?.().catch(() => {}); await local?.close?.().catch(() => {}); rtc.close(); await forks.follower?.close().catch(() => {}); store.close?.(); },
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
