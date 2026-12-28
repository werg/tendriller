import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { isAllowedPageHost } from "../src/hostnames";
import { route } from "../src/router";
import { applyPlanToAccount } from "../src/billing/entitlements";
import { normalizePageSubdomain, reconcileSubdomainMirrors, setPageSubdomain } from "../src/subdomains";
import { sha256Hex } from "../src/ids";
import { BASE, create, inDO, ownerHeaders, req } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

async function createAccountSession(email: string) {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare("INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)").bind(accountId, now, email),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(accountId, accountId, email.split("@")[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(accountId, email),
    env.ACCOUNTS.prepare("INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(token), accountId, now, now + 3600_000),
  ]);
  return { accountId, session: `__Host-tendriller=${token}` };
}

describe("Named page subdomains & bare-domain routing", () => {
  it("validates subdomain labels and rejects invalid or reserved names", () => {
    expect(normalizePageSubdomain("My-App", env)).toBe("my-app");
    expect(normalizePageSubdomain("abc", env)).toBe("abc");
    expect(normalizePageSubdomain("a".repeat(45), env)).toBe("a".repeat(45));
    expect(normalizePageSubdomain("team-tracker-2026", env)).toBe("team-tracker-2026");

    // Too short / too long / bad chars / consecutive hyphens / reserved
    for (const bad of [
      "",
      "ab",
      "a".repeat(46),
      "-leading",
      "trailing-",
      "double--dash",
      "xn--punycode",
      "foo--p-0123456789ab",
      "has.dot",
      "has space",
      "www",
      "api",
      "dashboard",
      "staging",
      "preview-123",
      "tendriller",
    ]) {
      expect(normalizePageSubdomain(bad, env), bad).toBeNull();
    }
  });

  it("gates named subdomains to paid plans, enforces per-plan quotas and uniqueness, keeps fallback URL working, and pauses cleanly on downgrade", async () => {
    const h = await create({ name: "Kitchen Notes" });
    const pageKey = new URL(h.page_url).pathname.split("/")[2]!;
    const fallbackUrl = h.page_url;
    const baseDomain = env.PAGE_BASE_DOMAIN;

    // 1. Free plan is gated (402) via both UI and Agent API
    const freeUi = await route(new Request(`${BASE}/dashboard/t/${h.id}/subdomain`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ subdomain: "kitchen-notes" }),
    }), env);
    expect(freeUi.status).toBe(402);
    expect(await freeUi.json()).toMatchObject({ error: { code: "plan_required", quota: "custom_subdomains" } });

    const freeAgent = await route(new Request(`${BASE}/api/agent/pages/${h.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "kitchen-notes" }),
    }), env);
    expect(freeAgent.status).toBe(402);

    // GET /api/agent exposes customSubdomains quota (0 on Free)
    const freeSelf = await req("/api/agent", { anonymous: true, headers: { Authorization: `Bearer ${h.token}` } });
    expect((await freeSelf.json() as { account: { quotas: { customSubdomains: number } } }).account.quotas.customSubdomains).toBe(0);

    // 2. Upgrade to Pro -> can add a named subdomain later on to an existing page
    await applyPlanToAccount(env, h.account!, "pro");
    const proSelf = await req("/api/agent", { anonymous: true, headers: { Authorization: `Bearer ${h.token}` } });
    expect((await proSelf.json() as { account: { quotas: { customSubdomains: number } } }).account.quotas.customSubdomains).toBe(25);

    // Availability check before claiming
    const checkBefore = await route(new Request(`${BASE}/api/agent/subdomains/check?name=kitchen-notes`, {
      headers: { Authorization: `Bearer ${h.token}` },
    }), env);
    expect(checkBefore.status).toBe(200);
    expect(await checkBefore.json()).toMatchObject({ subdomain: "kitchen-notes", available: true });

    // Assign via dashboard API to existing page
    const setRes = await route(new Request(`${BASE}/dashboard/t/${h.id}/subdomain`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ subdomain: "kitchen-notes" }),
    }), env);
    expect(setRes.status).toBe(200);
    const updated = await setRes.json() as {
      id: string;
      subdomain: string;
      page_url: string;
      bare_url: string;
      fallback_page_url: string;
    };
    expect(updated).toMatchObject({
      id: h.id,
      subdomain: "kitchen-notes",
      page_url: `https://kitchen-notes.${baseDomain}/s/${pageKey}/`,
      bare_url: `https://kitchen-notes.${baseDomain}/`,
      fallback_page_url: fallbackUrl,
    });

    // Availability check now reports in_use
    const checkAfter = await route(new Request(`${BASE}/api/agent/subdomains/check?name=kitchen-notes`, {
      headers: { Authorization: `Bearer ${h.token}` },
    }), env);
    expect(await checkAfter.json()).toMatchObject({ subdomain: "kitchen-notes", available: false, reason: "in_use" });

    // Agent API info and listing reflect the named subdomain
    const infoRes = await route(new Request(`${BASE}/api/agent/pages/${h.id}`, {
      headers: { Authorization: `Bearer ${h.token}` },
    }), env);
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({
      id: h.id,
      subdomain: "kitchen-notes",
      page_url: `https://kitchen-notes.${baseDomain}/s/${pageKey}/`,
      bare_url: `https://kitchen-notes.${baseDomain}/`,
      fallback_page_url: fallbackUrl,
    });

    // 3. Keyed auth round-trip on named subdomain
    const unauthNamed = await route(new Request(`https://kitchen-notes.${baseDomain}/s/${pageKey}/`), env);
    expect(unauthNamed.status).toBe(302);
    expect(unauthNamed.headers.get("Location")).toBe(`${BASE}/auth/page?tendril=${h.id}&key=${pageKey}&host=kitchen-notes.${baseDomain}`);
    // The first-open link is exactly that sign-in step (it skips the round trip to the page host).
    const namedInfo = await (await route(new Request(`${BASE}/api/agent/pages/${h.id}`, { headers: { Authorization: `Bearer ${h.token}` } }), env)).json() as { open_url: string };
    expect(namedInfo.open_url).toBe(unauthNamed.headers.get("Location"));

    const authStep = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&key=${pageKey}&host=kitchen-notes.${baseDomain}`, {
      headers: { Cookie: h.session! },
    }), env);
    expect(authStep.status).toBe(303);
    const redeemUrl = authStep.headers.get("Location")!;
    expect(redeemUrl).toMatch(new RegExp(`^https://kitchen-notes\\.${baseDomain.replace(/\./g, "\\.")}/s/${pageKey}/_tendril/auth/session\\?code=`));

    const redeemRes = await route(new Request(redeemUrl), env);
    expect(redeemRes.status).toBe(303);
    expect(redeemRes.headers.get("Location")).toBe(`https://kitchen-notes.${baseDomain}/s/${pageKey}/`);
    const namedCookie = redeemRes.headers.get("Set-Cookie")!.split(";")[0]!;

    // Both named subdomain AND original gibberish fallback work!
    const liveNamed = await route(new Request(`https://kitchen-notes.${baseDomain}/s/${pageKey}/_tendril/manage`, {
      headers: { Cookie: namedCookie },
    }), env);
    expect(liveNamed.status).toBe(200);
    const manageHtml = await liveNamed.text();
    expect(manageHtml).toContain("Kitchen Notes");
    expect(manageHtml).toContain(`kitchen-notes.${baseDomain}`);

    const liveFallback = await route(new Request(fallbackUrl, {
      headers: ownerHeaders(fallbackUrl),
    }), env);
    expect(liveFallback.status).toBe(200);

    // 4. Global uniqueness across accounts: second Pro account cannot claim `kitchen-notes`
    const other = await create({ name: "Other Page" });
    await applyPlanToAccount(env, other.account!, "pro");
    const conflict = await route(new Request(`${BASE}/api/agent/pages/${other.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${other.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "kitchen-notes" }),
    }), env);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: "subdomain_in_use" } });

    // Cannot claim an existing page's 12-char ID as a subdomain
    const idCollision = await route(new Request(`${BASE}/api/agent/pages/${other.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${other.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: h.id }),
    }), env);
    expect(idCollision.status).toBe(409);

    // 5. Plan quota cap enforcement (tighten cap to 1 to test boundary; renaming own page still allowed!)
    await env.ACCOUNTS.prepare("UPDATE accounts SET subdomain_cap = 1 WHERE id = ?").bind(h.account!).run();
    const renameOwn = await route(new Request(`${BASE}/api/agent/pages/${h.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "my-kitchen" }),
    }), env);
    expect(renameOwn.status).toBe(200);
    expect(await renameOwn.json()).toMatchObject({ subdomain: "my-kitchen" });

    // Second page in same account hits the cap (429 quota_exceeded)
    const createSecond = await route(new Request(`${BASE}/api/agent/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Page", subdomain: "second-app" }),
    }), env);
    expect(createSecond.status).toBe(429);
    expect(await createSecond.json()).toMatchObject({ error: { code: "quota_exceeded", quota: "custom_subdomains", limit: 1 } });

    // Raising cap allows creating a page WITH a subdomain directly via POST /api/agent/pages
    await env.ACCOUNTS.prepare("UPDATE accounts SET subdomain_cap = 5 WHERE id = ?").bind(h.account!).run();
    const createWithSub = await route(new Request(`${BASE}/api/agent/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Direct Named", subdomain: "direct-named" }),
    }), env);
    expect(createWithSub.status).toBe(201);
    const createdPage = await createWithSub.json() as { id: string; subdomain: string; page_url: string; bare_url: string };
    expect(createdPage.subdomain).toBe("direct-named");
    expect(createdPage.bare_url).toBe(`https://direct-named.${baseDomain}/`);
    expect(createdPage.page_url).toContain(`https://direct-named.${baseDomain}/s/`);

    // 6. Downgrading to Free pauses named subdomains (402) while preserving reservation & fallback URL
    await applyPlanToAccount(env, h.account!, "free");
    const pausedNamed = await route(new Request(`https://my-kitchen.${baseDomain}/s/${pageKey}/`), env);
    expect(pausedNamed.status).toBe(402);

    // Fallback gibberish URL still works 100%!
    const stillWorksFallback = await route(new Request(fallbackUrl, {
      headers: ownerHeaders(fallbackUrl),
    }), env);
    expect(stillWorksFallback.status).toBe(200);

    await route(new Request(`${BASE}/dashboard/home/provision`, {method:"POST", headers:{Cookie:h.session!,Origin:BASE,"Content-Type":"application/json"},body:"{}"}), env);
    // Dashboard opens the chosen Home; Home's /_tendril/account/overview reports paused subdomain + fallback URL
    const dashRes = await route(new Request(`${BASE}/dashboard`, { headers: { Cookie: h.session! } }), env);
    expect(dashRes.status).toBe(302);
    const loc = dashRes.headers.get("Location") ?? "";
    expect(loc).toContain("/auth/page?tendril=");
    const authRes = await route(new Request(new URL(loc, BASE).toString(), { headers: { Cookie: h.session! } }), env);
    expect(authRes.status).toBe(303);
    const homeSessionRes = await route(new Request(authRes.headers.get("Location")!), env);
    const homeOrigin = new URL(authRes.headers.get("Location")!).origin;
    const homeCookie = (homeSessionRes.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    const overviewRes = await route(new Request(`${homeOrigin}/_tendril/account/overview`, { headers: { Cookie: homeCookie } }), env);
    expect(overviewRes.status).toBe(200);
    const overview = await overviewRes.json() as {
      account: { subdomainAllowed: boolean };
      pages: Array<{ id: string; subdomain: string | null }>;
    };
    const pausedRow = overview.pages.find(p => p.id === h.id);
    expect(pausedRow?.subdomain).toBe("my-kitchen");
    expect(overview.account.subdomainAllowed).toBe(false);

    // Removing a paused subdomain still works even while on Free
    const removeRes = await route(new Request(`${BASE}/api/agent/pages/${h.id}/subdomain`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${h.token}` },
    }), env);
    expect(removeRes.status).toBe(200);
    expect(await removeRes.json()).toMatchObject({ subdomain: null, page_url: fallbackUrl });
  });

  it("supports bare domains for signed-in owners and public pages on both named and generated subdomains", async () => {
    const h = await create({ name: "Bare Domain App" });
    await applyPlanToAccount(env, h.account!, "pro");
    const baseDomain = env.PAGE_BASE_DOMAIN;

    // Assign a named subdomain
    const setRes = await route(new Request(`${BASE}/api/agent/pages/${h.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "bare-demo" }),
    }), env);
    expect(setRes.status).toBe(200);

    // 1. Private page on named bare domain: unauthenticated GET / redirects to /auth/page?tendril=...&bare=1&host=...
    const unauthBare = await route(new Request(`https://bare-demo.${baseDomain}/`), env);
    expect(unauthBare.status).toBe(302);
    expect(unauthBare.headers.get("Location")).toBe(`${BASE}/auth/page?tendril=${h.id}&bare=1&host=bare-demo.${baseDomain}`);

    // Another account cannot sign into a private bare domain -> 403
    const stranger = await createAccountSession(`stranger-${crypto.randomUUID()}@example.test`);
    const strangerAuth = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&bare=1&host=bare-demo.${baseDomain}`, {
      headers: { Cookie: stranger.session },
    }), env);
    expect(strangerAuth.status).toBe(403);

    // Signed-in owner completes bare-domain auth round-trip
    const ownerAuth = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&bare=1&host=bare-demo.${baseDomain}`, {
      headers: { Cookie: h.session! },
    }), env);
    expect(ownerAuth.status).toBe(303);
    const bareRedeemUrl = ownerAuth.headers.get("Location")!;
    expect(bareRedeemUrl).toMatch(new RegExp(`^https://bare-demo\\.${baseDomain.replace(/\./g, "\\.")}/_tendril/auth/session\\?code=`));

    const bareRedeemed = await route(new Request(bareRedeemUrl), env);
    expect(bareRedeemed.status).toBe(303);
    expect(bareRedeemed.headers.get("Location")).toBe(`https://bare-demo.${baseDomain}/`);
    const bareCookie = bareRedeemed.headers.get("Set-Cookie")!.split(";")[0]!;

    // Owner accesses bare root, /_tendril/info, /_tendril/manage, and /_tendril/sw.js (scope "/")
    const bareHome = await route(new Request(`https://bare-demo.${baseDomain}/`, { headers: { Cookie: bareCookie } }), env);
    expect(bareHome.status).toBe(200);
    const bareInfo = await route(new Request(`https://bare-demo.${baseDomain}/_tendril/info`, { headers: { Cookie: bareCookie } }), env);
    expect(bareInfo.status).toBe(200);
    expect(await bareInfo.json()).toMatchObject({ id: h.id, base: "/" });

    const bareSw = await route(new Request(`https://bare-demo.${baseDomain}/_tendril/sw.js`, { headers: { Cookie: bareCookie } }), env);
    expect(bareSw.status).toBe(200);
    expect(bareSw.headers.get("Service-Worker-Allowed")).toBe("/");

    // 2. Standard gibberish subdomain ALSO supports bare domain for signed-in owner!
    const fallbackBareHome = await route(new Request(`https://${h.id}.${baseDomain}/`, {
      headers: ownerHeaders(h.page_url),
    }), env);
    expect(fallbackBareHome.status).toBe(200);

    const fallbackBareUnauth = await route(new Request(`https://${h.id}.${baseDomain}/`), env);
    expect(fallbackBareUnauth.status).toBe(302);
    expect(fallbackBareUnauth.headers.get("Location")).toBe(`${BASE}/auth/page?tendril=${h.id}&bare=1`);

    // 3. Public page (`open_readers = true`): anonymous visitors open bare domain directly (both named & generated)!
    await inDO(h.id, (t) => {
      t.db.set("open_readers", true);
    });
    const publicNamedBare = await route(new Request(`https://bare-demo.${baseDomain}/`), env);
    expect(publicNamedBare.status).toBe(200);

    const publicGibberishBare = await route(new Request(`https://${h.id}.${baseDomain}/`), env);
    expect(publicGibberishBare.status).toBe(200);

    // Owner-only management remains forbidden for anonymous visitors on public bare domain
    const publicManageDenied = await route(new Request(`https://bare-demo.${baseDomain}/_tendril/manage`), env);
    expect(publicManageDenied.status).toBe(403);

    // Owner managing via /_tendril/manage on bare domain can update the subdomain via form POST
    const formUpdate = await route(new Request(`https://bare-demo.${baseDomain}/_tendril/manage`, {
      method: "POST",
      headers: {
        Cookie: bareCookie,
        Origin: `https://bare-demo.${baseDomain}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action: "set-subdomain", subdomain: "renamed-board" }).toString(),
    }), env);
    expect(formUpdate.status).toBe(200);
    expect(await formUpdate.text()).toContain(`https://renamed-board.${baseDomain}/`);

    // New named subdomain serves the public bare page immediately
    const renamedBare = await route(new Request(`https://renamed-board.${baseDomain}/`), env);
    expect(renamedBare.status).toBe(200);
    // Old named subdomain is now free (404)
    const oldNamedGone = await route(new Request(`https://bare-demo.${baseDomain}/`), env);
    expect(oldNamedGone.status).toBe(404);
  });

  it("atomically moves and swaps named subdomains between pages in the same account, enforcing agent grants and cross-account isolation", async () => {
    const pageA = await create({ name: "Page Alpha" });
    await applyPlanToAccount(env, pageA.account!, "pro");
    // Cap at 1 slot initially so we prove atomic move consumes 0 extra slots!
    await env.ACCOUNTS.prepare("UPDATE accounts SET subdomain_cap = 1 WHERE id = ?").bind(pageA.account!).run();

    // Create a second page B under the same agent & account
    const createB = await route(new Request(`${BASE}/api/agent/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pageA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Page Beta" }),
    }), env);
    expect(createB.status).toBe(201);
    const pageB = await createB.json() as { id: string; page_url: string };
    const baseDomain = env.PAGE_BASE_DOMAIN;

    // Bind `alpha-site` to Page A
    const bindA = await route(new Request(`${BASE}/api/agent/pages/${pageA.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${pageA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "alpha-site" }),
    }), env);
    expect(bindA.status).toBe(200);

    // Without reassign: true, assigning `alpha-site` to Page B returns 409 with `owned_by_account: true`
    const conflictSameAccount = await route(new Request(`${BASE}/api/agent/pages/${pageB.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${pageA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "alpha-site" }),
    }), env);
    expect(conflictSameAccount.status).toBe(409);
    expect(await conflictSameAccount.json()).toMatchObject({
      error: { code: "subdomain_in_use", existing_tendril_id: pageA.id, owned_by_account: true },
    });

    // With reassign: true, `alpha-site` moves atomically from Page A -> Page B (even at 1/1 quota cap!)
    const moved = await route(new Request(`${BASE}/api/agent/pages/${pageB.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${pageA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "alpha-site", reassign: true }),
    }), env);
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({
      id: pageB.id,
      subdomain: "alpha-site",
      previous_tendril_id: pageA.id,
      bare_url: `https://alpha-site.${baseDomain}/`,
    });

    // Verify Page A's DO mirror was cleared and Page B's DO mirror holds `alpha-site`
    const infoA = await (await route(new Request(`${BASE}/api/agent/pages/${pageA.id}`, {
      headers: { Authorization: `Bearer ${pageA.token}` },
    }), env)).json() as { subdomain: string | null };
    const infoB = await (await route(new Request(`${BASE}/api/agent/pages/${pageB.id}`, {
      headers: { Authorization: `Bearer ${pageA.token}` },
    }), env)).json() as { subdomain: string | null };
    expect(infoA.subdomain).toBeNull();
    expect(infoB.subdomain).toBe("alpha-site");

    // Raise cap to 2, assign `beta-site` to Page A, then atomically SWAP `alpha-site` <-> `beta-site` via UI endpoint
    await env.ACCOUNTS.prepare("UPDATE accounts SET subdomain_cap = 2 WHERE id = ?").bind(pageA.account!).run();
    const bindABeta = await route(new Request(`${BASE}/dashboard/domains/subdomains`, {
      method: "POST",
      headers: { Cookie: pageA.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ tendril_id: pageA.id, subdomain: "beta-site" }),
    }), env);
    expect(bindABeta.status).toBe(200);

    // /dashboard/domains renders inline Move / swap controls for both pages
    const domainsHtml = await (await route(new Request(`${BASE}/dashboard/domains`, {
      headers: { Cookie: pageA.session! },
    }), env)).text();
    expect(domainsHtml).toContain("Move / swap page");
    expect(domainsHtml).toContain("swap with alpha-site");

    // Swap: move `alpha-site` onto Page A with swap: true -> Page A gets `alpha-site`, Page B gets `beta-site`!
    const swapped = await route(new Request(`${BASE}/dashboard/domains/subdomains`, {
      method: "POST",
      headers: { Cookie: pageA.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ tendril_id: pageA.id, subdomain: "alpha-site", reassign: true, swap: true }),
    }), env);
    expect(swapped.status).toBe(200);
    expect(await swapped.json()).toMatchObject({
      id: pageA.id,
      subdomain: "alpha-site",
      previous_tendril_id: pageB.id,
      swapped_subdomain: "beta-site",
    });

    const afterA = await (await route(new Request(`${BASE}/api/agent/pages/${pageA.id}`, {
      headers: { Authorization: `Bearer ${pageA.token}` },
    }), env)).json() as { subdomain: string | null };
    const afterB = await (await route(new Request(`${BASE}/api/agent/pages/${pageB.id}`, {
      headers: { Authorization: `Bearer ${pageA.token}` },
    }), env)).json() as { subdomain: string | null };
    expect(afterA.subdomain).toBe("alpha-site");
    expect(afterB.subdomain).toBe("beta-site");

    // Public routing immediately reflects the swap (both pages open on their new names!)
    await inDO(pageA.id, (t) => { t.db.set("open_readers", true); });
    await inDO(pageB.id, (t) => { t.db.set("open_readers", true); });
    const routeAlpha = await route(new Request(`https://alpha-site.${baseDomain}/_tendril/info`), env);
    const routeBeta = await route(new Request(`https://beta-site.${baseDomain}/_tendril/info`), env);
    expect((await routeAlpha.json() as { id: string }).id).toBe(pageA.id);
    expect((await routeBeta.json() as { id: string }).id).toBe(pageB.id);

    // Security check 1: Another account CANNOT hijack `alpha-site` even with `reassign: true, swap: true`
    const otherAcc = await create({ name: "Other Account Page" });
    await applyPlanToAccount(env, otherAcc.account!, "pro");
    const crossAccountAttempt = await route(new Request(`${BASE}/api/agent/pages/${otherAcc.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${otherAcc.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "alpha-site", reassign: true, swap: true }),
    }), env);
    expect(crossAccountAttempt.status).toBe(409);

    // Security check 2: An agent without grant on Page A cannot reassign `alpha-site` onto Page B
    await env.ACCOUNTS.prepare("DELETE FROM agent_grants WHERE page_id = ?").bind(pageA.id).run();
    const ungrantedMove = await route(new Request(`${BASE}/api/agent/pages/${pageB.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${pageA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "alpha-site", reassign: true }),
    }), env);
    expect(ungrantedMove.status).toBe(403);

    // Move onto an already named destination using the owning account.
    const move = await route(new Request(`${BASE}/dashboard/domains/subdomains`, {
      method: "POST",
      headers: { Cookie: pageA.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ tendril_id: pageB.id, subdomain: "alpha-site", reassign: true }),
    }), env);
    expect(move.status).toBe(200);
    expect(await move.json()).toMatchObject({ subdomain: "alpha-site", previous_tendril_id: pageA.id });
    const rows = await env.ACCOUNTS.prepare("SELECT subdomain, tendril_id FROM page_subdomains WHERE tendril_id IN (?, ?)")
      .bind(pageA.id, pageB.id).all();
    expect(rows.results).toEqual([{ subdomain: "alpha-site", tendril_id: pageB.id }]);
  });

  it("grants collision-free semantic <slug>-<id4> subdomains on Free tier without consuming paid vanity slots, and skips them in Paranoid Mode", async () => {
    const baseDomain = env.PAGE_BASE_DOMAIN;
    const h = await create({ name: "Seed Page" });

    // Create a second page with semantic_subdomain: true on a Free account
    const createdRes = await route(new Request(`${BASE}/api/agent/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Tendriller Hub", slug: "tendriller-hub", semantic_subdomain: true }),
    }), env);
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as { id: string; subdomain?: string; bare_url?: string };
    expect(created.subdomain).toBe(`tendriller-hub-${created.id.slice(0, 4)}`);
    expect(created.bare_url).toBe(`https://tendriller-hub-${created.id.slice(0, 4)}.${baseDomain}/`);

    // Bare root URL routes cleanly on Free tier without 402/pause!
    await inDO(created.id, (t) => { t.db.set("open_readers", true); });
    const bareInfo = await route(new Request(`https://${created.subdomain}.${baseDomain}/_tendril/info`), env);
    expect(bareInfo.status).toBe(200);
    expect((await bareInfo.json() as { id: string }).id).toBe(created.id);

    expect(await isAllowedPageHost(env, `${created.subdomain}.${baseDomain}`, created.id)).toBe(`${created.subdomain}.${baseDomain}`);
    expect(await isAllowedPageHost(env, `${created.subdomain}.${baseDomain}`, h.id)).toBeNull();

    // Assigning a clean vanity name without -<id4> is still gated on Free tier (402)
    const vanityAttempt = await route(new Request(`${BASE}/api/agent/pages/${created.id}/subdomain`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: "tendriller-hub" }),
    }), env);
    expect(vanityAttempt.status).toBe(402);

    // Paranoid Mode accounts automatically keep opaque random subdomains even when semantic_subdomain: true
    await env.ACCOUNTS.prepare("UPDATE accounts SET default_paranoid = 1 WHERE id = ?").bind(h.account!).run();
    const paranoidRes = await route(new Request(`${BASE}/api/agent/pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Private Medical Log", slug: "medical-log", semantic_subdomain: true }),
    }), env);
    expect(paranoidRes.status).toBe(201);
    const paranoidPage = await paranoidRes.json() as { id: string; subdomain?: string; bare_url?: string };
    expect(paranoidPage.subdomain ?? null).toBeNull();
    expect(paranoidPage.bare_url).toBe(`https://${paranoidPage.id}.${baseDomain}/`);
  });
});

it("repairs an interrupted clear and ignores a late mirror delivery", async () => {
  const page = await create({ name: "Mirror repair" });
  await applyPlanToAccount(env, page.account!, "pro");
  await setPageSubdomain(env, page.account!, page.id, "repair-first", "test");
  const oldRevision = await inDO(page.id, t => t.db.get<number>("subdomain_revision", 0));
  await env.ACCOUNTS.prepare("DELETE FROM page_subdomains WHERE tendril_id = ?").bind(page.id).run();
  expect(await inDO(page.id, t => t.activeSubdomain())).toBe("repair-first");
  await reconcileSubdomainMirrors(env);
  expect(await inDO(page.id, t => t.activeSubdomain())).toBeNull();
  const stub = env.TENDRIL.get(env.TENDRIL.idFromName(page.id));
  const result = await stub.fetch("https://tendril.internal/account/subdomain", {
    method: "POST", headers: { "Content-Type": "application/json", "x-account-id": page.account! },
    body: JSON.stringify({ subdomain: "repair-first", revision: oldRevision }),
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ subdomain: null });
  expect(await env.ACCOUNTS.prepare("SELECT revision FROM subdomain_mirror_queue WHERE tendril_id = ?").bind(page.id).first()).toBeNull();
});

it("scopes sharedStaticHost and sharedStaticOrigin to PAGE_HOST_SUFFIX for staging and previews", async () => {
  const { sharedStaticHost, sharedStaticOrigin } = await import("../src/urls");
  const prod = { ...env, PUBLIC_BASE: "https://tendriller.dev", PAGE_BASE_DOMAIN: "tendriller.site", PAGE_HOST_SUFFIX: "" };
  expect(sharedStaticHost(prod)).toBe("static.tendriller.site");
  expect(sharedStaticOrigin(prod, new URL("https://notes.tendriller.site/"))).toBe("https://static.tendriller.site");
  expect(sharedStaticOrigin(prod, new URL("https://static.tendriller.site/"))).toBeNull();
  expect(sharedStaticOrigin(prod, new URL("https://preview-abc.tendriller.site/"))).toBeNull();
  expect(sharedStaticOrigin(prod, new URL("https://custom.example.com/"))).toBeNull();

  const staging = { ...env, PUBLIC_BASE: "https://staging.tendriller.dev", PAGE_BASE_DOMAIN: "tendriller.dev", PAGE_HOST_SUFFIX: "--p-9a9a9a9a9a9a" };
  expect(sharedStaticHost(staging)).toBe("static--p-9a9a9a9a9a9a.tendriller.dev");
  expect(sharedStaticOrigin(staging, new URL("https://notes--p-9a9a9a9a9a9a.tendriller.dev/"))).toBe("https://static--p-9a9a9a9a9a9a.tendriller.dev");
  expect(sharedStaticOrigin(staging, new URL("https://static--p-9a9a9a9a9a9a.tendriller.dev/"))).toBeNull();
  expect(sharedStaticOrigin(staging, new URL("https://notes.tendriller.dev/"))).toBeNull();
  expect(sharedStaticHost({ ...staging, PAGE_HOST_SUFFIX: "bad" })).toBeNull();

  const res = await route(new Request("https://static--p-9a9a9a9a9a9a.tendriller.dev/_tendril/sdk/core-browser-owner.mjs"), staging);
  expect(res.status).toBe(200);
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
});

it("never sends the script a worker starts from to the shared origin", async () => {
  const staging = { ...env, PUBLIC_BASE: "https://staging.tendriller.dev", PAGE_BASE_DOMAIN: "tendriller.dev", PAGE_HOST_SUFFIX: "--p-9a9a9a9a9a9a" };
  const { id } = await create({ name: "Worker scripts" });
  // What a page asks its own origin for, and by which kind of fetch
  const asked = (dest: string, mode: string) => route(new Request(`https://${id}--p-9a9a9a9a9a9a.tendriller.dev/_tendril/sdk/core-browser-owner.mjs`,
    { headers: { "Sec-Fetch-Dest": dest, "Sec-Fetch-Mode": mode } }), staging);
  // What a verified page's worker imports: its policy runs only this origin's copy
  const own = await route(new Request(`https://${id}--p-9a9a9a9a9a9a.tendriller.dev/_tendril/sdk/core-browser-owner.mjs?own`,
    { headers: { "Sec-Fetch-Dest": "worker", "Sec-Fetch-Mode": "cors" } }), staging);
  expect(own.status).toBe(200);
  // `new Worker(url, { type: "module" })`: no redirect to another origin is followed
  expect((await asked("worker", "same-origin")).status).toBe(200);
  // A module script and a worker's import cross origins with CORS
  for (const dest of ["script", "worker"]) {
    const moved = await asked(dest, "cors");
    expect([moved.status, moved.headers.get("Location")]).toEqual([302, "https://static--p-9a9a9a9a9a9a.tendriller.dev/_tendril/sdk/core-browser-owner.mjs"]);
  }
});
