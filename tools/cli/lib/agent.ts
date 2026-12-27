import { parseJsonObject } from './json.ts';
import type { TypedPageExtensions } from '../../../session/page-session.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch as watchFiles, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { join, relative } from 'node:path';
import type { ApplicationDefinition, BoundApplicationSession } from '@chronolog/peer-session';
import type { ApplicationDefinition as BrowserApplicationDefinition } from '@chronolog/peer-session/browser';
import { evaluateBroadcastMatch, verifyBroadcastSignature } from '@tendriller/core';
import type {
  NativeAttachedSession,
  NativeAttachment,
  NativeControlProxy,
  NativeOperationScope,
  PageOwnerSession,
  attachNativeSession,
  createNativeWorkspaceSupervisor,
} from '@tendriller/core/native-owner';
import { samePrincipal } from '@tendriller/core/principal';
import { attachAgentContentPinner } from '@tendriller/core/publication-blobs';
import { pullAgentConnections } from './connections.ts';
import { declaresConversation, monitorConversationDelivery } from './conversation-delivery.ts';
import { createAgentHealthTracker, peerLinkReporter } from './health.ts';
import { ownerRestores, reseedPublication } from './page-lifecycle.ts';
import { createProcessTimers } from './proc-timers.ts';
import {
  agentStartedWithin,
  clearDaemonState,
  ensureAgentRunning,
  isAgentSocketReachable,
  leasesDirectory,
  sweepLeases,
  takeOverOnDemandAgent,
  touchLease,
  writeDaemonState,
} from './session-leases.ts';
import { collectUpgradeAdvisories } from './upgrade-advisories.ts';
import {
  ATTACH_POLICY,
  acknowledgeWorkspaceBroadcast,
  detectWorkspaceVersions,
  readBroadcastState,
  saveBroadcastState,
} from './workspace.ts';
import type { BroadcastState, PageModule, Workspace } from './workspace.ts';

// The only long-running local program: one hub connection, one Chronolog session per
// granted and initialized page (own device store, shared signer and wrap key), one attach socket.
// A page whose data a browser created opens too: it waits there until a member admits this agent.

export type ListedPage = Awaited<ReturnType<Workspace['pages']>>[number];
export type Client = Awaited<ReturnType<Workspace['client']>>;
export type PageOwner = Awaited<ReturnType<PageModule['openPage']>>;
/** One JSON-safe event of the agent program. */
export type Report = (event: Record<string, unknown>) => void;

/** A browser's report from `tendril/page/error`, as kept in `page-errors.jsonl`. */
export interface PageError {
  id: string;
  at: number;
  receivedAt?: number;
  pageId?: string;
  slug?: string;
  context?: string;
  route?: string;
  version?: number;
  kind: string;
  message: string;
  [key: string]: unknown;
}

/** One page the agent program serves or is opening. */
export interface ServedPage {
  slug: string;
  state: 'opening' | 'running' | 'retrying' | 'awaiting_owner_init';
  failures: number;
  handle?: string | null;
  bio?: string | null;
  lifetime?: AbortController;
  owner?: PageOwner;
  retryTimer?: NodeJS.Timeout;
  procTimers?: ReturnType<typeof createProcessTimers>;
  stopChanges?: () => void;
  stopStatus?: () => unknown;
  stopPeerLinks?: () => unknown;
  contentPinner?: { close(): unknown };
  pageErrorCollector?: { close(): void };
  awaitingTries?: number;
}

/** Another of the page's agents, as the host lists it. */
export interface PeerAgent {
  id?: string;
  handle?: string;
  bio?: string;
}

export interface RosterSnapshot {
  primary_agent_id: string | null;
  is_primary: boolean;
  agents: readonly PeerAgent[];
}

type Broadcast = Omit<BroadcastState['items'][number], 'provenance'>;
type HubEvent = Parameters<Parameters<Client['hub']['events']>[0]>[0];
type HubBroadcastBatch = Parameters<Parameters<NonNullable<Client['hub']['broadcasts']>>[0]>[0] | Awaited<ReturnType<Client['broadcasts']>>;
type HubStatus = Parameters<Parameters<Client['hub']['onStatus']>[0]>[0];
type SessionStatus = Parameters<Parameters<PageOwner['session']['onStatus']>[0]>[0];

const PAGE_RETRY_MS = 1000, PAGE_MAX_RETRY_MS = 60_000;
const safeCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return /^[A-Za-z0-9_]{1,96}$/u.test(String(code ?? '')) ? (code as string) : 'page_unavailable';
};

export const PAGE_ERROR_SIGNAL_TOPIC = 'tendril/page/error';
const PAGE_ERRORS_FILE = 'page-errors.jsonl';
const MAX_PAGE_ERRORS = 100;

const clipStr = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

function normalizePageErrorPayload(
  payload: unknown,
  { pageId, slug, handle, authorId }: { pageId: string; slug: string; handle?: string | null; authorId: unknown },
): PageError | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  const message = clipStr(raw.message, 500);
  if (!message) return null;
  const kind = ['error', 'unhandledrejection', 'report'].includes(raw.kind as string) ? (raw.kind as string) : 'error';
  return {
    id: clipStr(raw.id, 80) ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
    receivedAt: Date.now(),
    pageId,
    slug,
    ...(handle ? { handle } : {}),
    ...(authorId ? { authorId: String(authorId).slice(0, 80) } : {}),
    kind,
    message,
    ...(clipStr(raw.source, 300) ? { source: clipStr(raw.source, 300) } : {}),
    ...(Number.isInteger(raw.line) && (raw.line as number) > 0 ? { line: raw.line } : {}),
    ...(Number.isInteger(raw.column) && (raw.column as number) > 0 ? { column: raw.column } : {}),
    ...(clipStr(raw.stack, 1500) ? { stack: clipStr(raw.stack, 1500) } : {}),
    ...(clipStr(raw.context, 200) ? { context: clipStr(raw.context, 200) } : {}),
    ...(clipStr(raw.route, 200) ? { route: clipStr(raw.route, 200) } : {}),
    ...(Number.isInteger(raw.version) ? { version: raw.version as number } : {}),
    ...(clipStr(raw.publication, 128) ? { publication: clipStr(raw.publication, 128) } : {}),
    ...(clipStr(raw.branch, 64) ? { branch: clipStr(raw.branch, 64) } : {}),
    ...(clipStr(raw.userAgent, 180) ? { userAgent: clipStr(raw.userAgent, 180) } : {}),
  };
}

function pageErrorsPath(directory: string | null | undefined): string | null {
  return directory ? join(directory, PAGE_ERRORS_FILE) : null;
}

function loadErrorsFile(file: string | null): PageError[] {
  if (!file || !existsSync(file)) return [];
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => { try { return parseJsonObject(line) as PageError; } catch { return null; } })
      .filter((item): item is PageError => Boolean(item));
  } catch {
    return [];
  }
}

function appendPageError(directory: string | null, record: PageError): void {
  const file = pageErrorsPath(directory);
  if (!directory || !file) return;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const existing = loadErrorsFile(file);
    existing.push(record);
    const trimmed = existing.length > MAX_PAGE_ERRORS ? existing.slice(-MAX_PAGE_ERRORS) : existing;
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, trimmed.map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* best-effort diagnostic persistence */ }
}

async function isAdmittedErrorSender(session: PageOwner['session'], authorId: string): Promise<boolean> {
  if (!authorId || typeof authorId !== 'string') return false;
  const selfId = session?.identity?.principalId ?? session?.identity?.id ?? session?.identity?.publicKey ?? null;
  if (selfId && samePrincipal(authorId, selfId)) return true;
  try {
    return await session?.can?.('reader', authorId) === true
      || await session?.can?.('writer', authorId) === true
      || await session?.can?.('administrator', authorId) === true;
  } catch {
    return false;
  }
}

/**
 * Subscribe to encrypted `tendril/page/error` ephemeral signals on a served page, persist a bounded
 * ring buffer in `.tendriller/pages/<id>/page-errors.jsonl`, and emit structured agent events so
 * coding agents automatically see browser runtime errors without per-app wiring.
 */
export function attachPageErrorCollector(
  session: PageOwner['session'],
  {
    directory = null,
    pageId,
    slug,
    handle = null,
    report = () => {},
    signal,
  }: {
    directory?: string | null;
    pageId: string;
    slug: string;
    handle?: string | null;
    report?: Report;
    signal?: AbortSignal;
  },
): { close(): void } {
  if (!session?.signals?.subscribe) return { close() {} };
  const ac = new AbortController();
  const combined = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  void (async () => {
    try {
      const stream = session.signals.subscribe({ topics: [PAGE_ERROR_SIGNAL_TOPIC], signal: combined });
      for await (const msg of stream) {
        if (combined.aborted) break;
        const authorId = msg?.authorId ?? (msg as { author?: string } | undefined)?.author ?? null;
        if (authorId && !(await isAdmittedErrorSender(session, authorId))) continue;
        const record = normalizePageErrorPayload(msg?.payload, { pageId, slug, handle, authorId });
        if (!record) continue;
        appendPageError(directory, record);
        report({
          page: pageId,
          slug,
          ...(handle ? { handle } : {}),
          event: 'page_error',
          error: {
            id: record.id,
            kind: record.kind,
            message: record.message,
            ...(record.context ? { context: record.context } : {}),
            ...(record.route ? { route: record.route } : {}),
            ...(record.version !== undefined ? { version: record.version } : {}),
          },
        });
      }
    } catch {
      /* stream ended on abort or disconnect */
    }
  })();
  return { close() { ac.abort(); } };
}

/** Read recent browser-reported errors persisted for one page (or every page in the workspace). */
export async function readPageErrors(
  workspace: Workspace,
  slug: string | null = null,
  { limit = 50 }: { limit?: number } = {},
): Promise<{ count: number; errors: PageError[]; pages: string[] }> {
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const pages = await workspace.pages();
  const targets = slug ? pages.filter(p => p.slug === slug || p.id === slug) : pages;
  const all: PageError[] = [];
  for (const page of targets) {
    const dir = workspace.paths?.pages ? join(workspace.paths.pages, page.id) : null;
    for (const item of loadErrorsFile(pageErrorsPath(dir))) {
      all.push({ ...item, slug: item.slug ?? page.slug, pageId: item.pageId ?? page.id });
    }
  }
  all.sort((a, b) => (b.receivedAt ?? b.at ?? 0) - (a.receivedAt ?? a.at ?? 0));
  return { count: all.length, errors: all.slice(0, max), pages: targets.map(p => p.slug) };
}

/** Clear persisted browser-reported errors for one page (or every page in the workspace). */
export async function clearPageErrors(
  workspace: Workspace,
  slug: string | null = null,
): Promise<{ cleared: string[] }> {
  const pages = await workspace.pages();
  const targets = slug ? pages.filter(p => p.slug === slug || p.id === slug) : pages;
  const cleared: string[] = [];
  for (const page of targets) {
    const file = pageErrorsPath(workspace.paths?.pages ? join(workspace.paths.pages, page.id) : null);
    if (file && existsSync(file)) {
      rmSync(file, { force: true });
      cleared.push(page.slug);
    }
  }
  return { cleared };
}

const AWAITING_OWNER_INIT_CODES: ReadonlySet<string> = new Set(['PAGE_LOG_MISSING', 'RECOVERY_OWNER_MUST_CREATE_LOG', 'browser_first_awaiting_owner']);
const AWAITING_OWNER_INIT_POLL_MS = 15_000;
const isAwaitingOwnerInit = (error: unknown): boolean =>
  Boolean(error && typeof error === 'object' && ((error as { awaitingOwnerInit?: unknown }).awaitingOwnerInit === true || AWAITING_OWNER_INIT_CODES.has(safeCode(error))));

export interface RunAgentOptions {
  signal?: AbortSignal;
  report?: Report;
  openOwnerSupervisor?: typeof createNativeWorkspaceSupervisor;
  onDemand?: boolean;
  idleGraceMs?: number;
  leaseSweepMs?: number;
}

/**
 * Run until the signal aborts (or, when `onDemand`, until all session leases clear + idleGraceMs). `report` receives one JSON-safe object per event.
 */
export async function runAgent(
  workspace: Workspace,
  {
    signal: callerSignal,
    report: rawReport = () => {},
    openOwnerSupervisor,
    onDemand = false,
    idleGraceMs = 60_000,
    leaseSweepMs = 10_000,
  }: RunAgentOptions = {},
): Promise<void> {
  callerSignal?.throwIfAborted();
  const idleAbort = onDemand ? new AbortController() : null;
  const signal = idleAbort
    ? (callerSignal ? AbortSignal.any([callerSignal, idleAbort.signal]) : idleAbort.signal)
    : callerSignal;
  const health = createAgentHealthTracker({
    label: `@${workspace.config.agent?.handle || 'agent'}`,
    workspaceRoot: workspace.root,
    healthFilePath: workspace.paths?.agent ? join(workspace.paths.agent, 'health.json') : undefined,
  });
  const report: Report = value => {
    try { health.observe(value); } catch {}
    rawReport(value);
  };
  // A standing run replaces an on-demand agent a CLI command started (one supervisor per profile)
  if (!onDemand && !openOwnerSupervisor) {
    const stopped = await takeOverOnDemandAgent(workspace, { signal });
    if (stopped) report({ state: 'took_over', from: 'on-demand', pid: stopped });
  }
  const client = await workspace.client();
  const binding = await workspace.attachBinding({ create: true });
  const { createNativeWorkspaceSupervisor } = await import('@tendriller/core/native-owner');
  const supervisor = await (openOwnerSupervisor ?? createNativeWorkspaceSupervisor)({
    directory: workspace.paths.owner,
    workspaceId: workspace.config.agent.id.replace(/[^A-Za-z0-9_.:-]/gu, '_'),
    bindings: [binding as NonNullable<typeof binding>],
    signal,
  });
  /** By page id. */
  const pages = new Map<string, ServedPage>();
  /**
   * Report a running page's changes until its session ends or the page stops (its session's
   * `changes()` coalesces, so a slow report never queues more than one change).
   */
  const reportChanges = (entry: ServedPage, id: string, session: PageOwner['session'], pageSignal: AbortSignal) => {
    const feed = new AbortController();
    entry.stopChanges = () => feed.abort();
    void (async () => {
      try {
        for await (const change of session.changes({ signal: AbortSignal.any([feed.signal, pageSignal]) }))
          report({ page: id, slug: entry.slug, revision: change.revision, change: change.kind });
      } catch { /* the session's signal reports its own cause */ }
    })();
  };
  let granted: Set<string> | null = null;
  let participantGranted: Set<string> | null = null;
  let stopping = false;
  let rescanTimer: NodeJS.Timeout | undefined;
  /** Pages the host archived (closed here, kept locally) and pages waiting for this agent to re-seed them. */
  const archived = new Set<string>(), reseeding = new Set<string>();
  /** By page id. */
  const rosters = new Map<string, RosterSnapshot & { listeners: Set<(snapshot: RosterSnapshot) => unknown> }>();
  const ensureRosterEntry = (pageId: string) => {
    let r = rosters.get(pageId);
    if (!r) {
      r = { primary_agent_id: null, is_primary: false, agents: [], listeners: new Set() };
      rosters.set(pageId, r);
    }
    return r;
  };
  const updatePageRoster = (
    pageId: string,
    data: { primary_agent_id?: string | null; is_primary?: unknown; agents?: unknown } | null | undefined,
  ) => {
    const entry = ensureRosterEntry(pageId);
    const primaryId = data?.primary_agent_id ?? null;
    const agents = Array.isArray(data?.agents) ? (data.agents as PeerAgent[]) : entry.agents;
    const isPrimary = typeof data?.is_primary === 'boolean'
      ? data.is_primary
      : primaryId === workspace.config.agent.id;
    entry.primary_agent_id = primaryId;
    entry.is_primary = isPrimary;
    entry.agents = agents;
    const snap = Object.freeze({ primary_agent_id: primaryId, is_primary: isPrimary, agents: Object.freeze([...agents]) });
    for (const listener of entry.listeners) {
      try { listener(snap); } catch { /* Listener errors cannot break hub delivery */ }
    }
    return snap;
  };
  const rosterHandleFor = (pageId: string) => {
    const entry = ensureRosterEntry(pageId);
    return Object.freeze({
      get primaryAgentId() { return entry.primary_agent_id; },
      get isPrimary() { return entry.is_primary; },
      get agents() { return entry.agents; },
      snapshot: () => Object.freeze({ primary_agent_id: entry.primary_agent_id, is_primary: entry.is_primary, agents: Object.freeze([...entry.agents]) }),
      onChange(fn: (snapshot: RosterSnapshot) => unknown) {
        entry.listeners.add(fn);
        return () => { entry.listeners.delete(fn); };
      },
    });
  };

  const [versions, broadcastState] = await Promise.all([
    detectWorkspaceVersions(workspace.root, workspace.config.kit),
    readBroadcastState(workspace),
  ]);
  let lastUpgradeNotice: string | null = null;
  let upgradingAdvisories = false;
  async function reportUpgradeAdvisories(): Promise<void> {
    if (stopping || signal?.aborted || upgradingAdvisories) return;
    upgradingAdvisories = true;
    try {
      const advisories = await collectUpgradeAdvisories(workspace, { versions, refreshChannel: true, signal });
      const notice = advisories?.hasUpdates ? JSON.stringify([advisories.summary, advisories.advisories]) : null;
      if (!stopping && notice !== null && notice !== lastUpgradeNotice) {
        report({ event: 'upgrade_advisories', advisories });
      }
      lastUpgradeNotice = notice;
    } catch { /* advisory discovery must not interrupt page residency */ }
    finally { upgradingAdvisories = false; }
  }
  void reportUpgradeAdvisories();
  const broadcastListeners = new Set<(item: unknown) => unknown>();
  const broadcastCache = {
    lastSeq: broadcastState.lastSeq,
    acknowledged: new Set(broadcastState.acknowledged),
    trustedKeys: broadcastState.trustedKeys,
    byId: new Map((broadcastState.items ?? []).map(item => [item.id, item] as [string, Broadcast])),
  };
  const broadcastsHandle = Object.freeze({
    snapshot: () => {
      const all = [...broadcastCache.byId.values()].sort((a, b) => a.seq - b.seq);
      return Object.freeze({
        latestSeq: broadcastCache.lastSeq,
        versions,
        active: Object.freeze(all.filter(item => item.matched && !broadcastCache.acknowledged.has(item.id))),
        all: Object.freeze(all),
      });
    },
    async acknowledge(id: string) {
      await acknowledgeWorkspaceBroadcast(workspace, id);
      broadcastCache.acknowledged.add(id);
      const existing = broadcastCache.byId.get(id);
      if (existing) broadcastCache.byId.set(id, { ...existing, acknowledged: true });
      return true;
    },
    onBroadcast(fn: (item: unknown) => unknown) {
      broadcastListeners.add(fn);
      return () => { broadcastListeners.delete(fn); };
    },
  });

  async function onHubBroadcasts(batch: HubBroadcastBatch): Promise<void> {
    let trustedKeys = broadcastCache.trustedKeys;
    const incoming = Array.isArray(batch.broadcasts) ? batch.broadcasts : [];
    const knownKids = new Set(trustedKeys.map(k => k.kid));
    const needsKeyRefresh = incoming.length > 0 && (trustedKeys.length === 0 || incoming.some(s => !knownKids.has(s?.signature?.kid)));
    if (needsKeyRefresh) {
      try {
        const fetched = await client.broadcastKeys({ signal });
        if (fetched.keys.length) trustedKeys = broadcastCache.trustedKeys = fetched.keys;
      } catch {
        if (!trustedKeys.length && Array.isArray(batch.keys)) trustedKeys = batch.keys;
      }
    }
    const newlyVerified: Broadcast[] = [];
    for (const signed of incoming) {
      const check = await verifyBroadcastSignature(signed, trustedKeys, { issuer: workspace.config.service });
      if (!check.valid) {
        report({ broadcast_rejected: { id: signed?.payload?.id ?? null, reason: check.reason ?? 'invalid_signature' } });
        continue;
      }
      const payload = signed.payload;
      const match = evaluateBroadcastMatch(payload, { audience: 'agents', versions });
      const entry: Broadcast = {
        ...payload,
        signed: { payload, signature: signed.signature },
        signature: signed.signature,
        verified: true,
        matched: match.matched,
        matchReasons: match.reasons,
        acknowledged: broadcastCache.acknowledged.has(payload.id),
      };
      const isNew = !broadcastCache.byId.has(payload.id);
      broadcastCache.byId.set(payload.id, entry);
      if (isNew) newlyVerified.push(entry);
    }
    if (Number.isSafeInteger(batch.latest_seq) && batch.latest_seq > broadcastCache.lastSeq) {
      broadcastCache.lastSeq = batch.latest_seq;
    }
    await saveBroadcastState(workspace, {
      lastSeq: broadcastCache.lastSeq,
      acknowledged: [...broadcastCache.acknowledged],
      trustedKeys: broadcastCache.trustedKeys,
      items: [...broadcastCache.byId.values()] as BroadcastState['items'],
    }).catch(() => {});
    for (const item of newlyVerified) {
      report({
        broadcast: {
          id: item.id, seq: item.seq, kind: item.kind, severity: item.severity,
          title: item.title, summary: item.summary, docs_url: item.docs_url,
          action: item.action, matched: item.matched, matchReasons: item.matchReasons,
          verified: true, acknowledged: item.acknowledged,
        },
      });
      for (const listener of broadcastListeners) {
        try { listener(item); } catch { /* listener errors cannot disrupt hub delivery */ }
      }
    }
  }

  let pullingConnections: Promise<void> | null = null;
  async function syncPendingAgentConnections(): Promise<void> {
    if (stopping || pullingConnections) return pullingConnections ?? undefined;
    pullingConnections = (async () => {
      try {
        const { pulled } = await pullAgentConnections(workspace, signal);
        for (const item of pulled) {
          report({ outbound_connection_pulled: item });
        }
      } catch {
        /* best-effort auto-pull; manual `tendril connection pull` remains available */
      } finally {
        pullingConnections = null;
      }
    })();
    return pullingConnections;
  }

  const hub = client.hub;
  const stopEvents = hub.events((event: HubEvent) => void onHubEvent(event).catch(() => {}));
  const stopBroadcasts = hub.broadcasts?.((batch: HubBroadcastBatch) => void onHubBroadcasts(batch).catch(() => {})) ?? (() => {});
  hub.sendHello?.({ versions, lastBroadcastSeq: broadcastCache.lastSeq });
  // Periodically check `/api/broadcasts` with ETag (`304 Not Modified` when unchanged)
  // so long-lived sessions pick up manual operator advisories without waiting for a reconnect.
  let broadcastEtag: string | null = null;
  const pollBroadcasts = async () => {
    if (stopping || signal?.aborted || typeof client.broadcasts !== 'function') return;
    try {
      const feed = await client.broadcasts({ audience: 'agents', since: broadcastCache.lastSeq, etag: broadcastEtag, signal });
      if (feed.etag) broadcastEtag = feed.etag;
      if (!feed.notModified && (feed.broadcasts?.length || feed.latest_seq > broadcastCache.lastSeq)) {
        await onHubBroadcasts(feed);
      }
    } catch { /* non-fatal: hub hello remains the primary delivery channel */ }
  };
  const broadcastPollTimer = setInterval(() => {
    void pollBroadcasts();
    void reportUpgradeAdvisories();
  }, 60 * 60_000);
  broadcastPollTimer.unref?.();
  const stopStatus = hub.onStatus((status: HubStatus) => {
    report({ hub: status.state, ...(status.retryInMs === undefined ? {} : { retryInMs: status.retryInMs }) });
    if (status.state === 'connected') {
      if (status.reconnected) {
        scheduleRescan(true);
        for (const page of pages.values()) page.procTimers?.wake();
      }
      void syncPendingAgentConnections();
    }
    if (status.state === 'revoked') report({ state: 'agent_revoked', next: 'The owner revoked this agent or its token (or the host cut over to a new storage namespace). Export any local page data first, then run tendril workspace reenroll to keep your existing signing/wrap keys; local page stores are never deleted.' });
  });
  hub.connect();

  async function refreshGrants(): Promise<Set<string>> {
    const next = new Set<string>();
    const nextParticipants = new Set<string>();
    for await (const page of client.pages.all({ signal })) {
      next.add(page.id);
      if (!Array.isArray(page.scopes) || page.scopes.includes('participants:connect')) nextParticipants.add(page.id);
      updatePageRoster(page.id, page);
      // Archived pages stay granted but dormant until restored; the local copy is kept.
      if (page.lifecycle === 'archived' || page.lifecycle === 'host_data_deleted') archived.add(page.id); else archived.delete(page.id);
      if (page.lifecycle === 'restoring') reseeding.add(page.id);
    }
    granted = next;
    participantGranted = nextParticipants;
    return next;
  }
  function scheduleRescan(remote = false): void {
    if (stopping) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => { void rescan({ remote }).catch(error => report({ state: 'rescan_failed', code: safeCode(error) })); }, 250);
  }
  async function rescan({ remote = false } = {}): Promise<void> {
    if (stopping) return;
    const listed = await workspace.pages();
    // A page registered since the last listing (page new while running) is not in
    // the cached grants yet; re-read them before treating it as ungranted.
    if (remote || granted === null || listed.some(page => !granted?.has(page.id))) {
      try { await refreshGrants(); }
      catch (error) { report({ state: 'grants_unavailable', code: safeCode(error), status: (error as { status?: number }).status ?? null }); }
    }
    await Promise.all(listed.map(async page => {
      if (granted && !granted.has(page.id)) { await closePage(page.id, 'grant_missing'); return; }
      if (participantGranted && !participantGranted.has(page.id)) {
        if (pages.has(page.id)) await closePage(page.id, 'publish_only_grant');
        return;
      }
      if (archived.has(page.id)) {
        if (pages.has(page.id)) await closePage(page.id, 'archived');
        return;
      }
      if (typeof workspace.resolvePageHandle === 'function') {
        const resolved = await workspace.resolvePageHandle(page.slug, { ignoredPageIds: archived });
        if (!resolved.ok) {
          if (pages.has(page.id)) await closePage(page.id, 'agent_handle_required');
          report({
            page: page.id,
            slug: page.slug,
            state: 'agent_handle_required',
            reason: resolved.reason,
            ...(resolved.handle ? { handle: resolved.handle } : {}),
            ...('conflictWith' in resolved && resolved.conflictWith ? { conflictWith: resolved.conflictWith } : {}),
            next: `Choose a distinct, descriptive @handle for this page: tendril page handle ${page.slug} --handle <name>`,
          });
          return;
        }
        const runningEntry = pages.get(page.id);
        const pageClient = client.page?.(page.id);
        if (runningEntry?.state === 'running' && pageClient?.setAgentProfile
          && (runningEntry.handle !== resolved.handle || runningEntry.bio !== resolved.bio)) {
          try {
            await pageClient.setAgentProfile({ handle: resolved.handle, bio: resolved.bio }, { signal });
            runningEntry.handle = resolved.handle;
            runningEntry.bio = resolved.bio;
            report({ page: page.id, slug: page.slug, state: 'handle_updated', handle: resolved.handle });
          } catch (error) {
            const { code, message } = error as { code?: string; message: string };
            report({ page: page.id, slug: page.slug, state: 'handle_update_failed', code, message });
          }
        }
      }
      if (page.initialized && page.module && !pages.has(page.id)) openPage(page);
      else if (!pages.has(page.id) && !page.initialized) report({ page: page.id, slug: page.slug, state: 'awaiting_initialization' });
    }));
    await Promise.all([...pages.keys()].filter(id => !listed.some(page => page.id === id)).map(id => closePage(id, 'unregistered')));
  }
  function openPage(page: ListedPage): void {
    const entry: ServedPage = { slug: page.slug, state: 'opening', failures: 0 };
    pages.set(page.id, entry);
    void start(page.id, entry);
  }
  async function start(id: string, entry: ServedPage): Promise<void> {
    if (stopping || pages.get(id) !== entry) return;
    const lifetime = entry.lifetime = new AbortController();
    const pageSignal = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
    let awaitingOwner = false;
    try {
      let pageHandle = entry.handle ?? workspace.config.agent?.handle ?? null;
      let pageBio = '';
      if (typeof workspace.resolvePageHandle === 'function') {
        const resolved = await workspace.resolvePageHandle(entry.slug, { ignoredPageIds: archived });
        if (!resolved.ok) {
          pages.delete(id);
          report({
            page: id, slug: entry.slug, state: 'agent_handle_required', reason: resolved.reason,
            ...(resolved.handle ? { handle: resolved.handle } : {}),
            ...('conflictWith' in resolved && resolved.conflictWith ? { conflictWith: resolved.conflictWith } : {}),
            next: `Choose a distinct, descriptive @handle for this page: tendril page handle ${entry.slug} --handle <name>`,
          });
          return;
        }
        pageHandle = resolved.handle;
        pageBio = resolved.bio;
        // A running entry tracks only the profile the host has acknowledged.
        const rosterSnap = rosters.get(id);
        const remoteSelf = rosterSnap?.agents?.find(a => a.id === workspace.config.agent.id);
        const pageClient = client.page?.(id);
        if (!pageClient?.setAgentProfile || (remoteSelf?.handle === pageHandle && (remoteSelf.bio ?? '') === pageBio)) {
          entry.handle = pageHandle;
          entry.bio = pageBio;
        } else {
          try {
            await pageClient.setAgentProfile({ handle: pageHandle, bio: pageBio }, { signal: pageSignal });
            entry.handle = pageHandle;
            entry.bio = pageBio;
          } catch (error) {
            const { code, message } = error as { code?: string; message?: unknown };
            if (code === 'agent_handle_in_use' || code === 'invalid_agent_handle') throw error;
            entry.handle = remoteSelf?.handle ?? null;
            entry.bio = remoteSelf?.bio ?? null;
            report({ page: id, slug: entry.slug, state: 'handle_update_failed', code: safeCode(error), message: String(message).slice(0, 300) });
          }
        }
      }
      const context = await workspace.pageContext(entry.slug, {
        signal: pageSignal,
        report: (value: Record<string, unknown>) => report({ page: id, slug: entry.slug, ...value }),
        roster: rosterHandleFor(id),
        broadcasts: broadcastsHandle,
      });
      // A `--browser-first` page leaves log creation to the owner's first browser; never let a
      // running agent (standing or on-demand) open and create its log beforehand.
      const initMarker = typeof context?.readPrivate === 'function'
        ? ((await context.readPrivate('initialized.json', true).catch(() => null)) as { creator?: string } | null)
        : null;
      if (initMarker?.creator === 'browser' && typeof context?.host?.request === 'function') {
        const pageInfo = (await context.host.request('/log/page', { signal: pageSignal }).catch(() => null)) as { logId?: unknown } | null;
        if (pageInfo && typeof pageInfo.logId !== 'string') {
          throw Object.assign(Error('Browser-first page awaits its owner browser to create the log.'), {
            code: 'browser_first_awaiting_owner',
            awaitingOwnerInit: true,
          });
        }
      }
      const module = await workspace.pageModule({ slug: entry.slug });
      if (typeof module.openPage !== 'function') throw Object.assign(Error(`pages/${entry.slug}/agent.mjs must export openPage(context)`), { code: 'page_module_invalid' });
      const owner = await module.openPage(context);
      if (pages.get(id) !== entry || stopping) { await owner?.close?.(); return; }
      entry.owner = owner;
      const profile = await supervisor.addPage(id, owner);
      entry.state = 'running'; entry.failures = 0;
      entry.procTimers = createProcessTimers({
        pageId: id,
        app: owner.app,
        request: (path: string, options: Parameters<typeof context.host.request>[1]) => context.host.request(path, options),
        report: context.report,
        signal: pageSignal,
      });
      // The host copy was deleted and the page restored: opening the page gave the host its log
      // back from this workspace's copy, where the agent governs the page (`openLogPage`); re-send
      // the current release's files from the build output or retained blobs.
      if (reseeding.has(id)) {
        // A log the agent may not give back waits for a device of an owner, which needs the page's files to open it
        const waits = Boolean(owner.awaitingRestore);
        void reseedPublication(owner, { output: join(workspace.root, 'pages', entry.slug, 'dist'), signal: pageSignal, report: (value: Record<string, unknown>) => report({ page: id, slug: entry.slug, ...value }) })
          .then(result => { if (!waits) reseeding.delete(id); report({ page: id, slug: entry.slug, state: waits ? 'reseed_waiting' : 'reseeded', republished: result.republished, ...(waits ? { next: ownerRestores(context.page.pageUrl) } : {}) }); },
            error => pageSignal.aborted ? undefined : report({ page: id, slug: entry.slug, state: 'reseed_failed', code: safeCode(error), message: String((error as Error | undefined)?.message ?? error).slice(0, 300) }));
      }
      // Only a session opened with an application definition names one; a joined page without a scaffold has none
      const { definition } = owner.session as unknown as { definition?: BrowserApplicationDefinition };
      report({ page: id, slug: entry.slug, ...(entry.handle ? { handle: entry.handle } : {}), state: 'running', publicKey: profile.publicKey, applicationId: profile.applicationId,
        ...(definition ? { definition: { id: definition.id, version: definition.version } } : {}) });
      // The page's direct links (the mesh's neighbours, groups and held links), as counts when they change
      // (none for a page module whose owner exposes no Chronolog application, like proc timers).
      const meshPeers = owner.app?.peers;
      if (meshPeers) {
        const reportLinks = peerLinkReporter((value: Record<string, unknown>) => report({ page: id, slug: entry.slug, ...value }));
        reportLinks(meshPeers.list());
        entry.stopPeerLinks = meshPeers.onChange(reportLinks);
      }
      // `canAuthor` is data authoring (writer + epoch key). Chronolog's combined flag is also true
      // for a publisher that can only author control ops, which made agents report ready (and
      // commands fail with EPOCH_KEY_MISSING) before their page keys arrived. Deduplicate identical
      // status ticks so sync/reconnect cycles never spam stdout/journald.
      let lastStatusKey: string | null = null;
      entry.stopStatus = owner.session.onStatus((status: SessionStatus) => {
        const payload = {
          canAuthor: (status.canAuthorData ?? status.canAuthor) && status.keyState !== 'missing-keys',
          ...('canAuthorControl' in status && status.canAuthorControl !== undefined ? { canAuthorControl: status.canAuthorControl } : {}),
          ...(status.keyState ? { keyState: status.keyState } : {}),
          database: status.database,
        };
        const statusKey = JSON.stringify(payload);
        if (statusKey === lastStatusKey) return;
        lastStatusKey = statusKey;
        report({ page: id, slug: entry.slug, ...payload });
      });
      monitorConversationDelivery(owner.session, {
        root: workspace.root,
        pageId: id,
        slug: entry.slug,
        declared: declaresConversation(definition),
        signal: pageSignal,
        report: (value: Record<string, unknown>) => report({ page: id, slug: entry.slug, ...value }),
      });
      entry.contentPinner = attachAgentContentPinner(owner.session, { signal: pageSignal });
      // Automatically collect redacted browser runtime errors sent over `tendril/page/error`.
      entry.pageErrorCollector = attachPageErrorCollector(owner.session, {
        directory: typeof context.page?.directory === 'string' ? context.page.directory : null,
        pageId: id,
        slug: entry.slug,
        handle: entry.handle,
        report,
        signal: pageSignal,
      });
      reportChanges(entry, id, owner.session, pageSignal);
      await new Promise<void>(resolve => {
        if (owner.session.signal?.aborted || pageSignal.aborted) resolve();
        owner.session.signal?.addEventListener('abort', () => resolve(), { once: true });
        pageSignal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (!pageSignal.aborted) report({ page: id, slug: entry.slug, state: 'session_ended', code: safeCode(owner.session.signal?.reason) });
    } catch (error) {
      if (pageSignal.aborted) return;
      if (isAwaitingOwnerInit(error)) {
        awaitingOwner = true;
        if (entry.state !== 'awaiting_owner_init') {
          report({
            page: id,
            slug: entry.slug,
            state: 'awaiting_owner_init',
            code: safeCode(error),
            message: String((error as Error | undefined)?.message ?? error).slice(0, 300),
            next: 'Open this page in the owner’s browser to create its log and keys; this agent will attach automatically.',
          });
        }
      } else {
        report({ page: id, slug: entry.slug, state: 'page_failed', code: safeCode(error), message: String((error as Error | undefined)?.message ?? error).slice(0, 300) });
      }
      if (entry.owner) { try { if (!await supervisor.removePage(id)) await entry.owner.close(); } catch { try { await entry.owner.close(); } catch {} } entry.owner = undefined; }
    }
    entry.stopChanges?.();
    if (stopping || pages.get(id) !== entry || pageSignal.aborted) return;
    entry.procTimers?.close(); entry.stopPeerLinks?.(); entry.stopStatus?.(); entry.contentPinner?.close(); entry.pageErrorCollector?.close();
    if (entry.owner) { try { if (!await supervisor.removePage(id)) await entry.owner.close(); } catch {} entry.owner = undefined; }
    if (awaitingOwner) {
      entry.state = 'awaiting_owner_init';
      entry.failures = 0;
      const attempt = entry.awaitingTries ?? 0;
      entry.awaitingTries = attempt + 1;
      // Exponential backoff (15 s -> 30 s -> 60 s -> 2 m -> 4 m -> 8 m -> 15 m cap) for uninitialized pages.
      const ms = Math.min(15 * 60_000, AWAITING_OWNER_INIT_POLL_MS * (2 ** Math.min(attempt, 6)));
      entry.retryTimer = setTimeout(() => { void start(id, entry); }, ms);
      return;
    }
    const ms = Math.min(PAGE_MAX_RETRY_MS, PAGE_RETRY_MS * 2 ** Math.min(entry.failures++, 6));
    entry.state = 'retrying';
    report({ page: id, slug: entry.slug, state: 'page_retry', retryInMs: ms });
    entry.retryTimer = setTimeout(() => { void start(id, entry); }, ms);
  }
  async function closePage(id: string, reason: string): Promise<void> {
    const entry = pages.get(id);
    if (!entry) return;
    pages.delete(id);
    clearTimeout(entry.retryTimer); entry.lifetime?.abort();
    entry.procTimers?.close(); entry.stopPeerLinks?.(); entry.stopStatus?.(); entry.contentPinner?.close(); entry.pageErrorCollector?.close();
    entry.stopChanges?.();
    try { if (entry.owner && !await supervisor.removePage(id)) await entry.owner.close(); } catch {}
    report({ page: id, slug: entry.slug, state: 'closed', reason });
  }
  async function onHubEvent(event: HubEvent): Promise<void> {
    report({ event: event.kind, page: event.page });
    if (event.kind === 'proc-deadline') {
      await pages.get(event.page)?.procTimers?.wake();
    } else if (event.kind === 'grant') {
      granted?.add(event.page);
      const listed = await workspace.pages();
      if (!listed.some(page => page.id === event.page))
        report({ page: event.page, state: 'granted_unregistered', next: `Register it with tendril page grant <slug> ${event.page}` });
      scheduleRescan();
    } else if (event.kind === 'agents-changed') {
      if (event.data && typeof event.data === 'object') {
        updatePageRoster(event.page, event.data);
      } else {
        scheduleRescan(true);
      }
    } else if (event.kind === 'page-lifecycle') {
      const data = event.data as { lifecycle?: string; reseed?: string } | undefined;
      const lifecycle = data?.lifecycle;
      if (lifecycle === 'archived' || lifecycle === 'host_data_deleted') {
        archived.add(event.page);
        await closePage(event.page, lifecycle);
      } else {
        archived.delete(event.page);
        if (data?.reseed === 'required') reseeding.add(event.page);
        else if (reseeding.delete(event.page) && pages.get(event.page)?.owner?.awaitingRestore) {
          // An owner's device gave the log back: the page opens anew, online
          report({ page: event.page, state: 'reseeded' });
          await closePage(event.page, 'log_restored');
        }
        scheduleRescan();
      }
    } else if (event.kind === 'revoked' || event.kind === 'page-deleted') {
      granted?.delete(event.page);
      await closePage(event.page, event.kind);
    } else if (event.kind === 'outbound-connection-ready') {
      await syncPendingAgentConnections();
    } else if (event.kind === 'outbound-connection-revoked') {
      report({ outbound_connection_revoked: event.data ?? {} });
    }
  }

  let watcher: FSWatcher | undefined, configWatcher: FSWatcher | undefined;
  try {
    // Watch the existing private parent, including when no page directory exists
    // yet. Registration discovers a page; `init` (initialized.json) lets the program open it.
    if (existsSync(workspace.paths.secret)) {
      watcher = watchFiles(workspace.paths.secret, { recursive: true }, (_type: string, name: string | Buffer | null) => {
        const file = String(name ?? '').split(/[\\/]/u).at(-1);
        if (file === 'page.json' || file === 'initialized.json') scheduleRescan();
      });
      watcher.on('error', () => {});
    }
    if (existsSync(workspace.root)) {
      configWatcher = watchFiles(workspace.root, (_type: string, name: string | Buffer | null) => {
        if (String(name ?? '') === 'tendriller.json') scheduleRescan();
      });
      configWatcher.on('error', () => {});
    }
  } catch { /* recursive watches are optional; restart or attach after initialization */ }
  let idleTimer: NodeJS.Timeout | undefined;
  let leaseWatcher: FSWatcher | undefined, leaseSweepTimer: NodeJS.Timeout | undefined;
  let leaseCheckRunning = false, leaseCheckAgain = false;
  async function evaluateLeases(): Promise<void> {
    if (!onDemand || stopping || signal?.aborted) return;
    if (leaseCheckRunning) { leaseCheckAgain = true; return; }
    leaseCheckRunning = true;
    try {
      const { active, evicted } = await sweepLeases(workspace);
      if (evicted.length) report({ state: 'leases_evicted', evicted });
      if (active.length > 0) {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
          report({ state: 'idle_cancelled', activeLeases: active.length });
        }
      } else if (!idleTimer) {
        const grace = Math.max(100, Number(idleGraceMs) || 60_000);
        report({ state: 'idle_countdown', idleGraceMs: grace });
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          void (async () => {
            const recheck = await sweepLeases(workspace);
            if (recheck.active.length === 0 && !stopping && !signal?.aborted) {
              report({ state: 'idle_shutdown', reason: 'no_active_sessions' });
              idleAbort?.abort(Object.assign(Error('All session leases ended'), { code: 'idle_shutdown' }));
            }
          })();
        }, grace);
        idleTimer.unref?.();
      }
    } catch { /* best-effort lease sweep */ } finally {
      leaseCheckRunning = false;
      if (leaseCheckAgain && !stopping && !signal?.aborted) {
        leaseCheckAgain = false;
        void evaluateLeases();
      }
    }
  }
  if (onDemand) {
    await writeDaemonState(workspace, {
      pid: process.pid,
      mode: 'on-demand',
      idleGraceMs: Math.max(100, Number(idleGraceMs) || 60_000),
      startedAt: new Date().toISOString(),
    }).catch(() => {});
    try {
      const dir = leasesDirectory(workspace);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      leaseWatcher = watchFiles(dir, () => { void evaluateLeases(); });
      leaseWatcher.on('error', () => {});
    } catch { /* periodic sweep covers environments without fs.watch */ }
    leaseSweepTimer = setInterval(() => { void evaluateLeases(); }, Math.max(200, Number(leaseSweepMs) || 10_000));
    leaseSweepTimer.unref?.();
  }

  report({ running: true, workspace: workspace.root, agent: workspace.config.agent.id, handle: workspace.config.agent.handle, socket: supervisor.socketPath,
    mode: onDemand ? 'on-demand' : 'standing', ...(onDemand ? { idleGraceMs: Math.max(100, Number(idleGraceMs) || 60_000) } : {}),
    terminal: 'tendril --page <slug> self',
    processLifetime: onDemand ? 'Runs while at least one session lease is active, then stops automatically after the idle grace period.' : 'Until this process stops; pages keep their local data when it is not running.' });
  /** @type {(import('@chronolog/peer-session').ReducerHost & { start?: () => void }) | null} */
  let reducerHost = null;
  try {
    // Run page reducers on dedicated worker threads so long-running folds never stall the
    // attach socket, heartbeats, peer WebRTC links, or sibling pages in this agent process.
    // `deferStart: true` lets initial page opens complete without contending with worker thread startup.
    try {
      const [{ createNodeReducerHostAt }, { setDefaultReducerHost }] = await Promise.all([
        import('@chronolog/peer-session/native'),
        import('@chronolog/peer-session'),
      ]);
      reducerHost = createNodeReducerHostAt({ workerUrl: new URL(import.meta.resolve('@chronolog/peer-session/reducer-worker')), deferStart: true });
      setDefaultReducerHost(reducerHost);
    } catch { /* SEA or constrained environment: keep in-process reducer host */ }
    await rescan({ remote: true });
    reducerHost?.start?.();
    if (onDemand) await evaluateLeases();
    if (!signal?.aborted) await new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }); });
  } finally {
    stopping = true; health.stop(); clearTimeout(rescanTimer); clearInterval(broadcastPollTimer);
    clearTimeout(idleTimer); clearInterval(leaseSweepTimer); leaseWatcher?.close(); watcher?.close(); configWatcher?.close();
    stopEvents(); stopBroadcasts(); stopStatus();
    await Promise.allSettled([...pages.keys()].map(id => closePage(id, 'stopping')));
    if (reducerHost) {
      try {
        const { setDefaultReducerHost } = await import('@chronolog/peer-session');
        setDefaultReducerHost(null);
      } catch { /* ignore */ }
      await reducerHost.close().catch(() => {});
    }
    hub.close(); client.close?.();
    await supervisor.close();
    if (onDemand) await clearDaemonState(workspace, process.pid).catch(() => {});
    report({ running: false });
  }
}

/**
 * The answers of a page's reducers and of its owner's extensions: only the caller knows their shape.
 * `command` and `definition` are there on a page with an application definition. `endpoint` and
 * `endpoints` are probed for, though no current owner's session provides either.
 */
export interface AttachedAnswers {
  query(topic: string, input?: unknown): Promise<unknown>;
  command: BoundApplicationSession['command'];
  readonly definition?: ApplicationDefinition;
  readonly endpoint?: { readonly capabilities?: readonly string[] };
  endpoints?(): Promise<readonly (object | null)[]>;
  readonly extensions: TypedPageExtensions & {
    subscribe(listener: (message: unknown) => void): () => void;
  };
}

/** A page session reached through the owner daemon; which calls succeed depends on the terminal binding's grant. */
export type AttachedSession = NativeAttachedSession & NativeOperationScope
  & Omit<PageOwnerSession, 'query' | 'extensions'> & AttachedAnswers;

export interface AttachPageOptions {
  signal?: AbortSignal;
  context?: Parameters<typeof attachNativeSession>[0]['context'];
  waitMs?: number;
  autoStart?: boolean;
}

export interface AttachedPageHandle {
  session: AttachedSession;
  control: NativeControlProxy;
  rtc?: NativeAttachment<AttachedSession>['rtc'];
  mode: 'attach';
  transport: string;
  detach(): Promise<void>;
}

/**
 * The CLI attach path: authenticate to the local owner daemon and name one page.
 * If no daemon is running yet (or the page profile has not materialized yet), transparently
 * auto-starts `tendril agent run --on-demand` so callers never need a separate terminal.
 */
export async function attachPage(
  workspace: Workspace,
  ref: string | undefined,
  { signal, context, waitMs = 15_000, autoStart = process.env.TENDRIL_NO_AUTO_AGENT !== '1' }: AttachPageOptions = {},
): Promise<AttachedPageHandle> {
  const page = await workspace.page(ref);
  const [{ attachNativeSession }, { readPrivateJson }] = await Promise.all([
    import('@tendriller/core/native-owner'), import('@tendriller/core/ipc')]);
  const readProfile = async (): Promise<{ applicationId: string } | null> => existsSync(join(workspace.paths.owner, `profile-${page.id}.json`))
    ? ((await readPrivateJson(workspace.paths.owner, `profile-${page.id}.json`).catch(() => null)) as { applicationId: string } | null)
    : null;

  let binding = await workspace.attachBinding();
  let profile = await readProfile();
  const reachable = binding && profile ? await isAgentSocketReachable(workspace) : false;

  if ((!binding || !profile || !reachable) && autoStart) {
    await touchLease(workspace, 'cli-attach', {
      create: true,
      host: 'agent',
      slug: page.slug,
      ttlMs: 10 * 60_000,
    }).catch(() => {});
    const started = await ensureAgentRunning(workspace, { idleGraceSec: 120, waitMs, signal });
    if (started.running) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        binding = await workspace.attachBinding();
        profile = await readProfile();
        if (binding && profile) break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
  }

  if (!binding) throw Object.assign(Error('Could not reach the local Tendriller owner daemon. Run `tendril agent run` to inspect startup diagnostics.'), { code: 'OWNER_UNREACHABLE' });
  if (!profile) throw Object.assign(Error(`Page ${page.slug} has not been opened by the local owner daemon yet. Ensure it is initialized, or inspect .tendriller/agent/on-demand.log.`), { code: 'OWNER_UNREACHABLE' });
  // The owner's client, bound to the page's definition when it has one (`connectPageOwner`)
  const token = binding.token, applicationId = profile.applicationId;
  const connect = () => attachNativeSession({ directory: workspace.paths.owner, token, page: page.id, applicationId, ...(context ? { context } : {}), signal });
  const deadline = Date.now() + waitMs;
  let owned: AttachedPageHandle;
  for (;;) {
    try { owned = (await connect()) as AttachedPageHandle; break; }
    catch (error) {
      // The profile on disk is from the program's last run: one that has just started opens its pages after its
      // socket, so give it the same time as a page it never opened before
      if (safeCode(error) !== 'SUPERVISOR_PAGE_UNAVAILABLE' || !autoStart || Date.now() >= deadline || !await agentStartedWithin(workspace, waitMs)) throw error;
      await new Promise(resolve => setTimeout(resolve, 150));
      signal?.throwIfAborted();
    }
  }
  explainCapabilityDenials(owned.session, workspace.paths);
  return owned;
}

/**
 * Name the authority an attached action lacked. The owner reports only `ENDPOINT_CAPABILITY_FORBIDDEN`; this
 * attachment knows its own grant, so a denied request is rethrown naming the method, the capability this
 * terminal was not granted, and how to obtain it. Attachments are never elevated in place.
 */
export function explainCapabilityDenials<S extends { request?: (...args: unknown[]) => unknown; endpoint?: { readonly capabilities?: readonly string[] } }>(
  session: S,
  paths?: { attach: string; owner: string },
): S {
  const request = session?.request;
  if (typeof request !== 'function') return session;
  const known = ATTACH_POLICY.capabilities.filter(name => name !== 'publish');
  const wrapped = async function (method: unknown, ...rest: unknown[]) {
    try { return await request.call(session, method, ...rest); }
    catch (error) {
      if ((error as { code?: string } | undefined)?.code !== 'ENDPOINT_CAPABILITY_FORBIDDEN') throw error;
      const granted = session.endpoint?.capabilities ?? [], missing = known.filter(name => !granted.includes(name));
      throw Object.assign(error as Error, { method: String(method), granted, missingCapabilities: missing,
        message: `ENDPOINT_CAPABILITY_FORBIDDEN: ${String(method)} needs ${missing.length ? (missing.length > 1 ? 'one of ' : '') + missing.map(name => `"${name}"`).join(', ') : 'a capability this terminal was not granted'}, which the agent program's terminal attachment lacks (granted: ${granted.join(', ') || 'none'}).`,
        hint: `The terminal binding keeps the policy it was created with and is never elevated in place. To obtain ${missing.length ? missing.map(name => `"${name}"`).join(' / ') : 'it'}, stop tendril agent run, delete ${paths ? relative(process.cwd(), paths.attach) || paths.attach : '.tendriller/agent/attach.json'} and the "local-terminal" entry in ${paths ? relative(process.cwd(), join(paths.owner, 'bindings.json')) || join(paths.owner, 'bindings.json') : '.tendriller/agent/owner/bindings.json'}, then start tendril agent run again so it creates the binding with the current policy.` });
    }
  };
  try { Object.defineProperty(session, 'request', { value: wrapped, configurable: true, writable: true }); } catch { /* a sealed session keeps the bare code */ }
  return session;
}
