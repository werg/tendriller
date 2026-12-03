import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { create, req } from "./helpers";

describe("Configurable per-account limits in service_state", () => {
  it("supports unlimited NULL caps on localhost while preserving default production limits", async () => {
    const handle = await create();
    try {
      await env.ACCOUNTS.prepare("UPDATE service_state SET account_page_cap = NULL, account_resident_cap = NULL, account_storage_cap = NULL WHERE id = 1").run();
      for (let i = 0; i < 21; i++) {
        await env.ACCOUNTS.prepare("INSERT INTO tendrils (id, owner_account, created_at, lifetime) VALUES (?, ?, ?, 'resident')")
          .bind(`u${String(i).padStart(2, "0")}000000000`, handle.account!, Date.now()).run();
      }
      const billingHtml = await (await req("/dashboard/billing", {
        anonymous: true,
        headers: { Cookie: handle.session! },
      })).text();
      expect(billingHtml).toContain("Unlimited");
      expect(billingHtml).not.toContain("20 / 20");
      const pagesRes = await req("/api/account/pages", {
        anonymous: true,
        headers: { Cookie: handle.session! },
      });
      expect(pagesRes.status).toBe(200);
      const data = await pagesRes.json() as { total: number };
      expect(data.total).toBeGreaterThanOrEqual(21);
    } finally {
      await env.ACCOUNTS.prepare("UPDATE service_state SET account_page_cap = 20, account_resident_cap = 20, account_storage_cap = 1073741824 WHERE id = 1").run();
    }
  });
});
