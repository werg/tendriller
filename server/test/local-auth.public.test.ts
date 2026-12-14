import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import type { Env } from "../src/env";
import { route } from "../src/router";
import { authFormAction, hashPassword, pageSessionCookieHeader, readPageSessionCookie, renderAuthControls, verifyPassword } from "../src/accounts/local-auth";
import { pageUrl } from "../src/urls";
import { createOwnerPage } from "../src/owner-pages";
import { setHomeTendril } from "../src/home-tendrils";

const postForm = (url: string, body: Record<string, string>, target: Env, headers?: Record<string, string>) =>
  route(new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: new URL(url).origin,
      ...headers,
    },
    body: new URLSearchParams(body).toString(),
  }), target);

describe("local dev and self-hosted password sign-in", () => {
  it.each([
    ["http://localhost:8787", "pages.localhost", "http://*.pages.localhost:8787", "http://aaaaaaaaaaaa.pages.localhost:8787"],
    ["https://service.localhost:8791", "pages.localhost", "https://*.pages.localhost:8791", "https://aaaaaaaaaaaa.pages.localhost:8791"],
    // A non-loopback service on its own port still serves pages on the default HTTPS port.
    ["https://service.example:8443", "pages.example", "https://*.pages.example", "https://aaaaaaaaaaaa.pages.example"],
    ["http://service.example:8080", "pages.example", "https://*.pages.example", "https://aaaaaaaaaaaa.pages.example"],
  ])("allows the real page origin in the sign-in form policy for %s", async (serviceOrigin, pageDomain, pageSource, pageOrigin) => {
    const settings: Env = { ...env, PUBLIC_BASE: serviceOrigin, PAGE_BASE_DOMAIN: pageDomain };
    expect(new URL(pageUrl(settings, "aaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbb")).origin).toBe(pageOrigin);
    expect(authFormAction(settings)).toBe(`'self' ${pageSource}`);
    // A verified custom domain is an exact additional origin, including its own port.
    expect(authFormAction(settings, "https://verified.example:9443")).toBe(`'self' ${pageSource} https://verified.example:9443`);
    const response = await route(new Request(`${serviceOrigin}/auth`), settings);
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    expect(csp.split("; ").find(directive => directive.startsWith("form-action "))).toBe(`form-action 'self' ${pageSource}`);
  });

  it("keeps an invitation on the service origin and remembers separate access across sign-ins", async () => {
    const origin = "http://localhost:8787";
    const local = { ...env, PUBLIC_BASE: origin, LOCAL_DEV_AUTH: "1" };
    const next = "/invite/abcdabcdefgh/invitation";
    const login = () => postForm(origin + "/auth/local", {email:"invited@localhost",return_to:next}, local);
    const signedIn = await login();
    const cookie = signedIn.headers.get("Set-Cookie")!.split(";")[0]!;
    const choice = new URL(signedIn.headers.get("Location")!, origin);
    expect(choice.searchParams.get("next")).toBe(next);
    const get = (path: string) => route(new Request(new URL(path, origin), {headers:{Cookie:cookie}}), local);
    const body = await (await get(choice.href)).text();
    expect(body).toContain("Automatic");
    expect(body).toContain("Only I hold the key");
    expect(body).not.toContain("Store recovery with my account");
    const submit = (headers: Record<string,string>) => postForm(origin + "/dashboard/access", {choice:"separate",next}, local, {Cookie:cookie,...headers});
    expect((await submit({Origin:"https://another.example"})).status).toBe(403);
    expect((await submit({})).headers.get("Location")).toBe(next);
    expect((await login()).headers.get("Location")).toBe(next);
    expect((await get("/dashboard")).headers.get("Location")).toBe("/dashboard/pages");
    expect(await (await get("/dashboard/home")).json()).toMatchObject({home:{account:null}});
    expect(await (await get("/dashboard/pages")).text()).toContain("Set up Personal Home");
  });

  it("gives Home access to an account that chose a Personal Home before access modes existed, by its stored mode only", async () => {
    const origin = "http://localhost:8787";
    const local: Env = { ...env, PUBLIC_BASE: origin, LOCAL_DEV_AUTH: "1" };
    const email = "legacy-home@localhost";
    const signIn = (return_to: string) => postForm(origin + "/auth/local", {email, return_to}, local);
    const start = await signIn("/dashboard");
    expect(start.headers.get("Location")).toBe("/dashboard/access?next=%2Fdashboard");
    const cookie = start.headers.get("Set-Cookie")!.split(";")[0]!;
    const visit = (path: string, nav = false) => route(new Request(new URL(path, origin), {
      headers: {Cookie:cookie, ...(nav && {"Sec-Fetch-Mode":"navigate","Sec-Fetch-Dest":"document"})},
    }), local);
    const mode = (id: string) => env.ACCOUNTS.prepare("SELECT access_mode FROM accounts WHERE id=?").bind(id).first("access_mode");
    const account = await env.ACCOUNTS.prepare("SELECT id, access_mode FROM accounts WHERE email=?").bind(email)
      .first<{id:string;access_mode:string|null}>();
    expect(account?.access_mode).toBeNull();
    const [home, page] = await Promise.all([
      createOwnerPage(local, account!.id, {name:"Existing Personal Home"}),
      createOwnerPage(local, account!.id, {name:"Requested Tendril"}),
    ]);
    // A Home row written before access_mode existed: the Worker no longer infers the mode from it
    await env.ACCOUNTS.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at) VALUES ('account', ?, ?, ?, ?)")
      .bind(account!.id, home.id, account!.id, Date.now()).run();
    const target = new URL(page.open_url!).pathname + new URL(page.open_url!).search;
    expect((await signIn(target)).headers.get("Location")).toBe("/dashboard/access?next="+encodeURIComponent(target));
    // The 0035 backfill records it once
    const backfill = inject("d1Migrations").find(m => m.name.startsWith("0035_"))!;
    for (const query of backfill.queries) await env.ACCOUNTS.prepare(query).run();
    expect(await mode(account!.id)).toBe("unified");
    expect((await signIn(target)).headers.get("Location")).toBe(target);
    expect((await visit(target, true)).headers.get("Location")).toContain("/_tendril/auth/session?code=");
    expect((await visit("/dashboard/access?next="+encodeURIComponent(target))).headers.get("Location")).toBe(target);
    await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='setting-up' WHERE id=?").bind(account!.id).run();
    expect((await signIn(target)).headers.get("Location")).toBe("/dashboard/access?next="+encodeURIComponent(target));
    // The backfill leaves a chosen mode and an account without a Home alone
    for (const query of backfill.queries) await env.ACCOUNTS.prepare(query).run();
    expect(await mode(account!.id)).toBe("setting-up");
  });

  it("records Home access when an account without an access mode names its Personal Home", async () => {
    const local: Env = { ...env, PUBLIC_BASE: "http://localhost:8787", LOCAL_DEV_AUTH: "1" };
    await postForm("http://localhost:8787/auth/local", {email: "names-home@localhost", return_to: "/dashboard"}, local);
    const id = (await env.ACCOUNTS.prepare("SELECT id FROM accounts WHERE email=?").bind("names-home@localhost").first<string>("id"))!;
    const other = await postForm("http://localhost:8787/auth/local", {email: "chose-separate@localhost", return_to: "/dashboard"}, local)
      .then(() => env.ACCOUNTS.prepare("SELECT id FROM accounts WHERE email=?").bind("chose-separate@localhost").first<string>("id"));
    await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='separate' WHERE id=?").bind(other).run();
    const mode = (account: string) => env.ACCOUNTS.prepare("SELECT access_mode FROM accounts WHERE id=?").bind(account).first("access_mode");
    const home = await createOwnerPage(local, id, {name:"Personal Home"});
    expect(await mode(id)).toBeNull();
    await setHomeTendril(local, { accountId: id, agentId: null, pageId: home.id });
    expect(await mode(id)).toBe("unified");
    await setHomeTendril(local, { accountId: other!, agentId: null, pageId: (await createOwnerPage(local, other!, {name:"Home"})).id });
    expect(await mode(other!)).toBe("separate");
  });

  it("allows no-password local dev sign-in on localhost and fails closed on non-loopback origins", async () => {
    const localOrigin = "http://localhost:8787";
    const localEnv: Env = { ...env, PUBLIC_BASE: localOrigin, LOCAL_DEV_AUTH: "1", GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined };

    const authPage = await route(new Request(`${localOrigin}/auth`), localEnv);
    expect(authPage.status).toBe(200);
    const html = await authPage.text();
    expect(html).toContain('action="/auth/local"');
    expect(html).toContain("Continue locally");
    expect(html).not.toContain("/auth/github");
    expect(html).not.toContain("/auth/google");

    // Bad origin is rejected.
    const badOrigin = await postForm(`${localOrigin}/auth/local`, { email: "dev@localhost" }, localEnv, { Origin: "https://evil.example" });
    expect(badOrigin.status).toBe(403);

    // Valid local dev sign-in issues a local cookie and authenticates /auth/me + /dashboard.
    const login = await postForm(`${localOrigin}/auth/local`, { email: "dev@localhost", return_to: "/dashboard" }, localEnv);
    expect(login.status).toBe(302);
    expect(login.headers.get("Location")).toBe("/dashboard/access?next=%2Fdashboard");
    const setCookie = login.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("tendriller_local=");
    expect(setCookie).not.toContain("Secure");
    const cookie = setCookie.split(";")[0]!;

    const me = await route(new Request(`${localOrigin}/auth/me`, { headers: { Cookie: cookie } }), localEnv);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "dev@localhost" });

    const dash = await route(new Request(`${localOrigin}/dashboard`, { headers: { Cookie: cookie } }), localEnv);
    expect(dash.status).toBe(302);
    const billing = await route(new Request(`${localOrigin}/dashboard/billing`, { headers: { Cookie: cookie } }), localEnv);
    expect(billing.status).toBe(200);
    expect(await billing.text()).toContain("dev@localhost");

    // Logout revokes the session and clears the cookie.
    const logout = await route(new Request(`${localOrigin}/auth/logout`, {
      method: "POST", headers: { Origin: localOrigin, Cookie: cookie },
    }), localEnv);
    expect(logout.status).toBe(302);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect((await route(new Request(`${localOrigin}/auth/me`, { headers: { Cookie: cookie } }), localEnv)).status).toBe(401);

    // Strict fail-closed: LOCAL_DEV_AUTH=1 on a public origin is completely ignored.
    const prodOrigin = "https://tendriller.dev";
    const prodWithFlag: Env = { ...env, PUBLIC_BASE: prodOrigin, LOCAL_DEV_AUTH: "1" };
    const prodAuth = await route(new Request(`${prodOrigin}/auth`), prodWithFlag);
    expect(await prodAuth.text()).not.toContain("/auth/local");
    const prodAttempt = await postForm(`${prodOrigin}/auth/local`, { email: "attacker@example.com" }, prodWithFlag);
    expect(prodAttempt.status).toBe(404);
  });

  it("supports PBKDF2 password sign-in for self-hosted deployments", async () => {
    const hash = await hashPassword("correct-horse-battery-staple", 20_000);
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(true);
    expect(await verifyPassword("wrong-passphrase", hash)).toBe(false);

    const origin = "https://selfhost.example";
    const pwEnv: Env = {
      ...env,
      PUBLIC_BASE: origin,
      LOCAL_PASSWORD_HASH: hash,
      LOCAL_OWNER_EMAIL: "owner@selfhost.example",
      GITHUB_CLIENT_ID: undefined,
      GITHUB_CLIENT_SECRET: undefined,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
    };

    const page = await route(new Request(`${origin}/auth`), pwEnv);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('action="/auth/password"');
    expect(html).toContain("owner@selfhost.example");

    const wrong = await postForm(`${origin}/auth/password`, { password: "wrong-passphrase" }, pwEnv);
    expect(wrong.status).toBe(401);

    const wrongHtml = await postForm(`${origin}/auth/password`, { password: "wrong-passphrase" }, pwEnv, { Accept: "text/html" });
    expect(wrongHtml.status).toBe(303);
    expect(wrongHtml.headers.get("Location")).toContain("error=invalid_password");

    const ok = await postForm(`${origin}/auth/password`, { password: "correct-horse-battery-staple", return_to: "/dashboard" }, pwEnv);
    expect(ok.status).toBe(302);
    const setCookie = ok.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("__Host-tendriller=");
    expect(setCookie).toContain("Secure");
    const cookie = setCookie.split(";")[0]!;

    const me = await route(new Request(`${origin}/auth/me`, { headers: { Cookie: cookie } }), pwEnv);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "owner@selfhost.example" });

    // Missing owner email fails closed.
    const broken = await postForm(`${origin}/auth/password`, { password: "correct-horse-battery-staple" }, { ...pwEnv, LOCAL_OWNER_EMAIL: undefined });
    expect(broken.status).toBe(404);
  });

  it("shows only configured OAuth providers", async () => {
    const origin = "https://tendriller.dev";
    const ghOnly: Env = { ...env, PUBLIC_BASE: origin, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "sec", GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined };
    const html = await (await route(new Request(`${origin}/auth`), ghOnly)).text();
    expect(html).toContain("/auth/github");
    expect(html).not.toContain("/auth/google");
  });

  it("supports plain-HTTP loopback page URLs and cookies without weakening HTTPS pages", async () => {
    const localEnv: Env = { ...env, PUBLIC_BASE: "http://localhost:8787", PAGE_BASE_DOMAIN: "pages.localhost" };
    const prodEnv: Env = { ...env, PUBLIC_BASE: "https://tendriller.dev", PAGE_BASE_DOMAIN: "pages.tendriller.dev" };

    expect(pageUrl(localEnv, "aaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbb")).toBe("http://aaaaaaaaaaaa.pages.localhost:8787/s/bbbbbbbbbbbbbbbbbbbbbbbbbb/");
    expect(pageUrl(prodEnv, "aaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbb")).toBe("https://aaaaaaaaaaaa.pages.tendriller.dev/s/bbbbbbbbbbbbbbbbbbbbbbbbbb/");

    const localCookie = pageSessionCookieHeader("tok123", localEnv);
    expect(localCookie).toContain("tendril_local=tok123");
    expect(localCookie).not.toContain("Secure");
    expect(readPageSessionCookie(new Request("http://aaaaaaaaaaaa.pages.localhost:8787/", { headers: { Cookie: "tendril_local=tok123" } }), localEnv)).toBe("tok123");

    const prodCookie = pageSessionCookieHeader("tok123", prodEnv);
    expect(prodCookie).toContain("__Host-tendril=tok123");
    expect(prodCookie).toContain("Secure");
    // Plain-HTTP fallback cookie is never accepted on HTTPS origins.
    expect(readPageSessionCookie(new Request("https://aaaaaaaaaaaa.pages.tendriller.dev/", { headers: { Cookie: "tendril_local=tok123" } }), prodEnv)).toBeNull();
    expect(readPageSessionCookie(new Request("https://aaaaaaaaaaaa.pages.tendriller.dev/", { headers: { Cookie: "__Host-tendril=tok123" } }), prodEnv)).toBe("tok123");

    // Plain-HTTP loopback page responses omit HSTS so browsers do not upgrade *.pages.localhost to HTTPS.
    const localPageResp = await route(new Request("http://aaaaaaaaaaaa.pages.localhost:8787/"), localEnv);
    expect(localPageResp.headers.get("Strict-Transport-Security")).toBeNull();
    const prodPageResp = await route(new Request("https://aaaaaaaaaaaa.pages.tendriller.dev/"), prodEnv);
    expect(prodPageResp.headers.get("Strict-Transport-Security")).toContain("max-age=");

    // Auth page CSP form-action allows redirects to the configured page subdomain, and never prefills masked emails.
    expect(authFormAction(localEnv)).toBe("'self' http://*.pages.localhost:8787");
    expect(authFormAction(prodEnv)).toBe("'self' https://*.pages.tendriller.dev");
    const controls = renderAuthControls({ ...localEnv, LOCAL_DEV_AUTH: "1" }, "/auth/page", { expectedEmail: "d***@local.dev" });
    expect(controls).toContain('value="dev@local.dev"');
    expect(controls).not.toContain('value="d***@local.dev"');
  });
});
