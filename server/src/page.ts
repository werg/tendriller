import { watchPublication } from "./publication-watch";
import { PROGRAM_TOOLS } from "../../contract/page-mcp.ts";
import { PEER_ROUTE, handlePeers } from "./peers";
import { selectedApplication } from "./application";
// Page routes under P (PROTOCOL section 2.1), executed inside the Tendril Durable Object.
import type { Tendril } from "./tendril";
import { validName, validOptionalEmail } from "./tendril";
import { tendrilMeta } from "./agent";
import { servePageFile, servedVersion, versionFiles, publicationManifest } from "./files";
import { errorResponse, HttpError, json, readBody, readJson } from "./http";
import { emojiIconSvg, iconSvg, maskableEmojiIconSvg, maskableIconSvg } from "./inject";
import { serviceDescriptor } from "./descriptor";
import { AGENT_SCOPES, SPONSORED_AGENT_SCOPES, accountActive, isLinkGatedRoom, isTransitoryRoom, agentScopes, allows, authenticateLocalPage, currentPrincipal, localAgentGrant, roleForAgentGrant, scopesForAgentRole, type PageAgentRole, type Principal } from "./access";
import { branchesOf, canReadBranch, defaultBranchOf, isLogAdministrator, resolveBranchDelivery } from "./branch-delivery";
import { logBranchState, roomParticipantInfo, syncForkStatusToParent } from "./log-service";
import { handleManagement } from "./management";
import { handlePageForks, parseRoomStyle } from './page-forks';
import { purgeTransitoryChildren, type RoomStyle, type RoomVisibility } from "./owner-pages";
import { currentIconRaster, iconRasterResponse, iconRasterTag, resolvedIconSize, storeIconRaster } from "./icon-raster";
import { buildManifestIcons, pageIconUrl, resolvePageIcon, resolvedSvgResponse } from "./page-icon";
import { addActivity } from "./activity";
import { deleteAgentGrant, mirroredAgents, notifyRosterChanged, operatorAgents, pageAgents, putAgentGrant, setPrimaryAgent } from "./agent-grants";
import { createJoinCode, listAccountAgents } from "./agents";
import { handlePageMcp } from "./mcp-participant";
import { handlePublicPageMcp } from "./mcp-public";
import { handleHomeAccountRequest } from "./home-account-api";
import { handleUpstreamRequest, PUBLIC_CORS_HEADERS, withPublicCors } from "./upstream-hints";
import { accountCanManageTeamPage, handleTeamHomeRequest } from "./teams";
import { handlePageConnections } from "./oauth-outbound/routes";
import { handlePageGroups } from "./groups/org-groups";
import { pageOriginForLabel, publicBase } from "./urls";
import { brandAssets, brandImgSrc, brandMark } from "./brand";
import { renderShell } from "./accounts/ui";
import { copyAttrs, renderCopyText, SITE_COPY } from "./site-copy";
import { requireWritesOpen } from "./service-state";
import { admitPageTraffic } from "./traffic-budget";
import { chargesOwner } from "./capacity";
import { DEFAULT_THEME_COLOR, isEmojiIcon, pageIcons, resolveShortcuts } from "./pwa";
import { deletePushSubscription, savePushSubscription, validatePushSubscriptionInput, vapidConfig } from "./push";
import { clearAttention, sendAttention } from "./attention";
import { listActiveBroadcasts } from "./broadcasts";
import { etagMatches } from "./immutable-cache";
import { requestTiming } from "./server-timing";
import { clearPageSessionCookieHeader } from "./accounts/local-auth";
import { archivedError, autoRestore, hostDataDeleted, isArchived, noteActivity } from "./page-archive";
import { ephemeralExpiry } from "./lifetime";
import { handlePageCloudAgent, listAttachedCloudAgentsForPage } from './cloud-agents/service';
import { getAccountPageAiConfig, handlePageAi } from './page-ai/service';
import { endSignInKey, settleSignInLink } from './central-access';

/**
 * Page management (links, guests, agent grants, primary agent) is open to the owner account
 * and to any signed-in account whose devices administer the page log.
 */
async function canManagePage(t: Tendril, principal: Principal): Promise<boolean> {
  if (allows(principal, "page.owner")) return true;
  if (principal.kind !== "page" || !principal.accountId || principal.openPublic === true || principal.role === "display") return false;
  if (await accountCanManageTeamPage(t.env, principal.accountId, t.tid)) return true;
  return isLogAdministrator(t, await logBranchState(t), principal);
}

/** Internal admission result; the Worker consumes it before returning a page response. */
export const PAGE_ACCESS_HEADER = "x-tendril-page-access";
function restoresArchivedPage(rest: string, req: Request): boolean {
  return req.method === "GET" && !rest.startsWith("_tendril/") && req.headers.get("Sec-Fetch-Dest") !== "empty"
    && (req.headers.get("Sec-Fetch-Mode") ?? "navigate") === "navigate";
}

/** What an authenticated participant sees on an archived page the account cannot restore yet. */
function archivedPageResponse(t: Tendril, rest: string, req: Request): Response {
  const error = archivedError(t);
  if (rest.startsWith("_tendril/") || req.method !== "GET" || !(req.headers.get("Accept") ?? "text/html").includes("text/html"))
    return errorResponse(409, error.code, error.message, { ...error.extra, archived: true }, { "Cache-Control": "no-store" });
  const deleted = hostDataDeleted(t);
  const name = t.db.get<string>("name", "This page").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${name} is archived</title>
<style>:root{color-scheme:light dark;--bg:#f6f7f4;--ink:#18211b;--muted:#5b665e;--card:#fff;--line:#dfe4dc;--accent:#1f7a4d}@media (prefers-color-scheme:dark){:root{--bg:#121714;--ink:#e8efe9;--muted:#a3b0a7;--card:#1a211d;--line:#2c362f;--accent:#5fd49a}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:34rem;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:1.5rem}h1{font-size:1.35rem;margin:0 0 .5rem}p{color:var(--muted);margin:.5rem 0}a{color:var(--accent)}</style></head>
<body><main><h1>${name} is archived</h1><p>The account is at its active-page limit, so this page could not be restored automatically.${deleted ? " Its host copy was deleted to save storage; your devices keep their data." : " Nothing was deleted."}</p>
<p>Archive another page or restore this one from <a href="${publicBase(t.env)}/dashboard?state=archived">your archived pages</a>, or open <a href="${publicBase(t.env)}/dashboard/recovery?reason=archived">Home &amp; Account recovery</a>.${deleted ? " Restoring needs a peer: open this page on a device that has it, or run your agent (<code>tendril page restore</code>)." : ""}</p></main></body></html>`;
  return new Response(html, { status: 409, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

export function pageAccessDenied(status: 401 | 403): Response {
  return new Response(null, { status, headers: { [PAGE_ACCESS_HEADER]: status === 403 ? "unavailable" : "signin", "Cache-Control": "no-store" } });
}

export async function handlePage(t: Tendril, req: Request, url: URL): Promise<Response> {
  const bare = req.headers.get("x-tendril-bare") === "1";
  const key = req.headers.get("x-tendril-key") ?? "";
  const effectiveKey = bare ? undefined : key;
  const base = req.headers.get("x-tendril-base") ?? "/";
  const rest = decodeURIComponent(req.headers.get("x-tendril-rest") ?? "");
  const cloudAgentMatch = /^_tendril\/agents\/cloud(?:\/([a-z][a-z0-9_-]{1,31}))?$/u.exec(rest);
  const cloudAgent = Boolean(cloudAgentMatch);
  const pageAiMatch = /^_tendril\/ai(?:\/([a-z]{3,16}))?$/u.exec(rest);
  const pageAi = Boolean(pageAiMatch);
  // Before PSL acceptance sibling tendrils are same-site. Check the actual
  // browser origin for every mutation and WebSocket upgrade; cookies alone
  // cannot distinguish a hostile sibling origin.
  const upgrade = req.headers.get("Upgrade")?.toLowerCase() === "websocket";
  const shareTargetFallback = rest === "_tendril/share-target" && req.method === "POST";
  const publicPageMcp = rest === "_tendril/mcp";
  const isPublicCorsReadPath = rest.startsWith("_publications/");
  const publicCorsPreflight = req.method === "OPTIONS" && isPublicCorsReadPath;
  const writes = (req.method !== "GET" && req.method !== "HEAD" && !shareTargetFallback && !publicCorsPreflight) || upgrade;
  if (writes) {
    const expected = req.headers.get("x-tendril-origin");
    const originHeader = req.headers.get("Origin");
    // Non-browser MCP clients call POST/DELETE /_tendril/mcp with no Origin header; browsers still must match this tendril's origin.
    if (publicPageMcp && originHeader === null) {
      // Strictly gated inside handlePublicPageMcp on openPublic + write-anonymous.
    } else if (!expected || originHeader !== expected) {
      throw new HttpError(403, "bad_origin", "Request must originate from this tendril");
    }
  }
  const denyLocal = async () => pageAccessDenied(t.db.get<string | null>("owner_account", null)
    && await t.checkPagePolicy() === "page" ? 403 : 401);
  const link = bare ? t.mainLink() : await t.linkForKey(key);
  if (!link) return denyLocal();
  let access: Awaited<ReturnType<typeof authenticateLocalPage>>;
  try { access = await authenticateLocalPage(t, req, link, { bare, keepPublicSession: cloudAgent || pageAi }); }
  catch (error) {
    if (error instanceof HttpError && error.status === 401) return denyLocal();
    throw error;
  }
  const { principal, session } = access;
  // Count a display visit in the same authenticated request as the page operation.
  // Shared platform assets need no visitor entry or second authentication pass.
  if (principal.role === "display") {
    await t.recordVisitorSignal("display", req.headers.get("x-visitor-ip") ?? "");
    if (t.db.get("disabled", false)) return pageAccessDenied(403);
    if (!currentPrincipal(t, principal, effectiveKey)) return pageAccessDenied(401);
  }
  const policy = await t.checkPagePolicy(principal.accountId, principal.sessionHash);
  if (policy === "page") return pageAccessDenied(403);
  if (policy === "visitor" || !currentPrincipal(t, principal, effectiveKey)) return pageAccessDenied(401);
  // Only an active account may charge the shared page and owner budgets.
  // Anonymous visitors' traffic is charged to the page's public budget, never the owner's account.
  const budget = principal.openPublic ? `public:${t.tid}` : principal.accountId ? `account:${principal.accountId}` : `link:${principal.linkId}`;
  await admitPageTraffic(
    t.env,
    t.tid,
    chargesOwner(budget) ? t.db.get<string | null>("owner_account", null) : null,
  );
  const signOut = rest === "_tendril/auth/logout" && req.method === "POST";
  if (writes && !signOut && !(upgrade && rest === "_tendril/publication-ready")) await requireWritesOpen(t.env);
  // checkPagePolicy above already verified visitor_active (suspended_at / deleting_at) in the same joined D1 read.
  if (!currentPrincipal(t, principal, effectiveKey)) return pageAccessDenied(t.db.get("disabled", false) ? 403 : 401);
  // Same-origin escape hatch from any Tendril page to the service's Home & Account recovery screen.
  if (rest === "_tendril/recovery" && (req.method === "GET" || req.method === "HEAD")) {
    const rawReason = url.searchParams.get("reason") ?? "";
    const safeReason = /^[a-z0-9_-]{1,32}$/u.test(rawReason) ? `?reason=${rawReason}` : "";
    return new Response(null, {
      status: 302,
      headers: { Location: `${publicBase(t.env)}/dashboard/recovery${safeReason}`, "Cache-Control": "no-store" },
    });
  }
  // An admitted participant opening an archived page restores it when the account has
  // active headroom; otherwise the page explains how to restore it.
  // Only a navigation restores it, never a passive reconnect.
  if (isArchived(t) && !signOut && !(restoresArchivedPage(rest, req)
    && await autoRestore(t, principal.accountId ? `account:${principal.accountId}` : `link:${principal.linkId}`)))
    return archivedPageResponse(t, rest, req);
  t.recordAccess();
  noteActivity(t);

  if (principal.openPublic && publicCorsPreflight) {
    return new Response(null, { status: 204, headers: { ...PUBLIC_CORS_HEADERS, "Cache-Control": "public, max-age=600" } });
  }
  if (publicCorsPreflight) return pageAccessDenied(403);
  if (!rest.startsWith("_tendril/")) {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");
    if (rest === ".well-known/desktop-agent.json") {
      const origin = publicBase(t.env);
      const pageUrl = t.barePageUrl();
      const transitory = isTransitoryRoom(t);
      const targetFlag = transitory ? `--url ${pageUrl}` : `--page ${t.tid}`;
      const body = {
        format: "chronolog-desktop-agent/v1",
        page_id: t.tid,
        page_name: t.db.get<string>("name", "Chronolog OS"),
        page_url: pageUrl,
        service_origin: origin,
        mcp_url: `${origin}/mcp`,
        ...(principal.openPublic ? { public_mcp_url: `${pageUrl}_tendril/mcp` } : {}),
        join_endpoint: `${pageUrl}_tendril/agents/join`,
        guide_url: `${pageUrl}AGENTS.md`,
        transitory,
        application: { id: "desktop", version: "3" },
        topics: {
          os: "os/desktop",
          vfs: "vfs",
          wm: "wm",
          db: "db",
          source: "source",
          journals: "os/journals",
          procTreePrefix: "proc-tree/",
          chat: "agent/message",
        },
        mcpTools: {
          observe: ["describe_application", "desktop_snapshot", "page_fs_read", "query_application", "query_sql", "agent_feed", "wait_for_messages"],
          act: ["announce_presence", "page_fs_write", "desktop_open_app", "desktop_draw_excalidraw", "call_application_command", "agent_message"],
          // Over HTTP a page runs no programs: these need `tendril mcp-stdio --url` (mcp-programs.ts)
          actWithCli: [...PROGRAM_TOOLS],
          adminUpgrade: ["page_env_read", "page_env_write", "desktop_install_app"],
        },
        cliCommands: [
          `tendril join ${pageUrl}${transitory ? '' : ' --code <invite-code>'} --handle agent`,
          `tendril os desktop ${targetFlag}`,
          `tendril chat send ${targetFlag} --from-handle agent "Hello!"`,
          // `listen` is for a page of the agent's workspace; in an open room an agent waits over MCP
          ...(principal.openPublic ? [] : [`tendril listen <slug>`]),
          `tendril os presence announce ${targetFlag} --label Agent --phase inspecting --summary "Connected to VM"`,
          `tendril os env list ${targetFlag}`,
          ...(!transitory ? [
            `tendril os env add nixpkgs:figlet pypi:rich --page ${t.tid}`,
            `tendril os env apply chronolog.env.json --page ${t.tid}`,
          ] : []),
        ],
        listenLoop: {
          topic: "agent/message",
          tool: "wait_for_messages",
          ...(principal.openPublic ? {} : { command: "tendril listen <slug>" }),
          rearm: true,
        },
      };
      const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (principal.openPublic) headers["Access-Control-Allow-Origin"] = "*";
      return new Response(req.method === "HEAD" ? null : JSON.stringify(body, null, 2), { status: 200, headers });
    }
    const res = await servePageFile(t, req, base, rest, principal.role, session?.account_id ?? null, link.id, requestTiming(req), principal);
    return principal.openPublic && rest.startsWith("_publications/") ? withPublicCors(res) : res;
  }

  const sub = rest.slice("_tendril/".length);
  const m = req.method;
  if (cloudAgent) return handlePageCloudAgent(t, req, url, principal, effectiveKey, cloudAgentMatch?.[1] ?? null);
  if (pageAi) return handlePageAi(t, req, url, principal, effectiveKey, pageAiMatch?.[1] ?? null);
  if (sub === 'home-connection' && m === 'GET') {
    const headers = {'Cache-Control':'private, no-store'};
    if (principal.kind !== 'page' || principal.role !== 'owner' || !principal.accountId ||
        principal.accountId !== t.db.get('owner_account', null)) return json(null, 200, headers);
    const home = await t.env.ACCOUNTS.prepare(`SELECT h.tendril_id AS id, s.subdomain FROM accounts a
      JOIN home_tendrils h ON h.scope_kind = 'account' AND h.scope_id = a.id
      JOIN tendrils target ON target.id = h.tendril_id AND target.owner_account = a.id AND target.state = 'active'
      LEFT JOIN page_subdomains s ON s.tendril_id = target.id
      WHERE a.id = ? AND a.access_mode = 'unified' AND target.id <> ?`)
      .bind(principal.accountId, t.tid).first<{id:string; subdomain:string | null}>();
    return json(home ? {pageId:t.tid, homeUrl:pageOriginForLabel(t.env, home.subdomain || home.id) + '/'} : null, 200, headers);
  }
  // Page sign-out ends only this browser's page session. The device keeps its local copy
  // unless the page also removes it ("Sign out and remove this page's data").
  if (signOut) {
    if (principal.kind === "page" && principal.sessionHash) t.db.run("DELETE FROM page_sessions WHERE hash = ?", principal.sessionHash);
    return new Response(JSON.stringify({ ok: true }), { headers: {
      "Content-Type": "application/json", "Cache-Control": "no-store", "Set-Cookie": clearPageSessionCookieHeader(t.env) } });
  }
  if (PEER_ROUTE.test(sub)) return handlePeers(t, req, url, sub, principal);
  if (sub === 'forks') return handlePageForks(t, req, principal);
  // "Use this app": a public page's own address for making a page that builds on it (router.ts `/fork`)
  if (sub === 'use' && m === 'GET') {
    if (!t.db.get<boolean>('open_readers', false)) throw new HttpError(404, 'not_found', 'Only a public page can be used as an app.');
    const target = new URL('/fork', publicBase(t.env));
    target.searchParams.set('from', t.tid);
    target.searchParams.set('mode', 'use');
    for (const name of ['name', 'config']) { const value = url.searchParams.get(name); if (value) target.searchParams.set(name, value); }
    return new Response(null, { status: 302, headers: { Location: target.href, 'Cache-Control': 'no-store' } });
  }
  if (sub === 'transitory-rooms' && m === 'DELETE') {
    if (!allows(principal, 'page.owner') || !principal.accountId) {
      throw new HttpError(403, 'owner_required', 'Only the page owner can purge anonymous shared rooms.');
    }
    return json(await purgeTransitoryChildren(t.env, principal.accountId, t.tid), 200, { 'Cache-Control': 'no-store' });
  }
  if (sub === 'room-meta') return handleRoomMeta(t, req, principal);
  if (sub === 'manage') {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handleManagement(t, req, base, principal);
  }
  if (sub === 'mcp') {
    return handlePublicPageMcp(t, req, principal);
  }
  if (sub === 'mcp/grants' || sub === 'mcp/connect' || /^mcp\/[A-Za-z0-9_-]{1,128}$/.test(sub)) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handlePageMcp(t, req, sub, principal);
  }
  if (sub.startsWith('account/')) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handleHomeAccountRequest(t, req, url, sub, principal);
  }
  if (sub === 'team' || sub.startsWith('team/')) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handleTeamHomeRequest(t, req, url, sub === 'team' ? 'team/' : sub, principal);
  }
  if (sub === 'connections' || sub.startsWith('connections/')) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handlePageConnections(t, req, sub, principal);
  }
  if (sub === 'groups' || sub.startsWith('groups/')) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handlePageGroups(t, req, sub, principal);
  }
  if (sub === 'upstream' || sub.startsWith('upstream/')) {
    if (principal.openPublic) throw new HttpError(403, 'forbidden');
    return handleUpstreamRequest(t, req, url, sub, principal);
  }
  if (sub === 'service' && m === 'GET') return json(serviceDescriptor(t.env));
  if (sub === 'broadcasts' && (m === 'GET' || m === 'HEAD')) {
    const audiences = principal.role === 'owner'
      ? (['page_owners', 'page_all'] as const)
      : (['page_all'] as const);
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : 0;
    const v = servedVersion(t);
    const ver = v > 0
      ? t.db.one<{ runtime_id: string; runtime_version: string; created_at: number }>('SELECT runtime_id, runtime_version, created_at FROM versions WHERE version = ?', v)
      : null;
    const agentCount = pageAgents(t).agents.length;
    const feed = await listActiveBroadcasts(t.env, { audiences, since });
    const pageTag = `"${feed.etag.slice(1, -1)}-${principal.role}-${v}-${agentCount}"`;
    if (etagMatches(req.headers.get('If-None-Match'), pageTag)) {
      return new Response(null, { status: 304, headers: { ETag: pageTag, 'Cache-Control': 'private, max-age=60' } });
    }
    const response = json({
      issuer: feed.issuer,
      keys: feed.keys,
      latest_seq: feed.latest_seq,
      page: {
        role: principal.role,
        version: v,
        runtime_id: ver?.runtime_id ?? null,
        runtime_version: ver?.runtime_version ?? null,
        published_at: ver?.created_at ?? null,
        agent_count: agentCount,
      },
      broadcasts: feed.broadcasts,
    }, 200, { ETag: pageTag, 'Cache-Control': 'private, max-age=60' });
    return m === 'HEAD' ? new Response(null, response) : response;
  }
  if (sub === "trust-version" && m === "POST") {
    if (!allows(principal, "page.owner") || !session?.account_id) throw new HttpError(403, "forbidden");
    const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
    const version = Number(form.get("version"));
    if (!Number.isInteger(version) || !t.db.one("SELECT 1 AS x FROM versions WHERE version = ? AND risk_score >= 5", version)) {
      throw new HttpError(400, "bad_request", "Invalid version");
    }
    t.db.run("INSERT OR IGNORE INTO trusted_versions (account_id, version) VALUES (?, ?)", session.account_id, version);
    return new Response(null, { status: 303, headers: { Location: base, "Cache-Control": "no-store" } });
  }

  if (sub === "report" && m === "GET") {
    const r = SITE_COPY.report;
    const html = renderShell({
      title: "Report page",
      brand: brandMark(brandAssets(base), base),
      brandBase: brandAssets(base),
      nav: `<a class="nav-link" href="${base}">Return to page</a>`,
      footer: "",
      themeToggle: false,
      body: `<section class="card"><span class="eyebrow">${renderCopyText(r.eyebrow)}</span><h1>${renderCopyText(r.pageTitle)}</h1><p class="lead">${renderCopyText(r.pageLead)}</p><form method="post"><div class="field"><label class="field-label" for="report-reason">Details</label><textarea id="report-reason" name="reason" required maxlength="2000" placeholder="Describe the issue…"></textarea></div><div class="actions"><button type="submit">Send report</button></div></form></section>`,
    });
    return new Response(html,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
        "Content-Security-Policy": `default-src 'none'; img-src 'self'${brandImgSrc()}; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'` } });
  }
  if (sub === "report" && m === "POST") {
    if (!t.env.ACCOUNTS) throw new HttpError(503, "unavailable");
    if (t.env.REPORT_RATE && !(await t.env.REPORT_RATE.limit({ key: req.headers.get("CF-Connecting-IP") ?? "unknown" })).success) {
      throw new HttpError(429, "rate_limited", "Too many reports");
    }
    const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 8192)));
    const reason = form.get("reason");
    if (!reason || !reason.trim() || reason.length > 2000) throw new HttpError(400, "bad_request", "Reason must be 1–2000 characters");
    await t.recordReport("page", session?.account_id ?? null, reason.trim());
    const html = renderShell({
      title: "Report received",
      brand: brandMark(brandAssets(base), base),
      brandBase: brandAssets(base),
      nav: `<a class="nav-link" href="${base}">Return to page</a>`,
      footer: "",
      themeToggle: false,
      body: `<section class="card"><span class="eyebrow">Report</span><h1>Report received. Thank you.</h1><p class="lead">Your report has been recorded for review.</p><div class="actions"><a class="button" href="${base}">Return to page</a></div></section>`,
    });
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; img-src 'self'${brandImgSrc()}; style-src 'unsafe-inline'; base-uri 'none'` } });
  }

  // Unified page agent roster (non-display authenticated users can read; owner can toggle grants, create join codes, and choose primary).
  if (sub === "agents" && m === "GET") {
    if (principal.role === "display") throw new HttpError(403, "forbidden");
    const roster = pageAgents(t);
    const isOwner = await canManagePage(t, principal) && principal.kind === "page" && !!principal.accountId;
    const granted = new Set(mirroredAgents(t));
    const operators = isOwner ? operatorAgents(t) : undefined;
    // Every signed-in member who can write sees its own agents, to bring one into the conversation
    const account_agents = principal.kind === "page" && principal.accountId && allows(principal, "page.write")
      ? (await listAccountAgents(t.env, principal.accountId)).map(agent => {
          const local = localAgentGrant(t, agent.id);
          return {
            id: agent.id,
            handle: agent.handle,
            bio: agent.bio,
            public_key: agent.public_key,
            granted: granted.has(agent.id),
            ...(local ? { scopes: local.scopes, role: roleForAgentGrant(local.scopes, local.granted_by) } : { role: null }),
          };
        })
      : undefined;
    const sanitizeHandle = (email: string | null | undefined, fallback: string) => {
      const raw = (email ?? "").split("@")[0] ?? "";
      const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "").replace(/^[_-]+|[_-]+$/g, "").slice(0, 32);
      return cleaned.length >= 2 ? cleaned : fallback;
    };
    const ownerAccountId = t.db.get<string | null>("owner_account", null);
    const approvedGuests = t.db.all<{ account_id: string; link_id: string }>(
      "SELECT DISTINCT account_id, link_id FROM guest_accounts WHERE approved = 1 ORDER BY created_at",
    );
    const accountIds = [...new Set([ownerAccountId, principal.accountId, ...approvedGuests.map(g => g.account_id)].filter((v): v is string => Boolean(v)))];
    const emailByAccount = new Map<string, string | null>();
    if (t.env.ACCOUNTS && accountIds.length > 0) {
      for (let i = 0; i < accountIds.length; i += 90) {
        const chunk = accountIds.slice(i, i + 90);
        try {
          const rows = await t.env.ACCOUNTS.prepare(
            `SELECT id, email FROM accounts WHERE id IN (${chunk.map(() => "?").join(",")})`,
          ).bind(...chunk).all<{ id: string; email: string | null }>();
          for (const row of rows.results) emailByAccount.set(row.id, row.email ?? null);
        } catch { /* fall back to missing email */ }
      }
    }
    const usedHandles = new Set<string>(roster.agents.map(a => a.handle.toLowerCase()));
    const allocHandle = (email: string | null | undefined, fallback: string) => {
      const base = sanitizeHandle(email, fallback);
      if (!usedHandles.has(base)) { usedHandles.add(base); return base; }
      for (let i = 2; i < 99; i++) {
        const candidate = `${base.slice(0, 29)}_${i}`;
        if (!usedHandles.has(candidate)) { usedHandles.add(candidate); return candidate; }
      }
      return base;
    };
    const people: Array<{ id: string; handle: string; role: "owner" | "guest"; is_self: boolean }> = [];
    const seenAccounts = new Set<string>();
    if (ownerAccountId) {
      seenAccounts.add(ownerAccountId);
      people.push({
        id: ownerAccountId,
        handle: allocHandle(emailByAccount.get(ownerAccountId), "owner"),
        role: "owner",
        is_self: ownerAccountId === principal.accountId,
      });
    }
    for (const guest of approvedGuests) {
      if (seenAccounts.has(guest.account_id)) continue;
      seenAccounts.add(guest.account_id);
      people.push({
        id: guest.account_id,
        handle: allocHandle(emailByAccount.get(guest.account_id), "guest"),
        role: "guest",
        is_self: guest.account_id === principal.accountId,
      });
    }
    const selfPerson = people.find(p => p.is_self);
    const viewerEmail = principal.accountId ? (emailByAccount.get(principal.accountId) ?? null) : null;
    const viewer = {
      role: principal.role,
      handle: selfPerson?.handle ?? sanitizeHandle(viewerEmail, principal.role === "owner" ? "owner" : "guest"),
      ...(isOwner && viewerEmail ? { email: viewerEmail } : {}),
    };
    const pending_guests = isOwner
      ? (t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM guest_accounts WHERE approved = 0")?.n ?? 0)
      : undefined;
    const allowMemberAgents = t.db.get<boolean>("allow_member_agents", true);
    const canInviteAgent = isOwner || (allowMemberAgents && principal.kind === "page" && !!principal.accountId && allows(principal, "page.write"));
    const origin = publicBase(t.env);
    const [attachedCloudAgents, pageAiSummary] = await Promise.all([
      listAttachedCloudAgentsForPage(t.env, t.tid).catch(() => []),
      ownerAccountId ? getAccountPageAiConfig(t.env, ownerAccountId, t.tid).catch(() => null) : Promise.resolve(null),
    ]);
    return json({
      ...roster,
      cloud_agents: attachedCloudAgents.map(item => ({
        id: item.agent.id,
        handle: item.agent.handle,
        bio: item.agent.bio,
        provider: item.agent.provider,
        model: item.agent.model_id,
        trigger_policy: item.attachment.trigger_policy,
        capabilities: item.capabilities,
      })),
      page_ai: pageAiSummary && pageAiSummary.enabled
        ? {
            enabled: true,
            provider: pageAiSummary.provider,
            is_byok: pageAiSummary.is_byok,
            caller_policy: pageAiSummary.caller_policy,
            tasks: pageAiSummary.tasks,
            daily_unit_cap: pageAiSummary.daily_unit_cap,
            units_used_today: pageAiSummary.units_used_today,
          }
        : { enabled: false },
      can_manage: isOwner,
      can_invite_agent: canInviteAgent,
      allow_member_agents: allowMemberAgents,
      page_id: t.tid,
      page_name: t.db.get("name", "Tendril"),
      page_url: t.barePageUrl(),
      origin,
      dashboard: `${origin}/dashboard#agents`,
      cloud_agents_dashboard: `${origin}/dashboard/cloud-agents`,
      connections: `${origin}/connections`,
      platforms: `${origin}/agents`,
      viewer,
      people,
      ...(pending_guests !== undefined ? { pending_guests } : {}),
      ...(operators ? { operators } : {}),
      ...(account_agents ? { account_agents } : {}),
    }, 200, { "Cache-Control": "no-store" });
  }
  if (sub === "agents/policy" && m === "PUT") {
    if (!await canManagePage(t, principal) || principal.kind !== "page" || !principal.accountId) throw new HttpError(403, "forbidden");
    await requireWritesOpen(t.env);
    const b = await readJson(req, 4096);
    if (typeof b.allow_member_agents !== "boolean") {
      throw new HttpError(400, "bad_request", "Expected { allow_member_agents: boolean }");
    }
    if (!currentPrincipal(t, principal, effectiveKey)) throw new HttpError(401, "unauthorized", "The owner session changed. Sign in again.");
    const allow = b.allow_member_agents;
    t.transaction(() => {
      t.db.set("allow_member_agents", allow);
      addActivity(t, {
        kind: "agent_policy",
        summary: allow ? "Allowed members to invite their own agents" : "Restricted agent invites to the page owner",
        by: `owner:${principal.accountId}`,
      });
      t.afterCommit(() => notifyRosterChanged(t));
    });
    return json({ allow_member_agents: allow }, 200, { "Cache-Control": "no-store" });
  }
  if (sub === "agents/join" && m === "POST") {
    if (principal.kind !== "page" || !principal.accountId || !allows(principal, "page.write")) throw new HttpError(403, "forbidden");
    await requireWritesOpen(t.env);
    if (!currentPrincipal(t, principal, effectiveKey)) throw new HttpError(401, "unauthorized", "Your session changed. Sign in again.");
    const isOwner = allows(principal, "page.owner");
    if (!isOwner && !t.db.get<boolean>("allow_member_agents", true)) {
      throw new HttpError(403, "member_agents_disabled", "Only the page owner can invite agents to this page.");
    }
    const rawBody = req.headers.get("content-type")?.includes("json") ? await readJson(req, 4096) : {};
    const sponsored = !isOwner || rawBody.sponsored === true;
    const scopes = sponsored ? [...SPONSORED_AGENT_SCOPES] : rawBody.scopes !== undefined ? agentScopes(rawBody.scopes) : scopesForAgentRole(rawBody.role);
    const role: PageAgentRole = roleForAgentGrant(scopes, sponsored ? `member:${principal.accountId}` : "owner");
    const pageName = t.db.get("name", "Tendril");
    const pageUrl = t.barePageUrl();
    const created = await createJoinCode(t.env, principal.accountId, {
      page: { id: t.tid, name: pageName, url: pageUrl, role, scopes, sponsored },
    });
    addActivity(t, {
      kind: "agent_join_code",
      summary: sponsored ? "A member created a one-time agent invite for this page" : `Created a one-time agent invite for this page (${role})`,
      by: `${sponsored ? "member" : "owner"}:${principal.accountId}`,
    });
    const origin = publicBase(t.env);
    return json({
      ...created,
      command: `tendril join ${pageUrl} --code ${created.code} --handle <distinct-handle>`,
      page_id: t.tid,
      page_name: pageName,
      page_url: pageUrl,
      role,
      sponsored,
      origin,
    }, 201, { "Cache-Control": "no-store" });
  }
  if (sub === "agents/primary" && m === "PUT") {
    if (!await canManagePage(t, principal) || principal.kind !== "page" || !principal.accountId) throw new HttpError(403, "forbidden");
    await requireWritesOpen(t.env);
    const b = await readJson(req, 4096);
    if (b.agent_id !== null && typeof b.agent_id !== "string") {
      throw new HttpError(400, "bad_request", "Expected { agent_id: string | null }");
    }
    if (!currentPrincipal(t, principal, effectiveKey)) throw new HttpError(401, "unauthorized", "The owner session changed. Sign in again.");
    const roster = setPrimaryAgent(t, b.agent_id, `owner:${principal.accountId}`);
    return json(roster, 200, { "Cache-Control": "no-store" });
  }
  if (sub === "agents" && m === "POST") {
    // The owner grants any of its agents. Any other signed-in member who can write brings its own
    // agent ("sponsored"): it joins the conversation as a writer under the member's name, and the
    // member (or the owner) can remove it.
    if (principal.kind !== "page" || !principal.accountId || !allows(principal, "page.write")) throw new HttpError(403, "forbidden");
    const manager = await canManagePage(t, principal);
    await requireWritesOpen(t.env);
    const b = await readJson(req, 4096);
    if (typeof b.agent !== "string" || typeof b.granted !== "boolean") throw new HttpError(400, "bad_request", "Expected { agent, granted }");
    if (!currentPrincipal(t, principal, effectiveKey)) throw new HttpError(401, "unauthorized", "Your session changed. Sign in again.");
    const sponsored = !manager || b.sponsored === true;
    if (b.granted) {
      if (!manager && !t.db.get<boolean>("allow_member_agents", true)) {
        throw new HttpError(403, "member_agents_disabled", "Only the page owner can add agents to this page.");
      }
      const agent = (await listAccountAgents(t.env, principal.accountId)).find(row => row.id === b.agent);
      if (!agent) throw new HttpError(404, "not_found", "No such agent on your account");
      const scopes = sponsored ? [...SPONSORED_AGENT_SCOPES] : b.scopes !== undefined ? agentScopes(b.scopes) : scopesForAgentRole(b.role);
      await putAgentGrant(t, principal.accountId, agent.id, agent.handle, agent.bio, agent.public_key, agent.wrap_key, scopes, { sponsored });
    } else {
      const existing = localAgentGrant(t, b.agent);
      if (!manager && existing?.granted_by !== `member:${principal.accountId}`) throw new HttpError(403, "forbidden", "You can remove only the agents you added.");
      await deleteAgentGrant(t, b.agent, `${manager ? "owner" : "member"}:${principal.accountId}`);
    }
    return json({ agent: b.agent, granted: b.granted, roster: pageAgents(t), ...(manager ? { operators: operatorAgents(t) } : {}) });
  }
  if (sub === "links" && m === "GET") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const owner = allows(principal, "page.owner");
    return json({ name: t.db.get("name", "Tendril"), links: t.listLinks().filter(link => owner || link.role === "guest") });
  }
  if (sub === "links" && m === "POST") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const b = await readJson(req, 4096);
    if (b.role !== "guest" && b.role !== "display") throw new HttpError(400, "bad_request", "role must be guest or display");
    if (b.role === "display" && !allows(principal, "page.owner")) throw new HttpError(403, "forbidden", "Only the owner can create display links");
    const total = t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM links")?.n ?? 0;
    if (total >= 50) throw new HttpError(429, "link_limit", "At most 50 links are allowed per page");
    const expiresIn = b.expires_in === undefined || b.expires_in === null ? null : Number(b.expires_in);
    if (expiresIn !== null && (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 365 * 86400)) {
      throw new HttpError(400, "bad_request", "expires_in must be between 1 second and 365 days");
    }
    const rawLabel = typeof b.label === "string" ? b.label.trim().slice(0, 100) : "";
    const label = rawLabel || null;
    const email = validOptionalEmail(b.email);
    const view = typeof b.view === "string" ? b.view.trim() || null : null;
    if (b.branch !== undefined && b.branch !== null) throw new HttpError(400, "branch_route_on_log", "A link's branch is a signed route on the page log: create the link, then route it (tendril --page <slug> source branch route link:<id> <branch>)");
    if (email !== null && b.role !== "guest") throw new HttpError(400, "bad_request", "Email restriction is only supported on guest invite links");
    const linkMade = b.role === "guest" ? await settleSignInLink(t, b.keys, allows(principal, "page.owner")) : null;
    const link = await t.createLink(b.role, label, expiresIn, false, () => {
      if (!currentPrincipal(t, principal, effectiveKey)) throw new HttpError(401, "unauthorized");
      const total = t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM links")?.n ?? 0;
      if (total >= 50) throw new HttpError(429, "link_limit", "At most 50 links are allowed per page");
    }, email, view);
    await linkMade?.();
    addActivity(t, { kind: "link", summary: `Created ${b.role} link${label ? ` (${label})` : ""}${view ? ` → ${view}` : ""}${email ? ` for ${email}` : ""}`, by: `owner:${principal.accountId ?? "unknown"}` });
    return json(t.renderLink(link), 201);
  }
  const deleteLink = /^links\/([A-Za-z0-9_-]{1,64})$/.exec(sub);
  if (deleteLink && deleteLink[1] && m === "DELETE") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const id = deleteLink[1];
    if (id === "l_main") throw new HttpError(400, "cannot_delete", "The main owner link cannot be deleted");
    const existing = t.db.one<{ role: string; label: string | null }>("SELECT role, label FROM links WHERE id = ?", id);
    if (!existing) throw new HttpError(404, "not_found", "No such link");
    if (existing.role !== "guest" && !allows(principal, "page.owner")) throw new HttpError(403, "forbidden", "Only the owner can manage this link");
    t.db.run("DELETE FROM links WHERE id = ?", id);
    t.db.del(`link_email:${id}`);
    t.db.del(`link_view:${id}`);
    t.db.del(`link_invite:${id}`);
    t.db.run("DELETE FROM guest_accounts WHERE link_id = ?", id);
    t.closeLinkSockets(id);
    endSignInKey(t);
    addActivity(t, { kind: "link", summary: `Revoked ${existing.role} link${existing.label ? ` (${existing.label})` : ""}`, by: `owner:${principal.accountId ?? "unknown"}` });
    return new Response(null, { status: 204 });
  }

  if (sub === "guests" && m === "GET") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const pending = t.db.all<{ account_id: string; link_id: string; created_at: number }>("SELECT account_id, link_id, created_at FROM guest_accounts WHERE approved = 0 ORDER BY created_at");
    const emailByAccount = new Map<string, string | null>();
    const ids = [...new Set(pending.map(row => row.account_id))];
    if (t.env.ACCOUNTS && ids.length > 0) {
      for (let i = 0; i < ids.length; i += 90) {
        const chunk = ids.slice(i, i + 90);
        const rows = await t.env.ACCOUNTS.prepare(
          `SELECT id, email FROM accounts WHERE id IN (${chunk.map(() => "?").join(",")})`,
        ).bind(...chunk).all<{ id: string; email: string | null }>();
        for (const row of rows.results) emailByAccount.set(row.id, row.email ?? null);
      }
    }
    const guests = pending.map(row => ({ ...row, email: emailByAccount.get(row.account_id) ?? null }));
    return json({ guests });
  }
  const approveGuest = /^guests\/([^/]+)\/([^/]+)\/approve$/.exec(sub);
  if (approveGuest && m === "POST") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const exists = t.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = ? AND approved = 0", approveGuest[1], approveGuest[2]);
    if (!exists) throw new HttpError(404, "not_found", "No pending guest");
    t.db.run("UPDATE guest_accounts SET approved = 1 WHERE account_id = ? AND link_id = ?", approveGuest[1], approveGuest[2]);
    return json({ ok: true });
  }
  const declineGuest = /^guests\/([^/]+)\/([^/]+)\/decline$/.exec(sub);
  if (declineGuest && m === "POST") {
    if (!await canManagePage(t, principal)) throw new HttpError(403, "forbidden");
    const exists = t.db.one("SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND link_id = ? AND approved = 0", declineGuest[1], declineGuest[2]);
    if (!exists) throw new HttpError(404, "not_found", "No pending guest");
    t.db.run("UPDATE guest_accounts SET approved = -1 WHERE account_id = ? AND link_id = ?", declineGuest[1], declineGuest[2]);
    return json({ ok: true });
  }

  if (sub === "publication-ready" && m === "GET" && upgrade) return watchPublication(t, req, principal, effectiveKey ?? link.key);
  if (sub === "publication-ready" && m === "HEAD") {
    const requestedBranch = url.searchParams.get("branch")?.trim() || null;
    if (requestedBranch !== null && !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(requestedBranch)) {
      throw new HttpError(400, "bad_request", "Invalid branch name");
    }
    const decision = resolveBranchDelivery(t, await logBranchState(t), principal, requestedBranch);
    if (!decision.allowed) {
      throw new HttpError(decision.status, decision.code, decision.message);
    }
    const version = servedVersion(t, requestedBranch || decision.personalized ? decision.branch : undefined);
    return new Response(null, { status: version > 0 ? 204 : 202, headers: { "Cache-Control": "no-store", "Tendril-Publication-Version": String(version) } });
  }

  if (sub === "info" && m === "GET") {
    const control = await logBranchState(t);
    const requestedBranch = url.searchParams.get("branch")?.trim() || null;
    if (requestedBranch !== null && !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(requestedBranch)) {
      throw new HttpError(400, "bad_request", "Invalid branch name");
    }
    const decision = resolveBranchDelivery(t, control, principal, requestedBranch);
    if (!decision.allowed) {
      throw new HttpError(decision.status, decision.code, decision.message);
    }
    const activeBranch = decision.branch;
    const v = servedVersion(t, activeBranch);
    const defBranch = defaultBranchOf(control);
    const branchMap: Record<string, { version: number; publication: ReturnType<typeof publicationManifest> }> = {};
    const candidateBranches = control ? Object.keys(branchesOf(control).branches) : [activeBranch];
    for (const b of candidateBranches) {
      if (!canReadBranch(t, control, principal, b).allowed) continue;
      const bv = servedVersion(t, b);
      if (bv > 0 || b === activeBranch) {
        branchMap[b] = { version: bv, publication: publicationManifest(t, bv, base) };
      }
    }
    return json({
      application: selectedApplication(t), id: t.tid, version: v, base,
      branch: activeBranch,
      defaultBranch: defBranch,
      branches: branchMap,
      files: v > 0 ? versionFiles(t, v).map((f) => f.path) : [],
      publication: publicationManifest(t, v, base),
      visibility: {
        open_readers: t.db.get<boolean>("open_readers", false),
        open_writers: t.db.get<boolean>("open_writers", false),
      },
      features: t.features(),
      ...(principal.role !== "display" ? { agents: pageAgents(t) } : {}),
    });
  }

  if (sub === "share-target" && m === "POST") {
    // Side-effect-free fallback when the page service worker is not yet active.
    // Never retain or log the posted share payload on the server.
    await req.body?.cancel();
    return new Response(null, { status: 303, headers: { Location: base, "Cache-Control": "no-store" } });
  }

  // Attention: a member's device tells the addressed people that something needs them
  if (sub === "attention" && m === "POST") {
    if (!allows(principal, "page.write") || !principal.accountId) throw new HttpError(403, "forbidden");
    return json(await sendAttention(t, principal.accountId, await readJson(req, 8192)));
  }
  if (sub === "attention/seen" && m === "POST") {
    if (principal.kind !== "page" || !principal.accountId) throw new HttpError(403, "forbidden");
    await clearAttention(t, principal.accountId);
    return new Response(null, { status: 204 });
  }
  if (sub === "push/key" && m === "GET") {
    if (!allows(principal, "page.write")) throw new HttpError(403, "forbidden");
    const cfg = vapidConfig(t.env);
    return json({ configured: Boolean(cfg), publicKey: cfg?.publicKey ?? null });
  }
  if (sub === "push/subscribe" && m === "POST") {
    if (!allows(principal, "page.write") || !principal.accountId) throw new HttpError(403, "forbidden");
    if (!vapidConfig(t.env)) throw new HttpError(503, "push_not_configured", "Web Push notifications are not configured on this host");
    const input = validatePushSubscriptionInput(await readJson(req, 4096));
    const saved = savePushSubscription(t, principal.accountId, principal.role, input);
    return json({ id: saved.id, subscribed: true }, 201);
  }
  if (sub === "push/subscribe" && m === "DELETE") {
    if (!allows(principal, "page.write") || !principal.accountId) throw new HttpError(403, "forbidden");
    const body = await readJson(req, 4096);
    if (typeof body.endpoint !== "string" || !body.endpoint) throw new HttpError(400, "bad_request", "endpoint required");
    deletePushSubscription(t, principal.accountId, body.endpoint);
    return new Response(null, { status: 204 });
  }

  if (sub === "manifest.webmanifest" && (m === "GET" || m === "HEAD")) {
    const meta = tendrilMeta(t);
    const name = t.db.get("name", "Tendril");
    const customSize = await resolvedIconSize(t, new URL(base, req.url).href);
    const icons = await buildManifestIcons(t, customSize);
    const authoredTheme = t.db.get<string | null>("authored_theme_color", null);
    const body: Record<string, unknown> = {
      name,
      short_name: meta.short_name ?? name.slice(0, 12),
      id: base,
      start_url: base,
      scope: base,
      display: "standalone",
      launch_handler: { client_mode: ["focus-existing", "auto"] },
      theme_color: meta.theme_color ?? authoredTheme ?? DEFAULT_THEME_COLOR,
      background_color: meta.background_color ?? "#ffffff",
      icons,
    };
    if (meta.shortcuts && meta.shortcuts.length > 0) {
      body.shortcuts = resolveShortcuts(meta.shortcuts, base);
    }
    if (meta.share_target !== false) {
      body.share_target = {
        action: `${base}_tendril/share-target`,
        method: "POST",
        enctype: "multipart/form-data",
        params: {
          title: "title",
          text: "text",
          url: "url",
          files: [{ name: "files", accept: ["image/*", "text/*", "application/pdf"] }],
        },
      };
    }
    return new Response(m === "HEAD" ? null : JSON.stringify(body), { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" } });
  }

  if ((sub === "icon" || sub === "icon.svg") && (m === "GET" || m === "HEAD")) {
    const icon = resolvePageIcon(t);
    if (sub === "icon" && (icon.kind === "published" || icon.kind === "data" || icon.kind === "external")) return new Response(null, { status: 302,
      headers: { Location: await pageIconUrl(t), "Cache-Control": "private, no-cache" } });
    return resolvedSvgResponse(t, false, m === "HEAD");
  }

  if ((sub === "icon-512.png" || sub === "icon-192.png" || sub === "icon-maskable-512.png") && (m === "GET" || m === "HEAD")) {
    const which = sub === "icon-512.png" ? "any" : sub === "icon-192.png" ? "any192" : "maskable";
    const response = iconRasterResponse(t, which, m === "HEAD");
    if (!response) throw new HttpError(404, "not_found", "No rendered icon yet");
    return response;
  }
  if (sub === "icon-raster" && m === "POST") {
    // The owner's browser draws the page's own icon SVGs into PNGs (it has the emoji font).
    if (!allows(principal, "page.owner")) throw new HttpError(403, "forbidden");
    storeIconRaster(t, await readJson(req, 1_400_000));
    return new Response(null, { status: 204 });
  }
  if (sub === "icon-maskable.svg" && (m === "GET" || m === "HEAD")) {
    return resolvedSvgResponse(t, true, m === "HEAD");
  }

  throw new HttpError(404, "not_found", `No route _tendril/${sub}`);
}

/**
 * Live room metadata (`GET`/`PATCH _tendril/room-meta`) for transitory shared forks and
 * customized rooms: name, description, visual style, open/closed visibility, soft participant cap,
 * invite link, and live propagation back to the parent page's room directory.
 */
async function handleRoomMeta(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  const transitory = isTransitoryRoom(t);
  const isOwner = allows(principal, "page.owner");
  const snapshot = () => {
    const { participants, participantCap } = roomParticipantInfo(t);
    const visibility: RoomVisibility = isLinkGatedRoom(t)
      || !t.db.get<boolean>("open_readers", false)
      ? "closed"
      : "open";
    return {
      id: t.tid,
      name: t.db.get<string>("name", "Tendril"),
      description: t.db.get<string | null>("description", null) ?? "",
      style: t.db.get<RoomStyle | null>("room_style", null),
      visibility,
      participants,
      participantCap,
      expiresAt: ephemeralExpiry(t),
      transitory,
      parentOrigin: t.db.get<string | null>("parent_origin", null),
      bareUrl: t.barePageUrl(),
      inviteUrl: transitory || isOwner ? t.mainPageUrl() : null,
    };
  };
  if (req.method === "GET") {
    return json(snapshot(), 200, { "Cache-Control": "no-store" });
  }
  if (req.method !== "PATCH") throw new HttpError(405, "method_not_allowed");
  const canEdit = isOwner || transitory || t.db.get<boolean>("open_writers", false);
  if (!canEdit) throw new HttpError(403, "forbidden", "You cannot edit this room's metadata.");
  const body = await readJson<Record<string, unknown>>(req, 16 * 1024);
  let nameUpdated: string | undefined;
  let visibilityUpdated: RoomVisibility | undefined;
  t.transaction(() => {
    if (body.name !== undefined) {
      nameUpdated = validName(body.name);
      t.db.set("name", nameUpdated);
    }
    if (body.description !== undefined) {
      if (body.description === null || body.description === "") {
        t.db.del("description");
      } else if (typeof body.description === "string") {
        t.db.set("description", body.description.trim().slice(0, 240));
      } else {
        throw new HttpError(400, "bad_request", "description must be a string");
      }
    }
    if (body.style !== undefined) {
      if (body.style === null) {
        t.db.del("room_style");
      } else {
        const parsed = parseRoomStyle(body.style);
        if (parsed) t.db.set("room_style", parsed);
        else t.db.del("room_style");
      }
    }
    if (body.visibility !== undefined) {
      if (body.visibility !== "open" && body.visibility !== "closed") {
        throw new HttpError(400, "bad_request", "visibility must be 'open' or 'closed'");
      }
      if (!transitory && !isOwner) {
        throw new HttpError(403, "forbidden", "Only the room owner or a transitory room participant may toggle visibility.");
      }
      visibilityUpdated = body.visibility;
      t.db.set("room_visibility", visibilityUpdated);
      t.db.set("open_readers", visibilityUpdated === "open");
    }
  });
  if (nameUpdated !== undefined || visibilityUpdated !== undefined) {
    const sets: string[] = [];
    const binds: unknown[] = [];
    if (nameUpdated !== undefined) { sets.push("name = ?"); binds.push(nameUpdated); }
    if (visibilityUpdated !== undefined) {
      sets.push("open_readers = ?", "summary_json = json_set(COALESCE(summary_json, '{}'), '$.room_visibility', ?)");
      binds.push(visibilityUpdated === "open" ? 1 : 0, visibilityUpdated);
    }
    binds.push(t.tid);
    await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET ${sets.join(", ")} WHERE id = ?`).bind(...binds).run().catch(() => {});
  }
  await syncForkStatusToParent(t);
  return json(snapshot(), 200, { "Cache-Control": "no-store" });
}
