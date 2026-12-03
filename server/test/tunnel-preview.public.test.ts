import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../src/env";
import { route } from "../src/router";

describe("isolated tunnel preview sandbox origin", () => {
  it("serves stateless bridge HTML, root-scoped preview SW, and sandbox info on preview-* subdomains with zero cookies", async () => {
    const bridge = await route(new Request("https://preview-abc123.tendriller.site/_tendril/tunnel-bridge.html"), env as Env);
    expect(bridge.status).toBe(200);
    expect(bridge.headers.get("content-type")).toContain("text/html");
    expect(bridge.headers.get("cache-control")).toBe("no-store");
    expect(bridge.headers.get("referrer-policy")).toBe("no-referrer");
    expect(bridge.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(bridge.headers.get("set-cookie")).toBeNull();
    const bridgeHtml = await bridge.text();
    expect(bridgeHtml).toContain("tendril_tunnel_ready");
    expect(bridgeHtml).toContain("tendril_tunnel_bind");
    expect(bridgeHtml).toContain("/_tendril/tunnel-sw.js");

    const sw = await route(new Request("https://preview-abc123.tendriller.site/_tendril/tunnel-sw.js"), env as Env);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("content-type")).toContain("text/javascript");
    expect(sw.headers.get("service-worker-allowed")).toBe("/");
    expect(sw.headers.get("set-cookie")).toBeNull();
    const swText = await sw.text();
    expect(swText).toContain("TunneledWebSocket");
    expect(swText).toContain("bind_tunnel");

    const root = await route(new Request("https://preview-abc123.tendriller.site/"), env as Env);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("Isolated Tendriller Preview Origin");

    const badMethod = await route(new Request("https://preview-abc123.tendriller.site/_tendril/tunnel-bridge.html", { method: "POST" }), env as Env);
    expect(badMethod.status).toBe(405);
  });

  it("also serves isolated preview sandbox on preview-*.localhost loopback origins", async () => {
    const sw = await route(new Request("http://preview-dev.localhost:8787/_tendril/tunnel-sw.js"), env as Env);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("service-worker-allowed")).toBe("/");
  });
});
