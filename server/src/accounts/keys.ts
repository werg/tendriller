import type { Env } from "../env";
import { errorResponse, HttpError, isPlainObject, json, readBody, toErrorResponse } from "../http";
import { publicBase } from "../urls";
import { serviceSession } from "./auth";
import { renderQrSvg } from "../qr";
import { accountLimits, requireWritesOpen } from "../service-state";
import { getAccountEntitlements } from "../billing/entitlements";
import { planSpec } from "../billing/plans";
import { emojiIconSvg, iconSvg } from "../inject";
import { DEFAULT_THEME_COLOR, isEmojiIcon } from "../pwa";
import { accountNav, avatar, icon, renderShell, servicePage } from "./ui";
import { copyAttrs, renderCopyText, SITE_COPY } from "../site-copy";
import { brandBase, brandMark } from "../brand";
import { checkSubdomainAvailability, setPageSubdomain, subdomainPlanAllowed } from "../subdomains";
import { allocateFork, createPageFromBlueprint, forkLifetime } from "../owner-pages";
import { accountGrants, createJoinCode, listAccountAgents, revokeAgent, setAgentGrant, setPagePrimaryAgent } from "../agents";
import { listActiveBroadcasts } from "../broadcasts";
import { dashboardPagesForm } from "./pages-api";
import { lifecycleUsage, listAccountPages, listSharedPages, PAGE_LIST_DEFAULT, parseListQuery, type LifecycleUsage, type ListedPage, type PageListQuery } from "../page-lifecycle";
import { clearHomeTendril, getAccountHomes, listVerifiedOrgs, setHomeTendril, type AccountHomes, type VerifiedOrgEntry } from "../home-tendrils";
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
  icon?: string | null;
  icon_url?: string | null;
  theme_color?: string | null;
  version: number;
  held: boolean;
  bytes: number;
  agents: number;
  primary_agent_id?: string | null;
  guests_waiting: number;
  open_readers?: boolean;
  open_writers?: boolean;
  encrypted_release?: boolean;
  last_activity: { ts: number; summary: string } | null;
}

export interface DashboardViewData {
  origin: string;
  pageBaseDomain?: string;
  who: string;
  email: string | null;
  planName: string;
  planId: string;
  unlimitedHost: boolean;
  inGracePeriod: boolean;
  subdomainAllowed?: boolean;
  subdomainUsed?: number;
  subdomainLimit?: number | null;
  limits: { activePages: number | null; residents: number | null; agents?: number | null };
  mcpUsage?: { calls: number; cap: number | null } | null;
  /** The pages of the current list view (one keyset page of the account's index). */
  tendrils: Array<{ id: string; lifetime: string; created_at: number; state?: string } & Partial<ListedPage>>;
  usage?: LifecycleUsage;
  /** Canonical Personal and Organization Home Tendrils (E2EE template libraries & workspace portals). */
  homes?: AccountHomes;
  /** Verified organization scopes (GitHub org/team, Google Workspace) eligible for Org Home Tendrils. */
  verifiedOrgs?: VerifiedOrgEntry[];
  homeSaved?: boolean;
  /** Pages this account takes part in without owning them (page_participants). */
  shared?: ListedPage[];
  list?: { query: PageListQuery; total: number; nextCursor: string | null } | null;
  /** The list view's search, filter and sort (also when only archived pages are shown). */
  pageQuery?: PageListQuery;
  /** Archived and host-copy-deleted pages: a dense, separately searched and paged row list. */
  archived?: { pages: ListedPage[]; total: number; nextCursor: string | null; search: string | null; cursor: string | null; size: number;
    mode: "section" | "only"; open: boolean } | null;
  flash?: { bulk: string | null; ok: number; failed: number; why: string | null; settingsSaved: boolean };
  summaries: Array<DashboardPageSummary | null>;
  agents: Array<{ id: string; handle: string; bio: string | null; grants: number; created_at: number }>;
  grants: Map<string, Set<string>>;
  systemBroadcastsHtml?: string;
  noticeListHtml?: string;
  agentRevoked?: boolean;
  deleted?: boolean;
  subdomainSaved?: boolean;
  linkedProviders?: string[];
  editable?: boolean;
}

const DASHBOARD_CSS = `
.dash-hero{padding:clamp(1.25rem,3.2vw,2rem)}
.dash-hero h1{margin-bottom:.35rem}
.dash-hero .lead{margin:0}
.dash-hero .actions .button{min-height:2.7rem}
.dash-stats{grid-template-columns:repeat(7,minmax(0,1fr));gap:.65rem;margin-top:1.3rem}
.dash-stats .stat{display:flex;flex-direction:column;justify-content:space-between;gap:.2rem;min-width:0;padding:.8rem .95rem}
.dash-stats .stat strong small{font-size:.85rem;font-weight:600;color:var(--stage-muted)}
.dash-stats .stat-meter{grid-column:span 2}
.dash-stats .upgrade-meter{display:grid;gap:.2rem}
.dash-stats .upgrade-bar{margin-top:.35rem}
.dash-stats .upgrade-bar{background:color-mix(in srgb,var(--stage-ink) 12%,transparent);height:.42rem}
.dash-stats .upgrade-bar>span{background:linear-gradient(90deg,var(--accent-2),var(--green))}
.pages-section{scroll-margin-top:5rem}
.pages-toolbar{display:grid;gap:.7rem;margin:0 0 1rem}
.toolbar-search{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:.55rem;align-items:center}
.toolbar-search .sort-field{margin:0}
.toolbar-search select{width:auto;min-width:9.5rem;border-radius:999px;font-size:.92rem}
html.js #pages-apply{display:none}
.page-grid{margin-top:0}
.page-card{display:flex;flex-direction:column;gap:.75rem;padding:1.1rem 1.15rem 1rem;transition:border-color .16s,box-shadow .16s}
.page-card:hover{border-color:var(--line-strong);box-shadow:var(--shadow-lg)}
.page-card:has(details.menu[open]){z-index:20}
.page-card-top{display:flex;align-items:flex-start;gap:.8rem}
.page-card-title{min-width:0;flex:1}
.page-card h3{font-size:1.05rem;line-height:1.3;margin:.05rem 0 0}
.page-link{color:var(--ink);text-decoration:none}
.page-link:hover{color:var(--green);text-decoration:underline}
.page-card .page-meta{display:flex;flex-wrap:wrap;gap:.1rem .75rem;margin:.2rem 0 0;font-size:.8rem;color:var(--muted)}
.page-card .page-meta span{white-space:nowrap}
.page-sub{display:flex;align-items:center;gap:.3rem;margin:.3rem 0 0;font-size:.8rem}
.page-sub a{font-weight:600;overflow-wrap:anywhere}
.page-tags{display:flex;flex-wrap:wrap;gap:.35rem}
.badge.quiet{background:transparent;border-color:var(--line)}
.badge .icon{width:.85rem;height:.85rem}
.page-card .activity{display:flex;align-items:flex-start;gap:.45rem;font-size:.82rem;color:var(--muted);padding:0;background:none;margin:0;line-height:1.45}
.page-card .activity .icon{margin-top:.12rem;color:var(--faint)}
.page-actions{display:flex;align-items:center;gap:.4rem;margin-top:auto;padding-top:.75rem;border-top:1px solid var(--line)}
.page-actions-end{display:flex;align-items:center;gap:.1rem;margin-left:auto}
.page-select{display:grid;place-items:center;flex:none;width:2.25rem;height:2.25rem;margin:-.35rem -.45rem 0 0;border-radius:10px;cursor:pointer;opacity:.55;transition:opacity .14s,background .14s}
.page-card:hover .page-select,.page-select:has(:checked),.page-select:has(:focus-visible),.has-selection .page-select{opacity:1}
.page-select:hover{background:var(--surface-2)}
.page-card:has([data-select]:checked){border-color:var(--green);box-shadow:0 0 0 3px var(--ring),var(--shadow)}
@media (hover:none){.page-select{opacity:1}}
.bulkbar{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .9rem;margin:.25rem 0 1rem;padding:.4rem .5rem .4rem .9rem;border-radius:999px;font-size:.88rem;color:var(--muted)}
.bulkbar .check-inline{min-height:2.5rem;font-weight:600}
.bulkbar .bulk-count,.bulkbar .bulk-controls{display:none}
html:not(.js) .bulkbar .bulk-controls{display:flex}
.bulkbar.active{position:sticky;bottom:max(1rem,env(safe-area-inset-bottom));z-index:25;background:var(--ink);color:var(--paper);box-shadow:var(--shadow-lg);animation:pop .18s ease-out}
.bulkbar.active .bulk-count{display:inline;font-weight:600}
.bulkbar.active .bulk-controls{display:flex;align-items:center;gap:.45rem;margin-left:auto}
.bulkbar.active input[type=checkbox]{border-color:color-mix(in srgb,var(--paper) 55%,transparent);background:transparent}
.bulkbar.active input[type=checkbox]:checked,.bulkbar.active input[type=checkbox]:indeterminate{background:var(--accent-2);border-color:var(--accent-2)}
.bulkbar.active select{min-height:2.35rem;width:auto;border-radius:999px;background-color:color-mix(in srgb,var(--paper) 12%,transparent);border-color:color-mix(in srgb,var(--paper) 25%,transparent);color:var(--paper);font-size:.88rem;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%)}
.bulkbar.active select option{color:var(--ink);background:var(--surface)}
.bulkbar.active #bulk-submit{background:var(--accent-2);color:var(--on-accent,#081b12);border-radius:999px}
.bulkbar.active #bulk-clear{color:var(--paper);border-radius:999px}
.bulkbar.active #bulk-clear:hover{background:color-mix(in srgb,var(--paper) 14%,transparent)}
.retention{margin:0 0 1rem}
.tryout-note{margin:0;align-items:center;flex-wrap:wrap;font-size:.84rem}
.tryout-note>span{flex:1 1 10rem}
.retention summary span{display:inline-flex;align-items:center;gap:.5rem}
.lifecycle-setting{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem .9rem;padding:.75rem 0 0;border-top:1px solid var(--line)}
.lifecycle-setting .check-inline{flex:1 1 18rem;align-items:flex-start;line-height:1.45}
.lifecycle-setting .check-inline input{margin-top:.15rem}
.check-inline{display:inline-flex;align-items:center;gap:.6rem;font-size:.88rem;margin:0;min-height:2.75rem;cursor:pointer}
.row-menu-host .menu-pop{min-width:14.5rem}
#build-prompt{font:400 .84rem/1.55 var(--mono);background:var(--surface-2);border-style:dashed}
@media (max-width:52rem){.dash-stats{grid-template-columns:repeat(6,minmax(0,1fr))}.dash-stats .stat-meter{grid-column:span 3}.dash-stats .stat:not(.stat-meter){grid-column:span 2}}
@media (max-width:40rem){
.dash-hero .page-head-row{gap:.9rem}
.dash-hero .actions{width:100%}.dash-hero .actions .button{flex:1}
.dash-stats{gap:.45rem}.dash-stats .stat{padding:.6rem .7rem}.dash-stats .stat strong{font-size:1.2rem}.dash-stats .stat span{font-size:.74rem}
.toolbar-search{grid-template-columns:minmax(0,1fr) auto}
.toolbar-search select{min-width:0;max-width:8.5rem}
.bulkbar{border-radius:18px}
.bulkbar.active .bulk-controls{margin-left:0;flex:1 1 100%}
.bulkbar.active select{flex:1}
.page-card{padding:1rem}
}
.upgrade-card{
  display:flex;flex-direction:column;justify-content:space-between;gap:.95rem;
  border:1.5px dashed color-mix(in srgb,var(--green) 48%,var(--line));
  background:linear-gradient(155deg,color-mix(in srgb,var(--green-soft) 55%,var(--surface)) 0%,var(--surface) 72%);
  box-shadow:var(--shadow-sm);
}
.upgrade-card.warn{
  border-color:color-mix(in srgb,var(--orange) 58%,var(--line));
  background:linear-gradient(155deg,color-mix(in srgb,var(--orange-soft) 55%,var(--surface)) 0%,var(--surface) 72%);
}
.upgrade-card-head{display:flex;align-items:flex-start;gap:.8rem}
.upgrade-card-ico{
  display:grid;place-items:center;flex:none;width:2.55rem;height:2.55rem;border-radius:12px;
  background:var(--green-soft);color:var(--green);
}
.upgrade-card.warn .upgrade-card-ico{background:var(--orange-soft);color:var(--orange)}
.upgrade-card h3{font-size:1.05rem;margin:0 0 .2rem}
.upgrade-card p{font-size:.86rem;line-height:1.48;color:var(--muted);margin:0}
.upgrade-meter{display:grid;gap:.35rem}
.upgrade-meter-row{display:flex;justify-content:space-between;gap:.75rem;flex-wrap:wrap;font-size:.78rem;color:var(--muted);font-variant-numeric:tabular-nums}
.upgrade-meter-row strong{color:var(--ink)}
.upgrade-bar{height:.38rem;border-radius:999px;background:var(--line);overflow:hidden}
.upgrade-bar>span{display:block;height:100%;border-radius:999px;background:var(--green)}
.upgrade-card.warn .upgrade-bar>span{background:var(--orange)}
.upgrade-card.inline-strip{
  grid-column:1/-1;flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:1rem 1.5rem;
  padding:1.15rem 1.35rem;
}
.upgrade-card.inline-strip .upgrade-card-head{flex:1 1 20rem;align-items:center}
.upgrade-card.inline-strip .actions{margin-top:0}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.lifecycle-meter.full .upgrade-bar>span{background:var(--orange)}
.page-card .page-meta span{white-space:nowrap}
.archived-panel>summary{list-style:none;cursor:pointer;display:flex;flex-wrap:wrap;align-items:center;gap:.35rem .75rem;min-height:2.75rem}
.archived-panel>summary::-webkit-details-marker{display:none}
.archived-panel>summary h2,.archived-panel>h2{margin:0;font-size:1.12rem}
.arch-caret{display:inline-block;transition:transform .15s;color:var(--muted)}
.archived-panel[open] .arch-caret{transform:rotate(90deg)}
.archived-tools{display:grid;grid-template-columns:minmax(0,1fr) 7rem auto;gap:.6rem .75rem;align-items:end;margin:.9rem 0 .5rem}
.archived-tools .field{margin:0}.archived-tools input,.archived-tools select{width:100%;max-width:none}
.tomb-note{display:flex;gap:.45rem;align-items:flex-start;margin:.5rem 0}
.tomb-table{width:100%;border-collapse:collapse;font-size:.88rem;margin-top:.35rem}
.tomb-table th,.tomb-table td{padding:.2rem .45rem;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
.tomb-table thead th{font-size:.74rem;color:var(--muted);font-weight:650;text-transform:uppercase;letter-spacing:.03em}
.tomb-table tbody tr:hover{background:var(--surface-2)}
.tomb-name>div{display:flex;align-items:center;gap:.55rem;min-width:0}
.tomb-title{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere;font-weight:600}
.tomb-title small{font-weight:400;color:var(--muted);font-size:.74rem}
.tomb-initial{display:grid;place-items:center;flex:none;width:1.75rem;height:1.75rem;border-radius:8px;background:var(--surface-3);color:var(--muted);font-weight:700;font-size:.82rem}
.tomb-time,.tomb-size{color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.tomb-actions{white-space:nowrap;text-align:right}
.tomb-actions .inline-form,.tomb-pin{display:inline-block}
.tomb-label{display:none}
.row-more{display:inline-block;position:relative;vertical-align:middle}
.row-more>summary{list-style:none;cursor:pointer}.row-more>summary::-webkit-details-marker{display:none}


.row-menu .menu-pin{display:none}
@media (max-width:40rem){
.archived-tools{grid-template-columns:minmax(0,1fr) 5.5rem}.archived-tools .actions{grid-column:1/-1}
.tomb-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}
.tomb-table,.tomb-table tbody{display:block}
.tomb-table tr{display:grid;grid-template-columns:2.4rem auto auto minmax(0,1fr) auto;column-gap:.35rem;grid-template-areas:"sel name name name act" "sel state time size size";align-items:center;padding:.3rem 0;border-bottom:1px solid var(--line)}
.tomb-table td,.tomb-table th{border:0;padding:0}
.tomb-actions{align-self:start}.tomb-actions .button,.tomb-actions button{min-height:2.2rem;padding:.2rem .6rem}
.tomb-select{grid-area:sel}.tomb-name{grid-area:name}.tomb-state{grid-area:state}.tomb-time{grid-area:time;font-size:.78rem}.tomb-size{grid-area:size;font-size:.78rem;min-width:0;overflow:hidden;text-overflow:ellipsis}.tomb-actions{grid-area:act}
.tomb-state .badge{font-size:.68rem;padding:.05rem .4rem}
.tomb-initial{display:none}
.tomb-title small{display:none}
.tomb-pin{display:none}.row-menu .menu-pin{display:block}
.tomb-select .page-select{margin:0;opacity:1}
}
.pager{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.6rem;margin:.25rem 0 0}
`;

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
  return `<a class="back-link" href="/dashboard">← Back to dashboard</a><div class="page-head"><div class="page-head-row"><div><span class="eyebrow">${icon("activity")} <span${c("dashboard.activity.eyebrow", a.eyebrow)}>${renderCopyText(a.eyebrow)}</span></span><h1>${heading}</h1><p class="lead"${c("dashboard.activity.lead", a.lead)}>${renderCopyText(a.lead)}</p></div>${actions}</div></div>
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

export function renderDashboardContent(view: DashboardViewData): { body: string; script: string; extraCss: string } {
  // With the paranoid default on, pages that are not paranoid are flagged (docs/design/PARANOID_MODE.md).
  const notParanoidBadge = (page: { paranoid?: boolean | null }, owned = true) => view.usage?.defaultParanoid && page.paranoid === false
    ? `<span class="badge warn" title="${owned ? "This page trusts administrators' snapshots or admits signed-in devices automatically. Turn paranoid mode on in its Devices and access, or with tendril page paranoid." : "This shared page does not have paranoid mode enabled by its owner."}">Not paranoid</span> `
    : "";
  const editable = Boolean(view.editable);
  const d = SITE_COPY.dashboard;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const firstNameRaw = view.email ? view.email.split("@")[0]!.split(/[._+-]/)[0]! : "";
  const firstName = firstNameRaw ? firstNameRaw.charAt(0).toUpperCase() + firstNameRaw.slice(1) : "";
  const vars = { plan: view.planName, name: firstName, who: view.who };
  const txt = (t: string) => renderCopyText(t, vars);

  const relative = (ts: number) => {
    const minutes = Math.round((Date.now() - ts) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
    return `${Math.round(minutes / 1440)} d ago`;
  };
  const favicon = (info: DashboardPageSummary | null, name: string, id: string) => {
    if (!info) return avatar(name, id);
    if (info.icon && isEmojiIcon(info.icon)) return `<span class="avatar favicon emoji" aria-hidden="true">${emojiIconSvg(info.icon)}</span>`;
    if (info.icon_url)
      return `<span class="avatar favicon" aria-hidden="true"><img src="${escape(info.icon_url)}" alt="" width="44" height="44" loading="lazy" referrerpolicy="no-referrer"></span>`;
    if (info.icon && /^https:\/\//.test(info.icon))
      return `<span class="avatar favicon" aria-hidden="true"><img src="${escape(info.icon)}" alt="" width="44" height="44" loading="lazy" referrerpolicy="no-referrer"></span>`;
    if (!info.theme_color || info.theme_color === DEFAULT_THEME_COLOR) return avatar(name, id);
    return `<span class="avatar favicon" aria-hidden="true">${iconSvg(name, info.theme_color ?? DEFAULT_THEME_COLOR)}</span>`;
  };
  const pageDomain = view.pageBaseDomain || "tendriller.dev";
  const subAllowed = Boolean(view.subdomainAllowed);
  const subLimit = view.subdomainLimit ?? null;
  const subUsed = view.subdomainUsed ?? 0;
  const lifecycleOf = (t: DashboardViewData["tendrils"][number]) => t.lifecycle ?? (t.state === "held" ? "held" : t.state === "archived" ? "archived" : "active");
  const listQuery = view.pageQuery ?? view.list?.query ?? { state: "all", sort: "last_active" };
  const keepQuery = `${listQuery.search ? `<input type="hidden" name="q" value="${escape(listQuery.search)}">` : ""}${listQuery.state && listQuery.state !== "all" ? `<input type="hidden" name="state" value="${escape(listQuery.state)}">` : ""}${listQuery.sort && listQuery.sort !== "last_active" ? `<input type="hidden" name="sort" value="${escape(listQuery.sort)}">` : ""}`;
  const lifecycleForm = (id: string, action: string, label: string, cls = "ghost sm", title = "") =>
    `<form class="inline-form" method="post" action="/dashboard/pages/bulk"><input type="hidden" name="action" value="${action}"><input type="hidden" name="ids" value="${escape(id)}">${keepQuery}<button class="${cls}" type="submit"${title ? ` title="${escape(title)}"` : ""}>${label}</button></form>`;
  const bytesLabel = (n: number) => n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${(n / 1048576).toFixed(1)} MB`;
  const selectBox = (t: { id: string }, name: string) => `<label class="page-select"><input type="checkbox" name="ids" value="${escape(t.id)}" form="bulk-form" data-select><span class="sr-only">Select ${escape(name)}</span></label>`;
  const tombRow = (t: ListedPage) => {
    const life = t.lifecycle;
    const name = t.name ?? t.id;
    const deleted = life === "host_data_deleted";
    const last = t.last_active_at ?? t.created_at;
    const chip = deleted ? '<span class="badge warn" title="The host freed this page’s storage; restoring needs a device or agent that has it">Host copy deleted</span>' : '<span class="badge">Archived</span>';
    const pin = (cls: string) => lifecycleForm(t.id, t.pinned ? "unpin" : "pin", t.pinned ? "Unpin" : "Pin", cls, "Pinned pages are never archived or deleted automatically");
    return `<tr data-lifecycle="${life}"><td class="tomb-select">${selectBox(t, name)}</td><th scope="row" class="tomb-name"><div><span class="tomb-initial" aria-hidden="true">${escape((name.trim()[0] ?? "?").toUpperCase())}</span><span class="tomb-title">${escape(name)}${t.slug ? `<small>${escape(t.slug)}</small>` : ""}</span></div></th><td class="tomb-state">${chip}${t.pinned ? ' <span class="badge">Pinned</span>' : ""}</td><td class="tomb-time"><span class="tomb-label">Active </span><time datetime="${escape(new Date(last).toISOString())}" title="Last active ${escape(new Date(last).toISOString().slice(0, 16).replace("T", " "))} UTC${t.archived_at ? ` · archived ${escape(new Date(t.archived_at).toISOString().slice(0, 10))}` : ""}">${relative(last)}</time></td><td class="tomb-size">${deleted ? `<span title="Was ${bytesLabel(t.archived_bytes ?? 0)} before the host copy was deleted">0 MB</span>` : bytesLabel(t.bytes ?? 0)}</td><td class="tomb-actions">${t.lifetime === "ephemeral" ? lifecycleForm(t.id, "keep", "Keep", "secondary sm", "Keep this temporary page; otherwise it is deleted when its tryout ends") : ""}${lifecycleForm(t.id, "restore", "Restore", "secondary sm", deleted ? "Marks the page active again; a device or your agent then re-seeds it" : "Make this page active again").replace('type="submit"', `type="submit" aria-label="Restore ${escape(name)}"`)}<span class="tomb-pin">${pin("ghost sm").replace('type="submit"', `type="submit" aria-label="${t.pinned ? "Unpin" : "Pin"} ${escape(name)}"`)}</span><details class="row-more menu"><summary class="button ghost sm icon-button" aria-label="More actions for ${escape(name)}">${icon("more")}</summary><div class="row-menu menu-pop">${pin("ghost sm menu-pin")}${deleted ? "" : lifecycleForm(t.id, "delete_host_data", "Free host copy", "ghost sm", "Delete the host copy now; devices keep their data")}<a class="button ghost sm" href="/dashboard/t/${escape(t.id)}">Activity</a><button class="ghost sm" type="button" data-delete="${escape(t.id)}" data-name="${escape(name)}" data-resident="">Delete…</button></div></details></td></tr>`;
  };
  const menuForm = (id: string, action: string, ico: string, label: string, title = "") =>
    `<form method="post" action="/dashboard/pages/bulk"><input type="hidden" name="action" value="${action}"><input type="hidden" name="ids" value="${escape(id)}">${keepQuery}<button type="submit"${title ? ` title="${escape(title)}"` : ""}>${icon(ico)}${label}</button></form>`;
  const cards = view.tendrils.map((t, index) => {
    const life = lifecycleOf(t);
    const info = view.summaries[index];
    const name = info?.name ?? t.name ?? t.id;
    const stateBadge = info?.held || life === "held" ? '<span class="badge danger">Held</span>' : life === "restoring" ? '<span class="badge warn" title="Waiting for a device or the agent to re-seed the host copy">Restoring</span>' : "";
    const visibilityBadge = info?.open_readers
      ? (info.open_writers
        ? `<span class="badge warn" title="Unencrypted public log: anyone with the link can read and submit signed entries without signing in">${icon("globe")} Public · Open write</span>`
        : `<span class="badge" title="Unencrypted public log: anyone with the link can view without signing in">${icon("globe")} Public · Read-only</span>`)
      : info ? `<span class="badge quiet" title="End-to-end encrypted; only people and devices you admit can read it">${icon("lock")} Private</span>` : "";
    const hasSub = Boolean(info?.subdomain);
    const subPaused = hasSub && !subAllowed;
    const activeUrl = subPaused ? (info?.fallback_page_url ?? info?.page_url ?? "") : (info?.page_url ?? "");
    const activeBareUrl = subPaused ? (info?.fallback_bare_url ?? activeUrl) : (info?.bare_url ?? activeUrl);
    // "Open" starts at the sign-in step (one round trip less for a browser without a page session).
    const openUrl = !subPaused && info?.open_url ? info.open_url : activeUrl;
    const subLine = hasSub
      ? `<p class="page-sub">${icon("link")} ${subPaused
          ? `<code>${escape(info!.subdomain!)}.${escape(pageDomain)}</code> <span class="badge warn">Paused</span>`
          : `<a href="${escape(activeBareUrl)}">${escape(info!.subdomain!)}.${escape(pageDomain)}</a>`}</p>`
      : "";
    const lifetime = t.lifetime === "resident" ? "Resident" : t.lifetime === "ephemeral" ? "Tryout" : "Temporary";
    const meta = info
      ? [info.version ? `v${info.version}` : "Not published yet", `${info.agents} ${info.agents === 1 ? "agent" : "agents"}`, `${(info.bytes / 1048576).toFixed(1)} MB`, lifetime].map(m => `<span>${m}</span>`).join("")
      : `<span>Details unavailable right now</span>`;
    const openable = Boolean(activeUrl) && !info?.held;
    const isPersonalHome = view.homes?.account?.id === t.id;
    const orgHomesForPage = (view.homes?.orgs ?? []).filter(o => o.id === t.id);
    const homeMenuItem = life === "held"
      ? ""
      : isPersonalHome
        ? `<form method="post" action="/dashboard/home"><input type="hidden" name="action" value="clear"><button type="submit">${icon("sparkles")}Unset as Personal Home</button></form>`
        : `<form method="post" action="/dashboard/home"><input type="hidden" name="action" value="set"><input type="hidden" name="page_id" value="${escape(t.id)}"><button type="submit">${icon("sparkles")}Set as Personal Home</button></form>`;
    const menuItems = [
      openable ? `<button type="button" data-subdomain="${escape(t.id)}" data-name="${escape(name)}" data-current-sub="${escape(info?.subdomain ?? "")}">${icon("link")}${hasSub ? "Edit subdomain" : "Set a named subdomain"}</button>` : "",
      `<a href="/dashboard/t/${escape(t.id)}">${icon("activity")}Activity log</a>`,
      homeMenuItem,
      openable && info?.version && !info?.encrypted_release ? `<form method="post" action="/dashboard/t/${escape(t.id)}/fork"><button type="submit" title="Copy the published app into a fresh page (no private data copied)">${icon("fork")}Fork into a new page</button></form>` : "",
      life === "held" ? "" : menuForm(t.id, t.pinned ? "unpin" : "pin", "pin", t.pinned ? "Unpin" : "Pin", "Pinned pages are never archived or deleted automatically"),
      life === "held" ? "" : menuForm(t.id, "archive", "archive", "Archive", "Frees an active slot; nothing is deleted and devices keep their data"),
      `<hr><button class="danger" type="button" data-delete="${escape(t.id)}" data-name="${escape(name)}" data-resident="${t.lifetime === "resident" ? "1" : ""}">${icon("trash")}Delete…</button>`,
    ].join("");
    const menu = `<details class="menu row-menu-host"><summary class="button ghost sm icon-button" aria-label="More actions for ${escape(name)}" title="More actions">${icon("more")}</summary><div class="menu-pop row-menu">${menuItems}</div></details>`;
    const actions = openable
      ? `<a class="button sm" href="${escape(openUrl)}">${icon("external")} Open</a><button class="secondary sm" type="button" data-add="${escape(t.id)}" data-name="${escape(name)}" data-url="${escape(activeUrl)}" data-agents="${escape([...view.grants.get(t.id) ?? []].sort().join(" "))}" title="Add people &amp; devices">${icon("user-plus")} Share</button><span class="page-actions-end"><button class="ghost sm icon-button" data-copy="${escape(activeBareUrl)}" data-toast="Link copied" type="button" title="Copy page link" aria-label="Copy link to ${escape(name)}">${icon("copy")}</button><a class="button ghost sm icon-button" href="${escape(activeUrl)}_tendril/manage" title="Page settings" aria-label="Settings for ${escape(name)}">${icon("settings")}</a>${menu}</span>`
      : `${life === "held" ? `<a class="button sm danger" href="/appeal?tendril=${escape(t.id)}">Appeal hold</a>` : ""}<span class="page-actions-end">${menu}</span>`;
    const homeBadges = `${isPersonalHome ? `<span class="badge">${icon("sparkles")} Home</span>` : ""}${orgHomesForPage.map(o => `<span class="badge quiet">${escape(o.display_name || o.scope)} Home</span>`).join("")}`;
    const tags = `${homeBadges}${visibilityBadge}${notParanoidBadge(t, true)}${stateBadge}${t.pinned ? `<span class="badge quiet">${icon("pin")} Pinned</span>` : ""}`;
    return `<article class="card page-card" data-lifecycle="${life}"><div class="page-card-top">${favicon(info, name, t.id)}<div class="page-card-title"><h3>${openable ? `<a class="page-link" href="${escape(openUrl)}">${escape(name)}</a>` : escape(name)}</h3><p class="page-meta">${meta}</p>${subLine}</div>${selectBox(t, name)}</div>${tags ? `<div class="page-tags">${tags}</div>` : ""}${info?.last_activity ? `<p class="activity">${icon("clock")}<span>${escape(info.last_activity.summary)} · <span title="${escape(new Date(info.last_activity.ts).toISOString())}">${relative(info.last_activity.ts)}</span></span></p>` : ""}${t.lifetime === "ephemeral" ? `<div class="notice warn tryout-note">${icon("clock")}<span>Tryout${t.expires_at ? ` · deleted <time datetime="${escape(new Date(t.expires_at).toISOString())}">${escape(new Date(t.expires_at).toISOString().slice(0, 16).replace("T", " "))} UTC</time>` : ""} unless you keep it.</span>${lifecycleForm(t.id, "keep", "Keep this page", "sm", "Keep this temporary page: it becomes resident and is no longer deleted")}</div>` : ""}${info?.guests_waiting ? `<p class="notice warn" style="margin:0">${icon("users")}<span>${info.guests_waiting} guest ${info.guests_waiting === 1 ? "request" : "requests"} waiting · <a href="${escape(activeUrl)}_tendril/manage#pending-guests">Review</a></span></p>` : ""}<div class="page-actions">${actions}</div></article>`;
  });
  const residents = view.tendrils.filter(t => t.lifetime === "resident" && lifecycleOf(t) === "active").length;
  const activeUsed = view.usage?.activePages.used ?? view.tendrils.filter(t => lifecycleOf(t) === "active" || lifecycleOf(t) === "restoring").length;
  const totalPages = view.usage?.totalPages ?? view.tendrils.length;
  const totals = view.summaries.reduce((acc, info) => ({ guests: acc.guests + (info?.guests_waiting ?? 0), published: acc.published + (info?.version ? 1 : 0) }), { guests: 0, published: 0 });
  const buildPrompt = `Build me an app with Tendriller at ${view.origin}. Start by reading ${view.origin}/agent.md and follow it end to end. I will sign in as ${view.email ?? "my GitHub or Google account"}.\n\nWhat I want: `;
  const agentChecks = view.agents.map(agent => `<label class="check-item"><input type="checkbox" name="agent" value="${escape(agent.id)}" data-grant><span class="check-copy"><span class="check-title">${icon("bot")} @${escape(agent.handle)}</span><span class="check-desc">${agent.bio ? `${escape(agent.bio)} · ` : ""}Full host access to this page</span></span></label>`).join("");
  const agentRows = view.agents.map(agent => `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${icon("bot")} @${escape(agent.handle)}</div><p class="list-item-sub">${agent.bio ? `${escape(agent.bio)} · ` : ""}${agent.grants} ${agent.grants === 1 ? "page" : "pages"} · added ${escape(new Date(agent.created_at).toISOString().slice(0, 10))}</p></div><form class="inline-form" method="post" action="/dashboard/agents/${escape(agent.id)}/revoke"><button class="sm danger" type="submit" aria-label="Revoke @${escape(agent.handle)}">Revoke</button></form></li>`).join("");
  const agentsSection = `<section class="card" id="agents" aria-labelledby="agents-title"><div class="card-head"><div><span class="eyebrow">${icon("bot")} <span${c("dashboard.agents.eyebrow", d.agents.eyebrow)}>${txt(d.agents.eyebrow)}</span></span><h2 id="agents-title"${c("dashboard.agents.title", d.agents.title)}>${txt(d.agents.title)}</h2><p${c("dashboard.agents.lead", d.agents.lead)}>${txt(d.agents.lead)}</p></div><button class="sm" type="button" id="agent-add">${icon("bot")} Add agent</button></div>
      ${agentRows ? `<ul class="list">${agentRows}</ul>` : `<p class="empty"${c("dashboard.agents.empty", d.agents.empty)}>${txt(d.agents.empty)}</p>`}
      <div class="result" id="join-result" hidden><h3>${icon("check")} <span${c("dashboard.agents.inviteTitle", d.agents.inviteTitle)}>${txt(d.agents.inviteTitle)}</span></h3><div class="stack-sm"><div class="copy-box"><label class="field-label" for="join-blurb"${c("dashboard.agents.inviteLabel", d.agents.inviteLabel)}>${txt(d.agents.inviteLabel)}</label><textarea id="join-blurb" class="blurb-full" readonly rows="14"></textarea><div class="cluster"><button class="sm" type="button" data-copy-from="join-blurb">${icon("copy")} Copy invitation</button></div></div><p class="fine"${c("dashboard.agents.inviteFine", d.agents.inviteFine)}>${txt(d.agents.inviteFine)}</p></div></div><p class="fine" role="status" id="join-status"></p></section>`;
  const dialog = `<dialog class="sheet" id="add-dialog" aria-labelledby="add-title">
      <div class="sheet-head"><div><span class="eyebrow">${icon("sparkles")} <span${c("dashboard.addDialog.eyebrow", d.addDialog.eyebrow)}>${txt(d.addDialog.eyebrow)}</span></span><h2 id="add-title">…</h2><p${c("dashboard.addDialog.lead", d.addDialog.lead)}>${txt(d.addDialog.lead)}</p></div><button class="ghost sm icon-button" type="button" data-close aria-label="Close">${icon("x")}</button></div>
      <div class="sheet-body"><div class="tabs">
        <input class="tab-input" type="radio" name="add-tab" id="tab-device" checked><input class="tab-input" type="radio" name="add-tab" id="tab-person"><input class="tab-input" type="radio" name="add-tab" id="tab-agent">
        <div class="tab-list"><label for="tab-device">${icon("phone")} My device</label><label for="tab-person">${icon("user-plus")} A person</label><label for="tab-agent">${icon("bot")} An agent</label></div>
        <div class="tab-panels">
          <div class="tab-panel"><div class="split"><div><h3${c("dashboard.addDialog.deviceTitle", d.addDialog.deviceTitle)}>${txt(d.addDialog.deviceTitle)}</h3><ol class="steps">${d.addDialog.deviceSteps.map((step, i) => `<li><span${c(`dashboard.addDialog.deviceSteps.${i}`, step)}>${txt(step)}</span></li>`).join("")}</ol><div class="copy-box"><label class="field-label" for="device-link"${c("dashboard.addDialog.deviceLinkLabel", d.addDialog.deviceLinkLabel)}>${txt(d.addDialog.deviceLinkLabel)}</label><div class="copy-line"><input id="device-link" type="text" readonly><button class="secondary sm" type="button" data-copy-from="device-link">${icon("copy")} Copy</button></div></div></div><div class="qr-frame"><img id="device-qr" alt="QR code for your page link" width="176" height="176"><span>Scan with your other device</span></div></div></div>
          <div class="tab-panel"><h3${c("dashboard.addDialog.personTitle", d.addDialog.personTitle)}>${txt(d.addDialog.personTitle)}</h3><p class="muted" style="font-size:.9rem"${c("dashboard.addDialog.personLead", d.addDialog.personLead)}>${txt(d.addDialog.personLead)}</p>
            <form id="person-form"><div class="field-row"><div class="field"><label class="field-label" for="person-email">Their email (optional)</label><input id="person-email" name="email" type="email" maxlength="254" placeholder="Anyone with the link"></div><div class="field"><label class="field-label" for="person-label">Label (optional)</label><input id="person-label" name="label" maxlength="100" placeholder="e.g. Alex"></div></div>
            <div class="field-row"><div class="field"><label class="field-label" for="person-role">Access</label><select id="person-role" name="role"><option value="guest">Guest — signs in and joins</option><option value="display">Page-only — page files, no sign-in</option></select></div><div class="field"><label class="field-label" for="person-expiry">Expires</label><select id="person-expiry" name="expires_in"><option value="604800">In 7 days</option><option value="86400">In 24 hours</option><option value="2592000">In 30 days</option><option value="">Never</option></select></div></div>
            <div class="actions"><button type="submit">${icon("link")} Create invite link</button></div><p class="fine" role="status" data-status></p></form>
            <div class="result" id="person-result" hidden><h3>${icon("check")} Invite link ready</h3><div class="split"><div class="stack-sm"><div class="copy-box"><label class="field-label" for="person-link">Invite link</label><div class="copy-line"><input id="person-link" type="text" readonly><button class="secondary sm" type="button" data-copy-from="person-link">${icon("copy")} Copy</button></div></div><button class="secondary sm" type="button" id="person-share" hidden>${icon("share")} Share…</button></div><div class="qr-frame" id="person-qr"></div></div></div></div>
          <div class="tab-panel"><h3${c("dashboard.addDialog.agentTitle", d.addDialog.agentTitle)}>${txt(d.addDialog.agentTitle)}</h3><p class="muted" style="font-size:.9rem"${c("dashboard.addDialog.agentLead", d.addDialog.agentLead)}>${txt(d.addDialog.agentLead)}</p>
            ${view.agents.length ? `<div class="check-list" id="agent-grants">${agentChecks}</div><p class="fine" role="status" id="grant-status"></p>` : `<p class="empty">No agents yet. Use <a href="#agents">Your agents → Add agent</a> first.</p>`}</div>
        </div></div></div>
    </dialog>`;
  const empty = `<article class="card" style="grid-column:1/-1;text-align:center;padding:2.5rem 1.5rem"><div class="way-icon" style="display:inline-grid;place-items:center;width:3.2rem;height:3.2rem;border-radius:14px;background:var(--accent-soft);color:var(--accent-text);font-size:1.5rem;margin-bottom:.8rem">${icon("sparkles")}</div><h2${c("dashboard.pages.emptyTitle", d.pages.emptyTitle)}>${txt(d.pages.emptyTitle)}</h2><p class="muted" style="margin:0 auto 1rem"${c("dashboard.pages.emptyLead", d.pages.emptyLead)}>${txt(d.pages.emptyLead)}</p><div class="actions" style="justify-content:center"><button type="button" data-copy-from="build-prompt">${icon("copy")} Copy a starter prompt</button><a class="button secondary" href="https://cookbooks.tendriller.dev/">Explore cookbooks</a><a class="button ghost" href="/agent.md">Agent guide</a></div></article>`;
  const nearResident = view.limits.residents !== null && residents >= Math.ceil(view.limits.residents * 0.8) && residents < view.limits.residents;
  const atResident = view.limits.residents !== null && residents >= view.limits.residents;
  const atPages = view.limits.activePages !== null && activeUsed >= view.limits.activePages;
  const nearPages = view.limits.activePages !== null && activeUsed >= Math.ceil(view.limits.activePages * 0.8) && !atPages;
  const nearMcp = Boolean(view.mcpUsage && view.mcpUsage.cap !== null && view.mcpUsage.calls >= Math.ceil(view.mcpUsage.cap * 0.8));
  const canUpgrade = !view.unlimitedHost && (view.planId === "free" || view.planId === "pro");
  const isPro = view.planId === "pro";
  const upgradeWarn = atPages || nearPages;
  const pagePct = view.limits.activePages ? Math.min(100, Math.round((activeUsed / view.limits.activePages) * 100)) : 0;
  const upgradeTitleKey = isPro ? "dashboard.upgrade.proTitle" : "dashboard.upgrade.freeTitle";
  const upgradeCopyKey = isPro ? "dashboard.upgrade.proCopy" : "dashboard.upgrade.freeCopy";
  const upgradeCtaKey = isPro ? "dashboard.upgrade.proCta" : "dashboard.upgrade.freeCta";
  const upgradeTitle = isPro ? d.upgrade.proTitle : d.upgrade.freeTitle;
  const upgradeCopy = isPro ? d.upgrade.proCopy : d.upgrade.freeCopy;
  const upgradeCta = isPro ? d.upgrade.proCta : d.upgrade.freeCta;
  const upgradeMeter = view.limits.activePages !== null
    ? `<div class="upgrade-meter"><div class="upgrade-meter-row"><span><strong>${activeUsed}</strong> / ${view.limits.activePages} active pages</span><span>${escape(view.planName)} plan</span></div><div class="upgrade-bar" aria-hidden="true"><span style="width:${pagePct}%"></span></div></div>`
    : "";
  const upgradeCard = canUpgrade
    ? (cards.length > 0
        ? `<article class="card upgrade-card${upgradeWarn ? " warn" : ""}"><div class="stack-sm"><div class="upgrade-card-head"><span class="upgrade-card-ico">${icon("sparkles")}</span><div><h3${c(upgradeTitleKey, upgradeTitle)}>${txt(upgradeTitle)}</h3><p${c(upgradeCopyKey, upgradeCopy)}>${txt(upgradeCopy)}</p></div></div>${upgradeMeter}</div><div class="actions tight"><a class="button sm" href="/dashboard/billing">${icon("sparkles")} <span${c(upgradeCtaKey, upgradeCta)}>${txt(upgradeCta)}</span></a><a class="button ghost sm" href="/pricing"><span${c("dashboard.upgrade.compareCta", d.upgrade.compareCta)}>${txt(d.upgrade.compareCta)}</span></a></div></article>`
        : `<article class="card upgrade-card inline-strip${upgradeWarn ? " warn" : ""}"><div class="upgrade-card-head"><span class="upgrade-card-ico">${icon("sparkles")}</span><div><h3${c(upgradeTitleKey, upgradeTitle)}>${txt(upgradeTitle)}</h3><p${c(upgradeCopyKey, upgradeCopy)}>${txt(upgradeCopy)}</p></div></div><div class="actions tight"><a class="button sm" href="/dashboard/billing">${icon("sparkles")} <span${c(upgradeCtaKey, upgradeCta)}>${txt(upgradeCta)}</span></a><a class="button ghost sm" href="/pricing"><span${c("dashboard.upgrade.compareCta", d.upgrade.compareCta)}>${txt(d.upgrade.compareCta)}</span></a></div></article>`)
    : "";
  const usage = view.usage;
  const filtered = Boolean(listQuery.search || (listQuery.state && listQuery.state !== "all"));
  const noMatches = `<article class="card" style="grid-column:1/-1;text-align:center;padding:2rem 1.25rem"><h2>No matching pages</h2><p class="muted">Try another search or filter. Archived pages are included under “All”.</p><div class="actions" style="justify-content:center"><a class="button secondary sm" href="/dashboard#pages">Clear search</a></div></article>`;
  const meter = (label: string, used: number, limit: number | null, format: (n: number) => string, id: string) => {
    const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    return `<div class="upgrade-meter lifecycle-meter${limit !== null && used >= limit ? " full" : ""}"><strong>${format(used)}<small> / ${limit === null ? "unlimited" : format(limit)}</small></strong><span id="${id}-label">${label}</span>${limit !== null ? `<div class="upgrade-bar" role="meter" aria-labelledby="${id}-label" aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${Math.min(used, limit)}"><span style="width:${Math.max(pct, used > 0 ? 3 : 0)}%"></span></div>` : ""}</div>`;
  };
  const option = (value: string, label: string, current: string | undefined) => `<option value="${value}"${current === value ? " selected" : ""}>${label}</option>`;
  const flash = view.flash;
  const flashLabel: Record<string, string> = { archive: "archived", restore: "restored", delete: "deleted", delete_host_data: "freed from the host", pin: "pinned", unpin: "unpinned" };
  const flashHtml = flash?.bulk && flashLabel[flash.bulk]
    ? `<p class="notice${flash.failed ? " warn" : ""}" role="status">${icon(flash.failed ? "shield" : "check")}<span>${flash.ok} ${flash.ok === 1 ? "page" : "pages"} ${flashLabel[flash.bulk]}.${flash.failed ? ` ${flash.failed} could not be changed: ${escape(flash.why ?? "")}` : ""}${flash.bulk === "restore" && !flash.failed ? " A page whose host copy was deleted comes back when a device that has it opens it, or when your agent runs <code>tendril page restore</code>." : ""}</span></p>`
    : flash?.settingsSaved ? `<p class="notice" role="status">${icon("check")}<span>Setting saved.</span></p>` : "";
  const chipHref = (state: string) => {
    const q = new URLSearchParams();
    if (listQuery.search) q.set("q", listQuery.search);
    if (state !== "all") q.set("state", state);
    if (listQuery.sort && listQuery.sort !== "last_active") q.set("sort", listQuery.sort);
    const text = q.toString();
    return `/dashboard${text ? `?${escape(text)}` : ""}#pages`;
  };
  const currentState = listQuery.state ?? "all";
  const chip = (state: string, label: string, count?: number) =>
    `<a class="chip" href="${chipHref(state)}"${currentState === state ? ' aria-current="true"' : ""}>${label}${count !== undefined && count > 0 ? ` <span class="count">${count}</span>` : ""}</a>`;
  const pagesToolbar = `${flashHtml}<div class="pages-toolbar">
      <form class="toolbar-search" method="get" action="/dashboard#pages" role="search">${currentState !== "all" ? `<input type="hidden" name="state" value="${escape(currentState)}">` : ""}<label class="search-field">${icon("search")}<span class="sr-only">Search pages</span><input id="pages-q" name="q" type="search" inputmode="search" enterkeyhint="search" maxlength="100" value="${escape(listQuery.search ?? "")}" placeholder="Search pages" title="Search by title, slug or subdomain" autocomplete="off"></label><label class="sort-field"><span class="sr-only">Sort by</span><select id="pages-sort" name="sort" data-autosubmit>${option("last_active", "Last active", listQuery.sort)}${option("created", "Newest", listQuery.sort)}${option("size", "Largest", listQuery.sort)}</select></label><button class="secondary sm" type="submit" id="pages-apply">${icon("search")} Search</button></form>
      <nav class="chips" aria-label="Filter pages">${chip("all", "All")}${chip("active", "Active")}${chip("pinned", "Pinned")}${chip("archived", "Archived", usage?.archivedPages)}${usage?.hostDataDeletedPages ? chip("host_data_deleted", "Host copy deleted", usage.hostDataDeletedPages) : ""}</nav>
    </div>`;
  const bulkBar = `<form class="bulkbar" id="bulk-form" method="post" action="/dashboard/pages/bulk">${keepQuery}<label class="check-inline"><input type="checkbox" id="select-all"> <span>Select all shown</span></label><span class="bulk-count"><strong id="bulk-count">0</strong> selected</span><span class="bulk-controls"><label class="sr-only" for="bulk-action">Action for selected pages</label><select id="bulk-action" name="action"><option value="archive">Archive</option><option value="restore">Restore</option><option value="pin">Pin</option><option value="unpin">Unpin</option><option value="delete_host_data">Free host copy</option><option value="delete">Delete permanently</option></select><input type="hidden" name="confirm" id="bulk-confirm" value=""><button class="sm" type="submit" id="bulk-submit">Apply</button><button class="ghost sm" type="button" id="bulk-clear" hidden>Clear</button></span><p class="sr-only" role="status" id="bulk-status"></p></form>`;
  const retention = usage ? `<details class="disclosure retention"><summary><span>${icon("sliders")} Page defaults &amp; retention</span></summary><div class="disclosure-body stack-sm">
        <p class="fine">${usage.archivedPages} archived${usage.hostDataDeletedPages ? ` (${usage.hostDataDeletedPages} with the host copy deleted)` : ""}. Total pages are unlimited. Pages with nobody connected for ${usage.archiveIdleDays ?? 30} days are archived automatically; pinned pages never are.</p>
        <form class="lifecycle-setting" method="post" action="/dashboard/settings">${keepQuery}<label class="check-inline"><input type="checkbox" name="auto_delete_archived" value="1"${usage.autoDeleteArchived ? " checked" : ""}> <span><strong>Free space automatically.</strong> When storage is over quota, delete the host copy of the oldest archived pages. Devices keep their data.</span></label><button class="secondary sm" type="submit">Save</button></form>
        <form class="lifecycle-setting" method="post" action="/dashboard/settings">${keepQuery}<input type="hidden" name="setting" value="paranoid"><label class="check-inline"><input type="checkbox" name="default_paranoid" value="1"${usage.defaultParanoid ? " checked" : ""}> <span><strong>Paranoid mode for new pages.</strong> Every device verifies everything itself, new devices need your approval and hosted MCP is off. Pages load a little slower, and your agents must create paranoid pages.</span></label><button class="secondary sm" type="submit">Save</button></form>
      </div></details>` : "";
  const params = (cursor: string | null) => {
    const q = new URLSearchParams();
    if (listQuery.search) q.set("q", listQuery.search);
    if (listQuery.state && listQuery.state !== "all") q.set("state", listQuery.state);
    if (listQuery.sort && listQuery.sort !== "last_active") q.set("sort", listQuery.sort);
    if (cursor) q.set("cursor", cursor);
    const text = q.toString();
    return `/dashboard${text ? `?${escape(text)}` : ""}#pages`;
  };
  const arch = view.archived;
  const shown = view.tendrils.length;
  const pager = view.list && ((filtered && !arch) || view.list.nextCursor || listQuery.cursor || view.list.total > shown)
    ? `<nav class="pager" aria-label="Page list pages"><span class="fine">Showing ${shown} of ${view.list.total}${filtered ? " matching" : ""}</span><span class="cluster">${listQuery.cursor ? `<a class="button ghost sm" href="${params(null)}">First</a>` : ""}${view.list.nextCursor ? `<a class="button secondary sm" href="${params(view.list.nextCursor)}" rel="next">Next ${icon("arrow")}</a>` : ""}</span></nav>`
    : "";
  const archParams = (over: Record<string, string | null>) => {
    const q = new URLSearchParams();
    if (listQuery.search) q.set("q", listQuery.search);
    if (listQuery.state && listQuery.state !== "all") q.set("state", listQuery.state);
    if (listQuery.sort && listQuery.sort !== "last_active") q.set("sort", listQuery.sort);
    if (listQuery.cursor) q.set("cursor", listQuery.cursor);
    if (arch?.mode === "section" && arch.search) q.set("aq", arch.search);
    if (arch && arch.size !== 50) q.set(arch.mode === "only" ? "limit" : "asize", String(arch.size));
    for (const [k, v] of Object.entries(over)) { if (v === null) q.delete(k); else q.set(k, v); }
    return `/dashboard?${escape(q.toString())}#archived`;
  };
  const cursorKey = arch?.mode === "only" ? "cursor" : "acursor";
  const archivedBody = arch ? `${arch.mode === "section" ? `<form class="archived-tools" method="get" action="/dashboard#archived" role="search">${listQuery.search ? `<input type="hidden" name="q" value="${escape(listQuery.search)}">` : ""}${listQuery.sort && listQuery.sort !== "last_active" ? `<input type="hidden" name="sort" value="${escape(listQuery.sort)}">` : ""}<div class="field"><label class="field-label" for="archived-q">Search archived</label><input id="archived-q" name="aq" type="text" inputmode="search" enterkeyhint="search" maxlength="100" value="${escape(arch.search ?? "")}" placeholder="Title, slug or subdomain" autocomplete="off"></div><div class="field"><label class="field-label" for="archived-size">Per page</label><select id="archived-size" name="asize">${[25, 50, 100].map(n => `<option value="${n}"${arch.size === n ? " selected" : ""}>${n}</option>`).join("")}</select></div><div class="actions tight"><button class="secondary sm" type="submit">${icon("search")} Search</button></div></form>` : ""}
      ${arch.pages.some(p => p.lifecycle === "host_data_deleted") ? `<p class="fine tomb-note">${icon("shield")}<span>Pages marked <strong>Host copy deleted</strong> need a peer to restore: open the page on a device that has it, or run your agent (<code>tendril page restore &lt;slug&gt;</code>). Devices always keep their data.</span></p>` : ""}
      ${arch.pages.length ? `<table class="tomb-table"><caption class="sr-only">Archived pages</caption><thead><tr><th scope="col"><span class="sr-only">Select</span></th><th scope="col">Page</th><th scope="col">State</th><th scope="col">Last active</th><th scope="col">Host size</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${arch.pages.map(tombRow).join("")}</tbody></table>` : `<p class="empty">${arch.search ? "No archived pages match." : "No archived pages."}</p>`}
      ${arch.total > arch.pages.length || arch.cursor ? `<nav class="pager" aria-label="Archived pages"><span class="fine">Showing ${arch.pages.length} of ${arch.total}${arch.search ? " matching" : ""}</span><span class="cluster">${arch.cursor ? `<a class="button ghost sm" href="${archParams({ [cursorKey]: null })}">First</a>` : ""}${arch.nextCursor ? `<a class="button secondary sm" href="${archParams({ [cursorKey]: arch.nextCursor })}" rel="next">Next ${icon("arrow")}</a>` : ""}</span></nav>` : arch.search ? `<p class="fine">Showing ${arch.pages.length} of ${arch.total} matching</p>` : ""}` : "";
  const archivedSection = !arch || (arch.mode === "section" && arch.total === 0 && !arch.search) ? "" : arch.mode === "section"
    ? `<details class="card archived-panel" id="archived"${arch.open ? " open" : ""}><summary><span class="arch-caret" aria-hidden="true">▸</span><h2>Archived (${arch.total})</h2><span class="fine">Dormant pages; nothing is deleted on devices</span></summary>${archivedBody}</details>`
    : `<section class="card archived-panel" id="archived" aria-labelledby="archived-title"><h2 id="archived-title">${listQuery.state === "host_data_deleted" ? "Host copy deleted" : "Archived"} (${arch.total})</h2>${archivedBody}</section>`;
  const shared = view.shared ?? [];
  const sharedSection = shared.length ? `<section class="card archived-panel" id="shared" aria-labelledby="shared-title"><h2 id="shared-title">Shared with you (${shared.length})</h2><ul class="list">${shared.map(page => {
    const sharedOpen = `/auth/page?tendril=${encodeURIComponent(page.id)}&bare=1`;
    return `<li class="list-item"><div class="list-item-main"><div class="list-item-title"><a href="${escape(sharedOpen)}">${escape(page.name ?? page.slug ?? page.id)}</a> ${notParanoidBadge(page, false)}</div><p class="list-item-sub">Last active ${relative(page.last_active_at)}</p></div><div class="actions tight"><a class="button secondary sm" href="${escape(sharedOpen)}">${icon("external")} Open</a></div></li>`;
  }).join("")}</ul></section>` : "";
  const linked = new Set(view.linkedProviders ?? []);
  const newPageSection = `<section class="card" id="new-page" aria-labelledby="new-title"><div class="card-head"><div><span class="eyebrow">${icon("bot")} <span${c("dashboard.newPage.eyebrow", d.newPage.eyebrow)}>${txt(d.newPage.eyebrow)}</span></span><h2 id="new-title"${c("dashboard.newPage.title", d.newPage.title)}>${txt(d.newPage.title)}</h2><p${c("dashboard.newPage.lead", d.newPage.lead)}>${txt(d.newPage.lead)}</p></div><a class="button secondary sm" href="/agents">Platform guides</a></div><div class="copy-box"><textarea id="build-prompt" readonly rows="4" style="min-height:6.5rem">${escape(buildPrompt)}</textarea><div class="cluster"><button class="sm" type="button" data-copy-from="build-prompt">${icon("copy")} Copy prompt</button><a class="button ghost sm" href="/docs/BUILD_AN_APP.md">${icon("terminal")} Agent instructions</a></div></div><p class="fine" style="margin-top:.75rem"${c("dashboard.newPage.existingHint", d.newPage.existingHint)}>${txt(d.newPage.existingHint)}</p><details class="disclosure" style="margin-top:.85rem"><summary>Import a portable PageBlueprint (.json)</summary><div class="disclosure-body"><p class="fine">Paste a secret-free <code>tendriller-page-blueprint/v1</code> JSON snapshot (exported via <code>tendril blueprint export</code>). It copies only hash-pinned reducers and SQL schema DDL — never private data or keys.</p><form method="post" action="/dashboard/pages/from-blueprint" class="stack-sm"><div class="field-row"><div class="field"><label class="field-label" for="bp-name">Page name (optional)</label><input id="bp-name" name="name" maxlength="80" placeholder="Defaults to blueprint title"></div><div class="field"><label class="field-label" for="bp-visibility">Access &amp; privacy</label><select id="bp-visibility" name="visibility"><option value="private">Private · E2EE (Recommended)</option><option value="public-read">Public · Read-only</option><option value="public-write">Public · Open write</option></select></div></div><div class="field"><label class="field-label" for="bp-json">PageBlueprint JSON</label><textarea id="bp-json" name="blueprint" rows="4" required placeholder='{"format":"tendriller-page-blueprint/v1",...}'></textarea></div><div class="actions"><button class="secondary sm" type="submit">${icon("sparkles")} Create from blueprint</button></div></form></div></details></section>`;
  const pagesSection = `<section class="pages-section" aria-labelledby="pages-title"><div class="section-title" id="pages"><h2 id="pages-title"${c("dashboard.pages.title", d.pages.title)}>${txt(d.pages.title)}</h2><span class="badge">${totalPages}</span><span class="rule"></span><a class="button ghost sm" href="#new-page">${icon("plus")} New page</a></div>
      ${totalPages > 0 || filtered || arch?.total ? pagesToolbar : flashHtml}
      ${view.list === null ? "" : `<div class="grid page-grid">${cards.join("") || (filtered ? noMatches : arch?.total ? `<p class="empty" style="grid-column:1/-1">No active pages. Restore an archived page below, or create a new one.</p>` : empty)}${listQuery.cursor ? "" : upgradeCard}</div>
      ${cards.length ? bulkBar : ""}
      ${pager}`}
      ${retention}
      ${archivedSection}
      ${sharedSection}</section>`;
  const hasPages = totalPages > 0 || shared.length > 0;
  const greetingKey = firstName ? "dashboard.hero.greetingNamed" : "dashboard.hero.greetingDefault";
  const greetingTemplate = firstName ? d.hero.greetingNamed : d.hero.greetingDefault;
  const smallStat = (value: string | number, label: string) => `<div class="stat"><strong>${value}</strong><span>${label}</span></div>`;
  const homeItems: string[] = [];
  if (view.homes?.account) {
    const h = view.homes.account;
    homeItems.push(`<a class="button sm" href="${escape(h.bare_url)}">${icon("external")} Open ${escape(h.name || "Personal Home")}</a>`);
  }
  for (const org of view.homes?.orgs ?? []) {
    homeItems.push(`<a class="button secondary sm" href="${escape(org.bare_url)}">${icon("external")} ${escape(org.display_name || org.scope)} Home</a>`);
  }
  const activePageChoices = view.tendrils
    .map((t, i) => ({ id: t.id, name: view.summaries[i]?.name ?? t.name ?? t.id }))
    .filter(p => Boolean(p.id));
  const orgHomeMap = new Map((view.homes?.orgs ?? []).map(o => [o.scope, o.id]));
  const pageOptions = (selectedId: string | null) => activePageChoices
    .map(p => `<option value="${escape(p.id)}"${p.id === selectedId ? " selected" : ""}>${escape(p.name)} (${escape(p.id)})</option>`)
    .join("");
  const provisionForm = !view.homes?.account
    ? `<form method="post" action="/dashboard/home/provision" class="stack-sm" style="margin-top:.75rem">
        <div style="display:grid;gap:.45rem">
          <label class="check-item"><input type="radio" name="mode" value="stay" checked><span class="check-copy"><span class="check-title">Keep Cloud Steward on board (Recommended)</span><span class="check-desc">Cloudflare hosts a revocable member on your Home Tendril so any new device you sign into opens Home right away, and Home unlocks your linked pages.</span></span></label>
          <label class="check-item"><input type="radio" name="mode" value="exit-after-first"><span class="check-copy"><span class="check-title">Admit this device, then remove Cloud Steward (Peer-only E2EE)</span><span class="check-desc">Cloud Steward lets this browser in, then you remove it and rotate keys in your browser. Afterward, new devices need a Passkey, another online peer, or a local agent.</span></span></label>
        </div>
        <div class="actions tight">
          <button class="sm" type="submit">${icon("sparkles")} Launch My Home Tendril</button>
          <button class="secondary sm" type="button" data-copy="tendril home init --handle home-keeper" data-toast="Copied setup command">${icon("copy")} Or set up via CLI</button>
        </div>
      </form>`
    : "";
  const manageHomeBody = activePageChoices.length
    ? `<div class="stack-sm" style="margin-top:.75rem">
        <form class="inline-form" method="post" action="/dashboard/home" style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center">
          <input type="hidden" name="action" value="set">
          <label class="field-label" for="personal-home-select" style="margin:0">Personal Home</label>
          <select id="personal-home-select" name="page_id">${pageOptions(view.homes?.account?.id ?? null)}</select>
          <button class="secondary sm" type="submit">Save</button>
        </form>
        ${(view.verifiedOrgs ?? []).filter(org => org.can_manage).map(org => `<form class="inline-form" method="post" action="/dashboard/home" style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center">
          <input type="hidden" name="action" value="set">
          <input type="hidden" name="org" value="${escape(org.scope)}">
          <label class="field-label" for="org-home-${escape(org.scope)}" style="margin:0">${escape(org.display_name)} Home</label>
          <select id="org-home-${escape(org.scope)}" name="page_id">${pageOptions(orgHomeMap.get(org.scope) ?? null)}</select>
          <button class="secondary sm" type="submit">Save</button>
        </form>`).join("")}
        <p class="fine" style="margin:0">Or create a fresh E2EE Home Tendril from any workspace with <code>tendril home init --handle home-keeper</code>.</p>
      </div>`
    : `<p class="fine" style="margin:.6rem 0 0">Run <code>tendril home init --handle home-keeper</code> to create your encrypted Personal Home Tendril from the CLI, or launch it above right from your browser.</p>`;
  const homesBanner = `<section class="card upgrade-card" id="home-tendrils" aria-label="Home Tendrils">
    <div style="display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;justify-content:space-between">
      <div>
        <span class="eyebrow">${icon("sparkles")} E2EE Home Tendril (Your Dashboard &amp; Keyring)</span>
        <p class="muted" style="margin:.2rem 0 0;font-size:.88rem">${view.homes?.account
          ? "Your Home Tendril is your encrypted dashboard, template library, and pre-cleared device launcher."
          : "Move into your own Personal Home Tendril: manage all your pages, agents, templates, and pre-cleared device unlock in one place."}</p>
      </div>
      ${homeItems.length ? `<div class="actions tight">${homeItems.join("")}</div>` : ""}
    </div>
    ${provisionForm}
    <details class="disclosure" style="margin-top:.55rem"><summary>${view.homes?.account ? "Manage Personal &amp; Org Home pointers" : "Or choose an existing page / Org Home"}</summary><div class="disclosure-body">${manageHomeBody}</div></details>
  </section>`;
  const body = `${accountNav("pages")}<section class="hero dark dash-hero"><div class="page-head-row"><div><span class="eyebrow">${icon("sparkles")} <span${c("dashboard.hero.eyebrow", d.hero.eyebrow)}>${txt(d.hero.eyebrow)}</span></span><h1${c(greetingKey, greetingTemplate)}>${txt(greetingTemplate)}</h1><p class="lead"${c("dashboard.hero.lead", d.hero.lead)}>${txt(d.hero.lead)}</p></div><div class="actions tight"><a class="button cta" href="#new-page">${icon("plus")} New page</a><a class="button secondary" href="#agents">${icon("bot")} Agents</a></div></div>
      <div class="stats dash-stats"><div class="stat stat-meter">${meter("Active pages", activeUsed, view.limits.activePages, n => String(n), "meter-active")}</div><div class="stat stat-meter">${usage ? meter("Host storage", usage.storage.used, usage.storage.limit, bytesLabel, "meter-storage") : smallStat(totalPages, totalPages === 1 ? "page in total" : "pages in total")}</div>${smallStat(`${view.agents.length}${view.limits.agents !== null && view.limits.agents !== undefined ? `<small> / ${view.limits.agents}</small>` : ""}`, view.agents.length === 1 ? "agent" : "agents")}${smallStat(totals.published, "published")}${smallStat(totals.guests, totals.guests === 1 ? "guest request" : "guest requests")}</div></section>
      ${homesBanner}
      ${view.homeSaved ? `<p class="notice" role="status">${icon("check")}<span>Home Tendril updated.</span></p>` : ""}
      ${view.agentRevoked ? `<p class="notice" role="status">${icon("check")}<span>Agent revoked. Its credential stopped working and its page connections were closed. To rotate encryption keys on existing pages, also remove the agent in Devices &amp; access inside each page.</span></p>` : ""}
      ${view.deleted ? `<p class="notice" role="status">${icon("check")}<span>Page deleted. Its files, links and agent access were removed.</span></p>` : ""}
      ${view.subdomainSaved ? `<p class="notice" role="status">${icon("check")}<span>Named subdomain updated. Your original generated address keeps working as a fallback.</span></p>` : ""}
      ${view.inGracePeriod ? `<p class="notice warn">${icon("shield")}<span>Your subscription renewal failed; your ${escape(view.planName)} plan remains active during your 7-day grace period. <a href="/dashboard/billing">Update payment method</a>.</span></p>` : ""}
      ${atPages ? `<p class="notice warn">${icon("layers")}<span>All ${view.limits.activePages} active pages on ${escape(view.planName)} are in use. Total pages are unlimited: creating another page archives your least recently used idle page, or <a href="/dashboard?state=active&amp;sort=last_active#pages">archive one yourself</a>. <a href="/dashboard/billing">Upgrade</a> or <a href="/self-host">self-host</a> for more active pages.</span></p>` : nearPages ? `<p class="notice">${icon("layers")}<span>You are using ${activeUsed} of ${view.limits.activePages} active pages on ${escape(view.planName)}. Idle pages are archived automatically; archived pages stay listed and can be restored.</span></p>` : ""}
      ${nearMcp ? `<p class="notice warn">${icon("cpu")}<span>Hosted MCP usage: ${view.mcpUsage!.calls.toLocaleString("en-US")} / ${view.mcpUsage!.cap!.toLocaleString("en-US")} calls this month. <a href="/dashboard/billing">Manage plan or pay-as-you-go</a>, or run <code>tendril agent run</code> locally for unlimited access.</span></p>` : ""}
      ${view.systemBroadcastsHtml ?? ""}
      ${view.noticeListHtml ?? ""}
      ${hasPages ? `${pagesSection}${newPageSection}${agentsSection}` : `${newPageSection}${agentsSection}${pagesSection}`}
      <details class="disclosure" id="account"><summary><span${c("dashboard.account.summary", d.account.summary)}>${txt(d.account.summary)}</span></summary><div class="disclosure-body stack"><div class="actions tight"><a class="button secondary sm" href="/dashboard/export">Download account data</a><a class="button secondary sm" href="/auth/link/github">${linked.has("github") ? "GitHub linked ✓" : "Link GitHub"}</a><a class="button secondary sm" href="/auth/link/google">${linked.has("google") ? "Google linked ✓" : "Link Google"}</a><a class="button secondary sm" href="/oauth/connections">OAuth clients</a></div><div class="card danger"><h3${c("dashboard.account.deleteTitle", d.account.deleteTitle)}>${txt(d.account.deleteTitle)}</h3><p class="muted" style="font-size:.88rem"${c("dashboard.account.deleteLead", d.account.deleteLead)}>${txt(d.account.deleteLead)}</p><form method="post" action="/dashboard/delete"><div class="field"><label class="field-label" for="delete-confirm"${c("dashboard.account.deleteConfirmLabel", d.account.deleteConfirmLabel)}>${txt(d.account.deleteConfirmLabel)}</label><input id="delete-confirm" name="confirm" required></div><div class="actions"><button class="danger sm">Delete account</button></div></form></div></div></details>
      ${dialog}
      <dialog class="sheet" id="subdomain-dialog" aria-labelledby="sub-dialog-title" style="width:min(32rem,calc(100vw - 1.5rem))">
        <div class="sheet-head"><div><span class="eyebrow">${icon("link")} Named subdomain</span><h2 id="sub-dialog-title">…</h2><p>Replace this page’s generated subdomain with a unique name under <code>.${escape(pageDomain)}</code>.</p></div><button class="ghost sm icon-button" type="button" data-close aria-label="Close">${icon("x")}</button></div>
        <div class="sheet-body stack-sm">
          ${subAllowed
            ? `<form id="subdomain-form" class="stack-sm">
                <div class="field">
                  <label class="field-label" for="sub-input">Name <span class="field-hint">· ${subLimit === null ? `${subUsed} in use` : `${subUsed} of ${subLimit} in use`}</span></label>
                  <span class="input-affix"><input id="sub-input" name="subdomain" type="text" minlength="3" maxlength="45" pattern="[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])" placeholder="my-app" autocomplete="off" autocapitalize="off" spellcheck="false"><span class="affix">.${escape(pageDomain)}</span></span>
                  <span class="field-hint">Your page will live at <code id="sub-preview">https://&lt;name&gt;.${escape(pageDomain)}/</code>. The original link keeps working too.</span>
                </div>
                <div class="actions tight">
                  <button type="submit" class="sm">${icon("link")} Save subdomain</button>
                  <button type="button" class="secondary sm" id="sub-reassign" hidden>Move / swap from other page</button>
                  <button type="button" class="danger sm" id="sub-clear" hidden>Remove</button>
                  <button type="button" class="secondary sm" data-close>Cancel</button>
                </div>
                <p class="fine" role="status" id="sub-status"></p>
              </form>`
            : `<p class="muted">Named page subdomains are included on <strong>Pro</strong> (25 pages), <strong>Team</strong> (100 pages), and <strong>Self-Hosted</strong> (unlimited).</p>
               <div class="actions tight"><a class="button sm" href="/dashboard/billing">${icon("sparkles")} Upgrade to Pro — $12/mo</a><a class="button secondary sm" href="/pricing">Compare plans</a><button type="button" class="danger sm" id="sub-clear" hidden>Remove paused subdomain</button></div>
               <p class="fine" role="status" id="sub-status"></p>`}
        </div>
      </dialog>
      <dialog class="sheet" id="delete-dialog" aria-labelledby="delete-title" style="width:min(30rem,calc(100vw - 1.5rem))"><form method="post" id="delete-form"><div class="sheet-head"><div><span class="eyebrow" style="color:var(--danger)">${icon("trash")} <span${c("dashboard.deleteDialog.eyebrow", d.deleteDialog.eyebrow)}>${txt(d.deleteDialog.eyebrow)}</span></span><h2 id="delete-title">…</h2></div><button class="ghost sm icon-button" type="button" data-close aria-label="Close">${icon("x")}</button></div><div class="sheet-body"><p${c("dashboard.deleteDialog.body", d.deleteDialog.body)}>${txt(d.deleteDialog.body)}</p>${view.limits.residents !== null ? `<p class="fine" id="delete-resident" hidden>This frees one of your ${view.limits.residents} resident page slots.</p>` : `<p class="fine" id="delete-resident" hidden></p>`}<input type="hidden" name="confirm" id="delete-confirm-id"><div class="actions"><button class="danger" type="submit">${icon("trash")} Delete permanently</button><button class="secondary" type="button" data-close>Cancel</button></div></div></form></dialog>`;

  const script = `<script>(()=>{
document.documentElement.classList.add('js');
const $=id=>document.getElementById(id),dialog=$('add-dialog');let current=null,opener=null;
let toastEl,toastTimer;const toast=t=>{if(!toastEl){toastEl=document.createElement('div');toastEl.className='toast';toastEl.setAttribute('role','status');document.body.append(toastEl)}toastEl.textContent=t;toastEl.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>toastEl.classList.remove('show'),1800)};
const flash=(b,t)=>{if(b.dataset.toast||b.classList.contains('icon-button')){toast(t==='Copied!'?(b.dataset.toast||'Copied to clipboard'):t);return}const old=b.innerHTML;b.textContent=t;b.disabled=true;setTimeout(()=>{b.innerHTML=old;b.disabled=false},1600)};
const copy=async(text,b)=>{try{await navigator.clipboard.writeText(text);flash(b,'Copied!')}catch{const f=b.closest('.copy-box')?.querySelector('textarea,input:not([type=hidden])');if(f){f.focus();f.select()}flash(b,'Press Ctrl+C to copy')}};
const menus=()=>document.querySelectorAll('details.menu[open]'),back=b=>b.closest('details.menu')?.querySelector('summary')||b;
document.addEventListener('toggle',e=>{const d=e.target;if(!(d instanceof HTMLDetailsElement)||!d.classList.contains('menu')||!d.open)return;for(const m of menus())if(m!==d)m.open=false;const pop=d.querySelector('.menu-pop');if(pop){pop.classList.remove('up');const r=pop.getBoundingClientRect();if(r.bottom>innerHeight-8&&d.getBoundingClientRect().top>r.height+16)pop.classList.add('up')}},true);
document.addEventListener('click',e=>{for(const m of menus())if(!m.contains(e.target)||e.target.closest('.menu-pop button[type=button]'))m.open=false},true);
document.addEventListener('keydown',e=>{if(e.key!=='Escape')return;for(const m of menus()){m.open=false;m.querySelector('summary')?.focus()}});
document.querySelector('[data-autosubmit]')?.addEventListener('change',e=>e.target.form.requestSubmit());
document.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;
 if(b.dataset.copy)copy(b.dataset.copy,b);
 else if(b.dataset.copyFrom){const f=$(b.dataset.copyFrom);copy(f.value,b)}
 else if(b.dataset.add){opener=b;current=b.dataset.add;$('add-title').textContent=b.dataset.name;$('device-link').value=b.dataset.url;$('device-qr').src='/dashboard/t/'+current+'/qr.svg';
  const granted=new Set((b.dataset.agents||'').split(' ').filter(Boolean));dialog.querySelectorAll('[data-grant]').forEach(i=>i.checked=granted.has(i.value));if($('grant-status'))$('grant-status').textContent='';
  $('person-result').hidden=true;dialog.querySelectorAll('[data-status]').forEach(s=>s.textContent='');$('tab-device').checked=true;dialog.showModal()}
 else if(b.id==='agent-add')join(b);
 else if(b.dataset.delete){opener=back(b);const d=$('delete-dialog');$('delete-title').textContent='Delete “'+b.dataset.name+'”?';$('delete-confirm-id').value=b.dataset.delete;$('delete-form').action='/dashboard/t/'+b.dataset.delete+'/delete';$('delete-resident').hidden=!b.dataset.resident;d.showModal()}
 else if(b.dataset.subdomain){opener=back(b);current=b.dataset.subdomain;const d=$('subdomain-dialog');$('sub-dialog-title').textContent=b.dataset.name;const inp=$('sub-input'),clr=$('sub-clear'),re=$('sub-reassign'),st=$('sub-status'),prev=$('sub-preview');if(st)st.textContent='';if(re)re.hidden=true;if(inp){inp.value=b.dataset.currentSub||'';if(prev)prev.textContent='https://'+(inp.value||'<name>')+'.${escape(pageDomain)}/'}if(clr)clr.hidden=!b.dataset.currentSub;d.showModal()}
 else if(b.hasAttribute('data-close'))b.closest('dialog').close()});
$('subdomain-dialog')?.addEventListener('click',e=>{if(e.target===e.currentTarget)e.currentTarget.close()});
$('sub-input')?.addEventListener('input',e=>{const v=e.target.value.trim().toLowerCase(),p=$('sub-preview'),re=$('sub-reassign');if(p)p.textContent='https://'+(v||'<name>')+'.${escape(pageDomain)}/';if(re)re.hidden=true});
const saveSub=async(val,opts={})=>{const st=$('sub-status'),re=$('sub-reassign');if(st)st.textContent='Saving…';if(re)re.hidden=true;
 try{const r=await fetch('/dashboard/t/'+current+'/subdomain',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({subdomain:val,...opts}),credentials:'same-origin'});
  const data=await r.json().catch(()=>({}));
  if(!r.ok){if(r.status===409&&data.error?.owned_by_account&&re){re.hidden=false;re.textContent='Move / swap from '+data.error.existing_tendril_id}throw Error(data.error?.message||'Could not update subdomain.')}
  location.href='/dashboard?subdomain_saved=1'}
 catch(err){if(st)st.textContent=err.message}};
$('subdomain-form')?.addEventListener('submit',e=>{e.preventDefault();const v=$('sub-input')?.value.trim().toLowerCase()||'';saveSub(v||null)});
$('sub-reassign')?.addEventListener('click',()=>{const v=$('sub-input')?.value.trim().toLowerCase()||'';if(v)saveSub(v,{reassign:true,swap:true})});
$('sub-clear')?.addEventListener('click',()=>saveSub(null));
$('delete-dialog').addEventListener('click',e=>{if(e.target===e.currentTarget)e.currentTarget.close()});
$('delete-dialog').addEventListener('close',()=>opener&&opener.focus());
$('subdomain-dialog')?.addEventListener('close',()=>opener&&opener.focus());
dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()});
dialog.addEventListener('close',()=>opener&&opener.focus());
const syncRole=()=>{const role=$('person-role')?.value,email=$('person-email');if(!email)return;const isDisp=role==='display';email.disabled=isDisp;if(isDisp)email.value='';email.closest('.field').style.opacity=isDisp?'.5':''};
$('person-role')?.addEventListener('change',syncRole);syncRole();
const post=async(form,kind,body)=>{const status=form.querySelector('[data-status]'),btn=form.querySelector('[type=submit]');btn.disabled=true;status.textContent='Creating…';
 try{const r=await fetch('/dashboard/t/'+current+'/'+kind,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),credentials:'same-origin'});
  const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(data.error?.message||'Could not create it. Try again.');status.textContent='';return data}
 catch(err){status.textContent=err.message;return null}finally{btn.disabled=false}};
$('person-form').addEventListener('submit',async e=>{e.preventDefault();const f=e.target,v=id=>$(id).value.trim(),body={role:v('person-role'),label:v('person-label')||undefined,email:v('person-email')||undefined,expires_in:v('person-expiry')?Number(v('person-expiry')):undefined};
 const link=await post(f,'invite',body);if(!link)return;$('person-link').value=link.url;const qr=$('person-qr');qr.innerHTML=link.qr_svg?link.qr_svg+'<span>Scan to join</span>':'<span>Copy the link instead.</span>';
 const share=$('person-share');share.hidden=typeof navigator.share!=='function';share.onclick=()=>navigator.share({title:$('add-title').textContent,url:link.url}).catch(()=>{});$('person-result').hidden=false;$('person-email').value=$('person-label').value=''});
async function join(btn){const status=$('join-status');btn.disabled=true;status.textContent='Creating…';
 try{const r=await fetch('/dashboard/agents/join',{method:'POST',credentials:'same-origin'});const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(data.error?.message||'Could not create a join code. Try again.');
  status.textContent='';$('join-blurb').value=data.blurb;$('join-result').hidden=false;$('join-blurb').focus();$('join-blurb').select()}
 catch(err){status.textContent=err.message}finally{btn.disabled=false}}
const bulk=$('bulk-form');if(bulk){const boxes=()=>[...document.querySelectorAll('[data-select]')],count=()=>{const n=boxes().filter(b=>b.checked).length;$('bulk-count').textContent=n;$('bulk-submit').disabled=!n;const all=$('select-all');all.checked=n>0&&n===boxes().length;all.indeterminate=n>0&&n<boxes().length;bulk.classList.toggle('active',n>0);$('bulk-clear').hidden=!n;document.body.classList.toggle('has-selection',n>0);all.nextElementSibling&&(all.nextElementSibling.textContent=n?'Select all':'Select all shown')};
 document.addEventListener('change',e=>{if(e.target.id==='select-all'){for(const b of boxes())b.checked=e.target.checked}if(e.target.id==='select-all'||e.target.matches('[data-select]'))count()});count();
 $('bulk-clear').addEventListener('click',()=>{for(const b of boxes())b.checked=false;count()});
 bulk.addEventListener('submit',e=>{const n=boxes().filter(b=>b.checked).length,action=$('bulk-action').value;if(action==='delete'){if(!confirm('Delete '+n+' selected page'+(n===1?'':'s')+' from the host permanently? Devices keep their own data.')){e.preventDefault();return}$('bulk-confirm').value='delete'}})}
dialog.addEventListener('change',async e=>{const box=e.target.closest('[data-grant]');if(!box||!current)return;const status=$('grant-status'),want=box.checked;box.disabled=true;status.textContent='Saving…';
 try{const r=await fetch('/dashboard/t/'+current+'/agents',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent:box.value,granted:want}),credentials:'same-origin'});
  const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(data.error?.message||'Could not change access. Try again.');status.textContent=want?'Access granted.':'Access removed.';
  const opener=document.querySelector('[data-add="'+current+'"]'),set=new Set((opener?.dataset.agents||'').split(' ').filter(Boolean));want?set.add(box.value):set.delete(box.value);if(opener)opener.dataset.agents=[...set].join(' ')}
 catch(err){box.checked=!want;status.textContent=err.message}finally{box.disabled=false}});
})()</script>`;

  return { body, script, extraCss: DASHBOARD_CSS };
}

export function renderDashboardHtml(view: DashboardViewData): string {
  const { body, script, extraCss } = renderDashboardContent(view);
  return renderShell({
    title: "Dashboard",
    body,
    script,
    width: "wide",
    brand: brandMark(brandBase, "/?home=1"),
    extraCss,
  });
}

function escape(s: string): string { return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!); }
export async function dashboard(req: Request, env: Env, url: URL): Promise<Response> {
  const started = performance.now();
  const session = await serviceSession(req, env, true);
  const sessionMs = performance.now() - started;
  if (!session || !env.ACCOUNTS) return new Response(null, { status: 302, headers: { Location: `/auth?return_to=${encodeURIComponent(url.pathname)}` } });
  const db = env.ACCOUNTS;
  const [notices, broadcastFeed] = await Promise.all([
    db.prepare("SELECT kind, tendril_id, reason, created_at FROM account_notices WHERE account_id = ? ORDER BY created_at DESC LIMIT 50")
      .bind(session.accountId).all<{ kind: string; tendril_id: string | null; reason: string; created_at: number }>(),
    listActiveBroadcasts(env, { audiences: ["dashboard", "page_owners"] }),
  ]);
  const systemBroadcasts = broadcastFeed.broadcasts.length
    ? `<section class="card" aria-labelledby="system-broadcasts-title"><div class="card-head"><div><span class="eyebrow">Service</span><h2 id="system-broadcasts-title">System announcements</h2></div><span class="badge ${broadcastFeed.broadcasts.some(b => b.payload.severity === "critical" || b.payload.severity === "urgent") ? "danger" : "warn"}">${broadcastFeed.broadcasts.length}</span></div><ul class="list">${broadcastFeed.broadcasts.map(({ payload }) => {
        const badge = payload.severity === "critical" || payload.severity === "urgent" ? "danger" : payload.severity === "recommended" ? "warn" : "";
        return `<li class="list-item"><div class="list-item-main"><div class="list-item-title"><span class="badge ${badge}">${escape(payload.kind)} · ${escape(payload.severity)}</span> ${escape(payload.title)}</div><p class="list-item-sub">${escape(payload.summary)}${payload.docs_url ? ` · <a href="${escape(payload.docs_url)}" target="_blank" rel="noopener">Details</a>` : ""}</p>${payload.body ? `<p class="fine" style="margin-top:.35rem;white-space:pre-wrap">${escape(payload.body)}</p>` : ""}</div></li>`;
      }).join("")}</ul></section>`
    : "";
  const noticeList = notices.results.length
    ? `<section class="card"><div class="card-head"><div><h2>Notices</h2></div><span class="badge warn">${notices.results.length}</span></div><ul class="list">${notices.results.map(n => `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${escape(n.kind.replaceAll("_", " "))}${n.tendril_id ? ` <code>${escape(n.tendril_id)}</code>` : ""}</div><p class="list-item-sub">${escape(n.reason)} · ${escape(new Date(n.created_at).toISOString())}</p></div></li>`).join("")}</ul></section>`
    : "";
  const signOut = `<form class="inline-form" method="post" action="/auth/logout"><button class="secondary sm" type="submit">Sign out</button></form>`;
  if (session.suspendedAt) {
    if (req.method !== "GET" || url.pathname !== "/dashboard") return errorResponse(403, "suspended", "Account access is limited to notices and appeals");
    const held = await db.prepare("SELECT id FROM tendrils WHERE owner_account = ? AND state = 'held' ORDER BY created_at DESC")
      .bind(session.accountId).all<{ id: string }>();
    return servicePage("Account suspended", `<div class="stack"><section class="card danger"><div class="card-head"><div><span class="eyebrow">Account</span><h1>Your account is suspended</h1><p>Your pages are unavailable. You can review notices and submit an appeal.</p></div>${signOut}</div><div class="actions"><a class="button" href="/appeal/account">Appeal account suspension</a></div></section>
      <section class="card"><h2>Held pages</h2>${held.results.length ? `<ul class="list">${held.results.map(t => `<li class="list-item"><div class="list-item-main"><code>${escape(t.id)}</code></div><a class="button sm secondary" href="/appeal?tendril=${escape(t.id)}">Appeal hold</a></li>`).join("")}</ul>` : '<p class="empty">No held pages.</p>'}</section>${noticeList}</div>`);
  }
  const owned = async (id: string) => !!await db.prepare("SELECT 1 FROM tendrils WHERE id = ? AND owner_account = ?").bind(id, session.accountId).first();
  const pageFetch = (id: string, path: string, init: RequestInit = {}) => env.TENDRIL.get(env.TENDRIL.idFromName(id)).fetch(new Request(`https://tendril.internal/account/${path}`, {
    ...init, headers: { ...init.headers as Record<string, string>, "x-account-id": session.accountId },
  }));
  const qrMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/qr\.svg$/.exec(url.pathname);
  if (qrMatch && req.method === "GET") {
    if (!await owned(qrMatch[1])) return errorResponse(404, "not_found");
    const response = await pageFetch(qrMatch[1], "summary");
    if (!response.ok) return errorResponse(502, "unavailable", "Could not load the page link");
    // Another device has no page session yet: the first-open link skips that round trip.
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
    return new Response(null, { status: 303, headers: { Location: "/dashboard?deleted=1", "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/dashboard/pages/from-blueprint" && req.method === "POST") {
    try {
      if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin");
      await requireWritesOpen(env);
      const isJson = (req.headers.get("Content-Type") ?? "").startsWith("application/json");
      let blueprint: unknown, name: string | undefined, sourcePageId: string | undefined, visibility: "private" | "public-read" | "public-write" | undefined;
      if (isJson) {
        const body = JSON.parse(new TextDecoder().decode(await readBody(req, 512 * 1024)) || "{}") as Record<string, unknown>;
        blueprint = body.blueprint ?? body;
        if (typeof body.name === "string" && body.name.trim()) name = body.name.trim();
        if (typeof body.sourcePageId === "string" && body.sourcePageId.trim()) sourcePageId = body.sourcePageId.trim();
        if (typeof body.visibility === "string") visibility = body.visibility as typeof visibility;
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 512 * 1024)));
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
  // The dashboard form of `allocateFork` (owner-pages.ts): { name?, lifetime? } as JSON or a form.
  const forkMatch = /^\/dashboard\/t\/([a-z2-7]{12})\/fork$/.exec(url.pathname);
  if (forkMatch && req.method === "POST") {
    try {
      if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin");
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
  const sameOrigin = () => { if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin"); };
  const jsonBody = async () => {
    if (!(req.headers.get("Content-Type") ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "Expected JSON");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(await readBody(req, 4096)) || "{}"); }
    catch { throw new HttpError(400, "bad_json", "Request body is not valid JSON"); }
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    return body;
  };
  // Agents belong to the account. A join code adds one; grants are per page.
  if (url.pathname === "/dashboard/recovery" && req.method === "GET") {
    const [homes, listing] = await Promise.all([
      getAccountHomes(env, session.accountId).catch(() => ({ account: null, orgs: [] })),
      listAccountPages(env, session.accountId, { state: "active", sort: "last_active", limit: 200 }).catch(() => ({ pages: [], total: 0, next_cursor: null })),
    ]);
    const reason = url.searchParams.get("reason") ?? "";
    const reasonMessages: Record<string, string> = {
      archived: "Your Personal Home Tendril is currently archived. Restore it from your page list, switch to another active page, or provision a fresh Home below.",
      held: "Your Personal Home Tendril is currently held. You can appeal the hold, point your account at another page, or provision a fresh Home below.",
      unavailable: "Your Personal Home Tendril could not be reached right now (it may have been deleted or become unavailable). Point your account at another page or provision a fresh Home below.",
      locked: "Your browser is waiting for admission to your Home Tendril. If you removed Cloud Steward and no longer have an admitted device or passkey, you can provision a fresh Home Tendril below.",
      boot: "Your Home Tendril failed to load in this browser. Try reloading it, or recover/replace your Home Tendril below.",
    };
    const reasonBanner = reasonMessages[reason]
      ? `<p class="notice warn">${icon("shield")}<span>${escape(reasonMessages[reason])}</span></p>`
      : "";
    const options = listing.pages.map(p => `<option value="${escape(p.id)}"${p.id === homes.account?.id ? " selected" : ""}>${escape(p.name ?? p.id)} (${escape(p.id)})</option>`).join("");
    const current = homes.account
      ? `<p class="notice">${icon("sparkles")}<span>Current Personal Home: <a href="${escape(homes.account.bare_url)}"><strong>${escape(homes.account.name || homes.account.id)}</strong></a> (<code>${escape(homes.account.id)}</code>)</span></p>`
      : `<p class="notice warn">${icon("shield")}<span>No Personal Home Tendril is currently set. Provision a fresh one below or point to an existing page.</span></p>`;
    const body = `${accountNav("pages")}<section class="card stack-sm" aria-labelledby="recovery-title">
      <div><span class="eyebrow">${icon("shield")} Home &amp; Account Recovery</span><h1 id="recovery-title">Recover or replace your Home Tendril</h1><p class="muted">If you deleted your Home Tendril or removed Cloud Steward and lost access to your devices and passkeys, you can provision a fresh Home Tendril or point your account to another page here.</p></div>
      ${reasonBanner}
      ${current}
      <form method="post" action="/dashboard/home/provision" class="stack-sm">
        <h3>Provision a fresh Personal Home Tendril</h3>
        <label class="check-item"><input type="radio" name="mode" value="stay" checked><span class="check-copy"><span class="check-title">Keep Cloud Steward on board (Recommended)</span><span class="check-desc">Admits your signed-in browsers automatically over HTTP, and Home unlocks your linked pages.</span></span></label>
        <label class="check-item"><input type="radio" name="mode" value="exit-after-first"><span class="check-copy"><span class="check-title">Admit this device, then remove Cloud Steward (Peer-only E2EE)</span><span class="check-desc">Cloud Steward admits your first browser, then you remove it and rotate keys in your browser.</span></span></label>
        <div class="actions tight"><button class="sm" type="submit">${icon("sparkles")} Provision fresh Home Tendril</button></div>
      </form>
      ${listing.pages.length ? `<form method="post" action="/dashboard/home" class="stack-sm" style="margin-top:.5rem">
        <h3>Or designate an existing page as Personal Home</h3>
        <input type="hidden" name="action" value="set">
        <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center"><select name="page_id">${options}</select><button class="secondary sm" type="submit">Set as Personal Home</button></div>
      </form>` : ""}
      ${homes.account ? `<form method="post" action="/dashboard/home" class="inline-form" style="margin-top:.25rem"><input type="hidden" name="action" value="clear"><button class="ghost sm" type="submit">Clear Personal Home pointer</button></form>` : ""}
    </section>
    <section class="card stack-sm">
      <h3>Account &amp; billing</h3>
      <div class="actions tight">
        <a class="button secondary sm" href="/dashboard/billing">Billing &amp; plan</a>
        <a class="button secondary sm" href="/dashboard/domains">Custom domains</a>
        <a class="button secondary sm" href="/oauth/connections">OAuth clients</a>
        <a class="button secondary sm" href="/dashboard/export">Download account data</a>
        <a class="button ghost sm" href="/dashboard?classic=1">Classic page list</a>
      </div>
    </section>`;
    return servicePage("Home recovery", body, "", 200, { brand: brandMark(brandBase, "/?home=1") });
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
      return new Response(null, { status: 303, headers: { Location: "/dashboard?home_saved=1", "Cache-Control": "no-store" } });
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
      if (isJson) {
        const body = await jsonBody();
        if (typeof body.name === "string" && body.name.trim()) name = body.name.trim();
        if (typeof body.org === "string" && body.org.trim()) org = body.org.trim();
        if (body.mode === "exit-after-first") mode = "exit-after-first";
      } else {
        const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
        const rawName = form.get("name")?.trim();
        if (rawName) name = rawName;
        org = form.get("org")?.trim() || null;
        if (form.get("mode") === "exit-after-first") mode = "exit-after-first";
      }
      const created = await provisionHomeWithSteward(env, { accountId: session.accountId, name, org, mode });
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
      return new Response(null, { status: 303, headers: { Location: "/dashboard?agent_revoked=1#agents", "Cache-Control": "no-store" } });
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
      return new Response(null, { status: 303, headers: { Location: "/dashboard?subdomain_saved=1", "Cache-Control": "no-store" } });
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
      if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin");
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
  if (req.method === "GET") {
    // When the signed-in user already has a Personal Home Tendril, route them straight to it as
    // their E2EE Dashboard — unless `?classic=1` (or an explicit classic filter/flash) is requested.
    const wantsClassic = url.searchParams.get("classic") === "1"
      || url.searchParams.has("q")
      || url.searchParams.has("state")
      || url.searchParams.has("aq")
      || url.searchParams.has("acursor")
      || url.searchParams.has("cursor")
      || url.searchParams.has("bulk")
      || url.searchParams.has("deleted")
      || url.searchParams.has("agent_revoked")
      || url.searchParams.has("subdomain_saved")
      || url.searchParams.has("home_saved");
    const initialHomes = await getAccountHomes(env, session.accountId).catch(() => ({ account: null, orgs: [] }));
    if (initialHomes.account && !wantsClassic) {
      const summaryRes = await pageFetch(initialHomes.account.id, "summary", { signal: AbortSignal.timeout(2500) }).catch(() => null);
      const summary = summaryRes?.ok ? await summaryRes.json() as DashboardPageSummary & { lifecycle?: string } : null;
      let dest: string;
      if (!summary) dest = "/dashboard/recovery?reason=unavailable";
      else if (summary.held) dest = "/dashboard/recovery?reason=held";
      else if (summary.lifecycle === "archived" || summary.lifecycle === "host_data_deleted") dest = "/dashboard/recovery?reason=archived";
      else dest = summary.open_url || initialHomes.account.bare_url;
      return new Response(null, { status: 302, headers: { Location: dest, "Cache-Control": "private, no-store", Vary: "Cookie" } });
    }
    let query: PageListQuery;
    try { query = parseListQuery(url); } catch { query = { state: "all", sort: "last_active", limit: PAGE_LIST_DEFAULT }; }
    // Default view: active pages as cards, then a collapsible "Archived (N)" row list with its
    // own search (aq), size (asize) and cursor (acursor). A lifecycle filter shows one of them.
    const mode = query.state ?? "all";
    const sizeParam = Number(url.searchParams.get(mode === "archived" || mode === "host_data_deleted" ? "limit" : "asize"));
    const archivedSize = [25, 50, 100].includes(sizeParam) ? sizeParam : 50;
    const safeList = (q: PageListQuery) => listAccountPages(env, session.accountId, q).catch(() => listAccountPages(env, session.accountId, { ...q, cursor: null }));
    const archivedQuery: PageListQuery | null = mode === "all"
      ? { search: url.searchParams.get("aq") ?? query.search ?? null, state: "archived", sort: query.sort, cursor: url.searchParams.get("acursor"), limit: archivedSize }
      : mode === "archived" || mode === "host_data_deleted" ? { ...query, limit: archivedSize } : null;
    const [listing, archivedListing, usage, shared] = await Promise.all([
      archivedQuery && mode !== "all" ? Promise.resolve(null) : safeList(mode === "all" ? { ...query, state: "active" } : query),
      archivedQuery ? safeList(archivedQuery) : Promise.resolve(null),
      lifecycleUsage(env, session.accountId),
      listSharedPages(env, session.accountId).catch(() => []),
    ]);
    const pinnedArchived = mode === "pinned" ? (listing?.pages ?? []).filter(p => p.lifecycle === "archived" || p.lifecycle === "host_data_deleted") : [];
    const archived = archivedListing && archivedQuery ? {
      pages: archivedListing.pages, total: archivedListing.total, nextCursor: archivedListing.next_cursor, search: archivedQuery.search ?? null,
      cursor: archivedQuery.cursor ?? null, size: archivedSize, mode: mode === "all" ? "section" as const : "only" as const,
      open: mode !== "all" || url.searchParams.has("aq") || url.searchParams.has("acursor") || url.searchParams.has("asize") || (listing?.total ?? 0) === 0,
    } : pinnedArchived.length ? { pages: pinnedArchived, total: pinnedArchived.length, nextCursor: null, search: null, cursor: null, size: archivedSize, mode: "only" as const, open: true } : null;
    const tendrils = { results: (listing?.pages ?? []).filter(p => p.lifecycle !== "archived" && p.lifecycle !== "host_data_deleted") };
    const [agents, grants, limits, ent, subCount, linkedRows, homes, verifiedOrgs] = await Promise.all([
      listAccountAgents(env, session.accountId),
      accountGrants(env, session.accountId),
      accountLimits(env, session.accountId),
      getAccountEntitlements(env, session.accountId).catch(() => null),
      db.prepare("SELECT COUNT(*) AS n FROM page_subdomains WHERE account_id = ?").bind(session.accountId).first<{ n: number }>().catch(() => null),
      db.prepare("SELECT DISTINCT provider FROM identities WHERE account_id = ?").bind(session.accountId).all<{ provider: string }>().catch(() => null),
      getAccountHomes(env, session.accountId).catch(() => ({ account: null, orgs: [] })),
      listVerifiedOrgs(env, session.accountId).catch(() => []),
    ]);
    const dbMs = performance.now() - started - sessionMs;
    // Only this view's pages are asked for details; archived tombstones need none.
    const summaries = await Promise.all(tendrils.results.map(async t => {
      if (t.lifecycle === "archived" || t.lifecycle === "host_data_deleted") return null;
      try {
        const response = await pageFetch(t.id, "summary", { signal: AbortSignal.timeout(3000) });
        if (response.ok) return await response.json() as DashboardPageSummary;
      } catch { /* An unavailable page must not prevent account navigation. */ }
      return null;
    }));
    const planName = ent ? planSpec(ent.plan).name : "Free";
    const { body, script, extraCss } = renderDashboardContent({
      origin: publicBase(env),
      pageBaseDomain: env.PAGE_BASE_DOMAIN || "tendriller.dev",
      who: session.email ?? session.accountId,
      email: session.email,
      planName,
      planId: ent?.plan ?? "free",
      unlimitedHost: Boolean(ent?.unlimitedHost),
      inGracePeriod: Boolean(ent?.inGracePeriod),
      subdomainAllowed: Boolean(ent && subdomainPlanAllowed(ent)),
      subdomainUsed: subCount?.n ?? 0,
      subdomainLimit: ent ? (ent.unlimitedHost ? null : ent.quotas.customSubdomains) : 0,
      limits: {
        activePages: limits.activePages,
        residents: limits.residents,
        agents: ent?.quotas.agents ?? null,
      },
      usage,
      homes,
      verifiedOrgs,
      homeSaved: url.searchParams.get("home_saved") === "1",
      shared,
      pageQuery: query,
      list: listing ? { query, total: listing.total, nextCursor: listing.next_cursor } : null,
      archived,
      flash: {
        bulk: url.searchParams.get("bulk"), ok: Number(url.searchParams.get("ok") ?? 0), failed: Number(url.searchParams.get("failed") ?? 0),
        why: url.searchParams.get("why"), settingsSaved: url.searchParams.get("settings_saved") === "1",
      },
      mcpUsage: ent ? { calls: ent.usage.mcpCalls, cap: ent.quotas.mcpCallsPerMonth } : null,
      tendrils: tendrils.results,
      summaries,
      agents,
      grants,
      systemBroadcastsHtml: systemBroadcasts,
      noticeListHtml: noticeList,
      agentRevoked: url.searchParams.get("agent_revoked") === "1",
      deleted: url.searchParams.get("deleted") === "1",
      subdomainSaved: url.searchParams.get("subdomain_saved") === "1",
      linkedProviders: linkedRows?.results.map(r => r.provider) ?? [],
    });
    const response = servicePage("Dashboard", body, script, 200, {
      wide: true,
      remoteImages: true,
      brand: brandMark(brandBase, "/?home=1"),
      extraCss,
    });
    response.headers.set("Server-Timing", `session;dur=${sessionMs.toFixed(1)}, account-db;dur=${dbMs.toFixed(1)}, page-summaries;dur=${(performance.now() - started - sessionMs - dbMs).toFixed(1)}, total;dur=${(performance.now() - started).toFixed(1)}`);
    return response;
  }
  if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) return errorResponse(403, "bad_origin", "Invalid dashboard origin");
  return errorResponse(404, "not_found");
}
