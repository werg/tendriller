import { accessSetupUrl } from './access';
import { ACTIVE_PAGE_LIMIT, RESIDENT_LIMIT } from "../limits";
import { accountLimits } from "../service-state";
import type { Env } from "../env";
import { errorResponse } from "../http";
import { PAGE_KEY_RE, sha256Hex, TENDRIL_ID_RE } from "../ids";
import { pageOriginForHost, pageOriginForLabel } from "../urls";
import { isAllowedPageHost } from "../hostnames";
import { serviceSession, type AccountSession } from "./auth";
import { MEMBERSHIP_DAYS } from "../groups/org-groups";
import { LOGIN_PROVIDERS } from "./providers";
import { authFormAction, configuredAuthProviders, pageSessionCookieHeader, readLastProvider, renderAuthControls } from "./local-auth";
import { renderShell, servicePage } from "./ui";
import { copyAttrs, renderCopyText, SITE_COPY } from "../site-copy";

const randomToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function stub(env: Env, id: string): DurableObjectStub { return env.TENDRIL.get(env.TENDRIL.idFromName(id)); }
function claimRequest(id: string, key: string, path: string, init: RequestInit = {}, bare = false): Request {
  const headers = new Headers(init.headers);
  if (bare) headers.set("x-tendril-bare", "1");
  else headers.set("x-tendril-key", key);
  return new Request(`https://tendril.internal/claim/${path}`, { ...init, headers });
}
function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}
function html(body: string, status = 200, script = "", env?: Env, customOrigin?: string | null): Response {
  const response = servicePage("Open page", body, script, status, env ? { formAction: authFormAction(env, customOrigin) } : undefined);
  return response;
}

export function renderQuotaLimitBody(explanation: string, editable = false): string {
  const q = SITE_COPY.auth.pageQuota;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  return `<section class="card stack-sm"><span class="eyebrow"${c("auth.pageQuota.eyebrow", q.eyebrow)}>${renderCopyText(q.eyebrow)}</span><h1${c("auth.pageQuota.title", q.title)}>${renderCopyText(q.title)}</h1><p>${explanation} <span${c("auth.pageQuota.localSafe", q.localSafe)}>${renderCopyText(q.localSafe)}</span></p><p class="muted"${c("auth.pageQuota.hint", q.hint)}>${renderCopyText(q.hint)}</p><div class="actions"><a class="button" href="/dashboard">Manage pages</a><a class="button secondary" href="/dashboard/billing">Upgrade plan</a><a class="button ghost" href="/self-host">Self-host on Cloudflare</a></div></section>`;
}

export function renderQuotaLimitHtml(explanation: string, editable = false): string {
  return renderShell({ title: "Open page", body: renderQuotaLimitBody(explanation, editable) });
}

export function renderMissingPageBody(id: string, editable = false): string {
  const m = SITE_COPY.auth.pageMissing;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  return `<section class="card stack-sm">`
    + `<span class="eyebrow"${c("auth.pageMissing.eyebrow", m.eyebrow)}>${renderCopyText(m.eyebrow)}</span>`
    + `<h1${c("auth.pageMissing.title", m.title)}>${renderCopyText(m.title)}</h1>`
    + `<p class="lead"${c("auth.pageMissing.lead", m.lead)}>${renderCopyText(m.lead, { id })}</p>`
    + `<p${c("auth.pageMissing.localSafe", m.localSafe)}>${renderCopyText(m.localSafe)}</p>`
    + `<div class="actions">`
    + `<a class="button" href="/dashboard">Open my Home</a>`
    + `<a class="button ghost" href="/changelog.md">Platform changelog</a>`
    + `</div></section>`;
}

export function renderMissingPageHtml(id: string, editable = false): string {
  return renderShell({ title: "Open page", body: renderMissingPageBody(id, editable) });
}

export function renderPageAuthPromptBody(options: {
  role: "owner" | "guest";
  expected: string | null;
  controlsHtml: string;
  editable?: boolean;
}): string {
  const editable = Boolean(options.editable);
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const isGuest = options.role === "guest";
  const copy = isGuest ? SITE_COPY.auth.pageGuest : SITE_COPY.auth.pageOwner;
  const prefix = isGuest ? "auth.pageGuest" : "auth.pageOwner";
  const expectedLine = options.expected
    ? `${isGuest ? "Invited email" : "Intended owner"}: ${escape(options.expected)}`
    : `<span${c("auth.pageGuest.privateNote", SITE_COPY.auth.pageGuest.privateNote)}>${renderCopyText(SITE_COPY.auth.pageGuest.privateNote)}</span>`;
  return `<section class="card"><span class="eyebrow"${c(`${prefix}.eyebrow`, copy.eyebrow)}>${renderCopyText(copy.eyebrow)}</span><h1${c(`${prefix}.title`, copy.title)}>${renderCopyText(copy.title)}</h1><p class="lead"${c(`${prefix}.lead`, copy.lead)}>${renderCopyText(copy.lead)}</p><p class="muted">${expectedLine}</p>${options.controlsHtml}</section><p class="muted" style="margin-top:1rem;font-size:.86rem"><span${c("auth.pageOwner.privacyNote", SITE_COPY.auth.pageOwner.privacyNote)}>${renderCopyText(SITE_COPY.auth.pageOwner.privacyNote)}</span> By continuing, you agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>.</p>`;
}

export function renderPageAuthPromptHtml(options: {
  role: "owner" | "guest";
  expected: string | null;
  returnTo?: string;
  editable?: boolean;
}): string {
  const back = encodeURIComponent(options.returnTo ?? "/dashboard");
  const controlsHtml = `<div class="actions"><a class="button lg" href="/auth/github?return_to=${back}">Continue with GitHub</a><a class="button secondary lg" href="/auth/google?return_to=${back}">Continue with Google</a></div>`;
  return renderShell({
    title: "Open page",
    body: renderPageAuthPromptBody({
      role: options.role,
      expected: options.expected,
      controlsHtml,
      editable: options.editable,
    }),
  });
}

/** A browser claim must explain a capacity stop, rather than displaying an API error as a sign-in failure. */
async function claimFailure(req: Request, env: Env, response: Response, accountId?: string | null, returnTo?: string): Promise<Response> {
  if (!req.headers.get('Accept')?.includes('text/html')) return response;
  if (response.status === 403 && accountId && returnTo) {
    const refused = await response.clone().json().catch(() => null) as { error?: { code?: string } } | null;
    // A page prepared for an address, and a sign-in (Namlu) that has none: say what would work.
    if (refused?.error?.code === 'wrong_owner' && !(await verifiedIdentities(env, accountId)).some(identity => identity.emails.length)) {
      const back = encodeURIComponent(returnTo);
      const links = (['github', 'google'] as const).filter(id => configuredAuthProviders(env)[id])
        .map(id => `<a class="button" href="/auth/link/${id}?return_to=${back}">Link ${LOGIN_PROVIDERS[id].label}</a>`).join('');
      return html(`<section class="card"><span class="eyebrow">Access</span><h1>This page was prepared for an email address</h1><p class="lead">Your account has no email address. ${links ? 'Link a sign-in that has the invited address to claim the page.' : 'Ask whoever prepared it for an invitation link.'}</p><div class="actions">${links}<a class="button secondary" href="/dashboard">Go to My Home</a></div></section>`, 403);
    }
  }
  if (![413, 429].includes(response.status)) return response;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: string; limit?: number; message?: string; quota?: string; plan?: string } } | null;
  if (body?.error?.code !== 'quota' && body?.error?.code !== 'quota_exceeded') return response;
  const limit = body.error.limit;
  const limits = await accountLimits(env, accountId);
  const residentCap = limits.residents ?? RESIDENT_LIMIT;
  const pageCap = limits.activePages ?? ACTIVE_PAGE_LIMIT;
  const isResident = body.error.quota === 'residents' || (response.status === 429 && (body.error.message?.toLowerCase().includes('resident') || limit === residentCap));
  const explanation = isResident
    ? `Your account can keep up to ${limit ?? residentCap} resident pages on its current plan.`
    : response.status === 429 ? `Your account can keep up to ${limit ?? pageCap} active pages on its current plan.`
    : response.status === 413 ? 'Your account has reached its published asset storage allowance.' : 'Your account has reached its page allowance.';
  return html(renderQuotaLimitBody(explanation), response.status);
}

function resolvedPageBase(env: Env, id: string, key: string, verifiedHost?: string | null, bare = false): string {
  const origin = verifiedHost ? pageOriginForHost(env, verifiedHost) : pageOriginForLabel(env, id);
  return bare ? `${origin}/` : `${origin}/s/${key}/`;
}

async function resolveVerifiedPageHost(env: Env, rawHost: string | null | undefined, id: string): Promise<string | null> {
  return isAllowedPageHost(env, rawHost, id);
}

async function issuePageCode(env: Env, id: string, key: string, { accountId, browserId }: Pick<AccountSession, "accountId" | "browserId">, role: "owner" | "guest" = "owner", customHost?: string | null, bare = false): Promise<Response> {
  const code = randomToken();
  const keyHash = bare ? "bare" : await sha256Hex(key);
  await env.ACCOUNTS!.prepare("INSERT INTO page_codes (hash, tendril_id, account_id, role, key_hash, expires_at, browser_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(code), id, accountId, role, keyHash, Date.now() + 60_000, browserId).run();
  const baseUrl = resolvedPageBase(env, id, key, customHost, bare);
  return redirect(`${baseUrl}_tendril/auth/session?code=${encodeURIComponent(code)}`);
}

async function verifiedIdentities(env: Env, accountId: string): Promise<{ provider: string; login: string; emails: string[] }[]> {
  const rows = await env.ACCOUNTS.prepare(`SELECT i.provider, i.login, e.email FROM identities i
    LEFT JOIN identity_emails e ON e.provider = i.provider AND e.subject = i.subject WHERE i.account_id = ?`)
    .bind(accountId).all<{ provider: string; login: string; email: string | null }>();
  const grouped = new Map<string, { provider: string; login: string; emails: string[] }>();
  for (const row of rows.results) {
    const item = grouped.get(row.provider) ?? { provider: row.provider, login: row.login, emails: [] };
    if (row.email) item.emails.push(row.email);
    grouped.set(row.provider, item);
  }
  return [...grouped.values()];
}

function missingPageTransition(req: Request, id: string): Response | null {
  if (!req.headers.get("Accept")?.includes("text/html")) return null;
  return html(renderMissingPageBody(id), 404);
}

/**
 * Page sign-in. `silent=1` is the open-read page's first-visit check (router): it never prompts.
 * A browser signed in to an account with access gets its page session as usual; any other outcome
 * (no service session, no access, a missing page) returns to the page marked as checked.
 */
export async function routePageAuth(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.searchParams.get("silent") !== "1" || req.method !== "GET") return routePageAuthStep(req, env, url);
  const id = url.searchParams.get("tendril") ?? "", key = url.searchParams.get("key") ?? "", bare = url.searchParams.get("bare") === "1";
  if (!TENDRIL_ID_RE.test(id) || (!bare && !PAGE_KEY_RE.test(key))) return errorResponse(400, "bad_request", "Invalid page link");
  const answered = env.ACCOUNTS && await serviceSession(req, env) ? await routePageAuthStep(req, env, url) : null;
  if (answered && (answered.status === 302 || answered.status === 303) && /\/_tendril\/auth\/session\?code=/.test(answered.headers.get("Location") ?? "")) return answered;
  await answered?.body?.cancel();
  const verifiedHost = await resolveVerifiedPageHost(env, url.searchParams.get("host"), id);
  return redirect(`${resolvedPageBase(env, id, key, verifiedHost, bare)}_tendril/auth/anonymous`);
}

async function routePageAuthStep(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.ACCOUNTS) return errorResponse(503, "unavailable", "Accounts database is not configured");
  const id = url.searchParams.get("tendril") ?? "";
  const bare = url.searchParams.get("bare") === "1";
  const key = url.searchParams.get("key") ?? "";
  if (!TENDRIL_ID_RE.test(id) || (!bare && !PAGE_KEY_RE.test(key))) return errorResponse(400, "bad_request", "Invalid page link");

  // The page object, the service session, the page's owner row and a custom host are independent
  // reads: one parallel round instead of four sequential ones on every page sign-in.
  // (`serviceSession` already excludes accounts being deleted.)
  const ownerRow = () => env.ACCOUNTS!.prepare("SELECT owner_account, owner_team_id FROM tendrils WHERE id = ?").bind(id)
    .first<{ owner_account: string | null; owner_team_id: string | null }>();
  const [verifiedHost, infoRes, session, owner] = await Promise.all([
    resolveVerifiedPageHost(env, url.searchParams.get("host"), id),
    stub(env, id).fetch(bare ? claimRequest(id, "", "bare-info", {}, true) : claimRequest(id, key, "info")),
    serviceSession(req, env),
    ownerRow(),
  ]);
  const customOrigin = verifiedHost ? pageOriginForHost(env, verifiedHost) : null;

  // Resume an interrupted first sign-in when the person opens another agent link.
  if (infoRes.ok && session?.accessMode === null && req.method === 'GET' && url.searchParams.get('silent') !== '1' &&
      req.headers.get('Sec-Fetch-Mode') === 'navigate' && req.headers.get('Sec-Fetch-Dest') === 'document') {
    await infoRes.body?.cancel();
    return redirect(accessSetupUrl(url.pathname + url.search));
  }

  if (bare) {
    if (!infoRes.ok) {
      if (infoRes.status === 404) {
        const transition = missingPageTransition(req, id);
        if (transition) {
          await infoRes.body?.cancel();
          return transition;
        }
      }
      return infoRes;
    }
    const info = await infoRes.json() as { claimed: boolean; open_readers?: boolean };
    if (!info.claimed) {
      return html("<section class=\"card\"><h1>Page not yet claimed</h1><p class=\"lead\">Open this page using its full setup link to claim it first.</p></section>", 403);
    }
    const returnTo = `/auth/page?tendril=${id}&bare=1${verifiedHost ? `&host=${encodeURIComponent(verifiedHost)}` : ""}`;
    if (!session) {
      if (req.method !== "GET") return errorResponse(401, "unauthorized", "Sign in first");
      const last = readLastProvider(req, env);
      if (last && configuredAuthProviders(env)[last] && url.searchParams.get("choose") !== "1") {
        return new Response(null, { status: 302, headers: {
          Location: `/auth/${last}?return_to=${encodeURIComponent(returnTo)}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        } });
      }
      return html(
        renderPageAuthPromptBody({
          role: "owner",
          expected: null,
          controlsHtml: renderAuthControls(env, returnTo),
        }),
        200,
        "",
        env,
        customOrigin,
      );
    }
    if (!owner) return missingPageTransition(req, id) ?? errorResponse(404, "not_found", "No such tendril");
    if (owner.owner_team_id) {
      const teamClaim = await stub(env, id).fetch(claimRequest(id, "", "team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: session.accountId }),
      }, true));
      if (teamClaim.ok) {
        const claimData = await teamClaim.json().catch(() => ({})) as { page_role?: string };
        const role = claimData.page_role === "owner" ? "owner" : "guest";
        return issuePageCode(env, id, "", session, role, verifiedHost, true);
      }
      await teamClaim.body?.cancel();
      if (info.open_readers) return issuePageCode(env, id, "", session, "guest", verifiedHost, true);
    } else if (owner.owner_account === session.accountId) {
      return issuePageCode(env, id, "", session, "owner", verifiedHost, true);
    } else if (owner.owner_account) {
      const orgClaim = await stub(env, id).fetch(claimRequest(id, "", "org", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: session.accountId }),
      }, true));
      if (orgClaim.ok) {
        await orgClaim.body?.cancel();
        return issuePageCode(env, id, "", session, "guest", verifiedHost, true);
      }
      const refused = await orgClaim.json().catch(() => null) as { error?: { code?: string; reason?: string; group?: string; group_name?: string } } | null;
      if (refused?.error?.code === "org_membership_ended") return endedMembershipPage(refused.error, returnTo);
      if (refused?.error?.code === "account_removed") return removedPage();
      if (info.open_readers) return issuePageCode(env, id, "", session, "guest", verifiedHost, true);
    } else if (info.open_readers) {
      return issuePageCode(env, id, "", session, "guest", verifiedHost, true);
    }
    const signedInAs = session.email ? `You are signed in as <code>${escape(session.email)}</code>.` : "You are signed into a different account.";
    return html(`<section class="card"><span class="eyebrow">Access</span><h1>This page belongs to another account</h1><p class="lead">${signedInAs} Sign out to switch accounts, or return to your Home.</p><div class="actions"><form class="inline-form" method="post" action="/auth/logout"><input type="hidden" name="return_to" value="${escape(`${returnTo}&choose=1`)}"><button class="secondary" type="submit">Sign out &amp; switch account</button></form><a class="button" href="/dashboard">Go to My Home</a></div></section>`, 403);
  }

  if (!infoRes.ok) {
    if (infoRes.status === 404) {
      const transition = missingPageTransition(req, id);
      if (transition) {
        await infoRes.body?.cancel();
        return transition;
      }
    }
    return infoRes;
  }
  const info = await infoRes.json() as { claimed: boolean; expected: string | null; role: string };
  if (info.role !== "owner" && info.role !== "guest") return errorResponse(403, "forbidden", "This link cannot be opened");
  const customHost = verifiedHost;
  const returnTo = `/auth/page?tendril=${id}&key=${key}${customHost ? `&host=${encodeURIComponent(customHost)}` : ""}`;
  if (!session) {
    if (req.method !== "GET") return errorResponse(401, "unauthorized", "Sign in first");
    // This browser signed in with a provider before: continue with it at once (it returns
    // immediately for someone still signed in there). `?choose=1` keeps the full choice.
    const last = readLastProvider(req, env);
    if (last && configuredAuthProviders(env)[last] && url.searchParams.get("choose") !== "1") {
      return new Response(null, { status: 302, headers: {
        Location: `/auth/${last}?return_to=${encodeURIComponent(returnTo)}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      } });
    }
    return html(
      renderPageAuthPromptBody({
        role: info.role,
        expected: info.expected,
        controlsHtml: renderAuthControls(env, returnTo, { expectedEmail: info.expected }),
      }),
      200,
      "",
      env,
      customOrigin,
    );
  }
  if (!owner) return missingPageTransition(req, id) ?? errorResponse(404, "not_found", "No such tendril");
  if (info.role === "owner" && owner.owner_team_id) {
    const teamClaim = await stub(env, id).fetch(claimRequest(id, key, "team", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: session.accountId }),
    }));
    if (teamClaim.ok) {
      const claimData = await teamClaim.json().catch(() => ({})) as { page_role?: string };
      const role = claimData.page_role === "owner" ? "owner" : "guest";
      return issuePageCode(env, id, key, session, role, customHost);
    }
    if (await refusedCode(teamClaim) === "account_removed") return removedPage();
    const signedInAs = session.email ? `You are signed in as <code>${escape(session.email)}</code>.` : "You are signed into a different account.";
    return html(`<section class="card"><span class="eyebrow">Access</span><h1>Team membership required</h1><p class="lead">${signedInAs} You are not an active member of this team.</p><div class="actions"><form class="inline-form" method="post" action="/auth/logout"><input type="hidden" name="return_to" value="${escape(`${returnTo}&choose=1`)}"><button class="secondary" type="submit">Sign out &amp; switch account</button></form><a class="button" href="/dashboard">Go to My Home</a></div></section>`, 403);
  }
  if (info.role === "owner" && owner.owner_account === session.accountId) return issuePageCode(env, id, key, session, "owner", customHost);
  if (info.role === "owner" && owner.owner_account) {
    const orgClaim = await stub(env, id).fetch(claimRequest(id, key, "org", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: session.accountId }),
    }));
    if (orgClaim.ok) {
      await orgClaim.body?.cancel();
      return issuePageCode(env, id, key, session, "guest", customHost);
    }
    const refused = await orgClaim.json().catch(() => null) as { error?: { code?: string; reason?: string; group?: string; group_name?: string } } | null;
    if (refused?.error?.code === "org_membership_ended") return endedMembershipPage(refused.error, returnTo);
    if (refused?.error?.code === "account_removed") return removedPage();
    const signedInAs = session.email ? `You are signed in as <code>${escape(session.email)}</code>.` : "You are signed into a different account.";
    return html(`<section class="card"><span class="eyebrow">Access</span><h1>This page belongs to another account</h1><p class="lead">${signedInAs} Sign out to switch accounts, or return to your dashboard.</p><div class="actions"><form class="inline-form" method="post" action="/auth/logout"><input type="hidden" name="return_to" value="${escape(`${returnTo}&choose=1`)}"><button class="secondary" type="submit">Sign out &amp; switch account</button></form><a class="button" href="/dashboard">Go to dashboard</a></div></section>`, 403);
  }
  if (info.role === "guest" && !owner.owner_account) return html(`<section class="card"><span class="eyebrow">Invitation</span><h1>Waiting for the owner to claim this page</h1><p class="lead">The page owner needs to open and claim this page before guests can join.</p><div class="actions"><a class="button secondary" href="/dashboard">Go to dashboard</a></div></section>`, 403);
  if (req.method !== "GET") return errorResponse(405, "method_not_allowed", "Use GET");
  if (info.role === "owner") {
    const identities = await verifiedIdentities(env, session.accountId);
    const claim = await stub(env, id).fetch(claimRequest(id, key, "owner", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: session.accountId, identities }),
    }));
    if (!claim.ok) return claimFailure(req, env, claim, session.accountId, returnTo);
    return issuePageCode(env, id, key, session, "owner", customHost);
  }
  const identities = await verifiedIdentities(env, session.accountId);
  const claim = await stub(env, id).fetch(claimRequest(id, key, "guest", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: session.accountId, identities }),
  }));
  if (!claim.ok) {
    if (claim.status === 403) {
      const err = await claim.clone().json().catch(() => null) as { error?: { code?: string } } | null;
      if (err?.error?.code === "wrong_guest_email") {
        return html(`<section class="card"><span class="eyebrow">Guest invitation</span><h1>This invitation is for another email address</h1><p class="lead">${info.expected ? `This link is restricted to <code>${escape(info.expected)}</code>.` : "Your signed-in account does not match the invited email address."} Sign in with a matching account to join.</p>${renderAuthControls(env, returnTo, { expectedEmail: info.expected, compact: true })}</section>`, 403, "", env, customOrigin);
      }
      if (err?.error?.code === "account_removed") return removedPage();
      if (err?.error?.code === "declined") {
        return html(`<section class="card"><span class="eyebrow">Guest invitation</span><h1>Invitation unavailable</h1><p class="lead">This invitation was revoked.</p></section>`, 403);
      }
    }
    return claim;
  }
  return issuePageCode(env, id, key, session, "guest", customHost);
}

const refusedCode = async (response: Response) => (await response.json().catch(() => null) as { error?: { code?: string } } | null)?.error?.code;
/** An administrator removed this person: only an administrator lets them in again. */
const removedPage = () => html(`<section class="card"><span class="eyebrow">Access</span><h1>You were removed from this page</h1><p class="lead">An administrator removed you. Ask them to let you back in; then open the page again.</p><div class="actions"><a class="button secondary" href="/dashboard">Go to My Home</a></div></section>`, 403);

/** An organization let this person in, and the membership ended: one that ran out is confirmed again by one sign-in. */
function endedMembershipPage(ended: { reason?: string; group?: string; group_name?: string }, returnTo: string): Response {
  const name = escape(ended.group_name ?? "the organization"), google = ended.group?.startsWith("google-domain:") === true, provider = google ? "Google" : "GitHub";
  const confirm = `${google ? "/auth/link/google?" : "/auth/link/github?org_sync=1&"}return_to=${encodeURIComponent(returnTo)}`;
  const left = ended.reason === "left";
  const said = left ? `${provider} says you are no longer a member of ${name}, which gave you access to this page.`
    : `You have access to this page as a member of ${name}. A sign-in with ${provider} confirms that for ${MEMBERSHIP_DAYS} days, and the last one is longer ago.`;
  return html(`<section class="card"><span class="eyebrow">Access</span><h1>${left ? `You are no longer in ${name}` : "Confirm your membership"}</h1><p class="lead">${said}${left ? " If you are a member again, sign in once more." : ""}</p><div class="actions"><a class="button${left ? " secondary" : ""}" href="${escape(confirm)}">Sign in with ${provider} again</a><a class="button secondary" href="/dashboard">Go to My Home</a></div></section>`, 403);
}

export async function redeemPageCode(env: Env, id: string, key: string, code: string, customHost?: string | null, bare = false): Promise<Response> {
  const redeemed = await redeemPageSession(env, id, key, code, customHost, bare);
  return redeemed instanceof Response ? redeemed : redirect(redeemed.target, redeemed.cookie);
}

/**
 * Redeem a single-use page sign-in code: the page session is created and its cookie returned
 * with the page base to show, or an error response. The router either redirects there
 * (`redeemPageCode`) or, for a top-level navigation, answers with the page document itself.
 */
export async function redeemPageSession(env: Env, id: string, key: string, code: string, customHost?: string | null, bare = false): Promise<Response | { target: string; cookie: string }> {
  if (!env.ACCOUNTS) return errorResponse(503, "unavailable", "Accounts database is not configured");
  const keyHash = bare ? "bare" : await sha256Hex(key);
  const row = await env.ACCOUNTS.prepare(`DELETE FROM page_codes WHERE hash = ? AND tendril_id = ? AND key_hash = ? AND expires_at > ?
    RETURNING account_id, role, browser_id`).bind(await sha256Hex(code), id, keyHash, Date.now())
    .first<{ account_id: string; role: string; browser_id: string | null }>();
  if (!row) return errorResponse(403, "invalid_code", "Page sign-in expired or already used");
  const token = randomToken();
  const res = await stub(env, id).fetch(claimRequest(id, key, "session", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account_id: row.account_id, role: row.role, hash: await sha256Hex(token), browser: row.browser_id }),
  }, bare));
  if (!res.ok) return res;
  return { target: resolvedPageBase(env, id, key, customHost, bare), cookie: pageSessionCookieHeader(token, env) };
}

// A page log invite: `/invite/<page>/<inviteId>`, its secret token in the fragment (`invite=<token>`)
const INVITE_PATH_RE = /^\/invite\/([a-z2-7]{12})\/([0-9a-f]{64})$/;
const INVITE_FRAGMENT_RE = /^invite=([0-9a-f]{64})$/;
const INVITE_ID_RE = /^[0-9a-f]{64}$/;

/**
 * On-log invites: `GET /invite/<page>/<invite>#invite=<id>.<secret>` is the only link an
 * administrator shares. The secret stays in the fragment; this page keeps it across sign-in
 * (sessionStorage), then presents it to `POST /api/invites/redeem`. The page object checks
 * the signed invite (binding, single use, caps) atomically and admits this account to its
 * page gate; the returned page sign-in URL carries the fragment on to the app, whose device
 * enrollment presents it again for the host-signed redemption attestation that online
 * members admit.
 */
export async function routeInvite(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.ACCOUNTS) return errorResponse(503, "unavailable", "Accounts database is not configured");
  if (url.pathname === "/api/invites/redeem") {
    if (req.method !== "POST") return errorResponse(405, "method_not_allowed", "Use POST");
    if (req.headers.get("Origin") !== url.origin) return errorResponse(403, "bad_origin", "Request must originate from this service");
    const session = await serviceSession(req, env);
    if (!session) return errorResponse(401, "unauthorized", "Sign in first");
    const body = await req.json().catch(() => null) as { tendril?: unknown; invite?: unknown; fragment?: unknown } | null;
    const id = typeof body?.tendril === "string" ? body.tendril : "";
    const inviteId = typeof body?.invite === "string" && INVITE_ID_RE.test(body.invite) ? body.invite : null;
    const match = typeof body?.fragment === "string" ? INVITE_FRAGMENT_RE.exec(body.fragment) : null;
    if (!TENDRIL_ID_RE.test(id) || !inviteId || !match) return errorResponse(400, "invite_link_invalid", "This invite link is incomplete; ask for a new one.");
    const res = await stub(env, id).fetch(new Request("https://tendril.internal/claim/invite", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: session.accountId, invite_id: inviteId, secret: match[1] }),
    }));
    if (!res.ok) return res;
    const { key, role } = await res.json() as { key: string; role: "owner" | "guest" };
    const code = randomToken();
    await env.ACCOUNTS.prepare("INSERT INTO page_codes (hash, tendril_id, account_id, role, key_hash, expires_at, browser_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await sha256Hex(code), id, session.accountId, role, await sha256Hex(key), Date.now() + 60_000, session.browserId).run();
    return new Response(JSON.stringify({ url: `${resolvedPageBase(env, id, key)}_tendril/auth/session?code=${encodeURIComponent(code)}` }),
      { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  const path = INVITE_PATH_RE.exec(url.pathname);
  if (!path) return errorResponse(404, "not_found", "Not found");
  if (req.method !== "GET") return errorResponse(405, "method_not_allowed", "Use GET");
  const [, id, inviteId] = path;
  const session = await serviceSession(req, env);
  const controls = session ? "" : renderAuthControls(env, url.pathname, { compact: true });
  const signedInNote = session?.email ? `<p class="fine">Signed in as <code>${escape(session.email)}</code>.</p>` : "";
  const switchActions = session ? `<div class="actions" id="invite-switch" hidden><form class="inline-form" method="post" action="/auth/logout"><input type="hidden" name="return_to" value="${escape(url.pathname)}"><button class="secondary sm" type="submit">Sign out &amp; switch account</button></form><a class="button ghost sm" href="/dashboard">Go to dashboard</a></div>` : "";
  const body = `<section class="card"><span class="eyebrow">Invitation</span><h1>Join a shared page</h1>
<p class="lead" id="invite-status" role="status">${session ? "Checking your invitation…" : "Sign in to accept this invitation. Use the account the invitation was sent to."}</p>${signedInNote}${controls}${switchActions}
<span hidden id="invite-context" data-tendril="${id}" data-invite="${inviteId}" data-signed-in="${session ? "1" : "0"}"></span></section>`;
  const script = `<script>(()=>{const c=document.getElementById('invite-context').dataset,s=document.getElementById('invite-status'),sw=document.getElementById('invite-switch'),k='tendril-invite:'+c.invite;
let f=location.hash.slice(1);const ok=v=>/^invite=[0-9a-f]{64}$/.test(v||'');
if(ok(f)){try{sessionStorage.setItem(k,f)}catch{}if(c.signedIn==='1')history.replaceState(null,'',location.pathname)}else{try{f=sessionStorage.getItem(k)||''}catch{f=''}}
if(!ok(f)){s.textContent='This invitation link is incomplete. Ask the person who invited you for a new link.';if(sw)sw.hidden=false;return}
if(c.signedIn!=='1')return;
const fail=m=>{s.textContent=m;if(sw)sw.hidden=false};
let n=0;const go=()=>{fetch('/api/invites/redeem',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({tendril:c.tendril,invite:c.invite,fragment:f})})
.then(r=>r.json().catch(()=>null).then(d=>{
if(r.ok&&d&&d.url){try{sessionStorage.removeItem(k)}catch{}location.replace(d.url+'#'+f);return}
const code=d&&d.error&&d.error.code;
const retryable=!d||r.status>=500||r.status===429||code==='invite_busy'||code==='invite_unknown';
if(retryable&&++n<=6){s.textContent=code==='invite_unknown'?'Waiting for this invitation to sync…':'Connection hiccup — retrying your invitation…';setTimeout(go,Math.min(5000,400*Math.pow(1.8,n-1)));return}
fail((d&&d.error&&d.error.message)||(r.status>=500||!d?'Could not reach the service. Reload to try again.':'This invitation cannot be used.'));
})).catch(()=>{if(++n<=6){s.textContent='Connection hiccup — retrying your invitation…';setTimeout(go,Math.min(5000,400*Math.pow(1.8,n-1)));return}fail('Could not reach the service. Reload to try again.')})};
go()})();</script>`;
  return html(body, 200, script, env);
}
