// Page lifecycle (issue #168): active / archived / host-data-deleted / restored, the
// active-page limit, auto-archive, auto-delete order, peer re-seed and the paginated index.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeSignedOperation,
  genesisLogId, hexToBytes, signOperationCore,
} from "@chronolog/peer-session";
import { authorityRecord } from "../../contract/authority.mjs";
import { testWrapKey, agentReq, api, apiJson, create, createPage, dashboard, inDO, joinAccountAgent, req, type Handle } from "./helpers";
import { peerApiJson } from "./peer-exchange";
import { syncRequest } from "./sync-v3";
import { ARCHIVE_IDLE, HEADROOM_IDLE, runQuotaCheck, runScheduledQuotaChecks } from "../src/page-lifecycle";
import { loadControlOpRows } from "../src/history-archive";

const DAY = 86_400_000;
const row = (id: string) => env.ACCOUNTS.prepare("SELECT state, archived_at, archive_reason, host_data_deleted_at, pinned, reserved, name, slug, last_active_at FROM tendrils WHERE id = ?")
  .bind(id).first<Record<string, any>>();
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
    expect((await refused.json() as any).error.code).toBe("page_archived");

    const listed = await (await agentReq(owner.token, "GET", "/api/agent/pages?state=archived")).json() as any;
    expect(listed.pages.map((p: any) => [p.id, p.lifecycle])).toEqual([[owner.id, "archived"]]);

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
    const error = (await refused.json() as any).error;
    expect(error).toMatchObject({ code: "quota_exceeded", quota: "active_pages", limit: 2, used: 2 });
    expect(error.archiveHint.message).toContain("tendril page archive");

    // Restoring at the limit also needs headroom.
    const restore = await bulk(owner, "restore", [owner.id]);
    expect((await restore.json() as any).results[0]).toMatchObject({ ok: false, error: { code: "quota_exceeded" } });
    await apiJson(second, "POST", "archive", undefined, 200);
    expect((await (await bulk(owner, "restore", [owner.id])).json() as any).results[0]).toMatchObject({ ok: true, lifecycle: "active" });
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
    expect(await inDO(b.id, t => t.db.get<any>("tombstone", null))).toMatchObject({ bytes: expect.any(Number) });

    // The setting turns auto-deletion off.
    const d = await page({ name: "D" });
    await env.ACCOUNTS.prepare("UPDATE tendrils SET reserved = 20000 WHERE id = ?").bind(d.id).run().catch(() => undefined);
    await apiJson(d, "POST", "archive", undefined, 200);
    const off = await dashboard(owner, "/api/account/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteArchived: false }) });
    expect((await off.json() as any).usage.autoDeleteArchived).toBe(false);
    expect((await runQuotaCheck(env, owner.account!)).deleted).toEqual([]);
  });

  it("re-seeds a host-data-deleted page from a peer's copy of the log and serves it again", async () => {
    const owner = await create({ name: "Notes" });
    const author = await createSigningIdentity();
    const appMeta = await apiJson(owner, "GET", "application");
    const created = await createLogGenesis({
      creator: { publicKey: author.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
      privateLog: true, hostPublicKey: appMeta.hostAttestationKey,
    });
    const genesis = structuredClone(created.genesis) as any;
    genesis.initialTopics.$admission = { ...(genesis.initialTopics.$admission as any), admission: {
      hostKey: appMeta.hostAttestationKey, mode: "attested", accounts: appMeta.admissionAccounts,
      grant: { reader: true, writer: true, administrator: true }, invites: [] } };
    const genesisBytes = encodeLogGenesis(genesis);
    const init = await req(`${owner.page_url}_tendril/peers/enrollment`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "initialize", genesis: authorityRecord(genesisBytes), casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }) });
    expect(init.status).toBe(200);
    const html = new TextEncoder().encode("<main>Shopping list: eggs</main>");
    const hash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", html)));
    const signed = await signOperationCore({ version: 1, logId: genesisLogId(genesisBytes), author: hexToBytes(author.publicKey), operationId: "pub-1",
      authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: "public",
      updates: [{ topic: "$publications", input: { action: "publish", entry: "index.html", files: [{ path: "index.html", type: "text/html", hash, size: html.length }], treeRoot: `cas:sha256-${"7".repeat(64)}` } }] }, author.privateKey);
    const publication = { op: authorityRecord(encodeSignedOperation(signed)), assets: [{ hash, bytes: btoa(String.fromCharCode(...html)) }] };
    expect((await peerApiJson(owner, "publication/publish", publication)).version).toBe(1);
    const served = await req(owner.page_url);
    expect(await served.text()).toContain("Shopping list");

    // The peer's local copy of the public control partition.
    const localOps = await inDO(owner.id, async t => (await loadControlOpRows(t)).map(r => new Uint8Array(r.raw)));
    expect(localOps.length).toBeGreaterThan(0);

    await (await bulk(owner, "archive", [owner.id])).body?.cancel();
    // A withdrawal recorded against the old numbering must not survive the purge.
    await inDO(owner.id, t => t.db.set("withdrawn_versions", [1]));
    const purged = await (await bulk(owner, "delete_host_data", [owner.id])).json() as any;
    expect(purged.results[0]).toMatchObject({ ok: true, lifecycle: "host_data_deleted" });
    const residue = await inDO(owner.id, async t => ({
      ops: (await loadControlOpRows(t)).length, current: t.db.get("current", 0), genesis: t.db.get("genesis", null) !== null,
      withdrawn: t.db.get("withdrawn_versions", null),
      tombstone: t.db.get<any>("tombstone", null), files: (await t.env.FILES.list({ prefix: `t/${t.tid}/` })).objects.length,
    }));
    expect(residue).toMatchObject({ ops: 0, current: 0, genesis: true, files: 0, withdrawn: null,
      tombstone: { log_id: bytesToHex(genesisLogId(genesisBytes)), publication: { version: 1 } } });
    expect(await row(owner.id)).toMatchObject({ reserved: 0, state: "archived" });

    // Restore takes an active slot and waits for a peer.
    const restored = await (await bulk(owner, "restore", [owner.id])).json() as any;
    expect(restored.results[0]).toMatchObject({ ok: true, lifecycle: "restoring" });

    // The peer re-pushes its log (verified against the kept genesis) and re-sends the publication.
    const send = (scope: "control" | "mailbox", body: Uint8Array) => api(owner, "POST", `sync/${scope}`, body, { "Content-Type": "application/vnd.chronolog.sync-v3+cbor" });
    const pushed = await syncRequest(send, "control", localOps);
    expect(pushed.status).toBe(200);
    expect(pushed.rejected).toEqual([]);
    expect((await peerApiJson(owner, "publication/publish", publication)).version).toBeGreaterThan(0);
    expect(await row(owner.id)).toMatchObject({ state: "active", host_data_deleted_at: null });
    expect(await inDO(owner.id, t => t.db.get("host_data_deleted_at", null))).toBeNull();
    const again = await req(owner.page_url);
    expect(await again.text()).toContain("Shopping list");
  });

  it("lists thousands of pages with keyset pagination, search, filters and sorting", async () => {
    const { owner, agent } = await accountWithAgent();
    const now = Date.now();
    const statements = Array.from({ length: 60 }, (_, i) => env.ACCOUNTS.prepare(`INSERT INTO tendrils (id, owner_account, created_at, lifetime, state, name, slug, last_active_at, reserved, archived_at)
      VALUES (?, ?, ?, 'resident', ?, ?, ?, ?, ?, ?)`).bind(`x${String(i).padStart(2, "0")}aaaaaaaaa`.replace(/[0-9]/g, d => "abcdefghij"[Number(d)]), owner.account!, now - i * 1000,
      i % 3 === 0 ? "archived" : "active", i === 42 ? "Needle board" : `Session ${i}`, `session-${i}`, now - i * 1000, i * 10, i % 3 === 0 ? now : null));
    await env.ACCOUNTS.prepare("UPDATE service_state SET account_page_cap = NULL, account_resident_cap = NULL, account_storage_cap = NULL WHERE id = 1").run();
    try {
      await env.ACCOUNTS.batch(statements);
      const first = await (await dashboard(owner, "/api/account/pages?limit=25")).json() as any;
      expect(first.pages).toHaveLength(25);
      expect(first.total).toBe(61);
      const second = await (await dashboard(owner, `/api/account/pages?limit=25&cursor=${first.next_cursor}`)).json() as any;
      const third = await (await dashboard(owner, `/api/account/pages?limit=25&cursor=${second.next_cursor}`)).json() as any;
      expect(third.next_cursor).toBeNull();
      const ids = [...first.pages, ...second.pages, ...third.pages].map((p: any) => p.id);
      expect(new Set(ids).size).toBe(61);
      expect(ids).toContain(owner.id);
      expect(first.pages[0].last_active_at).toBeGreaterThanOrEqual(first.pages[1].last_active_at);

      const search = await (await dashboard(owner, "/api/account/pages?search=needle")).json() as any;
      expect(search.pages.map((p: any) => p.name)).toEqual(["Needle board"]);
      expect((await (await dashboard(owner, "/api/account/pages?search=session-41")).json() as any).pages).toHaveLength(1);
      const archived = await (await dashboard(owner, "/api/account/pages?state=archived&limit=100")).json() as any;
      expect(archived.total).toBe(20);
      expect(archived.pages.every((p: any) => p.lifecycle === "archived")).toBe(true);
      const bySize = await (await dashboard(owner, "/api/account/pages?sort=size&limit=3")).json() as any;
      expect(bySize.pages.map((p: any) => p.bytes)).toEqual([590, 580, 570]);
      expect((await dashboard(owner, "/api/account/pages?state=bogus")).status).toBe(400);

      // The agent API shares the contract, restricted to the agent's granted pages.
      const agentList = await (await agentReq(agent.token, "GET", "/api/agent/pages?search=first")).json() as any;
      expect(agentList.pages.map((p: any) => p.id)).toEqual([owner.id]);

      // The dashboard renders one page of the index with search, filters, meters and a pager.
      const html = await (await dashboard(owner, "/dashboard?q=session&state=archived")).text();
      expect(html).toContain('id="pages-q"');
      expect(html).toContain("Showing 20 of 20 matching");
      expect(html).toContain("Active pages");
      expect(html).toContain("Host storage");
      const all = await (await dashboard(owner, "/dashboard")).text();
      // Active pages as cards, then a collapsible archived row list with its own search and paging.
      expect(all).toMatch(/Showing 25 of 41/);
      expect(all).toContain('rel="next"');
      expect(all).toContain("Archived (20)");
      expect(all.match(/<tr data-lifecycle="archived">/g)).toHaveLength(20);
      const archivedPage = await (await dashboard(owner, "/dashboard?aq=session-3&asize=25")).text();
      expect(archivedPage).toMatch(/<details class="card archived-panel" id="archived" open>/);
      expect(archivedPage.match(/<tr data-lifecycle=/g)).toHaveLength(5); // session-3, -30, -33, -36, -39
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
});
