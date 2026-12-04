import { declaredGroups, partitionGroupReducers } from '@tendriller/core/groups';
import { createPeersClient } from '@tendriller/core/peers';
import { createAdmission, initializeHomeAuthority, installPrivateReducers, enrollEarly, isFirstVisit, openPageGenesis } from '@tendriller/core/admission';
import { receiveBrowserPageFork } from '@tendriller/core/browser-branches';
import { decodePageFork } from '@tendriller/core/branches';
import { authorityRecordBytes } from '@tendriller/core/authority';
import { publishSeededRelease } from '@tendriller/core/publication';
import { decodeRecord } from '@chronolog/peer-session';

const sameBytes = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((value, index) => value === b[index]);

function decodeBlueprintImports(blueprint) {
  const casList = blueprint?.reducers?.casModules;
  if (!Array.isArray(casList)) return { imports: { ...(blueprint?.reducers?.imports ?? {}) }, casNodes: [] };
  const decoder = new TextDecoder();
  const byHash = new Map();
  const casNodes = [];
  for (const mod of casList) {
    if (!mod || typeof mod.hash !== 'string' || typeof mod.bytesBase64 !== 'string') continue;
    const bin = atob(mod.bytesBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    byHash.set(mod.hash, bytes);
    casNodes.push({ hash: mod.hash, bytes, partition: 'public' });
  }
  const imports = {};
  for (const [spec, uri] of Object.entries(blueprint.reducers?.imports ?? {})) {
    const m = /^cas:sha256-([0-9a-f]{64})$/u.exec(String(uri ?? ''));
    imports[spec] = (m && byHash.has(m[1])) ? decoder.decode(byHash.get(m[1])) : uri;
  }
  return { imports, casNodes };
}

/**
 * The page base URL host requests go under. It keeps the configured origin and takes the
 * `/s/<key>/` link prefix from the current location when there is one (a guest opens the page
 * through its own link, never the owner's), otherwise `page_url`.
 */
export function pageApiBase(configuration, location = globalThis.location) {
  const configured = new URL(configuration.page_url);
  let path = null;
  try { path = location ? new URL(location.href).pathname : null; } catch {}
  const link = path ? /^\/s\/([A-Za-z0-9_-]+)\//u.exec(path) : null;
  return link ? new URL(`/s/${link[1]}/`, configured.origin).href : configured.href;
}

/**
 * Read a page-API response. Any non-2xx answer throws an Error carrying `status` and a
 * `code`, whatever the body type (proxy 502/503 HTML and text/plain bodies included); a JSON
 * body adds the host's message and `hostCode`. Only the code and message cross the Worker
 * boundary, so the code names the retry class: `host_unavailable` (5xx), `rate_limited`
 * (429), `host_timeout` (408) and `session_expired` (401 or a manual-mode sign-in redirect).
 * Retry-After is carried as `retryAfterMs` and in the message.
 */
export async function readHostResponse(response) {
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw Object.assign(Error('Your sign-in expired. Sign in to sync this page.'), { status: 401, code: 'session_expired' });
  }
  const text = await response.text().catch(() => '');
  let value = null;
  try { value = text ? JSON.parse(text) : null; } catch { /* Not JSON: an error page from a proxy or the host. */ }
  if (!response.ok) {
    const status = response.status, hostCode = value?.error?.code;
    const code = status >= 500 ? 'host_unavailable' : status === 429 ? 'rate_limited' : status === 408 ? 'host_timeout'
      : status === 401 ? 'session_expired' : hostCode ?? `http_${status}`;
    const header = response.headers?.get?.('Retry-After');
    const seconds = header == null ? NaN : /^\d+$/u.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) * 1000 : undefined;
    const message = `${value?.error?.message ?? 'Host request failed'} (${status})${retryAfterMs ? ` Retry after ${retryAfterMs / 1000} s.` : ''}`;
    throw Object.assign(Error(message), { status, code, ...(hostCode ? { hostCode } : {}), ...(retryAfterMs ? { retryAfterMs } : {}) });
  }
  // A truncated or proxy-mangled body: transient, so opening retries on backoff.
  if (value === null && text) throw Object.assign(Error('The host answered with an incomplete or non-JSON body'), { status: response.status, code: 'host_unavailable' });
  return value;
}

/**
 * Open or initialize a browser device's Chronolog genesis and wrap key.
 * On an uninitialized page, the owner's browser creates genesis (using either the
 * template's imports/topics or an embedded portable `configuration.blueprint`);
 * on an initialized page it pins the host's genesis and opens from local cache first.
 */
export async function bootstrapBrowser({ configuration, device, imports, topics, authority, wasmModule, signal }) {
  const base = new URL('_tendril/', pageApiBase(configuration));
  if (base.origin !== globalThis.location.origin) throw Error('Open the signed page at its own authorized origin');
  const peers = createPeersClient({
    base: base.href,
    applicationId: configuration.applicationId,
    async request(path, { method = 'GET', body, signal: requestSignal } = {}) {
      let response;
      try {
        response = await fetch(new URL(path, base), {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          // A sign-in redirect must surface as an expired session, not a cross-origin network error.
          redirect: 'manual',
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000), ...[requestSignal].filter(Boolean)]),
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
      } catch (error) {
        if (signal?.aborted || requestSignal?.aborted) throw error;
        // Offline, DNS or a dropped connection, or the 20 s request bound.
        throw Object.assign(Error(`The host could not be reached: ${error?.message ?? error}`), { code: error?.name === 'TimeoutError' ? 'host_timeout' : 'host_unreachable', cause: error });
      }
      return readHostResponse(response);
    },
  });
  const wrapKey = device.wrapKey;
  if (configuration.forkHandoff && await isFirstVisit({ store: device.store, applicationId: configuration.applicationId })) {
    const metadata = await peers.application({ bootstrap: true, signal });
    // A lost initialization reply must not turn this retained handoff into a
    // generic first-contact adoption. Check before any cache can be overwritten.
    const retained = await device.store.get(`tendriller/forks/received/${configuration.applicationId}/${configuration.forkHandoff.requestId}`);
    const prepared = retained ? decodePageFork(retained)
      : metadata.genesis === null ? await receiveBrowserPageFork({ configuration, device, metadata, signal }) : null;
    const pending = await device.store.get(`tendriller/admission/genesis/${configuration.applicationId}`);
    const expected = pending ? decodeRecord(pending).genesisBytes : prepared?.genesisBytes;
    if ((prepared && expected && !sameBytes(prepared.genesisBytes, expected)) ||
        (metadata.genesis !== null && expected && !sameBytes(authorityRecordBytes(metadata.genesis), expected))) {
      throw Object.assign(Error('The host target was initialized with different bytes; the retained fork was not replaced.'), { code: 'PAGE_FORK_TARGET_OCCUPIED' });
    }
    if (prepared) {
      if (prepared.parentLogId !== configuration.forkHandoff.parentLogId || prepared.mode !== configuration.forkHandoff.mode) {
        throw Object.assign(Error('The retained fork does not match this handoff.'), { code: 'PAGE_FORK_IDENTITY_MISMATCH' });
      }
      // Resume the same participant initialization path, including private CAS
      // and all group keys, even when the host already committed this genesis.
      return { ...prepared, peers, wrapKey, publicOps: [], checkpoints: [], created: true, forkPending: true,
        ...(metadata.seededVersion ? { seededVersion: metadata.seededVersion } : {}) };
    }
  }
  const bp = configuration.blueprint ?? null;
  let effectiveImports = imports ?? configuration.imports;
  let effectiveTopics = topics ?? configuration.topics;
  let extraCasNodes = [];
  if (bp?.reducers) {
    const decoded = decodeBlueprintImports(bp);
    effectiveImports = decoded.imports;
    effectiveTopics = { ...(bp.reducers.topics ?? {}) };
    extraCasNodes = decoded.casNodes;
  }
  // A never-opened device enrolls (fresh single-use proof of its keys) and fetches the sealed
  // snapshot at once, beside the genesis bootstrap: both need no control state. A warm device
  // does neither here; its admission controller attests only if it is still no member.
  const firstVisit = isFirstVisit({ store: device.store, applicationId: configuration.applicationId }).catch(() => false);
  const enrollment = enrollEarly({
    store: device.store,
    identity: device.identity,
    wrapKey: wrapKey.publicKey,
    peers,
    applicationId: configuration.applicationId,
  });
  const snapshotPrefetch = firstVisit.then(cold => cold && typeof peers.fetchSnapshot === 'function'
    ? peers.fetchSnapshot({ signal }).catch(() => null) : null);
  const opened = await openPageGenesis({
    store: device.store,
    identity: device.identity,
    wrapKey,
    peers,
    applicationId: configuration.applicationId,
    imports: effectiveImports,
    topics: effectiveTopics,
    ...(configuration.groups && {prepareInitialReducers: async () => {
      const partition = await partitionGroupReducers({groups:declaredGroups(configuration), imports:effectiveImports, topics:effectiveTopics, wasmModule:await wasmModule});
      return {imports:partition.defaultImports, topics:partition.defaultTopics, privateReducers:true};
    }}),
    ...(configuration.homeAuthority ? {homeAuthority:configuration.homeAuthority} : {}),
    ...(authority !== undefined || configuration.authority !== undefined ? { authority: authority ?? configuration.authority } : {}),
    signal,
  });
  const casNodes = extraCasNodes.length
    ? [...opened.casNodes, ...extraCasNodes.filter(c => !opened.casNodes.some(o => o.hash === c.hash))]
    : opened.casNodes;
  return { ...opened, homeSetup: configuration.homeSetup, casNodes, peers, wrapKey, blueprint: bp, enrollment, snapshotPrefetch };
}

/**
 * On a brand-new browser-first page (`opened.created === true`), sign the initial
 * `$publications` record for any host-seeded v1 starter manifest AND apply any
 * initial SQL DDL / RLS schemas declared by an imported `PageBlueprint`.
 */
export async function finalizeFirstBrowserGenesis({ session, opened }) {
  if (opened?.homeSetup) await initializeHomeAuthority(session);
  if (opened?.privateReducerSeed) await installPrivateReducers(session, opened.privateReducerSeed);
  if (!opened?.created) return;
  try {
    if (opened.seededVersion?.files?.length && typeof session.publishRelease === 'function') {
      const pubState = session.topic?.('$publications');
      if (!Object.values(pubState?.branches ?? {}).some(branch => (branch?.revision ?? 0) > 0)) {
        // Signed with the deploy's treeRoot: peers address, retain and recover its files through
        // it (`@tendriller/core/publication-blobs`).
        await publishSeededRelease(session, opened.seededVersion, { operationId: `browser-first-v${opened.seededVersion.version}` });
        // The session's host sync-v3 link pushes the signed release with its next facts.
      }
    }
  } catch { /* best-effort; never block local authoring */ }
  try {
    const schemas = opened.blueprint?.schemas;
    if (Array.isArray(schemas) && schemas.length > 0) {
      for (const s of schemas) {
        if (!s?.topic || !Array.isArray(s.statements) || s.statements.length === 0) continue;
        await session.submit({
          operationId: `blueprint-schema-${s.topic}`,
          updates: [{
            topic: s.topic,
            input: {
              action: 'migrate',
              statements: s.statements,
              ...(s.policies && Object.keys(s.policies).length ? { policies: s.policies } : {}),
              allowUserDdl: s.allowUserDdl !== false,
            },
          }],
        });
      }
    }
  } catch { /* best-effort */ }
}

/** Start the one admission controller beside an open browser session; pass its extensions to the owner. */
export function admitBrowserSession(session, { peers, wrapKey, onEpochRotated, initialControlRevision, enrollment } = {}) {
  return createAdmission(session, {
    peers,
    wrapKey,
    store: session.device.store,
    subject: 'device',
    ...(initialControlRevision ? { initialControlRevision } : {}),
    // The attestation this device requested at the start of its first boot (`enrollEarly`).
    ...(enrollment ? { enrollment } : {}),
    ...(onEpochRotated ? { onEpochRotated } : {}),
  });
}
