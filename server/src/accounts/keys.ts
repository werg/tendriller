import { BLUEPRINT_IMPORT_BODY_BYTES } from '../../../contract/blueprint-codec.mjs';
import { accessPage, accountLanding } from "./access";
import type { Env } from "../env";
import { errorResponse, HttpError, isPlainObject, json, readBody, toErrorResponse } from "../http";
import { publicBase } from "../urls";
import { serviceSession } from "./auth";
import { renderQrSvg } from "../qr";
import { requireWritesOpen } from "../service-state";
import { accountNav, icon, renderShell, servicePage } from "./ui";
import { copyAttrs, renderCopyText, SITE_COPY } from "../site-copy";
import { brandBase, brandMark } from "../brand";
import { checkSubdomainAvailability, setPageSubdomain } from "../subdomains";
import { allocateFork, createPageFromBlueprint, forkLifetime } from "../owner-pages";
import { createJoinCode, revokeAgent, setAgentGrant, setPagePrimaryAgent } from "../agents";
import { dashboardPagesForm, removeOwnedPage } from "./pages-api";
import { bulkLifecycle, listAccountPages } from "../page-lifecycle";
import { clearHomeTendril, getAccountHomes, listVerifiedOrgs, setHomeTendril, type AccountHomes } from "../home-tendrils";
import { provisionHomeWithSteward, type StewardMode } from "../steward";

export interface DashboardPageSummary {
  name: string;
  page_url: string;
  /** First-open link (`openPageUrl`): the service's sign-in step, then `page_url`. */
  open_url?: string | null;
  bare_url?: string | null;
  fallback_page_url?: string | null;
  fallback_bare_url?: string | null;
  subdomain?: string | null;
  version: number;
  bytes: number;
  agents: number;
  guests_waiting: number;
  expires_at: number | null;
  last_activity: { ts: number; kind: string; summary: string } | null;
  held?: boolean;
  /** Published visibility: private (default), public read-only (`openRead`), or open write (`openWrite`). */
  visibility?: "private" | "public-read" | "public-write";
  /** `true` when the page enforces Paranoid Mode (admin approval per new device). */
  paranoid?: boolean;
  /** Canonical cookieless image URL, resolved from the published favicon or fallback. */
  icon_url?: string | null;
  theme_color?: string | null;
  /** Lifecycle state mirrored on the page object. */
  lifecycle?: "active" | "archived" | "host_data_deleted";
  archived_at?: number | null;
  host_data_deleted_at?: number | null;
  lifetime?: "ephemeral" | "ad_hoc" | "resident";
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function renderPageActivityBody(options: {
  id: string;
  name?: string | null;
  openUrl?: string | null;
  manageUrl?: string | null;
  events: Array<{ ts: number; kind: string; summary: string }>;
  editable?: boolean;
}): string {
  const editable = Boolean(options.editable);
  const a = SITE_COPY.dashboard.activity;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const heading = options.name?.trim()
    ? `${escape(options.name.trim())} <small style="font-weight:500;color:var(--muted)"><code>${escape(options.id)}</code></small>`
    : `Page <code>${escape(options.id)}</code>`;
  const actions = options.openUrl || options.manageUrl
    ? `<div class="actions tight">${options.openUrl ? `<a class="button sm" href="${escape(options.openUrl)}">${icon("external")} Open page</a>` : ""}${options.manageUrl ? `<a class="button secondary sm" href="${escape(options.manageUrl)}">${icon("settings")} Page settings</a>` : ""}</div>`
    : "";
  return `<a class="back-link" href="/dashboard">← Back to My Home</a><div class="page-head"><div class="page-head-row"><div><span class="eyebrow">${icon("activity")} <span${c("dashboard.activity.eyebrow", a.eyebrow)}>${renderCopyText(a.eyebrow)}</span></span><h1>${heading}</h1><p class="lead"${c("dashboard.activity.lead", a.lead)}>${renderCopyText(a.lead)}</p></div>${actions}</div></div>
      ${options.events.length ? `<ul class="list">${options.events.map(e => `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${escape(e.summary)}</div><p class="list-item-sub">${escape(e.kind.replaceAll("_", " "))} · <time datetime="${escape(new Date(e.ts).toISOString())}">${escape(new Date(e.ts).toISOString().slice(0, 16).replace("T", " "))} UTC</time></p></div></li>`).join("")}</ul>` : `<p class="empty"${c("dashboard.activity.empty", a.empty)}>${renderCopyText(a.empty)}</p>`}`;
}

export function renderPageActivityHtml(options: {
  id: string;
  name?: string | null;
  openUrl?: string | null;
  manageUrl?: string | null;
  events: Array<{ ts: number; kind: string; summary: string }>;
  editable?: boolean;
}): string {
  return renderShell({ title: "Page activity", body: renderPageActivityBody(options) });
}

export interface RecoveryView {
  reason: string;
  homes: AccountHomes;
  activePages: Array<{ id: string; name?: string | null }>;
  homeArchived?: boolean;
}

export function renderRecoveryBody(view: RecoveryView): { body: string; script: string } {
  const reasonMessages: Record<string, string> = {
    archived: "Your Personal Home Tendril is currently archived. Restore it directly below, switch to another active page, or provision a fresh Home.",
    held: "Your Personal Home Tendril is currently held. You can appeal the hold, point your account at another page, or provision a fresh Home below.",
    unavailable: "Your Personal Home Tendril could not be reached right now (it may have been deleted or become unavailable). Point your account at another page or provision a fresh Home below.",
    locked: "Your browser is waiting for admission to your Home Tendril. If you removed Cloud Steward and no longer have an admitted device or passkey, you can provision a fresh Home Tendril below.",
    boot: "Your Home Tendril failed to load in this browser. Try reloading it, or recover/replace your Home Tendril below.",
    provision_failed: "We couldn't automatically set up your Personal Home right now (you may be at your active page limit or writes may be paused). Manage your plan or try provisioning below.",
  };
  const reasonBanner = reasonMessages[view.reason]
    ? `<p class="notice warn">${icon("shield")}<span>${escape(reasonMessages[view.reason])}</span></p>`
    : "";
  const options = view.activePages.map(p =>
    `<option value="${escape(p.id)}"${p.id === view.homes.account?.id ? " selected" : ""}>${escape(p.name ?? p.id)} (${escape(p.id)})</option>`,
  ).join("");
  const current = view.homes.account
    ? `<p class="notice">${icon("sparkles")}<span>Current Personal Home: <a href="${escape(view.homes.account.bare_url)}"><strong>${escape(view.homes.account.name || view.homes.account.id)}</strong></a> (<code>${escape(view.homes.account.id)}</code>)</span></p>`
    : `<p class="notice warn">${icon("shield")}<span>No Personal Home Tendril is currently set. Provision a fresh one below or point to an existing page.</span></p>`;
  const restoreArchived = view.homeArchived && view.homes.account
    ? `<form method="post" action="/dashboard/recovery/restore" class="inline-form" style="margin-top:.25rem">
        <input type="hidden" name="page_id" value="${escape(view.homes.account.id)}">
        <button class="sm" type="submit" data-busy-label="Restoring your Home…">${icon("sparkles")} Restore my archived Home</button>
      </form>`
    : "";
  const body = `${accountNav("pages")}<section class="card stack-sm" aria-labelledby="recovery-title">
      <div><span class="eyebrow">${icon("shield")} Home &amp; Account Recovery</span><h1 id="recovery-title">Recover or replace your Home Tendril</h1><p class="muted">If your Home Tendril was archived, deleted, or you removed Cloud Steward and lost access to your devices and passkeys, you can restore or replace it here.</p></div>
      ${reasonBanner}
      ${current}
      ${restoreArchived}
      <form method="post" action="/dashboard/home/provision" class="stack-sm" data-confirm="${view.homes.account ? "Provisioning a fresh Home creates a new empty Home Tendril (your previous Home stays as an active page and its encrypted folders/recovery keys are not copied). Continue?" : ""}">
        <input type="hidden" name="replace" value="1">
        <h3>Provision a fresh Personal Home Tendril</h3>
        <label class="check-item"><input type="radio" name="mode" value="stay" checked><span class="check-copy"><span class="check-title">Keep Cloud Steward on board (Recommended)</span><span class="check-desc">Admits your signed-in browsers automatically over HTTP, and Home unlocks your linked pages.</span></span></label>
        <label class="check-item"><input type="radio" name="mode" value="exit-after-first"><span class="check-copy"><span class="check-title">Admit this device, then remove Cloud Steward (Peer-only E2EE)</span><span class="check-desc">Cloud Steward admits your first browser, then you remove it and rotate keys in your browser.</span></span></label>
        <p class="fine">Creating a fresh Home leaves any previous Home Tendril untouched as a separate page (it does not copy encrypted folders or saved device keys).</p>
        <div class="actions tight"><button class="sm" type="submit" data-busy-label="Setting up your fresh Home…">${icon("sparkles")} Provision fresh Home Tendril</button></div>
      </form>
      ${view.activePages.length ? `<form method="post" action="/dashboard/home" class="stack-sm" style="margin-top:.5rem">
        <h3>Or designate an existing page as Personal Home</h3>
        <input type="hidden" name="action" value="set">
        <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center"><select name="page_id">${options}</select><button class="secondary sm" type="submit" data-busy-label="Saving…">Set as Personal Home</button></div>
      </form>` : ""}
      ${view.homes.account ? `<form method="post" action="/dashboard/home" class="inline-form" style="margin-top:.25rem" data-confirm="Clear your Personal Home pointer? The page itself is not deleted, and you can choose another Home from account settings."><input type="hidden" name="action" value="clear"><button class="ghost sm" type="submit" data-busy-label="Clearing…">Clear Personal Home pointer</button></form>` : ""}
    </section>
    <section class="card stack-sm">
      <h3>Account &amp; billing</h3>
      <div class="actions tight">
        <a class="button secondary sm" href="/dashboard/billing">Billing &amp; plan</a>
        <a class="button secondary sm" href="/dashboard/domains">Custom domains</a>
        <a class="button secondary sm" href="/connections">Connections</a>
        <a class="button secondary sm" href="/oauth/connections">OAuth clients</a>
        <a class="button secondary sm" href="/dashboard/export">Download account data</a>
      </div>
    </section>`;
  const script = `<script>(()=>{
    for(const form of document.querySelectorAll('form[method="post"]')){
      form.addEventListener('submit',e=>{
        const msg=form.dataset.confirm;
        if(msg && !window.confirm(msg)){ e.preventDefault(); return; }
        const btn=form.querySelector('button[type="submit"]');
        if(btn){ btn.disabled=true; if(btn.dataset.busyLabel) btn.textContent=btn.dataset.busyLabel; }
      });
    }
  })()</script>`;
  return { body, script };
}

export function renderRecoveryHtml(view: RecoveryView): string {
  const { body, script } = renderRecoveryBody(view);
  return renderShell({ title: "Home recovery", body, script, brand: brandMark(brandBase, "/?home=1") });
}

export async function dashboard(req: Request, env: Env, url: URL): Promise<Response> {
  const session = await serviceSession(req, env, true, true);
  if (!session || !env.ACCOUNTS) {
    return new Response(null, { status: 302, headers: { Location: `/auth?return_to=${encodeURIComponent(url.pathname + url.search)}` } });
  }
  const db = env.ACCOUNTS;
  const signOut = `<form class="inline-form" method="post" action="/auth/logout"><button class="secondary sm" type="submit">Sign out</button></form>`;

  if (session.deletingAt) {
    if (req.method !== "GET" || url.pathname !== "/dashboard") {
      return errorResponse(403, "deleting", "Account deletion is in progress. Visit /dashboard to retry completing deletion.");
    }
    return servicePage("Finish deleting your account", `<section class="card danger stack-sm">
      <div class="card-head"><div><span class="eyebrow">Account</span><h1>Account deletion incomplete</h1><p>A previous attempt to delete your account did not finish removing all pages. Retry below to finish removing your account and data.</p></div>${signOut}</div>
      <form method="post" action="/dashboard/delete" class="stack-sm">
        <input type="hidden" name="confirm" value="DELETE">
        <div class="actions"><button class="danger sm" type="submit">Retry account deletion</button></div>
      </form>
    </section>`);
  }

  if (session.suspendedAt) {
    if (req.method !== "GET" || url.pathname !== "/dashboard") {
      return errorResponse(403, "suspended", "Account access is limited to notices and appeals");
    }
    const [held, notices] = await Promise.all([
      db.prepare("SELECT id FROM tendrils WHERE owner_account = ? AND state = 'held' ORDER BY created_at DESC")
        .bind(session.accountId).all<{ id: string }>(),
      db.prepare("SELECT kind, tendril_id, reason, created_at FROM account_notices WHERE account_id = ? ORDER BY created_at DESC LIMIT 50")
        .bind(session.accountId).all<{ kind: string; tendril_id: string | null; reason: string; created_at: number }>(),
    ]);
    const noticeList = notices.results.length
      ? `<section class="card"><div class="card-head"><div><h2>Notices</h2></div><span class="badge warn">${notices.results.length}</span></div><ul class="list">${notices.results.map(n => `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${escape(n.kind.replaceAll("_", " "))}${n.tendril_id ? ` <code>${escape(n.tendril_id)}</code>` : ""}</div><p class="list-item-sub">${escape(n.reason)} · ${escape(new Date(n.created_at).toISOString())}</p></div></li>`).join("")}</ul></section>`
      : "";
    return servicePage("Account suspended", `<div class="stack"><section class="card danger"><div class="card-head"><div><span class="eyebrow">Account</span><h1>Your account is suspended</h1><p>Your pages are unavailable. You can review notices and submit an appeal.</p></div>${signOut}</div><div class="actions"><a class="button" href="/appeal/account">Appeal account suspension</a></div></section>
      <section class="card"><h2>Held pages</h2>${held.results.length ? `<ul class="list">${held.results.map(t => `<li class="list-item"><div class="list-item-main"><code>${escape(t.id)}</code></div><a class="button sm secondary" href="/appeal?tendril=${escape(t.id)}">Appeal hold</a></li>`).join("")}</ul>` : '<p class="empty">No held pages.</p>'}</section>${noticeList}</div>`);
  }

  const owned = async (id: string) => !!await db.prepare("SELECT 1 FROM tendrils WHERE id = ? AND owner_account = ?").bind(id, session.accountId).first();
  const pageFetch = (id: string, path: string, init: RequestInit = {}) => env.TENDRIL.get(env.TENDRIL.idFromName(id)).fetch(new Request(`https://tendril.internal/account/${path}`, {
    ...init, headers: { ...init.headers as Record<string, string>, "x-account-id": session.accountId },
  }));
  const sameOrigin = () => { if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin"); };
  const jsonBody = async () => {
    if (!(req.headers.get("Content-Type") ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "Expected JSON");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(await readBody(req, 4096)) || "{}"); }
    catch { throw new HttpError(400, "bad_json", "Request body is not valid JSON"); }
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    return body;
  };

  if (url.pathname === "/dashboard/pages" || url.pathname === "/dashboard/access" || url.pathname === "/dashboard/access/finish") {
    try { return await accessPage(req, env, session.accountId, url, sameOrigin); }
    catch (error) { return toErrorResponse(error); }
  }

  const qrMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/qr\.svg$/.exec(url.pathname);
  if (qrMatch && req.method === "GET") {
    if (!await owned(qrMatch[1])) return errorResponse(404, "not_found");
    const response = await pageFetch(qrMatch[1], "summary");
    if (!response.ok) return errorResponse(502, "unavailable", "Could not load the page link");
    const summary = await response.json() as { page_url: string; open_url?: string | null };
    let svg: string;
    try { svg = renderQrSvg(summary.open_url ?? summary.page_url, { sizePx: 176, label: "Scan to open your page on another device" }); }
    catch { return errorResponse(422, "too_long", "This page link is too long for a QR code"); }
    return new Response(svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '), { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" } });
  }

  const pagesForm = await dashboardPagesForm(req, env, url, session.accountId);
  if (pagesForm) return pagesForm;

  const deleteMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/delete$/.exec(url.pathname);
  if (deleteMatch && req.method === "POST") {
    if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) return errorResponse(403, "bad_origin", "Invalid dashboard origin");
    const id = deleteMatch[1];
    const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
    if (form.get("confirm") !== id) return errorResponse(400, "confirmation_required", "Confirm deleting this page");
    if (!await owned(id)) return errorResponse(404, "not_found");
    const response = await pageFetch(id, "delete", { method: "POST" });
    if (!response.ok) return errorResponse(502, "unavailable", "The page could not be deleted. Try again.");
    return new Response(null, { status: 303, headers: { Location: "/dashboard", "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/dashboard/pages/from-blueprint" && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      let blueprint: unknown, name: string | undefined, sourcePageId: string | undefined, visibility: "private" | "public-read" | "public-write" | undefined;
      if (isJson) {
        const body = JSON.parse(new TextDecoder().decode(await readBody(req, BLUEPRINT_IMPORT_BODY_BYTES)) || "{}") as Record<string, unknown>;
        blueprint = body.blueprint ?? body;
        if (typeof body.name === "string" && body.name.trim()) name = body.name.trim();
        if (typeof body.sourcePageId === "string" && body.sourcePageId.trim()) sourcePageId = body.sourcePageId.trim();
        if (typeof body.visibility === "string") visibility = body.visibility as typeof visibility;
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, BLUEPRINT_IMPORT_BODY_BYTES)));
        const rawBp = form.get("blueprint") ?? "";
        try { blueprint = JSON.parse(rawBp); }
        catch { throw new HttpError(400, "bad_json", "PageBlueprint must be valid JSON."); }
        const rawName = form.get("name")?.trim();
        if (rawName) name = rawName;
        const rawSrc = form.get("sourcePageId")?.trim();
        if (rawSrc) sourcePageId = rawSrc;
        const rawVis = form.get("visibility");
        if (rawVis) visibility = rawVis as typeof visibility;
      }
      const created = await createPageFromBlueprint(env, session.accountId, { blueprint, sourcePageId, name, visibility });
      if (isJson || req.headers.get("Accept")?.includes("application/json")) {
        return json(created, 201, { "Cache-Control": "no-store" });
      }
      return new Response(null, { status: 303, headers: { Location: `/dashboard/t/${created.id}`, "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  const forkMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/fork$/.exec(url.pathname);
  if (forkMatch && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      const text = new TextDecoder().decode(await readBody(req, 4096));
      const input: Record<string, unknown> = isJson ? JSON.parse(text || "{}") : Object.fromEntries(new URLSearchParams(text));
      const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
      const created = await allocateFork(env, forkMatch[1], { accountId: session.accountId, name, lifetime: forkLifetime(input.lifetime) });
      if (isJson || req.headers.get("Accept")?.includes("application/json")) {
        return json(created, 201, { "Cache-Control": "no-store" });
      }
      return new Response(null, { status: 303, headers: { Location: created.open_url ?? created.page_url, "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  if (url.pathname === "/dashboard/recovery" && req.method === "GET") {
    const [homes, listing] = await Promise.all([
      getAccountHomes(env, session.accountId).catch(() => ({ account: null, orgs: [] })),
      listAccountPages(env, session.accountId, { state: "active", sort: "last_active", limit: 100 }).catch(() => ({ pages: [], total: 0, next_cursor: null })),
    ]);
    let homeArchived = false;
    if (homes.account) {
      const row = await db.prepare("SELECT state FROM tendrils WHERE id = ? AND owner_account = ?")
        .bind(homes.account.id, session.accountId).first<{ state: string }>().catch(() => null);
      homeArchived = row?.state === "archived";
    }
    const { body, script } = renderRecoveryBody({
      reason: url.searchParams.get("reason") ?? "",
      homes,
      activePages: listing.pages,
      homeArchived,
    });
    return servicePage("Home recovery", body, script, 200, { brand: brandMark(brandBase, "/?home=1") });
  }

  if (url.pathname === "/dashboard/recovery/restore" && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
      const pageId = form.get("page_id")?.trim() ?? "";
      if (!/^[a-z2-7]{12}$/u.test(pageId)) throw new HttpError(400, "bad_request", "Invalid page id.");
      await bulkLifecycle(env, session.accountId, "restore", [pageId], `owner:${session.accountId}`, id => removeOwnedPage(env, session.accountId, id));
      return new Response(null, { status: 303, headers: { Location: "/dashboard", "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  if (url.pathname === "/dashboard/home" && req.method === "GET") {
    const [home, verified_orgs] = await Promise.all([
      getAccountHomes(env, session.accountId),
      listVerifiedOrgs(env, session.accountId),
    ]);
    return json({ home, verified_orgs }, 200, { "Cache-Control": "no-store" });
  }

  if (url.pathname === "/dashboard/home" && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      let action = "set";
      let pageId = "";
      let org: string | null = null;
      if (isJson) {
        const body = await jsonBody();
        if (typeof body.action === "string") action = body.action;
        if (typeof body.page_id === "string") pageId = body.page_id.trim();
        else if (typeof body.pageId === "string") pageId = body.pageId.trim();
        if (typeof body.org === "string" && body.org.trim()) org = body.org.trim();
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
        action = form.get("action")?.trim() || "set";
        pageId = form.get("page_id")?.trim() || "";
        org = form.get("org")?.trim() || null;
      }
      const home = action === "clear"
        ? await clearHomeTendril(env, { accountId: session.accountId, agentId: null, org })
        : await setHomeTendril(env, { accountId: session.accountId, agentId: null, pageId, org });
      if (isJson || req.headers.get("Accept")?.includes("application/json")) {
        return json({ home }, 200, { "Cache-Control": "no-store" });
      }
      return new Response(null, { status: 303, headers: { Location: action === "clear" ? "/dashboard/recovery" : "/dashboard", "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  if (url.pathname === "/dashboard/home/provision" && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      let name: string | undefined;
      let org: string | null = null;
      let mode: StewardMode = "stay";
      let replaceExisting = false;
      if (isJson) {
        const body = await jsonBody();
        if (typeof body.name === "string" && body.name.trim()) name = body.name.trim();
        if (typeof body.org === "string" && body.org.trim()) org = body.org.trim();
        if (body.mode === "exit-after-first") mode = "exit-after-first";
        if (body.replace === true || body.replaceExisting === true) replaceExisting = true;
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
        const rawName = form.get("name")?.trim();
        if (rawName) name = rawName;
        org = form.get("org")?.trim() || null;
        if (form.get("mode") === "exit-after-first") mode = "exit-after-first";
        if (form.get("replace") === "1" || form.get("replace") === "true") replaceExisting = true;
      }
      const created = await provisionHomeWithSteward(env, { accountId: session.accountId, name, org, mode, replaceExisting });
      if (isJson || req.headers.get("Accept")?.includes("application/json")) {
        return json(created, 201, { "Cache-Control": "no-store" });
      }
      return new Response(null, { status: 303, headers: { Location: created.open_url || created.bare_url, "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  if (url.pathname === "/dashboard/agents/join" && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      return json(await createJoinCode(env, session.accountId), 201, { "Cache-Control": "no-store" });
    } catch (error) { return toErrorResponse(error); }
  }

  const revokeMatch = /^\/dashboard\/agents\/(ag_[a-z2-7]{26})\/revoke$/.exec(url.pathname);
  if (revokeMatch && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      if (!await revokeAgent(env, revokeMatch[1], session.accountId)) throw new HttpError(404, "not_found", "No such agent");
      return new Response(null, { status: 303, headers: { Location: "/dashboard", "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  if (url.pathname === "/dashboard/subdomains/check" && req.method === "GET") {
    const name = url.searchParams.get("name") ?? "";
    const pageId = url.searchParams.get("page_id");
    return json(await checkSubdomainAvailability(env, name, pageId && /^[a-z2-7]{12}$/.test(pageId) ? pageId : null));
  }

  const subdomainMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/subdomain$/.exec(url.pathname);
  if (subdomainMatch && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      let rawSub: string | null = null;
      let reassign = false;
      let swap = false;
      if (isJson) {
        const body = await jsonBody();
        if (body.subdomain !== null && body.subdomain !== undefined && typeof body.subdomain !== "string") {
          throw new HttpError(400, "invalid_subdomain", "Expected { subdomain: string | null }");
        }
        rawSub = body.subdomain === undefined || body.subdomain === null ? null : body.subdomain;
        reassign = body.reassign === true;
        swap = body.swap === true;
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
        const val = form.get("subdomain")?.trim() ?? "";
        rawSub = val || null;
        reassign = form.get("reassign") === "1" || form.get("reassign") === "true";
        swap = form.get("swap") === "1" || form.get("swap") === "true";
      }
      const result = await setPageSubdomain(env, session.accountId, subdomainMatch[1], rawSub, `owner:${session.accountId}`, { reassign, swap });
      if (isJson || req.headers.get("Accept")?.includes("application/json")) {
        return json(result, 200, { "Cache-Control": "no-store" });
      }
      return new Response(null, { status: 303, headers: { Location: "/dashboard", "Cache-Control": "no-store" } });
    } catch (error) { return toErrorResponse(error); }
  }

  const grantMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/agents$/.exec(url.pathname);
  if (grantMatch && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const body = await jsonBody();
      if (typeof body.agent !== "string" || typeof body.granted !== "boolean") throw new HttpError(400, "bad_request", "Expected { agent, granted }");
      await setAgentGrant(env, session.accountId, body.agent, grantMatch[1], body.granted);
      return json({ page: grantMatch[1], agent: body.agent, granted: body.granted });
    } catch (error) { return toErrorResponse(error); }
  }

  const primaryMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/primary$/.exec(url.pathname);
  if (primaryMatch && req.method === "POST") {
    try {
      sameOrigin();
      await requireWritesOpen(env);
      const body = await jsonBody();
      if (body.agent_id !== null && typeof body.agent_id !== "string") throw new HttpError(400, "bad_request", "Expected { agent_id: string | null }");
      const roster = await setPagePrimaryAgent(env, session.accountId, primaryMatch[1], body.agent_id);
      return json(roster);
    } catch (error) { return toErrorResponse(error); }
  }

  const shareMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/invite$/.exec(url.pathname);
  if (shareMatch && req.method === "POST") {
    try {
      sameOrigin();
      if (!(req.headers.get("Content-Type") ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "Expected JSON");
      await requireWritesOpen(env);
      if (!await owned(shareMatch[1])) throw new HttpError(404, "not_found");
      const body = JSON.parse(new TextDecoder().decode(await readBody(req, 4096)) || "{}");
      if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
      const response = await pageFetch(shareMatch[1], "invite", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) return response;
      const link = await response.json() as { url: string };
      let qr = "";
      try { qr = renderQrSvg(link.url, { sizePx: 176, label: "Scan to join" }); } catch { /* copy the link instead */ }
      return json({ ...link, qr_svg: qr }, 201);
    } catch (error) {
      if (error instanceof SyntaxError) return errorResponse(400, "bad_json", "Request body is not valid JSON");
      return toErrorResponse(error);
    }
  }

  const detail = /^\/dashboard\/t\/([a-z2-7]{12})$/.exec(url.pathname);
  if (detail && req.method === "GET") {
    const id = detail[1];
    if (!await owned(id)) return errorResponse(404, "not_found");
    const [response, summaryRes] = await Promise.all([
      pageFetch(id, "activity"),
      pageFetch(id, "summary").catch(() => null),
    ]);
    if (!response.ok) return errorResponse(502, "unavailable", "Could not load page activity");
    const data = await response.json() as { events: { ts: number; kind: string; summary: string }[] };
    const summary = summaryRes?.ok ? await summaryRes.json() as DashboardPageSummary : null;
    const openUrl = summary?.open_url ?? summary?.page_url ?? null;
    const manageUrl = summary?.page_url ? `${summary.page_url}_tendril/manage` : null;
    return servicePage("Page activity", renderPageActivityBody({ id, name: summary?.name ?? null, openUrl, manageUrl, events: data.events }));
  }

  if (req.method === "GET" && url.pathname === "/dashboard") {
    const dest = await accountLanding(env, session.accountId);
    return new Response(null, { status: 302, headers: { Location: dest, "Cache-Control": "private, no-store", Vary: "Cookie" } });
  }

  return errorResponse(404, "not_found");
}
