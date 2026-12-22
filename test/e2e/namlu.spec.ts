/**
 * The Namlu helper in a real browser: the connect window, the real callback page on the page's
 * origin, cross-origin queries and the change stream, against the in-memory Namlu over HTTP.
 */
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { NAMLU_CALLBACK_PATH, namluCallback } from "../../server/src/namlu-callback";
// @ts-expect-error an untyped test helper
import { fakeNamlu, SERVICE, GATEWAY, TRIPS } from "../../scripts/test/helpers/fake-namlu.mjs";

const listen = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => new Promise<{ server: Server; origin: string }>(resolve => {
  const server = createServer((req, res) => { handler(req, res).catch(error => { if (res.headersSent) res.destroy(); else res.writeHead(500).end(String(error)); }); });
  server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
});
const readBody = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
};

/** The fake speaks of fixed https origins; here both are this HTTP server. */
async function namluServer(namlu: any) {
  let origin = "";
  const started = await listen(async (req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, DELETE" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors).end(); return; }
    const url = new URL(req.url!, origin);
    if (url.pathname === "/oauth/authorize") {
      res.writeHead(302, { location: namlu.visit(url.href, null) }).end();
      return;
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const headers: Record<string, string> = {};
    for (const name of ["authorization", "content-type"]) if (req.headers[name]) headers[name] = String(req.headers[name]).split(";")[0]!;
    const response: Response = await namlu.fetch(`${SERVICE}${url.pathname}${url.search}`, { method: req.method, headers, body: await readBody(req), signal: controller.signal });
    const type = response.headers.get("content-type") ?? "application/json";
    res.writeHead(response.status, { ...cors, "content-type": type, "cache-control": "no-store" });
    if (type === "text/event-stream") {
      res.flushHeaders();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
      return;
    }
    res.end((await response.text()).replaceAll(SERVICE, origin).replaceAll(GATEWAY, origin));
  });
  origin = started.origin;
  return started;
}

const PAGE = (service: string) => `<!doctype html><meta charset="utf-8"><button>Connect</button><output></output>
<script type="module">
  import { createNamlu } from '/namlu.mjs';
  const namlu = createNamlu({ url: '${service}', app: 'trips' });
  const out = document.querySelector('output');
  document.querySelector('button').onclick = async () => {
    try {
      await namlu.connect();
      const trips = namlu.space('Trips');
      const rows = await trips.sql\`select * from trips.bookings where id > \${0}\`;
      out.textContent = 'sql ' + rows.length;
      trips.live\`select * from trips.bookings\`.subscribe(rows => { out.textContent = 'live ' + rows.length; });
    } catch (error) { out.textContent = 'error ' + error.code + ' ' + error.message; }
  };
</script>`;

async function pageServer(service: string) {
  const helper = await readFile(new URL("../../docs/tutorial/shared/helpers/namlu.mjs", import.meta.url));
  return listen(async (req, res) => {
    const url = new URL(req.url!, "http://page");
    if (url.pathname === NAMLU_CALLBACK_PATH) {
      const response = await namluCallback(new Request(url, { method: req.method }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } else if (url.pathname === "/namlu.mjs") res.writeHead(200, { "content-type": "text/javascript" }).end(helper);
    else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE(service));
  });
}

test("connect in a window, query, and follow changes", async ({ page }) => {
  const namlu = fakeNamlu();
  const service = await namluServer(namlu);
  const app = await pageServer(service.origin);
  try {
    await page.goto(`${app.origin}/`);
    const popup = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Connect" }).click();
    const window = await popup;
    await expect(page.locator("output")).toHaveText("live 1");
    await expect.poll(() => window.isClosed()).toBe(true);
    expect(namlu.authorizeRequests[0]).toMatchObject({ client_id: app.origin, redirect_uri: `${app.origin}${NAMLU_CALLBACK_PATH}`, code_challenge_method: "S256" });
    namlu.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
    namlu.notify(TRIPS, ["trips.bookings"]);
    await expect(page.locator("output")).toHaveText("live 2");
  } finally {
    for (const { server } of [app, service]) { server.closeAllConnections(); server.close(); }
  }
});
