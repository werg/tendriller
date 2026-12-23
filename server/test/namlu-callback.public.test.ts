import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { route } from "../src/router";
import { NAMLU_CALLBACK_PATH, NAMLU_CALLBACK_SCRIPT } from "../src/namlu-callback";
import { BASE, create } from "./helpers";

describe("Namlu sign-in callback", () => {
  it("is the same static page on every host, without sign-in or lookup", async () => {
    const h = await create({ name: "Namlu callback" });
    const page = new URL(h.page_url).origin;
    const hosts = [page, `https://aaaaaaaaaaaa.${env.PAGE_BASE_DOMAIN}`, `https://named-page.${env.PAGE_BASE_DOMAIN}`, "https://app.customer.example", BASE];
    const bodies = new Set<string>();
    for (const host of hosts) {
      // No accounts database: a lookup of the page or host would fail.
      const res = await route(new Request(`${host}${NAMLU_CALLBACK_PATH}?code=SECRETCODE&state=abc%3C%2Fscript%3E`), { ...env, ACCOUNTS: undefined } as never);
      expect(res.status, host).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Set-Cookie")).toBeNull();
      const html = await res.text();
      expect(html).not.toContain("SECRETCODE");
      expect(html).toContain(NAMLU_CALLBACK_SCRIPT);
      bodies.add(html);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(/<script>([\s\S]*)<\/script>/.exec(html)![1]));
      const csp = res.headers.get("Content-Security-Policy")!;
      expect(csp).toContain(`script-src 'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
    }
    expect(bodies.size).toBe(1);
  });

  // What it does in a window is tested in test/e2e/namlu.spec.ts
  it("goes on only to a web address, and only when the page's state asked it to wait", () => {
    const run = (state: string, next?: unknown) => {
      const went: string[] = [], sent: unknown[] = [];
      let channel: { onmessage?: (event: { data: unknown }) => void } | undefined, closed = false;
      class Channel { onmessage?: (event: { data: unknown }) => void; constructor() { channel = this; } postMessage(message: unknown) { sent.push(message); } close() {} }
      const address = { href: `https://page.test/cb?state=${state}`, search: `?state=${state}`, origin: "https://page.test", replace: (to: string) => { went.push(to); } };
      new Function("location", "window", "document", "BroadcastChannel", "sessionStorage", "setTimeout", NAMLU_CALLBACK_SCRIPT)(
        address, { close: () => { closed = true; } }, { querySelector: () => ({}) }, Channel, { setItem() {}, getItem: () => null }, () => 0);
      const waited = !closed;
      channel?.onmessage?.({ data: next });
      return { waited, closed, went, sent: sent.length };
    };
    const url = "https://namlu.example/approve/1", state = "next.abc";
    expect(run("abc", { type: "namlu-next", state: "abc", url })).toEqual({ waited: false, closed: true, went: [], sent: 1 });
    expect(run(state, { type: "namlu-next", state, url })).toEqual({ waited: true, closed: false, went: [url], sent: 1 });
    expect(run(state, { type: "namlu-next", state: "next.other", url })).toEqual({ waited: true, closed: false, went: [], sent: 1 });
    expect(run(state, { type: "namlu-next", state, url: null })).toEqual({ waited: true, closed: true, went: [], sent: 1 });
    expect(run(state, { type: "namlu-next", state, url: "javascript:alert(1)" })).toEqual({ waited: true, closed: true, went: [], sent: 1 });
  });

  it("answers only GET and HEAD, and only that exact path", async () => {
    const page = `https://aaaaaaaaaaaa.${env.PAGE_BASE_DOMAIN}`;
    expect((await route(new Request(`${page}${NAMLU_CALLBACK_PATH}`, { method: "POST" }), env)).status).toBe(405);
    expect(await (await route(new Request(`${page}${NAMLU_CALLBACK_PATH}`, { method: "HEAD" }), env)).text()).toBe("");
    expect((await route(new Request(`${page}${NAMLU_CALLBACK_PATH}/x`), env)).status).toBe(404);
  });
});
