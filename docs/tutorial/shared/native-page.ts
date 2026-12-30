// One page inside the workspace's single agent program: the page's log application session
// (`@tendriller/core/log-page`) under the agent's own identity, kept in the page's directory.
// The agent joins attested as its agent account (`agent:<id>`), is an admin on the log (it lets
// new devices in and delivers them the page's keys while no person's device is online), and opens
// the log of a page it prepares before anyone claims it.
import { join } from 'node:path';
import { describeApplication, exportSigningPrivateKey, hexToBytes } from '@chronolog/peer-session';
import { bindApplicationSession, type BoundApplicationSession } from '@chronolog/peer-session/browser';
import { NativeBytesStore, createNodeWasiRunLane } from '@chronolog/peer-session/native';
import { connectLogService, createBuiltinRuntime, createLogIdentity, decodeLogValue, encodeLogValue, LOG_WIRE_TYPE, serveLogApplication, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage, readPageBuilderPolicy, watchAccountRoles } from '@tendriller/core/log-page';
import { pageOwnerExtensions, type AdmissionNotice } from '@tendriller/core/log-admission';
import { forkExtensions, openForkSeed } from '@tendriller/core/log-forks';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import type { Tracer } from '@tendriller/core/contract';
import { branchExtensions, publishPageRelease, releaseFileRecord, uploadReleaseAssets, type ReleaseFile } from '@tendriller/core/publication';
import { pageSession } from '@tendriller/core/page-session';
import { logPeerExtensions, nativePeerHandles } from '@tendriller/core/log-peers';
import type { PageContext } from './local.ts';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = <T>(name: string, run: () => T): T => {
  const scope = globalThis as Record<symbol, Tracer | undefined>;
  const tracer = scope[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

export type { PageContext };
export type LogPageOptions = Parameters<typeof openLogPage>[0];
export type LogApp = Awaited<ReturnType<typeof openLogPage>>['app'];
export type Definition = Parameters<typeof bindApplicationSession>[1] & Pick<LogPageOptions, 'imports' | 'topics'>;
export type { ReleaseFile };
/** A terminal's binding. */
export interface AttachPolicy {
  capabilities?: readonly string[];
  rawSubmit?: boolean;
}

export type OpenNativePageOptions<D extends Definition | undefined = undefined> = {
  definition?: D;
} & Partial<Pick<LogPageOptions, 'deferInitialBindings' | 'deferHandover' | 'gather' | 'beforeOpen' | 'imports' | 'topics' | 'privateLog' | 'groups' | 'derive' | 'builders' | 'compute' | 'settlement' | 'syncIntervalMs' | 'prefetch' | 'checkpoints'>>;

/** What an attached terminal may call: its binding's capabilities, as owner-port access. */
function attachAccess(policy: AttachPolicy | null | undefined): 'admin' | 'write' | 'read' {
  const caps = policy?.capabilities;
  if (!Array.isArray(caps)) return 'admin';
  if (caps.includes('admission') || policy?.rawSubmit === true) return 'admin';
  return caps.includes('commands') || caps.includes('content') ? 'write' : 'read';
}

/** The agent's log identity: its one shared signing key and wrap key, on every page. */
export async function agentLogIdentity(context: Pick<PageContext, 'signer' | 'wrapKey'>) {
  const signingSeed = await exportSigningPrivateKey(context.signer.privateKey);
  try {
    return createLogIdentity({ signingSeed, wrapSeed: Uint8Array.from(context.wrapKey.privateKey) });
  } finally { signingSeed.fill(0); }
}

/** The agent's page API, as `openLogPage`'s host routes. */
function agentPageRoutes(context: PageContext): Pick<LogPageOptions, 'pageInfo' | 'fetchIce' | 'attest' | 'stateDefinition' | 'inviteEmail' | 'departures' | 'homeSeal' | 'homeSource' | 'rosterSource' | 'openLog'> {
  const host = context.host;
  // The page API's answers are what each route below states
  const request = <T>(path: string, init?: Parameters<typeof host.request>[1]): Promise<T> =>
    host.request(path, init) as Promise<T>;
  return {
    pageInfo: () => request('/log/page'),
    // The page's one ICE policy, through the agent's page API (`participants:connect`)
    fetchIce: () => request('/peers/ice', { method: 'POST', body: {} }),
    attest: deviceHex => request('/log/attest', { method: 'POST', body: { deviceHex } }),
    stateDefinition: body => request('/log/definition', { method: 'PUT', body }),
    inviteEmail: body => request('/log/invite-email', { method: 'POST', body }),
    departures: () => request('/log/departures'),
    // One function both reads (no argument) and replaces the seal
    homeSeal: (async (body: unknown = undefined) => body === undefined
      ? (await request<{ seal?: unknown }>('/log/home-seal')).seal ?? null
      : request('/log/home-seal', { method: 'PUT', body })) as NonNullable<LogPageOptions['homeSeal']>,
    // The Home log whose list the page follows (`homeLogId` in log/page): a managing agent sets
    // following up itself, so the page follows Home before the owner's browser opens it
    homeSource: connectLogService(`${host.base}/log/home`, { fetch: (input, init) => host.fetch(String(input), init), signals: false }),
    // The team's roster log a team's page follows (`rosterLogId` in log/page), set up the same way
    rosterSource: connectLogService(`${host.base}/log/roster`, { fetch: (input, init) => host.fetch(String(input), init), signals: false }),
    async openLog(param: unknown) {
      const response = await host.fetch(`${host.base}/log/openLog`, {
        method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([param]) as BodyInit,
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const type = response.headers?.get?.('content-type') ?? '';
      const body = (bytes.byteLength === 0
        ? null
        : type.includes('json')
          ? JSON.parse(new TextDecoder().decode(bytes))
          : decodeLogValue(bytes)) as { result?: unknown; error?: string; message?: string; code?: string } | null | undefined;
      if (!response.ok) throw Object.assign(Error(body?.error ?? body?.message ?? `The page host answered ${response.status}`), { code: body?.code ?? `http_${response.status}` });
      return body?.result as Awaited<ReturnType<NonNullable<LogPageOptions['openLog']>>>;
    },
  };
}

/**
 * The page's main-branch release on its log, for an attached terminal and the re-seed of a
 * restored page: `preparePublication` checks a release's files, `publish` stores the files the
 * host does not hold yet (`/log/assets`) and states the release on the log (`publishRelease`,
 * which the host serves once it settles). A release already current on the log is not stated again.
 * While the host waits for its log (`awaitingRestore`) it serves the files without one, so that an
 * owner can open the page and give the log back.
 */
export function publicationControl(
  context: Pick<PageContext, 'host'>,
  definition: Definition | undefined,
  app: LogApp,
  { awaitingRestore = false }: { awaitingRestore?: boolean } = {},
) {
  const current = () => app.releases().main ?? null;
  return Object.freeze({
    definition: async () => ({ definition: describeApplication(definition as Definition) }),
    publication: async () => {
      const release = current();
      return release ? { branch: 'main', ...release } : null;
    },
    async preparePublication({ operationId, entry = 'index.html', files, treeRoot }: { operationId: string; entry?: string; files: readonly ReleaseFile[]; treeRoot: string }) {
      // Every release names its files' chronolog-tree/v1 (the log refuses one without).
      if (typeof treeRoot !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(treeRoot)) {
        throw Object.assign(Error('A publication names its files\' treeRoot (@tendriller/core/publication preparePublication).'), { code: 'publication_tree_root_required' });
      }
      if (!Array.isArray(files) || files.length === 0) throw Object.assign(Error('A publication names its files.'), { code: 'publication_files_required' });
      return { payload: { operationId, entry, treeRoot, files: files.map(({ path, hash, size, type }) => ({ path, hash, size, type })) } };
    },
    async publish(
      publication: { payload?: { entry?: string; treeRoot?: string; files?: readonly ReleaseFile[] } } | null | undefined,
      assets: Parameters<typeof uploadReleaseAssets>[2],
    ) {
      const { entry, treeRoot, files } = publication?.payload ?? {};
      if (typeof treeRoot !== 'string' || !Array.isArray(files)) throw Object.assign(Error('Prepare the publication first (preparePublication).'), { code: 'publication_unprepared' });
      const request = (path: string, init?: Parameters<typeof context.host.request>[1]) => context.host.request(path, init);
      if (awaitingRestore) return publishPageRelease({ request, files, assets, treeRoot, entry });
      const uploaded = await uploadReleaseAssets(request, files, assets);
      const unchanged = current()?.treeRoot === treeRoot;
      if (!unchanged) await app.publishRelease({ branch: 'main', treeRoot, entry: entry as string, files: releaseFileRecord(files) });
      return { branch: 'main', treeRoot, uploaded, ...(unchanged ? { unchanged: true } : {}) };
    },
  });
}

/**
 * The agent process's heavy builtins, shared by every page it opens: SQLite-CAS from the installed
 * package's file and the machine bridge, each loaded the first time a page's program needs it.
 */
let nativeBuiltins: ReturnType<typeof createBuiltinRuntime> | null = null;
const agentBuiltins = () => (nativeBuiltins ??= createBuiltinRuntime({ providers: [sqliteProvider()] }));

/**
 * The process's run lane, shared by every page it opens: a one-shot run that a write prepares with
 * an AbortSignal runs on a worker thread of its own, which an abort terminates at once. No thread
 * starts until such a run.
 */
let nativeRunLane: ReturnType<typeof createNodeWasiRunLane> | null = null;
const agentRunLane = () => (nativeRunLane ??= createNodeWasiRunLane({ workerUrl: new URL(import.meta.resolve('@chronolog/peer-session/reducer-worker')) }));

interface KeptForkSeed {
  sealed?: Parameters<typeof openForkSeed>[0] & { ct: string };
  context: Parameters<typeof openForkSeed>[2];
}

/** How long a new page's first entries may take to be final: the host closes their time within 5 seconds. */
const FIRST_FINAL_MS = 15_000;
/** The first checkpoint of each domain that has none yet, or 64 final entries since its last one, so that a new device needs not replay the log. */
async function checkpointOnceFinal(methods: { 'log.checkpointStatus'(): { domain: string; tip: number; checkpointed: number }[]; 'log.checkpoint'(domain?: string): Promise<unknown> }, stopped: () => boolean): Promise<void> {
  const due = ({ tip, checkpointed }: { tip: number; checkpointed: number }) => checkpointed === 0 ? tip >= 1 : tip - checkpointed >= 64;
  const until = Date.now() + FIRST_FINAL_MS;
  while (!stopped() && Date.now() < until && methods['log.checkpointStatus']().some(s => s.checkpointed === 0 && !due(s))) await new Promise(resolve => setTimeout(resolve, 500));
  for (const { domain } of methods['log.checkpointStatus']().filter(due)) if (!stopped()) await methods['log.checkpoint'](domain);
}

/** With a definition the session has its `command` and `query`. */
export async function openNativePage<D extends Definition | undefined = undefined>(
  context: PageContext,
  {
    deferInitialBindings = false,
    deferHandover = false,
    gather = false,
    beforeOpen,
    definition,
    imports,
    topics,
    privateLog,
    groups,
    derive,
    builders,
    compute,
    settlement,
    syncIntervalMs,
    prefetch,
    checkpoints = { publishEvery: 64 },
  }: OpenNativePageOptions<D> = {},
) {
  context.signal?.throwIfAborted();
  // An OS image alone may be more than the store's own 256 MB
  const store = await NativeBytesStore.open(context.devicePath ?? join(context.page.directory, 'log.sqlite'), { quotaBytes: 8 * 1024 ** 3 });
  let opened: Awaited<ReturnType<typeof openLogPage>>;
  const pageUrl = context.page.pageUrl.endsWith('/') ? context.page.pageUrl : `${context.page.pageUrl}/`;
  // Some agents' networks refuse the page's own host: the log then goes through the service's addresses
  const transport = context.host.logTransport?.({ pageUrl, onRoute: value => context.report({ pageLog: 'service-route', ...value }) });
  try {
    const identity = await agentLogIdentity(context);
    // A copy of another page (`tendril page fork`): the source sealed its data to this agent
    const kept = (context.readPrivate ? await context.readPrivate('fork-seed.json', true).catch(() => null) : null) as KeptForkSeed | null | undefined;
    const sealed = kept?.sealed;
    // The agent is a member like any device: its session links peers over Werift (Node has no RTCPeerConnection)
    const { createNativePeerConnection } = await import('@chronolog/peer-session/webrtc-native');
    const pageHost = new URL(pageUrl).hostname;
    const isLoopback = pageHost === 'localhost' || pageHost === '127.0.0.1' || pageHost.endsWith('.localhost');
    const rtcOptions = isLoopback ? { iceInterfaceAddresses: { udp4: '127.0.0.1' }, iceUseIpv6: false, iceUseTcp: false } : undefined;
    opened = await traceSpan('session:open', async () => openLogPage({
      peers: { createPeerConnection: configuration => createNativePeerConnection(configuration, rtcOptions) },
      base: new URL(pageUrl).href,
      ...(transport ? { fetch: transport.fetch } : {}),
      store,
      imports: definition?.imports ?? imports,
      topics: definition?.topics ?? topics,
      ...(groups ? { groups } : {}),
      identity,
      ...(privateLog === undefined ? {} : { privateLog }),
      ...(settlement ? { settlement } : {}),
      builtins: agentBuiltins(), runLane: agentRunLane(), deferInitialBindings, deferHandover, gather, ...(beforeOpen ? { beforeOpen } : {}), builders, compute, checkpoints, syncIntervalMs, prefetch,
      // `'submitters'` when the others take a submitter's word for what its commands came to (see `pageDerive`)
      ...(derive !== undefined ? { derive } : {}),
      ...(sealed && kept ? { forkSeed: () => openForkSeed({ ...sealed, ct: hexToBytes(sealed.ct) }, identity, kept.context) } : {}),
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
  if (opened.restored) context.report({ restore: 'complete' });
  else if (opened.awaitingRestore) context.report({ restore: 'waiting', ...(opened.restoreError ?? {}) });
  // A member whose account has no role yet may be the page's new owner (a claim): ask the host
  const stopRoles = watchAccountRoles(app, opened.refreshRoles, {
    onError: (error: unknown) => context.report({ admission: 'roles_failed', code: typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'roles_failed' }),
  });
  // Chronolog 0.4.0 loads the receipt verifier itself when a run or proof needs it.
  const owned = pageOwnerExtensions(app, { definition, tendril: { pageId: context.page.id, label: context.agent.handle, envKit: () => context.envKit(app) }, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail, invitesAt: opened.page.invitesAt, inviteSignIn: opened.inviteSignIn, departures: opened.departures, refresh: opened.refreshRoles, store, groups: groups ?? null });
  const forks = forkExtensions(app), releases = privateReleaseExtensions(app), branches = branchExtensions(app);
  const extensions = { ...owned, methods: { ...owned.methods, ...forks.methods, ...releases.methods, ...branches.methods }, access: { ...owned.access, ...forks.access, ...releases.access, ...branches.access } };
  // Report each device (or passkey) that joins while the agent runs; it seals them the page keys
  const reported = new Set<string>();
  const stopNotices = extensions.subscribe(message => {
    const { state } = message as { state?: { notices?: readonly AdmissionNotice[] } };
    for (const notice of state?.notices ?? []) {
      if (reported.has(notice.id) || !('publicKey' in notice)) continue;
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
  const served = {
    ...extensions,
    methods: { ...extensions.methods, 'peers.ice': links.methods['peers.ice'], 'builders.policy': builderPolicy },
    access: { ...extensions.access, 'peers.ice': 'read' as const, 'builders.policy': 'read' as const },
    subscribe: (emit: Parameters<typeof extensions.subscribe>[0]) => {
      const stopPage = extensions.subscribe(emit), stopLinks = links.subscribe(emit);
      return () => { stopPage(); stopLinks(); };
    },
  };
  // Only an attached terminal asks for this: this process outlives its command, and makes the first checkpoint after the publication
  let checkpointing: Promise<void> | null = null;
  const attached = {
    ...served,
    methods: { ...served.methods, 'log.checkpointSoon': () => { checkpointing ??= checkpointOnceFinal(extensions.methods, () => closing !== undefined).catch(() => {}).finally(() => { checkpointing = null; }); return true; } },
    access: { ...served.access, 'log.checkpointSoon': 'admin' as const },
  };
  const localExtensions = Object.freeze({
    async call(name: string, args: unknown = []) {
      const fn = (served.methods as Record<string, ((...callArgs: unknown[]) => unknown) | undefined>)[name];
      if (typeof fn !== 'function') throw Object.assign(Error(`Unknown extension method: ${name}`), { code: 'EXTENSION_UNKNOWN' });
      return fn(...(Array.isArray(args) ? args : []));
    },
    subscribe: (listener: Parameters<typeof extensions.subscribe>[0]) => served.subscribe(listener),
  });
  const paged = pageSession(app, { applicationId: context.page.applicationId, definition: definition ?? null, extensions: localExtensions });
  const session = (definition ? bindApplicationSession(paged, definition) : paged) as D extends Definition ? BoundApplicationSession<typeof paged, D> : typeof paged;
  let closing: Promise<void> | undefined;
  return {
    session,
    app,
    rtc,
    created: opened.created,
    initialBindings: opened.initialBindings,
    finishHandover: opened.finishHandover,
    handIn: opened.handIn,
    ...(opened.awaitingRestore ? { awaitingRestore: true } : {}),
    control: publicationControl(context, definition, app, { awaitingRestore: opened.awaitingRestore }),
    /** Serve the session to an attached terminal under its binding's policy. */
    attach: (port: Parameters<typeof serveLogApplication>[1], policy?: AttachPolicy | null) => serveLogApplication(app, port, { access: attachAccess(policy), extensions: attached }),
    close: () => closing ??= traceSpan('session:close', async () => {
      stopRoles();
      stopNotices?.();
      rtc.close();
      links.close();
      await Promise.resolve(owned.close?.()).catch(() => {});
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
