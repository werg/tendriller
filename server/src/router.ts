import { routeMcp, routeMcpHttpGateway } from './mcp-gateway';
import { runtimeAsset, immutableAsset } from "./runtime-assets";
import { renderErrorPage, renderShell, servicePage } from "./accounts/ui";
import { copyAttrs, renderCopyText, SITE_COPY } from "./site-copy";
import { schemaDocument } from "../../contract/index.mjs";
// Worker router: authenticates nothing per-tendril itself; it routes to the Durable Object.
import type { Env } from "./env";
import { routeAuth, serviceSession } from "./accounts/auth";
import { routeIntegrationOAuth } from "./accounts/integration-oauth";
import { handleOutboundCallback, routeOutboundOAuthApi } from "./oauth-outbound/routes";
import { routeGroupsApi } from "./groups/org-groups";
import { dashboard } from "./accounts/keys";
import { getAccountHomes } from "./home-tendrils";
import { handleTeamsApiRoute, registerOfficialTemplate, routeDirectoryUrl, routeTeamInvite } from "./teams";
import { accountLanding } from "./accounts/access";
import { resolvePersonalHome } from "./steward";
import { routeAccountPagesApi } from "./accounts/pages-api";
import { allocateFork, forkLifetime, forkSourceName, type ForkLifetime } from "./owner-pages";
import { requireWritesOpen } from "./service-state";
import { accountData } from "./accounts/data";
import { reportPage } from "./abuse/report";
import { adminAccount, adminPage, appealPage } from "./abuse/admin";
import { ADMIN_API_PREFIX, routeAdministration } from "./admin/routes";
import { checkBroadcastAdminToken, createBroadcast, fleetVersionSummary, getChangelog, listActiveBroadcasts, listAllBroadcastsForAdmin, publicBroadcastKeys, revokeBroadcast, validAudienceParam } from "./broadcasts";
import { budgetWebhook } from "./budget";
import { polarWebhookRoute, pricingPage, routeBillingDashboard, selfHostPage } from "./billing/routes";
import { resolveCustomDomainRequest, routeCustomDomains } from "./custom-domains";
import { resolveSubdomainRequest } from "./subdomains";
import { isTunnelPreviewHost, routeTunnelPreview } from "./tunnel-preview";
import { redeemPageCode, redeemPageSession, routeInvite, routePageAuth } from "./accounts/page";
import { authFormAction, pageSignInChecked, pageSignInCheckedCookieHeader, readPageSessionCookie } from "./accounts/local-auth";
import { passkeyBroker } from "./passkey-broker";
import { CORS_HEADERS, errorResponse, json, readBody, readJson, toErrorResponse, withCors } from "./http";
import { escapeHtml, landingPage } from "./inject";
import { etagMatches, immutableObject } from "./immutable-cache";
import { BROADCAST_ID_RE, TENDRIL_ID_RE } from "./ids";
import { agentPlatformHtml, agentPlatformIndexHtml, agentPlatformIndexMd, agentPlatformMd } from "./agent-platforms";
import { internalHeaders, routeAgentApi } from "./agents";
import { serviceDescriptor } from "./descriptor";
import { hostAttestationKey } from "./host-attestation";
import { onboardingDescriptor, onboardingLinks } from "./onboarding";
import { capabilityCatalog } from "./capability-catalog";
import { isBranchPreview, parseBarePagePath, parseKeyedPagePath, parsePageHostLabel, publicBase, type PageRoute } from "./urls";
import { serviceReadiness } from "./service-state";
import { PAGE_ACCESS_HEADER } from "./page";
import { pinnedAssetResponse, resolvePinnedFile, warmAcceptedPublication, type PinnedGrant } from "./files";
import { pinnedGrant, pinnedGrantKey } from "./pinned-grants";
import { verifyIconToken } from "./page-icon";
import type { CacheContext } from "./immutable-cache";
import { ServerTiming, withServerTiming } from "./server-timing";
import { TtlCache } from "./isolate-cache";
import { headListing, historySegmentKey, HISTORY_OBJECT_MAX_AGE_S } from "./history-archive";

function stub(env: Env, id: string): DurableObjectStub {
  return env.TENDRIL.get(env.TENDRIL.idFromName(id));
}

/** Forwards a request to the tendril's Durable Object under an internal path. */
function forward(env: Env, id: string, kind: string, req: Request, url: URL, headers: Record<string, string>): Promise<Response> {
  const h = internalHeaders(req);
  h.set("x-tendril-id", id);
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  const init: RequestInit = { method: req.method, headers: h, signal: req.signal, ...(kind === "mcp" || kind === "page" ? { redirect: "manual" } : {}) };
  if (req.method !== "GET" && req.method !== "HEAD") init.body = req.body;
  return stub(env, id).fetch(new Request(`https://tendril.internal/${kind}${url.search}`, init));
}

/** A top-level document navigation (Fetch Metadata); anything else keeps the plain redirect. */
function isDocumentNavigation(req: Request): boolean {
  return req.headers.get("Sec-Fetch-Mode") === "navigate" && req.headers.get("Sec-Fetch-Dest") === "document";
}

function sessionRedirect(location: string, cookie?: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * The page sign-in exchange answers a navigation with the page document itself instead of a
 * 303 to it: one round trip less on every first visit, and the document's preloads start a
 * hop earlier. The code was already redeemed (single use) before this runs. The document is
 * fetched exactly as the page base would be, with the new session cookie; its address is
 * replaced with the clean base before any other script runs, so a reload, a bookmark or the
 * history entry never holds the spent code. The response is never stored (no-store,
 * `Vary: Cookie`) and sends no referrer. Anything but an HTML document falls back to the redirect.
 */
async function sessionDocument(env: Env, req: Request, page: PageRoute, redeemed: { target: string; cookie: string }, timing: ServerTiming,
  context: CacheContext | undefined): Promise<Response | null> {
  const target = new URL(redeemed.target);
  const pair = redeemed.cookie.split(";")[0]!, name = pair.slice(0, pair.indexOf("="));
  const cookies = (req.headers.get("Cookie") ?? "").split(";").map(item => item.trim()).filter(item => item && !item.startsWith(`${name}=`));
  const headers = internalHeaders(req);
  headers.set("Cookie", [...cookies, pair].join("; "));
  const docReq = new Request(target.toString(), { method: "GET", headers, signal: req.signal });
  const response = await timing.time("do", () => forward(env, page.id, "page", docReq, target, {
    "x-tendril-key": page.key,
    ...(page.bare ? { "x-tendril-bare": "1" } : {}),
    "x-tendril-origin": target.origin,
    "x-tendril-base": page.base,
    "x-tendril-rest": encodeURIComponent(""),
    "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "",
  }));
  if (response.status !== 200 || response.headers.get(PAGE_ACCESS_HEADER) || !/^text\/html\b/i.test(response.headers.get("Content-Type") ?? "")) {
    await response.body?.cancel();
    return null;
  }
  warmAcceptedPublication(env, page.id, response, context);
  const html = await response.text();
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) return null;
  const clean = JSON.stringify(target.pathname + target.search).replace(/</g, "\\u003c");
  const replace = `<script>history.replaceState(history.state,"",${clean}+location.hash)</script>`;
  const at = head.index + head[0].length;
  const out = new Headers(response.headers);
  for (const header of ["Content-Length", "ETag", "Last-Modified"]) out.delete(header);
  out.set("Cache-Control", "no-store");
  out.append("Vary", "Cookie");
  out.set("Referrer-Policy", "no-referrer");
  out.append("Set-Cookie", redeemed.cookie);
  return new Response(html.slice(0, at) + replace + html.slice(at), { status: 200, headers: out });
}

/**
 * Bare-domain existence of standard page IDs. A present ID is reused for 60
 * seconds (the page's Durable Object still rejects a deleted page); an absent
 * ID is remembered for 10 seconds so repeated probes cost no D1 read. Fresh page
 * IDs are random, so no isolate can have cached their absence before creation.
 */
const pageIds = new TtlCache<true | null>(60_000, 10_000, 4096);
/** Short-TTL (5s) cache of unencrypted public-read eligibility so immutable public reads bypass the DO. */
const publicReadPages = new TtlCache<boolean>(5_000, 5_000, 4096);

async function pageIdExists(env: Env, id: string): Promise<boolean> {
  if (!env.ACCOUNTS) return false;
  return Boolean(await pageIds.get(id, async () =>
    await env.ACCOUNTS.prepare("SELECT 1 FROM tendrils WHERE id = ?").bind(id).first() ? true : null, env.ACCOUNTS).catch(() => null));
}

async function isPublicReadablePage(env: Env, id: string): Promise<boolean> {
  if (!env.ACCOUNTS) return false;
  return Boolean(await publicReadPages.get(id, async () => {
    const row = await env.ACCOUNTS.prepare(
      `SELECT 1 AS ok FROM tendrils t LEFT JOIN accounts a ON a.id = t.owner_account
       WHERE t.id = ? AND t.state = 'active' AND t.open_readers = 1 AND t.private_log = 0
         AND (t.owner_account IS NULL OR (a.id IS NOT NULL AND a.suspended_at IS NULL AND a.deleting_at IS NULL))`,
    ).bind(id).first<{ ok: number }>();
    return Boolean(row?.ok);
  }, env.ACCOUNTS).catch(() => false));
}

/**
 * A segment or snapshot the current manifest lists, from R2 through the immutable byte cache.
 * Short-lived (`HISTORY_OBJECT_MAX_AGE_S`), never `immutable`: membership can change (a block
 * rewrites a segment, a replaced snapshot, a page that stops being public).
 */
async function edgeHistoryObject(env: Env, req: Request, r2Key: string, hash: string, context: CacheContext | undefined): Promise<Response | null> {
  if (!env.FILES) return null;
  const etag = `"${hash}"`;
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Cache-Control": `public, max-age=${HISTORY_OBJECT_MAX_AGE_S}`,
    "ETag": etag,
    "X-Content-Type-Options": "nosniff",
  });
  const obj = await immutableObject(env, r2Key, { head: req.method === "HEAD", sha256: hash, context });
  if (!obj) return null;
  if (etagMatches(req.headers.get("If-None-Match"), etag)) {
    await obj.body?.cancel();
    return new Response(null, { status: 304, headers });
  }
  const len = obj.headers.get("Content-Length");
  if (len) headers.set("Content-Length", len);
  return new Response(req.method === "HEAD" ? null : obj.body, { status: 200, headers });
}

/** The edge cache key of a page's history head: its path alone (no query, no cursor). */
function historyHeadKey(url: URL, page: PageRoute): Request {
  return new Request(`${url.origin}${page.base}_tendril/history/head`, { method: "GET" });
}

/**
 * The page's history head for a public-read page: the edge-cached copy (2 s), or the page
 * object's answer, cached when it says `public`. Null without a Cache API.
 */
async function edgeHistoryHead(env: Env, req: Request, url: URL, page: PageRoute, headers: Record<string, string>,
  context: CacheContext | undefined, timing: ServerTiming): Promise<Response | null> {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) return null;
  const key = historyHeadKey(url, page);
  const cached = await cache.match(key).catch(() => undefined);
  if (cached) {
    const etag = cached.headers.get("ETag");
    if (etag && etagMatches(req.headers.get("If-None-Match"), etag)) { await cached.body?.cancel(); return new Response(null, { status: 304, headers: cached.headers }); }
    return cached;
  }
  const head = new Request(key.url, { method: "GET", headers: req.headers });
  const fresh = await timing.time("do", () => forward(env, page.id, "page", head, new URL(key.url), { ...headers, "x-tendril-rest": encodeURIComponent("_tendril/history/head") }));
  if (fresh.status === 200 && (fresh.headers.get("Cache-Control") ?? "").startsWith("public")) {
    const put = cache.put(key, fresh.clone()).catch(() => undefined);
    if (context?.waitUntil) context.waitUntil(put); else await put;
  }
  if (fresh.status === 200 && etagMatches(req.headers.get("If-None-Match"), fresh.headers.get("ETag") ?? "")) {
    await fresh.body?.cancel();
    return new Response(null, { status: 304, headers: fresh.headers });
  }
  return fresh;
}

/** Segment and snapshot hashes the current head lists, memoized per head ETag in this isolate. */
const headListings = new TtlCache<{ readonly segments: ReadonlySet<string>; readonly snapshot: string | null } | null>(2_000, 2_000, 1024);
async function edgeHistoryListing(env: Env, req: Request, url: URL, page: PageRoute, headers: Record<string, string>,
  context: CacheContext | undefined, timing: ServerTiming) {
  const conditionless = new Request(req.url, { method: "GET", headers: new Headers([...req.headers].filter(([name]) => name.toLowerCase() !== "if-none-match")) });
  return headListings.get(historyHeadKey(url, page).url, async () => {
    const head = await edgeHistoryHead(env, conditionless, url, page, headers, context, timing);
    if (!head || head.status !== 200 || !(head.headers.get("Cache-Control") ?? "").startsWith("public")) { await head?.body?.cancel(); return null; }
    return headListing(new Uint8Array(await head.arrayBuffer()));
  }).catch(() => null);
}

/**
 * Serve a bundled static asset. Conditional request headers are forwarded so
 * the assets layer can answer 304 for an unchanged file, and only a full 200
 * response is rewritten with the route's cache policy.
 */
async function asset(env: Env, url: URL, path: string, extra?: Record<string, string>, req?: Request): Promise<Response> {
  const headers = new Headers();
  const inm = req?.headers.get("If-None-Match"), ims = req?.headers.get("If-Modified-Since");
  if (inm) headers.set("If-None-Match", inm);
  if (ims) headers.set("If-Modified-Since", ims);
  const res = await env.ASSETS.fetch(new Request(new URL(path, url.origin).toString(), { method: "GET", headers }));
  if (res.status === 304) {
    const out = new Response(null, { status: 304, headers: res.headers });
    out.headers.set("Cache-Control", "no-cache");
    for (const [k, v] of Object.entries(extra ?? {})) if (k.toLowerCase() !== "content-type") out.headers.set(k, v);
    return out;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-cache");
  for (const [k, v] of Object.entries(extra ?? {})) out.headers.set(k, v);
  return out;
}

/**
 * Bundled documentation rewritten for this service origin. The text is a pure
 * function of the deployed asset (identified by its ETag) and `publicBase`, so
 * the rewrite of large guides such as `llms-full.txt` runs once per isolate.
 */
const docTexts = new Map<string, { tag: string; text: string }>();

async function publicDocText(env: Env, url: URL, path: string): Promise<string | null> {
  const res = await env.ASSETS.fetch(new Request(new URL(path, url.origin).toString(), { method: "GET" }));
  if (!res.ok) { await res.body?.cancel(); return null; }
  const base = publicBase(env), key = `${base}|${path}`, tag = res.headers.get("ETag") ?? "";
  const hit = docTexts.get(key);
  if (tag && hit?.tag === tag) { await res.body?.cancel(); return hit.text; }
  const text = (await res.text()).replaceAll("https://tendriller.dev", base);
  if (tag && text.length <= 2_000_000) {
    if (!docTexts.has(key) && docTexts.size >= 64) docTexts.delete(docTexts.keys().next().value!);
    docTexts.set(key, { tag, text });
  }
  return text;
}

export async function route(req: Request, env: Env, context?: CacheContext): Promise<Response> {
  const reqUrl = new URL(req.url);
  if (isTunnelPreviewHost(reqUrl, env)) {
    return routeTunnelPreview(req, reqUrl);
  }
  const host = reqUrl.hostname.toLowerCase();
  const pagesDomain = env.PAGE_BASE_DOMAIN?.toLowerCase();
  const serviceHost = new URL(publicBase(env)).hostname.toLowerCase();
  const onStandardPagesDomain = host !== serviceHost && !!pagesDomain && (host === pagesDomain || host.endsWith(`.${pagesDomain}`));
  const timing = new ServerTiming();
  const started = Date.now();
  const customSubdomain = onStandardPagesDomain
    ? await timing.time("host", () => resolveSubdomainRequest(reqUrl, env))
    : null;
  const customDomain = !onStandardPagesDomain && host !== serviceHost
    ? await timing.time("host", () => resolveCustomDomainRequest(reqUrl, env))
    : null;
  const onPagesDomain = onStandardPagesDomain || Boolean(customDomain);
  let res: Response;
  try { res = await routeInner(req, env, onPagesDomain, customSubdomain, customDomain, context, timing); }
  catch (err) { res = toErrorResponse(err); }
  timing.add("route", Date.now() - started);
  const preview = isBranchPreview(env);
  if (onPagesDomain || preview) {
    const headers = new Headers(res.headers);
    timing.applyTo(headers);
    if (onPagesDomain && reqUrl.protocol === "https:") {
      headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
    }
    if (preview) headers.set("X-Robots-Tag", "noindex, nofollow");
    if (res.status === 101) return new Response(null, { status: 101, headers, webSocket: res.webSocket });
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  if (res.status >= 400 && (req.method === "GET" || req.method === "POST") && req.headers.get("Sec-Fetch-Dest") === "document" &&
      (res.headers.get("Content-Type") ?? "").includes("application/json")) {
    res = await friendlyErrorPage(res);
  }
  return withServerTiming(res, timing);
}

/** Browsers navigating to an error get a readable page; API clients keep the JSON body. */
async function friendlyErrorPage(res: Response): Promise<Response> {
  let detail: { code?: string; message?: string } = {};
  try {
    const parsed = await res.clone().json() as { error?: unknown };
    const error = parsed?.error;
    if (typeof error === "string") detail = { code: error };
    else if (error && typeof error === "object") {
      const e = error as { code?: unknown; message?: unknown };
      detail = { code: typeof e.code === "string" ? e.code : undefined, message: typeof e.message === "string" ? e.message : undefined };
    }
  } catch { return res; }
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  headers.delete("Content-Length");
  return new Response(renderErrorPage(res.status, detail), { status: res.status, headers });
}

async function routeInner(
  req: Request,
  env: Env,
  onPagesDomain: boolean,
  customSubdomain: Awaited<ReturnType<typeof resolveSubdomainRequest>>,
  customDomain: Awaited<ReturnType<typeof resolveCustomDomainRequest>>,
  context: CacheContext | undefined,
  timing: ServerTiming,
): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  const rootRuntime = /^\/_tendril\/runtime\/([a-f0-9]{64})\/([A-Za-z0-9_./-]+)$/.exec(path);
  const rootBrand = path === '/favicon.ico' || /^\/_tendril\/brand\/(logo\.(png|webp)|icon-(64|180|192|512)\.png|favicon\.ico)$/.test(path);
  const rootIconBlob = /^\/_tendril\/icon-blob\/([a-z2-7]{12})\/([A-Za-z0-9_-]{1,64})\/([a-f0-9]{32})\/(icon\.svg|icon-maskable\.svg|any-192\.png|any-512\.png|maskable-512\.png|authored)$/.exec(path);
  const publicRead = (req.method === 'GET' || req.method === 'HEAD') && req.headers.get('Upgrade')?.toLowerCase() !== 'websocket';

  let pageHost: { id: string; customHost: string | null; hostKind: "custom_domain" | "subdomain" | "id" } | null = null;
  if (customDomain) {
    if (!customDomain.entitlementOk) {
      return errorResponse(402, "plan_required", "This custom domain is paused because the account is no longer on the Team plan. Open the page from your Tendriller dashboard.");
    }
    pageHost = { id: customDomain.record.tendril_id, customHost: customDomain.record.hostname, hostKind: "custom_domain" };
  } else if (customSubdomain) {
    if (!customSubdomain.entitlementOk) {
      return errorResponse(402, "plan_required", "This named subdomain is paused because the account is no longer on a paid plan. Open the page from your Tendriller dashboard.");
    }
    pageHost = { id: customSubdomain.record.tendril_id, customHost: customSubdomain.host, hostKind: "subdomain" };
  } else if (onPagesDomain) {
    const label = parsePageHostLabel(url, env);
    if (!label || !TENDRIL_ID_RE.test(label)) {
      return errorResponse(404, "not_found", "Not found");
    }
    pageHost = { id: label, customHost: null, hostKind: "id" };
  }
  if (!onPagesDomain && url.origin !== new URL(publicBase(env)).origin) return errorResponse(404, "not_found", "Not found");

  if (path === ADMIN_API_PREFIX || path.startsWith(`${ADMIN_API_PREFIX}/`)) {
    if (onPagesDomain) return errorResponse(404, "not_found");
    return routeAdministration(req, env, url);
  }

  if (publicRead && rootRuntime) return runtimeAsset(env, req, rootRuntime[1], rootRuntime[2], context);
  if (publicRead && rootIconBlob) {
    const [, tid, tag, sig, file] = rootIconBlob;
    if (!await verifyIconToken(env, tid!, tag!, sig!)) return errorResponse(404, "not_found", "Not found");
    return stub(env, tid!).fetch(new Request(`https://tendril.internal/icon-blob/${encodeURIComponent(tag!)}/${encodeURIComponent(file!)}`, { method: req.method }));
  }
  if (publicRead && rootBrand) {
    const response = await asset(env, url, path === '/favicon.ico' ? '/_tendril/brand/favicon.ico' : path, undefined, req);
    response.headers.set('X-Content-Type-Options', 'nosniff');
    if (req.method === 'HEAD') { await response.body?.cancel(); return new Response(null, response); }
    return response;
  }

  // Pages: keyed `/s/<key>/` or bare root `/` on standard subdomain, named subdomain, or verified custom domain.
  let page: PageRoute | null = null;
  const customHost = pageHost?.customHost ?? null;
  if (pageHost) {
    const keyed = parseKeyedPagePath(url, pageHost.id);
    if (keyed) {
      page = keyed;
    } else {
      // For standard gibberish IDs, verify the page exists in D1 before opening bare-domain routing
      // so probes against unknown IDs fail closed with 404 and zero DO invocations.
      if (pageHost.hostKind === "id") {
        const id = pageHost.id;
        if (!await timing.time("exists", () => pageIdExists(env, id))) return errorResponse(404, "not_found", "Not found");
      }
      page = parseBarePagePath(url, pageHost.id);
    }
  }
  if (page) {
    const isLogRoute = page.rest === "_tendril/log" || (page.rest !== null && page.rest.startsWith("_tendril/log/"));
    const logSub = isLogRoute && page.rest !== null ? (page.rest === "_tendril/log" ? "" : page.rest.slice("_tendril/log".length)) : "";
    const logCookieGated = isLogRoute && (
      logSub === "/attest" || logSub === "/openLog" || logSub === "/beginAdoption"
      || logSub === "/adoptRecords" || logSub === "/adoptCasNodes"
      || logSub === "/completeAdoption" || logSub === "/abortAdoption"
    );
    const shareTargetFallback = page.rest === "_tendril/share-target" && req.method === "POST";
    const logCorsPreflight = isLogRoute && req.method === "OPTIONS";
    const publicCorsPreflight = req.method === "OPTIONS" && page.rest !== null && (
      page.rest.startsWith("_publications/")
      || page.rest === "_tendril/upstream/release"
      || page.rest === "_tendril/application"
      || page.rest.startsWith("_tendril/cas/")
    );
    const originHeader = req.headers.get("Origin");
    const allowOriginlessLog = isLogRoute && !logCookieGated && (originHeader === null || (!req.headers.get("Cookie")));
    if (!shareTargetFallback && !publicCorsPreflight && !logCorsPreflight && !allowOriginlessLog
      && ((req.method !== "GET" && req.method !== "HEAD") || req.headers.get("Upgrade")?.toLowerCase() === "websocket")
      && originHeader !== url.origin) {
      return errorResponse(403, "bad_origin", "Request must originate from this tendril");
    }
    if (logCorsPreflight) {
      const corsHeaders: Record<string, string> = {
        "Access-Control-Allow-Origin": originHeader ?? "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
      };
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (page.rest === null) {
      const to = new URL(url);
      to.pathname = page.base;
      return Response.redirect(to.toString(), 308);
    }
    if (page.rest === "_tendril/auth/session" && req.method === "GET") {
      if (!isDocumentNavigation(req)) return redeemPageCode(env, page.id, page.key, url.searchParams.get("code") ?? "", customHost, Boolean(page.bare));
      const redeemed = await timing.time("redeem", () => redeemPageSession(env, page.id, page.key, url.searchParams.get("code") ?? "", customHost, Boolean(page.bare)));
      if (redeemed instanceof Response) {
        // A spent or expired code on a navigation (e.g. a reload before the address was
        // replaced): the page base runs its own sign-in check, so send the browser there.
        if (redeemed.status !== 403) return redeemed;
        await redeemed.body?.cancel();
        return sessionRedirect(new URL(page.base, url).toString());
      }
      const inline = new URL(redeemed.target).origin === url.origin
        ? await sessionDocument(env, req, page, redeemed, timing, context).catch(() => null)
        : null;
      return inline ?? sessionRedirect(redeemed.target, redeemed.cookie);
    }
    // The silent sign-in check found no signed-in account here (or one with no page access):
    // remember the check, then show the page as to any visitor.
    if (page.rest === "_tendril/auth/anonymous" && req.method === "GET") {
      return sessionRedirect(new URL(page.base, url).toString(), pageSignInCheckedCookieHeader(env));
    }
    const rest = page.rest;
    if (rest === "_tendril/log" || rest.startsWith("_tendril/log/")) {
      const subPath = rest === "_tendril/log" ? "" : rest.slice("_tendril/log".length);
      const res = await timing.time("do", () => forward(env, page.id, `log${subPath}`, req, url, {
        "x-tendril-key": page.key,
        ...(page.bare ? { "x-tendril-bare": "1" } : {}),
        "x-tendril-origin": url.origin,
        "x-tendril-base": page.base,
        "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "",
      }));
      if (originHeader && originHeader !== url.origin && !logCookieGated) {
        const headers = new Headers(res.headers);
        headers.set("Access-Control-Allow-Origin", originHeader);
        headers.append("Vary", "Origin");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    }
    // These platform bytes are already public on the service origin. Fetching
    // them on a valid page origin must not wake that page or query its account.
    const runtime = /^_tendril\/runtime\/([a-f0-9]{64})\/([A-Za-z0-9_./-]+)$/.exec(rest);
    const brand = /^_tendril\/brand\/(icon-(64|180|192|512)\.png|favicon\.ico)$/.test(rest);
    if ((req.method === "GET" || req.method === "HEAD") && req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      if (runtime && !runtime[2].split("/").includes("..")) return runtimeAsset(env, req, runtime[1], runtime[2], context);
      if (brand) return asset(env, url, `/${rest}`, undefined, req);
      // History archive at the edge (docs/PROTOCOL.md "History archive"): the head (manifest +
      // tail) is cached by path alone for 2 s, so thousands of passive viewers coalesce onto one
      // page-object read; a segment or the snapshot is served from R2 only while the current
      // head's manifest lists it. Anything else falls through to the page object, which checks
      // the same membership and the reader's access itself.
      const pageHeaders = {
        "x-tendril-key": page.key,
        ...(page.bare ? { "x-tendril-bare": "1" } : {}),
        "x-tendril-origin": url.origin,
        "x-tendril-base": page.base,
        "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "",
      };
      if (rest === "_tendril/history/head" && req.method === "GET" && await isPublicReadablePage(env, page.id)) {
        const head = await edgeHistoryHead(env, req, url, page, pageHeaders, context, timing);
        if (head) return head;
      }
      const historyObject = /^_tendril\/(?:history\/segment|peers\/snapshot)\/([0-9a-f]{64})$/.exec(rest);
      if (historyObject && await isPublicReadablePage(env, page.id)) {
        const hash = historyObject[1]!, snapshot = rest.startsWith("_tendril/peers/");
        const listing = await edgeHistoryListing(env, req, url, page, pageHeaders, context, timing);
        if (listing && (snapshot ? listing.snapshot === hash : listing.segments.has(hash))) {
          const hit = await edgeHistoryObject(env, req, snapshot ? `t/${page.id}/snapshots/${hash}` : historySegmentKey(page.id, hash), hash, context);
          if (hit) return hit;
        }
      }
    }
    const resource = /^_tendril\/assets\/([a-f0-9]{64})\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,199})$/.exec(rest);
    // Optional resources and the scoped service worker keep their existing
    // access gate; authored files and page APIs authenticate in their one DO call.
    if (resource || rest === "_tendril/sw.js") {
      const check = await timing.time("do", () => stub(env, page.id).fetch(new Request("https://tendril.internal/claim/check", {
        headers: { "x-tendril-key": page.key, ...(page.bare ? { "x-tendril-bare": "1" } : {}), Cookie: req.headers.get("Cookie") ?? "",
          "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "" },
      })));
      if (!check.ok && ![401, 403, 404].includes(check.status)) return check;
      await check.body?.cancel();
      if (!check.ok) return pageAdmissionFailure(req, env, page, check.status === 403, customHost);
      if (resource) return immutableAsset(env, req, resource[1], resource[2], context);
      return asset(env, url, "/_tendril/sw.js", { "Service-Worker-Allowed": page.base, "Cache-Control": "private, max-age=300" }, req);
    }
    // Pinned publication files are immutable: one authorization check (which also resolves the
    // file from a retained, non-withdrawn version), then bytes from the immutable byte cache.
    // They charge no page or owner budget, so a cold first visit cannot starve admission.
    const pinned = /^_publications\/([1-9][0-9]{0,14})\/(.*)$/.exec(rest);
    if (pinned && (req.method === "GET" || req.method === "HEAD") && req.headers.get("Upgrade")?.toLowerCase() !== "websocket"
      && pinned[2] !== "" && !pinned[2].endsWith("/") && !/\.html?$/i.test(pinned[2])) {
      const version = Number(pinned[1]);
      const claimHeaders = { "x-tendril-key": page.key, ...(page.bare ? { "x-tendril-bare": "1" } : {}), Cookie: req.headers.get("Cookie") ?? "",
        "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "" };
      // One authorization for the visit's files of this version (pinned-grants.ts).
      const grantKey = await pinnedGrantKey({ id: page.id, key: page.key, bare: page.bare, cookie: claimHeaders.Cookie, version });
      const granted = await pinnedGrant(grantKey, () => timing.time("grant", async () => {
        const check = await stub(env, page.id).fetch(new Request(`https://tendril.internal/claim/publication-files?version=${version}`, { headers: claimHeaders }));
        if (!check.ok) return { response: check };
        return { grant: (await check.json<{ grant: PinnedGrant | null }>()).grant };
      }));
      if (granted && "response" in granted) {
        const check = granted.response;
        if (![401, 403, 404].includes(check.status)) return check;
        await check.body?.cancel();
        return pageAdmissionFailure(req, env, page, check.status === 403, customHost);
      }
      if (granted?.grant) {
        const resolved = resolvePinnedFile(granted.grant, pinned[2]);
        if ("file" in resolved) return pinnedAssetResponse(env, req, page.id, version, resolved.file, context, { isPublic: (await isPublicReadablePage(env, page.id)) && resolved.branchPublic !== false, finalized: resolved.finalized });
        if ("missing" in resolved) return errorResponse(404, "publication_not_found", "The publication is no longer retained", undefined, { "Cache-Control": "no-store" });
        if ("branchForbidden" in resolved) return errorResponse(403, "branch_forbidden", "You do not have access to this branch", undefined, { "Cache-Control": "no-store" });
        if ("restricted" in resolved) return errorResponse(403, "publication_restricted", "This publication requires owner review", undefined, { "Cache-Control": "no-store" });
      }
      // No grant (too many files, or a shared check was refused): this file is checked on its own.
      if (!granted?.grant) {
        const query = new URLSearchParams({ version: String(version), path: pinned[2] });
        const check = await timing.time("do", () => stub(env, page.id).fetch(new Request(`https://tendril.internal/claim/publication-file?${query}`, { headers: claimHeaders })));
        if (!check.ok && ![401, 403, 404].includes(check.status)) return check;
        if (!check.ok) { await check.body?.cancel(); return pageAdmissionFailure(req, env, page, check.status === 403, customHost); }
        const resolved = await check.json<{ file?: { path: string; hash: string; type: string; size: number }; finalized?: boolean; branchPublic?: boolean; missing?: true; restricted?: true; branchForbidden?: true }>();
        if (resolved.file) return pinnedAssetResponse(env, req, page.id, version, resolved.file, context, { isPublic: (await isPublicReadablePage(env, page.id)) && resolved.branchPublic !== false, finalized: resolved.finalized === true });
        if (resolved.missing) return errorResponse(404, "publication_not_found", "The publication is no longer retained", undefined, { "Cache-Control": "no-store" });
        if (resolved.branchForbidden) return errorResponse(403, "branch_forbidden", "You do not have access to this branch", undefined, { "Cache-Control": "no-store" });
        if (resolved.restricted) return errorResponse(403, "publication_restricted", "This publication requires owner review", undefined, { "Cache-Control": "no-store" });
      }
      // Otherwise (owner review, archived page, an HTML file) the full page path answers.
    }
    // An open-read page answers anyone, so a signed-in owner or member arriving without a page
    // session would be served as an anonymous visitor. Its first document navigation asks the
    // service once (silently: no prompt) whether this browser is signed in; the service issues
    // the account's page session, or sends it back marked as checked.
    if (rest === "" && req.method === "GET" && isDocumentNavigation(req) && !readPageSessionCookie(req, env)
      && !pageSignInChecked(req, env) && env.ACCOUNTS && await isPublicReadablePage(env, page.id)) {
      const hostParam = customHost ? `&host=${encodeURIComponent(customHost)}` : "";
      const query = page.bare ? `tendril=${page.id}&bare=1${hostParam}` : `tendril=${page.id}&key=${page.key}${hostParam}`;
      return new Response(null, { status: 302, headers: { Location: `${publicBase(env)}/auth/page?${query}&silent=1`,
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    const response = await timing.time("do", () => forward(env, page.id, "page", req, url, {
      "x-tendril-key": page.key,
      ...(page.bare ? { "x-tendril-bare": "1" } : {}),
      "x-tendril-origin": url.origin,
      "x-tendril-base": page.base,
      "x-tendril-rest": encodeURIComponent(rest),
      "x-visitor-ip": req.headers.get("CF-Connecting-IP") ?? "",
    }));
    warmAcceptedPublication(env, page.id, response, context);
    const denied = response.headers.get(PAGE_ACCESS_HEADER);
    if (denied === "signin" || denied === "unavailable") {
      await response.body?.cancel();
      if (rest === "_tendril/upstream/release") {
        return errorResponse(denied === "unavailable" ? 403 : 401, denied === "unavailable" ? "forbidden" : "unauthorized", "Public read access required");
      }
      return pageAdmissionFailure(req, env, page, denied === "unavailable", customHost);
    }
    return response;
  }

  if (path === "/api/webhooks/polar") return polarWebhookRoute(req, env);
  if (path === "/api/invites/redeem" || path.startsWith("/invite/")) return routeInvite(req, env, url);
  if (path === "/fork" && (req.method === "GET" || req.method === "POST")) {
    const fromId = url.searchParams.get("from") ?? "";
    if (!TENDRIL_ID_RE.test(fromId)) return errorResponse(400, "invalid_fork_source", "Expected ?from=<12-char page id>.");
    if (req.method === "POST" && req.headers.get("Origin") !== url.origin) {
      return errorResponse(403, "bad_origin", "Request must originate from the Tendriller service");
    }
    const session = env.ACCOUNTS ? await serviceSession(req, env).catch(() => null) : null;
    if (!session) {
      const next = `${url.pathname}${url.search}`;
      return new Response(null, { status: 302, headers: { Location: `/auth?next=${encodeURIComponent(next)}`, "Cache-Control": "no-store" } });
    }
    if (session.suspendedAt) return errorResponse(403, "suspended", "Account access is limited to notices and appeals");
    const queryName = url.searchParams.get("name")?.trim() || undefined;
    let lifetime: ForkLifetime;
    try { lifetime = forkLifetime(url.searchParams.get("lifetime")); } catch (error) { return toErrorResponse(error); }
    const ephemeral = lifetime === "ephemeral";
    if (req.method === "GET") {
      let sourceName: string;
      try { sourceName = await forkSourceName(env, session.accountId, fromId); }
      catch (error) { return toErrorResponse(error); }
      const action = escapeHtml('/fork' + url.search);
      const heading = ephemeral ? 'Start a 24-hour Tendril' : 'Create a Tendril copy';
      const lead = ephemeral
        ? `Try <strong>${escapeHtml(sourceName)}</strong> in your own private Tendril for 24 hours. Keep it any time if you want it to stay.`
        : `Copy <strong>${escapeHtml(sourceName)}</strong> into a new private page in your account. Only the published app is copied — never anyone else’s private data.`;
      const body = `<section class="card stack-sm"><span class="eyebrow">Fork</span><h1>${heading}</h1><p class="lead">${lead}</p>
        <form method="post" action="${action}" class="stack-sm">
          <div class="field"><label class="field-label" for="fork-name">Page name (optional)</label><input id="fork-name" name="name" maxlength="80" value="${escapeHtml(queryName ?? "")}" placeholder="${escapeHtml(`${sourceName} copy`)}"></div>
          <label class="check-item"><input type="checkbox" name="lifetime" value="ephemeral"${ephemeral ? " checked" : ""}><span class="check-copy"><span class="check-title">Temporary 24-hour tryout</span><span class="check-desc">Automatically removed after 24 hours unless you click Keep.</span></span></label>
          <div class="actions"><button type="submit">${heading}</button><a class="button secondary" href="/dashboard">Cancel</a></div>
        </form></section>`;
      return servicePage(heading, body, "", 200, { formAction: authFormAction(env) });
    }
    try {
      await requireWritesOpen(env);
      let name = queryName;
      let effectiveLifetime = lifetime;
      const ct = req.headers.get("Content-Type") ?? "";
      if (ct.startsWith("application/x-www-form-urlencoded")) {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
        const formName = form.get("name")?.trim();
        if (formName) name = formName;
        if (form.has("lifetime")) effectiveLifetime = forkLifetime(form.get("lifetime"));
        else if (form.has("name")) effectiveLifetime = "ad_hoc";
      }
      const created = await allocateFork(env, fromId, { accountId: session.accountId, name, lifetime: effectiveLifetime });
      return new Response(null, { status: 303, headers: { Location: created.open_url ?? created.page_url, "Cache-Control": "no-store" } });
    } catch (error) {
      return toErrorResponse(error);
    }
  }
  if (path === "/passkey/broker") return passkeyBroker(req, env);
  if (path.startsWith("/team/invite/")) {
    const inviteRes = await routeTeamInvite(req, env, url);
    if (inviteRes) return inviteRes;
  }
  if (path === "/templates" || path.startsWith("/templates/") || path.startsWith("/@")) {
    const dirRes = await routeDirectoryUrl(req, env, url);
    if (dirRes) return dirRes;
  }
  if (path === "/api/teams" || path.startsWith("/api/teams/")) {
    const teamApi = await handleTeamsApiRoute(req, env, url);
    if (teamApi) return teamApi;
  }
  if (path.startsWith("/api/account/")) {
    const accountPages = await routeAccountPagesApi(req, env, url);
    if (accountPages) return accountPages;
  }
  if (path.startsWith("/api/")) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return withCors(await api(req, env, url, context));
  }


  if (path.startsWith('/v1/apps/')) return routeMcpHttpGateway(req, env, url);
  if (path === '/mcp' || path === '/connections' || path.startsWith('/connections/') ||
    path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')
    return routeMcp(req, env, url);
  if (path === '/.well-known/oauth-authorization-server' || path.startsWith('/oauth/')) return routeIntegrationOAuth(req, env, url);
  if (path === "/auth/page") return routePageAuth(req, env, url);
  if (path === "/report") return reportPage(req, env, url);
  if (path === "/internal/budget") return budgetWebhook(req, env);
  if (path === "/appeal" || path === "/appeal/account") return appealPage(req, env, url);
  if (path === "/admin" || path === "/admin/action" || path === "/admin/broadcast" || path === "/admin/broadcast/revoke" || /^\/admin\/t\/[a-z2-7]{12}$/.test(path)) return adminPage(req, env, url);
  const outboundCb = /^\/auth\/outbound\/callback\/([^/]{2,96})$/.exec(path);
  if (outboundCb && req.method === "GET") return handleOutboundCallback(req, env, url, decodeURIComponent(outboundCb[1]!));
  if (path === "/auth" || path.startsWith("/auth/")) return routeAuth(req, env, url);
  if (path === "/pricing") {
    const accept = req.headers.get("Accept") ?? "";
    if (publicRead && accept.includes("text/markdown") && !accept.includes("text/html")) {
      const body = await publicDocText(env, url, "/docs/PRICING.md");
      if (body !== null) {
        return new Response(req.method === "HEAD" ? null : body, {
          headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Accept", Link: onboardingLinks(publicBase(env)) },
        });
      }
    }
    return pricingPage(req, env);
  }
  if (path === "/pricing.md" || path === "/self-host.md" || path === "/changelog.md") {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Documentation is read-only");
    const docPath = path === "/pricing.md" ? "/docs/PRICING.md" : path === "/self-host.md" ? "/docs/SELF_HOSTING.md" : "/docs/CHANGELOG.md";
    const body = await publicDocText(env, url, docPath);
    if (body === null) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(req.method === "HEAD" ? null : body, {
      headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Link: onboardingLinks(publicBase(env)) },
    });
  }
  if (path === "/self-host") return selfHostPage(req, env);
  if (path === "/dashboard/domains" || path.startsWith("/dashboard/domains/")) return routeCustomDomains(req, env, url);
  if (path === "/dashboard/billing" || path.startsWith("/dashboard/billing/")) return routeBillingDashboard(req, env, url);
  if (path === "/dashboard/export" || path === "/dashboard/delete") return accountData(req, env, url);
  if (path === "/dashboard" || path.startsWith("/dashboard/")) return dashboard(req, env, url);

  if (path === "/home" && (req.method === "GET" || req.method === "HEAD")) {
    const session = env.ACCOUNTS ? await serviceSession(req, env, true, true).catch(() => null) : null;
    if (!session) {
      return new Response(null, {
        status: 302,
        headers: { Location: "/auth?return_to=%2Fhome", "Cache-Control": "private, no-store", Vary: "Cookie" },
      });
    }
    const destination = (session.suspendedAt || session.deletingAt)
      ? "/dashboard"
      : (await resolvePersonalHome(env, session.accountId)) ?? await accountLanding(env, session.accountId);
    return new Response(null, {
      status: 302,
      headers: { Location: destination, "Cache-Control": "private, no-store", Vary: "Cookie" },
    });
  }

  if (path === "/" && (req.method === "GET" || req.method === "HEAD")) {
    const session = env.ACCOUNTS ? await serviceSession(req, env, true, true).catch(() => null) : null;
    const homes = session ? await getAccountHomes(env, session.accountId).catch(() => ({ account: null, orgs: [] })) : null;
    return new Response(req.method === "HEAD" ? null : landingPage(publicBase(env), {
      signedIn: Boolean(session),
      email: session?.email ?? null,
      homeUrl: homes?.account?.bare_url ?? null,
    }), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": session ? "private, no-store" : "public, max-age=60",
        Vary: "Cookie",
        Link: onboardingLinks(publicBase(env)),
      },
    });
  }
  if (path === "/agents" || path === "/agents/") {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Platform guides are read-only");
    return new Response(req.method === "HEAD" ? null : agentPlatformIndexHtml(publicBase(env)), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Link: onboardingLinks(publicBase(env)) },
    });
  }
  if (path === "/agents.md") {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Platform guides are read-only");
    return new Response(req.method === "HEAD" ? null : agentPlatformIndexMd(publicBase(env)), {
      headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Link: onboardingLinks(publicBase(env)) },
    });
  }
  const agentPlatformRoute = /^\/agents\/([a-z0-9-]+)(\.md)?$/.exec(path);
  if (agentPlatformRoute) {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Platform guides are read-only");
    const [, slug, isMd] = agentPlatformRoute;
    const body = isMd ? agentPlatformMd(slug, publicBase(env)) : agentPlatformHtml(slug, publicBase(env));
    if (!body) return errorResponse(404, "not_found", "Not found");
    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "Content-Type": isMd ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...(isMd ? { "X-Content-Type-Options": "nosniff" } : {}),
        Link: onboardingLinks(publicBase(env)),
      },
    });
  }
  if (path === "/.well-known/tendriller.json" && publicRead) {
    const keys = await publicBroadcastKeys(env).then(r => r.keys).catch(() => []);
    const descriptor = onboardingDescriptor(publicBase(env), env.GLOBAL_TEMPLATE_CATALOG_URL ? { templateCatalogUrl: env.GLOBAL_TEMPLATE_CATALOG_URL } : undefined);
    const response = json({ ...descriptor, attestationKey: hostAttestationKey(env), ...(keys.length ? { broadcast_keys: keys } : {}) }, 200, { Link: onboardingLinks(publicBase(env)) });
    return req.method === "HEAD" ? new Response(null, response) : response;
  }
  if (path === "/.well-known/tendriller-broadcast-keys.json" && publicRead) {
    const response = withCors(json(await publicBroadcastKeys(env), 200, { "Cache-Control": "public, max-age=300", Link: onboardingLinks(publicBase(env)) }));
    return req.method === "HEAD" ? new Response(null, response) : response;
  }
  if (path === "/.well-known/tendriller-capabilities.json" && publicRead) {
    const response = json(capabilityCatalog(publicBase(env)), 200, { Link: onboardingLinks(publicBase(env)) });
    return req.method === "HEAD" ? new Response(null, response) : response;
  }
  if (path === "/downloads/tendriller-first-app.tgz" && publicRead) {
    const response = await asset(env, url, path, {
      "Content-Type": "application/gzip", "Content-Disposition": 'attachment; filename="tendriller-first-app.tgz"',
      "X-Content-Type-Options": "nosniff", Link: onboardingLinks(publicBase(env)),
    }, req);
    if (req.method === "HEAD") { await response.body?.cancel(); return new Response(null, response); }
    return response;
  }
  if (path === "/favicon.ico") return asset(env, url, "/_tendril/brand/favicon.ico", undefined, req);
  if (/^\/_tendril\/brand\/(logo\.(png|webp)|icon-(64|180|192|512)\.png|favicon\.ico)$/.test(path)) return asset(env, url, path, undefined, req);
  if (path === "/health") {
    const preview = isBranchPreview(env) && /^[a-f0-9]{40}$/.test(env.BRANCH_PREVIEW_SHA ?? "")
      ? { branch: env.BRANCH_PREVIEW_BRANCH, commit: env.BRANCH_PREVIEW_SHA } : undefined;
    return json(preview ? { ok: true, preview } : { ok: true });
  }
  if (path === "/status") {
    const [state, feed] = await Promise.all([
      env.ACCOUNTS.prepare("SELECT mode FROM service_state WHERE id = 1").first<{ mode: string }>(),
      listActiveBroadcasts(env, { audiences: ["dashboard", "page_all"] }),
    ]);
    return servicePage("Status", renderStatusBody({
      mode: state?.mode === "open" ? "open" : state?.mode === "creation_paused" ? "creation_paused" : "unavailable",
      broadcasts: feed.broadcasts.map(({ payload }) => ({
        kind: payload.kind,
        severity: payload.severity,
        title: payload.title,
        summary: payload.summary,
        docs_url: payload.docs_url ?? null,
      })),
    }));
  }
  if (path === "/agent.md" || path === "/AGENTS.md" || path === "/llms.txt" || path === "/llms-full.txt" || /^\/docs\/(?:tools\/)?[A-Z0-9_-]+\.md$/.test(path)) {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Documentation is read-only");
    const body = await publicDocText(env, url, path);
    if (body === null) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(req.method === "HEAD" ? null : body, {
      headers: { "Content-Type": path.endsWith(".txt") ? "text/plain; charset=utf-8" : "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Link: onboardingLinks(publicBase(env)) },
    });
  }
  if (/^\/docs\/assets\/app-patterns-(desktop|phone|states)\.png$/.test(path)) {
    if (!publicRead) return errorResponse(405, "method_not_allowed", "Documentation images are read-only");
    const response = await asset(env, url, path, {
      "Content-Type": "image/png", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache",
    }, req);
    if (req.method === "HEAD") { await response.body?.cancel(); return new Response(null, response); }
    return response;
  }
  if (path === "/contract/v3.json") return json(schemaDocument);
  if (["/terms", "/privacy", "/acceptable-use", "/copyright", "/law-enforcement"].includes(path)) {
    const raw = await asset(env, url, `/legal${path}.html`, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    if (!raw.ok) return raw;
    const source = await raw.text();
    const title = (/<title>([^<]+)<\/title>/i.exec(source)?.[1] ?? "Legal · Tendriller").replace(/\s*·\s*Tendriller\s*$/i, "");
    const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(source)?.[1];
    if (!main) return new Response(req.method === "HEAD" ? null : source, { headers: raw.headers });
    const legalLinks: readonly [string, string][] = [
      ["/terms", "Terms"],
      ["/privacy", "Privacy"],
      ["/acceptable-use", "Acceptable use"],
      ["/copyright", "Copyright"],
      ["/law-enforcement", "Law-enforcement"],
    ];
    const subnav = `<nav class="prose-subnav" aria-label="Legal policies">${legalLinks.map(([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ''}>${label}</a>`).join("")}</nav>`;
    const wrapped = servicePage(title, `${subnav}<article class="card prose">${main}</article>`);
    return req.method === "HEAD" ? new Response(null, { status: wrapped.status, headers: wrapped.headers }) : wrapped;
  }
  const runtime = /^\/_tendril\/runtime\/([a-f0-9]{64})\/([A-Za-z0-9_./-]+)$/.exec(path);
  if (runtime) return runtimeAsset(env, req, runtime[1], runtime[2], context);
  return errorResponse(404, "not_found", "Not found");
}

export function renderStatusBody(options: {
  mode: "open" | "creation_paused" | "unavailable";
  broadcasts?: Array<{ kind: string; severity: string; title: string; summary: string; docs_url?: string | null }>;
  editable?: boolean;
}): string {
  const editable = Boolean(options.editable);
  const st = SITE_COPY.status;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const tone = options.mode === "open" ? "ok" : options.mode === "creation_paused" ? "warn" : "danger";
  const m = st.modes[options.mode];
  const broadcasts = options.broadcasts ?? [];
  const noticesHtml = broadcasts.length
    ? `<section class="card"><h2${c("status.noticesTitle", st.noticesTitle)}>${renderCopyText(st.noticesTitle)}</h2><ul class="list">${broadcasts.map((payload) => {
        const badge = payload.severity === "critical" || payload.severity === "urgent" ? "danger" : payload.severity === "recommended" ? "warn" : "";
        return `<li class="list-item"><div class="list-item-main"><div class="list-item-title"><span class="badge ${badge}">${escapeHtml(payload.kind)} · ${escapeHtml(payload.severity)}</span> ${escapeHtml(payload.title)}</div><p class="list-item-sub">${escapeHtml(payload.summary)}${payload.docs_url ? ` · <a href="${escapeHtml(payload.docs_url)}" rel="noopener">Details</a>` : ""}</p></div></li>`;
      }).join("")}</ul></section>`
    : "";
  return `<div class="stack"><section class="hero"><span class="eyebrow"${c("status.eyebrow", st.eyebrow)}>${renderCopyText(st.eyebrow)}</span><h1${c("status.title", st.title)}>${renderCopyText(st.title)}</h1><p class="lead"${c(`status.modes.${options.mode}.lead`, m.lead)}>${renderCopyText(m.lead)}</p><div class="actions"><span class="badge ${tone}"${c(`status.modes.${options.mode}.badge`, m.badge)}>${renderCopyText(m.badge)}</span></div></section>${noticesHtml}</div>`;
}

export function renderStatusPageHtml(options: {
  mode?: "open" | "creation_paused" | "unavailable";
  broadcasts?: Array<{ kind: string; severity: string; title: string; summary: string; docs_url?: string | null }>;
  editable?: boolean;
} = {}): string {
  return renderShell({
    title: "Status",
    body: renderStatusBody({
      mode: options.mode ?? "open",
      broadcasts: options.broadcasts,
      editable: options.editable,
    }),
  });
}

function pageAdmissionFailure(req: Request, env: Env, page: { id: string; key: string; bare?: boolean }, unavailable: boolean, customHost?: string | null): Response {
  if (unavailable) return new Response("This page is unavailable pending review.", {
    status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
  if (req.method === "GET" || req.method === "HEAD") {
    const hostParam = customHost ? `&host=${encodeURIComponent(customHost)}` : "";
    const query = page.bare ? `tendril=${page.id}&bare=1${hostParam}` : `tendril=${page.id}&key=${page.key}${hostParam}`;
    return new Response(null, { status: 302, headers: { Location: `${publicBase(env)}/auth/page?${query}`,
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  return errorResponse(401, "unauthorized", "Page sign-in required");
}

async function api(req: Request, env: Env, url: URL, context?: CacheContext): Promise<Response> {
  const path = url.pathname;
  try {
    if (path === "/api/service" && req.method === "GET")
      return json(serviceDescriptor(env), 200, { Link: onboardingLinks(publicBase(env)) });
    if (path === "/api/readiness") {
      if (req.method !== 'GET' && req.method !== 'HEAD') return errorResponse(405, 'method_not_allowed', 'Readiness is read-only');
      const readiness = await serviceReadiness(env);
      const response = json(readiness, readiness.mode === 'unavailable' ? 503 : 200, { Link: onboardingLinks(publicBase(env)) });
      return req.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (path === "/api/changelog") {
      if (req.method !== 'GET' && req.method !== 'HEAD') return errorResponse(405, 'method_not_allowed', 'Changelog is read-only');
      const accept = req.headers.get('Accept') ?? '';
      if (accept.includes('text/markdown') && !accept.includes('application/json')) {
        const body = await publicDocText(env, url, '/docs/CHANGELOG.md');
        if (body !== null) {
          return new Response(req.method === 'HEAD' ? null : body, {
            headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'X-Content-Type-Options': 'nosniff', Vary: 'Accept', Link: onboardingLinks(publicBase(env)) },
          });
        }
      }
      const limitRaw = url.searchParams.get('limit');
      if (limitRaw !== null && !/^\d+$/.test(limitRaw)) return errorResponse(400, 'bad_request', 'limit must be a positive integer');
      const data = getChangelog(env, {
        since: url.searchParams.get('since'),
        sinceCore: url.searchParams.get('since_core'),
        category: url.searchParams.get('category'),
        ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
      });
      const response = withCors(json(data, 200, { 'Cache-Control': 'public, max-age=60', Link: onboardingLinks(publicBase(env)) }));
      return req.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (path === "/api/broadcasts") {
      if (req.method !== 'GET' && req.method !== 'HEAD') return errorResponse(405, 'method_not_allowed', 'Broadcasts feed is read-only');
      const audience = validAudienceParam(url.searchParams.get('audience'));
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw !== null && !/^\d+$/.test(sinceRaw)) return errorResponse(400, 'bad_request', 'since must be a non-negative integer');
      const since = sinceRaw !== null ? Number(sinceRaw) : 0;
      const feed = await listActiveBroadcasts(env, { audience, since });
      if (etagMatches(req.headers.get('If-None-Match'), feed.etag)) {
        return new Response(null, { status: 304, headers: { ETag: feed.etag, 'Cache-Control': 'public, max-age=60' } });
      }
      const response = json({
        issuer: feed.issuer,
        keys: feed.keys,
        latest_seq: feed.latest_seq,
        broadcasts: feed.broadcasts,
      }, 200, { ETag: feed.etag, 'Cache-Control': 'public, max-age=60', Link: onboardingLinks(publicBase(env)) });
      return req.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (path === "/api/admin/templates" && req.method === "POST") {
      const tokenAdmin = await checkBroadcastAdminToken(req, env);
      const sessionAdmin = tokenAdmin ? null : await adminAccount(req, env);
      if (!tokenAdmin && !sessionAdmin) return errorResponse(404, 'not_found', 'Not found');
      const body = await readJson(req, 8192) as Record<string, unknown>;
      const registered = await registerOfficialTemplate(env, {
        name: String(body.name ?? ''),
        tendrilId: String(body.tendrilId ?? body.tendril_id ?? ''),
        logId: typeof body.logId === 'string' ? body.logId : typeof body.log_id === 'string' ? body.log_id : null,
        title: typeof body.title === 'string' ? body.title : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      return json({ template: registered }, 200, { 'Cache-Control': 'no-store' });
    }
    if (path === "/api/admin/broadcasts" || /^\/api\/admin\/broadcasts\/[^/]+$/.test(path)) {
      const tokenAdmin = await checkBroadcastAdminToken(req, env);
      const sessionAdmin = tokenAdmin ? null : await adminAccount(req, env);
      const actor = tokenAdmin ? 'broadcast_admin_token' : sessionAdmin;
      if (!actor) return errorResponse(404, 'not_found', 'Not found');
      if (path === "/api/admin/broadcasts") {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const [broadcasts, fleet, keysInfo] = await Promise.all([
            listAllBroadcastsForAdmin(env, 100),
            fleetVersionSummary(env),
            publicBroadcastKeys(env),
          ]);
          const response = json({ issuer: keysInfo.issuer, keys: keysInfo.keys, fleet, broadcasts }, 200, { 'Cache-Control': 'no-store' });
          return req.method === 'HEAD' ? new Response(null, response) : response;
        }
        if (req.method === 'POST') {
          const input = await readJson(req, 32 * 1024);
          const created = await createBroadcast(env, actor, input);
          return json(created, 201, { 'Cache-Control': 'no-store' });
        }
        return errorResponse(405, 'method_not_allowed');
      }
      const id = path.slice('/api/admin/broadcasts/'.length);
      if (!BROADCAST_ID_RE.test(id)) return errorResponse(404, 'not_found');
      if (req.method === 'DELETE') {
        const reason = url.searchParams.get('reason')?.trim() || 'Revoked via admin API';
        const revoked = await revokeBroadcast(env, actor, id, reason);
        if (!revoked) return errorResponse(404, 'not_found', 'No active broadcast with that id');
        return json({ revoked: true, id }, 200, { 'Cache-Control': 'no-store' });
      }
      return errorResponse(405, 'method_not_allowed');
    }
    const outboundResponse = await routeOutboundOAuthApi(req, env, url);
    if (outboundResponse) return outboundResponse;
    const groupsResponse = await routeGroupsApi(req, env, url);
    if (groupsResponse) return groupsResponse;
    const agentResponse = await routeAgentApi(req, env, url, context);
    if (agentResponse) return agentResponse;
    return errorResponse(404, "not_found", "No such API route");
  } catch (err) {
    return toErrorResponse(err);
  }
}
