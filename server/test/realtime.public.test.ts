import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { recordAccountUsage } from "../src/billing/entitlements";
import { GB } from "../src/billing/plans";
import { handleRealtimeIce } from "../src/realtime";
import { agentPrincipal, create, inDO } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Cloudflare Realtime TURN brokering and entitlements", () => {
  it("mints short-lived TURN credentials within budget and degrades cleanly to STUN when exhausted", async () => {
    const h = await create();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/turn/keys/turn_key_1/credentials/generate-ice-servers")) {
        return new Response(JSON.stringify({
          iceServers: {
            urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:5349?transport=tcp"],
            username: "u_dynamic",
            credential: "c_dynamic",
          },
        }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    // Free account with 2 GB/mo TURN trial gets TURN credentials and no SFU fields
    const freeRes = await inDO(h.id, async t => {
      const prevEnv = t.env;
      t.env = {
        ...prevEnv,
        CF_TURN_KEY_ID: "turn_key_1",
        CF_TURN_API_TOKEN: "turn_tok_1",
      };
      try {
        return await handleRealtimeIce(t, new Request("https://tendril.internal/peers/ice", { method: "POST" }), agentPrincipal(t, h));
      } finally {
        t.env = prevEnv;
      }
    });
    expect(freeRes.status).toBe(200);
    const freeBody = await freeRes.json() as any;
    expect(freeBody.turnEnabled).toBe(true);
    expect(Object.keys(freeBody).sort()).toEqual(["iceServers", "mediaQuota", "turnEnabled"]);
    expect(freeBody.iceServers.some((s: any) => JSON.stringify(s.urls).includes("turn.cloudflare.com"))).toBe(true);
    expect(freeBody.mediaQuota.limitBytes).toBe(2 * GB);

    // Exhaust the 2 GB Free trial -> degrades cleanly to STUN-only (still 200, never breaks direct P2P!)
    await recordAccountUsage(env, h.account!, { mediaBytes: 2 * GB });
    const exhaustedRes = await inDO(h.id, async t => {
      const prevEnv = t.env;
      t.env = { ...prevEnv, CF_TURN_KEY_ID: "turn_key_1", CF_TURN_API_TOKEN: "turn_tok_1" };
      try {
        return await handleRealtimeIce(t, new Request("https://tendril.internal/peers/ice", { method: "POST" }), agentPrincipal(t, h));
      } finally {
        t.env = prevEnv;
      }
    });
    expect(exhaustedRes.status).toBe(200);
    const exBody = await exhaustedRes.json() as any;
    expect(exBody.turnEnabled).toBe(false);
    expect(exBody.mediaQuota.exhausted).toBe(true);
    expect(exBody.iceServers).toEqual([{ urls: "stun:stun.cloudflare.com:3478" }]);
  });
});
