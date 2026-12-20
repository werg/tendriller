import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createVersion, enforceVersionRetention, listVersions, storeContent, takeHeldContent, type VersionFile } from "../src/files";
import { accountPrincipal, sharedFileKey } from "../src/shared-files";
import { applyPlanToAccount, getAccountEntitlements } from "../src/billing/entitlements";
import { DEFAULT_VERSION_RETENTION } from "../src/billing/plans";
import { create, inDO } from "./helpers";

function bytes(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(encoded.byteLength);
  out.set(encoded);
  return out.buffer;
}

describe("Aggressive publication version GC and oldest-version pruning", () => {
  it("keeps a short 3-version window and immediately deletes unreferenced R2 blobs while preserving shared files", async () => {
    const h = await create();
    const hashes: string[] = [];
    let sharedHash = "";

    await inDO(h.id, async (t) => {
      const shared = await storeContent(t, bytes("shared-library-code"), "text/javascript");
      sharedHash = shared.hash;

      for (let i = 1; i <= 5; i++) {
        const unique = await storeContent(t, bytes(`<html>bundle-v${i}-${"x".repeat(200)}</html>`), "text/html");
        hashes.push(unique.hash);
        const files = new Map<string, VersionFile>([
          ["index.html", { path: "index.html", hash: unique.hash, size: unique.size, type: "text/html" }],
          ["shared.js", { path: "shared.js", hash: shared.hash, size: shared.size, type: "text/javascript" }],
        ]);
        await createVersion(t, files, `v${i}`, "agent", {
          entry: "index.html",
          beforeCommit: async () => {},
          commit: () => {},
        });
      }

      // Only the 3 most recent versions (5, 4, 3) are retained
      const retained = listVersions(t).map((v) => v.version);
      expect(retained).toEqual([5, 4, 3]);

      // Pruned versions' unique blobs (v1, v2) were immediately removed from stored_files AND R2
      expect(t.db.one("SELECT 1 AS x FROM stored_files WHERE hash = ?", hashes[0]!)).toBeNull();
      expect(t.db.one("SELECT 1 AS x FROM stored_files WHERE hash = ?", hashes[1]!)).toBeNull();
      expect(await env.FILES.head(sharedFileKey(hashes[0]!))).toBeNull();
      expect(await env.FILES.head(sharedFileKey(hashes[1]!))).toBeNull();

      // Retained versions (v3, v4, v5) and shared blob remain intact in stored_files & R2
      expect(t.db.one("SELECT status FROM stored_files WHERE hash = ?", sharedHash)).toEqual({ status: "ready" });
      expect(await env.FILES.head(sharedFileKey(sharedHash))).not.toBeNull();
      for (const kept of hashes.slice(2)) {
        expect(t.db.one("SELECT status FROM stored_files WHERE hash = ?", kept)).toEqual({ status: "ready" });
        expect(await env.FILES.head(sharedFileKey(kept))).not.toBeNull();
      }
    });
  });

  it("automatically prunes the oldest non-current version under tight account storage pressure without ever touching the current version", async () => {
    const h = await create();
    // Tighten this account's storage cap so only ~2 blobs fit simultaneously
    await env.ACCOUNTS.prepare("UPDATE accounts SET storage_cap = 2500 WHERE id = ?").bind(h.account!).run();

    await inDO(h.id, async (t) => {
      const v1 = await storeContent(t, bytes(`<html>v1-${"a".repeat(950)}</html>`), "text/html");
      await createVersion(t, new Map([["index.html", { path: "index.html", hash: v1.hash, size: v1.size, type: "text/html" }]]), "v1", "agent", {
        entry: "index.html",
        beforeCommit: async () => {},
        commit: () => {},
      });

      const v2 = await storeContent(t, bytes(`<html>v2-${"b".repeat(950)}</html>`), "text/html");
      await createVersion(t, new Map([["index.html", { path: "index.html", hash: v2.hash, size: v2.size, type: "text/html" }]]), "v2", "agent", {
        entry: "index.html",
        beforeCommit: async () => {},
        commit: () => {},
      });

      // Uploading v3 (~960 bytes) would exceed 2500 bytes (960*3 = 2880 > 2500),
      // so storeContent must automatically evict v1 (oldest non-current) and succeed!
      const v3 = await storeContent(t, bytes(`<html>v3-${"c".repeat(950)}</html>`), "text/html");
      await createVersion(t, new Map([["index.html", { path: "index.html", hash: v3.hash, size: v3.size, type: "text/html" }]]), "v3", "agent", {
        entry: "index.html",
        beforeCommit: async () => {},
        commit: () => {},
      });

      expect(listVersions(t).map((v) => v.version)).toEqual([3, 2]);
      expect(t.db.one("SELECT 1 AS x FROM stored_files WHERE hash = ?", v1.hash)).toBeNull();
      expect(await env.FILES.head(sharedFileKey(v1.hash))).toBeNull();
      expect(t.db.one("SELECT status FROM stored_files WHERE hash = ?", v3.hash)).toEqual({ status: "ready" });

      // A single upload that exceeds the cap even with only the current version retained still rejects cleanly with 413
      await expect(storeContent(t, bytes(`<html>huge-${"z".repeat(2000)}</html>`), "text/html")).rejects.toMatchObject({ status: 413 });
      // And the current version (v3) is still intact!
      expect(listVersions(t).map((v) => v.version)).toEqual([3]);
      expect(t.db.one("SELECT status FROM stored_files WHERE hash = ?", v3.hash)).toEqual({ status: "ready" });
    });
  });

  it("exempts immutable service:* assets from user storage quotas (including adoption on upgrade) and keeps bounded version retention on unlimited accounts", async () => {
    const h1 = await create();
    const h2 = await create();
    await applyPlanToAccount(env, h1.account!, "unlimited");

    // Unlimited accounts retain a bounded default version cache window instead of null.
    const ent = await getAccountEntitlements(env, h1.account!);
    expect(ent.plan).toBe("unlimited");
    expect(ent.quotas.versionRetention).toBe(DEFAULT_VERSION_RETENTION);

    let serviceHash = "";
    await inDO(h1.id, async (t) => {
      const hostAsset = await storeContent(t, bytes(`// home-bundle-${"s".repeat(4000)}`), "text/javascript", {
        principal: "service:home",
      });
      serviceHash = hostAsset.hash;
      const userHtml = await storeContent(t, bytes("<html>personalized</html>"), "text/html", {
        principal: null,
      });

      // Only the personalized HTML counts against page storage; the 4 KB host asset is quota-exempt.
      expect(t.storageUsed()).toBe(userHtml.size);
      expect(t.db.one<{ quota_exempt: number }>("SELECT quota_exempt FROM stored_files WHERE hash = ?", serviceHash)).toEqual({ quota_exempt: 1 });
      expect(t.db.one<{ quota_exempt: number }>("SELECT quota_exempt FROM stored_files WHERE hash = ?", userHtml.hash)).toEqual({ quota_exempt: 0 });

      // Retention enforcement prunes stale versions cleanly even on unlimited accounts.
      for (let i = 1; i <= DEFAULT_VERSION_RETENTION + 2; i++) {
        const pageBytes = await storeContent(t, bytes(`<html>u-${i}</html>`), "text/html");
        await createVersion(t, new Map([
          ["index.html", { path: "index.html", hash: pageBytes.hash, size: pageBytes.size, type: "text/html" }],
          ["home.mjs", { path: "home.mjs", hash: hostAsset.hash, size: hostAsset.size, type: "text/javascript" }],
        ]), `u-${i}`, "agent", {
          entry: "index.html",
          beforeCommit: async () => {},
          commit: () => {},
        });
      }
      expect(listVersions(t).length).toBe(DEFAULT_VERSION_RETENTION);
      await enforceVersionRetention(t, 2);
      expect(listVersions(t).length).toBe(2);
    });

    // Mark the service:home file public (as an open Home bundle is) and adopt it from another page as acct:<owner>.
    await env.ACCOUNTS.prepare("UPDATE tendrils SET open_readers = 1 WHERE id = ?").bind(h1.id).run();
    await env.ACCOUNTS.prepare("UPDATE shared_files SET public = 1 WHERE hash = ?").bind(serviceHash).run();
    await inDO(h2.id, async (t) => {
      const missing = await takeHeldContent(t, [serviceHash], { principal: accountPrincipal(h2.account!) });
      expect(missing).toEqual([]);
      expect(t.storageUsed()).toBe(0);
      expect(t.db.one<{ quota_exempt: number }>("SELECT quota_exempt FROM stored_files WHERE hash = ?", serviceHash)).toEqual({ quota_exempt: 1 });
    });
  });
});
