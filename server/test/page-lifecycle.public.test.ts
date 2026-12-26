// Page lifecycle (issue #168): active / archived / host-data-deleted / restored, the
// active-page limit, auto-archive, auto-delete order and the paginated index.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { agentReq, api, apiJson, create, createPage, dashboard, inDO, joinAccountAgent, req, type Handle } from "./helpers";
import { ARCHIVE_IDLE, HEADROOM_IDLE, runQuotaCheck, runScheduledQuotaChecks } from "../src/page-lifecycle";

const DAY = 86_400_000;
interface TendrilRow {
  state: string;
  archived_at: number | null;
  archive_reason: string | null;
  host_data_deleted_at: number | null;
  pinned: number;
  reserved: number;
  name: string;
  slug: string;
  last_active_at: number;
}
interface ApiErrorBody {
  error: {
    code: string;
    quota?: string;
    limit?: number;
    used?: number;
    archiveHint?: { message: string };
  };
}
interface PageSummary {
  id: string;
  name: string;
  lifecycle: string;
  last_active_at: number;
  bytes: number;
}
interface PageListBody {
  pages: PageSummary[];
  total: number;
  next_cursor: string | null;
}
interface BulkResultBody {
  results: Array<{ ok: boolean; lifecycle?: string; error?: { code: string } }>;
}
interface SettingsBody {
  usage: { autoDeleteArchived: boolean };
}
interface TombstoneRecord {
  bytes: number;
}

const row = (id: string) => env.ACCOUNTS.prepare("SELECT state, archived_at, archive_reason, host_data_deleted_at, pinned, reserved, name, slug, last_active_at FROM tendrils WHERE id = ?")
  .bind(id).first<TendrilRow>();
/** Backdate a page's activity in the account index and in the page object's own record. */
async function setActivity(id: string, at: number) {
  await env.ACCOUNTS.prepare("UPDATE tendrils SET last_active_at = ? WHERE id = ?").bind(at, id).run();
  await inDO(id, t => { t.db.set("active_reported_at", at); t.db.set("last_access", at); });
}
const bulk = (h: Handle, action: string, ids: string[]) => dashboard(h, "/api/account/pages/bulk", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ids }) });

async function accountWithAgent() {
  const owner = await create({ name: "First page", slug: "first" });
  const agent = { token: owner.token, agent: owner.agent };
  return { owner, agent, page: (body: Record<string, unknown>) => createPage(agent, body) };
}

describe("page lifecycle", () => {
  it("archives and restores through the agent API, keeps host data, and gates archived traffic", async () => {
    const { owner } = await accountWithAgent();
    expect(await row(owner.id)).toMatchObject({ state: "active", name: "First page", slug: "first", pinned: 0 });

    const archived = await apiJson(owner, "POST", "archive", undefined, 200);
    expect(archived).toMatchObject({ id: owner.id, lifecycle: "archived", pinned: false });
    expect(await row(owner.id)).toMatchObject({ state: "archived", archive_reason: "agent", host_data_deleted_at: null });
    expect(await inDO(owner.id, t => t.db.get("archived_at", null))).not.toBeNull();

    // Reads report the lifecycle; non-participation writes wait for an explicit restore.
    const info = await apiJson(owner, "GET", "");
    expect(info.lifecycle).toMatchObject({ lifecycle: "archived" });
    const refused = await api(owner, "PATCH", "", { name: "Renamed" });
    expect(refused.status).toBe(409);
    expect((await refused.json() as ApiErrorBody).error.code).toBe("page_archived");

    const listed = await (await agentReq(owner.token, "GET", "/api/agent/pages?state=archived")).json() as PageListBody;
    expect(listed.pages.map(p => [p.id, p.lifecycle])).toEqual([[owner.id, "archived"]]);

    const restored = await apiJson(owner, "POST", "restore", undefined, 200);
    expect(restored).toMatchObject({ lifecycle: "active", reseed: "none" });
    expect(await row(owner.id)).toMatchObject({ state: "active", archived_at: null });
    expect((await api(owner, "PATCH", "", { name: "Renamed" })).status).toBe(200);
    expect(await row(owner.id)).toMatchObject({ name: "Renamed" });
  });

  it("restores an archived page automatically when its owner opens it, and explains when it cannot", async () => {
    const owner = await create({ name: "Visited" });
    await apiJson(owner, "POST", "archive", undefined, 200);
    const opened = await req(owner.page_url, { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", Accept: "text/html" } });
    expect(opened.status).not.toBe(409);
    await opened.body?.cancel();
    expect(await row(owner.id)).toMatchObject({ state: "active" });

    // At the active limit with nothing idle to archive, the page stays archived and says why.
    await apiJson(owner, "POST", "archive", undefined, 200);
    await env.ACCOUNTS.prepare("UPDATE accounts SET page_cap = 0, resident_cap = 0 WHERE id = ?").bind(owner.account!).run();
    try {
      const blocked = await req(owner.page_url, { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", Accept: "text/html" } });
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toContain("is archived");
      const sync = await req(`${owner.page_url}_tendril/publication-ready`, { method: "HEAD" });
      expect(sync.status).toBe(409);
      expect(await row(owner.id)).toMatchObject({ state: "archived" });
    } finally {
      await env.ACCOUNTS.prepare("UPDATE accounts SET page_cap = NULL, resident_cap = NULL WHERE id = ?").bind(owner.account!).run();
    }
  });

  it("auto-archives idle unpinned pages at the quota check, never pinned or recently active ones", async () => {
    const { owner, page } = await accountWithAgent();
    const idle = await page({ name: "Idle" });
    const pinned = await page({ name: "Pinned" });
    const recent = await page({ name: "Recent" });
    const old = Date.now() - ARCHIVE_IDLE - DAY;
    for (const p of [idle, pinned, owner]) await setActivity(p.id, old);
    await apiJson(pinned, "PUT", "pin", undefined, 200);
    // The page object still knows `owner` was active recently; it refuses and reports that.
    await inDO(owner.id, t => t.db.set("active_reported_at", Date.now()));

    const result = await runQuotaCheck(env, owner.account!);
    expect(result.archived).toEqual([idle.id]);
    expect(await row(idle.id)).toMatchObject({ state: "archived", archive_reason: "idle" });
    expect(await row(pinned.id)).toMatchObject({ state: "active", pinned: 1 });
    expect(await row(recent.id)).toMatchObject({ state: "active" });
    expect((await row(owner.id))!.last_active_at).toBeGreaterThan(old);
    const notices = await env.ACCOUNTS.prepare("SELECT kind FROM account_notices WHERE account_id = ?").bind(owner.account!).all<{ kind: string }>();
    expect(notices.results.map(n => n.kind)).toContain("pages_archived");

    // The scheduled pass processes each account about once a day.
    await env.ACCOUNTS.prepare("UPDATE accounts SET lifecycle_checked_at = 0 WHERE id = ?").bind(owner.account!).run();
    await runScheduledQuotaChecks(env);
    expect((await env.ACCOUNTS.prepare("SELECT lifecycle_checked_at FROM accounts WHERE id = ?").bind(owner.account!).first<{ lifecycle_checked_at: number }>())!.lifecycle_checked_at).toBeGreaterThan(0);
  });

  it("archives the least recently active idle page when creating at the active limit, else returns quota_exceeded", async () => {
    const { owner, page } = await accountWithAgent();
    const second = await page({ name: "Second" });
    await env.ACCOUNTS.prepare("UPDATE accounts SET page_cap = 2, resident_cap = 2 WHERE id = ?").bind(owner.account!).run();
    const now = Date.now();
    await setActivity(owner.id, now - HEADROOM_IDLE - 2 * 60_000);
    await setActivity(second.id, now - HEADROOM_IDLE - 60_000);
    const third = await page({ name: "Third" });
    expect(await row(owner.id)).toMatchObject({ state: "archived", archive_reason: "headroom" });
    expect(await row(second.id)).toMatchObject({ state: "active" });
    expect(await row(third.id)).toMatchObject({ state: "active" });

    // Nothing idle: a structured active-page quota with an archive hint.
    await setActivity(second.id, Date.now());
    const refused = await agentReq(owner.token, "POST", "/api/agent/pages", { name: "Fourth" });
    expect(refused.status).toBe(429);
    const error = (await refused.json() as ApiErrorBody).error;
    expect(error).toMatchObject({ code: "quota_exceeded", quota: "active_pages", limit: 2, used: 2 });
    expect(error.archiveHint?.message).toContain("tendril page archive");

    // Restoring at the limit also needs headroom.
    const restore = await bulk(owner, "restore", [owner.id]);
    expect((await restore.json() as BulkResultBody).results[0]).toMatchObject({ ok: false, error: { code: "quota_exceeded" } });
    await apiJson(second, "POST", "archive", undefined, 200);
    expect((await (await bulk(owner, "restore", [owner.id])).json() as BulkResultBody).results[0]).toMatchObject({ ok: true, lifecycle: "active" });
  });

  it("deletes archived host data oldest-first while over the storage quota, skipping pinned pages", async () => {
    const { owner, page } = await accountWithAgent();
    const a = await page({ name: "A" }), b = await page({ name: "B" }), c = await page({ name: "C" });
    for (const p of [a, b, c]) await env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = ? WHERE id = ?").bind(10_000, p.id).run();
    for (const [p, at] of [[a, 1], [b, 2], [c, 3]] as const) {
      await apiJson(p, "POST", "archive", undefined, 200);
      await env.ACCOUNTS.prepare("UPDATE tendrils SET archived_at = ? WHERE id = ?").bind(at, p.id).run();
    }
    await apiJson(a, "PUT", "pin", undefined, 200);
    // 30,000 bytes held against a 15,000 byte quota.
    await env.ACCOUNTS.prepare("UPDATE accounts SET storage_cap = 15000 WHERE id = ?").bind(owner.account!).run();
    const result = await runQuotaCheck(env, owner.account!);
    expect(result.deleted).toEqual([b.id, c.id]);
    expect(await row(a.id)).toMatchObject({ host_data_deleted_at: null, reserved: 10_000 });
    expect(await row(b.id)).toMatchObject({ state: "archived", reserved: 0 });
    expect((await row(b.id))!.host_data_deleted_at).not.toBeNull();
    expect(await inDO(b.id, t => t.db.get<TombstoneRecord | null>("tombstone", null))).toMatchObject({ bytes: expect.any(Number) });

    // The setting turns auto-deletion off.
    const d = await page({ name: "D" });
    await env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = 20000 WHERE id = ?").bind(d.id).run().catch(() => undefined);
    await apiJson(d, "POST", "archive", undefined, 200);
    const off = await dashboard(owner, "/api/account/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteArchived: false }) });
    expect((await off.json() as SettingsBody).usage.autoDeleteArchived).toBe(false);
    expect((await runQuotaCheck(env, owner.account!)).deleted).toEqual([]);
  });

  it("lists thousands of pages with keyset pagination, search, filters and sorting", async () => {
    const { owner, agent } = await accountWithAgent();
    const now = Date.now();
    const statements = Array.from({ length: 60 }, (_, i) => env.ACCOUNTS.prepare(`INSERT INTO tendrils (id, owner_account, created_at, lifetime, state, name, slug, last_active_at, reserved, archived_at)
      VALUES (?, ?, ?, 'resident', ?, ?, ?, ?, ?, ?)`).bind(`x${String(i).padStart(2, "0")}aaaaaaaaa`.replace(/[0-9]/g, d => "abcdefghij"[Number(d)] ?? "a"), owner.account!, now - i * 1000,
      i % 3 === 0 ? "archived" : "active", i === 42 ? "Needle board" : `Session ${i}`, `session-${i}`, now - i * 1000, i * 10, i % 3 === 0 ? now : null));
    await env.ACCOUNTS.prepare("UPDATE service_state SET account_page_cap = NULL, account_resident_cap = NULL, account_storage_cap = NULL WHERE id = 1").run();
    try {
      await env.ACCOUNTS.batch(statements);
      const first = await (await dashboard(owner, "/api/account/pages?limit=25")).json() as PageListBody;
      expect(first.pages).toHaveLength(25);
      expect(first.total).toBe(61);
      const second = await (await dashboard(owner, `/api/account/pages?limit=25&cursor=${first.next_cursor}`)).json() as PageListBody;
      const third = await (await dashboard(owner, `/api/account/pages?limit=25&cursor=${second.next_cursor}`)).json() as PageListBody;
      expect(third.next_cursor).toBeNull();
      const ids = [...first.pages, ...second.pages, ...third.pages].map(p => p.id);
      expect(new Set(ids).size).toBe(61);
      expect(ids).toContain(owner.id);
      expect(first.pages[0]!.last_active_at).toBeGreaterThanOrEqual(first.pages[1]!.last_active_at);

      const search = await (await dashboard(owner, "/api/account/pages?search=needle")).json() as PageListBody;
      expect(search.pages.map(p => p.name)).toEqual(["Needle board"]);
      expect((await (await dashboard(owner, "/api/account/pages?search=session-41")).json() as PageListBody).pages).toHaveLength(1);
      const archived = await (await dashboard(owner, "/api/account/pages?state=archived&limit=100")).json() as PageListBody;
      expect(archived.total).toBe(20);
      expect(archived.pages.every(p => p.lifecycle === "archived")).toBe(true);
      const bySize = await (await dashboard(owner, "/api/account/pages?sort=size&limit=3")).json() as PageListBody;
      expect(bySize.pages.map(p => p.bytes)).toEqual([590, 580, 570]);
      expect((await dashboard(owner, "/api/account/pages?state=bogus")).status).toBe(400);

      // The agent API shares the contract, restricted to the agent's granted pages.
      const agentList = await (await agentReq(agent.token, "GET", "/api/agent/pages?search=first")).json() as PageListBody;
      expect(agentList.pages.map(p => p.id)).toEqual([owner.id]);
    } finally {
      await env.ACCOUNTS.prepare("UPDATE service_state SET account_page_cap = 20, account_resident_cap = 20, account_storage_cap = 1073741824 WHERE id = 1").run();
    }
  });

  it("bulk-archives, pins and deletes from the dashboard form without JavaScript", async () => {
    const { owner, page } = await accountWithAgent();
    const other = await page({ name: "Other" });
    const form = (body: string) => dashboard(owner, "/dashboard/pages/bulk", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const archived = await form(`action=archive&ids=${owner.id}&ids=${other.id}&state=active`);
    expect(archived.status).toBe(303);
    expect(archived.headers.get("Location")).toBe("/dashboard?state=active&bulk=archive&ok=2#pages");
    expect(await row(other.id)).toMatchObject({ state: "archived" });
    expect((await form(`action=pin&ids=${other.id}`)).status).toBe(303);
    expect(await row(other.id)).toMatchObject({ pinned: 1 });
    expect((await form(`action=delete&ids=${other.id}`)).status).toBe(400);
    expect((await form(`action=delete&confirm=delete&ids=${other.id}`)).status).toBe(303);
    expect(await row(other.id)).toBeNull();
    const second = await joinAccountAgent(owner, "helper");
    expect((await agentReq(second.token, "POST", `/api/agent/pages/${owner.id}/restore`)).status).toBe(404);
  });

  it("archives and deletes pages even when their R2 notary manifest is unreadable", async () => {
    const { owner, page } = await accountWithAgent();
    const brokenArchive = await page({ name: "Broken archive" });
    const brokenDelete = await page({ name: "Broken delete" });
    for (const p of [brokenArchive, brokenDelete]) {
      await inDO(p.id, t => t.db.set("log_service_log", "deadbeef".repeat(8)));
      // Legacy / incompatible 2-tuple boundary whose missing offset fails notary reads.
      await env.FILES.put(`t/${p.id}/log-store/manifest`, JSON.stringify({ leaves: [["l:tendriller/page", "legacy-leaf"]], bytes: 123 }));
    }

    await apiJson(brokenArchive, "POST", "archive", undefined, 200);
    expect(await row(brokenArchive.id)).toMatchObject({ state: "archived" });

    const del = await dashboard(owner, "/dashboard/pages/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `action=delete&confirm=delete&ids=${brokenDelete.id}`,
    });
    expect(del.status).toBe(303);
    expect(await row(brokenDelete.id)).toBeNull();
    expect((await env.FILES.list({ prefix: `t/${brokenDelete.id}/` })).objects).toEqual([]);
  });
});
