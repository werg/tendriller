import { brand, configureBrand } from "./brand";
import { teamReleaseRequest, renewReleases } from './team-releases';
import { TeamLogs } from './release-log';
import { saveBackup } from './release-backup';
import { pageSummary, persistPageSummary, SUMMARY_METADATA, summaryTableVersion } from './page-summary-cache';
import { WS_FRAME_REQUESTS, recordDoUsage } from './do-quotas';
import { isPublicBudget } from './capacity';
import { releaseAnonymousCreation } from './creation-gate';
import { reconcilePageSessionRevocation } from './page-session-revocation';
import { cleanupPageCustomDomain } from './custom-domains';
import { releaseBlobRef, releaseTreeRoot, setVersionTreeRoot, versionTreeRoot } from './release-tree';
import { isSetupWatch, notifySetupChanged, openSetupHubStream } from './setup-watch';
import { resolveBranchDeliveryForAccount, resolveBranchDeliveryForAnonymous } from './branch-delivery';
import { requireParanoidFor } from './paranoid';
import { isPublicationWatch, notifyPublicationWatchers } from "./publication-watch";
import { EXPIRES as LIFETIME_EXPIRES, ephemeralExpiry, lifetimeChangePending, recoverLifetimeChange } from './lifetime';
import { closeAllHubSubscribers, deleteHubSubscriber, getHubSubscriber, hubStreamKey, listHubSubscribers, type HubStreamDataResult, type HubStreamOpenResult, type HubStreamRef } from './hub-streams';
import { applicationSelection } from '../../contract/application.ts';
import { selectedApplication } from './application';
import { RESOURCE_LIMITS } from '../../contract/limits.ts';
import runtimeRelease from './runtime-release.json';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { accountSuspendedNotice, ownerNotice, reporterAcknowledgement } from './abuse/notices';
import { cloudAgentLeft, cloudAgentToolRequest, mcpRequest, mcpStatelessCommit, mcpStatelessContext } from './mcp-participant';
import { assistantRequest, assistantsWaiting, forgetConnection, noteAssistantChoice } from './assistant-access';
import { nextEventDeadline, runPageEvents } from './mcp-events';
import { acceptWaitSocket, isWaitSocket, WAIT_HEADER } from './mcp-wait-hold';
import { bootstrapStewardPage } from './steward';
import { handleUpstreamNotify, handleUpstreamSubscribe, readPublicUpstreamHead, registerDefaultUpstreamWatch } from './upstream-hints';
import { requireWritesOpen } from './service-state';
import { addActivity, pruneActivity } from './activity';
import { handleAgent } from './agent';
import { Db } from './db';
import { nextProcDeadline, wakeProcAgents } from './proc-deadlines';
import { DeadlineAlarm } from './alarm';
import { endSfuSession, loadSfuSessions, nextSfuDeadline, sweepSfuSessions } from './realtime';
import { admitPageTraffic, admitReads, admitWrites, writeBudgetOf, assetLaneOf, principalDigest, readBudgetOf } from './traffic-budget';
import { requestTiming, withServerTiming } from './server-timing';
import { Transactions, type CommitEffect } from './transactions';
import { copyContent, createVersion, deleteUnreferencedContent, enforceVersionRetention, pinnedPublicationFile, pinnedPublicationGrant, servedVersion, storeContent, storedBytes, takeHeldContent, versionFiles, writeStoredFile, type VersionFile } from './files';
import { HttpError, json, readJson, toErrorResponse } from './http';
import { parseShareExpiry } from './sharing';
import { AGENT_PUBLIC_KEY_RE, AGENT_WRAP_KEY_RE, handleAgentGrants, isCustomAgentProfile, markCustomAgentProfile, mirroredAgents, notifyAgentHub, notifyGrantedAgents, validAgentBio, validAgentHandle, writeLocalGrant } from './agent-grants';
import { AGENT_ID_RE, newLinkId, newPageKey, sha256Hex, safeEqual } from './ids';
import type { Features } from './inject';
import { ACCESS_WRITE_INTERVAL, ACCOUNT_STORAGE_LIMIT, DAY, HOUR, ACTIVE_PAGE_LIMIT, RESIDENT_LIMIT } from './limits';
import { accountLimits } from './service-state';
import { getAccountEntitlements, quotaError } from './billing/entitlements';
import { handlePage, pageAccessDenied } from './page';
import { DEFAULT_TRANSITORY_PARTICIPANT_CAP, handleForkStatusUpdate, parseRoomStyle } from './page-forks';
import { sweepNotaryGarbage } from './log-r2-store';
import { releasePageImages } from './log-builtins';
import { releasePageFiles, storedFileObject } from './shared-files';
import { endSignInKey, settleSignInLink } from './central-access';
import { pageHostKey } from './host-keys';
import { handleHomeDelegationInternal, homeAllowsAccount, nextFollowerDeadline, retryBehindFollowers } from "./home-delegation";
import { handleGuardianInternal } from "./home-guardians";
import { logWire, deliverPushedSignal, pushSignal, noteAuthorityMark, holdSignalLease, signalLeaseRenewAt, handleNotaryControl, refreshNotaryProjection, checkLogInvite, logBranchState, pageLogId, pageLogParanoid, closeLogSignalSocket, evictLogServiceHost, handleLogService, handleLogSignalMessage, handleOwnerLogProxy, isLogSignalSocket, anchorDutyDue, runPageAnchorDuty, logServicePerfCounters as perfCounters } from './log-service';
import { serveIconBlob } from './page-icon';
import { isEmojiIcon } from './pwa';
import { endOrgVisit, endedVisit, endedVisitError, accountVerifiedGroups, invitedAccounts, matchingPageGroupRule, namedOrgGroups, noteLetIn } from './groups/org-groups';
import { membershipEndsAt, noteInvited } from './groups/org-members';
import { agentPageApi, barePageUrl, openPageUrl, pageUrl, publicBase } from './urls';
import { AGENT_HEADER, AGENT_SCOPES, AGENT_SCOPES_HEADER, accountIsPageMember, requireNotRemoved, agentScopes, authenticateAgent, authenticateLocalPage, currentPrincipal, pagePolicy, readPageSession, requireAgentScope } from './access';
import { agentPageSummary } from './agent';
import { claimCreatorAgents } from './agents';
import { reserveActiveSlot, runQuotaCheck } from './page-lifecycle';
import { archivedError, autoRestore, completeReseedIfReady, handleLifecycle, hostDataDeleted, isArchived, lastActiveAt, noteActivity } from './page-archive';
import type { Role } from '../../contract/index.ts';
export type { Role } from '../../contract/index.ts';

export interface Link {
  id: string;
  key: string;
  role: Role;
  label: string | null;
  expected_email?: string | null;
  created_at: number;
  expires_at: number | null;
  created_by_agent?: number;
}

type ForkFile = VersionFile & { risk: number; blobRef?: string };

const releaseBlobRefCache = new Map<string, string>();
function cacheReleaseBlobRef(hash: string, ref: string): void {
  if (releaseBlobRefCache.size >= 512) {
    const oldest = releaseBlobRefCache.keys().next().value;
    if (oldest !== undefined) releaseBlobRefCache.delete(oldest);
  }
  releaseBlobRefCache.set(hash, ref);
}

async function copyForkAssets(t: Tendril, sourceId: string, files: readonly ForkFile[], options: { pageLimit?: number | null; adoptPublic?: boolean } = {}) {
  const versionMap = new Map<string, VersionFile>();
  const entries: Record<string, string> = Object.create(null);
  const assets = new Map<string, ForkFile>();
  const configs: ForkFile[] = [];
  for (const file of files) {
    if (file.path === "configuration.json") { configs.push(file); continue; }
    const prior = assets.get(file.hash);
    if (prior && prior.size !== file.size) throw new HttpError(409, "fork_asset_corrupt", "Inconsistent source file sizes.");
    if (!prior) assets.set(file.hash, file);
    versionMap.set(file.path, { path: file.path, hash: file.hash, type: file.type, size: file.size });
  }

  // Batch-adopt public shared files in one D1 round trip before copying any unshared leftovers.
  const lacking = options.adoptPublic
    ? new Set(await takeHeldContent(t, [...assets.keys()], { pageLimit: options.pageLimit, principal: null }))
    : null;

  const refs = new Map<string, string>();
  async function copy(file: ForkFile) {
    if (!lacking || lacking.has(file.hash)) {
      await copyContent(t, { sourceId, hash: file.hash, size: file.size, type: file.type, riskScore: file.risk }, options);
    }
    if (typeof file.blobRef === "string" && /^cas:sha256-[0-9a-f]{64}$/u.test(file.blobRef)) {
      cacheReleaseBlobRef(file.hash, file.blobRef);
      refs.set(file.hash, file.blobRef);
      return;
    }
    const cachedRef = releaseBlobRefCache.get(file.hash);
    if (cachedRef) {
      refs.set(file.hash, cachedRef);
      return;
    }
    const object = await storedFileObject(t.env, t.tid, file.hash);
    if (!object) throw new HttpError(409, "fork_asset_missing", `The copied file ${file.path} is no longer stored.`);
    const ref = releaseBlobRef(new Uint8Array(await object.arrayBuffer()));
    cacheReleaseBlobRef(file.hash, ref);
    refs.set(file.hash, ref);
  }

  // Computing release refs buffers complete bodies. Give a large file its own
  // wave and let every in-flight reservation settle before returning a failure.
  const pending = [...assets.values()];
  for (let i = 0; i < pending.length;) {
    const start = i;
    let bytes = 0;
    while (i < pending.length && i - start < 12) {
      const size = pending[i]!.size;
      if (i > start && bytes + size > 8 * 1024 * 1024) break;
      bytes += size;
      i++;
    }
    const results = await Promise.allSettled(pending.slice(start, i).map(copy));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  for (const file of versionMap.values()) entries[file.path] = refs.get(file.hash)!;
  return { versionMap, entries, configs };
}

async function readForkConfiguration(t: Tendril, sourceId: string, file: ForkFile) {
  if (file.size > 256 * 1024) throw new HttpError(409, "fork_configuration_invalid", "The published configuration is too large.");
  const object = await storedFileObject(t.env, sourceId, file.hash);
  if (!object) throw new HttpError(409, "fork_asset_missing", "The published configuration is no longer stored.");
  const text = await object.text();
  let decoded: Record<string, unknown>;
  try { decoded = JSON.parse(text); }
  catch { throw new HttpError(409, "fork_configuration_invalid", "Invalid configuration JSON."); }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new HttpError(409, "fork_configuration_invalid", "Expected a configuration object.");
  }
  const { applicationId: _a, page_url: _p, pageId: _i, authority: _au, blueprint: _b, forkHandoff: _f, expiresAt: _e, upstreamStart: _s, ...rest } = decoded;
  return rest;
}

/** When this isolate loaded the Worker module (first page object constructed here is the isolate's cold start). */
const isolateLoadedAt = Date.now();
let isolatePages = 0;

/** How long after its last cleanup a page nobody used in between is cleaned again. */
const IDLE_CLEANUP = 30 * DAY, CLEANUP_RESTS = 'cleanup_rests';

export class Tendril extends DurableObject<Env> {
  declare public env: Env;
  declare public ctx: DurableObjectState<{}>;
  db: Db;
  private transactions: Transactions;
  private alarms: DeadlineAlarm;
  private handlingAlarm = false;
  private mcpTail: Promise<unknown> = Promise.resolve();
  contentOperations = new Map<string, Promise<unknown>>();
  private ownerClaimTail: Promise<void> = Promise.resolve();
  /** Test hook: milliseconds added to the clock. */
  skew = 0;
  /** Cold-start facts reported once, on this object's first request (`Server-Timing` + one log line). */
  private coldStart: { readonly constructedAt: number; readonly constructMs: number; readonly isolateMs: number; readonly freshIsolate: boolean } | null;

  constructor(ctx: DurableObjectState, env: Env) {
    const constructedAt = Date.now();
    super(ctx, env);
    configureBrand(env);
    this.db = new Db(ctx.storage, (key, changed) => {
      if (changed && SUMMARY_METADATA.has(key)) this.summaryGeneration++;
      if (key !== 'current') return;
      notifyPublicationWatchers(this);
      this.afterCommit(() => notifyGrantedAgents(this, 'publication', { version: this.db.get('current', 0) }));
    });
    this.db.init();
    this.syncedSummaryVersion = this.summaryVersion();
    this.transactions = new Transactions(ctx.storage, () => this.db.clearCache(), work => ctx.waitUntil(work));
    this.alarms = new DeadlineAlarm(ctx.storage);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    const freshIsolate = isolatePages++ === 0;
    this.coldStart = { constructedAt, constructMs: Date.now() - constructedAt, isolateMs: constructedAt - isolateLoadedAt, freshIsolate };
  }

  now(): number {
    return Date.now() + this.skew;
  }

  transaction<T>(write: () => T): T { return this.transactions.run(write); }

  afterCommit(effect: CommitEffect): void { this.transactions.afterCommit(effect); }

  get tid(): string {
    return this.db.get<string>("id", "");
  }

  exists(): boolean {
    return this.tid !== "";
  }

  /** When an ad hoc page was last used, with at most one timestamp write per minute. */
  recordAccess(): void {
    if (!this.db.get<string | null>("owner_account", null)
      || this.db.get<string>("lifetime", "ad_hoc") !== "ad_hoc") return;
    // Rounded up: a page never reads as idle for longer than it was.
    const through = (Math.floor(this.now() / ACCESS_WRITE_INTERVAL) + 1) * ACCESS_WRITE_INTERVAL;
    if (this.db.get<number>("last_access", 0) < through) this.db.set("last_access", through);
  }

  async checkPagePolicy(visitor: string | null = null, sessionHash: string | null = null) {
    const status = await pagePolicy(this, visitor, sessionHash);
    if (status === "page" && this.db.get<string | null>("owner_account", null)) {
      this.db.set("disabled", true);
      this.db.set("disabled_at", this.db.get<number | null>("disabled_at", null) ?? this.now());
      this.scheduleAlarm();
    }
    return status;
  }

  // ---------------------------------------------------------------- dispatch

  /** Agent admission precedes handling; page and log admission charge after authentication. */
  private async admitTraffic(kind: string): Promise<void> {
    if (kind !== "agent" && kind !== "mcp") return;
    await admitPageTraffic(this.env, this.tid, this.db.get<string | null>("owner_account", null));
  }

  serializeMcp<T>(work: () => Promise<T>): Promise<T> {
    const result = this.mcpTail.then(work);
    this.mcpTail = result.catch(() => {});
    return result;
  }

  private summaryGeneration = 0;
  private syncedSummaryVersion = '';
  private summaryTail: Promise<void> = Promise.resolve();

  private summaryVersion() { return `${this.summaryGeneration}:${summaryTableVersion(this)}`; }
  private async syncSummaryChange(): Promise<void> {
    const version = this.summaryVersion();
    if (version === this.syncedSummaryVersion) return;
    this.syncedSummaryVersion = version;
    const write = this.summaryTail.then(async () => {
      const owner = this.db.get<string | null>('owner_account', null);
      if (owner && this.exists()) await persistPageSummary(this.env, this.tid, owner, await pageSummary(this, true));
    });
    this.summaryTail = write.catch(error => { this.syncedSummaryVersion = ''; console.error('Page summary sync failed', error); });
    await this.summaryTail;
  }

  // Bill cumulative counters once even when events interleave across awaits. Per-client debt
  // excludes rows already charged by another completed event and excludes cold-start work.
  private billedReads = 0;
  private billedWrites = 0;
  private meterEvent(principal: string | null, ephemeralWs = false, wait = false) {
    const beforeRead = this.db.rowsRead, beforeWritten = this.db.rowsWritten;
    const owner = this.db.get<string | null>('owner_account', null);
    return () => {
      const rowsRead = this.db.rowsRead - beforeRead, rowsWritten = this.db.rowsWritten - beforeWritten;
      const deltaRead = this.db.rowsRead - this.billedReads;
      const deltaWritten = this.db.rowsWritten - this.billedWrites;
      if (principal) {
        readBudgetOf(this).charge(principal, Math.min(rowsRead, deltaRead));
        writeBudgetOf(this).charge(principal, Math.min(rowsWritten, deltaWritten));
      }
      // Listening is free (mcp-wait-hold.ts): the few rows it read go with the next request's
      if (wait) return { rowsRead, rowsWritten };
      this.billedReads = this.db.rowsRead; this.billedWrites = this.db.rowsWritten;
      const chargedTarget = principal && isPublicBudget(principal)
        ? principal
        : (owner ?? this.db.get<string | null>('owner_account', null));
      void recordDoUsage(this, chargedTarget,
        { requests: ephemeralWs ? WS_FRAME_REQUESTS : 1, rowsRead: deltaRead, rowsWritten: deltaWritten });
      return { rowsRead, rowsWritten };
    };
  }

  async fetch(req: Request): Promise<Response> {
    const release = /^team-releases\/([a-z2-7]{12})$/.exec(this.ctx.id.name ?? '');
    if (release) return teamReleaseRequest(this, req, release[1]!);
    // The Worker names the page log's authority it last committed (internal: clients' x-tendril-*
    // headers are stripped): the relay reloads its copy of the log's head on a change
    noteAuthorityMark(this, req.headers.get('x-tendril-authority'));
    if (new URL(req.url).pathname === '/log/push-signal' && req.method === 'POST') {
      const {logId,signal} = logWire.decode(await req.text()) as {logId:string;signal:Parameters<typeof pushSignal>[2]};
      await deliverPushedSignal(this,logId,signal);
      return new Response(null,{status:204});
    }
    const timing = requestTiming(req);
    const started = Date.now();
    const cold = this.coldStart;
    this.coldStart = null;
    if (cold) {
      // Object construction (storage init) and the wait from construction to this first request.
      timing.add("do-construct", cold.constructMs, cold.freshIsolate ? "fresh isolate" : "warm isolate");
      timing.add("do-first-request", started - cold.constructedAt);
    }
    // Charge the storage rows this request read to its principal and the page (traffic-budget.ts),
    // only for client-metered request kinds (never billing internal/lifecycle/steward routes).
    const kind = new URL(req.url).pathname.split("/")[1] ?? "";
    const metered = READ_METERED_KINDS.has(kind);
    const principal = readPrincipal(req), finish = this.meterEvent(metered ? principal : null, false, req.headers.get(WAIT_HEADER) === '1');
    let res: Response;
    // The log service's queue (one run at a time, every request behind it): how long runs held it
    // while this request was served, and the object's worst wait and hold so far (docs/PERFORMANCE.md)
    const queueBefore = kind === "log" ? perfCounters() : null;
    try { res = await this.handle(req, principal); }
    finally {
      await this.syncSummaryChange();
      const meter = finish();
      timing.describe('do-ops', `r=${meter.rowsRead},w=${meter.rowsWritten}`);
      if (queueBefore !== null) {
        const queue = perfCounters(), delta = (name: string) => (queue[name] ?? 0) - (queueBefore[name] ?? 0);
        timing.add("svc-hold", Math.round(delta("service.queue.hold.ms")), `runs=${delta("service.queue.runs")}`);
        timing.add("svc-hold-max", Math.round(queue["service.queue.hold.maxMs"] ?? 0));
        timing.add("svc-wait-max", Math.round(queue["service.queue.wait.maxMs"] ?? 0));
      }
    }
    const total = Date.now() - started;
    timing.add("object", total);
    if (cold) {
      console.info(JSON.stringify({
        event: "page_cold_start", freshIsolate: cold.freshIsolate, isolateAgeMs: cold.isolateMs, constructMs: cold.constructMs,
        firstRequestMs: started - cold.constructedAt, handleMs: total, status: res.status,
      }));
    }
    return withServerTiming(res, timing);
  }

  private async handle(req: Request, principal: string): Promise<Response> {
    const url = new URL(req.url);
    const kind = url.pathname.split("/")[1] ?? "";
    try {
      if (kind === "create") return await this.create(req);
      if (kind === "create-owned") return await this.createOwned(req);
      if (kind === "create-transitory") return await this.createTransitory(req);
      if (!this.exists()) {
        if (kind === "page") return pageAccessDenied(401);
        throw new HttpError(404, "not_found", "No such tendril");
      }
      if (this.db.get<boolean>(CLEANUP_RESTS, false)) { this.db.del(CLEANUP_RESTS); this.db.set('next_cleanup', this.now() + DAY); this.scheduleAlarm(); }
      // Lifecycle (archive/purge/start-over) and owner deletion must stay reachable
      // even when the page's R2 notary manifest is unreadable or incompatible.
      if (kind === "lifecycle") return await handleLifecycle(this, req, url);
      if (
        url.pathname === "/account/delete" &&
        req.method === "POST" &&
        req.headers.get("x-account-id") &&
        req.headers.get("x-account-id") === this.db.get<string | null>("owner_account", null)
      ) {
        await this.destroy();
        return json({ ok: true });
      }
      if (
        url.pathname === "/transitory/delete" &&
        req.method === "POST" &&
        this.db.get<string | null>("owner_account", null) === null &&
        req.headers.get("x-parent-id") &&
        req.headers.get("x-parent-id") === this.db.get<string | null>("parent_id", null)
      ) {
        await this.destroy();
        return json({ ok: true });
      }
      if (kind === "agent" && req.method === "DELETE" && decodeURIComponent(req.headers.get("x-tendril-rest") ?? "") === "") {
        const agentPrincipal = authenticateAgent(this, req);
        requireAgentScope(agentPrincipal, "host:manage");
        // Early (before the log manifest is read), but under the same admission as every agent
        // call: a held page, or a suspended owner's, is not the agent's to delete
        await this.admitTraffic(kind);
        if (this.db.get<string | null>("owner_account", null) && await this.checkPagePolicy() === "page") {
          throw new HttpError(403, "disabled", "This tendril is unavailable");
        }
        if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This tendril is unavailable");
        await this.destroy();
        return new Response(null, { status: 204 });
      }
      // Internal / asset routes that never depend on projected notary state skip the R2 manifest read
      // (`sync-authority` reads it itself, after the answer to a join).
      if (['/log/check-link', '/log/anchor-due', '/log/guest-upload', '/log/sync-authority'].includes(url.pathname)) return await handleNotaryControl(this, req, url.pathname);
      // Stateless outer-Worker MCP context/commit RPCs only touch DO SQLite (skip R2 manifest projection).
      if (kind === 'mcp' && req.method === 'POST' && url.pathname === '/mcp/stateless-context') return await mcpStatelessContext(this, req);
      if (kind === 'mcp' && req.method === 'POST' && url.pathname === '/mcp/stateless-commit') { const response = await mcpStatelessCommit(this, req); noteActivity(this); return response; }
      if (kind === "upstream" && url.pathname === "/upstream/notify" && req.method === "POST") {
        return await handleUpstreamNotify(this, req);
      }
      if (kind === "fork-status" && req.method === "POST") return json(handleForkStatusUpdate(this, await readJson(req, 16 * 1024)));
      if (kind === "icon-blob" && (req.method === "GET" || req.method === "HEAD")) {
        if (this.db.get<boolean>("disabled", false)) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
        const parts = url.pathname.split("/");
        const tag = decodeURIComponent(parts[2] ?? "");
        const file = decodeURIComponent(parts[3] ?? "");
        return await serveIconBlob(this, tag, file, req.method === "HEAD");
      }
      await refreshNotaryProjection(this);
      if (url.pathname === '/log/check-session') return await handleNotaryControl(this,req,url.pathname);
      if (kind === "steward" && url.pathname === "/steward/bootstrap" && req.method === "POST") {
        return await bootstrapStewardPage(this, req);
      }
      if (kind === "upstream" && url.pathname === "/upstream/public-head" && req.method === "GET") {
        return await readPublicUpstreamHead(this, url.searchParams.get("branch") || "main");
      }
      if (kind === "upstream" && url.pathname === "/upstream/subscribe" && req.method === "POST") {
        return await handleUpstreamSubscribe(this, req);
      }
      // Between a Personal Home's object and its account's pages' objects (home-delegation.ts)
      if (kind === "home-delegation") return await handleHomeDelegationInternal(this, req, url);
      // A trusted contact's Home reaching this Personal Home's log (home-guardians.ts)
      if (kind === "home-guardian") return await handleGuardianInternal(this, req, url);
      // Internal DO-to-DO Cloud Agent tool bridge (cloud-agents/extension.ts -> mcp-participant.ts)
      if (kind === "cloud-agent" && url.pathname === "/cloud-agent/tool" && req.method === "POST") {
        return await cloudAgentToolRequest(this, req);
      }
      if (kind === "cloud-agent" && url.pathname === "/cloud-agent/left" && req.method === "POST") return await cloudAgentLeft(this, req);
      if (kind === "remix-source" && req.method === "GET") return await this.remixSource(req);
      // Client traffic in read debt waits (429 + Retry-After) before it reads anything more.
      // Never block hub stream cleanup (`/hub/stream/close`) or we leak subscriber rows.
      if (READ_METERED_KINDS.has(kind) && url.pathname !== "/hub/stream/close") {
        admitReads(readBudgetOf(this), principal);
        admitWrites(writeBudgetOf(this), principal);
      }
      await this.admitTraffic(kind);
      if (kind === "agent" || kind === "page" || kind === "claim" || kind === "log") {
        await recoverLifetimeChange(this);
        const owner = this.db.get<string | null>("owner_account", null);
        // A Team's session withdrawal only removes access (a held page takes it too); its own read
        // of the page's row is the one it needs
        if (owner && kind !== "page" && url.pathname !== "/claim/check" && url.pathname !== "/claim/team-revoke") {
          if (await this.checkPagePolicy() === "page") {
            throw new HttpError(403, "disabled", "This tendril is unavailable");
          }
        }
      }
      if (this.db.get<boolean>("disabled", false) && (kind === "agent" || kind === "page")) {
        if (kind === "page") return pageAccessDenied(403);
        throw new HttpError(403, "disabled", "This tendril is unavailable");
      }
      if (kind === "log") {
        if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This tendril is unavailable");
        if (isArchived(this)) throw archivedError(this);
        const res = await handleLogService(this, req, url);
        if (res.ok && url.pathname !== "/log/capabilities") noteActivity(this);
        // A device restored the page log whose host copy was deleted (or its release is served again)
        if (hostDataDeleted(this)) completeReseedIfReady(this);
        return res;
      }
      // Request handlers record activity only after their admission succeeds.
      if (kind === "claim") return await this.handleClaim(req, url);
      if (kind === "abuse" && url.pathname === "/abuse/report" && req.method === "POST") {
        const body = await readJson(req, 4096);
        if ((body.source !== "external" && body.source !== "page") ||
          (body.account_id !== null && typeof body.account_id !== "string") ||
          typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 2000) throw new HttpError(400, "bad_request");
        await this.recordReport(body.source, body.account_id, body.reason.trim());
        return json({ ok: true });
      }
      if (kind === "abuse" && url.pathname === "/abuse/state" && req.method === "POST") {
        const body = await readJson(req, 4096);
        if (body.disabled !== true && body.disabled !== false) throw new HttpError(400, "bad_request");
        this.db.set("disabled", body.disabled);
        if (body.disabled) this.db.set("disabled_at", this.db.get<number | null>("disabled_at", null) ?? this.now());
        else this.db.del("disabled_at");
        if (body.disabled) {
          for (const ws of this.ctx.getWebSockets()) ws.close(4003, "page held");
          closeAllHubSubscribers(this, 4003, "page held");
        }
        this.scheduleAlarm();
        return json({ ok: true });
      }
      if (kind === "abuse" && url.pathname === "/abuse/preview" && req.method === "GET") {
        return json({ id: this.tid, name: this.db.get("name", "Tendril"),
          versions: this.db.all("SELECT version, created_at, risk_score, risk_flags FROM versions ORDER BY version DESC LIMIT 20"),
          files: this.db.all("SELECT version, path, type, size FROM version_files ORDER BY version DESC, path LIMIT 200"),
          activity: this.db.all("SELECT ts, kind, summary FROM activity ORDER BY seq DESC LIMIT 30") });
      }
      // An archived page serves no passive streams or hosted MCP calls until restored.
      if (isArchived(this) && (kind === 'mcp' || kind === 'mcp-wait' || (kind === 'hub' && url.pathname === '/hub/stream/open'))) throw archivedError(this);
      if (kind === 'hub' && req.method === 'POST') return await this.handleHubStream(req, url);
      if (kind === 'mcp-wait') return await acceptWaitSocket(this, req, url);
      if (kind === 'mcp' && req.method === 'POST' && url.pathname !== '/mcp') return await assistantRequest(this, req, url.pathname);
      if (kind === 'mcp' && req.method === 'POST') { const response = await mcpRequest(this, req); noteActivity(this); return response; }
      if (kind === 'agent-grant') return await handleAgentGrants(this, req, url);
      if (kind === 'org-departure' && req.method === 'POST') {
        const b = await readJson(req, 1024);
        if (typeof b.account_id !== "string") throw new HttpError(400, "bad_request", "account_id is required");
        return json({ ended: await endOrgVisit(this, b.account_id) });
      }
      if (kind === 'agent-summary') {
        const agentId = req.headers.get(AGENT_HEADER) ?? '';
        if (!AGENT_ID_RE.test(agentId)) throw new HttpError(400, 'invalid_agent');
        return json(agentPageSummary(this, agentId));
      }
      if (kind === "account" && req.headers.get("x-account-id") && req.headers.get("x-account-id") === this.db.get<string | null>("owner_account", null)) {
        if (url.pathname === "/account/summary" && req.method === "GET") {
          const summary = await pageSummary(this);
          if (req.headers.has('x-tendril-summary-backfill')) {
            await persistPageSummary(this.env, this.tid, req.headers.get('x-account-id')!, summary, true);
          }
          return json(summary);
        }
        if (url.pathname === "/account/assistants-waiting" && req.method === "GET") return json({ accounts: await assistantsWaiting(this) });
        if (url.pathname === "/account/host-key" && (req.method === "GET" || req.method === "DELETE")) return pageHostKey(this, req);
        if (url.pathname === "/account/subdomain" && req.method === "POST") {
          const body = await readJson(req, 4096);
          const next = body.subdomain === null ? null : typeof body.subdomain === "string" ? body.subdomain.trim().toLowerCase() || null : undefined;
          if (next === undefined) throw new HttpError(400, "bad_request", "Expected { subdomain: string | null }");
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${req.headers.get("x-account-id")}`;
          const revision = typeof body.revision === "number" && Number.isSafeInteger(body.revision) ? body.revision : 0;
          const prev = this.activeSubdomain();
          this.transaction(() => {
            if (revision < this.db.get<number>("subdomain_revision", 0)) return;
            this.db.set("subdomain_revision", revision);
            if (next === null) this.db.del("subdomain");
            else this.db.set("subdomain", next);
            if (prev !== next) {
              addActivity(this, {
                kind: "subdomain",
                summary: next
                  ? `Set named subdomain to ${next}.${this.env.PAGE_BASE_DOMAIN}`
                  : `Removed named subdomain${prev ? ` (${prev}.${this.env.PAGE_BASE_DOMAIN})` : ""}`,
                by,
              });
            }
          });
          return json({
            id: this.tid,
            subdomain: this.activeSubdomain(),
            page_url: this.mainPageUrl(),
            open_url: this.mainOpenUrl(),
            bare_url: this.barePageUrl(),
            fallback_page_url: this.mainPageUrl({ fallback: true }),
            fallback_bare_url: this.barePageUrl({ fallback: true }),
          });
        }
        if (url.pathname === "/account/activity" && req.method === "GET") return json({
          events: this.db.all("SELECT ts, kind, summary FROM activity ORDER BY seq DESC LIMIT 200"),
        });
        if (url.pathname === "/account/export" && req.method === "GET") return json({
          id: this.tid, name: this.db.get("name", "Tendril"), lifetime: this.db.get("lifetime", "ad_hoc"),
          versions: this.db.all("SELECT version, created_at, message FROM versions ORDER BY version"),
          version_files: this.db.all("SELECT version, path, hash, type, size FROM version_files ORDER BY version, path"),
          stored_files: this.db.all("SELECT hash, size FROM stored_files ORDER BY hash"),
        });
        // The page log as its owner's Home reaches it (home-account-api.ts `account/t/<page>/log/*`)
        if (url.pathname === "/account/trust-version" && req.method === "POST") {
          const body = await readJson(req, 1024);
          const version = typeof body.version === "number" && Number.isSafeInteger(body.version) && body.version > 0 ? body.version : 0;
          if (!version || !this.db.one("SELECT 1 FROM versions WHERE version = ?", version)) {
            throw new HttpError(404, "not_found", "No such publication version");
          }
          const accountId = req.headers.get("x-account-id")!;
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${accountId}`;
          this.transaction(() => {
            this.db.run("INSERT OR IGNORE INTO trusted_versions (account_id, version) VALUES (?, ?)", accountId, version);
            addActivity(this, { kind: "trust_version", summary: `Trusted publication version ${version}`, by });
          });
          return json({ ok: true, version });
        }
        if (url.pathname === "/account/display-link" && req.method === "POST") {
          const body = await readJson(req, 4096);
          const accountId = req.headers.get("x-account-id")!;
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${accountId}`;
          if (body.op === "create") {
            const label = typeof body.label === "string" ? body.label.trim().slice(0, 100) || null : null;
            const link = await this.createLink("display", label, parseShareExpiry(body.expires_in), false, () => {
              const total = this.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM links")?.n ?? 0;
              if (total >= 50) throw new HttpError(429, "link_limit", "At most 50 links are allowed per page");
            });
            addActivity(this, { kind: "link_created", summary: `Created display link${label ? ` (${label})` : ""}`, by });
            return json({
              id: link.id,
              role: link.role,
              label: link.label,
              expires_at: link.expires_at,
              url: pageUrl(this.env, this.tid, link.key, this.activeSubdomain()),
            }, 201);
          }
          if (body.op === "revoke") {
            const linkId = typeof body.link_id === "string" ? body.link_id.trim() : "";
            const existing = this.db.one<{ role: string }>("SELECT role FROM links WHERE id = ?", linkId);
            if (!existing || existing.role !== "display") throw new HttpError(404, "not_found", "No such display link");
            this.transaction(() => {
              this.db.run("DELETE FROM links WHERE id = ?", linkId);
              this.db.run("DELETE FROM guest_accounts WHERE link_id = ?", linkId);
              addActivity(this, { kind: "link_revoked", summary: `Revoked display link ${linkId}`, by });
            });
            return json({ ok: true, revoked: linkId });
          }
          throw new HttpError(400, "bad_request", "op must be create or revoke");
        }
        if (url.pathname === "/account/guest-decision" && req.method === "POST") {
          const body = await readJson(req, 2048);
          const guestAccount = typeof body.account_id === "string" ? body.account_id.trim() : "";
          const linkId = typeof body.link_id === "string" ? body.link_id.trim() : "";
          const decision = body.decision;
          if (!guestAccount || !linkId || (decision !== "approve" && decision !== "decline")) {
            throw new HttpError(400, "bad_request", "Expected { account_id, link_id, decision: 'approve' | 'decline' }");
          }
          const exists = this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = ? AND approved = 0", guestAccount, linkId);
          if (!exists) throw new HttpError(404, "not_found", "No pending guest request");
          const accountId = req.headers.get("x-account-id")!;
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${accountId}`;
          this.transaction(() => {
            this.db.run("UPDATE guest_accounts SET approved = ? WHERE account_id = ? AND link_id = ?", decision === "approve" ? 1 : -1, guestAccount, linkId);
            addActivity(this, { kind: "guest_decision", summary: `${decision === "approve" ? "Approved" : "Declined"} pending guest`, by });
          });
          return json({ ok: true, account_id: guestAccount, link_id: linkId, decision });
        }
        if (url.pathname === "/account/agent-policy" && req.method === "POST") {
          const body = await readJson(req, 1024);
          if (typeof body.allow_member_agents !== "boolean") {
            throw new HttpError(400, "bad_request", "Expected { allow_member_agents: boolean }");
          }
          const allow = body.allow_member_agents;
          const accountId = req.headers.get("x-account-id")!;
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${accountId}`;
          this.transaction(() => {
            this.db.set("allow_member_agents", allow);
            addActivity(this, { kind: "agent_policy", summary: allow ? "Allowed members to invite their own agents" : "Disabled member-invited agents", by });
          });
          return json({ allow_member_agents: allow });
        }
        if (url.pathname === "/account/mcp-disconnect" && req.method === "POST") {
          const body = await readJson(req, 8192);
          const grantId = typeof body.grant_id === "string" ? body.grant_id.trim() : "";
          if (!grantId) throw new HttpError(400, "bad_request", "Expected { grant_id }");
          const accountId = req.headers.get("x-account-id")!;
          const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : `owner:${accountId}`;
          const missing = () => new HttpError(404, "not_found", "No such MCP connection on this page");
          // `with_access`: it lost all the account's pages, not this one (assistant-access.ts `setPageAccess`).
          // Else the removal is noted first, so that no call connects it again meanwhile
          if (body.with_access !== true) {
            if (!this.db.one("SELECT 1 AS x FROM mcp_connections WHERE grant_id=?", grantId)) throw missing();
            await noteAssistantChoice(this, grantId, true);
          }
          if (!forgetConnection(this, grantId, { by, ...(typeof body.public_key === "string" ? { key: body.public_key } : {}) })) throw missing();
          return json({ ok: true, disconnected: grantId });
        }
        if (url.pathname.startsWith("/account/log/")) {
          if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This page is unavailable");
          return handleOwnerLogProxy(this, req, url.pathname.slice("/account/log/".length), req.headers.get("x-account-id") ?? "");
        }
        if (url.pathname === "/account/invite" && req.method === "POST") {
          await requireWritesOpen(this.env);
          if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This page is unavailable");
          const accountId = req.headers.get("x-account-id")!;
          const owns = () => {
            if (this.db.get<string | null>("owner_account", null) !== accountId) throw new HttpError(403, "forbidden");
          };
          const body = await readJson(req, 4096);
          if (body.role !== "guest" && body.role !== "display") throw new HttpError(400, "bad_request", "role must be guest or display");
          const label = typeof body.label === "string" ? body.label.trim().slice(0, 100) || null : null;
          const email = validOptionalEmail(body.email);
          const view = typeof body.view === "string" ? body.view.trim() || null : null;
          if (body.branch !== undefined && body.branch !== null) throw new HttpError(400, "branch_route_on_log", "A link's branch is a signed route on the page log: create the link, then route it (tendril --page <slug> source branch route link:<id> <branch>)");
          // Agents the owner trusts come this way too: letting the host keep a key is for the page itself
          if (body.role === "guest") await settleSignInLink(this, body.keys, false);
          const link = await this.createLink(body.role, label, parseShareExpiry(body.expires_in), false, () => {
            owns();
            const total = this.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM links")?.n ?? 0;
            if (total >= 50) throw new HttpError(429, "link_limit", "At most 50 links are allowed per page");
          }, email, view);
          addActivity(this, { kind: "link", summary: `Created ${body.role} link${label ? ` (${label})` : ""}${email ? ` for ${email}` : ""}`, by: `owner:${accountId}` });
          return json(this.renderLink(link), 201);
        }
      }
      if (kind === "agent") {
        if (req.method !== "GET" && req.method !== "HEAD") await requireWritesOpen(this.env);
        await this.agentLifecycle(req, url);
        const response = await handleAgent(this, req, url);
        if (hostDataDeleted(this)) completeReseedIfReady(this);
        return response;
      }
      if (kind === "page") {
        const response = await handlePage(this, req, url);
        if (hostDataDeleted(this)) completeReseedIfReady(this);
        return response;
      }
      throw new HttpError(404, "not_found");
    } catch (err) {
      return toErrorResponse(err);
    }
  }

  /**
   * Agent requests on an archived page: reads report the lifecycle; participation
   * (sync, peers, application, publication) by a granted agent restores the page when
   * the account has active headroom. Everything else waits for an explicit restore.
   */
  private async agentLifecycle(req: Request, url: URL): Promise<void> {
    const rest = url.pathname.split("/").slice(2).join("/");
    if (!isArchived(this)) {
      if (rest !== "" || req.method !== "GET") noteActivity(this);
      return;
    }
    if (rest === "" && (req.method === "GET" || req.method === "HEAD")) return;
    if (/^(sync|peers|application|publication)(\/|$)/.test(rest)) {
      if (await autoRestore(this, `agent:${req.headers.get(AGENT_HEADER) ?? ''}`)) return;
    }
    throw archivedError(this);
  }

  /** Stateless DO-to-DO virtual stream endpoints called by AgentHub. */
  private async handleHubStream(req: Request, url: URL): Promise<Response> {
    if (url.pathname === '/hub/stream/close') {
      const body = await readJson(req, 64 * 1024);
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      const connId = typeof body.connId === 'string' ? body.connId : '';
      if (!AGENT_ID_RE.test(agentId) || !connId) throw new HttpError(400, 'bad_request');
      const filter = Array.isArray(body.streams) ? new Set(body.streams.filter((v: unknown): v is number => Number.isInteger(v))) : null;
      const rows = listHubSubscribers(this).filter(sub => sub.agentId === agentId && sub.connId === connId && (!filter || filter.has(sub.streamId)));
      for (const sub of rows) deleteHubSubscriber(this, sub.key);
      return json({ closed: rows.length });
    }
    if (url.pathname === '/hub/stream/data') {
      const body = await readJson(req, 1024 * 1024 + 4096);
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      const connId = typeof body.connId === 'string' ? body.connId : '';
      const s = body.s;
      if (!AGENT_ID_RE.test(agentId) || !connId || !Number.isInteger(s)) throw new HttpError(400, 'bad_request');
      const key = hubStreamKey(agentId, connId, s as number);
      const sub = getHubSubscriber(this, key);
      if (!sub) return json({ close: { code: 1011, reason: 'stream_unknown' } } satisfies HubStreamDataResult);
      // Every hub stream (setup watch) is receive-only.
      deleteHubSubscriber(this, sub.key);
      return json({ close: { code: 1008, reason: 'Setup watch is receive-only' } } satisfies HubStreamDataResult);
    }
    if (url.pathname === '/hub/stream/open') {
      await this.admitTraffic('agent');
      await recoverLifetimeChange(this);
      const owner = this.db.get<string | null>('owner_account', null);
      if (owner && await this.checkPagePolicy() === 'page') {
        throw new HttpError(403, 'disabled', 'This tendril is unavailable');
      }
      if (this.db.get<boolean>('disabled', false)) {
        throw new HttpError(403, 'disabled', 'This tendril is unavailable');
      }
      const body = await readJson(req, 16 * 1024);
      const connId = typeof body.connId === 'string' ? body.connId : '';
      const s = body.s;
      const path = typeof body.path === 'string' ? body.path : '';
      const protocols = Array.isArray(body.protocols) ? body.protocols.filter((p: unknown): p is string => typeof p === 'string') : [];
      if (!connId || !Number.isInteger(s)) throw new HttpError(400, 'bad_request');
      const principal = authenticateAgent(this, req);
      this.recordAccess();
      const baseRef: Omit<HubStreamRef, 'kind'> = {
        key: hubStreamKey(principal.agentId, connId, s as number),
        agentId: principal.agentId,
        connId,
        streamId: s as number,
      };
      let result: HubStreamOpenResult;
      if (path === 'setup/watch') {
        result = await openSetupHubStream(this, protocols, principal, { ...baseRef, kind: 'setup-watch' });
      } else {
        throw new HttpError(404, 'not_found');
      }
      return json(result);
    }
    throw new HttpError(404, 'not_found');
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const principal = socketPrincipal(ws), finish = this.meterEvent(principal, true);
    try {
      try { admitReads(readBudgetOf(this), principal); admitWrites(writeBudgetOf(this), principal); }
      catch { ws.close(1013, 'Storage budget reached; reconnect shortly'); return; }
      if (isWaitSocket(ws)) { ws.close(1008, 'Waits are receive-only'); return; }
      if (isSetupWatch(ws)) { ws.close(1008, 'Setup watch is receive-only'); return; }
      if (isPublicationWatch(ws)) { ws.close(1008, "Publication watch is receive-only"); return; }
      if (isLogSignalSocket(ws)) { await handleLogSignalMessage(this, ws, message); return; }
      ws.close(1008, 'Unsupported participant transport');
    } finally { finish(); }
  }
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    if (isLogSignalSocket(ws)) { closeLogSignalSocket(this, ws, code === 1005 || code === 1006 ? 1000 : code, reason); return; }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason); } catch {}
  }
  async webSocketError(ws: WebSocket): Promise<void> {
    if (isLogSignalSocket(ws)) { closeLogSignalSocket(this, ws, 1011, 'Signal socket failed'); return; }
    try { ws.close(1011, "Participant transport failed"); } catch {}
  }

  // ---------------------------------------------------------------- create / adopt

  /**
   * Called by the service router after it indexed the page in D1. The creating
   * agent receives the full creator grant; a claimed agent's page starts owned.
   */
  private async create(req: Request): Promise<Response> {
    if (this.exists()) throw new HttpError(409, "exists");
    const id = req.headers.get("x-tendril-id")!;
    const agentId = req.headers.get(AGENT_HEADER) ?? "", publicKey = req.headers.get("x-tendril-agent-key") ?? "";
    const wrapKey = req.headers.get("x-tendril-agent-wrap-key") ?? "";
    if (!AGENT_ID_RE.test(agentId) || !AGENT_PUBLIC_KEY_RE.test(publicKey) || !AGENT_WRAP_KEY_RE.test(wrapKey)) throw new HttpError(400, "invalid_agent");
    const handle = validAgentHandle(req.headers.get("x-tendril-agent-handle") ?? "");
    const rawBio = req.headers.get("x-tendril-agent-bio") ?? "";
    let decodedBio = rawBio;
    try { decodedBio = decodeURIComponent(rawBio); } catch { /* keep raw if not URI-encoded */ }
    const bio = validAgentBio(decodedBio);
    const account = req.headers.get("x-account-id");
    const body = await readJson(req, 64 * 1024);
    const name = body.name === undefined ? "Tendril" : validName(body.name);
    let icon: string | null = null;
    if (body.icon !== undefined && body.icon !== null) {
      if (typeof body.icon !== "string" || body.icon.length > 512 || !(/^https:\/\/\S+$/.test(body.icon) || isEmojiIcon(body.icon))) {
        throw new HttpError(400, "bad_request", "icon must be a single emoji or an https URL");
      }
      icon = body.icon;
    }
    let themeColor: string | null = null;
    if (body.theme_color !== undefined && body.theme_color !== null) {
      if (typeof body.theme_color !== "string" || !/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(body.theme_color)) {
        throw new HttpError(400, "bad_request", "theme_color must be a CSS color like #336699");
      }
      themeColor = body.theme_color;
    }
    const owner = account ? null : validIntendedOwner(body.owner);
    const label = account ? await this.env.ACCOUNTS.prepare("SELECT login FROM identities WHERE account_id = ? ORDER BY created_at LIMIT 1")
      .bind(account).first<{ login: string }>() : null;
    const now = this.now();
    const key = newPageKey(), keyHash = await sha256Hex(key);
    const grant = this.transaction(() => {
      this.db.set("id", id);
      this.db.set("log_cas_r2_only", true);
      this.db.set("name", name);
      if (icon !== null) this.db.set("icon", icon);
      if (themeColor !== null) this.db.set("theme_color", themeColor);
      if (owner) this.db.set("intended_owner", owner);
      if (account) {
        this.db.set("owner_account", account);
        this.db.set("claimed_at", now);
        if (label) this.db.set("owner_label", label.login.slice(0, 80));
      }
      this.db.set("lifetime", "ad_hoc");
      this.db.set("application", applicationSelection(body.application ?? { id: Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("") }));
      if (body.application !== undefined) this.db.set("application_pinned", true);
      this.db.set("created_at", now);
      this.db.set("next_cleanup", now + DAY);
      this.db.run(
        "INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at) VALUES ('l_main', ?, ?, 'owner', 'main', ?, NULL)",
        key, keyHash, now,
      );
      addActivity(this, { kind: "created", summary: `Tendril "${name}" created by @${handle}` });
      if (req.headers.get("x-tendril-agent-custom-profile") === "1") {
        markCustomAgentProfile(this, agentId, true);
      }
      const rawScopeHeader = req.headers.get(AGENT_SCOPES_HEADER);
      const initialScopes = rawScopeHeader ? agentScopes(rawScopeHeader.split(/\s+/).filter(Boolean)) : [...AGENT_SCOPES];
      return writeLocalGrant(this, agentId, handle, bio, publicKey, wrapKey, initialScopes, "creator");
    });
    if (account) this.recordAccess();
    this.scheduleAlarm();
    return json({ ...this.pageResult(), scopes: grant.scopes, revision: grant.revision, granted_by: grant.granted_by, agent_handle: grant.handle, agent_bio: grant.bio, custom_handle: isCustomAgentProfile(this, agentId) }, 201);
  }

  /**
   * Owner-direct page creation with zero agent required (`allocatePage` in owner-pages.ts:
   * forks, remixes). `copyFrom` names another page's current publication files;
   * they are copied by content hash (R2 to R2) and `configuration.json` is rewritten to bind
   * the new `applicationId`, `page_url`, optional authority hint and fork handoff.
   */
  private async createOwned(req: Request): Promise<Response> {
    if (this.exists()) throw new HttpError(409, "exists");
    const id = req.headers.get("x-tendril-id") ?? "";
    const account = req.headers.get("x-account-id") ?? "";
    if (!id || !account) throw new HttpError(400, "bad_request", "Missing page ID or owner account");
    const body = await readJson(req, 512 * 1024);
    const name = body.name === undefined ? "New Page" : validName(body.name);
    const authorityHint = body.authorityHint && typeof body.authorityHint === "object" ? body.authorityHint : null;
    const activitySummary = typeof body.activitySummary === "string" && body.activitySummary.trim()
      ? body.activitySummary.trim().slice(0, 200)
      : `Page "${name}" created from dashboard`;
    const copyFrom = body.copyFrom as { sourceId?: unknown; entry?: unknown; files?: unknown; upstream?: unknown } | undefined;
    const files = copyFrom ? copyFrom.files : [];
    if (copyFrom !== undefined && (typeof copyFrom.sourceId !== "string" || !/^[a-z2-7]{12}$/.test(copyFrom.sourceId) || !Array.isArray(files) ||
        (files as Array<Record<string, unknown>>).some(f => !f || typeof f.path !== "string" || typeof f.type !== "string" ||
          typeof f.hash !== "string" || !/^[0-9a-f]{64}$/.test(f.hash) || typeof f.size !== "number" || typeof f.risk !== "number")))
      throw new HttpError(400, "invalid_copy_source");
    const entry = typeof copyFrom?.entry === "string" && copyFrom.entry ? copyFrom.entry : "index.html";
    // "Use this app": the page's source will build on the app's page (its owner's device starts it)
    const useApp = body.useApp && typeof body.useApp === "object" ? body.useApp as { from: string; log: string; config?: string } : null;
    const now = this.now();

    const label = await this.env.ACCOUNTS.prepare("SELECT login FROM identities WHERE account_id = ? ORDER BY created_at LIMIT 1")
      .bind(account).first<{ login: string }>();
    const key = newPageKey(), keyHash = await sha256Hex(key);
    if (body.applicationId !== undefined && (typeof body.applicationId !== 'string' || !/^[0-9a-f]{64}$/.test(body.applicationId))) throw new HttpError(400, 'application_id_invalid');
    const appId = typeof body.applicationId === 'string' ? body.applicationId : Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");

    const iconVal = typeof body.icon === "string" && body.icon.length <= 512 && (/^https:\/\/\S+$/.test(body.icon) || isEmojiIcon(body.icon))
      ? body.icon : null;
    const themeColorVal = typeof body.theme_color === "string" && /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(body.theme_color)
      ? body.theme_color : null;

    this.transaction(() => {
      this.db.set("id", id);
      this.db.set("log_cas_r2_only", true);
      this.db.set("name", name);
      if (iconVal !== null) this.db.set("icon", iconVal);
      if (themeColorVal !== null) this.db.set("theme_color", themeColorVal);
      this.db.set("owner_account", account);
      this.db.set("claimed_at", now);
      if (copyFrom && typeof copyFrom.sourceId === "string" && /^[a-z2-7]{12}$/u.test(copyFrom.sourceId)) {
        this.db.set("parent_id", copyFrom.sourceId);
      }
      if (body.publicRead === true) this.db.set("open_readers", true);
      if (label) this.db.set("owner_label", label.login.slice(0, 80));
      this.db.set("lifetime", "ad_hoc");
      this.db.set("application", applicationSelection({ id: appId }));
      this.db.set("created_at", now);
      this.db.set("next_cleanup", now + DAY);
      this.db.run(
        "INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at) VALUES ('l_main', ?, ?, 'owner', 'main', ?, NULL)",
        key, keyHash, now,
      );
      addActivity(this, { kind: "created", summary: activitySummary, by: `owner:${account}` });
    });

    const pageUrlValue = this.mainPageUrl();
    let version = 0;
    const copied = (files ?? []) as ForkFile[];
    if (copyFrom && copied.length > 0) {
      const sourceId = copyFrom.sourceId as string;
      const ent = await getAccountEntitlements(this.env, account, now).catch(() => null);
      const pageLimit = ent?.quotas.pageStorageBytes;
      const { versionMap, entries, configs } = await copyForkAssets(this, sourceId, copied, { pageLimit });
      for (const file of configs) {
        const appConfig = await readForkConfiguration(this, sourceId, file);
        const existingParams = appConfig.params && typeof appConfig.params === "object" && !Array.isArray(appConfig.params)
          ? appConfig.params as Record<string, unknown>
          : {};
        const forkUpstream = copyFrom.upstream && typeof copyFrom.upstream === "object" && !Array.isArray(copyFrom.upstream)
          ? copyFrom.upstream as Record<string, unknown>
          : null;
        if (useApp) {
          // The app's own page may have been opened with a setting, or follow a template: neither is this page's
          delete appConfig.config;
          delete existingParams.upstream;
          Object.assign(appConfig, { privateLog: true, params: existingParams, ...(useApp.config !== undefined ? { config: useApp.config } : {}),
            upstreamStart: { from: useApp.from, log: useApp.log, title: name } });
        }
        const bytes = new TextEncoder().encode(JSON.stringify({
          ...appConfig,
          applicationId: appId,
          page_url: pageUrlValue,
          ...(body.publicRead === true ? { privateLog: false } : {}),
          ...(forkUpstream ? { params: { ...existingParams, upstream: forkUpstream } } : {}),
          ...(authorityHint ? { authority: authorityHint } : {}),
          ...(body.forkHandoff ? { forkHandoff: body.forkHandoff } : {}),
        }, null, 2) + "\n");
        const stored = await storeContent(this, bytes.slice().buffer, file.type, { pageLimit });
        versionMap.set(file.path, { path: file.path, hash: stored.hash, type: file.type, size: stored.size });
        entries[file.path] = releaseBlobRef(bytes);
      }
      if (!versionMap.has(entry)) throw new HttpError(400, "entry_missing", `Entry file ${entry} missing from copied files`);
      await createVersion(this, versionMap, null, `owner:${account}`, {
        entry,
        beforeCommit: async () => {},
        commit: v => { version = v; setVersionTreeRoot(this, v, releaseTreeRoot(entries)); },
      });
      if (copyFrom.upstream && typeof copyFrom.upstream === "object" && typeof (copyFrom.upstream as Record<string, unknown>).url === "string") {
        const up = copyFrom.upstream as Record<string, unknown>;
        await registerDefaultUpstreamWatch(this, {
          id: "upstream",
          url: String(up.url),
          logId: typeof up.logId === "string" ? up.logId : null,
          branch: typeof up.branch === "string" ? up.branch : "main",
          baseReleaseRev: typeof up.baseReleaseRev === "number" ? up.baseReleaseRev : null,
          baseTreeRoot: typeof up.baseTreeRoot === "string" ? up.baseTreeRoot : null,
        }, { paranoid: body.defaultParanoid === true }).catch(() => {});
      }
    } else {
      if (authorityHint) this.db.set("pending_authority_hint", authorityHint);
    }
    this.recordAccess();
    this.scheduleAlarm();
    return json({ id, name, page_url: pageUrlValue, open_url: this.mainOpenUrl(), version, application: { id: appId },
      lifetime: "ad_hoc", expires_at: null }, 201);
  }

  /**
   * Anonymous transitory shared room creation (`allocateTransitoryFork` in owner-pages.ts):
   * unowned ephemeral (24h) fork of a public page with open or invite-only (closed) access,
   * soft simultaneous participant cap, immediately in shared mode, reporting live metadata
   * and participant count back to its parent page.
   */
  private async createTransitory(req: Request): Promise<Response> {
    if (this.exists()) throw new HttpError(409, "exists");
    const id = req.headers.get("x-tendril-id") ?? "";
    if (!id) throw new HttpError(400, "bad_request", "Missing page ID");
    const body = await readJson(req, 512 * 1024);
    const name = body.name === undefined ? "Shared Room" : validName(body.name);
    const description = typeof body.description === "string" && body.description.trim()
      ? body.description.trim().slice(0, 240)
      : null;
    const style = parseRoomStyle(body.style) ?? null;
    const visibility = body.visibility === "closed" ? "closed" : "open";
    const participantCap = typeof body.participantCap === "number" && Number.isSafeInteger(body.participantCap)
      && body.participantCap >= 2 && body.participantCap <= 64
      ? body.participantCap
      : DEFAULT_TRANSITORY_PARTICIPANT_CAP;
    const parentId = typeof body.parentId === "string" && /^[a-z2-7]{12}$/u.test(body.parentId) ? body.parentId : null;
    const parentOrigin = typeof body.parentOrigin === "string" && /^https?:\/\/\S+$/u.test(body.parentOrigin) ? body.parentOrigin.slice(0, 256) : null;
    const copyFrom = body.copyFrom as { sourceId?: unknown; entry?: unknown; files?: unknown; upstream?: unknown } | undefined;
    const files = copyFrom ? copyFrom.files : [];
    if (copyFrom !== undefined && (typeof copyFrom.sourceId !== "string" || !/^[a-z2-7]{12}$/.test(copyFrom.sourceId) || !Array.isArray(files) ||
        (files as Array<Record<string, unknown>>).some(f => !f || typeof f.path !== "string" || typeof f.type !== "string" ||
          typeof f.hash !== "string" || !/^[0-9a-f]{64}$/.test(f.hash) || typeof f.size !== "number" || typeof f.risk !== "number")))
      throw new HttpError(400, "invalid_copy_source");
    const entry = typeof copyFrom?.entry === "string" && copyFrom.entry ? copyFrom.entry : "index.html";
    const now = this.now();
    const expiresAt = typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt) && body.expiresAt > now
      ? body.expiresAt
      : now + DAY;
    const key = newPageKey(), keyHash = await sha256Hex(key);
    if (body.applicationId !== undefined && (typeof body.applicationId !== "string" || !/^[0-9a-f]{64}$/.test(body.applicationId))) {
      throw new HttpError(400, "application_id_invalid");
    }
    const appId = typeof body.applicationId === "string"
      ? body.applicationId
      : Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    const iconVal = typeof body.icon === "string" && body.icon.length <= 512 && (/^https:\/\/\S+$/.test(body.icon) || isEmojiIcon(body.icon))
      ? body.icon : null;
    const themeColorVal = typeof body.theme_color === "string" && /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(body.theme_color)
      ? body.theme_color : null;

    this.transaction(() => {
      this.db.set("id", id);
      this.db.set("log_cas_r2_only", true);
      this.db.set("name", name);
      if (description !== null) this.db.set("description", description);
      if (style !== null) this.db.set("room_style", style);
      this.db.set("room_visibility", visibility);
      this.db.set("participant_cap", participantCap);
      if (parentId !== null) this.db.set("parent_id", parentId);
      if (parentOrigin !== null) this.db.set("parent_origin", parentOrigin);
      if (iconVal !== null) this.db.set("icon", iconVal);
      if (themeColorVal !== null) this.db.set("theme_color", themeColorVal);
      this.db.set("owner_account", null);
      this.db.set("open_readers", visibility === "open");
      this.db.set("open_writers", true);
      this.db.set("lifetime", "ephemeral");
      this.db.set(LIFETIME_EXPIRES, expiresAt);
      this.db.set("application", applicationSelection({ id: appId }));
      this.db.set("created_at", now);
      this.db.set("next_cleanup", now + DAY);
      this.db.run(
        "INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at) VALUES ('l_main', ?, ?, 'owner', 'main', ?, NULL)",
        key, keyHash, now,
      );
      addActivity(this, { kind: "created", summary: `Transitory shared room "${name}" created`, by: "anonymous" });
    });

    const pageUrlValue = this.mainPageUrl();
    const bareUrlValue = this.barePageUrl();
    let version = 0;
    const copied = (files ?? []) as ForkFile[];
    if (copyFrom && copied.length > 0) {
      const sourceId = copyFrom.sourceId as string;
      const { versionMap, entries, configs } = await copyForkAssets(this, sourceId, copied, { adoptPublic: true });
      for (const file of configs) {
        const appConfig = await readForkConfiguration(this, sourceId, file);
        const existingParams = appConfig.params && typeof appConfig.params === "object" && !Array.isArray(appConfig.params)
          ? appConfig.params as Record<string, unknown>
          : {};
        const bytes = new TextEncoder().encode(JSON.stringify({
          ...appConfig,
          applicationId: appId,
          page_url: pageUrlValue,
          privateLog: false,
          transitoryRoom: true,
          expiresAt,
          params: {
            ...existingParams,
            title: name,
            ...(description ? { description } : {}),
            ...(style ? { roomStyle: style } : {}),
            roomVisibility: visibility,
            initialScope: "shared",
            demoMode: true,
            transitoryRoom: true,
            participantCap,
            ...(parentOrigin ? { parentOrigin } : {}),
          },
          ...(body.forkHandoff ? { forkHandoff: body.forkHandoff } : {}),
        }, null, 2) + "\n");
        const stored = await storeContent(this, bytes.slice().buffer, file.type);
        versionMap.set(file.path, { path: file.path, hash: stored.hash, type: file.type, size: stored.size });
        entries[file.path] = releaseBlobRef(bytes);
      }
      if (!versionMap.has(entry)) throw new HttpError(400, "entry_missing", `Entry file ${entry} missing from copied files`);
      await createVersion(this, versionMap, null, "anonymous", {
        entry,
        beforeCommit: async () => {},
        commit: v => { version = v; setVersionTreeRoot(this, v, releaseTreeRoot(entries)); },
      });
    }
    this.recordAccess();
    this.scheduleAlarm();
    return json({
      id,
      name,
      page_url: pageUrlValue,
      bare_url: bareUrlValue,
      invite_url: pageUrlValue,
      open_url: visibility === "open" ? bareUrlValue : pageUrlValue,
      version,
      application: { id: appId },
      lifetime: "ephemeral",
      expires_at: expiresAt,
    }, 201);
  }

  /** Public publication metadata for a copy (never private ops, keys, or envelopes). */
  private async remixSource(req: Request): Promise<Response> {
    const requester = req.headers.get("x-account-id") ?? "";
    const hasHandoff = req.headers.get("x-fork-handoff") === "1";
    const transitoryFork = req.headers.get("x-transitory-fork") === "1";
    const owner = this.db.get<string | null>("owner_account", null);
    const openReaders = this.db.get<boolean>("open_readers", false);
    if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This page is unavailable");
    if (transitoryFork) {
      if (!openReaders) {
        throw new HttpError(403, "forbidden", "Transitory shared rooms can only be created from a public page.");
      }
    } else if (!requester || (requester !== owner && !openReaders)) {
      throw new HttpError(403, "forbidden", "Only the owner (or any signed-in user on a public page) can copy this page.");
    }
    // A room copies what its creator may read: the branch the page routes them to, under its read rules
    const branchState = await logBranchState(this);
    const delivery = transitoryFork && !requester
      ? resolveBranchDeliveryForAnonymous(this, branchState, null)
      : resolveBranchDeliveryForAccount(this, branchState, requester, null);
    if (!delivery.allowed) {
      throw new HttpError(delivery.status, delivery.code, delivery.message);
    }
    const v = servedVersion(this, delivery.branch);
    if (v <= 0) throw new HttpError(409, "not_published", "Publish a version before copying this page.");
    const rawFiles = this.db.all<{ path: string; hash: string; type: string; size: number; risk: number }>(`SELECT f.path, f.hash, f.type, f.size, COALESCE(s.risk_score, 0) AS risk FROM version_files f
      LEFT JOIN stored_files s ON s.hash = f.hash WHERE f.version = ? ORDER BY f.path`, v);
    if (!hasHandoff && rawFiles.some(f => f.path === "shell.mjs")) {
      throw new HttpError(409, "encrypted_remix_requires_page", "This page uses an encrypted app release and cannot be copied from the dashboard. Open the page to make a copy.");
    }
    // Memoize per-version releaseBlobRefs once on the source DO so forks adopting public files
    // perform zero R2 body reads on copyForkAssets.
    const blobRefKey = `blob_refs:${v}`;
    let blobRefs = this.db.get<Record<string, string> | null>(blobRefKey, null);
    if (!blobRefs) {
      const unique = new Map<string, { hash: string; size: number }>();
      for (const f of rawFiles) if (f.path !== "configuration.json" && !unique.has(f.hash)) unique.set(f.hash, { hash: f.hash, size: f.size });
      const computed: Record<string, string> = {};
      const pending = [...unique.values()];
      for (let i = 0; i < pending.length;) {
        const start = i;
        let bytes = 0;
        while (i < pending.length && i - start < 12) {
          if (i > start && bytes + pending[i]!.size > 8 * 1024 * 1024) break;
          bytes += pending[i]!.size;
          i++;
        }
        await Promise.all(pending.slice(start, i).map(async ({ hash }) => {
          const cached = releaseBlobRefCache.get(hash);
          if (cached) { computed[hash] = cached; return; }
          const obj = await storedFileObject(this.env, this.tid, hash);
          if (!obj) return;
          const ref = releaseBlobRef(new Uint8Array(await obj.arrayBuffer()));
          cacheReleaseBlobRef(hash, ref);
          computed[hash] = ref;
        }));
      }
      if (Object.keys(computed).length === unique.size) {
        this.db.set(blobRefKey, computed);
      }
      blobRefs = computed;
    }
    const files = rawFiles.map(f => ({ ...f, ...(blobRefs?.[f.hash] ? { blobRef: blobRefs[f.hash] } : {}) }));
    const ver = this.db.one<{ entry: string | null }>("SELECT entry FROM versions WHERE version = ?", v);
    const upstreamTreeRoot = versionTreeRoot(this, v);
    return json({
      id: this.tid,
      owner: requester === owner,
      name: this.db.get("name", "Tendril"),
      icon: this.db.get<string | null>("icon", null),
      theme_color: this.db.get<string | null>("theme_color", null),
      entry: ver?.entry || "index.html",
      files,
      upstream: openReaders ? {
        name: this.db.get("name", "upstream"),
        kind: "tendril",
        url: this.barePageUrl(),
        logId: pageLogId(this),
        branch: delivery.branch || "main",
        baseReleaseRev: v,
        ...(upstreamTreeRoot ? { baseTreeRoot: upstreamTreeRoot } : {}),
        policy: "prompt",
      } : null,
    });
  }

  /** The agent-facing description of a newly created page. Contains no credential. */
  pageResult() {
    const application = selectedApplication(this);
    const claimed = this.db.get<string | null>("owner_account", null) !== null;
    const subdomain = this.activeSubdomain();
    return {
      id: this.tid,
      name: this.db.get("name", "Tendril"),
      subdomain,
      page_url: this.mainPageUrl(),
            open_url: this.mainOpenUrl(),
      bare_url: this.barePageUrl(),
      fallback_page_url: this.mainPageUrl({ fallback: true }),
      api: agentPageApi(this.env, this.tid),
      lifetime: this.db.get("lifetime", "ad_hoc"),
      claimed,
      expires_at: this.expiresAt(),
      application,
      agent_md: `${publicBase(this.env)}/agent.md`,
      build_guide: `${publicBase(this.env)}/docs/BUILD_AN_APP.md`,
      next_step: claimed
        ? "This page is already owned by your account. Configure authority, publish the signed app and give the owner page_url."
        : "Prepare and publish the signed app now; do not wait for claim. Give the human owner page_url. Their sign-in within 24 hours claims this page and this agent for their account.",
    };
  }

  activeSubdomain(): string | null {
    return this.db.get<string | null>("subdomain", null);
  }

  mainLink(): Link | null {
    return this.db.cached('links:main-row', () => {
      const row = this.db.one<Link>("SELECT * FROM links WHERE id = 'l_main'");
      return row ? Object.freeze(row) : null;
    }, ['links']);
  }

  mainPageUrl(options?: { fallback?: boolean }): string {
    const key = this.db.cached('links:main-key', () =>
      this.db.one<{ key: string }>("SELECT key FROM links WHERE id = 'l_main'")!.key, ['links']);
    return pageUrl(this.env, this.tid, key, options?.fallback ? null : this.activeSubdomain());
  }

  /** The first-open link for the main page link (`openPageUrl`): the sign-in step, then `mainPageUrl`. */
  mainOpenUrl(): string {
    const key = this.db.cached('links:main-key', () =>
      this.db.one<{ key: string }>("SELECT key FROM links WHERE id = 'l_main'")!.key, ['links']);
    return openPageUrl(this.env, this.tid, key, this.activeSubdomain());
  }

  barePageUrl(options?: { fallback?: boolean }): string {
    return barePageUrl(this.env, this.tid, options?.fallback ? null : this.activeSubdomain());
  }

  async pageSession(req: Request): Promise<{ account_id: string; role: Role } | null> {
    return readPageSession(this, req);
  }

  async recordReport(source: "page" | "external", accountId: string | null, reason: string): Promise<void> {
    const now = this.now();
    await this.env.ACCOUNTS.prepare("INSERT INTO reports (id, tendril_id, account_id, source, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), this.tid, accountId, source, reason, now).run();
    if (accountId) {
      const count = await this.env.ACCOUNTS.prepare("SELECT COUNT(*) AS n FROM reports WHERE tendril_id = ? AND account_id = ? AND created_at > ?")
        .bind(this.tid, accountId, now - DAY).first<{ n: number }>();
      if (count?.n === 1) this.ctx.waitUntil(reporterAcknowledgement(this.env, accountId, this.tid));
    }
    const index = await this.env.ACCOUNTS.prepare("SELECT owner_account, creator_ip FROM tendrils WHERE id = ?")
      .bind(this.tid).first<{ owner_account: string | null; creator_ip: string | null }>();
    if (!index) return;
    if (!index.owner_account) {
      if (index.creator_ip) await this.env.ACCOUNTS.prepare("INSERT OR REPLACE INTO blocks (kind, value, reason, expires_at) VALUES ('ip', ?, 'reported unclaimed tendril', ?)")
        .bind(index.creator_ip, now + DAY).run();
      await this.env.ACCOUNTS.prepare("INSERT INTO audit_log (id, actor, action, subject, reason, created_at) VALUES (?, 'automatic', 'delete_unclaimed', ?, ?, ?)")
        .bind(crypto.randomUUID(), this.tid, `Reported via ${source}`, now).run();
      await this.destroy();
      return;
    }
    if (this.db.get<boolean>("disabled", false)) return;
    const rows = await this.env.ACCOUNTS.prepare(`SELECT DISTINCT r.account_id FROM reports r
      JOIN accounts a ON a.id = r.account_id WHERE r.tendril_id = ? AND r.disqualified = 0 AND r.created_at > ?
      AND a.created_at < ? AND r.account_id != ?`)
      .bind(this.tid, now - DAY, now - 7 * DAY, index.owner_account).all<{ account_id: string }>();
    const reporters = new Set<string>();
    for (const row of rows.results) {
      const invited = this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ?", row.account_id);
      reporters.add(invited ? "owner_invitees" : row.account_id);
    }
    if (reporters.size >= 3) await this.hold("Three established-account reports within 24 hours");
  }

  async hold(reason: string): Promise<void> {
    if (this.db.get<boolean>("disabled", false)) return;
    const now = this.now();
    const owner = this.db.get<string | null>("owner_account", null);
    await this.env.ACCOUNTS.batch([
      this.env.ACCOUNTS.prepare("UPDATE tendrils SET state = 'held' WHERE id = ?").bind(this.tid),
      this.env.ACCOUNTS.prepare("INSERT INTO audit_log (id, actor, action, subject, reason, created_at) VALUES (?, 'automatic', 'hold', ?, ?, ?)")
        .bind(crypto.randomUUID(), this.tid, reason, now),
    ]);
    this.db.set("disabled", true);
    this.db.set("disabled_at", now);
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "page held");
    closeAllHubSubscribers(this, 4003, "page held");
    this.scheduleAlarm();
    addActivity(this, { kind: "disabled", summary: `Page held: ${reason}` });
    if (!owner) return;
    this.ctx.waitUntil(ownerNotice(this.env, owner, this.tid, "held", reason));
    const holds = await this.env.ACCOUNTS.prepare(`SELECT COUNT(DISTINCT a.subject) AS n FROM audit_log a
      JOIN tendrils t ON t.id = a.subject WHERE a.action = 'hold' AND a.created_at > ?
      AND t.owner_account = ? AND t.state = 'held'`)
      .bind(now - 30 * DAY, owner).first<{ n: number }>();
    if ((holds?.n ?? 0) < 3) return;
    const suspended = await this.env.ACCOUNTS.prepare("UPDATE accounts SET suspended_at = ? WHERE id = ? AND suspended_at IS NULL RETURNING id")
      .bind(now, owner).first();
    if (!suspended) return;
    await this.env.ACCOUNTS.batch([
      this.env.ACCOUNTS.prepare("INSERT INTO audit_log (id, actor, action, subject, reason, created_at) VALUES (?, 'automatic', 'suspend', ?, ?, ?)")
        .bind(crypto.randomUUID(), owner, "Three unreversed holds within 30 days", now),
    ]);
    this.ctx.waitUntil(accountSuspendedNotice(this.env, owner, "Three unreversed holds within 30 days"));
    // The D1 trigger queues every page. Reconciliation retries Durable Object closure.
  }

  /** Count distinct visitors on young pages without retaining raw IP addresses. */
  async recordVisitorSignal(kind: "guest" | "display", value: string): Promise<void> {
    if (!value || !this.db.get<string | null>("owner_account", null) ||
      this.db.get<number>("created_at", 0) <= this.now() - 7 * DAY) return;
    const salt = this.db.get<string | null>("signal_salt", null) ?? newPageKey();
    if (!this.db.get<string | null>("signal_salt", null)) this.db.set("signal_salt", salt);
    const hash = await sha256Hex(`${salt}:${value}`);
    const since = this.now() - 10 * 60_000;
    this.db.run("DELETE FROM visitor_signals WHERE first_seen < ?", since);
    this.db.run("INSERT OR IGNORE INTO visitor_signals (kind, value_hash, first_seen) VALUES (?, ?, ?)", kind, hash, this.now());
    const count = this.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM visitor_signals WHERE kind = ? AND first_seen >= ?", kind, since)?.n ?? 0;
    const limit = kind === "guest" ? 8 : 20;
    if (count >= limit) await this.hold(kind === "guest"
      ? "Eight distinct guest sign-ins within ten minutes on a young tendril"
      : "Twenty distinct display visitors within ten minutes on a young tendril");
  }

  private async handleClaim(req: Request, url: URL): Promise<Response> {
    if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled", "This tendril is unavailable");
    if (url.pathname === "/claim/agent-owner" && req.method === "POST") {
      // Internal only: an agent this page's creator grant names was just claimed by
      // signing in to another of its pages. The ordinary owner claim still checks the
      // intended owner email against the same signed-in identities.
      const agentId = req.headers.get(AGENT_HEADER) ?? "";
      const b = await readJson(req, 8192);
      const creator = this.db.one<{ granted_by: string }>("SELECT granted_by FROM agent_grants WHERE agent_id = ?", agentId);
      if (creator?.granted_by !== "creator" || typeof b.account_id !== "string" || !Array.isArray(b.identities)) throw new HttpError(403, "forbidden");
      if (this.db.get<string | null>("owner_account", null)) return json({ role: "owner", claimed: false });
      const claim = this.ownerClaimTail.then(() => this.claimOwner(b.account_id as string, b.identities as unknown[]));
      this.ownerClaimTail = claim.then(() => undefined, () => undefined);
      return claim;
    }
    if (url.pathname === "/claim/bare-info" && req.method === "GET") {
      return json({
        claimed: !!this.db.get<string | null>("owner_account", null),
        open_readers: this.db.get<boolean>("open_readers", false),
      });
    }
    if (url.pathname === "/claim/invite" && req.method === "POST") return this.claimInvite(req);
    const bare = req.headers.get("x-tendril-bare") === "1";
    const key = req.headers.get("x-tendril-key") ?? "";
    const link = bare ? this.mainLink() : await this.linkForKey(key);
    if (!link) throw new HttpError(404, "not_found", "Unknown or expired link");
    if (url.pathname === "/claim/info" && req.method === "GET") {
      return json({ claimed: !!this.db.get<string | null>("owner_account", null),
        expected: link.role === "guest" ? maskOwner(link.expected_email ?? null) : maskOwner(this.db.get<string | null>("intended_owner", null)),
        role: link.role });
    }
    if (url.pathname === "/claim/guest-status" && req.method === "GET") {
      if (link.role !== "guest") throw new HttpError(403, "forbidden");
      const account = req.headers.get("x-account-id");
      if (!account) throw new HttpError(403, "forbidden");
      const row = this.db.one<{ approved: number }>("SELECT approved FROM guest_accounts WHERE account_id = ? AND link_id = ?", account, link.id);
      return json({ status: row?.approved === 1 ? "approved" : row?.approved === -1 ? "declined" : row ? "pending" : "none" });
    }
    const pinnedAsset = url.pathname === "/claim/publication-file" && req.method === "GET";
    const pinnedGrant = url.pathname === "/claim/publication-files" && req.method === "GET";
    if ((url.pathname === "/claim/check" || pinnedAsset || pinnedGrant) && req.method === "GET") {
      const { principal } = await authenticateLocalPage(this, req, link, { bare });
      if (principal.role === "display") {
        await this.recordVisitorSignal("display", req.headers.get("x-visitor-ip") ?? "");
        if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled");
      }
      const status = await this.checkPagePolicy(principal.role === "display" ? null : principal.accountId, principal.sessionHash);
      if (status === "page") throw new HttpError(403, "disabled");
      if (status === "visitor" || !currentPrincipal(this, principal, bare ? undefined : key)) throw new HttpError(401, "unauthorized");
      if (!pinnedAsset && !pinnedGrant) return json({ role: principal.role });
      // A pinned publication file: resolved here, served by the Worker from the immutable byte
      // cache. It charges no page or owner budget, only this principal's asset allowance.
      const wait = assetLaneOf(this).take(principal.accountId ? `account:${principal.accountId}` : `link:${principal.linkId}`);
      if (wait > 0) throw new HttpError(429, "asset_rate_limited", "Too many page asset requests. Try again shortly.", undefined,
        { "Retry-After": String(Math.max(1, Math.ceil(wait / 1000))) });
      if (isArchived(this)) return json(pinnedGrant ? { grant: { document: true } } : { document: true });
      const version = Number(url.searchParams.get("version"));
      // The whole version for this principal at once (the Worker keeps it briefly for the visit's
      // other files); one asset-lane charge, like one file. `grant: null`: check files one by one.
      // Paranoid mode (docs/design/PARANOID_MODE.md): no grant the Worker could keep, so every file
      // of a visit is authorized on its own and a revocation applies at once.
      // The page log's branch read policies
      const branches = await logBranchState(this);
      if (pinnedGrant) return json({ publicRead: Boolean(principal.openPublic && this.db.get("open_readers", false)), grant: await pageLogParanoid(this) ? null : pinnedPublicationGrant(this, version, principal.role, false, branches, principal) });
      return json(pinnedPublicationFile(this, version, url.searchParams.get("path") ?? "", principal.role, false, branches, principal));
    }
    if (url.pathname === "/claim/session" && req.method === "POST") {
      const b = await readJson(req, 4096);
      if (typeof b.account_id !== "string" || typeof b.hash !== "string" || !/^[a-f0-9]{64}$/.test(b.hash)) throw new HttpError(403, "forbidden");
      await reconcilePageSessionRevocation(this,b.account_id);
      const publicGuest = bare && b.role === "guest" && this.db.get<boolean>("open_readers", false);
      const orgApproved = link.role === "owner" && (accountIsPageMember(this, b.account_id) || await homeAllowsAccount(this, b.account_id) ||
        Boolean(this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = '__org__' AND approved = 1", b.account_id)));
      if (bare && b.role !== "owner" && !publicGuest && !(b.role === "guest" && orgApproved)) throw new HttpError(403, "forbidden");
      if (b.role === "owner" && (link.role !== "owner" || b.account_id !== this.db.get<string | null>("owner_account", null))) throw new HttpError(403, "forbidden");
      if (b.role === "guest") {
        const linkApproved = link.role === "guest" && this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = ? AND approved = 1", b.account_id, link.id);
        if (!publicGuest && !orgApproved && !linkApproved) throw new HttpError(403, "forbidden");
        if (!publicGuest) requireNotRemoved(this, b.account_id);
      }
      if (b.role !== "owner" && b.role !== "guest") throw new HttpError(403, "forbidden");
      // A sign-in an organization's rule let in lasts as long as the membership is confirmed
      const ends = b.role === "guest" && !publicGuest && namedOrgGroups(this).length ? await membershipEndsAt(this.env.ACCOUNTS, this.tid, b.account_id, this.now()) : null;
      if (ends !== null && ends <= this.now()) throw new HttpError(403, "org_membership_ended", "The membership that gave you access to this page has ended");
      this.db.run("INSERT INTO page_sessions (hash, account_id, role, expires_at, browser) VALUES (?, ?, ?, ?, ?)", b.hash, b.account_id, b.role, Math.min(this.now() + 30 * DAY, ends ?? Infinity),
        typeof b.browser === "string" && /^[0-9a-f]{32}$/.test(b.browser) ? b.browser : null);
      return json({ ok: true });
    }
    if (url.pathname === "/claim/team" && req.method === "POST") {
      const b = await readJson(req, 4096);
      if (link.role !== "owner" || typeof b.account_id !== "string" || !this.env.ACCOUNTS) throw new HttpError(403, "forbidden");
      await reconcilePageSessionRevocation(this,b.account_id);
      const row = await this.env.ACCOUNTS.prepare(
        `SELECT tm.role, tm.expires_at, t.owner_team_id
         FROM tendrils t
         JOIN team_members tm ON tm.team_id = t.owner_team_id AND tm.account_id = ?
         WHERE t.id = ? AND t.owner_team_id IS NOT NULL`,
      ).bind(b.account_id, this.tid).first<{ role: string; expires_at: number | null; owner_team_id: string }>().catch(() => null);
      if (!row || (row.expires_at !== null && row.expires_at <= this.now())) {
        throw new HttpError(403, "team_membership_required", "Your account is not an active member of this team.");
      }
      requireNotRemoved(this, b.account_id);
      this.db.run("INSERT OR REPLACE INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, '__org__', 1, ?)",
        b.account_id, this.now());
      await this.recordVisitorSignal("guest", b.account_id);
      if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled");
      return json({
        approved: true,
        team_id: row.owner_team_id,
        role: row.role,
        page_role: b.account_id === this.db.get<string | null>("owner_account", null) ? "owner" : "guest",
      });
    }
    if (url.pathname === "/claim/team-revoke" && req.method === "POST") {
      const b = await readJson(req, 256 * 1024);
      const accounts: unknown[] = Array.isArray(b.account_ids) ? b.account_ids : [b.account_id];
      if (!accounts.length || !accounts.every((a: unknown) => typeof a === "string") || typeof b.token !== 'string') throw new HttpError(400, "bad_request");
      // Applied here; the Team change acknowledges every page's withdrawals at once (`revoked`)
      const revoked: string[] = [];
      for (const account of accounts as string[]) if (await reconcilePageSessionRevocation(this,account,b.token,false)) revoked.push(account);
      return json({ revoked });
    }
    if (url.pathname === "/claim/org" && req.method === "POST") {
      const b = await readJson(req, 4096);
      if (link.role !== "owner" || !this.db.get<string | null>("owner_account", null) || typeof b.account_id !== "string") throw new HttpError(403, "forbidden");
      requireNotRemoved(this, b.account_id);
      const ended = await endedVisit(this, b.account_id);
      if (ended) throw endedVisitError(ended);
      // An account already a member on the log (any of its devices), or a member of the Home this
      // page follows (`from:home/*`), opens the page by its plain URL.
      const isPageMember = accountIsPageMember(this, b.account_id);
      if (isPageMember || await homeAllowsAccount(this, b.account_id)) {
        if (!isPageMember) {
          this.db.run("INSERT OR REPLACE INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, '__org__', 1, ?)",
            b.account_id, this.now());
        }
        await this.recordVisitorSignal("guest", b.account_id);
        if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled");
        return json({ approved: true, member: true });
      }
      const rule = await matchingPageGroupRule(this, b.account_id);
      if (!rule) throw new HttpError(403, "org_membership_required", "Your account does not belong to an authorized organization or team for this page");
      this.db.run("INSERT OR REPLACE INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, '__org__', 1, ?)",
        b.account_id, this.now());
      await noteLetIn(this, b.account_id, await accountVerifiedGroups(this.env, b.account_id, this.now()));
      await this.recordVisitorSignal("guest", b.account_id);
      if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled");
      return json({ approved: true, group: rule.group, rule_id: rule.ruleId, role: rule.role });
    }
    if (url.pathname === "/claim/guest" && req.method === "POST") {
      const b = await readJson(req, 8192);
      if (link.role !== "guest" || !this.db.get<string | null>("owner_account", null) || typeof b.account_id !== "string") throw new HttpError(403, "forbidden");
      if (link.expected_email) {
        if (!Array.isArray(b.identities) || !ownerMatches(link.expected_email, b.identities)) {
          throw new HttpError(403, "wrong_guest_email", "This invitation is for a different email address");
        }
      }
      requireNotRemoved(this, b.account_id);
      const existingGuest = this.db.one<{ approved: number }>("SELECT approved FROM guest_accounts WHERE account_id = ? AND link_id = ?", b.account_id, link.id);
      if (!existingGuest) await this.requireGuestRoom(b.account_id);
      this.db.run("INSERT OR IGNORE INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, ?, 1, ?)",
        b.account_id, link.id, this.now());
      const row = this.db.one<{ approved: number }>("SELECT approved FROM guest_accounts WHERE account_id = ? AND link_id = ?", b.account_id, link.id);
      if (row?.approved === 1 && namedOrgGroups(this).length) await noteInvited(this.env.ACCOUNTS, this.tid, invitedAccounts(this, b.account_id));
      await this.recordVisitorSignal("guest", b.account_id);
      if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "disabled");
      if (row?.approved === -1) throw new HttpError(403, "declined", "This invitation was revoked");
      return json({ approved: row?.approved === 1 });
    }
    if (url.pathname === "/claim/owner" && req.method === "POST") {
      const b = await readJson(req, 8192);
      if (link.role !== "owner" || typeof b.account_id !== "string" || !Array.isArray(b.identities)) throw new HttpError(403, "forbidden");
      // D1 yields between reading and committing the first owner. A second
      // tab for the same account waits for that claim and then opens normally.
      const claim = this.ownerClaimTail.then(() => this.claimOwner(b.account_id, b.identities));
      this.ownerClaimTail = claim.then(() => undefined, () => undefined);
      return claim;
    }
    throw new HttpError(404, "not_found");
  }

  private async claimOwner(accountId: string, identities: unknown[]): Promise<Response> {
    const current = this.db.get<string | null>("owner_account", null);
    if (current && current !== accountId) throw new HttpError(403, "claimed", "Another account owns this tendril");
    const expected = this.db.get<string | null>("intended_owner", null);
    if (!current && expected && !ownerMatches(expected, identities)) throw new HttpError(403, "wrong_owner", "This tendril was made for another account");
    if (!current) {
      // An agent's unclaimed page joins an account that requires paranoid mode only if it is paranoid.
      if (pageLogId(this) !== null) await requireParanoidFor(this, accountId, await pageLogParanoid(this));
      let row: unknown;
      try {
        const lifetime = pageLogId(this) !== null || this.db.get<string>('lifetime', 'ad_hoc') === 'resident' ? 'resident' : 'ad_hoc';
        // At the active-page limit the owner's least recently active idle page is archived first.
        row = await reserveActiveSlot(this.env, accountId, () => this.env.ACCOUNTS.prepare(`UPDATE tendrils SET owner_account = ?,
            claimed_at = COALESCE(claimed_at, ?), lifetime = ?, expires_at = NULL, name = COALESCE(name, ?), last_active_at = ?
          WHERE id = ? AND (owner_account IS NULL OR owner_account = ?) RETURNING id`)
          .bind(accountId, this.now(), lifetime, this.db.get<string>('name', 'Tendril'), this.now(), this.tid, accountId).first());
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const msg = String(err);
        if (msg.includes("account_residents_full") || msg.includes("account_tendrils_full") || msg.includes("account_full")) {
          const [limits, ent] = await Promise.all([
            accountLimits(this.env, accountId),
            getAccountEntitlements(this.env, accountId, this.now()).catch(() => null),
          ]);
          const plan = ent?.plan ?? "free";
          if (msg.includes("account_residents_full")) {
            const limit = limits.residents ?? RESIDENT_LIMIT;
            throw quotaError({ env: this.env, status: 429, quota: "residents", plan, used: limit, limit, resetsAt: null, message: "Account resident tendril limit reached" });
          }
          if (msg.includes("account_tendrils_full")) {
            const limit = limits.activePages ?? ACTIVE_PAGE_LIMIT;
            throw quotaError({ env: this.env, status: 429, quota: "active_pages", plan, used: limit, limit, resetsAt: null, message: "Account tendril limit reached" });
          }
          const limit = limits.storage ?? ACCOUNT_STORAGE_LIMIT;
          throw quotaError({ env: this.env, status: 413, quota: "storage", plan, used: limit, limit, resetsAt: null, message: "Account storage limit reached" });
        }
        throw err;
      }
      if (!row) throw new HttpError(409, "claimed", "This tendril was claimed already");
      this.transaction(() => {
        this.db.set("owner_account", accountId);
        this.db.set("claimed_at", this.now());
        // The claim wrote last_active_at; the next activity report is due in an hour.
        this.db.set("active_reported_at", this.now());
        this.db.set('lifetime', pageLogId(this) !== null || this.db.get<string>('lifetime', 'ad_hoc') === 'resident' ? 'resident' : 'ad_hoc');
        this.db.del(LIFETIME_EXPIRES);
      });
      this.recordAccess();
      const label = (identities as { login?: unknown }[]).find((i) => typeof i?.login === "string")?.login;
      if (typeof label === "string") this.db.set("owner_label", label.slice(0, 80));
      const creator = await this.env.ACCOUNTS.prepare("SELECT creator_ip FROM tendrils WHERE id = ?")
        .bind(this.tid).first<{ creator_ip: string | null }>();
      if (creator?.creator_ip) {
        const pattern = await this.env.ACCOUNTS.prepare(`SELECT COUNT(DISTINCT owner_account) AS n FROM tendrils
          WHERE creator_ip = ? AND claimed_at > ? AND owner_account IS NOT NULL`)
          .bind(creator.creator_ip, this.now() - DAY).first<{ n: number }>();
        if ((pattern?.n ?? 0) >= 10) await this.hold("Ten different accounts claimed pages from one creator address within 24 hours");
      }
      const risk = this.db.one<{ risk_score: number }>("SELECT risk_score FROM versions WHERE version = ?", this.db.get("current", 0))?.risk_score ?? 0;
      if (risk >= 5) {
        const account = await this.env.ACCOUNTS.prepare("SELECT created_at FROM accounts WHERE id = ?").bind(accountId)
          .first<{ created_at: number }>();
        if (account && account.created_at > this.now() - 7 * DAY) {
          await this.hold("High static screening score on claim");
        }
      }
    }
    await claimCreatorAgents(this.env, this.tid, accountId, identities);
    notifySetupChanged(this);
    const releasedAdmission = await releaseAnonymousCreation(this.env, this.tid);
    await releasedAdmission.body?.cancel();
    this.scheduleAlarm();
    if (this.db.get<boolean>("disabled", false)) throw new HttpError(403, "held", "This page was held after screening. The owner can appeal.");
    return json({ role: "owner" });
  }

  linkUrl(key: string): string {
    return pageUrl(this.env, this.tid, key, this.activeSubdomain());
  }

  expiresAt(): number | null {
    // An account's page is its owner's to delete, held or not and however long nobody opens it: an
    // idle one is at most archived, which keeps its data (page-lifecycle.ts).
    if (this.db.get<string | null>("owner_account", null)) return null;
    if (this.db.get<boolean>("disabled", false)) {
      return (this.db.get<number | null>("disabled_at", null) ?? this.db.get<number>("created_at", this.now())) + 90 * DAY;
    }
    const ephemeral = ephemeralExpiry(this);
    if (ephemeral !== null) return ephemeral;
    // Other archived pages keep their tombstone until the owner deletes them.
    if (isArchived(this)) return null;
    return this.db.get<number>("unclaimed_since", this.db.get<number>("created_at", 0)) + DAY;
  }

  features(): Features {
    return { shared_by: this.db.get<string>('owner_label', `${brand().name} user`), ...runtimeRelease.features };
  }




  storageUsed(): number {
    return storedBytes(this);
  }

  checkLocalStorage(additional: number, pageLimit: number = RESOURCE_LIMITS.page_bytes): void {
    const limit = pageLimit;
    const used = this.storageUsed();
    if (used + additional > limit) throw new HttpError(413, "quota", "Tendril storage limit reached", { limit, used });
  }

  reserveStoredFile(hash: string, size: number, riskScore: number, pageLimit?: number, options?: { quotaExempt?: boolean }): boolean {
    const stored = this.db.one<{ size: number }>("SELECT size FROM stored_files WHERE hash=?", hash);
    if (stored) {
      if (stored.size !== size) throw new HttpError(422, "digest_size_mismatch", "Stored content has a different size");
      return false;
    }
    const quotaExempt = Boolean(options?.quotaExempt);
    if (!quotaExempt) this.checkLocalStorage(size, pageLimit);
    writeStoredFile(this, "INSERT INTO stored_files (hash, size, created_at, risk_score, status, quota_exempt) VALUES (?, ?, ?, ?, 'writing', ?)",
      [hash, size, this.now(), riskScore, quotaExempt ? 1 : 0], quotaExempt ? 0 : size);
    return true;
  }

  async reserveGlobalBytes(bytes: number, retried = false): Promise<void> {
    if (!this.env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured");
    try {
      const row = await this.env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = reserved + ? WHERE id = ? RETURNING reserved")
        .bind(bytes, this.tid).first();
      if (!row) throw new HttpError(503, "unavailable", "Tendril index is missing");
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // Over the storage quota: the quota check frees archived host copies (oldest first,
      // when the account allows auto-deletion), then the reservation is tried once more.
      const owner = this.db.get<string | null>("owner_account", null);
      if (message.includes("account_full") && owner && !retried
        && (await runQuotaCheck(this.env, owner, { needBytes: bytes }).catch(() => ({ deleted: [] }))).deleted.length > 0)
        return this.reserveGlobalBytes(bytes, true);
      if (message.includes("service_full")) throw new HttpError(507, "service_full", "Service storage is full");
      if (message.includes("account_full")) {
        const owner = this.db.get<string | null>("owner_account", null);
        const [limits, ent] = await Promise.all([
          accountLimits(this.env, owner),
          owner ? getAccountEntitlements(this.env, owner, this.now()).catch(() => null) : Promise.resolve(null),
        ]);
        const limit = limits.storage ?? ACCOUNT_STORAGE_LIMIT;
        throw quotaError({
          env: this.env,
          status: 413,
          quota: "storage",
          plan: ent?.plan ?? "free",
          used: limit,
          limit,
          resetsAt: null,
          message: "Account storage limit reached",
        });
      }
      throw err;
    }
  }

  async releaseGlobalBytes(bytes: number): Promise<void> {
    await this.env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = MAX(0, reserved - ?) WHERE id = ?")
      .bind(bytes, this.tid).run();
  }

  async reconcileStorage(): Promise<void> {
    // Reclassify any existing host-shipped `service:*` blobs as quota-exempt so older Homes
    // automatically shed billed runtime/bundle bytes on cleanup without re-publishing.
    if (this.env.ACCOUNTS && this.tid) {
      const exemptRows = await this.env.ACCOUNTS.prepare(
        "SELECT hash FROM shared_file_refs WHERE page_id = ? AND principal LIKE 'service:%'",
      ).bind(this.tid).all<{ hash: string }>().catch(() => ({ results: [] }));
      if (exemptRows.results.length > 0) {
        this.transaction(() => {
          for (const row of exemptRows.results) {
            this.db.run("UPDATE stored_files SET quota_exempt = 1 WHERE hash = ? AND quota_exempt = 0", row.hash);
          }
        });
      }
    }
    const actual = this.storageUsed();
    await this.env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = ? WHERE id = ? AND reserved != ?")
      .bind(actual, this.tid, actual).run();
  }

  // ---------------------------------------------------------------- links

  /** Refuse a new approved guest account past the owner plan's guests-per-page quota. */
  private async requireGuestRoom(accountId: string): Promise<void> {
    const pageOwner = this.db.get<string | null>("owner_account", null);
    const ent = pageOwner ? await getAccountEntitlements(this.env, pageOwner, this.now()).catch(() => null) : null;
    if (ent && ent.quotas.guestsPerPage !== null) {
      const distinctGuests = this.db.one<{ n: number }>("SELECT COUNT(DISTINCT account_id) AS n FROM guest_accounts WHERE approved = 1 AND account_id != ?", accountId)?.n ?? 0;
      if (distinctGuests >= ent.quotas.guestsPerPage) {
        throw quotaError({
          env: this.env,
          quota: "guests",
          plan: ent.plan,
          used: distinctGuests,
          limit: ent.quotas.guestsPerPage,
          resetsAt: null,
          message: `This page has reached its guest limit (${ent.quotas.guestsPerPage} guests on ${ent.plan}).`,
          localAlternative: "The page owner can remove an unused guest, upgrade for more guests per page, or self-host.",
        });
      }
    }
  }

  /**
   * Redeem an on-log invite for a signed-in account (service-origin `/api/invites/redeem`):
   * verify it against the invite on the page log, record the use atomically (single use,
   * public caps) and admit the account to the page gate through the invite's own guest link.
   */
  private async claimInvite(req: Request): Promise<Response> {
    const b = await readJson(req, 8192);
    const accountId = b.account_id, inviteId = b.invite_id, secret = b.secret;
    if (typeof accountId !== "string" || typeof inviteId !== "string" || !/^[0-9a-f]{64}$/.test(inviteId) ||
      typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) throw new HttpError(400, "invite_link_invalid", "This invite link is incomplete; ask for a new one.");
    if (!this.db.get<string | null>("owner_account", null)) throw new HttpError(403, "forbidden", "Waiting for the owner to claim this page");
    // The invite as the page log holds it (and its email binding); the device redeems it on the log
    const linkKey = `invite_link:${inviteId}`;
    let link = await this.inviteLink(linkKey);
    requireNotRemoved(this, accountId);
    const redeemed = link !== null && this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = ? AND approved = 1", accountId, link.id) !== null;
    const invite = await checkLogInvite(this, inviteId, secret, await this.accountEmails(accountId), redeemed);
    // The owner's own account (a new device of theirs) opens through the owner link.
    const main = this.mainLink();
    if (main && accountId === this.db.get<string | null>("owner_account", null)) return json({ key: main.key, role: "owner" });
    const inviteBranch = invite.branch;
    if (!this.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND approved = 1", accountId)) await this.requireGuestRoom(accountId);
    if (!link) {
      const created = await this.createLink("guest", `Invite ${inviteId.slice(0, 8)}`, Math.max(1, Math.ceil((invite.expiresAtMs - this.now()) / 1000)), false, () => {
        if (this.db.get<string | null>(linkKey, null)) throw new HttpError(409, "invite_busy", "Retry the invitation.");
      });
      this.db.set(linkKey, created.id);
      this.db.set(`link_invite:${created.id}`, inviteId);
      link = created;
    } else if (!this.db.get<string | null>(`link_invite:${link.id}`, null)) {
      this.db.set(`link_invite:${link.id}`, inviteId);
    }
    const linkId = link.id;
    this.transaction(() => {
      this.db.run(
        "INSERT INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, ?, 1, ?) ON CONFLICT(account_id, link_id) DO UPDATE SET approved = 1",
        accountId, linkId, this.now(),
      );
    });
    if (namedOrgGroups(this).length) await noteInvited(this.env.ACCOUNTS, this.tid, [accountId]);
    await this.recordVisitorSignal("guest", accountId);
    addActivity(this, { kind: "invite", summary: `Invitation ${inviteId.slice(0, 8)} redeemed${inviteBranch ? ` [~${inviteBranch}]` : ""}`, by: `account:${accountId}` });
    return json({ key: link.key, role: "guest", ...(inviteBranch ? { branch: inviteBranch } : {}) });
  }

  /** Every address an account signed in with (its primary email and its identities'), lowercase. */
  private async accountEmails(accountId: string): Promise<string[]> {
    const rows = await this.env.ACCOUNTS.prepare(`SELECT lower(email) AS email FROM accounts WHERE id=? AND email IS NOT NULL
      UNION SELECT lower(e.email) AS email FROM identity_emails e JOIN identities i ON i.provider=e.provider AND i.subject=e.subject WHERE i.account_id=?`)
      .bind(accountId, accountId).all<{ email: string }>();
    return [...new Set(rows.results.map(row => row.email))];
  }

  private async inviteLink(linkKey: string): Promise<{ id: string; key: string } | null> {
    const id = this.db.get<string | null>(linkKey, null);
    const row = id ? this.db.one<{ id: string; key: string; expires_at: number | null }>("SELECT id, key, expires_at FROM links WHERE id = ?", id) : null;
    return row && (row.expires_at === null || row.expires_at > this.now()) ? row : null;
  }

  async createLink(role: Role, label: string | null, expiresIn: number | null, fromAgent = false, beforeInsert?: () => void, expectedEmail: string | null = null, targetView: string | null = null): Promise<Link> {
    if (expectedEmail !== null && role !== "guest") throw new HttpError(400, "bad_request", "Email restriction is only supported on guest invite links");
    const email = expectedEmail === null ? null : validOptionalEmail(expectedEmail);
    const view = targetView === null || targetView === "" ? null : targetView.trim();
    if (view !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(view)) {
      throw new HttpError(400, "bad_request", "view must be a lowercase facet id (a-z, 0-9, _, -)");
    }
    const id = newLinkId();
    const key = newPageKey();
    const hash = await sha256Hex(key);
    const now = this.now();
    const expires = expiresIn ? now + expiresIn * 1000 : null;
    this.transaction(() => {
      beforeInsert?.();
      if (role === "display") {
        const n = this.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM links WHERE role = 'display'")?.n ?? 0;
        if (n >= 3) throw new HttpError(413, "quota", "At most three display links are allowed", { limit: 3, used: n });
      }
      this.db.run("INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at, created_by_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, key, hash, role, label, now, expires, fromAgent ? 1 : 0);
      if (email) this.db.set(`link_email:${id}`, email);
      if (view) this.db.set(`link_view:${id}`, view);
    });
    return { id, key, role, label, expected_email: email, created_at: now, expires_at: expires, created_by_agent: fromAgent ? 1 : 0 };
  }

  renderLink(l: Link) {
    const email = l.expected_email !== undefined ? l.expected_email : this.db.get<string | null>(`link_email:${l.id}`, null);
    const view = this.db.get<string | null>(`link_view:${l.id}`, null);
    const baseUrl = this.linkUrl(l.key);
    const url = view ? `${baseUrl}?view=${encodeURIComponent(view)}` : baseUrl;
    return { id: l.id, url, role: l.role, label: l.label ?? null, email: email ?? null, ...(view ? { view } : {}), created_at: l.created_at, expires_at: l.expires_at ?? null };
  }

  listLinks() {
    return this.db.all<Link>("SELECT * FROM links ORDER BY created_at ASC").map((l) => this.renderLink(l));
  }

  /** Closes sockets that came in through a link (after delete or rotation). */
  closeLinkSockets(linkId: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as { principal?: { linkId?: string } } | null)?.principal?.linkId === linkId) {
        try {
          ws.close(4001, "link revoked");
        } catch {
          /* gone */
        }
      }
    }
  }

  async linkForKey(key: string): Promise<Link | null> {
    const hash = await sha256Hex(key);
    const l = this.db.cached(`links:key:${hash}`, () => {
      const row = this.db.one<Link & { key_hash: string }>("SELECT * FROM links WHERE key_hash = ?", hash);
      if (!row) return null;
      const expected_email = this.db.get<string | null>(`link_email:${row.id}`, null);
      return Object.freeze({ ...row, expected_email });
    }, ['links', 'meta:link_email:']);
    if (!l || !safeEqual(l.key_hash, hash)) return null;
    if (l.expires_at !== null && l.expires_at < this.now()) return null;
    return l;
  }

  // ---------------------------------------------------------------- alarm

  scheduleAlarm(): void {
    // The handler reconciles all deadlines once its work has finished. Avoid
    // persisting intermediate cleanup/recovery deadlines that are already due.
    if (this.handlingAlarm) return;
    this.afterCommit(() => this.scheduleCommittedAlarm());
  }

  private scheduleCommittedAlarm(): Promise<void> | void {
    if (!this.exists()) return;
    const now = this.now(), times = [this.db.get<number>('next_cleanup', now + DAY)];
    if (this.ctx.getWebSockets('log-signals').length) times.push(signalLeaseRenewAt(this, now));
    const expires = this.expiresAt();
    const procDue = nextProcDeadline(this);
    if (procDue !== null) times.push(procDue);
    // The host's anchoring duty on a page with host finality (log-anchors.ts)
    const anchorDue = anchorDutyDue(this); if (anchorDue !== null) times.push(anchorDue);
    const followersDue = nextFollowerDeadline(this);
    if (followersDue !== null) times.push(followersDue);
    // Writes to look at and events to deliver to connected assistants (mcp-events.ts)
    const eventsDue = nextEventDeadline(this); if (eventsDue !== null) times.push(eventsDue);
    // Call SFU leases and quiet sessions (realtime.ts): media is never left running unmetered
    const sfuDue = nextSfuDeadline(this);
    if (sfuDue !== null) times.push(sfuDue);
    if (lifetimeChangePending(this)) times.push(now + 5000);
    else if (expires !== null) times.push(expires);
    return this.alarms.ensure(Math.max(Math.min(...times) - this.skew, Date.now() + 1));
  }

  async alarm(): Promise<void> {
    if (this.ctx.id.name?.startsWith('team-releases/')) {
      await renewReleases(this);
      // Votes that an interrupted write still owes. The day's alarm stands, or an earlier one if more is due
      await this.ctx.blockConcurrencyWhile(async () => {
        await new TeamLogs(this).settleAll();
        if (this.db.get('backup-needed', false)) await saveBackup(this);
      });
      return;
    }
    const finish = this.meterEvent(null);
    try { await this.runAlarm(); } finally { await this.syncSummaryChange(); finish(); }
  }

  private async runAlarm(): Promise<void> {
    await this.alarms.fired();
    this.handlingAlarm = true;
    try {
      if (!this.exists()) return;
      try { await recoverLifetimeChange(this); }
      catch (error) { console.error('Lifetime recovery remains pending', error); }
      // Expiry removes the entire object, so pruning and reconciling the same
      // records immediately before deletion would only add reads and writes.
      const due = this.expiresAt();
      if (due !== null && due <= this.now() && !lifetimeChangePending(this)) { await this.destroy(); return; }
      if (this.ctx.getWebSockets('log-signals').length) await holdSignalLease(this);
      try { await runPageAnchorDuty(this); }
      catch (error) { console.error('Anchoring the page log remains pending', error); }
      try { await retryBehindFollowers(this); }
      catch (error) { console.error('Moving following pages remains pending', error); }
      try { await runPageEvents(this); }
      catch (error) { console.error('Waking connected assistants remains pending', error); }
      try { await sweepSfuSessions(this); }
      catch (error) { console.error('Closing and charging SFU sessions remains pending', error); }
      if (this.db.get<number>('next_cleanup', 0) <= this.now()) await this.cleanup();
      const expires = this.expiresAt();
      if (expires !== null && expires <= this.now() && !lifetimeChangePending(this)) await this.destroy();
      else wakeProcAgents(this);
      // Only successful work reconciles deadlines. Re-arming failed, overdue
      // maintenance would replace the platform's backoff with a 1ms loop.
      this.handlingAlarm = false;
      await this.scheduleCommittedAlarm();
    } catch (error) {
      // A subsequent request must observe the runtime's pending retry instead
      // of treating the failed invocation as a successfully consumed alarm.
      await this.alarms.failed();
      throw error;
    } finally {
      this.handlingAlarm = false;
    }
  }

  async cleanup(): Promise<void> {
    const now = this.now();
    pruneActivity(this);
    await sweepNotaryGarbage(this.env,this.tid);
    // Signed publication metadata and code are retained together. Their bounded
    // protocol history is never pruned by application recovery or page health.
    await enforceVersionRetention(this).catch(() => {});
    await this.pruneOrphanFiles(now);
    await this.reconcileStorage();
    this.db.run('DELETE FROM links WHERE expires_at IS NOT NULL AND expires_at < ?', now);
    endSignInKey(this);
    this.db.run("DELETE FROM guest_accounts WHERE link_id != '__org__' AND link_id NOT IN (SELECT id FROM links)");
    this.db.run('DELETE FROM page_sessions WHERE expires_at < ?', now);
    // A page nobody uses has nothing new to clean: it is looked at once a month, until it is used again
    const rests = now - lastActiveAt(this) >= 2 * DAY;
    if (rests) this.db.set(CLEANUP_RESTS, true);
    this.db.set('next_cleanup', now + (rests ? IDLE_CLEANUP : DAY));
  }

  async pruneOrphanFiles(now: number): Promise<void> {
    // version_files.hash is NOT NULL. Materialize its reference set once rather
    // than scanning history for every stored file; no schema change needed.
    const rows = this.db.all<{ hash: string }>(`SELECT s.hash FROM stored_files s
      WHERE s.created_at < ? AND s.hash NOT IN (SELECT hash FROM version_files)`, now - HOUR);
    for (const { hash } of rows) {
      await deleteUnreferencedContent(this, hash, now - HOUR);
    }
  }

  // ---------------------------------------------------------------- deletion

  /** Whether `destroy` has begun: the page reports nothing about itself any more. */
  deleting = false;

  async destroy(): Promise<void> {
    this.deleting = true;
    const id = this.tid;
    const parentId = this.db.get<string | null>("parent_id", null);
    if (id) await cleanupPageCustomDomain(this.env, id);
    const releaseAdmission = !!id && !this.db.get<string | null>("owner_account", null);
    // Granted agents learn of deletion; D1 grant rows cascade with the page index.
    const notified = id ? Promise.all([
      ...mirroredAgents(this).map(agentId => notifyAgentHub(this, agentId, "page-deleted", {}, id)),
      ...(parentId ? [
        this.env.TENDRIL.get(this.env.TENDRIL.idFromName(parentId)).fetch(new Request("https://tendril.internal/fork-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, deleted: true }),
        })).then(r => r.body?.cancel()).catch(() => {}),
      ] : []),
    ]) : null;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4004, "tendril deleted");
      } catch {
        /* gone */
      }
    }
    closeAllHubSubscribers(this, 4004, "tendril deleted");
    // Call SFU sessions end (and are charged) with the page rather than streaming on unmetered
    for (const session of loadSfuSessions(this)) {
      try { await endSfuSession(this, session.sessionId); }
      catch (error) { console.error("Ending an SFU session with its page failed", error); }
    }
    if (id) {
      await releasePageImages(this, id).catch(error => console.error("Releasing a deleted page's shared images failed", error));
      // Its publication files: the host's copies go with their last page
      await releasePageFiles(this.env, id);
      let cursor: string | undefined;
      do {
        const list = await this.env.FILES.list({ prefix: `t/${id}/`, cursor, limit: 1000 });
        if (list.objects.length) await this.env.FILES.delete(list.objects.map((o) => o.key));
        cursor = list.truncated ? list.cursor : undefined;
      } while (cursor);
    }
    if (id) {
      await this.env.ACCOUNTS.batch([
        this.env.ACCOUNTS.prepare("DELETE FROM page_session_revocations WHERE page_id = ?").bind(id),
        this.env.ACCOUNTS.prepare("DELETE FROM team_routes WHERE tendril_id = ?").bind(id),
        this.env.ACCOUNTS.prepare("DELETE FROM official_templates WHERE tendril_id = ?").bind(id),
        this.env.ACCOUNTS.prepare("DELETE FROM tendrils WHERE id = ?").bind(id),
      ]);
    }
    if (releaseAdmission) {
      const releasedAdmission = await releaseAnonymousCreation(this.env, id);
      await releasedAdmission.body?.cancel();
    }
    await notified;
    evictLogServiceHost(this);
    await this.ctx.storage.deleteAll();
    this.db.clearCache();
    this.db.init();
    // Clearing an alarm inside its handler can suppress retries. Keep it until
    // all fallible deletion work has completed so outages remain retryable.
    await this.alarms.clear();
  }
}

export function validName(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.length > 100) throw new HttpError(400, "bad_request", "name must be a non-empty string of at most 100 characters");
  return v.trim();
}

export function validOptionalEmail(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(400, "invalid_email", "Email must be a valid email address");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new HttpError(400, "invalid_email", "Enter a valid email address");
  }
  return trimmed.toLowerCase();
}

function validIntendedOwner(value: unknown): string {
  if (typeof value !== "string" || value.length > 254) throw new HttpError(400, "bad_request", "Invalid owner");
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (email.test(value)) return value.toLowerCase();
  throw new HttpError(400, "bad_request", "Owner must be a verified email address");
}

function maskOwner(owner: string | null): string | null {
  if (!owner) return null;
  const i = owner.indexOf("@");
  if (i > 0) return `${owner[0]}***${owner.slice(i)}`;
  return `${owner.slice(0, owner.indexOf(":"))}:${owner[owner.indexOf(":") + 1]}***`;
}

function ownerMatches(owner: string, identities: unknown[]): boolean {
  return identities.some((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const identity = raw as { provider?: unknown; login?: unknown; emails?: unknown };
    const emails = Array.isArray(identity.emails) ? identity.emails.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase()) : [];
    return emails.includes(owner);
  });
}

/** Request kinds sent on behalf of clients: refused while their principal or the page is in read debt. */
const READ_METERED_KINDS = new Set(["agent", "page", "mcp", "hub", "claim", "log"]);

/**
 * Who a request's storage reads are charged to. The Worker strips client-sent `x-tendril-*`
 * and `x-account-id` headers and sets them from verified credentials; a browser is keyed by
 * a digest of its session cookie, an anonymous visitor by address.
 */
function readPrincipal(req: Request): string {
  const agent = req.headers.get(AGENT_HEADER);
  if (agent) return `agent:${agent}`;
  const account = req.headers.get("x-account-id");
  if (account) return `account:${account}`;
  const cookie = req.headers.get("Cookie");
  if (cookie) return `session:${principalDigest(cookie)}`;
  return `ip:${req.headers.get("CF-Connecting-IP") ?? "internal"}`;
}

/** A participant socket's charge key: its stored identity reference (never re-read from storage). */
function socketPrincipal(ws: WebSocket): string {
  const attachment = ws.deserializeAttachment() as { kind?: unknown; stateRef?: unknown } | null;
  return `socket:${typeof attachment?.stateRef === "string" ? attachment.stateRef : String(attachment?.kind ?? "unknown")}`;
}
