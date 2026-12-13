/**
 * The page's one ICE policy (`peers/ice`): Cloudflare's public STUN server, plus short-lived
 * Cloudflare Realtime TURN credentials for enrolled members within the page owner's media plan.
 */
import type { Principal } from "./access";
import { participantIdentity } from "./access";
import { canConsumeMedia, getAccountEntitlements } from "./billing/entitlements";
import type { Env } from "./env";
import { HttpError, isPlainObject, json } from "./http";
import type { Tendril } from "./tendril";
import { publicBase } from "./urls";
import { TtlCache } from "./isolate-cache";

const DEFAULT_REALTIME_BASE = "https://rtc.live.cloudflare.com/v1";
const DEFAULT_STUN_SERVER = Object.freeze({ urls: "stun:stun.cloudflare.com:3478" });

export function turnConfigured(env: Env): boolean {
  return Boolean(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN);
}

function realtimeBase(env: Env): string {
  return (env.CF_REALTIME_API_BASE || DEFAULT_REALTIME_BASE).replace(/\/+$/, "");
}


async function mintTurnIceServers(env: Env, ttlSeconds = 3600): Promise<Array<Record<string, unknown>>> {
  const url = `${realtimeBase(env)}/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID!)}/credentials/generate-ice-servers`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ttl: ttlSeconds }),
  });
  if (!res.ok) {
    throw new HttpError(502, "turn_upstream_error", `Cloudflare TURN credential request failed (${res.status})`);
  }
  const data = await res.json() as { iceServers?: unknown };
  if (Array.isArray(data.iceServers)) {
    return data.iceServers.filter((item): item is Record<string, unknown> => isPlainObject(item));
  }
  if (isPlainObject(data.iceServers)) {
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
const turnCredentials = new TtlCache<Array<Record<string, unknown>> | null>(TURN_REUSE_MS, 0, 512);

async function pageTurnIceServers(env: Env, pageId: string): Promise<Array<Record<string, unknown>>> {
  const servers = await turnCredentials.get(`${env.CF_TURN_KEY_ID}|${pageId}`, async () => {
    const minted = await mintTurnIceServers(env, TURN_TTL_SECONDS);
    // An empty answer is not remembered, so the next request retries upstream.
    return minted.length ? minted : null;
  });
  return servers ? structuredClone(servers) : [];
}

/**
 * `POST /_tendril/peers/ice` — returns STUN + optional short-lived Cloudflare TURN credentials
 * and the page owner's media quota. Never fails when quota is exhausted: degrades cleanly to
 * STUN only.
 */
export async function handleRealtimeIce(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") throw new HttpError(405, "method_not_allowed");
  participantIdentity(t, principal);
  const ownerAccount = t.db.get<string | null>("owner_account", null);
  const origin = publicBase(t.env);
  const ent = ownerAccount ? await getAccountEntitlements(t.env, ownerAccount, t.now()) : null;

  const mediaAllowed = ent ? canConsumeMedia(ent).allowed : false;
  const hasTurn = turnConfigured(t.env) && mediaAllowed;

  let iceServers: Array<Record<string, unknown>> = [{ ...DEFAULT_STUN_SERVER }];
  let turnEnabled = false;
  if (hasTurn) {
    try {
      const minted = await pageTurnIceServers(t.env, t.tid);
      if (minted.length) {
        iceServers = [{ ...DEFAULT_STUN_SERVER }, ...minted];
        turnEnabled = true;
      }
    } catch (err) {
      console.error("TURN credential minting failed; falling back to STUN", err);
    }
  }

  return json({
    iceServers,
    turnEnabled,
    mediaQuota: {
      plan: ent?.plan ?? "free",
      usedBytes: ent?.usage.mediaBytes ?? 0,
      limitBytes: ent?.quotas.mediaBytesPerMonth ?? null,
      paygEnabled: ent?.paygEnabled ?? false,
      withinSpendCap: ent?.overage.withinSpendCap ?? false,
      exhausted: ent ? !mediaAllowed : false,
      resetsAt: ent?.usage.resetsAt ?? null,
      upgradeUrl: `${origin}/dashboard/billing`,
      pricingUrl: `${origin}/pricing`,
      selfHostUrl: `${origin}/self-host`,
    },
  });
}
