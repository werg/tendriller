// Shared browser Worker composition helper for Tendriller pages.
// Uses WebAssembly.compileStreaming (or the modules the document compiled for a Worker it
// started early), eager QuickJS and SQLite compiles at Worker start, inline boot configuration
// (zero configuration.json round-trip when provided), lock-free multi-tab IndexedDB,
// and per-tab networking: every tab is its own connection (docs/MULTI_TAB.md).
import quickJsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { createApplicationSession, privatePublicationsTopic } from '@chronolog/peer-session';
import { createBrowserReducerHost, isReducerWorkerScope, openBrowserDevice } from '@chronolog/peer-session/worker';
import { createCasMirrorClient } from '@chronolog/peer-session/mirror';
import { serveBrowserOwner } from '@tendriller/core/worker-owner';
import { participateApplication } from '@tendriller/core/participation';
import { composeOwnerExtensions, trackHistory } from '@tendriller/core/admission';
import { initializePageFork } from '@tendriller/core/branches';
import { browserBranchExtensions } from '@tendriller/core/browser-branches';
import { decryptPrivateBlob, openEncryptedRelease } from '@tendriller/core/private-publication';
import { recoverPublicationAsset, releaseBlobRefs } from '@tendriller/core/publication-blobs';
import { mark, span } from '@tendriller/core/timeline';
import { browserProfileId } from './browser-profile.mjs';
import { admitBrowserSession, bootstrapBrowser, finalizeFirstBrowserGenesis, pageApiBase } from './browser-bootstrap.mjs';
import { hostedMcpExtensions } from './hosted-mcp.mjs';
import { fetchBootJsonOnce, fetchBootResponse } from './boot-fetch.mjs';

// A Worker the page runtime started from the document (runtime/src/prestart.ts) gets the WASM
// compiled there, from the document's preloaded responses: first `wasm-plan` (the URLs it will
// send), then one `wasm` message per URL with its module (null when the document failed).
const PRESTART_NAME = 'tendriller-prestart', PRESTART_PROTOCOL = 'tendriller/prestart';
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
// Nested dedicated Workers exist in every current browser; without them reducers run in this Worker.
const nestedWorkers = typeof Worker === 'function';
/** How long after its session opens the page Worker starts its reducer workers (past the first render). */
const REDUCER_WORKERS_AFTER_OPEN_MS = 1_500;

/**
 * Chronolog's boot work so far (`perfCounters()`: QuickJS calls, SQLite, CBOR, hashing, with
 * `.ms` totals) as one `worker:perf-counters` mark, recorded once the session is ready for the
 * tab. The counters come from the vendored `@chronolog/peer-session` when it exports them
 * (96d8dd06 does); without the export there is no mark.
 */
async function markPerfCounters() {
  try {
    const { perfCounters } = await import('@chronolog/peer-session');
    if (typeof perfCounters === 'function') mark('worker:perf-counters', perfCounters());
  } catch { /* Diagnostics only. */ }
}

/**
 * Start the page's dedicated Chronolog browser owner Worker.
 * Pass `sqliteWasmUrl` (imported from `@chronolog/peer-session/sqlite-cas.wasm`) when the
 * page uses `chronolog/sql` or `chronolog:sqlite`.
 */
export function servePageWorker({
  definition,
  imports,
  topics,
  sqliteWasmUrl = null,
  configUrl = './configuration.json',
  extraExtensions,
} = {}) {
  let sqliteWasmPromise = null;
  const sqliteWasmLoader = sqliteWasmUrl
    ? () => (sqliteWasmPromise ??= span('worker:sqlite-compile', () => compileWasm(sqliteWasmUrl)))
    : undefined;
  // A page that passes the SQLite module uses it while its session opens (reducers open their
  // database during the first replay). Fetch and compile it alongside genesis instead of then.
  if (!REDUCER_WORKER) sqliteWasmLoader?.().catch(() => { sqliteWasmPromise = null; });

  return serveBrowserOwner({
    async load({ signal, configuration: inlineConfig }) {
      let configuration = inlineConfig;
      if (!configuration || typeof configuration !== 'object' || !configuration.applicationId) {
        // Transient failures (5xx, network, truncated JSON) reject with a `host_*` code, which
        // `openBrowserOwner` retries with a new Worker; a 404 is final.
        configuration = await span('worker:configuration-fetch', () => fetchBootJsonOnce(new URL(configUrl, self.location.href), { signal }));
      }
      const profileId = browserProfileId(configuration.applicationId);
      return {
        profileId,
        async createIdentity() {
          const device = await openBrowserDevice({ name: profileId, create: true });
          try { return device.identity.publicKey; } finally { await device.close(); }
        },
        async openSession({ signal: openSignal, openDirectConnection }) {
          const device = await span('worker:device-open', () => openBrowserDevice({ name: profileId, create: true }));
          // Reducer calls run on nested Workers once those listen; until then (and while booting)
          // in this Worker. They start after the session is open, so their module loads never
          // compete with the page's first wave.
          const reducerHost = nestedWorkers ? createBrowserReducerHost({ deferStart: true }) : null;
          let session, participation, admission, history;
          try {
            const [opened, wasmModule] = await Promise.all([
              span('worker:genesis', () => bootstrapBrowser({ configuration, device, imports, topics, signal: openSignal })),
              (quickJsWasmPromise ??= span('worker:quickjs-compile', () => compileWasm(quickJsWasmUrl))),
            ]);
            mark('worker:genesis-opened', { from: opened.created ? 'created' : opened.fromCache ? 'cache' : 'host',
              ops: opened.publicOps.length, cas: opened.casNodes.length, controlRevision: Boolean(opened.controlRevision) });
            const epochKeys = opened.epoch0Key ? new Map([[0, opened.epoch0Key]]) : undefined;
            const mirrorBase = new URL('_tendril', pageApiBase(configuration)).href.replace(/\/+$/u, '');
            session = await span('worker:session-create', () => createApplicationSession({
              device,
              applicationId: configuration.applicationId,
              genesis: opened.genesisBytes,
              casNodes: opened.casNodes,
              casMirrors: [mirrorBase],
              wasmModule,
              ...(sqliteWasmLoader ? { sqliteWasmLoader } : {}),
              ...(reducerHost ? { reducerHost } : {}),
              ...(epochKeys ? { epochKeys } : {}),
              ...(definition ? { definition } : {}),
            }));
            if (reducerHost) session.signal.addEventListener('abort', () => { void reducerHost.close(); }, { once: true });
            mark('worker:materialized-cache', { hits: session.materializedCacheHits ?? null });
            if (opened.forkPending) {
              await session.initializeBranchKeys(opened.groupEpochKeys, { operationId: `fork-key-${opened.originHash}` });
              // Both the exact origin and private data are durable locally
              // before the target host receives only public bootstrap records.
              if (opened.seededVersion?.files?.length && !Object.values(session.topic('$publications')?.branches ?? {}).some(branch => branch?.current)) {
                const publication = await session.publishRelease({ entry: opened.seededVersion.entry || 'index.html',
                  files: opened.seededVersion.files, operationId: `fork-publication-${opened.originHash}` });
                const outcome = await publication.materialized();
                if (outcome.outcome !== 'accepted') throw Object.assign(Error('The fork’s copied page publication was rejected.'), { code: outcome.rejectionCode ?? 'PAGE_FORK_PUBLICATION_REJECTED' });
              }
              const facts = await session.exportFacts();
              await initializePageFork({ store: device.store, peers: opened.peers, applicationId: configuration.applicationId,
                prepared: opened, publicOps: facts.publicOps, casNodes: facts.casNodes, wasmModule, signal: openSignal });
            }
            // A never-opened device starts from the host's member-sealed control bundle instead of
            // replaying the control log; the merge below then folds only the ops newer than it.
            if (opened.controlSnapshot && session.wantsControlSnapshot?.()) {
              const adopted = await span('worker:control-snapshot', () => session.importControlSnapshot(opened.controlSnapshot).catch(() => false),
                { bytes: opened.controlSnapshot.byteLength });
              mark('worker:control-snapshot-adopted', { adopted, state: session.controlSnapshot ?? null });
            }
            if (opened.publicOps.length > 0 || (opened.checkpoints?.length ?? 0) > 0) {
              await span('worker:merge-genesis-facts', () => session.mergeFacts({
                publicOps: opened.publicOps,
                encryptedEnvelopes: [],
                casNodes: opened.casNodes,
                retentions: [],
                evidence: opened.checkpoints ?? [],
              }), { ops: opened.publicOps.length });
            }
            await finalizeFirstBrowserGenesis({ session, opened });
            admission = admitBrowserSession(session, {
              peers: opened.peers,
              wrapKey: opened.wrapKey,
              ...(opened.controlRevision ? { initialControlRevision: opened.controlRevision } : {}),
              enrollment: opened.enrollment,
            });
            participation = participateApplication(session, {
              peers: opened.peers,
              openDirectConnection,
              onNotification: notification => admission.notify(notification),
              snapshotPrefetch: opened.snapshotPrefetch,
              // What the host's control bundle covers, when this boot read the host's bootstrap.
              ...(opened.fromCache ? {} : { controlSnapshotOps: opened.controlSnapshotOps ?? 0 }),
            });
            Object.defineProperty(session, 'participation', { value: participation });
            // `status.extensions.history` for the tab (published by serveBrowserOwner): awaiting-admission, catching-up, current or unknown.
            history = trackHistory(session, { admission, peers: opened.peers });
            void markPerfCounters();
            const pubRecoveryExtension = Object.freeze({
              async call(name, args) {
                if (name !== 'publication.recoverAsset') throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' });
                const [req] = args ?? [];
                // Recovery is keyed only by a content hash the caller already took from
                // a retained manifest; a path alone never selects peer-supplied bytes.
                const sha256 = typeof req?.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(req.sha256) ? req.sha256 : null;
                if (!sha256) return null;
                // Every branch's retained releases (`$publications` stores each release under its branch).
                const versions = Object.values(session.topic?.('$publications')?.branches ?? {})
                  .flatMap(branch => [branch?.current, ...(Array.isArray(branch?.history) ? branch.history : [])]).filter(Boolean);
                // Peers address a file by its CAS blob ref in the release treeRoot (the host's
                // CAS mirror serves the tree node), never by the SHA-256 alone.
                const release = versions.find(ver => (ver.files ?? []).some(f => f.hash === sha256));
                const target = release?.files.find(f => f.hash === sha256);
                if (!target) return null;
                const blobs = await releaseBlobRefs(session, release, { mirror: createCasMirrorClient(new URL('_tendril/', pageApiBase(configuration)).href) });
                const found = await recoverPublicationAsset(session, target, { cache: true, blob: blobs.get(target.path) });
                return found ? { bytes: found.bytes, type: target.type || 'application/octet-stream', source: found.source } : null;
              },
            });
            const fetchOpaqueBlob = async (cipherHash, baseOverride) => {
              const storeKey = `tendriller/private-blobs/${cipherHash}`;
              try {
                const cached = await device.store.get(storeKey);
                if (cached instanceof Uint8Array && cached.byteLength > 0) return cached;
              } catch { /* proceed to network */ }
              const rootHref = typeof baseOverride === 'string' && baseOverride ? baseOverride : pageApiBase(configuration);
              try {
                const resp = await fetch(new URL(`_tendril/blobs/${cipherHash}`, rootHref), { credentials: 'same-origin' });
                if (resp.ok) {
                  const bytes = new Uint8Array(await resp.arrayBuffer());
                  // Cache opaque ciphertext in profile IndexedDB for 0ms repeat loads & offline reloads
                  // (zero plaintext at rest; wiped automatically on device removal / forget).
                  await device.store.put(storeKey, bytes).catch(() => {});
                  return bytes;
                }
              } catch { /* fall back to P2P content */ }
              try {
                const data = await session.content.get(cipherHash);
                const bytes = data instanceof Uint8Array ? data : data?.bytes instanceof Uint8Array ? data.bytes : null;
                if (bytes && bytes.byteLength > 0) {
                  await device.store.put(storeKey, bytes).catch(() => {});
                  return bytes;
                }
              } catch { /* ignore */ }
              return null;
            };
            const privatePubExtension = Object.freeze({
              async call(name, args) {
                if (name === 'privatePub.list') {
                  const groups = new Set(['default']);
                  for (const g of session.groups?.list?.() ?? []) if (typeof g === 'string') groups.add(g);
                  const publicationsByGroup = {};
                  for (const group of groups) {
                    const state = session.topic?.(privatePublicationsTopic(group));
                    if (state && typeof state === 'object' && state.branches && Object.keys(state.branches).length > 0) {
                      publicationsByGroup[group] = state;
                    }
                  }
                  return {
                    logId: session.applicationId,
                    selfPublicKey: session.identity.publicKey,
                    publicationsByGroup,
                  };
                }
                if (name === 'privatePub.open') {
                  const [{ release, group = 'default', baseUrl } = {}] = args ?? [];
                  if (!release?.bundle) throw Object.assign(Error('INVALID_PRIVATE_RELEASE'), { code: 'INVALID_PRIVATE_RELEASE' });
                  const epochKey = session.epochKey(release.bundle.epoch, group);
                  if (!(epochKey instanceof Uint8Array)) {
                    throw Object.assign(Error(`Missing epoch key for group ${group} epoch ${release.bundle.epoch}`), { code: 'private_app_key_missing' });
                  }
                  const opened = await openEncryptedRelease({
                    release,
                    logId: session.applicationId,
                    epochKey,
                    fetchBlob: hash => fetchOpaqueBlob(hash, baseUrl),
                  });
                  return {
                    plainRootHash: opened.plainRootHash,
                    entry: opened.entry,
                    css: opened.css,
                    params: opened.params,
                    blobs: opened.blobs,
                    files: [...opened.files.entries()].map(([path, entry]) => ({ path, bytes: entry.bytes, type: entry.type })),
                  };
                }
                if (name === 'privatePub.readBlob') {
                  const [{ blob, group = 'default', baseUrl } = {}] = args ?? [];
                  if (!blob || typeof blob.cipherHash !== 'string') return null;
                  const epochKey = session.epochKey(blob.epoch, group);
                  if (!(epochKey instanceof Uint8Array)) return null;
                  const ciphertext = await fetchOpaqueBlob(blob.cipherHash, baseUrl);
                  if (!ciphertext) return null;
                  const bytes = await decryptPrivateBlob(ciphertext, {
                    epochKey,
                    logId: session.applicationId,
                    group,
                    epoch: blob.epoch,
                    expectedPlainHash: blob.plainHash,
                  });
                  return { bytes, type: blob.type || 'application/octet-stream' };
                }
                throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' });
              },
            });
            const baseHref = new URL('_tendril/', pageApiBase(configuration)).href;
            const custom = typeof extraExtensions === 'function' ? extraExtensions({ session, admission, opened }) : [];
            if (reducerHost) {
              const startWorkers = setTimeout(() => { reducerHost.start?.(); }, REDUCER_WORKERS_AFTER_OPEN_MS);
              session.signal.addEventListener('abort', () => clearTimeout(startWorkers), { once: true });
            }
            const extList = [
              admission.extensions,
              participation.extensions,
              hostedMcpExtensions({ session, admission, base: baseHref }),
              pubRecoveryExtension,
              privatePubExtension,
              browserBranchExtensions({ session, opened }),
              ...(Array.isArray(custom) ? custom : custom ? [custom] : []),
            ];
            return {
              session,
              extensions: composeOwnerExtensions(...extList),
              history,
              onWake() { void admission?.refresh(); },
              async close() { history.close(); admission.close(); await participation.close(); },
            };
          } catch (error) {
            history?.close();
            admission?.close();
            if (session) await session.close(); else await device.close();
            void reducerHost?.close();
            throw error;
          }
        },
      };
    },
  });
}
