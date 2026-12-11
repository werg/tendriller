// Shared browser Worker composition helper for Tendriller pages.
// Uses WebAssembly.compileStreaming (or the modules the document compiled for a Worker it
// started early), an eager QuickJS compile at Worker start, heavy builtins loaded on demand
// (SQLite-CAS and the machine bridge, through one BuiltinRuntime per Worker), inline boot
// configuration (zero configuration.json round-trip when provided), the profile's IndexedDB store
// shared by its tabs, and the page's log service (`/_tendril/log/*`) for every read and write it syncs.
import quickJsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { isReducerWorkerScope } from '@chronolog/peer-session/worker';
import {
  IndexedDbBytesStore,
  LogApplicationSession,
  MemoryBytesStore,
  QuickJsSandbox,
  createBuiltinRuntime,
  createLog,
  fetchWasmModule,
  machineProvider,
  openLogServiceHost,
  perfCounters,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { serveBrowserOwner } from '@tendriller/core/worker-owner';
import { deviceLogIdentity, openLogPage, watchAccountRoles } from '@tendriller/core/log-page';
import { forkExtensions } from '@tendriller/core/log-forks';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions } from '@tendriller/core/publication';
import { receiveForkSeed } from '@tendriller/core/browser-forks';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { builtinExtensions } from '@tendriller/core/log-builtins';
import { createLogPeerLinks, logPeerExtensions } from '@tendriller/core/log-peers';
import { mark, span } from '@tendriller/core/timeline';
import { browserProfileId } from './browser-profile.mjs';
import { pageApiBase } from './page-api.mjs';
import { fetchBootJsonOnce, fetchBootResponse } from './boot-fetch.mjs';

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
 * compiled for this Worker (the host preloads it for a page whose programs use SQL), else fetched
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
}));

const CAS_REF_RE = /^cas:sha256-([0-9a-f]{64})$/u;
const HEX_HASH_RE = /^[0-9a-f]{64}$/u;

function collectCasHashes(value, out = new Set()) {
  if (typeof value === 'string') {
    const match = CAS_REF_RE.exec(value);
    if (match) out.add(match[1]);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectCasHashes(item, out);
    return out;
  }
  for (const v of Object.values(value)) collectCasHashes(v, out);
  return out;
}

/**
 * Private, ephemeral in-memory Chronolog sandbox forked from a domain's live bindings and state.
 * Gives any visitor (including unsigned-out readers on a public page) full local execution of
 * Wasm OS / proc-tree / VFS reducers with zero writes to the shared log or host.
 */
function localSandboxExtensions({ app, identity, sandbox, builtins }) {
  const sandboxes = new Map();
  const prefetch = async value => {
    const hashes = collectCasHashes(value);
    if (hashes.size > 0) await app.session.fetchContent([...hashes]);
  };
  const openDomain = async domain => {
    const regs = app.session.authority?.latest()?.registers;
    const bindings = [...(regs?.bindings?.values() ?? [])].filter(b => b.domain === domain);
    const domainSpec = app.genesis.domains.find(d => d.domain === domain);
    const topics = [...new Set([...(domainSpec?.topics ?? []), ...bindings.map(b => b.topic)])];
    if (topics.length === 0) throw new Error(`LOCAL_SANDBOX_UNKNOWN_DOMAIN:${domain}`);
    const hashes = new Set();
    for (const b of bindings) {
      if (typeof b.module === 'string' && HEX_HASH_RE.test(b.module)) hashes.add(b.module);
      for (const h of Object.values(b.imports ?? {})) {
        if (typeof h === 'string' && HEX_HASH_RE.test(h)) hashes.add(h);
      }
      collectCasHashes(b.config, hashes);
      const state = app.topic(b.topic);
      collectCasHashes(state === undefined ? b.initialState : state, hashes);
    }
    if (hashes.size > 0) await app.session.fetchContent([...hashes]);
    const localHost = openLogServiceHost({ identity, store: new MemoryBytesStore() });
    const genesis = await createLog(localHost, {
      creator: identity,
      domains: [{ domain, label: 'public', isDefaultDomain: true, topics, order: 'authored' }],
    });
    const localApp = await LogApplicationSession.open({
      host: localHost,
      genesis,
      identity,
      store: new MemoryBytesStore(),
      cas: app.cas,
      builtins,
      sandbox,
      derive: { policy: { mode: 'execute' }, attest: false },
      syncIntervalMs: 0,
    });
    await localApp.sync();
    for (const b of bindings) {
      const state = app.topic(b.topic);
      const res = await localApp.session.bindTopic({
        domain,
        topic: b.topic,
        module: b.module,
        exportName: b.exportName,
        imports: b.imports,
        builtins: b.builtins,
        initialState: state === undefined ? b.initialState : structuredClone(state),
        ...(b.config !== undefined ? { config: b.config } : {}),
      });
      if (!res.ok) {
        await localApp.close().catch(() => {});
        throw new Error(`LOCAL_SANDBOX_BIND_FAILED:${b.topic}:${res.code}`);
      }
    }
    await localApp.sync();
    const branch = await localApp.branch({ domain, follow: false });
    return { localApp, branch };
  };
  const get = domain => {
    let promise = sandboxes.get(domain);
    if (!promise) {
      promise = openDomain(domain).catch(err => {
        sandboxes.delete(domain);
        throw err;
      });
      sandboxes.set(domain, promise);
    }
    return promise;
  };
  const closeDomain = async domain => {
    const prev = sandboxes.get(domain);
    sandboxes.delete(domain);
    if (!prev) return;
    const opened = await prev.catch(() => null);
    await opened?.branch?.close?.().catch(() => {});
    await opened?.localApp?.close?.().catch(() => {});
  };
  return {
    methods: {
      'sandbox.submit': async ({ domain = 'os', updates = [], authorTimeMs, assumes } = {}) => {
        await prefetch(updates);
        const { branch } = await get(domain);
        const res = await branch.submit({
          updates,
          ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
          ...(assumes !== undefined ? { assumes } : {}),
        });
        return { factId: res.factId, accepted: res.accepted, outcomes: res.outcomes, states: res.states };
      },
      'sandbox.query': async ({ domain = 'os', topic, input } = {}) => {
        const { branch } = await get(domain);
        return branch.query(topic, input);
      },
      'sandbox.state': async ({ domain = 'os', topic } = {}) => {
        const { branch } = await get(domain);
        return branch.topicState(topic);
      },
      'sandbox.reset': async ({ domain = 'os' } = {}) => {
        await closeDomain(domain);
        return { ok: true };
      },
    },
    access: {
      'sandbox.submit': 'read',
      'sandbox.query': 'read',
      'sandbox.state': 'read',
      'sandbox.reset': 'read',
    },
    async close() {
      await Promise.all([...sandboxes.keys()].map(closeDomain));
    },
  };
}

/**
 * Start the page's dedicated browser owner Worker: it opens the page's log application session
 * (`openLogPage`) over the profile's IndexedDB store and serves it to the tab. SQL and machine
 * programs load their builtins when they first run; the tab shows that while a fold waits on one.
 * A page with machines passes `derive: 'submitters'`: the tab runs the commands it submits and
 * signs their results, and takes the results others signed for theirs.
 */
export function servePageWorker({
  definition,
  imports,
  topics,
  groups,
  extensions: extra = null,
  configUrl = './configuration.json',
  derive = undefined, builders, compute,
  localSandbox = false,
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
        async openSession({ signal: openSignal, connectLogPeer }) {
          const store = await openStore();
          try {
            quickJsWasmPromise ??= span('worker:quickjs-compile', () => compileWasm(quickJsWasmUrl));
            const builtins = workerBuiltins();
            const sandbox = new QuickJsSandbox({ wasmModule: await quickJsWasmPromise, builtins });
            const opened = await span('worker:log-open', () => openLogPage({
              base: pageApiBase(configuration),
              store,
              imports: definition?.imports ?? imports,
              topics: definition?.topics ?? topics,
              ...(groups ? { groups } : {}),
              privateLog: configuration.privateLog !== false, builders, compute,
              sandbox,
              builtins,
              ...(derive !== undefined ? { derive } : {}),
              ...(definition ? { definition } : {}),
              // A copy of another page: its data arrives from the source page's tab
              ...(configuration.forkHandoff ? { forkSeed: ({ identity }) => receiveForkSeed({ configuration, identity, signal: openSignal }) } : {}),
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
            const page = pageOwnerExtensions(opened.app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, signIn: opened.signIn, names: opened.names });
            const forks = forkExtensions(opened.app, { configuration, store }), releases = privateReleaseExtensions(opened.app), branches = branchExtensions(opened.app);
            // Which heavy builtin a fold waits on, for the tab's loading line
            const loading = builtinExtensions(opened.app);
            if (forks.follower && opened.app.can('admin')) {
              const follow = () => void forks.follower.follow().catch(error => mark('worker:follow-failed', { error: error?.code ?? 'follow_failed' }));
              follow();
              const timer = setInterval(follow, FOLLOW_INTERVAL_MS);
              stopFollowing = () => clearInterval(timer);
            }
            // Direct links to other members (a call's media): signed and signalled here, connected by the tab
            const peers = createLogPeerLinks(opened.app, { open: (peer, options) => connectLogPeer(opened.app, { peer, ...options }) });
            const rtc = logPeerExtensions(peers);
            const local = localSandbox ? localSandboxExtensions({ app: opened.app, identity: opened.identity, sandbox, builtins }) : null;
            const owned = { methods: { ...page.methods, ...forks.methods, ...releases.methods, ...branches.methods, ...rtc.methods, ...loading.methods, ...(local?.methods ?? {}) }, access: { ...page.access, ...forks.access, ...releases.access, ...branches.access, ...rtc.access, ...loading.access, ...(local?.access ?? {}) },
              subscribe: emit => { const stopPage = page.subscribe(emit), stopRtc = rtc.subscribe(emit), stopLoading = loading.subscribe(emit); return () => { stopPage(); stopRtc(); stopLoading(); }; } };
            // A template's own owner methods (Home's recovery), beside the page's
            const more = extra ? extra({ app: opened.app, identity: opened.identity, base: pageApiBase(configuration), configuration, sandbox, builtins }) : null;
            return {
              session: opened.app,
              extensions: more ? { ...owned, methods: { ...owned.methods, ...more.methods }, access: { ...owned.access, ...more.access } } : owned,
              onWake() { void opened.app.sync().catch(() => {}); if (forks.follower && opened.app.can('admin')) void forks.follower.follow().catch(() => {}); },
              async close() { stopRoles(); stopFollowing(); loading.close(); await local?.close?.().catch(() => {}); await peers.close(); await forks.follower?.close().catch(() => {}); store.close?.(); },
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
