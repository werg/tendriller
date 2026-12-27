import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { applyPlanToAccount, getAccountEntitlements, recordAccountUsage } from "../src/billing/entitlements";
import { GB } from "../src/billing/plans";
import { createPremiumGrant } from "../src/billing/premium-grants";
import { reconcileTurnUsage, TURN_USAGE_LAG_MS } from "../src/billing/turn-usage";
import {
  capSdpBandwidth, handleRealtimeIce, handleRealtimeSfu, loadSfuSessions, nextSfuDeadline, sdpKindsByMid,
  SFU_AUDIO_CEILING_BPS, SFU_CLOSE_RETRY_MS, SFU_LEASE_MS, sweepSfuSessions,
} from "../src/realtime";
import { handlePeers } from "../src/peers";
import type { Tendril } from "../src/tendril";
import { agentPrincipal, create, inDO, type Handle } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const SFU_ENV = { CF_REALTIME_APP_ID: "app_sfu_1", CF_REALTIME_API_TOKEN: "sfu_tok_1" };
const TURN_ENV = { CF_TURN_KEY_ID: "turn_key_1", CF_TURN_API_TOKEN: "turn_tok_1" };
const METERING_ENV = { CLOUDFLARE_ACCOUNT_ID: "cf_account_1", CF_ANALYTICS_API_TOKEN: "analytics_tok_1", CF_ANALYTICS_API_BASE: "https://analytics.test/graphql" };
const PRO_VIDEO_BPS = 2_500_000; // Pro's 720p ceiling
const bytesFor = (bps: number, ms: number) => Math.ceil(ms * bps / 8000);
const OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\n";
const ANSWER = "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\nb=AS:9999\r\na=mid:0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\n";

/** Gives the page's object Cloudflare credentials for the whole test, so alarms see them too. */
function configure(h: Handle, extra: Record<string, string> = {}) {
  return inDO(h.id, t => { t.env = { ...t.env, ...SFU_ENV, ...extra }; });
}

/** Pins the page's clock (and keeps its alarms in step with it). */
function setClock(h: Handle, at: number) {
  return inDO(h.id, t => { t.now = () => at; t.skew = at - Date.now(); });
}

interface FakeTrack {
  mid?: string;
  trackName?: string;
  sessionId?: string;
  location?: string;
}

interface FakeCallBody {
  customIdentifier?: string;
  tracks?: FakeTrack[];
  force?: boolean;
  variables?: { accountTag?: string; keyId?: string; end: string };
}

interface FakeCloudflare {
  calls: Array<{ method: string; url: string; body: FakeCallBody | undefined }>;
  closes: () => Array<{ session: string; mids: string[]; force: boolean }>;
  failClose: boolean;
}

/** A fake Cloudflare Realtime SFU and TURN service behind `fetch`. */
function fakeCloudflare(): FakeCloudflare {
  const fake: FakeCloudflare = {
    calls: [],
    failClose: false,
    closes: () => fake.calls.filter(call => call.url.endsWith("/tracks/close")).map(call => ({
      session: call.url.split("/sessions/")[1]!.split("/")[0]!, mids: (call.body?.tracks ?? []).map(tr => tr.mid ?? ""), force: Boolean(call.body?.force),
    })),
  };
  let sessions = 0, mids = 100;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as FakeCallBody : undefined;
    fake.calls.push({ method, url, body });
    if (url.includes("/turn/keys/turn_key_1/credentials/generate-ice-servers")) {
      return new Response(JSON.stringify({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }, {
        urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: `u_${body?.customIdentifier}`, credential: "c_dynamic",
      }] }), { status: 201 });
    }
    if (url.includes("/turn/keys/turn_key_1/credentials/") && url.endsWith("/revoke")) return new Response(null, { status: 204 });
    if (url.endsWith("/apps/app_sfu_1/sessions/new")) return new Response(JSON.stringify({ sessionId: `cf_sess_${++sessions}` }), { status: 201 });
    if (url.endsWith("/tracks/new")) {
      const tracks = (body?.tracks ?? []).map(tr => tr.location === "local"
        ? { mid: tr.mid, trackName: tr.trackName }
        : { mid: String(++mids), trackName: tr.trackName, sessionId: tr.sessionId });
      const local = (body?.tracks ?? []).some(tr => tr.location === "local");
      return new Response(JSON.stringify(local
        ? { sessionDescription: { type: "answer", sdp: ANSWER }, tracks }
        : { requiresImmediateRenegotiation: true, sessionDescription: { type: "offer", sdp: OFFER }, tracks }), { status: 200 });
    }
    if (url.endsWith("/tracks/close")) {
      return fake.failClose ? new Response("upstream down", { status: 500 }) : new Response(JSON.stringify({ tracks: [] }), { status: 200 });
    }
    if (url.endsWith("/renegotiate")) return new Response(JSON.stringify({}), { status: 200 });
    if (method === "GET" && /\/apps\/app_sfu_1\/sessions\/[^/]+$/.test(url)) return new Response(JSON.stringify({ tracks: [] }), { status: 200 });
    return new Response(`unexpected ${method} ${url}`, { status: 404 });
  });
  return fake;
}

function sfu(h: Handle) {
  return async (action: string, body?: unknown, method = body === undefined ? "GET" : "POST", query = "") => {
    const res = await inDO(h.id, async t => {
      const url = new URL(`https://tendril.internal/peers/sfu/${action}${query}`);
      return handleRealtimeSfu(t, new Request(url, {
        method,
        ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      }), url, action, agentPrincipal(t, h));
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
}

interface IceResponse {
  turnEnabled: boolean;
  sfuAvailable?: boolean;
  sfuLimits?: { maxPeers: number; maxHeight: number };
  turnUnavailable: { reason: string } | null;
  mediaQuota: { limitBytes: number; exhausted: boolean };
  iceServers: Array<{ urls: string | string[]; username?: string }>;
  expiresAtMs: number;
}

function ice(h: Handle) {
  return inDO(h.id, async t => (await handleRealtimeIce(t, new Request("https://tendril.internal/peers/ice", { method: "POST" }), agentPrincipal(t, h))).json() as Promise<IceResponse>);
}

const mediaBytes = async (h: Handle) => (await getAccountEntitlements(env, h.account!)).usage.mediaBytes;

/** A Pro page where session A publishes audio and video and session B pulls both. */
async function callWithPull(h: Handle, at: number) {
  await applyPlanToAccount(env, h.account!, "pro");
  await configure(h);
  await setClock(h, at);
  const run = sfu(h);
  const a = await run("sessions", { callId: "standup", peerId: "aa".repeat(1952) });
  const b = await run("sessions", { callId: "standup", peerId: "bb".repeat(1952) });
  expect([a.status, b.status]).toEqual([201, 201]);
  const published = await run("tracks", {
    sessionId: a.body.sessionId,
    sessionDescription: { type: "offer", sdp: OFFER },
    tracks: [{ location: "local", mid: "0", trackName: "a-mic" }, { location: "local", mid: "1", trackName: "a-cam" }],
  });
  expect(published.status).toBe(200);
  // Publishing costs nothing: only what the SFU sends out is charged.
  expect(await mediaBytes(h)).toBe(0);
  const pulled = await run("tracks", {
    sessionId: b.body.sessionId,
    tracks: [{ location: "remote", sessionId: a.body.sessionId, trackName: "a-mic" }, { location: "remote", sessionId: a.body.sessionId, trackName: "a-cam" }],
  });
  expect(pulled.status).toBe(200);
  return { run, a: a.body.sessionId as string, b: b.body.sessionId as string, published, pulled };
}

describe("TURN credentials for direct links", () => {
  it("records every credential against the owner, and answers STUN only with a reason when TURN cannot be metered or paid for", async () => {
    const h = await create();
    const fake = fakeCloudflare();
    await inDO(h.id, t => { t.env = { ...t.env, ...TURN_ENV, ...SFU_ENV, ...METERING_ENV }; });

    const free = await ice(h);
    expect(free.turnEnabled).toBe(true);
    expect(free.turnUnavailable).toBeNull();
    expect(free.sfuAvailable).toBe(true);
    expect(free.sfuLimits?.maxPeers).toBe(4);
    expect(free.sfuLimits?.maxHeight).toBe(480);
    expect(free.expiresAtMs).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(free.mediaQuota.limitBytes).toBe(2 * GB);
    const mint = fake.calls.find(call => call.url.includes("generate-ice-servers"))!;
    expect(mint.body?.customIdentifier).toMatch(/^[0-9a-f]{32}$/);
    const row = await env.ACCOUNTS!.prepare("SELECT account_id, page_id, usernames FROM turn_credentials WHERE ident = ?").bind(mint.body!.customIdentifier).first<{ account_id: string; page_id: string; usernames: string }>();
    expect(row).toMatchObject({ account_id: h.account, page_id: h.id });
    expect(JSON.parse(row!.usernames)).toEqual([`u_${mint.body!.customIdentifier}`]);
    expect(free.iceServers.some(s => s.username === `u_${mint.body!.customIdentifier}`)).toBe(true);

    // The page's peers share the credential set: no second mint, no second record
    await ice(h);
    expect(fake.calls.filter(call => call.url.includes("generate-ice-servers"))).toHaveLength(1);

    // Over quota: STUN only, with the reason, and still a 200 (direct links keep working)
    await recordAccountUsage(env, h.account!, { mediaBytes: 2 * GB });
    const exhausted = await ice(h);
    expect(exhausted.turnEnabled).toBe(false);
    expect(exhausted.turnUnavailable.reason).toBe("media_quota_exhausted");
    expect(exhausted.mediaQuota.exhausted).toBe(true);
    expect(exhausted.iceServers).toEqual([{ urls: "stun:stun.cloudflare.com:3478" }]);
    expect(exhausted.expiresAtMs).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
  });

  it("relays without analytics only for owners whose media is unlimited", async () => {
    const h = await create();
    fakeCloudflare();
    await inDO(h.id, t => { t.env = { ...t.env, ...TURN_ENV }; });
    const unmetered = await ice(h);
    expect(unmetered.turnEnabled).toBe(false);
    expect(unmetered.turnUnavailable.reason).toBe("turn_unmetered");
    await applyPlanToAccount(env, h.account!, "unlimited");
    expect((await ice(h)).turnEnabled).toBe(true);
  });

  it("charges Cloudflare's TURN analytics to the credential's owner once per window and revokes an over-quota owner's credentials", async () => {
    const h = await create();
    const fake = fakeCloudflare();
    await inDO(h.id, t => { t.env = { ...t.env, ...TURN_ENV, ...METERING_ENV }; });
    expect((await ice(h)).turnEnabled).toBe(true);
    const ident = fake.calls.find(call => call.url.includes("generate-ice-servers"))!.body!.customIdentifier!;
    const issued = (await env.ACCOUNTS!.prepare("SELECT issued_at FROM turn_credentials WHERE ident = ?").bind(ident).first<{ issued_at: number }>())!.issued_at;
    await env.ACCOUNTS!.prepare("DELETE FROM turn_usage_reconciled").run();
    await env.ACCOUNTS!.prepare("UPDATE turn_credentials SET issued_at = ? WHERE ident != ?").bind(issued, ident).run();

    const analytics: Array<FakeCallBody> = [];
    const meteringEnv = { ...env, ...TURN_ENV, ...METERING_ENV };
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as FakeCallBody : undefined;
      fake.calls.push({ method: init?.method ?? "GET", url, body });
      if (url === METERING_ENV.CF_ANALYTICS_API_BASE) {
        if (body) analytics.push(body);
        return new Response(JSON.stringify({ data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [
          { dimensions: { customIdentifier: ident }, sum: { egressBytes: 3 * GB } },
          { dimensions: { customIdentifier: "not-ours" }, sum: { egressBytes: 5 } },
        ] }] } }, errors: null }), { status: 200 });
      }
      if (url.endsWith("/revoke")) return new Response(null, { status: 204 });
      return new Response("unexpected", { status: 404 });
    });

    const now = issued + TURN_USAGE_LAG_MS + 5 * 60_000;
    const first = await reconcileTurnUsage(meteringEnv, now);
    expect(first).toMatchObject({ chargedBytes: 3 * GB, unattributedBytes: 5, accounts: 1, revoked: 1 });
    expect(analytics[0]!.variables).toMatchObject({ accountTag: "cf_account_1", keyId: "turn_key_1" });
    expect(Date.parse(analytics[0]!.variables!.end)).toBe(first!.windowEnd);
    expect(await mediaBytes(h)).toBe(3 * GB);
    // The free owner is now over its 2 GB: its outstanding credential is revoked at Cloudflare
    expect(fake.calls.some(call => call.url.endsWith(`/credentials/u_${ident}/revoke`))).toBe(true);
    expect((await env.ACCOUNTS!.prepare("SELECT revoked_at FROM turn_credentials WHERE ident = ?").bind(ident).first<{ revoked_at: number | null }>())!.revoked_at).toBe(now);

    // The same window is never charged twice
    expect(await reconcileTurnUsage(meteringEnv, now)).toBeNull();
    expect(await mediaBytes(h)).toBe(3 * GB);
    // And the page now answers STUN only
    expect((await ice(h)).turnUnavailable.reason).toBe("media_quota_exhausted");
  });

  async function turnFixture() {
    const h = await create();
    const fake = fakeCloudflare();
    await applyPlanToAccount(env, h.account!, "unlimited");
    await inDO(h.id, t => { t.env = { ...t.env, ...TURN_ENV, ...METERING_ENV }; });
    expect((await ice(h)).turnEnabled).toBe(true);
    const ident = fake.calls.find(call => call.url.includes("generate-ice-servers"))!.body!.customIdentifier!;
    const issued = (await env.ACCOUNTS!.prepare("SELECT issued_at FROM turn_credentials WHERE ident = ?").bind(ident).first<{ issued_at: number }>())!.issued_at;
    await env.ACCOUNTS!.prepare("DELETE FROM turn_usage_reconciled").run();
    await env.ACCOUNTS!.prepare("UPDATE turn_credentials SET issued_at = ? WHERE ident != ?").bind(issued, ident).run();
    return { h, fake, ident, issued };
  }

  it("charges nothing and keeps the window when the charge fails, then charges it once on the next run", async () => {
    const { h, ident, issued } = await turnFixture();
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => String(input) === METERING_ENV.CF_ANALYTICS_API_BASE
      ? new Response(JSON.stringify({ data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [
        { dimensions: { customIdentifier: ident }, sum: { egressBytes: GB } },
      ] }] } }, errors: null }), { status: 200 })
      : new Response(null, { status: 204 }));
    const now = issued + TURN_USAGE_LAG_MS + 5 * 60_000;
    const failing = { ...env, ...TURN_ENV, ...METERING_ENV, ACCOUNTS: new Proxy(env.ACCOUNTS!, { get(target, name) {
      if (name === "batch") return async () => { throw new Error("D1 unavailable"); };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } }) } as typeof env;
    await expect(reconcileTurnUsage(failing, now)).rejects.toThrow(/D1 unavailable/);
    expect(await env.ACCOUNTS!.prepare("SELECT reconciled_until FROM turn_usage_reconciled").first()).toBeNull();
    expect(await mediaBytes(h)).toBe(0);
    const retried = await reconcileTurnUsage({ ...env, ...TURN_ENV, ...METERING_ENV }, now);
    expect(retried).toMatchObject({ chargedBytes: GB, accounts: 1 });
    expect(await mediaBytes(h)).toBe(GB);
    expect(await reconcileTurnUsage({ ...env, ...TURN_ENV, ...METERING_ENV }, now)).toBeNull();
    expect(await mediaBytes(h)).toBe(GB);
  });

  it("reads past a full analytics page by splitting the window down to minutes, charging every minute", async () => {
    const { h, ident, issued } = await turnFixture();
    const windows: number[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input) !== METERING_ENV.CF_ANALYTICS_API_BASE) return new Response(null, { status: 204 });
      const { variables } = JSON.parse(String(init!.body));
      const span = Date.parse(variables.end) - Date.parse(variables.start);
      windows.push(span);
      // Any window longer than a minute comes back as a full page of other identifiers
      const groups = span > 60_000
        ? Array.from({ length: 10_000 }, (_, i) => ({ dimensions: { customIdentifier: `other-${i}` }, sum: { egressBytes: 1 } }))
        : [{ dimensions: { customIdentifier: ident }, sum: { egressBytes: GB } }];
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: groups }] } }, errors: null }), { status: 200 });
    });
    const now = issued + TURN_USAGE_LAG_MS + 5 * 60_000;
    const result = await reconcileTurnUsage({ ...env, ...TURN_ENV, ...METERING_ENV }, now);
    const minutes = (result!.windowEnd - result!.windowStart) / 60_000;
    expect(minutes).toBeGreaterThan(1);
    expect(windows.filter(span => span === 60_000)).toHaveLength(minutes);
    expect(result).toMatchObject({ chargedBytes: minutes * GB, accounts: 1 });
    expect(await mediaBytes(h)).toBe(minutes * GB);
  });
});

describe("Call SFU metering", () => {
  it("routes peers/ice and peers/sfu/* through the page's peer routes and reports the SFU only where it is configured", async () => {
    const h = await create();
    await applyPlanToAccount(env, h.account!, "pro");
    const peersIce = (realtime: boolean) => inDO(h.id, async t => {
      const prevEnv = t.env;
      t.env = realtime ? { ...prevEnv, ...SFU_ENV } : prevEnv;
      try {
        const url = new URL("https://tendril.internal/peers/ice");
        return await (await handlePeers(t, new Request(url, { method: "POST" }), url, "peers/ice", agentPrincipal(t, h))).json() as IceResponse;
      } finally { t.env = prevEnv; }
    });
    expect((await peersIce(false)).sfuAvailable).toBe(false);
    expect((await peersIce(true)).sfuAvailable).toBe(true);
    await expect(inDO(h.id, async t => {
      const url = new URL("https://tendril.internal/peers/sfu/sessions");
      return handlePeers(t, new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callId: "main", peerId: "aa".repeat(1952) }) }), url, "peers/sfu/sessions", agentPrincipal(t, h));
    })).rejects.toMatchObject({ status: 503, code: "sfu_unconfigured" });
  });

  it("charges pulled tracks at their ceiling from the server's clock while the client reports receiving nothing", async () => {
    const h = await create();
    const fake = fakeCloudflare();
    const t0 = Date.now();
    // Free plans include a 4-peer 480p SFU preview within the 2 GB/mo trial, capping the 5th peer at 429
    await configure(h);
    const previewRun = sfu(h);
    const previewSessions: string[] = [];
    for (let i = 0; i < 4; i++) {
      const joined = await previewRun("sessions", { callId: "preview", peerId: (i + 32).toString(16).repeat(1952) });
      expect(joined.status).toBe(201);
      expect(joined.body).toMatchObject({ maxPeers: 4, maxHeight: 480 });
      previewSessions.push(String(joined.body.sessionId));
    }
    await expect(previewRun("sessions", { callId: "preview", peerId: "ee".repeat(1952) }))
      .rejects.toMatchObject({ status: 429, extra: expect.objectContaining({ quota: "sfu", limit: 4 }) });
    for (const sessionId of previewSessions) {
      await previewRun("close", { sessionId }, "PUT");
    }

    const { run, a, b, published } = await callWithPull(h, t0);
    // The host caps the publisher's answer at what it charges
    const sdp = (published.body.sessionDescription as { sdp: string }).sdp;
    expect(sdp).toContain(`m=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\nb=AS:${PRO_VIDEO_BPS / 1000}\r\nb=TIAS:${PRO_VIDEO_BPS}\r\n`);
    expect(sdp).toContain(`b=AS:${SFU_AUDIO_CEILING_BPS / 1000}`);
    expect(sdp).not.toContain("b=AS:9999");
    // Kinds come from the publisher's offer, not from the client's track names
    const stored = await inDO(h.id, t => loadSfuSessions(t));
    expect(stored.find(s => s.sessionId === a)!.published.map(tr => [tr.trackName, tr.kind])).toEqual([["a-mic", "audio"], ["a-cam", "video"]]);
    expect(stored.find(s => s.sessionId === b)!.pulled.map(tr => tr.mid)).toEqual(["101", "102"]);

    // The pull is prepaid one lease ahead
    const rate = PRO_VIDEO_BPS + SFU_AUDIO_CEILING_BPS;
    expect(await mediaBytes(h)).toBe(bytesFor(PRO_VIDEO_BPS, SFU_LEASE_MS) + bytesFor(SFU_AUDIO_CEILING_BPS, SFU_LEASE_MS));

    // A heartbeat reporting 0 bytes received still extends (and pays for) the lease
    await setClock(h, t0 + 15_000);
    const beat = await run("heartbeat", { sessionId: b, receivedBytes: 0 });
    expect(beat.body).toMatchObject({ ok: true, continueSfu: true, paidUntil: t0 + 15_000 + SFU_LEASE_MS });
    const afterBeat = bytesFor(PRO_VIDEO_BPS, SFU_LEASE_MS + 15_000) + bytesFor(SFU_AUDIO_CEILING_BPS, SFU_LEASE_MS + 15_000);
    expect(await mediaBytes(h)).toBe(afterBeat);
    // The publisher's heartbeats cost nothing; neither does an inflated report raise or a zero report lower anything
    await run("heartbeat", { sessionId: a, receivedBytes: 400 * 1024 * 1024 });
    expect(await mediaBytes(h)).toBe(afterBeat);
    expect(Math.abs(afterBeat - bytesFor(rate, SFU_LEASE_MS + 15_000))).toBeLessThanOrEqual(1);

    // Pulling a track that is not published in this page's call is refused, before Cloudflare is asked
    await expect(run("tracks", { sessionId: b, tracks: [{ location: "remote", sessionId: "someone_elses_session", trackName: "cam" }] }))
      .rejects.toMatchObject({ status: 403, code: "track_not_in_call" });
    expect(fake.calls.filter(call => call.url.endsWith("/tracks/new"))).toHaveLength(2);

    // The publisher withdrawing its camera stops the camera pull's charge at once
    await setClock(h, t0 + 20_000);
    await run("close", { sessionId: a, endSession: false, tracks: [{ mid: "1" }], sessionDescription: { type: "offer", sdp: OFFER } }, "PUT");
    const left = await inDO(h.id, t => loadSfuSessions(t).find(s => s.sessionId === b)!);
    expect(left.pulled.map(tr => tr.trackName)).toEqual(["a-mic"]);
    await setClock(h, t0 + 30_000);
    await run("heartbeat", { sessionId: b, receivedBytes: 0 });
    expect(await mediaBytes(h)).toBe(afterBeat + bytesFor(SFU_AUDIO_CEILING_BPS, 15_000));
  });

  it("closes a session whose heartbeats stop at Cloudflare from the page alarm and charges it up to the close", async () => {
    const h = await create();
    const fake = fakeCloudflare();
    const t0 = Date.now();
    const { b, a } = await callWithPull(h, t0);
    const prepaid = await mediaBytes(h);
    // The page alarm is armed for the sessions' quiet deadline
    expect(await inDO(h.id, t => nextSfuDeadline(t))).toBe(t0 + 45_000);
    expect(await inDO(h.id, t => t.ctx.storage.getAlarm())).not.toBeNull();
    // From here the test runs each sweep itself. The real alarm is re-armed for "now" whenever the fake
    // clock passes a deadline, so under load it swept between two steps, after the close was allowed
    // but before the clock moved, and closed the sessions within time already paid for.
    await inDO(h.id, async t => {
      t.ctx.storage.setAlarm = async () => {};
      await t.ctx.storage.deleteAlarm();
    });

    // Nobody heartbeats; Cloudflare is unreachable at the first sweep: the session stays, prepaid another lease
    fake.failClose = true;
    await setClock(h, t0 + SFU_LEASE_MS + 1000);
    await inDO(h.id, t => sweepSfuSessions(t));
    const pending = await inDO(h.id, t => loadSfuSessions(t));
    expect(pending.map(s => [s.sessionId, s.ending])).toEqual([[a, true], [b, true]]);
    const rate = PRO_VIDEO_BPS + SFU_AUDIO_CEILING_BPS;
    // One second of arrears past the paid lease, then another lease while the close is retried
    const charged = await mediaBytes(h);
    expect(charged - prepaid).toBeGreaterThanOrEqual(bytesFor(rate, 1000 + SFU_LEASE_MS) - 2);
    expect(charged - prepaid).toBeLessThanOrEqual(bytesFor(rate, 1000 + SFU_LEASE_MS) + 2);
    // A heartbeat now is told to leave
    expect((await sfu(h)("heartbeat", { sessionId: b })).body).toMatchObject({ continueSfu: false, reason: "session_ended" });
    // The failed close is retried after a pause, never at once: the alarm is not re-armed into the past
    const retryAt = t0 + SFU_LEASE_MS + 1000 + SFU_CLOSE_RETRY_MS;
    expect(await inDO(h.id, t => nextSfuDeadline(t))).toBe(retryAt);
    const closesBefore = fake.closes().length;
    await inDO(h.id, t => sweepSfuSessions(t));
    expect(fake.closes().length).toBe(closesBefore);
    expect(await mediaBytes(h)).toBe(charged);

    // The retry reaches Cloudflare: every recorded track is force-closed and the sessions are gone
    fake.failClose = false;
    await setClock(h, t0 + 2 * SFU_LEASE_MS + 2000);
    await inDO(h.id, t => sweepSfuSessions(t));
    expect(await inDO(h.id, t => loadSfuSessions(t))).toEqual([]);
    expect(await inDO(h.id, t => nextSfuDeadline(t))).toBeNull();
    // The publisher's tracks are force-closed (so nothing reaches the pulls any more), the pulls with them
    const closes = fake.closes().filter(close => close.force);
    expect(closes.filter(close => close.session === a).at(-1)?.mids.sort()).toEqual(["0", "1"]);
    expect(closes.filter(close => close.session === b)[0]?.mids.sort()).toEqual(["101", "102"]);
    // Charged up to the close, no further
    const final = await mediaBytes(h);
    expect(final).toBeGreaterThan(charged);
    await setClock(h, t0 + 10 * SFU_LEASE_MS);
    await inDO(h.id, t => sweepSfuSessions(t));
    expect(await mediaBytes(h)).toBe(final);
  });

  it("refuses new sessions, pulls and TURN once the owner is over quota, and ends live sessions at the next heartbeat", async () => {
    const h = await create();
    const fake = fakeCloudflare();
    const t0 = Date.now();
    const { run, a, b } = await callWithPull(h, t0);
    await inDO(h.id, t => { t.env = { ...t.env, ...TURN_ENV, ...METERING_ENV }; });
    await recordAccountUsage(env, h.account!, { mediaBytes: 100 * GB });

    await expect(run("sessions", { callId: "standup", peerId: "cc".repeat(1952) })).rejects.toMatchObject({ status: 429, extra: expect.objectContaining({ quota: "media_bytes" }) });
    await expect(run("tracks", { sessionId: b, tracks: [{ location: "remote", sessionId: a, trackName: "a-mic" }] })).rejects.toMatchObject({ status: 429 });
    const answer = await ice(h);
    expect(answer).toMatchObject({ turnEnabled: false, sfuAvailable: false, turnUnavailable: { reason: "media_quota_exhausted" } });
    expect(fake.calls.some(call => call.url.includes("generate-ice-servers"))).toBe(false);

    // The heartbeat is the server's check: it ends the session at Cloudflare and says so
    await setClock(h, t0 + 15_000);
    const beat = await run("heartbeat", { sessionId: b, receivedBytes: 0 });
    expect(beat.body).toMatchObject({ ok: true, continueSfu: false, reason: "media_quota_exhausted" });
    expect(fake.closes().some(close => close.session === b && close.force)).toBe(true);
    expect((await inDO(h.id, t => loadSfuSessions(t))).map(s => s.sessionId)).toEqual([a]);
    // A client that ignores it and keeps going is refused
    await expect(run("heartbeat", { sessionId: b })).rejects.toMatchObject({ status: 403 });
    // The alarm ends whatever is left, heartbeat or not
    await inDO(h.id, t => sweepSfuSessions(t));
    expect(await inDO(h.id, t => loadSfuSessions(t))).toEqual([]);
  });

  it("parallel joins cannot pass one free SFU seat: exactly the plan's participant cap gets a session", async () => {
    const h = await create();
    fakeCloudflare();
    await applyPlanToAccount(env, h.account!, "pro");
    await configure(h);
    const run = sfu(h);
    const peers = Array.from({ length: 15 }, (_, i) => (i + 16).toString(16).repeat(1952));
    const outcomes = await Promise.allSettled(peers.map(peerId => run("sessions", { callId: "crowd", peerId })));
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(12);
    for (const o of outcomes.filter(o => o.status === "rejected")) expect((o as PromiseRejectedResult).reason).toMatchObject({ status: 429 });
    expect((await inDO(h.id, t => loadSfuSessions(t))).filter(s => s.callId === "crowd")).toHaveLength(12);
  });

  it("charges nothing for a mesh-only call: ICE answers, published-but-unpulled SFU tracks and empty TURN analytics", async () => {
    const h = await create();
    fakeCloudflare();
    await applyPlanToAccount(env, h.account!, "pro");
    await inDO(h.id, t => { t.env = { ...t.env, ...SFU_ENV, ...TURN_ENV, ...METERING_ENV }; });
    expect((await ice(h)).turnEnabled).toBe(true);
    const run = sfu(h);
    const a = await run("sessions", { callId: "solo", peerId: "aa".repeat(1952) });
    await run("tracks", { sessionId: a.body.sessionId, sessionDescription: { type: "offer", sdp: OFFER }, tracks: [{ location: "local", mid: "1", trackName: "cam" }] });
    await inDO(h.id, (t: Tendril) => { t.skew += 15_000; });
    await run("heartbeat", { sessionId: a.body.sessionId, receivedBytes: 0 });
    await run("close", { sessionId: a.body.sessionId }, "PUT");
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response(JSON.stringify({ data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [] }] } } }), { status: 200 }));
    await env.ACCOUNTS!.prepare("DELETE FROM turn_usage_reconciled").run();
    await reconcileTurnUsage({ ...env, ...TURN_ENV, ...METERING_ENV }, Date.now() + TURN_USAGE_LAG_MS + 5 * 60_000);
    expect(await mediaBytes(h)).toBe(0);
  });

  it("makes SFU charges taken while a premium grant is active complimentary", async () => {
    const h = await create();
    fakeCloudflare();
    const t0 = Date.now();
    await createPremiumGrant(env, "operator:testing", { id: crypto.randomUUID(), accountId: h.account!, plan: "team", reason: "Video testing", expiresAt: t0 + 60 * 60_000 }, t0 - 1000);
    const { run, b } = await callWithPull(h, t0);
    await setClock(h, t0 + 15_000);
    await run("heartbeat", { sessionId: b });
    const usage = (await getAccountEntitlements(env, h.account!)).usage;
    expect(usage.mediaBytes).toBeGreaterThan(0);
    expect(usage.complimentaryMediaBytes).toBe(usage.mediaBytes);
  });
});

describe("SDP helpers", () => {
  it("reads each mid's media kind and caps audio and video sections in place of any existing bandwidth", () => {
    expect([...sdpKindsByMid(OFFER)]).toEqual([["0", "audio"], ["1", "video"]]);
    const capped = capSdpBandwidth(ANSWER, 1_200_000);
    expect(capped.split("\r\n").filter(line => line.startsWith("b="))).toEqual(["b=AS:128", "b=TIAS:128000", "b=AS:1200", "b=TIAS:1200000"]);
    // No connection line in a section: the cap goes right after m=
    const bare = capSdpBandwidth("v=0\nm=video 9 RTP/AVP 96\na=mid:0\nm=application 9 DTLS/SCTP 5000\na=mid:1\n", 1_000_000);
    expect(bare).toBe("v=0\nm=video 9 RTP/AVP 96\nb=AS:1000\nb=TIAS:1000000\na=mid:0\nm=application 9 DTLS/SCTP 5000\na=mid:1\n");
  });
});
