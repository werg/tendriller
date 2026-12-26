/**
 * Cloudflare Realtime for a page: TURN credentials for its direct links and the call SFU's control
 * plane. Media bytes stay on Cloudflare's network; the page's Durable Object gates membership and
 * entitlements and is the source of truth for what the owner is charged.
 *
 * Metering (docs/PRICING.md "How media is metered"):
 * - SFU: the host creates every session and track, so it charges a bound it computes itself:
 *   each pulled track costs its kind's bitrate ceiling (`sfuTrackCeilingBps`) for as long as it
 *   is pulled, prepaid `SFU_LEASE_MS` ahead. A session must heartbeat to keep its lease; one that
 *   stops is closed at Cloudflare by the page's alarm (`sweepSfuSessions`) and charged up to the
 *   close. What a client reports it received is a diagnostic only and never changes the charge.
 * - TURN: every credential is minted with a random Cloudflare `customIdentifier` recorded against
 *   the owner account; `billing/turn-usage.ts` charges Cloudflare's TURN analytics per identifier.
 * - Direct peer-to-peer media never touches either and is never charged.
 */
import type { Principal } from "./access";
import { participantIdentity } from "./access";
import { canConsumeMedia, getAccountEntitlements, quotaError, recordAccountUsage, type AccountEntitlements } from "./billing/entitlements";
import type { Env } from "./env";
import { HttpError, isPlainObject, json, readJson } from "./http";
import type { Tendril } from "./tendril";
import { publicBase } from "./urls";
import { TtlCache } from "./isolate-cache";

const DEFAULT_REALTIME_BASE = "https://rtc.live.cloudflare.com/v1";
const DEFAULT_STUN_SERVER = Object.freeze({ urls: "stun:stun.cloudflare.com:3478" });
const MAX_USAGE_REPORT_BYTES = 512 * 1024 * 1024;

/** How far ahead each heartbeat prepays a session's pulled tracks. */
export const SFU_LEASE_MS = 60_000;
/** How often the page's SFU transport heartbeats (`peers/sfu/heartbeat`). */
export const SFU_HEARTBEAT_MS = 15_000;
/** A session with no heartbeat for this long is abandoned: the host closes it at Cloudflare. */
export const SFU_HEARTBEAT_GRACE_MS = 45_000;
/** The pause before the sweep retries a close Cloudflare refused (well within the prepaid lease). */
export const SFU_CLOSE_RETRY_MS = 30_000;
/** Sessions one page may hold at once, across all of its calls. */
export const MAX_PAGE_SFU_SESSIONS = 128;
/** The bitrate charged for a pulled audio track (and capped in the SDP the host answers with). */
export const SFU_AUDIO_CEILING_BPS = 128_000;

/** The bitrate charged for a pulled track: audio, or video at the plan's maximum height. */
export function sfuTrackCeilingBps(kind: SfuTrackKind, maxHeight: number): number {
  if (kind === "audio") return SFU_AUDIO_CEILING_BPS;
  if (maxHeight >= 1080) return 4_500_000;
  if (maxHeight >= 720) return 2_500_000;
  return 1_200_000;
}

type SfuTrackKind = "audio" | "video";

export interface SfuPublishedTrack {
  trackName: string;
  mid?: string;
  /** From the publisher's SDP offer for this mid (what Cloudflare negotiates), not from a client field. */
  kind: SfuTrackKind;
}

export interface SfuPulledTrack {
  /** The mid Cloudflare assigned to the pull in this session. */
  mid?: string;
  trackName: string;
  fromSession: string;
  kind: SfuTrackKind;
  bps: number;
  /** Server time this pull is charged up to. */
  paidUntil: number;
}

/** One SFU session, kept in the page's storage (`sfu_session:<id>`) so eviction cannot lose a charge. */
export interface SfuSessionRecord {
  sessionId: string;
  callId: string;
  peerId: string;
  route: string;
  createdAt: number;
  lastHeartbeatAt: number;
  published: SfuPublishedTrack[];
  pulled: SfuPulledTrack[];
  /** Bytes the host charged for this session (its bound, prepaid lease included). */
  chargedBytes: number;
  /** Bytes the client said it received: diagnostics only. */
  reportedBytes: number;
  /** The host is closing it at Cloudflare (a close failed and is retried by the sweep). */
  ending?: boolean;
  /** When the sweep next retries a failed close (an `ending` session's only deadline). */
  retryAt?: number;
}

const SESSIONS_KEY = "sfu_sessions";
const sessionKey = (id: string) => `sfu_session:${id}`;

export function turnConfigured(env: Env): boolean {
  return Boolean(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN);
}

export function sfuConfigured(env: Env): boolean {
  return Boolean(env.CF_REALTIME_APP_ID && env.CF_REALTIME_API_TOKEN);
}

/** Whether this host can read Cloudflare's TURN analytics, and so charge TURN relay. */
export function turnMeteringConfigured(env: Env): boolean {
  return Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CF_ANALYTICS_API_TOKEN);
}

export function realtimeBase(env: Env): string {
  return (env.CF_REALTIME_API_BASE || DEFAULT_REALTIME_BASE).replace(/\/+$/, "");
}

// ---------------------------------------------------------------- session storage

function sessionIds(t: Tendril): string[] {
  return t.db.get<string[]>(SESSIONS_KEY, []);
}

/** A private copy of one stored session. */
export function loadSfuSession(t: Tendril, id: string): SfuSessionRecord | null {
  const stored = t.db.get<SfuSessionRecord | null>(sessionKey(id), null);
  return stored ? structuredClone(stored) : null;
}

export function loadSfuSessions(t: Tendril): SfuSessionRecord[] {
  return sessionIds(t).map(id => loadSfuSession(t, id)).filter((s): s is SfuSessionRecord => s !== null);
}

function saveSession(t: Tendril, session: SfuSessionRecord): void {
  t.db.set(sessionKey(session.sessionId), session);
  const ids = sessionIds(t);
  if (!ids.includes(session.sessionId)) t.db.set(SESSIONS_KEY, [...ids, session.sessionId]);
  t.scheduleAlarm();
}

function deleteSession(t: Tendril, id: string): void {
  t.db.del(sessionKey(id));
  const ids = sessionIds(t).filter(other => other !== id);
  if (ids.length) t.db.set(SESSIONS_KEY, ids); else t.db.del(SESSIONS_KEY);
}

/** SFU sessions a request is opening at Cloudflare on this page's object (not yet saved). */
const openingSeats = new WeakMap<Tendril, Map<symbol, { callId: string; peerId: string }>>();
function openingSessions(t: Tendril): Map<symbol, { callId: string; peerId: string }> {
  let seats = openingSeats.get(t);
  if (!seats) openingSeats.set(t, seats = new Map());
  return seats;
}

/** When the sweep must next look at a session: its lease lapsing or its heartbeat going quiet. */
function sessionDue(s: SfuSessionRecord): number {
  // A close that failed is retried after a pause, not at once: its heartbeat deadline has long
  // passed, so without this the page alarm would re-arm a millisecond out, forever
  if (s.ending && s.retryAt !== undefined) return s.retryAt;
  const quiet = s.lastHeartbeatAt + SFU_HEARTBEAT_GRACE_MS;
  return s.pulled.length ? Math.min(quiet, ...s.pulled.map(pull => pull.paidUntil)) : quiet;
}

/** The page alarm's SFU deadline (`Tendril.scheduleCommittedAlarm`), or null without sessions. */
export function nextSfuDeadline(t: Tendril): number | null {
  const sessions = loadSfuSessions(t);
  return sessions.length ? Math.min(...sessions.map(sessionDue)) : null;
}

// ---------------------------------------------------------------- charging

/** Charge every pull of `session` up to `until`; returns the bytes and the earliest start charged. */
function accrue(session: SfuSessionRecord, until: number, pulls: SfuPulledTrack[] = session.pulled): { bytes: number; from: number } {
  let bytes = 0, from = until;
  for (const pull of pulls) {
    if (pull.paidUntil >= until) continue;
    from = Math.min(from, pull.paidUntil);
    bytes += Math.ceil((until - pull.paidUntil) * pull.bps / 8000);
    pull.paidUntil = until;
  }
  session.chargedBytes += bytes;
  return { bytes, from };
}

async function chargeOwner(t: Tendril, bytes: number, from: number, now: number): Promise<void> {
  const owner = t.db.get<string | null>("owner_account", null);
  if (!owner || bytes <= 0) return;
  // A premium grant overlapping the charged interval makes it complimentary (entitlements.ts).
  await recordAccountUsage(t.env, owner, { mediaBytes: bytes }, now, { mediaIntervalStart: Math.min(from, now) });
}

function mediaAllowed(env: Env, ent: AccountEntitlements | null): boolean {
  return Boolean(ent && sfuConfigured(env) && ent.quotas.sfuEnabled && canConsumeMedia(ent).allowed);
}

// ---------------------------------------------------------------- Cloudflare

async function sfuFetch<T>(env: Env, method: string, path: string, body?: unknown): Promise<T> {
  if (!sfuConfigured(env)) {
    throw new HttpError(503, "sfu_unconfigured", "Cloudflare Realtime SFU is not configured on this host.");
  }
  const url = `${realtimeBase(env)}/apps/${encodeURIComponent(env.CF_REALTIME_APP_ID!)}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${env.CF_REALTIME_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new HttpError(502, "sfu_upstream_error", `Cloudflare Realtime SFU error (${res.status})`, {
      status: res.status,
      detail: detail.slice(0, 300),
    });
  }
  return await res.json() as T;
}

const upstreamGone = (error: unknown) => error instanceof HttpError && error.extra?.status === 404;

/**
 * Force-close every track of a session at Cloudflare: the ones Cloudflare lists for it, and the
 * ones the host recorded. True when nothing of it can still carry media.
 */
async function closeUpstream(env: Env, s: SfuSessionRecord): Promise<boolean> {
  if (!sfuConfigured(env)) return true;
  const path = `/sessions/${encodeURIComponent(s.sessionId)}`;
  const mids = new Set<string>();
  for (const track of [...s.published, ...s.pulled]) if (track.mid) mids.add(track.mid);
  try {
    const info = await sfuFetch<{ tracks?: unknown }>(env, "GET", path);
    for (const track of Array.isArray(info.tracks) ? info.tracks : []) {
      if (isPlainObject(track) && typeof track.mid === "string" && track.status !== "inactive") mids.add(track.mid);
    }
  } catch (error) {
    if (upstreamGone(error)) return true;
    // Otherwise close what the host recorded.
  }
  if (!mids.size) return true;
  try {
    await sfuFetch(env, "PUT", `${path}/tracks/close`, { tracks: [...mids].map(mid => ({ mid })), force: true });
    return true;
  } catch (error) {
    if (upstreamGone(error)) return true;
    console.error("Closing an SFU session at Cloudflare failed; the sweep retries it", error);
    return false;
  }
}

/**
 * End a session: charge its pulls up to now, close it at Cloudflare, then stop charging the pulls
 * other sessions hold of its tracks. When Cloudflare cannot be reached the session stays, marked
 * `ending` and prepaid another lease, and the sweep retries the close.
 */
export async function endSfuSession(t: Tendril, id: string): Promise<boolean> {
  const started = t.now();
  const s = loadSfuSession(t, id);
  if (!s) return true;
  s.ending = true;
  const arrears = accrue(s, started);
  saveSession(t, s);
  await chargeOwner(t, arrears.bytes, arrears.from, started);
  const closed = await closeUpstream(t.env, s);
  const now = t.now();
  const current = loadSfuSession(t, id);
  if (!closed) {
    if (current) {
      const lease = accrue(current, now + SFU_LEASE_MS);
      current.retryAt = now + SFU_CLOSE_RETRY_MS;
      saveSession(t, current);
      await chargeOwner(t, lease.bytes, lease.from, now);
    }
    return false;
  }
  if (current) deleteSession(t, id);
  const charges: Array<{ bytes: number; from: number }> = [];
  for (const other of loadSfuSessions(t)) {
    const ending = other.pulled.filter(pull => pull.fromSession === id);
    if (!ending.length) continue;
    charges.push(accrue(other, now, ending));
    other.pulled = other.pulled.filter(pull => pull.fromSession !== id);
    saveSession(t, other);
  }
  for (const charge of charges) await chargeOwner(t, charge.bytes, charge.from, now);
  return true;
}

/**
 * The page alarm's SFU check. Ends every session whose heartbeat went quiet, whose close is
 * pending, or whose owner may no longer use the SFU (quota, plan, configuration), charging each up
 * to its close; renews the lease of any live session the alarm reached first.
 */
export async function sweepSfuSessions(t: Tendril): Promise<void> {
  const ids = sessionIds(t);
  if (!ids.length) return;
  const owner = t.db.get<string | null>("owner_account", null);
  const ent = owner ? await getAccountEntitlements(t.env, owner, t.now()) : null;
  const allowed = mediaAllowed(t.env, ent);
  for (const id of ids) {
    const s = loadSfuSession(t, id);
    if (!s) continue;
    const now = t.now();
    if (s.ending && s.retryAt !== undefined && s.retryAt > now) continue;
    if (!allowed || s.ending || s.lastHeartbeatAt + SFU_HEARTBEAT_GRACE_MS <= now) {
      await endSfuSession(t, id);
      continue;
    }
    if (sessionDue(s) <= now) {
      const lease = accrue(s, now + SFU_LEASE_MS);
      saveSession(t, s);
      await chargeOwner(t, lease.bytes, lease.from, now);
    }
  }
}

// ---------------------------------------------------------------- SDP

/** The media kind of each mid in an SDP. */
export function sdpKindsByMid(sdp: unknown): Map<string, string> {
  const kinds = new Map<string, string>();
  if (typeof sdp !== "string") return kinds;
  let kind: string | null = null;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) kind = line.slice(2).split(" ")[0] ?? null;
    else if (kind && line.startsWith("a=mid:")) kinds.set(line.slice(6).trim(), kind);
  }
  return kinds;
}

/**
 * Cap each audio and video section of an SDP answer at the bitrate the host charges for it
 * (`b=AS`/`b=TIAS`). A browser that applies the answer keeps its encoder under the cap.
 */
export function capSdpBandwidth(sdp: string, videoBps: number): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const out: string[] = [];
  let cap: number | null = null, inMedia = false, placed = true;
  const place = () => {
    if (!placed && cap !== null) out.push(`b=AS:${Math.ceil(cap / 1000)}`, `b=TIAS:${cap}`);
    placed = true;
  };
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      place();
      inMedia = true;
      const kind = line.slice(2).split(" ")[0];
      cap = kind === "video" ? videoBps : kind === "audio" ? SFU_AUDIO_CEILING_BPS : null;
      placed = cap === null;
      out.push(line);
      continue;
    }
    if (inMedia && line.startsWith("b=")) continue;
    // RFC 8866 order: m=, i=, c=, b=, then k= and a=.
    if (inMedia && !placed && !line.startsWith("i=") && !line.startsWith("c=")) place();
    out.push(line);
  }
  place();
  return out.join(eol);
}

function capAnswer<T>(response: T, ent: AccountEntitlements): T {
  if (!isPlainObject(response) || !isPlainObject(response.sessionDescription)) return response;
  const description = response.sessionDescription;
  if (description.type !== "answer" || typeof description.sdp !== "string") return response;
  const videoBps = sfuTrackCeilingBps("video", ent.quotas.sfuMaxHeight);
  return { ...response, sessionDescription: { ...description, sdp: capSdpBandwidth(description.sdp, videoBps) } };
}

// ---------------------------------------------------------------- TURN

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
  credentialType?: string;
}

interface SfuForwardTrack {
  location: "local" | "remote";
  trackName: string;
  mid?: string;
  sessionId?: string;
}

interface SfuSessionDescriptionPayload {
  sessionDescription?: Record<string, unknown>;
}

interface SfuTracksBody extends SfuSessionDescriptionPayload {
  tracks: SfuForwardTrack[];
}

interface SfuTracksResponse extends SfuSessionDescriptionPayload {
  tracks?: Array<{
    trackName?: string;
    sessionId?: string;
    mid?: string;
    errorCode?: string;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

function isIceServer(item: unknown): item is IceServer {
  return isPlainObject(item) && (typeof item.urls === "string" || Array.isArray(item.urls));
}

async function mintTurnIceServers(env: Env, ttlSeconds: number, customIdentifier: string): Promise<IceServer[]> {
  const url = `${realtimeBase(env)}/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID!)}/credentials/generate-ice-servers`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ttl: ttlSeconds, customIdentifier }),
  });
  if (!res.ok) {
    throw new HttpError(502, "turn_upstream_error", `Cloudflare TURN credential request failed (${res.status})`);
  }
  const data = await res.json() as { iceServers?: unknown };
  if (Array.isArray(data.iceServers)) {
    return data.iceServers.filter(isIceServer);
  }
  if (isIceServer(data.iceServers)) {
    return [data.iceServers];
  }
  return [];
}

/**
 * Minted TURN credentials live 3600 seconds. One page reuses them for at most
 * 20 minutes, so every handed-out set stays valid for at least 40 minutes, and
 * the upstream mint runs at most three times an hour per page and isolate
 * instead of once per peer connection. Entitlement checks still run on every
 * request; this only avoids repeating the upstream call.
 */
const TURN_TTL_SECONDS = 3600;
const TURN_REUSE_MS = 20 * 60_000;
interface MintedTurn { ident: string; servers: IceServer[]; expiresAtMs: number }
const turnCredentials = new TtlCache<MintedTurn | null>(TURN_REUSE_MS, 0, 512);
/** How long a STUN-only answer stands before a page asks again (TURN may have become available). */
export const STUN_ONLY_TTL_MS = 10 * 60_000;

function turnIdent(): string {
  // Cloudflare's customIdentifier: at most 32 ASCII characters, and visible to TURN users, so random.
  return [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function turnUsernames(servers: IceServer[]): string[] {
  return [...new Set(servers.map(server => server.username).filter((name): name is string => typeof name === "string" && name.length > 0))];
}

/**
 * One credential set per page and owner, recorded against the owner before it is minted, so every
 * byte Cloudflare reports for its identifier has an account to charge.
 */
async function pageTurnIceServers(env: Env, pageId: string, accountId: string, now: number): Promise<MintedTurn | null> {
  const key = `${env.CF_TURN_KEY_ID}|${pageId}|${accountId}`;
  const load = async (): Promise<MintedTurn | null> => {
    if (!env.ACCOUNTS) throw new HttpError(503, "turn_unattributed", "TURN credentials need the accounts database to be metered.");
    const ident = turnIdent(), expiresAtMs = now + TURN_TTL_SECONDS * 1000;
    await env.ACCOUNTS.prepare("INSERT INTO turn_credentials (ident, account_id, page_id, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(ident, accountId, pageId, now, expiresAtMs).run();
    const servers = await mintTurnIceServers(env, TURN_TTL_SECONDS, ident);
    if (!servers.length) return null; // Not remembered: the next request retries upstream.
    await env.ACCOUNTS.prepare("UPDATE turn_credentials SET usernames = ? WHERE ident = ?")
      .bind(JSON.stringify(turnUsernames(servers)), ident).run();
    return { ident, servers, expiresAtMs };
  };
  let minted = await turnCredentials.get(key, load);
  if (minted) {
    // The usage reconciler revokes an over-quota owner's credentials; never hand out a revoked set.
    const row = await env.ACCOUNTS!.prepare("SELECT revoked_at FROM turn_credentials WHERE ident = ?").bind(minted.ident).first<{ revoked_at: number | null }>();
    if (!row || row.revoked_at !== null) {
      turnCredentials.delete(key);
      minted = await turnCredentials.get(key, load);
    }
  }
  return minted ? { ...minted, servers: structuredClone(minted.servers) } : null;
}

export type TurnUnavailableReason =
  | "turn_unconfigured" | "claim_required" | "media_quota_exhausted" | "turn_unmetered" | "turn_upstream_error";

const TURN_UNAVAILABLE: Record<TurnUnavailableReason, string> = {
  turn_unconfigured: "This host has no Cloudflare TURN credentials. Direct links use STUN only.",
  claim_required: "TURN relay is billed to the page owner. Claim this page to relay links that cannot connect directly.",
  media_quota_exhausted: "The page owner's monthly media allowance (call SFU and TURN relay) is used up. Links that can connect directly still work; enable pay-as-you-go or raise the spend cap to relay the rest.",
  turn_unmetered: "This host cannot meter TURN relay (no Cloudflare analytics token), so it relays only for owners with unlimited media. Direct links still work.",
  turn_upstream_error: "Cloudflare TURN did not issue credentials. Direct links use STUN only; ask again later.",
};

/**
 * `POST /_tendril/peers/ice` — the page's one ICE policy: STUN plus short-lived Cloudflare TURN
 * credentials within the owner's media plan, `expiresAtMs` (when the TURN credentials lapse, or
 * when a STUN-only answer should be asked again), and whether the call SFU is available
 * (`sfuAvailable`: this deployment has Cloudflare Realtime SFU credentials and the owner's plan
 * includes group video and has media left). Never fails when quota is exhausted: it answers STUN
 * only with `turnUnavailable: { reason, message }`, so direct links keep working.
 */
export async function handleRealtimeIce(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") throw new HttpError(405, "method_not_allowed");
  participantIdentity(t, principal);
  const ownerAccount = t.db.get<string | null>("owner_account", null);
  const origin = publicBase(t.env);
  const ent = ownerAccount ? await getAccountEntitlements(t.env, ownerAccount, t.now()) : null;
  const allowed = ent ? canConsumeMedia(ent).allowed : false;
  const unmeteredOwner = Boolean(ent && (ent.unlimitedHost || ent.quotas.mediaBytesPerMonth === null));

  let iceServers: IceServer[] = [{ ...DEFAULT_STUN_SERVER }];
  let expiresAtMs = t.now() + STUN_ONLY_TTL_MS;
  let unavailable: TurnUnavailableReason | null = null;
  if (!turnConfigured(t.env)) unavailable = "turn_unconfigured";
  else if (!ownerAccount || !ent) unavailable = "claim_required";
  else if (!allowed) unavailable = "media_quota_exhausted";
  else if (!turnMeteringConfigured(t.env) && !unmeteredOwner) unavailable = "turn_unmetered";
  else {
    try {
      const minted = await pageTurnIceServers(t.env, t.tid, ownerAccount, t.now());
      if (minted) {
        iceServers = [{ ...DEFAULT_STUN_SERVER }, ...minted.servers];
        expiresAtMs = minted.expiresAtMs;
      } else unavailable = "turn_upstream_error";
    } catch (err) {
      console.error("TURN credential minting failed; falling back to STUN", err);
      unavailable = "turn_upstream_error";
    }
  }

  return json({
    iceServers,
    turnEnabled: unavailable === null,
    turnUnavailable: unavailable ? { reason: unavailable, message: TURN_UNAVAILABLE[unavailable] } : null,
    expiresAtMs,
    sfuAvailable: mediaAllowed(t.env, ent),
    sfuConfigured: sfuConfigured(t.env),
    sfuLimits: {
      maxPeers: ent?.quotas.sfuMaxPeers ?? 0,
      maxHeight: ent?.quotas.sfuMaxHeight ?? 0,
    },
    mediaQuota: {
      plan: ent?.plan ?? "free",
      usedBytes: ent?.usage.mediaBytes ?? 0,
      limitBytes: ent?.quotas.mediaBytesPerMonth ?? null,
      paygEnabled: ent?.paygEnabled ?? false,
      withinSpendCap: ent?.overage.withinSpendCap ?? false,
      exhausted: ent ? !allowed : false,
      resetsAt: ent?.usage.resetsAt ?? null,
      upgradeUrl: `${origin}/dashboard/billing`,
      pricingUrl: `${origin}/pricing`,
      selfHostUrl: `${origin}/self-host`,
    },
  });
}

// ---------------------------------------------------------------- SFU control plane

function validId(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || !/^[A-Za-z0-9_.:-]+$/.test(value)) {
    throw new HttpError(400, "bad_request", "Expected a bounded identifier.");
  }
  return value;
}

function validTrackName(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 160) throw new HttpError(400, "bad_request", "Expected a track name.");
  return value;
}

function ownedSession(t: Tendril, id: string, route: string): SfuSessionRecord {
  const s = loadSfuSession(t, id);
  if (!s || s.route !== route) throw new HttpError(403, "forbidden", "Unknown or unowned SFU session.");
  return s;
}

function mediaQuotaError(t: Tendril, ent: AccountEntitlements): HttpError {
  const isPaygCapped = ent.paygEnabled && !ent.overage.withinSpendCap;
  return quotaError({
    env: t.env,
    status: 429,
    quota: "media_bytes",
    plan: ent.plan,
    used: ent.usage.mediaBytes,
    limit: ent.quotas.mediaBytesPerMonth ?? 0,
    resetsAt: ent.usage.resetsAt,
    message: isPaygCapped
      ? "Monthly pay-as-you-go media spend cap reached. Raise or disable your spend cap in billing settings, or fall back to direct P2P / audio-only."
      : `Monthly SFU/TURN media allowance reached on ${ent.plan}.`,
    localAlternative: "Switch to audio-only or direct P2P mesh, enable pay-as-you-go in billing, or self-host with your own Cloudflare Realtime account (1 TB/mo free).",
  });
}

function quotaAnswer(ent: AccountEntitlements) {
  return {
    usedBytes: ent.usage.mediaBytes,
    limitBytes: ent.quotas.mediaBytesPerMonth,
    paygEnabled: ent.paygEnabled,
    withinSpendCap: ent.overage.withinSpendCap,
  };
}

/**
 * Authenticated SFU control plane (`peers/sfu/*`):
 * - `GET  peers/sfu/room?callId=...`
 * - `POST peers/sfu/sessions`
 * - `POST peers/sfu/tracks` (publish `local` tracks; pull `remote` tracks published in this page's call)
 * - `PUT  peers/sfu/renegotiate`
 * - `PUT  peers/sfu/close`
 * - `POST peers/sfu/heartbeat` (keeps the session's lease; `continueSfu: false` when it must end)
 */
export async function handleRealtimeSfu(
  t: Tendril,
  req: Request,
  url: URL,
  action: string,
  principal: Principal,
): Promise<Response> {
  const { route } = participantIdentity(t, principal);
  const ownerAccount = t.db.get<string | null>("owner_account", null);
  if (!ownerAccount) {
    throw new HttpError(403, "claim_required", "Claim this page before using SFU media routing.");
  }
  const ent = await getAccountEntitlements(t.env, ownerAccount, t.now());

  if (action === "room") {
    if (req.method !== "GET") throw new HttpError(405, "method_not_allowed");
    const callId = validId(url.searchParams.get("callId") ?? "main", 64);
    const peers = loadSfuSessions(t)
      .filter(entry => entry.callId === callId && !entry.ending)
      .map(entry => ({ sessionId: entry.sessionId, peerId: entry.peerId, tracks: entry.published }));
    return json({ callId, peers, maxPeers: ent.quotas.sfuMaxPeers, maxHeight: ent.quotas.sfuMaxHeight });
  }

  if (action === "heartbeat") {
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
    const body = await readJson(req, 8192);
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    const sessionId = validId(body.sessionId, 160);
    const received = Number(body.receivedBytes ?? 0);
    if (!Number.isFinite(received) || received < 0 || received > MAX_USAGE_REPORT_BYTES) {
      throw new HttpError(400, "bad_request", "Invalid received byte count.");
    }
    const s = ownedSession(t, sessionId, route);
    const now = t.now();
    s.lastHeartbeatAt = now;
    s.reportedBytes += Math.floor(received);
    if (s.ending || !mediaAllowed(t.env, ent)) {
      saveSession(t, s);
      await endSfuSession(t, sessionId);
      return json({ ok: true, continueSfu: false, reason: s.ending ? "session_ended" : "media_quota_exhausted", ...quotaAnswer(ent) });
    }
    const lease = accrue(s, now + SFU_LEASE_MS);
    saveSession(t, s);
    await chargeOwner(t, lease.bytes, lease.from, now);
    // Diagnostics: a receiver that got more than the bound means a publisher ignored its cap.
    if (s.reportedBytes > s.chargedBytes * 1.25 + 1024 * 1024) {
      console.warn("SFU session received more than its metered bound", { sessionId, reportedBytes: s.reportedBytes, chargedBytes: s.chargedBytes });
    }
    const updated = lease.bytes ? await getAccountEntitlements(t.env, ownerAccount, t.now()) : ent;
    return json({
      ok: true,
      continueSfu: mediaAllowed(t.env, updated),
      chargedBytes: s.chargedBytes,
      paidUntil: now + SFU_LEASE_MS,
      heartbeatMs: SFU_HEARTBEAT_MS,
      ...quotaAnswer(updated),
    });
  }

  // Closing an existing SFU session must always succeed even after quota is exhausted.
  if (action === "close") {
    if (req.method !== "PUT" && req.method !== "POST") throw new HttpError(405, "method_not_allowed");
    const body = await readJson(req, 64 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    const sessionId = validId(body.sessionId, 160);
    const s = ownedSession(t, sessionId, route);
    if (body.endSession !== false) {
      const closed = await endSfuSession(t, s.sessionId);
      return json({ ok: true, closed });
    }
    const mids = (Array.isArray(body.tracks) ? body.tracks : [])
      .map(track => isPlainObject(track) && typeof track.mid === "string" && track.mid ? track.mid : null)
      .filter((mid): mid is string => mid !== null);
    if (!mids.length || mids.length > 64) throw new HttpError(400, "bad_request", "Supply 1..64 track mids to close.");
    const res = await sfuFetch<Record<string, unknown>>(
      t.env, "PUT", `/sessions/${encodeURIComponent(sessionId)}/tracks/close`, {
        tracks: mids.map(mid => ({ mid })),
        force: body.force === true,
        ...(isPlainObject(body.sessionDescription) ? { sessionDescription: body.sessionDescription } : {}),
      },
    );
    // Cloudflare closed these mids: their pulls stop being charged, and so do other sessions' pulls
    // of the tracks they published.
    const now = t.now();
    const current = loadSfuSession(t, sessionId);
    const charges: Array<{ bytes: number; from: number }> = [];
    if (current) {
      const closing = new Set(mids);
      const withdrawn = new Set(current.published.filter(track => track.mid && closing.has(track.mid)).map(track => track.trackName));
      charges.push(accrue(current, now, current.pulled.filter(pull => pull.mid && closing.has(pull.mid))));
      current.pulled = current.pulled.filter(pull => !pull.mid || !closing.has(pull.mid));
      current.published = current.published.filter(track => !track.mid || !closing.has(track.mid));
      current.lastHeartbeatAt = now;
      saveSession(t, current);
      if (withdrawn.size) {
        for (const other of loadSfuSessions(t)) {
          const ending = other.pulled.filter(pull => pull.fromSession === sessionId && withdrawn.has(pull.trackName));
          if (!ending.length) continue;
          charges.push(accrue(other, now, ending));
          other.pulled = other.pulled.filter(pull => !ending.includes(pull));
          saveSession(t, other);
        }
      }
    }
    for (const charge of charges) await chargeOwner(t, charge.bytes, charge.from, now);
    return json(capAnswer(res, ent));
  }

  // Remaining SFU control actions require SFU entitlement & media budget.
  if (!sfuConfigured(t.env)) {
    throw new HttpError(503, "sfu_unconfigured", "Cloudflare Realtime SFU is not configured on this host.");
  }
  if (!ent.quotas.sfuEnabled) {
    throw quotaError({
      env: t.env,
      status: 402,
      quota: "sfu",
      plan: ent.plan,
      used: 0,
      limit: 0,
      resetsAt: null,
      message: "Multi-party SFU video routing requires Pro or Team (or self-hosting with your own Cloudflare Realtime keys).",
      localAlternative: "Direct peer-to-peer WebRTC audio, video, and live captions remain free when networks permit direct connections.",
    });
  }
  if (!canConsumeMedia(ent).allowed) throw mediaQuotaError(t, ent);

  if (action === "sessions") {
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
    const body = await readJson(req, 64 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    const callId = validId(body.callId ?? "main", 64);
    const peerId = validId(body.peerId, 3904);
    // A reload leaves the peer's previous session behind: end it (and its charge) first.
    for (const existing of loadSfuSessions(t)) {
      if (existing.callId === callId && existing.peerId === peerId && existing.route === route) await endSfuSession(t, existing.sessionId);
    }
    const sessions = loadSfuSessions(t);
    // Sessions being opened at Cloudflare right now count too: the check and the reservation below
    // run with no await between them, so parallel requests cannot all pass one free seat
    const opening = openingSessions(t);
    const openingInCall = [...opening.values()].filter(entry => entry.callId === callId && entry.peerId !== peerId).length;
    const activeInCall = sessions.filter(entry => entry.callId === callId && entry.peerId !== peerId && !entry.ending).length + openingInCall;
    if (ent.quotas.sfuMaxPeers > 0 && activeInCall >= ent.quotas.sfuMaxPeers) {
      throw quotaError({
        env: t.env,
        status: 429,
        quota: "sfu",
        plan: ent.plan,
        used: activeInCall,
        limit: ent.quotas.sfuMaxPeers,
        resetsAt: null,
        message: `This SFU room reached its ${ent.quotas.sfuMaxPeers}-participant limit on ${ent.plan}.`,
        localAlternative: "Upgrade to Team for up to 50 SFU participants, or self-host with your own Cloudflare Realtime credentials.",
      });
    }
    if (sessions.length + opening.size >= MAX_PAGE_SFU_SESSIONS) {
      throw new HttpError(429, "sfu_sessions_full", `This page holds ${MAX_PAGE_SFU_SESSIONS} SFU sessions already.`);
    }
    const seat = Symbol("sfu-seat");
    opening.set(seat, { callId, peerId });
    let created: { sessionId: string; sessionDescription?: unknown };
    try {
      const cfPayload: SfuSessionDescriptionPayload = {};
      if (isPlainObject(body.sessionDescription)) cfPayload.sessionDescription = body.sessionDescription;
      created = await sfuFetch<{ sessionId: string; sessionDescription?: unknown }>(
        t.env, "POST", "/sessions/new", Object.keys(cfPayload).length ? cfPayload : undefined,
      );
      const sessionId = validId(created.sessionId, 160);
      const now = t.now();
      saveSession(t, {
        sessionId, callId, peerId, route,
        createdAt: now,
        lastHeartbeatAt: now,
        published: [],
        pulled: [],
        chargedBytes: 0,
        reportedBytes: 0,
      });
    } finally {
      opening.delete(seat);
    }
    return json({
      ...capAnswer(created, ent),
      maxPeers: ent.quotas.sfuMaxPeers,
      maxHeight: ent.quotas.sfuMaxHeight,
      heartbeatMs: SFU_HEARTBEAT_MS,
      leaseMs: SFU_LEASE_MS,
    }, 201);
  }

  if (action === "tracks") {
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
    const body = await readJson(req, 128 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
    const sessionId = validId(body.sessionId, 160);
    const s = ownedSession(t, sessionId, route);
    if (s.ending) throw new HttpError(409, "sfu_session_ended", "This SFU session is closing.");
    const requested = Array.isArray(body.tracks) ? body.tracks : [];
    if (!requested.length || requested.length > 32) throw new HttpError(400, "bad_request", "Supply 1..32 track descriptors.");
    const offerKinds = sdpKindsByMid(isPlainObject(body.sessionDescription) ? body.sessionDescription.sdp : undefined);
    const sessions = new Map(loadSfuSessions(t).map(entry => [entry.sessionId, entry] as const));
    const locals: SfuPublishedTrack[] = [];
    const remotes: Array<{ trackName: string; fromSession: string; kind: SfuTrackKind }> = [];
    const forward: SfuForwardTrack[] = [];
    for (const track of requested) {
      if (!isPlainObject(track)) throw new HttpError(400, "bad_request", "Expected track descriptors.");
      const trackName = validTrackName(track.trackName);
      if (track.location === "local") {
        const mid = typeof track.mid === "string" && track.mid ? track.mid : undefined;
        // What Cloudflare negotiates for the mid; anything not plainly audio is charged as video.
        const kind: SfuTrackKind = mid && offerKinds.get(mid) === "audio" ? "audio" : "video";
        locals.push({ trackName, mid, kind });
        forward.push({ location: "local", trackName, ...(mid ? { mid } : {}) });
      } else if (track.location === "remote") {
        const fromSession = validId(track.sessionId, 160);
        const publisher = sessions.get(fromSession);
        const published = publisher && !publisher.ending && publisher.callId === s.callId && fromSession !== sessionId
          ? publisher.published.find(item => item.trackName === trackName)
          : undefined;
        if (!published) throw new HttpError(403, "track_not_in_call", "Pull only tracks published in this page's call.");
        remotes.push({ trackName, fromSession, kind: published.kind });
        forward.push({ location: "remote", sessionId: fromSession, trackName });
      } else {
        throw new HttpError(400, "bad_request", "A track is local or remote.");
      }
    }
    const forwardBody: SfuTracksBody = { tracks: forward };
    if (isPlainObject(body.sessionDescription)) forwardBody.sessionDescription = body.sessionDescription;
    const res = await sfuFetch<SfuTracksResponse>(
      t.env, "POST", `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, forwardBody,
    );
    const answered = (Array.isArray(res.tracks) ? res.tracks : []).filter(isPlainObject);
    const result = (trackName: string, fromSession?: string) => answered.find(item => item.trackName === trackName
      && (fromSession === undefined || item.sessionId === undefined || item.sessionId === fromSession));
    const now = t.now();
    const current = loadSfuSession(t, sessionId);
    if (!current || current.ending) {
      // The session ended while Cloudflare added the tracks: close what was just added.
      const added = answered.map(item => typeof item.mid === "string" ? { mid: item.mid } : null).filter(Boolean);
      if (added.length) await sfuFetch(t.env, "PUT", `/sessions/${encodeURIComponent(sessionId)}/tracks/close`, { tracks: added, force: true }).catch(() => {});
      throw new HttpError(409, "sfu_session_ended", "This SFU session is closing.");
    }
    for (const local of locals) {
      const item = result(local.trackName);
      if (item?.errorCode) continue;
      const mid = typeof item?.mid === "string" ? item.mid : local.mid;
      if (!current.published.some(existing => existing.trackName === local.trackName)) current.published.push({ ...local, mid });
    }
    for (const remote of remotes) {
      const item = result(remote.trackName, remote.fromSession);
      if (item?.errorCode) continue;
      current.pulled.push({
        mid: typeof item?.mid === "string" ? item.mid : undefined,
        trackName: remote.trackName,
        fromSession: remote.fromSession,
        kind: remote.kind,
        bps: sfuTrackCeilingBps(remote.kind, ent.quotas.sfuMaxHeight),
        paidUntil: now,
      });
    }
    current.lastHeartbeatAt = now;
    const lease = accrue(current, now + SFU_LEASE_MS);
    saveSession(t, current);
    await chargeOwner(t, lease.bytes, lease.from, now);
    return json(capAnswer(res, ent));
  }

  if (action === "renegotiate") {
    if (req.method !== "PUT") throw new HttpError(405, "method_not_allowed");
    const body = await readJson(req, 128 * 1024);
    if (!isPlainObject(body) || !isPlainObject(body.sessionDescription)) throw new HttpError(400, "bad_request");
    const sessionId = validId(body.sessionId, 160);
    const s = ownedSession(t, sessionId, route);
    if (s.ending) throw new HttpError(409, "sfu_session_ended", "This SFU session is closing.");
    const res = await sfuFetch<Record<string, unknown>>(
      t.env, "PUT", `/sessions/${encodeURIComponent(sessionId)}/renegotiate`, { sessionDescription: body.sessionDescription },
    );
    const current = loadSfuSession(t, sessionId);
    if (current) { current.lastHeartbeatAt = t.now(); saveSession(t, current); }
    return json(capAnswer(res, ent));
  }

  throw new HttpError(404, "not_found");
}
