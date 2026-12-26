import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyPlanToAccount } from "../src/billing/entitlements";
import { PLANS } from "../src/billing/plans";
import { registerAccountAgent } from "../src/agents";
import { HOUR } from "../src/limits";
import { create, inDO, req, stub, testPublicKey, testWrapKey } from "./helpers";

describe("Per-tier quotas, cost guardrails, and coalesced metering", () => {
  it("enforces Free agent cap (5) with structured quota_exceeded error and unlocks more on Pro", async () => {
    const h = await create();
    // Account already has 1 creator agent from `create()`. Register 4 more -> hits Free cap of 5.
    for (const handle of ["bot-two", "bot-three", "bot-four", "bot-five"]) {
      await registerAccountAgent(env, h.account!, handle, testPublicKey(), testWrapKey());
    }

    await expect(
      registerAccountAgent(env, h.account!, "bot-six", testPublicKey(), testWrapKey()),
    ).rejects.toMatchObject({
      status: 429,
      code: "quota_exceeded",
      extra: expect.objectContaining({
        quota: "agents",
        plan: "free",
        limit: 5,
        upgradeUrl: expect.stringContaining("/dashboard/billing"),
        selfHostUrl: expect.stringContaining("/self-host"),
      }),
    });

    // Upgrading to Pro allows registering additional workspace agents.
    await applyPlanToAccount(env, h.account!, "pro");
    const sixth = await registerAccountAgent(env, h.account!, "bot-six", testPublicKey(), testWrapKey());
    expect(sixth.agent.handle).toBe("bot-six");
  });

  it("enforces per-page guest cap on Free with structured quota_exceeded", async () => {
    const h = await create();
    // Age past the 7-day young-page visitor-burst anti-phishing hold so this tests the tier guest cap cleanly.
    const link = await inDO(h.id, t => {
      t.db.set("created_at", t.now() - 8 * 24 * HOUR);
      return t.createLink("guest", "Friends", null);
    });
    const guestCap = PLANS.free.quotas.guestsPerPage!;

    for (let i = 0; i < guestCap; i++) {
      const res = await stub(h.id).fetch(new Request("https://tendril.internal/claim/guest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-tendril-key": link.key },
        body: JSON.stringify({ account_id: `guest_acc_${i}`, identities: [] }),
      }));
      expect(res.status).toBe(200);
    }

    const overCap = await stub(h.id).fetch(new Request("https://tendril.internal/claim/guest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-tendril-key": link.key },
      body: JSON.stringify({ account_id: `guest_acc_${guestCap}`, identities: [] }),
    }));
    expect(overCap.status).toBe(429);
    const body = await overCap.json() as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({
      code: "quota_exceeded",
      quota: "guests",
      plan: "free",
      limit: guestCap,
    });
  });

  it("renders the friendly 3-choice upgrade/self-host card on HTML claim limit", async () => {
    const h = await create();
    const ownerRow = await env.ACCOUNTS.prepare("SELECT email FROM accounts WHERE id = ?").bind(h.account!).first<{ email: string }>();
    const residentCap = PLANS.free.quotas.residents!;
    // h already owns 1 page; fill the remaining resident slots on Free so the next claim hits the cap.
    for (let i = 0; i < residentCap - 1; i++) {
      await env.ACCOUNTS.prepare("INSERT INTO tendrils (id, owner_account, created_at, lifetime) VALUES (?, ?, ?, 'resident')")
        .bind(`r${crypto.randomUUID().replace(/-/g, "").slice(0, 11).replace(/[^a-z2-7]/g, "b")}`, h.account!, Date.now()).run();
    }
    const extra = await create({ claim: false, owner: ownerRow!.email });
    await inDO(extra.id, t => { t.db.set("lifetime", "resident"); });
    const key = new URL(extra.page_url).pathname.split("/")[2]!;
    const res = await req(`/auth/page?tendril=${extra.id}&key=${key}`, {
      anonymous: true,
      redirect: "manual",
      headers: { Cookie: h.session!, Accept: "text/html" },
    });
    expect(res.status).toBe(429);
    const html = await res.text();
    expect(html).toContain("Manage pages");
    expect(html).toContain("/dashboard/billing");
    expect(html).toContain("/self-host");
  });

  it("accounts Chronolog log_bytes alongside published reserved bytes against account storage_cap", async () => {
    const h = await create();
    const MB = 1024 * 1024;
    await env.ACCOUNTS.prepare("UPDATE accounts SET storage_cap = ? WHERE id = ?").bind(4 * MB, h.account!).run();
    await env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = ?, log_bytes = ? WHERE id = ?").bind(2 * MB, 2 * MB, h.id).run();
    const acct = await env.ACCOUNTS.prepare("SELECT reserved FROM accounts WHERE id = ?").bind(h.account!).first<{ reserved: number }>();
    expect(acct?.reserved).toBe(4 * MB);
    // Growing log_bytes past the 4 MB account cap fails atomically with account_full
    await expect(
      env.ACCOUNTS.prepare("UPDATE tendrils SET log_bytes = ? WHERE id = ?").bind(3 * MB, h.id).run(),
    ).rejects.toThrow("account_full");
    // Releasing log_bytes (e.g. on deleteLog / host_data_deleted) frees account reserved bytes immediately
    await env.ACCOUNTS.prepare("UPDATE tendrils SET log_bytes = 0 WHERE id = ?").bind(h.id).run();
    const after = await env.ACCOUNTS.prepare("SELECT reserved FROM accounts WHERE id = ?").bind(h.account!).first<{ reserved: number }>();
    expect(after?.reserved).toBe(2 * MB);
  });

});
