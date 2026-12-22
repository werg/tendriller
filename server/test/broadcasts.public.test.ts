import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { agentReq, BASE, create, createAgent, inDO, req } from "./helpers";
import { HUB_PROTOCOL } from "../src/agents";
import { sha256Hex } from "../src/ids";
import { generateBroadcastKeyPair, verifyBroadcastSignature, type BroadcastPublicKey, type SignedBroadcast } from "../../contract/broadcasts.mjs";
import { listActiveBroadcasts, publicBroadcastKeys } from "../src/broadcasts";
import type { Env } from "../src/env";

async function adminCookie(provider = "github", subject = "broadcast-admin-1"): Promise<string> {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare("INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)").bind(accountId, now, `${subject}@example.test`),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(provider, subject, accountId, subject, `${subject}@example.test`, now),
    env.ACCOUNTS.prepare("INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(token), accountId, now, now + 86_400_000),
  ]);
  (env as unknown as Record<string, string>).ADMIN_IDENTITIES = `${provider}:${subject}`;
  return `__Host-tendriller=${token}`;
}

describe("System-wide ML-DSA-65-signed broadcasts and version inventory", () => {
  it("publishes only public key fields and rejects a signing record with mismatched private material", async () => {
    const active = await generateBroadcastKeyPair();
    const additional = await generateBroadcastKeyPair();
    const settings = {
      PUBLIC_BASE: BASE,
      BROADCAST_SIGNING_KEY: JSON.stringify(active.privateKey),
      // Even if an operator mistakenly supplies a private record here, discovery strips the seed.
      BROADCAST_PUBLIC_KEYS: JSON.stringify([additional.privateKey]),
    } as Env;
    expect(await publicBroadcastKeys(settings)).toEqual({ issuer: BASE, keys: [active.publicKey, additional.publicKey] });
    await expect(publicBroadcastKeys({
      ...settings,
      BROADCAST_SIGNING_KEY: JSON.stringify({ ...active.privateKey, publicKey: additional.publicKey.publicKey }),
    })).rejects.toThrow("mismatched private seed");
  });

  it("signs broadcasts with ML-DSA-65, publishes public keys, serves ETag-cached /api/broadcasts, and revokes cleanly", async () => {
    const cookie = await adminCookie("github", "bc-admin-a");

    // Publish an agent + dashboard + page_owners broadcast via /api/admin/broadcasts.
    const createdRes = await req("/api/admin/broadcasts", {
      method: "POST",
      anonymous: true,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "upgrade",
        severity: "urgent",
        audiences: ["agents", "page_owners", "dashboard", "mcp"],
        title: "Upgrade @chronolog/peer-session to 0.5.0",
        summary: "Includes a relay protocol fix; republish your pages after upgrading.",
        body: "Run npm install with the new first-app kit and republish.",
        docs_url: "https://tendriller.dev/docs/RELEASE_COMPOSITION.md",
        match: { packages: { "@chronolog/peer-session": "<0.5.0" } },
        action: { kind: "upgrade_dependencies", packages: { "@chronolog/peer-session": ">=0.5.0" }, requires_republish: true },
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as SignedBroadcast;
    expect(created.payload.id).toMatch(/^bc_[a-z2-7]{26}$/);
    expect(created.signature.alg).toBe("ML-DSA-65");
    expect(created.signature.sig.length).toBe(4412);

    // Verify public signing keys at /.well-known/tendriller-broadcast-keys.json and /.well-known/tendriller.json.
    const keysRes = await req("/.well-known/tendriller-broadcast-keys.json", { anonymous: true });
    expect(keysRes.status).toBe(200);
    const keysDoc = await keysRes.json() as { issuer: string; keys: BroadcastPublicKey[] };
    expect(keysDoc.issuer).toBe(BASE);
    expect(keysDoc.keys.length).toBeGreaterThanOrEqual(1);
    expect(keysDoc.keys[0].alg).toBe("ML-DSA-65");
    expect(keysDoc.keys[0].publicKey).toMatch(/^[a-f0-9]{3904}$/);
    expect((keysDoc.keys[0] as unknown as Record<string, unknown>).seed).toBeUndefined();

    const verified = await verifyBroadcastSignature(created, keysDoc.keys, { issuer: BASE });
    expect(verified.valid).toBe(true);

    const wellKnown = await (await req("/.well-known/tendriller.json", { anonymous: true })).json() as {
      interfaces: { broadcasts: string; broadcast_keys: string };
      broadcast_keys: BroadcastPublicKey[];
    };
    expect(wellKnown.interfaces.broadcasts).toBe(`${BASE}/api/broadcasts`);
    expect(wellKnown.interfaces.broadcast_keys).toBe(`${BASE}/.well-known/tendriller-broadcast-keys.json`);
    expect(wellKnown.broadcast_keys.length).toBeGreaterThanOrEqual(1);

    // Readiness includes broadcasts summary.
    const readiness = await (await req("/api/readiness", { anonymous: true })).json() as {
      broadcasts?: { latestSeq: number; activeCount: number; criticalCount: number };
    };
    expect(readiness.broadcasts?.activeCount).toBeGreaterThanOrEqual(1);
    expect(readiness.broadcasts?.criticalCount).toBeGreaterThanOrEqual(1);

    // /api/broadcasts supports audience filtering, since cursor, and ETag 304.
    const feedRes = await req("/api/broadcasts?audience=agents", { anonymous: true });
    expect(feedRes.status).toBe(200);
    const etag = feedRes.headers.get("ETag");
    expect(etag).toBeTruthy();
    const feed = await feedRes.json() as { issuer: string; latest_seq: number; broadcasts: SignedBroadcast[] };
    expect(feed.broadcasts.some(b => b.payload.id === created.payload.id)).toBe(true);
    // More notices are active than one page holds (the bundled release notices too): a reader that
    // advances to latest_seq reads every one of them, in order, once, and ends on an empty page.
    const read = [...feed.broadcasts];
    let cursor = feed.latest_seq;
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(20);
      const page = await (await req(`/api/broadcasts?audience=agents&since=${cursor}`, { anonymous: true })).json() as { latest_seq: number; broadcasts: SignedBroadcast[] };
      if (!page.broadcasts.length) { expect(page.latest_seq).toBe(cursor); break; }
      expect(page.broadcasts[0].payload.seq).toBeGreaterThan(cursor);
      read.push(...page.broadcasts);
      cursor = page.latest_seq;
    }
    const seqs = read.map(b => b.payload.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
    // The same, three to a page: a cursor reader gets every active notice; a snapshot the newest three
    const active = (await env.ACCOUNTS.prepare(`SELECT seq, audiences FROM system_broadcasts
      WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND signature_b64 != '' ORDER BY seq`).bind(Date.now()).all<{ seq: number; audiences: string }>())
      .results.filter(row => (JSON.parse(row.audiences) as string[]).includes("agents")).map(row => row.seq);
    expect(active.length).toBeGreaterThan(3);
    expect(seqs).toEqual(active);
    const paged: number[] = [];
    for (let after = 0, pages = 0; ; pages++) {
      expect(pages).toBeLessThan(100);
      const page = await listActiveBroadcasts(env as unknown as Env, { audience: "agents", since: after, limit: 3 });
      expect(page.broadcasts.length).toBeLessThanOrEqual(3);
      if (!page.broadcasts.length) break;
      paged.push(...page.broadcasts.map(b => b.payload.seq));
      after = page.latest_seq;
    }
    expect(paged).toEqual(active);
    const snapshot = await listActiveBroadcasts(env as unknown as Env, { audience: "agents", limit: 3 });
    expect(snapshot.scope).toBe("host-local");
    expect(snapshot.broadcasts.map(b => b.payload.seq)).toEqual(active.slice(-3));

    const notMod = await req("/api/broadcasts?audience=agents", { anonymous: true, headers: { "If-None-Match": etag! } });
    expect(notMod.status).toBe(304);

    // Status page surfaces dashboard/page_all notices.
    const statusHtml = await (await req("/status", { anonymous: true })).text();
    expect(statusHtml).toContain("Upgrade @chronolog/peer-session to 0.5.0");

    // Revoke removes it from active feed.
    const revRes = await req(`/api/admin/broadcasts/${created.payload.id}`, {
      method: "DELETE",
      anonymous: true,
      headers: { Cookie: cookie },
    });
    expect(revRes.status).toBe(200);
    const afterRevoke = await (await req("/api/broadcasts?audience=agents", { anonymous: true })).json() as { broadcasts: SignedBroadcast[] };
    expect(afterRevoke.broadcasts.some(b => b.payload.id === created.payload.id)).toBe(false);
  });

  it("delivers signed broadcasts and records versions over AgentHub hello and /api/agent/versions, and reports fleet versions in /admin", async () => {
    const cookie = await adminCookie("github", "bc-admin-b");
    const created = await (await req("/api/admin/broadcasts", {
      method: "POST",
      anonymous: true,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "security",
        severity: "critical",
        audiences: ["agents"],
        title: "Security advisory for agents",
        summary: "Update connector dependencies immediately.",
      }),
    })).json() as SignedBroadcast;

    const agent = await createAgent("fleet-owner@example.test", "fleetbot");

    // Report versions via HTTP PUT /api/agent/versions.
    const putRes = await agentReq(agent.token, "PUT", "/api/agent/versions", {
      core: "0.3.0-rc.17",
      chronolog: "0.4.2",
      tools: "0.3.0-rc.17",
      node: "24.1.0",
    });
    expect(putRes.status).toBe(200);

    const selfData = await (await agentReq(agent.token, "GET", "/api/agent")).json() as {
      versions?: { core?: string; chronolog?: string };
      broadcasts?: { activeCount: number };
    };
    expect(selfData.versions?.chronolog).toBe("0.4.2");
    expect(selfData.broadcasts?.activeCount).toBeGreaterThanOrEqual(1);

    // Connect to AgentHub WebSocket and send hello with updated versions + cursor 0.
    const wsRes = await req("/api/agent/hub", {
      anonymous: true,
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${HUB_PROTOCOL}, ${agent.token}` },
    });
    expect(wsRes.status).toBe(101);
    const socket = wsRes.webSocket!;
    socket.accept();
    // Hello answers with every page after the agent's cursor, one frame each: read them until the
    // cursor passes the new notice, as an agent advances its cursor
    const received = new Promise<Record<string, unknown>>(resolve => {
      const pages: SignedBroadcast[] = [];
      socket.addEventListener("message", event => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (frame.t !== "broadcasts") return;
        pages.push(...frame.broadcasts as SignedBroadcast[]);
        if ((frame.latest_seq as number) >= created.payload.seq) resolve({ ...frame, broadcasts: pages });
      });
    });
    socket.send(JSON.stringify({
      t: "hello",
      versions: { core: "0.3.0-rc.17", chronolog: "0.4.3", tools: "0.3.0-rc.17" },
      last_broadcast_seq: 0,
    }));
    const frame = await received;
    const broadcasts = frame.broadcasts as SignedBroadcast[];
    const keys = frame.keys as BroadcastPublicKey[];
    expect(broadcasts.some(b => b.payload.id === created.payload.id)).toBe(true);
    expect((await verifyBroadcastSignature(broadcasts.find(b => b.payload.id === created.payload.id)!, keys, { issuer: BASE })).valid).toBe(true);
    socket.close(1000, "done");

    // /api/admin/broadcasts reports fleet versions including the updated chronolog 0.4.3.
    const adminData = await (await req("/api/admin/broadcasts", {
      anonymous: true,
      headers: { Cookie: cookie },
    })).json() as { fleet: { agents: { reporting: number; byChronolog: Array<{ version: string; count: number }> } } };
    expect(adminData.fleet.agents.reporting).toBeGreaterThanOrEqual(1);
    expect(adminData.fleet.agents.byChronolog.some(row => row.version === "0.4.3")).toBe(true);

    // /admin HTML page renders Fleet versions and System broadcasts.
    const adminHtml = await (await req("/admin", { anonymous: true, headers: { Cookie: cookie } })).text();
    expect(adminHtml).toContain("System broadcasts (ML-DSA-65 signed)");
    expect(adminHtml).toContain("Fleet versions");
    expect(adminHtml).toContain("0.4.3");

    await req(`/api/admin/broadcasts/${created.payload.id}`, { method: "DELETE", anonymous: true, headers: { Cookie: cookie } });
  });

  it("scopes _tendril/broadcasts by page role (owner vs display) and renders system announcements on /dashboard", async () => {
    const cookie = await adminCookie("github", "bc-admin-c");
    const ownerOnly = await (await req("/api/admin/broadcasts", {
      method: "POST",
      anonymous: true,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "upgrade",
        severity: "recommended",
        audiences: ["page_owners", "dashboard"],
        title: "Owner-only republish reminder",
        summary: "Reconnect an agent to refresh this page.",
      }),
    })).json() as SignedBroadcast;
    const everyone = await (await req("/api/admin/broadcasts", {
      method: "POST",
      anonymous: true,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "maintenance",
        severity: "info",
        audiences: ["page_all"],
        title: "Planned read-only maintenance",
        summary: "Local edits remain saved offline.",
      }),
    })).json() as SignedBroadcast;

    const handle = await create();
    // Owner sees both page_owners and page_all broadcasts.
    const ownerRes = await req(`${handle.page_url}_tendril/broadcasts`);
    expect(ownerRes.status).toBe(200);
    const ownerFeed = await ownerRes.json() as {
      issuer: string;
      keys: BroadcastPublicKey[];
      page: { role: string; agent_count: number };
      broadcasts: SignedBroadcast[];
    };
    expect(ownerFeed.page.role).toBe("owner");
    expect(ownerFeed.broadcasts.some(b => b.payload.id === ownerOnly.payload.id)).toBe(true);
    expect(ownerFeed.broadcasts.some(b => b.payload.id === everyone.payload.id)).toBe(true);

    // Display link sees ONLY page_all (not owner-only upgrade notices).
    const displayLink = await inDO(handle.id, async t => {
      const link = await t.createLink("display", "Kiosk", null);
      return t.renderLink(link);
    });
    const displayRes = await req(`${displayLink.url}_tendril/broadcasts`, { anonymous: true });
    expect(displayRes.status).toBe(200);
    const displayFeed = await displayRes.json() as { page: { role: string }; broadcasts: SignedBroadcast[] };
    expect(displayFeed.page.role).toBe("display");
    expect(displayFeed.broadcasts.some(b => b.payload.id === ownerOnly.payload.id)).toBe(false);
    expect(displayFeed.broadcasts.some(b => b.payload.id === everyone.payload.id)).toBe(true);

    // Public /api/broadcasts?audience=dashboard surfaces owner announcements for Home Tendril.
    const dashFeedRes = await req("/api/broadcasts?audience=dashboard", { anonymous: true });
    expect(dashFeedRes.status).toBe(200);
    const dashFeed = await dashFeedRes.json() as { broadcasts: SignedBroadcast[] };
    expect(dashFeed.broadcasts.some(b => b.payload.id === ownerOnly.payload.id)).toBe(true);

    await req(`/api/admin/broadcasts/${ownerOnly.payload.id}`, { method: "DELETE", anonymous: true, headers: { Cookie: cookie } });
    await req(`/api/admin/broadcasts/${everyone.payload.id}`, { method: "DELETE", anonymous: true, headers: { Cookie: cookie } });
  });

  it("auto-syncs bundled deploy broadcasts idempotently without resurrecting revoked rows, and serves /api/changelog", async () => {
    const cookie = await adminCookie("github", "bc-admin-rel");

    // /api/changelog returns structured entries with filtering and sunsetting policy.
    const clRes = await req("/api/changelog?category=feature", { anonymous: true });
    expect(clRes.status).toBe(200);
    const cl = await clRes.json() as {
      issuer: string;
      core_release: string;
      changelog_md_url: string;
      sunsetting_policy: Record<string, unknown>;
      entries: Array<{ slug: string; category: string; broadcast_id: string | null; docs_url: string }>;
    };
    expect(cl.issuer).toBe(BASE);
    expect(cl.changelog_md_url).toBe(`${BASE}/changelog.md`);
    expect(cl.entries.length).toBeGreaterThanOrEqual(2);
    expect(cl.entries.every(e => e.category === "feature")).toBe(true);
    expect(cl.entries[0].docs_url.startsWith(`${BASE}/`)).toBe(true);

    // Filtering by a future date yields an empty list cleanly.
    const futureRes = await req("/api/changelog?since=2099-01-01", { anonymous: true });
    expect(futureRes.status).toBe(200);
    expect(((await futureRes.json()) as { entries: unknown[] }).entries).toEqual([]);

    // Invalid since format -> 400
    const badSince = await req("/api/changelog?since=not-a-date", { anonymous: true });
    expect(badSince.status).toBe(400);

    // Bundled release broadcasts are automatically ML-DSA-65-signed and present for agents (not dashboard!).
    const agentFeedRes = await req("/api/broadcasts?audience=agents", { anonymous: true });
    expect(agentFeedRes.status).toBe(200);
    const agentFeed = await agentFeedRes.json() as { latest_seq: number; keys: BroadcastPublicKey[]; broadcasts: SignedBroadcast[] };
    // The newest release may be past the feed's first page: read on from the cursor, as clients do
    for (let after = agentFeed.latest_seq, page; (page = await (await req(`/api/broadcasts?audience=agents&since=${after}`, { anonymous: true })).json() as typeof agentFeed).broadcasts.length; after = page.latest_seq)
      agentFeed.broadcasts.push(...page.broadcasts);
    // A release entry may opt out of the broadcast (`broadcast: false`); take the newest feature that broadcasts.
    const releaseId = cl.entries.find(e => e.broadcast_id !== null)?.broadcast_id ?? null;
    expect(releaseId).toMatch(/^bc_[a-z2-7]{26}$/);
    const bundled = agentFeed.broadcasts.find(b => b.payload.id === releaseId);
    expect(bundled).toBeTruthy();
    const verified = await verifyBroadcastSignature(bundled!, agentFeed.keys, { issuer: BASE });
    expect(verified.valid).toBe(true);
    expect(bundled!.payload.audiences).toEqual(["agents", "mcp"]);

    const pinned = { ...env, OFFICIAL_RELEASE_CHANNEL_LOG_ID: 'a'.repeat(64),
      OFFICIAL_RELEASE_CHANNEL_LOG_URL: 'https://releases.example/_tendril/log' } as Env;
    const localOnly = await listActiveBroadcasts(pinned, { audience: 'agents' });
    expect(localOnly.broadcasts.some(b => b.payload.id === releaseId)).toBe(false);

    // Dashboard feed must NOT contain deploy-driven feature broadcasts.
    const dashFeed = await (await req("/api/broadcasts?audience=dashboard", { anonymous: true })).json() as { broadcasts: SignedBroadcast[] };
    expect(dashFeed.broadcasts.some(b => b.payload.id === releaseId)).toBe(false);

    // Revoking a bundled broadcast keeps it revoked even if sync runs again!
    const revRes = await req(`/api/admin/broadcasts/${releaseId}`, { method: "DELETE", anonymous: true, headers: { Cookie: cookie } });
    expect(revRes.status).toBe(200);
    const { syncReleaseBroadcasts } = await import("../src/broadcasts");
    const resync = await syncReleaseBroadcasts(env, { force: true });
    expect(resync.synced).toBe(0);
    const afterRevoke = await (await req("/api/broadcasts?audience=agents", { anonymous: true })).json() as { broadcasts: SignedBroadcast[] };
    expect(afterRevoke.broadcasts.some(b => b.payload.id === releaseId)).toBe(false);
  });
});

it('a pinned host serves cached quorum advisories separately and refuses older cuts', async () => {
  const { releaseChannelFixture } = await import('../../tools/cli/test/fixtures/release-channel.mjs');
  const { refreshChannelNotices, channelNotices } = await import('../src/channel-notices');
  const fixture = await releaseChannelFixture();
  const host = { FILES: env.FILES, OFFICIAL_RELEASE_CHANNEL_LOG_ID: fixture.source.logId,
    OFFICIAL_RELEASE_CHANNEL_LOG_URL: fixture.source.logUrl } as Env;
  const entry = { id: 'release', title: 'Update', kind: 'upgrade', severity: 'info', audiences: ['mcp'] };
  const old = await fixture.publish({ 'advisory/release': entry });
  await refreshChannelNotices(host, fixture.fetch);
  expect((await channelNotices(host, ['mcp']))?.active).toMatchObject([{ ...entry, provenance: 'channel-quorum' }]);
  expect((await channelNotices(host, ['agents']))?.active).toEqual([]);
  await fixture.publish({ 'advisory/release': { ...entry, revoked: true } });
  await refreshChannelNotices(host, fixture.fetch);
  fixture.serveAt(old.cutTimeMs);
  await refreshChannelNotices(host, fixture.fetch);
  expect((await channelNotices(host, ['mcp']))?.active).toEqual([]);
});

it('channel notices are read from R2 once a minute per isolate, and at once after a refresh publishes', async () => {
  const { releaseChannelFixture } = await import('../../tools/cli/test/fixtures/release-channel.mjs');
  const { refreshChannelNotices, channelNotices, CHANNEL_NOTICES_TTL_MS } = await import('../src/channel-notices');
  const fixture = await releaseChannelFixture();
  let gets = 0;
  const files = new Proxy(env.FILES, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'get') return (...args: unknown[]) => { gets++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const host = { FILES: files, OFFICIAL_RELEASE_CHANNEL_LOG_ID: fixture.source.logId,
    OFFICIAL_RELEASE_CHANNEL_LOG_URL: fixture.source.logUrl } as unknown as Env;
  const entry = { id: 'cached', title: 'Cached', kind: 'upgrade', severity: 'info', audiences: ['mcp'] };
  await fixture.publish({ 'advisory/cached': entry });
  await refreshChannelNotices(host, fixture.fetch);
  const now = Date.now();
  gets = 0;
  expect((await channelNotices(host, ['mcp'], now))?.active).toHaveLength(1);
  expect((await channelNotices(host, ['mcp'], now + 10))?.active).toHaveLength(1);
  expect(gets).toBe(1);
  // A refresh that publishes a newer cut is seen by the next read, with no wait
  await fixture.publish({ 'advisory/cached': { ...entry, revoked: true } });
  await refreshChannelNotices(host, fixture.fetch);
  gets = 0;
  expect((await channelNotices(host, ['mcp'], now + 20))?.active).toEqual([]);
  expect(gets).toBe(1);
  expect((await channelNotices(host, ['mcp'], now + 20 + CHANNEL_NOTICES_TTL_MS))?.active).toEqual([]);
  expect(gets).toBe(2);
});

describe("broadcast cursors and notices being signed", () => {
  it("a reader's cursor stops before a notice still being signed, and reads it once it is signed", async () => {
    const e = env as unknown as Env;
    // Read to the end
    let cursor = 0;
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(100);
      const page = await listActiveBroadcasts(e, { audience: "agents", since: cursor, limit: 50 });
      if (!page.broadcasts.length) { cursor = page.latest_seq; break; }
      cursor = page.latest_seq;
    }
    const source = (await env.ACCOUNTS.prepare(`SELECT id FROM system_broadcasts WHERE signature_b64 != '' AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?) AND audiences LIKE '%agents%' ORDER BY seq DESC LIMIT 1`).bind(Date.now()).first<{ id: string }>())!;
    const copy = (id: string, signed: boolean) => env.ACCOUNTS.prepare(`INSERT INTO system_broadcasts (
        id, kind, severity, audiences, title, summary, body, docs_url, action_json, match_json, dismissible, issuer, payload_json,
        signature_alg, signature_kid, signature_b64, created_by, created_at, expires_at, superseded_by)
      SELECT ?, kind, severity, audiences, title, summary, body, docs_url, action_json, match_json, dismissible, issuer, payload_json,
        signature_alg, signature_kid, CASE WHEN ? THEN signature_b64 ELSE '' END, created_by, ?, expires_at, NULL
      FROM system_broadcasts WHERE id = ? RETURNING seq`).bind(id, signed ? 1 : 0, Date.now(), source.id).first<{ seq: number }>();
    // One notice inserted but not yet signed, then a signed one after it
    const pending = (await copy("bc_cursor_pending", false))!.seq;
    const after = (await copy("bc_cursor_after", true))!.seq;
    expect(after).toBeGreaterThan(pending);
    const held = await listActiveBroadcasts(e, { audience: "agents", since: cursor, limit: 50 });
    expect(held.broadcasts).toEqual([]);
    expect(held.latest_seq).toBe(pending - 1);
    // Signed: both are read, in order, and the cursor moves past them
    await env.ACCOUNTS.prepare(`UPDATE system_broadcasts SET signature_b64 = (SELECT signature_b64 FROM system_broadcasts WHERE id = ?) WHERE id = ?`)
      .bind(source.id, "bc_cursor_pending").run();
    const read = await listActiveBroadcasts(e, { audience: "agents", since: held.latest_seq, limit: 50 });
    expect(read.broadcasts).toHaveLength(2);
    expect(read.latest_seq).toBeGreaterThanOrEqual(after);
  });
});
