import { identityForReview } from './required-identity';
import { afterSignIn, safeReturn, type AccessMode } from "./access";
import { servicePage } from "./ui";
import { copyAttrs, escapeCopyHtml, renderCopyText, SITE_COPY } from "../site-copy";
import type { Env } from "../env";
import { errorResponse, json } from "../http";
import { safeEqual, sha256Hex } from "../ids";
import { publicBase } from "../urls";
import { validName } from "./names";
import { routeTestAccess, testAccountEnabled } from './test-access';
import { authFormAction, lastProviderCookieHeader, readSessionCookie, renderAuthControls, routeLocalAuth, sessionCookieHeader } from "./local-auth";
import { recordGoogleWorkspaceDomain, syncGitHubOrgGroups } from "../groups/org-groups";
import { handleOutboundCallback } from "../oauth-outbound/routes";

type Provider = "github" | "google";
export interface AccountSession { accessMode: AccessMode | null; accountId: string; email: string | null; createdAt: number; suspendedAt: number | null; deletingAt?: number | null }

const OAUTH_STATE_COOKIE = "__Host-tendriller-oauth";
const OAUTH_STATE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_CONCURRENT_OAUTH_STATES = 8;

function readOAuthStates(req: Request): string[] {
  const raw = /(?:^|;\s*)__Host-tendriller-oauth=([^;]+)/.exec(req.headers.get("Cookie") ?? "")?.[1];
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(".")) {
    if (OAUTH_STATE_TOKEN_RE.test(part) && !out.includes(part)) out.push(part);
  }
  return out.slice(-MAX_CONCURRENT_OAUTH_STATES);
}

function hasOAuthState(states: readonly string[], candidate: string): boolean {
  let matched = false;
  for (const item of states) {
    if (safeEqual(item, candidate)) matched = true;
  }
  return matched;
}

function oauthStateCookieHeader(states: readonly string[]): string {
  const kept = states.slice(-MAX_CONCURRENT_OAUTH_STATES);
  if (!kept.length) return `${OAUTH_STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
  return `${OAUTH_STATE_COOKIE}=${kept.join(".")}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`;
}

function randomUrlToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function redirect(to: string, cookie?: string): Response {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function client(env: Env, provider: Provider): { id: string; secret: string } | null {
  const id = provider === "github" ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
  const secret = provider === "github" ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

function safeLogoutReturn(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\t\r\n]/.test(value)) return "/";
  return value;
}

export async function serviceSession(req: Request, env: Env, includeSuspended = false, includeDeleting = false): Promise<AccountSession | null> {
  if (!env.ACCOUNTS) return null;
  const cookie = readSessionCookie(req, env);
  if (!cookie) return null;
  const hash = await sha256Hex(cookie);
  const sql = includeDeleting
    ? `SELECT a.id AS accountId, a.email, a.access_mode AS accessMode, a.created_at AS createdAt, a.suspended_at AS suspendedAt, a.deleting_at AS deletingAt
      FROM sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.hash = ? AND s.expires_at > ?`
    : `SELECT a.id AS accountId, a.email, a.access_mode AS accessMode, a.created_at AS createdAt, a.suspended_at AS suspendedAt, a.deleting_at AS deletingAt
      FROM sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.hash = ? AND s.expires_at > ? AND a.deleting_at IS NULL`;
  const row = await env.ACCOUNTS.prepare(sql).bind(hash, Date.now()).first<AccountSession>();
  return row && testAccountEnabled(env, row.accountId) && (includeSuspended || !row.suspendedAt) ? row : null;
}

export function signInBody(returnTo: string, editable = false, env?: Env, error?: string | null): string {
  const a = SITE_COPY.auth;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const controls = env
    ? renderAuthControls(env, returnTo, { error })
    : `<div class="actions"><a class="button lg" href="/auth/github?return_to=${encodeURIComponent(returnTo)}">Continue with GitHub</a><a class="button secondary lg" href="/auth/google?return_to=${encodeURIComponent(returnTo)}">Continue with Google</a></div>`;
  return `<section class="card"><span class="eyebrow"${c("auth.eyebrow", a.eyebrow)}>${renderCopyText(a.eyebrow)}</span><h1${c("auth.title", a.title)}>${renderCopyText(a.title)}</h1><p class="lead"${c("auth.lead", a.lead)}>${renderCopyText(a.lead)}</p>${controls}</section>`;
}

export async function routeAuth(req: Request, env: Env, url: URL): Promise<Response> {
  const db = env.ACCOUNTS;
  if (!db) return errorResponse(503, "unavailable", "Accounts database is not configured");
  const path = url.pathname;
  if (path === '/auth/test') return routeTestAccess(req, env);
  if (path === "/auth" && req.method === "GET") {
    const returnTo = safeReturn(url.searchParams.get("return_to") ?? url.searchParams.get("next"));
    if (!url.searchParams.get("error")) {
      const existing = await serviceSession(req, env, true);
      if (existing) return redirect(existing.suspendedAt ? "/dashboard" : returnTo);
    }
    return servicePage("Sign in", signInBody(returnTo, false, env, url.searchParams.get("error")), "", 200, { formAction: authFormAction(env) });
  }
  const localResp = await routeLocalAuth(req, env, path, {
    safeReturn,
    issueAccountSession: async (provider, email, returnTo) => {
      const subject = email;
      const existing = await db.prepare("SELECT account_id FROM identities WHERE provider = ? AND subject = ?")
        .bind(provider, subject).first<{ account_id: string }>();
      const account = existing ? await db.prepare("SELECT suspended_at, deleting_at, access_mode FROM accounts WHERE id = ?").bind(existing.account_id)
        .first<{ suspended_at: number | null; deleting_at: number | null; access_mode: AccessMode | null }>() : null;
      const blocked = await db.prepare("SELECT 1 FROM blocks WHERE kind = 'identity' AND value = ? AND (expires_at IS NULL OR expires_at > ?)")
        .bind(`${provider}:${subject}`, Date.now()).first();
      if (blocked && !account?.suspended_at) return errorResponse(403, "blocked", "This identity cannot sign in");
      if (existing && (!account || account.deleting_at)) return errorResponse(403, "unavailable", "This account is unavailable");
      let accountId = existing?.account_id;
      const now = Date.now();
      if (!accountId) {
        accountId = crypto.randomUUID();
        await db.batch([
          db.prepare("INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)").bind(accountId, now, email),
          db.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(provider, subject, accountId, email, email, now),
        ]);
      } else {
        await db.prepare("UPDATE identities SET login = ?, email = ? WHERE provider = ? AND subject = ?")
          .bind(email, email, provider, subject).run();
      }
      await db.batch([
        db.prepare("DELETE FROM identity_emails WHERE provider = ? AND subject = ?").bind(provider, subject),
        db.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)").bind(provider, subject, email),
      ]);
      const session = randomUrlToken();
      await db.prepare("INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .bind(await sha256Hex(session), accountId, now, now + 30 * 86_400_000).run();
      return redirect(account?.suspended_at ? "/dashboard" : await afterSignIn(env, accountId, account?.access_mode ?? null, returnTo), sessionCookieHeader(session, 2592000, env));
    },
  });
  if (localResp) return localResp;
  const begin = /^\/auth\/(link\/)?(github|google)$/.exec(path);
  if (begin && req.method === "GET") {
    const provider = begin[2] as Provider;
    const linking = !!begin[1];
    const session = linking ? await serviceSession(req, env) : null;
    if (linking && !session) return errorResponse(401, "unauthorized", "Sign in before linking an account");
    if (linking && session?.accountId.startsWith('test_')) return errorResponse(403, 'test_account_only', 'Use sample data in the test account');
    const c = client(env, provider);
    if (!c) return errorResponse(503, "unavailable", `${provider} sign-in is not configured`);
    if (env.AUTH_RATE && !(await env.AUTH_RATE.limit({ key: req.headers.get("CF-Connecting-IP") ?? "unknown" })).success) {
      return errorResponse(429, "rate_limited", "Too many sign-in attempts");
    }
    const state = randomUrlToken();
    const verifier = randomUrlToken();
    const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await db.prepare("INSERT INTO oauth_states (hash, provider, verifier, return_to, link_account, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(await sha256Hex(state), provider, verifier, safeReturn(url.searchParams.get("return_to")), session?.accountId ?? null, Date.now() + 10 * 60_000).run();
    const callback = `${publicBase(env)}/auth/callback/${provider}`;
    const auth = new URL(provider === "github" ? "https://github.com/login/oauth/authorize" : "https://accounts.google.com/o/oauth2/v2/auth");
    auth.searchParams.set("client_id", c.id);
    auth.searchParams.set("redirect_uri", callback);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("state", state);
    auth.searchParams.set("code_challenge", challenge);
    auth.searchParams.set("code_challenge_method", "S256");
    const orgSync = provider === "github" && url.searchParams.get("org_sync") === "1";
    auth.searchParams.set("scope", provider === "github" ? (orgSync ? "read:user user:email read:org" : "read:user user:email") : "openid email profile");
    const states = [...readOAuthStates(req).filter(item => item !== state), state];
    return redirect(auth.toString(), oauthStateCookieHeader(states));
  }

  const callback = /^\/auth\/callback\/(github|google)$/.exec(path);
  if (callback && req.method === "GET") {
    if (url.searchParams.get("state")?.startsWith("out_")) {
      return handleOutboundCallback(req, env, url, callback[1]!);
    }
    const started = performance.now();
    const phases: string[] = [];
    let previous = started;
    const mark = (name: string) => { const now = performance.now(); phases.push(`${name};dur=${(now - previous).toFixed(1)}`); previous = now; };
    const provider = callback[1] as Provider;
    const c = client(env, provider);
    const state = url.searchParams.get("state");
    const oauthError = url.searchParams.get("error");
    const browserStates = readOAuthStates(req);
    if (oauthError) {
      let back = "/dashboard";
      let remaining = browserStates;
      if (state && hasOAuthState(browserStates, state)) {
        remaining = browserStates.filter(item => !safeEqual(item, state));
        const row = await db.prepare("DELETE FROM oauth_states WHERE hash = ? AND provider = ? RETURNING return_to")
          .bind(await sha256Hex(state), provider).first<{ return_to: string }>().catch(() => null);
        if (row?.return_to) back = safeReturn(row.return_to);
      }
      return redirect(`/auth?error=cancelled&return_to=${encodeURIComponent(back)}`, oauthStateCookieHeader(remaining));
    }
    const code = url.searchParams.get("code");
    if (!c || !state || !code) return errorResponse(400, "bad_request", "Missing OAuth callback fields");
    if (!hasOAuthState(browserStates, state)) {
      if (!req.headers.get("Accept")?.includes("text/html"))
        return errorResponse(403, "invalid_state", "Could not match this return to a sign-in attempt. Start again in the same browser.");
      const signedIn = await serviceSession(req, env);
      return servicePage("Start again", `<section class="card"><h1>We couldn’t finish signing you in</h1>
        <p>This browser has no matching sign-in attempt. The link may have expired or opened in another browser.</p>
        <p>Reopen your original request in the same browser. Keep this window open while you authorize access.</p>
        ${signedIn ? '<a class="button" href="/home">Go to My Home</a>' : '<a class="button" href="/auth">Start sign-in again</a>'}</section>`, "", 403);
    }
    const remainingStates = browserStates.filter(item => !safeEqual(item, state));
    const hash = await sha256Hex(state);
    const pending = await db.prepare("DELETE FROM oauth_states WHERE hash = ? AND provider = ? AND expires_at > ? RETURNING verifier, return_to, link_account")
      .bind(hash, provider, Date.now()).first<{ verifier: string; return_to: string; link_account: string | null }>();
    if (!pending) return errorResponse(400, "invalid_state", "Sign-in expired or already used");
    if (pending.link_account && (await serviceSession(req, env))?.accountId !== pending.link_account) {
      return errorResponse(403, "forbidden", "Linking session changed or expired");
    }
    mark("state");
    const tokenUrl = provider === "github" ? "https://github.com/login/oauth/access_token" : "https://oauth2.googleapis.com/token";
    const tokenRes = await fetch(tokenUrl, {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, code,
        redirect_uri: `${publicBase(env)}/auth/callback/${provider}`, code_verifier: pending.verifier,
        grant_type: "authorization_code" }),
    });
    if (!tokenRes.ok) return errorResponse(502, "oauth_failed", "Token exchange failed");
    const token = await tokenRes.json() as { access_token?: string; scope?: string };
    if (!token.access_token) return errorResponse(502, "oauth_failed", "Provider did not issue a token");
    mark("token");
    const profile = await providerProfile(provider, token.access_token);
    if (!profile) return errorResponse(502, "oauth_failed", "Could not verify provider identity");
    mark("profile");
    if (pending.link_account) {
      const expected = await identityForReview(env, pending.link_account, pending.return_to);
      if (expected === 'unavailable')
        return servicePage("Review unavailable", '<p>No account was linked. Ask the agent for a new review link.</p>', "", 409);
      if (expected && (provider !== expected.provider || profile.subject !== expected.subject))
        return servicePage("Choose another account", `<p>This review requires ${expected.label}. No account was linked.</p><a href="${pending.return_to}">Return to the review</a>`, "", 403);
    }
    const existing = await db.prepare("SELECT account_id FROM identities WHERE provider = ? AND subject = ?")
      .bind(provider, profile.subject).first<{ account_id: string }>();
    const account = existing ? await db.prepare("SELECT suspended_at, deleting_at, access_mode FROM accounts WHERE id = ?").bind(existing.account_id)
      .first<{ suspended_at: number | null; deleting_at: number | null; access_mode: AccessMode | null }>() : null;
    const blocked = await db.prepare("SELECT 1 FROM blocks WHERE kind = 'identity' AND value = ? AND (expires_at IS NULL OR expires_at > ?)")
      .bind(`${provider}:${profile.subject}`, Date.now()).first();
    if (blocked && !account?.suspended_at) return errorResponse(403, "blocked", "This identity cannot sign in");
    if (existing) {
      if (!account || account.deleting_at) return errorResponse(403, "unavailable", "This account is unavailable");
    }
    if (pending.link_account && existing && pending.link_account !== existing.account_id) {
      return errorResponse(409, "identity_in_use", "That provider account belongs to another Tendriller account");
    }
    let accountId = existing?.account_id;
    if (!accountId) {
      accountId = pending.link_account ?? crypto.randomUUID();
      await db.batch([
        ...(pending.link_account ? [] : [db.prepare("INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)").bind(accountId, Date.now(), profile.email)]),
        db.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at, profile_name) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(provider, profile.subject, accountId, profile.login, profile.email, Date.now(), profile.name),
      ]);
    } else {
      await db.prepare("UPDATE identities SET login = ?, email = ?, profile_name = ? WHERE provider = ? AND subject = ?")
        .bind(profile.login, profile.email, profile.name, provider, profile.subject).run();
    }
    await db.batch([
      db.prepare("DELETE FROM identity_emails WHERE provider = ? AND subject = ?").bind(provider, profile.subject),
      ...profile.emails.map((email) => db.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)").bind(provider, profile.subject, email.toLowerCase())),
    ]);
    if (provider === "google") {
      await recordGoogleWorkspaceDomain(env, profile.subject, accountId, profile.hostedDomain).catch(() => {});
    } else if (provider === "github" && typeof token.scope === "string" && /\bread:org\b/.test(token.scope)) {
      await syncGitHubOrgGroups(env, profile.subject, accountId, token.access_token).catch(() => {});
    }
    const session = randomUrlToken();
    await db.prepare("INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(session), accountId, Date.now(), Date.now() + 30 * 86_400_000).run();
    mark("account");
    const response = redirect(account?.suspended_at ? "/dashboard" : pending.link_account ? safeReturn(pending.return_to) : await afterSignIn(env, accountId, account?.access_mode ?? null, pending.return_to), sessionCookieHeader(session, 2592000, env));
    response.headers.append("Set-Cookie", oauthStateCookieHeader(remainingStates));
    if (!pending.link_account) response.headers.append("Set-Cookie", lastProviderCookieHeader(provider, env));
    response.headers.set("Server-Timing", [...phases, `total;dur=${(performance.now() - started).toFixed(1)}`].join(", "));
    return response;
  }

  if (path === "/auth/me" && req.method === "GET") {
    const session = await serviceSession(req, env);
    return session ? json(session) : errorResponse(401, "unauthorized", "Sign in first");
  }
  if (path === "/auth/logout" && req.method === "GET") {
    // A page is a separate origin, and the logout POST needs the service's own Origin. Pages
    // navigate here, and the person's confirmation submits the form from this origin. A GET
    // never ends a session.
    const returnTo = escapeCopyHtml(safeLogoutReturn(url.searchParams.get("return_to")));
    return servicePage("Sign out", `<section class="card"><span class="eyebrow">Account</span><h1>Sign out of Tendriller?</h1><p class="lead">This signs this browser out of your Tendriller account. Your page data stays on this device.</p><form method="post" action="/auth/logout"><input type="hidden" name="return_to" value="${returnTo}"><div class="actions"><button type="submit">Sign out of Tendriller account</button><a class="button secondary" href="/dashboard">Cancel</a></div></form></section>`);
  }
  if (path === "/auth/logout" && req.method === "POST") {
    if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) return errorResponse(403, "bad_origin", "Invalid logout origin");
    const raw = readSessionCookie(req, env);
    if (raw) await db.prepare("DELETE FROM sessions WHERE hash = ?").bind(await sha256Hex(raw)).run();
    let rawReturnTo = url.searchParams.get("return_to");
    const contentType = req.headers.get("Content-Type") ?? "";
    if (!rawReturnTo && (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data"))) {
      const form = await req.formData().catch(() => null);
      const entry = form?.get("return_to");
      if (typeof entry === "string") rawReturnTo = entry;
    }
    // Signing out also stops automatic sign-in with the remembered provider.
    const out = redirect(safeLogoutReturn(rawReturnTo), sessionCookieHeader("", 0, env));
    out.headers.append("Set-Cookie", lastProviderCookieHeader(null, env));
    return out;
  }
  return errorResponse(404, "not_found", "Unknown auth route");
}

async function providerProfile(provider: Provider, token: string): Promise<{ subject: string; login: string; name: string | null; email: string | null; emails: string[]; hostedDomain?: string | null } | null> {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "Tendriller" };
  if (provider === "github") {
    const [userRes, emailRes] = await Promise.all([
      fetch("https://api.github.com/user", { headers }),
      fetch("https://api.github.com/user/emails", { headers }),
    ]);
    if (!userRes.ok || !emailRes.ok) return null;
    const user = await userRes.json() as { id?: number; login?: string; name?: string | null };
    const emails = await emailRes.json() as { email: string; verified: boolean; primary: boolean }[];
    if (!Number.isSafeInteger(user.id) || !user.login || !Array.isArray(emails)) return null;
    const verified = emails.filter((e) => e.verified && typeof e.email === "string").map((e) => e.email);
    const email = emails.find((e) => e.verified && e.primary)?.email ?? verified[0] ?? null;
    return { subject: String(user.id), login: user.login, name: profileName(user.name), email, emails: verified };
  }
  const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers });
  if (!res.ok) return null;
  const user = await res.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string; hd?: string };
  if (!user.sub) return null;
  const email = user.email_verified ? user.email ?? null : null;
  const hostedDomain = user.email_verified && typeof user.hd === "string" ? user.hd : null;
  return { subject: user.sub, login: user.name ?? user.email ?? user.sub, name: profileName(user.name), email, emails: email ? [email] : [], hostedDomain };
}

/** A provider profile's name, as a page name may be (accounts/names.ts `validName`), else null. */
function profileName(name: unknown): string | null {
  return typeof name === "string" && validName(name.trim()) ? name.trim() : null;
}

/** Delete sessions and one-time codes past their end (each is refused by its time anyway), and address counters of past days. */
export async function pruneExpiredSignIns(env: Env, now = Date.now()): Promise<void> {
  await env.ACCOUNTS.batch([
    ...["sessions", "oauth_states", "page_codes"].map(table => env.ACCOUNTS.prepare(`DELETE FROM ${table} WHERE expires_at < ?`).bind(now)),
    env.ACCOUNTS.prepare("DELETE FROM creation_ip WHERE day < ?").bind(new Date(now - 2 * 86_400_000).toISOString().slice(0, 10)),
  ]);
}
