import { nativeJets } from './helpers/native-jets.mjs';
// One page inside the workspace's single agent program: the page's log application session
// (`@tendriller/core/log-page`) under the agent's own identity, kept in the page's directory.
// The agent joins attested as its agent account (`agent:<id>`), is an admin on the log (it lets
// new devices in and delivers them the page's keys while no person's device is online), and opens
// the log of a page it prepares before anyone claims it.
import { join } from 'node:path';
import { describeApplication, exportSigningPrivateKey, hexToBytes } from '@chronolog/peer-session';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { NativeBytesStore, createNodeWasiRunLane } from '@chronolog/peer-session/native';
import { connectLogService, createBuiltinRuntime, createLogIdentity, decodeLogWire, encodeLogWire, machineProvider, serveLogApplication, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage, readPageBuilderPolicy, watchAccountRoles } from '@tendriller/core/log-page';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { forkExtensions, openForkSeed } from '@tendriller/core/log-forks';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions, releaseFileRecord, uploadReleaseAssets } from '@tendriller/core/publication';
import { pageSession } from '@tendriller/core/page-session';
import { logPeerExtensions, nativePeerHandles } from '@tendriller/core/log-peers';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = (name, run) => {
  const tracer = globalThis[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

/** What an attached terminal may call: its binding's capabilities, as owner-port access. */
function attachAccess(policy) {
  const caps = policy?.capabilities;
  if (!Array.isArray(caps)) return 'admin';
  if (caps.includes('admission') || policy.rawSubmit === true) return 'admin';
  return caps.includes('commands') || caps.includes('content') ? 'write' : 'read';
}

/** The agent's log identity: its one shared signing key and wrap key, on every page. */
export async function agentLogIdentity(context) {
  const signingSeed = await exportSigningPrivateKey(context.signer.privateKey);
  try {
    return createLogIdentity({ signingSeed, wrapSeed: Uint8Array.from(context.wrapKey.privateKey) });
  } finally { signingSeed.fill(0); }
}

/** The agent's page API, as `openLogPage`'s host routes. */
function agentPageRoutes(context) {
  const host = context.host;
  return {
    pageInfo: () => host.request('/log/page'),
    // The page's one ICE policy, through the agent's page API (`participants:connect`)
    fetchIce: () => host.request('/peers/ice', { method: 'POST', body: {} }),
    attest: deviceHex => host.request('/log/attest', { method: 'POST', body: { deviceHex } }),
    stateDefinition: body => host.request('/log/definition', { method: 'PUT', body }),
    inviteEmail: body => host.request('/log/invite-email', { method: 'POST', body }),
    homeSeal: async body => body === undefined ? (await host.request('/log/home-seal')).seal ?? null : host.request('/log/home-seal', { method: 'PUT', body }),
    // The Home log whose list the page follows (`homeLogId` in log/page): a managing agent sets
    // following up itself, so the page follows Home before the owner's browser opens it
    homeSource: connectLogService(`${host.base}/log/home`, { fetch: (input, init) => host.fetch(input, init), signals: false }),
    // The team's roster log a team's page follows (`rosterLogId` in log/page), set up the same way
    rosterSource: connectLogService(`${host.base}/log/roster`, { fetch: (input, init) => host.fetch(input, init), signals: false }),
    async openLog(param) {
      const response = await host.fetch(`${host.base}/log/openLog`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: encodeLogWire([param]),
      });
      const body = /** @type {any} */ (decodeLogWire(await response.text()));
      if (!response.ok) throw Object.assign(Error(body?.error ?? body?.message ?? `The page host answered ${response.status}`), { code: body?.code ?? `http_${response.status}` });
      return body.result;
    },
  };
}

/**
 * The page's main-branch release on its log, for an attached terminal and the re-seed of a
 * restored page: `preparePublication` checks a release's files, `publish` stores the files the
 * host does not hold yet (`/log/assets`) and states the release on the log (`publishRelease`,
 * which the host serves once it settles). A release already current on the log is not stated again.
 */
export function publicationControl(context, definition, app) {
  const current = () => app.releases().main ?? null;
  return Object.freeze({
    definition: async () => ({ definition: describeApplication(definition) }),
    publication: async () => {
      const release = current();
      return release ? { branch: 'main', ...release } : null;
    },
    async preparePublication({ operationId, entry = 'index.html', files, treeRoot }) {
      // Every release names its files' chronolog-tree/v1 (the log refuses one without).
      if (typeof treeRoot !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(treeRoot)) {
        throw Object.assign(Error('A publication names its files\' treeRoot (@tendriller/core/publication preparePublication).'), { code: 'publication_tree_root_required' });
      }
      if (!Array.isArray(files) || files.length === 0) throw Object.assign(Error('A publication names its files.'), { code: 'publication_files_required' });
      return { payload: { operationId, entry, treeRoot, files: files.map(({ path, hash, size, type }) => ({ path, hash, size, type })) } };
    },
    async publish(publication, assets) {
      const { entry, treeRoot, files } = publication?.payload ?? {};
      if (typeof treeRoot !== 'string' || !Array.isArray(files)) throw Object.assign(Error('Prepare the publication first (preparePublication).'), { code: 'publication_unprepared' });
      const uploaded = await uploadReleaseAssets((path, init) => context.host.request(path, init), files, assets);
      const unchanged = current()?.treeRoot === treeRoot;
      if (!unchanged) await app.publishRelease({ branch: 'main', treeRoot, entry, files: releaseFileRecord(files) });
      return { branch: 'main', treeRoot, uploaded, ...(unchanged ? { unchanged: true } : {}) };
    },
  });
}

/**
 * The agent process's heavy builtins, shared by every page it opens: SQLite-CAS from the installed
 * package's file and the machine bridge, each loaded the first time a page's program needs it.
 */
let nativeBuiltins = null;
const agentBuiltins = () => (nativeBuiltins ??= createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }));
/**
 * The process's run lane, shared by every page it opens: a one-shot run that a write prepares with
 * an AbortSignal runs on a worker thread of its own, which an abort terminates at once. No thread
 * starts until such a run.
 */
let nativeRunLane = null;
const agentRunLane = () => (nativeRunLane ??= createNodeWasiRunLane({ workerUrl: new URL(import.meta.resolve('@chronolog/peer-session/reducer-worker')) }));

/**
 * @param {any} context
 * @param {{ deferInitialBindings?: boolean, deferHandover?: boolean, definition?: any, imports?: any, topics?: any, privateLog?: any, groups?: any, derive?: any, builders?: any, compute?: any, settlement?: any, syncIntervalMs?: any, prefetch?: any, checkpoints?: any, observations?: any }} [options]
 */
export async function openNativePage(context, { deferInitialBindings = false, deferHandover = false, definition, imports, topics, privateLog, groups, derive, builders, compute, settlement, syncIntervalMs, prefetch, checkpoints = { publishEvery: 64 }, observations = null } = {}) {
  context.signal?.throwIfAborted();
  const store = await NativeBytesStore.open(context.devicePath ?? join(context.page.directory, 'log.sqlite'));
  let opened;
  const pageUrl = context.page.pageUrl.endsWith('/') ? context.page.pageUrl : `${context.page.pageUrl}/`;
  // Some agents' networks refuse the page's own host: the log then goes through the service's addresses
  const transport = context.host.logTransport?.({ pageUrl, onRoute: value => context.report({ pageLog: 'service-route', ...value }) });
  try {
    const identity = await agentLogIdentity(context);
    // A copy of another page (`tendril page fork`): the source sealed its data to this agent
    const kept = context.readPrivate ? await context.readPrivate('fork-seed.json', true).catch(() => null) : null;
    // The agent is a member like any device: its session links peers over Werift (Node has no RTCPeerConnection)
    const { createNativePeerConnection } = await import('@chronolog/peer-session/webrtc-native');
    opened = await traceSpan('session:open', async () => openLogPage({
      peers: { createPeerConnection: configuration => createNativePeerConnection(configuration) },
      base: new URL(pageUrl).href,
      ...(transport ? { fetch: transport.fetch } : {}),
      store,
      imports: definition?.imports ?? imports,
      topics: definition?.topics ?? topics,
      ...(groups ? { groups } : {}),
      identity,
      ...(privateLog === undefined ? {} : { privateLog }),
      ...(settlement ? { settlement } : {}),
      builtins: agentBuiltins(), runLane: agentRunLane(), deferInitialBindings, deferHandover, builders, compute, checkpoints, syncIntervalMs, prefetch,
      jetRegistry: compute === 'audit' ? null : await nativeJets(),
      // `'submitters'` when submitters run and attest their own machine commands (see `pageDerive`)
      ...(derive !== undefined ? { derive } : {}),
      ...(kept?.sealed ? { forkSeed: () => openForkSeed({ ...kept.sealed, ct: hexToBytes(kept.sealed.ct) }, identity, kept.context) } : {}),
      signal: context.signal,
      ...(definition ? { definition } : {}),
      ...agentPageRoutes(context),
    }));
  } catch (error) {
    await store.close?.();
    throw error;
  }
  const { app } = opened;
  context.report({ admission: 'phase', phase: app.isMember() ? 'admitted' : 'waiting-admission', created: opened.created, joined: opened.joined });
  // The host lost the page log (its host copy deleted): the agent gave it back from its own copy, or waits
  if (opened.restored) context.report({ restore: 'complete', statements: opened.restored.statements, entries: opened.restored.entries });
  else if (opened.awaitingRestore) context.report({ restore: 'waiting', ...(opened.restoreError ?? {}) });
  // A member whose account has no role yet may be the page's new owner (a claim): ask the host
  const stopRoles = watchAccountRoles(app, opened.refreshRoles, {
    onError: (/** @type {{ code?: string }} */ error) => context.report({ admission: 'roles_failed', code: error?.code ?? 'roles_failed' }),
  });
  // The pinned sequence verifier ships with Chronolog's package (the session checks its hash)
  const verifier = async () => new Uint8Array(await (await import('node:fs/promises')).readFile(new URL(import.meta.resolve('@chronolog/peer-session/sequence-verifier.wasm'))));
  const owned = pageOwnerExtensions(app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, observations, store, verifier, groups: groups ?? null });
  const forks = forkExtensions(app), releases = privateReleaseExtensions(app), branches = branchExtensions(app);
  const extensions = { ...owned, methods: { ...owned.methods, ...forks.methods, ...releases.methods, ...branches.methods }, access: { ...owned.access, ...forks.access, ...releases.access, ...branches.access } };
  // Report each device (or passkey) that joins while the agent runs; it seals them the page keys
  const reported = new Set();
  const stopNotices = extensions.subscribe(({ state }) => {
    for (const notice of state?.notices ?? []) {
      if (reported.has(notice.id)) continue;
      reported.add(notice.id);
      context.report({ admission: notice.kind, subject: notice.subject, publicKey: notice.publicKey });
    }
  });
  // The mesh's links, held in this process with the signing key (a call's audio, data streams):
  // `owner.rtc.connect(peerKey)` holds one more, `peers()`, `onPeer()`
  const rtc = nativePeerHandles(app, { ice: opened.ice });
  // An attached terminal reads the ICE policy (`tendril --page <slug> status`); links come with the session (`peers`)
  const links = logPeerExtensions(app, { ice: opened.ice });
  const builderPolicy = async () => {
    const policy = await readPageBuilderPolicy(app);
    return {
      ...policy, trustedSigners: [...policy.trustedSigners], trustedAuditors: [...policy.trustedAuditors],
      disputed: [...policy.disputed], disputedDerivations: [...policy.disputedDerivations],
    };
  };
  const served = { ...extensions, methods: { ...extensions.methods, 'peers.ice': links.methods['peers.ice'], 'builders.policy': builderPolicy },
    access: { ...extensions.access, 'peers.ice': /** @type {const} */ ('read'), 'builders.policy': /** @type {const} */ ('read') },
    subscribe: emit => { const stopPage = extensions.subscribe(emit), stopLinks = links.subscribe(emit); return () => { stopPage(); stopLinks(); }; } };
  const localExtensions = Object.freeze({
    async call(name, args = []) {
      const fn = served.methods[name];
      if (typeof fn !== 'function') throw Object.assign(Error(`Unknown extension method: ${name}`), { code: 'EXTENSION_UNKNOWN' });
      return fn(...(Array.isArray(args) ? args : []));
    },
    subscribe: listener => served.subscribe(listener),
  });
  const paged = pageSession(app, { applicationId: context.page.applicationId, definition: definition ?? null, extensions: localExtensions });
  const session = definition ? bindApplicationSession(paged, definition) : paged;
  let closing;
  return {
    session,
    app,
    rtc,
    created: opened.created,
    initialBindings: opened.initialBindings,
    finishHandover: opened.finishHandover,
    ...(opened.awaitingRestore ? { awaitingRestore: true } : {}),
    control: publicationControl(context, definition, app),
    /** Serve the session to an attached terminal under its binding's policy. */
    attach: (port, policy) => serveLogApplication(app, port, { access: attachAccess(policy), extensions: served }),
    close: () => closing ??= traceSpan('session:close', async () => {
      stopRoles();
      stopNotices?.();
      rtc.close();
      links.close();
      await owned.close?.().catch(() => {});
      // The open's housekeeping (roles, Home, central access) lands before the agent lets go,
      // bounded when shutting down via an aborted signal so SIGTERM exits promptly.
      const bg = opened.background;
      await traceSpan('session:close:background', () => context.signal?.aborted
        ? Promise.race([bg, new Promise(resolve => { const t = setTimeout(resolve, 3_000); t.unref?.(); })])
        : bg);
      try { await traceSpan('session:close:app', () => app.close()); } finally { await store.close?.(); }
    }),
  };
}
