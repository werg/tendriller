import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { route } from "../src/router";
import { applyPlanToAccount, getAccountEntitlements, PAST_DUE_GRACE_MS, recordAccountUsage } from "../src/billing/entitlements";
import { getAccountBillingData } from "../src/billing/routes";
import { archivePage, freeArchivedHostData, lifecycleUsage } from "../src/page-lifecycle";
import { signStandardWebhook } from "../src/billing/polar";
import { reconcileBillingAndUsage } from "../src/billing/usage-sync";
import { estimateOverageCents, GB, PLANS } from "../src/billing/plans";
import { createPremiumGrant, revokePremiumGrant } from "../src/billing/premium-grants";
import { BASE, create, req } from "./helpers";

const WEBHOOK_SECRET = "whsec_dGVzdF9wb2xhcl9zZWNyZXRfMTIzNDU2Nzg5MA==";
const PRODUCTS = JSON.stringify({
  pro_month: "prod_pro_m",
  pro_year: "prod_pro_y",
  team_month: "prod_team_m",
  team_year: "prod_team_y",
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function sendSignedWebhook(
  customEnv: typeof env,
  payload: unknown,
  opts: { id?: string; timestampSec?: number; secret?: string; signatureOverride?: string } = {},
) {
  const raw = JSON.stringify(payload);
  const id = opts.id ?? `msg_${crypto.randomUUID()}`;
  const ts = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  const sig = opts.signatureOverride ?? await signStandardWebhook(id, ts, raw, opts.secret ?? WEBHOOK_SECRET);
  return route(new Request(`${BASE}/api/webhooks/polar`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": sig,
    },
    body: raw,
  }), customEnv);
}

describe("Pricing, self-host, and Polar.sh MoR billing", () => {
  it("lets the pricing page submit its checkout forms to Polar", async () => {
    const pricing = await req("/pricing", { anonymous: true });
    expect(pricing.status).toBe(200);
    expect(pricing.headers.get("Content-Security-Policy")).toContain("form-action 'self' https://polar.sh https://*.polar.sh");
  });

  it("estimates overage past the account's own allowance, which is what it is billed past", () => {
    const usage = { mediaBytes: 200 * GB, mcpCalls: 0 };
    expect(estimateOverageCents("pro", usage).mediaOverageBytes).toBe(100 * GB);
    expect(estimateOverageCents("pro", usage, { media_bytes_cap: 250 * GB }).totalCents).toBe(0);
    expect(estimateOverageCents("pro", usage, { media_bytes_cap: 50 * GB }).mediaOverageBytes).toBe(150 * GB);
  });

  it("exposes live account plan, quotas, and usage on GET /api/agent", async () => {
    const h = await create();
    const res = await req("/api/agent", {
      anonymous: true,
      headers: { Authorization: `Bearer ${h.token}` },
    });
    expect(res.status).toBe(200);
    const data = await res.json() as { account: Record<string, unknown> };
    expect(data.account).toMatchObject({
      claimed: true,
      plan: "free",
      billingUrl: `${BASE}/dashboard/billing`,
      pricingUrl: `${BASE}/pricing`,
      selfHostUrl: `${BASE}/self-host`,
      quotas: expect.objectContaining({ activePages: 20, residents: 20, agents: 5, sfuEnabled: true, customDomains: 0 }),
      usage: expect.objectContaining({ mcpCalls: 0, mediaBytes: 0 }),
    });
  });

  it("verifies Polar Standard Webhooks HMAC signatures, rejects tampering/replay, and deduplicates events", async () => {
    const h = await create();
    const billingEnv = {
      ...env,
      POLAR_ACCESS_TOKEN: "polar_test_tok",
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_PRODUCTS_JSON: PRODUCTS,
    };

    const subEvent = {
      type: "subscription.created",
      data: {
        id: "sub_001",
        customer_id: "cus_001",
        product_id: "prod_pro_m",
        status: "active",
        recurring_interval: "month",
        current_period_start: new Date().toISOString(),
        current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        customer: { id: "cus_001", external_id: h.account },
      },
    };

    // Tampered signature -> 403
    const badSig = await sendSignedWebhook(billingEnv, subEvent, { signatureOverride: "v1,deadbeef" });
    expect(badSig.status).toBe(403);

    // Stale timestamp (> 5 min) -> 400
    const stale = await sendSignedWebhook(billingEnv, subEvent, { timestampSec: Math.floor(Date.now() / 1000) - 600 });
    expect(stale.status).toBe(400);

    // Valid delivery -> upgrades account atomically to Pro
    const eventId = `msg_${crypto.randomUUID()}`;
    const ok = await sendSignedWebhook(billingEnv, subEvent, { id: eventId });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, handled: true, effectivePlan: "pro" });

    const ent = await getAccountEntitlements(billingEnv, h.account!);
    expect(ent.plan).toBe("pro");
    expect(ent.quotas.activePages).toBe(100);
    expect(ent.quotas.residents).toBe(100);
    expect(ent.quotas.mcpCallsPerMonth).toBe(PLANS.pro.quotas.mcpCallsPerMonth);
    expect(ent.quotas.sfuEnabled).toBe(true);

    // Duplicate webhook-id -> ignored idempotently
    const dup = await sendSignedWebhook(billingEnv, subEvent, { id: eventId });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ ok: true, duplicate: true, handled: false });
  });

  it("rolls back a failed webhook and ignores signed events older than the applied subscription", async () => {
    const h = await create();
    await applyPlanToAccount(env, h.account!, "pro");
    const billingEnv = { ...env, POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET, POLAR_PRODUCTS_JSON: PRODUCTS };
    const now = Date.now();
    const revocation = {
      type: "subscription.revoked", timestamp: new Date(now).toISOString(),
      data: { id: crypto.randomUUID(), product_id: "prod_pro_m", customer: { external_id: h.account } },
    };
    const id = `msg_${crypto.randomUUID()}`;
    const trigger = `fail_billing_${crypto.randomUUID().replaceAll("-", "")}`;
    // Fail the last write in the transaction, after updating the subscription and the caps.
    await env.ACCOUNTS.prepare(`CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_log
      WHEN NEW.subject = '${h.account}' AND NEW.actor = 'polar'
      BEGIN SELECT RAISE(ABORT, 'test_billing_rollback'); END`).run();
    try {
      expect((await sendSignedWebhook(billingEnv, revocation, { id })).status).toBe(500);
      expect(await env.ACCOUNTS.prepare("SELECT 1 FROM billing_events WHERE event_id = ?").bind(id).first()).toBeNull();
      expect(await env.ACCOUNTS.prepare("SELECT 1 FROM subscriptions WHERE account_id = ?").bind(h.account).first()).toBeNull();
      expect((await getAccountEntitlements(billingEnv, h.account!)).plan).toBe("pro");
    } finally {
      await env.ACCOUNTS.prepare(`DROP TRIGGER ${trigger}`).run();
    }

    const retry = await sendSignedWebhook(billingEnv, revocation, { id });
    expect(await retry.json()).toMatchObject({ handled: true, effectivePlan: "free" });
    const lateActivation = await sendSignedWebhook(billingEnv, {
      type: "subscription.active", timestamp: new Date(now - 1000).toISOString(),
      data: { ...revocation.data, status: "active" },
    });
    expect(await lateActivation.json()).toMatchObject({ handled: false });
    expect((await getAccountEntitlements(billingEnv, h.account!)).plan).toBe("free");
    expect(await env.ACCOUNTS.prepare("SELECT status FROM subscriptions WHERE account_id = ?").bind(h.account).first()).toEqual({ status: "revoked" });
  });

  it("applies 7-day past_due grace period and downgrades non-destructively without deleting existing pages", async () => {
    const h = await create();
    const billingEnv = {
      ...env,
      POLAR_ACCESS_TOKEN: "polar_test_tok",
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_PRODUCTS_JSON: PRODUCTS,
    };

    // Activate Pro and create 22 resident pages (> Free cap of 20)
    await sendSignedWebhook(billingEnv, {
      type: "subscription.active",
      data: {
        id: "sub_grace",
        customer_id: "cus_grace",
        product_id: "prod_pro_m",
        status: "active",
        customer: { id: "cus_grace", external_id: h.account },
      },
    });
    for (let i = 0; i < 22; i++) {
      await env.ACCOUNTS.prepare("INSERT INTO tendrils (id, owner_account, created_at, lifetime) VALUES (?, ?, ?, 'resident')")
        .bind(`g${String(i).padStart(2, "0")}${crypto.randomUUID().replace(/-/g, "").slice(0, 9).replace(/[^a-z2-7]/g, "a")}`, h.account!, Date.now()).run();
    }

    // Mark past_due -> stays Pro during 7-day grace window
    const pastDueRes = await sendSignedWebhook(billingEnv, {
      type: "subscription.updated",
      data: {
        id: "sub_grace",
        customer_id: "cus_grace",
        product_id: "prod_pro_m",
        status: "past_due",
        customer: { id: "cus_grace", external_id: h.account },
      },
    });
    expect(pastDueRes.status).toBe(200);
    const duringGrace = await getAccountEntitlements(billingEnv, h.account!);
    expect(duringGrace.plan).toBe("pro");
    expect(duringGrace.inGracePeriod).toBe(true);

    // Polar also emits customer.state_changed with empty active_subscriptions on past_due -> must preserve grace!
    const stateChanged = await sendSignedWebhook(billingEnv, {
      type: "customer.state_changed",
      data: { id: "cus_grace", external_id: h.account, active_subscriptions: [] },
    });
    expect(stateChanged.status).toBe(200);
    expect(await stateChanged.json()).toMatchObject({ ok: true, effectivePlan: "pro" });
    expect((await getAccountEntitlements(billingEnv, h.account!)).plan).toBe("pro");

    // After grace period elapses -> cron downgrades to Free non-destructively
    const afterGrace = await reconcileBillingAndUsage(billingEnv, Date.now() + PAST_DUE_GRACE_MS + 60_000);
    expect(afterGrace.expiredSubscriptions).toBeGreaterThanOrEqual(1);

    const postDowngrade = await getAccountEntitlements(billingEnv, h.account!);
    expect(postDowngrade.plan).toBe("free");
    expect(postDowngrade.quotas.residents).toBe(20);

    // All 22 existing resident pages still exist (never deleted on downgrade!)
    const existingResidents = await env.ACCOUNTS.prepare(
      "SELECT COUNT(*) AS n FROM tendrils WHERE owner_account = ? AND lifetime = 'resident' AND state = 'active'",
    ).bind(h.account!).first<{ n: number }>();
    expect(existingResidents!.n).toBeGreaterThanOrEqual(22);
  });

  it("supports /dashboard/billing PAYG toggle, removable spend cap, Polar checkout/portal, and metered usage flush", async () => {
    const h = await create();
    const billingEnv = {
      ...env,
      POLAR_ACCESS_TOKEN: "polar_test_tok",
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_PRODUCTS_JSON: PRODUCTS,
      POLAR_API_BASE: "https://polar.mock.test",
    };

    // Free account cannot enable PAYG -> 402
    const freePayg = await route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ payg_enabled: true }),
    }), billingEnv);
    expect(freePayg.status).toBe(402);

    // Upgrade account to Pro
    await applyPlanToAccount(billingEnv, h.account!, "pro");

    // Enable PAYG with $20 spend cap
    const setCap = await route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ payg_enabled: true, spend_cap_usd: 20 }),
    }), billingEnv);
    expect(setCap.status).toBe(200);
    expect(await setCap.json()).toEqual({ ok: true, payg_enabled: true, payg_spend_cap_cents: 2000 });

    // Disable spend cap completely (uncapped PAYG -> NULL)
    const disableCap = await route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ payg_enabled: true, uncapped: true }),
    }), billingEnv);
    expect(disableCap.status).toBe(200);
    expect(await disableCap.json()).toEqual({ ok: true, payg_enabled: true, payg_spend_cap_cents: null });

    // Dashboard billing page renders live meters and uncapped indicator
    const page = await route(new Request(`${BASE}/dashboard/billing`, {
      method: "GET",
      headers: { Cookie: h.session! },
    }), billingEnv);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("uncapped");

    // Mock Polar API for checkout, portal, and /v1/events/ingest
    const fetched: Array<{ url: string; body: { events?: unknown[] } | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      fetched.push({ url, body });
      if (url.endsWith("/v1/checkouts/")) {
        return new Response(JSON.stringify({ id: "chk_1", url: "https://polar.sh/checkout/chk_1" }), { status: 201 });
      }
      if (url.endsWith("/v1/customer-sessions/")) {
        return new Response(JSON.stringify({ customer_portal_url: "https://polar.sh/portal/sess_1" }), { status: 201 });
      }
      if (url.endsWith("/v1/events/ingest")) {
        return new Response(JSON.stringify({ inserted: body?.events?.length ?? 0 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const checkoutRes = await route(new Request(`${BASE}/dashboard/billing/checkout`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "203.0.113.5" },
      body: "plan=team&interval=year",
    }), billingEnv);
    expect(checkoutRes.status).toBe(303);
    expect(checkoutRes.headers.get("Location")).toBe("https://polar.sh/checkout/chk_1");
    expect(fetched[0]?.body).toMatchObject({
      products: ["prod_team_y"],
      external_customer_id: h.account,
      customer_ip_address: "203.0.113.5",
    });

    const portalRes = await route(new Request(`${BASE}/dashboard/billing/portal`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE },
    }), billingEnv);
    expect(portalRes.status).toBe(303);
    expect(portalRes.headers.get("Location")).toBe("https://polar.sh/portal/sess_1");

    // Record overage beyond Pro's included 100 GB media and its MCP calls and flush to Polar
    await recordAccountUsage(billingEnv, h.account!, {
      mediaBytes: 100 * GB + 500 * 1024 * 1024, // 500 MB overage
      mcpCalls: PLANS.pro.quotas.mcpCallsPerMonth! + 2_500, // 2,500 overage calls -> reports 2,000 chunk
    });
    const synced = await reconcileBillingAndUsage(billingEnv);
    // One event for each full 100 MB and each full 1,000 calls
    expect(synced.flushedEvents).toBe(7);
    const ingestEvents = fetched.find(f => f.url.endsWith("/v1/events/ingest"))?.body?.events;
    expect(ingestEvents).toHaveLength(7);
    expect(ingestEvents?.[0]).toMatchObject({ name: "media_egress_gb", external_customer_id: h.account, metadata: { megabytes: 100 } });
    expect(ingestEvents?.[5]).toMatchObject({ name: "mcp_overage_calls", external_customer_id: h.account, metadata: { calls: 1000 } });

    // Second reconciliation emits 0 duplicate events
    const second = await reconcileBillingAndUsage(billingEnv);
    expect(second.flushedEvents).toBe(0);
  });

  it("bills an overage once when its totals could not be saved after it was sent", async () => {
    const h = await create();
    const billingEnv = { ...env, POLAR_ACCESS_TOKEN: "polar_test_tok", POLAR_PRODUCTS_JSON: PRODUCTS, POLAR_API_BASE: "https://polar.mock.test" };
    await applyPlanToAccount(billingEnv, h.account!, "pro");
    await env.ACCOUNTS.prepare("UPDATE accounts SET payg_enabled = 1, payg_spend_cap_cents = NULL WHERE id = ?").bind(h.account!).run();

    // Polar keeps the first event of each external_id and skips the rest
    type Event = { external_id: string; external_customer_id: string; metadata: { calls?: number } };
    const taken = new Map<string, Event>();
    let sent = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const { events } = JSON.parse(String(init?.body)) as { events: Event[] };
      for (const event of events.filter(e => e.external_customer_id === h.account)) {
        sent++;
        if (!taken.has(event.external_id)) taken.set(event.external_id, event);
      }
      return new Response(JSON.stringify({ inserted: events.length }), { status: 200 });
    });
    const billed = () => [...taken.values()].reduce((sum, event) => sum + (event.metadata.calls ?? 0), 0);
    const reported = async () => (await env.ACCOUNTS.prepare("SELECT reported_mcp_overage_calls AS n FROM usage_periods WHERE account_id = ?")
      .bind(h.account!).first<{ n: number }>())!.n;

    await recordAccountUsage(billingEnv, h.account!, { mcpCalls: PLANS.pro.quotas.mcpCallsPerMonth! + 2_500 });
    const failing = new Proxy(env.ACCOUNTS, {
      get(db, key) {
        if (key === "batch" && sent > 0) return async () => { throw new Error("D1 is not available"); };
        const value = Reflect.get(db, key) as unknown;
        return typeof value === "function" ? value.bind(db) : value;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await reconcileBillingAndUsage({ ...billingEnv, ACCOUNTS: failing });
    expect(logged).toHaveBeenCalledWith("Billing reconciliation error", expect.any(Error));
    logged.mockRestore();
    expect([sent, billed(), await reported()]).toEqual([2, 2_000, 0]);

    // More is used before the next run, which sends the unsaved chunks again with the new ones
    await recordAccountUsage(billingEnv, h.account!, { mcpCalls: 1_700 });
    await reconcileBillingAndUsage(billingEnv);
    expect([sent, billed(), await reported()]).toEqual([6, 4_000, 4_000]);
  });

  it("reports what the last run of a month missed, by the plan and choice the month ended with", async () => {
    const h = await create(), account = h.account!;
    const billingEnv = { ...env, POLAR_ACCESS_TOKEN: "polar_test_tok", POLAR_PRODUCTS_JSON: PRODUCTS, POLAR_API_BASE: "https://polar.mock.test" };
    await applyPlanToAccount(billingEnv, account, "pro");
    await env.ACCOUNTS.prepare("UPDATE accounts SET payg_enabled = 1, payg_spend_cap_cents = NULL WHERE id = ?").bind(account).run();
    type Event = { external_id: string; external_customer_id: string; metadata: { calls?: number; period: string; plan: string } };
    const events: Event[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      events.push(...(JSON.parse(String(init?.body)) as { events: Event[] }).events.filter(event => event.external_customer_id === account));
      return new Response("{}", { status: 200 });
    });

    const now = Date.now(), today = new Date(now), included = PLANS.pro.quotas.mcpCallsPerMonth!;
    const monthEnd = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) - 1;
    const ended = new Date(monthEnd).toISOString().slice(0, 7);
    await recordAccountUsage(billingEnv, account, { mcpCalls: included + 1_000 }, monthEnd - 600_000);
    await reconcileBillingAndUsage(billingEnv, monthEnd - 500_000);
    expect(events.map(event => event.metadata.calls)).toEqual([1_000]);
    await recordAccountUsage(billingEnv, account, { mcpCalls: 2_500 }, monthEnd);

    // In the next month the account leaves its plan, and with it pay-as-you-go
    await applyPlanToAccount(billingEnv, account, "free");
    await recordAccountUsage(billingEnv, account, { mcpCalls: included + 5_000 }, now);
    await reconcileBillingAndUsage(billingEnv, now);
    await reconcileBillingAndUsage(billingEnv, now);
    expect(events.map(event => event.external_id)).toEqual([1_000, 2_000, 3_000].map(total => `tendriller:${ended}:mcp:${account}:${total}`));
    expect(events.every(event => event.metadata.period === ended && event.metadata.plan === "pro")).toBe(true);
  });

  it("never bills a month whose plan was not recorded", async () => {
    const h = await create(), account = h.account!;
    const billingEnv = { ...env, POLAR_ACCESS_TOKEN: "polar_test_tok", POLAR_PRODUCTS_JSON: PRODUCTS, POLAR_API_BASE: "https://polar.mock.test" };
    await applyPlanToAccount(billingEnv, account, "pro");
    await env.ACCOUNTS.prepare("UPDATE accounts SET payg_enabled = 1 WHERE id = ?").bind(account).run();
    const today = new Date(), ended = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) - 1;
    await recordAccountUsage(billingEnv, account, { mcpCalls: PLANS.pro.quotas.mcpCallsPerMonth! + 5_000 }, ended);
    // As the migration leaves the months before it
    await env.ACCOUNTS.prepare("UPDATE usage_periods SET plan = NULL, payg_enabled = 0 WHERE account_id = ?").bind(account).run();
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => { sent.push(String(init?.body)); return new Response("{}", { status: 200 }); });
    await reconcileBillingAndUsage(billingEnv);
    expect(sent.join()).not.toContain(account);
  });

  it.each(["pro", "team"] as const)("keeps paid %s checkout available during grant-only access", async plan => {
    const h = await create();
    const billingEnv = { ...env, POLAR_ACCESS_TOKEN: "polar_test_tok", POLAR_PRODUCTS_JSON: PRODUCTS, POLAR_API_BASE: "https://polar.mock.test" };
    const grant = { id: crypto.randomUUID(), accountId: h.account!, plan, expiresAt: Date.now() + 86_400_000, reason: "Checkout testing" };
    await createPremiumGrant(billingEnv, "operator:testing", grant);

    const page = await route(new Request(`${BASE}/dashboard/billing`, { headers: { Cookie: h.session! } }), billingEnv);
    expect(page.status).toBe(200);
    const html = await page.text();
    const checkoutForms = (html.match(/<form\b[^>]*action="\/dashboard\/billing\/checkout"[\s\S]*?<\/form>/g) ?? []);
    expect(checkoutForms).toHaveLength(4);
    for (const form of checkoutForms) expect(form).not.toMatch(/<button\b[^>]*\bdisabled\b/);
    expect(html).not.toContain("Current (");

    // Public /pricing must also keep the granted tier's checkout form available for grant-only users.
    const pricing = await route(new Request(`${BASE}/pricing`, { headers: { Cookie: h.session! } }), billingEnv);
    expect(pricing.status).toBe(200);
    const pricingHtml = await pricing.text();
    expect(pricingHtml).not.toContain("Current plan · Manage");
    expect(pricingHtml).toContain(`<input type="hidden" name="plan" value="${plan}">`);

    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      id: "chk_grant", url: "https://polar.sh/checkout/chk_grant",
    }), { status: 201 }));
    const checkout = await route(new Request(`${BASE}/dashboard/billing/checkout`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ plan, interval: "month" }),
    }), billingEnv);
    expect(checkout.status).toBe(303);
    expect(checkout.headers.get("Location")).toBe("https://polar.sh/checkout/chk_grant");
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ products: [`prod_${plan}_m`], external_customer_id: h.account });
    expect(await getAccountEntitlements(billingEnv, h.account!)).toMatchObject({
      billingPlan: "free", plan, premiumGrant: { id: grant.id }, subscription: null,
    });
  });

  it.each([
    { cap: 2000, ending: "revocation" },
    { cap: null, ending: "expiry" },
  ] as const)("allows saved PAYG opt-out during a grant and keeps it off after $ending (cap $cap)", async ({ cap, ending }) => {
    const h = await create();
    const billingEnv = { ...env, POLAR_ACCESS_TOKEN: "polar_test_tok", POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET, POLAR_PRODUCTS_JSON: PRODUCTS };
    const activated = await sendSignedWebhook(billingEnv, {
      type: "subscription.active",
      data: {
        id: `sub_${crypto.randomUUID()}`, product_id: "prod_pro_y", status: "active",
        recurring_interval: "year", customer: { external_id: h.account },
      },
    });
    expect(activated.status).toBe(200);
    const setPreference = (body: unknown) => route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    }), billingEnv);
    expect((await setPreference({ payg_enabled: true, spend_cap_cents: cap })).status).toBe(200);
    const grant = { id: crypto.randomUUID(), accountId: h.account!, plan: "team" as const, expiresAt: Date.now() + 60_000, reason: "PAYG preference testing" };
    await createPremiumGrant(billingEnv, "operator:testing", grant);
    expect(await getAccountEntitlements(billingEnv, h.account!)).toMatchObject({ billingPlan: "pro", plan: "team", paygEnabled: false });
    expect(await env.ACCOUNTS.prepare("SELECT payg_enabled FROM accounts WHERE id = ?").bind(h.account).first()).toEqual({ payg_enabled: 1 });

    const dashboard = () => route(new Request(`${BASE}/dashboard/billing`, { headers: { Cookie: h.session! } }), billingEnv);
    const html = await (await dashboard()).text();
    expect(html).toContain("Pay-as-you-go overage is paused");
    expect(html).toContain("Your saved opt-in will resume");
    expect(html).toContain("Turn off saved pay-as-you-go");
    const paygForm = html.match(/<form\b[^>]*action="\/dashboard\/billing\/payg"[\s\S]*?<\/form>/)?.[0];
    expect(paygForm).toContain('name="payg_enabled" value="0"');
    expect(paygForm).not.toMatch(/<button\b[^>]*\bdisabled\b/);
    expect(html).toContain('value="pro"><input type="hidden" name="interval" value="year"><button type="submit" class="secondary block" disabled>Current plan · yearly</button>');
    expect(html).toContain('value="team"><input type="hidden" name="interval" value="year"><button type="submit" class="secondary block">$480 / year');
    expect(html.match(/Current plan ·/g)).toHaveLength(1);
    expect((await setPreference({ payg_enabled: true })).status).toBe(402);

    // Submit the opt-out form without a cap field, preserving the saved cap.
    const optedOut = await route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: "payg_enabled=0",
    }), billingEnv);
    expect(optedOut.status).toBe(303);
    expect(optedOut.headers.get("Location")).toBe("/dashboard/billing?saved=1");
    expect(await env.ACCOUNTS.prepare("SELECT payg_enabled, payg_spend_cap_cents FROM accounts WHERE id = ?").bind(h.account).first())
      .toEqual({ payg_enabled: 0, payg_spend_cap_cents: cap });
    expect(await (await dashboard()).text()).not.toContain("Turn off saved pay-as-you-go");

    if (ending === "revocation") await revokePremiumGrant(billingEnv, "operator:testing", grant.id, "Testing complete");
    else vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt + 1);
    expect(await getAccountEntitlements(billingEnv, h.account!)).toMatchObject({ plan: "pro", premiumGrant: null, paygEnabled: false, paygSpendCapCents: cap });
    const afterGrant = await (await dashboard()).text();
    expect(afterGrant).not.toContain("Pay-as-you-go overage is paused");
    expect(afterGrant.match(/<input\b[^>]*name="payg_enabled"[^>]*>/)?.[0]).toBeDefined();
    expect(afterGrant.match(/<input\b[^>]*name="payg_enabled"[^>]*>/)?.[0]).not.toContain("checked");
  });

  it("does not clobber a concurrently saved spend cap when a PAYG update omits the cap field", async () => {
    const h = await create();
    await applyPlanToAccount(env, h.account!, "pro");
    // Start uncapped (NULL) with PAYG enabled.
    await env.ACCOUNTS.prepare("UPDATE accounts SET payg_enabled = 1, payg_spend_cap_cents = NULL WHERE id = ?")
      .bind(h.account).run();

    // Begin a request omitting the cap field whose body streams in after another request saves a $20 cap.
    let releaseBody!: () => void;
    let bodyReading!: () => void;
    const bodyStarted = new Promise<void>(resolve => { bodyReading = resolve; });
    const bodyGate = new Promise<void>(resolve => { releaseBody = resolve; });
    const encoder = new TextEncoder();
    const delayedStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        bodyReading();
        await bodyGate;
        controller.enqueue(encoder.encode(JSON.stringify({ payg_enabled: false })));
        controller.close();
      },
    });
    const staleReq = route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: delayedStream,
      // @ts-expect-error duplex is required by Request with ReadableStream body
      duplex: "half",
    }), env);

    await bodyStarted;
    const concurrentCap = await route(new Request(`${BASE}/dashboard/billing/payg`, {
      method: "POST",
      headers: { Cookie: h.session!, Origin: BASE, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ payg_enabled: true, spend_cap_cents: 2000 }),
    }), env);
    expect(concurrentCap.status).toBe(200);
    expect(await concurrentCap.json()).toEqual({ ok: true, payg_enabled: true, payg_spend_cap_cents: 2000 });

    releaseBody();
    const staleRes = await staleReq;
    expect(staleRes.status).toBe(200);
    expect(await staleRes.json()).toEqual({ ok: true, payg_enabled: false, payg_spend_cap_cents: 2000 });
    expect(await env.ACCOUNTS.prepare("SELECT payg_enabled, payg_spend_cap_cents FROM accounts WHERE id = ?").bind(h.account).first())
      .toEqual({ payg_enabled: 0, payg_spend_cap_cents: 2000 });
  });

  it("excludes complimentary usage from billing dashboard quota meters after a grant ends", async () => {
    const h = await create();
    const grant = { id: crypto.randomUUID(), accountId: h.account!, plan: "team" as const, expiresAt: Date.now() + 60_000, reason: "Meter display test" };
    await createPremiumGrant(env, "operator:testing", grant);
    await recordAccountUsage(env, h.account!, { mcpCalls: 500, mediaBytes: 3 * GB });
    await revokePremiumGrant(env, "operator:testing", grant.id, "Done");

    const res = await route(new Request(`${BASE}/dashboard/billing`, { headers: { Cookie: h.session! } }), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("500 complimentary calls excluded");
    expect(html).toContain("3.0 GB complimentary excluded");
  });

  it("keeps signed-in users on / with a prominent /home CTA, redirects /home to Personal Home, and frees archived storage", async () => {
    const h = await create();

    // Signed-in GET / -> 200 landing page with conspicuous /home CTA (no cross-domain auto-redirect!)
    const rootRes = await route(new Request(`${BASE}/`, {
      method: "GET",
      headers: { Cookie: h.session! },
    }), env);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("Vary")).toBe("Cookie");

    // Signed-out GET /home -> 302 to /auth?return_to=%2Fhome
    const anonHome = await route(new Request(`${BASE}/home`, { method: "GET" }), env);
    expect(anonHome.status).toBe(302);
    expect(anonHome.headers.get("Location")).toBe("/auth?return_to=%2Fhome");

    // Signed-in GET /home -> 302 to the account access choice, with Vary: Cookie
    const homeRedirect = await route(new Request(`${BASE}/home`, {
      method: "GET",
      headers: { Cookie: h.session! },
    }), env);
    expect(homeRedirect.status).toBe(302);
    expect(homeRedirect.headers.get("Location")).toBe("/dashboard/access");
    expect(homeRedirect.headers.get("Vary")).toBe("Cookie");

    // Signed-in GET /auth -> 302 requested return_to
    const authRes = await route(new Request(`${BASE}/auth?return_to=%2Fdashboard%2Fbilling`, {
      method: "GET",
      headers: { Cookie: h.session! },
    }), env);
    expect(authRes.status).toBe(302);
    expect(authRes.headers.get("Location")).toBe("/dashboard/billing");

    // Active vs archived storage split + one-click freeArchivedHostData
    await applyPlanToAccount(env, h.account!, "unlimited");
    await env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = 4096 WHERE id = ?").bind(h.id).run();
    await archivePage(env, h.account!, h.id, { reason: "owner", by: `owner:${h.account}` });
    const usageBefore = await lifecycleUsage(env, h.account!);
    expect(usageBefore.storage.active).toBe(0);
    expect(usageBefore.storage.archived).toBe(4096);
    expect(usageBefore.storage.archivedHostDataPages).toBe(1);

    const billingSplit = await getAccountBillingData(env, h.account!, null);
    expect(billingSplit.planName).toBe("Unlimited");
    expect(billingSplit.usage.activeStorageBytes).toBe(0);
    expect(billingSplit.usage.archivedStorageBytes).toBe(4096);

    const freed = await freeArchivedHostData(env, h.account!, `owner:${h.account}`);
    expect(freed.freedCount).toBe(1);
    expect(freed.freedBytes).toBe(4096);
    const usageAfter = await lifecycleUsage(env, h.account!);
    expect(usageAfter.storage.archived).toBe(0);
    expect(usageAfter.storage.archivedHostDataPages).toBe(0);
  });
});
