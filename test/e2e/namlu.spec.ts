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
    // The page's Worker, which asks Namlu itself
    if (url.pathname === "/worker") {
      const { name, args } = JSON.parse((await readBody(req))!);
      const answer = await namlu.session.extensions.call(name, args).then((value: unknown) => ({ value }), (error: any) => ({ error: { code: error.code, message: error.message } }));
      res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify(answer).replaceAll(SERVICE, origin));
      return;
    }
    if (url.pathname === "/oauth/authorize" || url.pathname.startsWith("/approve/")) {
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

const PAGE = (service: string) => `<!doctype html><meta charset="utf-8"><button>Connect</button><button>Allow</button><output></output>
<script type="module">
  import { openSpaces } from '/helpers/namlu.mjs';
  const call = async (name, args) => {
    const { value, error } = await (await fetch('${service}/worker', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args }) })).json();
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  };
  const { spaces: { trips }, connection } = openSpaces({ url: '${service}', sources: { trips: { space: 'trips', rights: 'write', why: 'Who has booked what' } }, session: { extensions: { call } } });
  const out = document.querySelector('output');
  document.querySelector('button').onclick = async () => {
    try {
      await trips.join();
      const rows = await trips.sql\`select * from trips.bookings where id > \${0}\`;
      out.textContent = 'sql ' + rows.length;
      let shown = '';
      const show = async () => {
        const view = await trips.readView(), rows = await view.sql\`select * from trips.bookings\`;
        if (view.revision.digest !== shown) { shown = view.revision.digest; out.textContent = 'live ' + rows.length; }
      };
      trips.onChange(show);
      await show();
    } catch (error) { out.textContent = 'error ' + error.code + ' ' + error.message; }
  };
  document.querySelectorAll('button')[1].onclick = async () => {
    const { allowance } = await connection.connect({ allow: { perDay: 20, days: 30 } });
    out.textContent = 'allowance ' + allowance.status;
  };
</script>`;

/** A page that only shows a Space. */
const READER = (service: string) => `<!doctype html><meta charset="utf-8"><button>Connect</button><output></output>
<script type="module">
  import { openSpaces } from '/helpers/namlu.mjs';
  const { spaces: { trips } } = openSpaces({ url: '${service}', sources: { trips: { space: 'trips', why: 'Who has booked what' } } });
  const show = async () => { const view = await trips.readView(); document.querySelector('output').textContent = 'rows ' + (await view.sql\`select * from trips.bookings\`).length; };
  trips.onChange(show);
  document.querySelector('button').onclick = () => trips.join().then(show);
  if (trips.isMember()) await show();
</script>`;

/** A page that pays. */
const PAYER = (service: string) => `<!doctype html><meta charset="utf-8"><button>Connect</button><button>Pay</button><output></output>
<script type="module">
  import { openSpaces } from '/helpers/namlu.mjs';
  const call = async (name, args) => {
    const { value, error } = await (await fetch('${service}/worker', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args }) })).json();
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  };
  const { spaces: { trips }, connection } = openSpaces({ url: '${service}', sources: { trips: { space: 'trips', why: 'Who has booked what' } }, session: { extensions: { call } } });
  const out = document.querySelector('output'), says = asked => asked.then(text => { out.textContent = text; }, error => { out.textContent = 'error ' + error.code; });
  const [connect, pay] = document.querySelectorAll('button');
  connect.onclick = () => says(trips.join().then(() => 'connected'));
  pay.onclick = () => says(connection.money('trips').pay({ to: '@ben', amount: 5, id: 'order-1' }).then(paid => 'pay ' + paid.status));
  document.body.dataset.ready = '';
</script>`;

async function pageServer(service: string) {
  return listen(async (req, res) => {
    const url = new URL(req.url!, "http://page");
    if (url.pathname === NAMLU_CALLBACK_PATH) {
      const response = await namluCallback(new Request(url, { method: req.method }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } else if (/^\/(helpers|vendor)\/[\w/-]+\.m?js$/u.test(url.pathname)) {
      res.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(new URL(`../../docs/tutorial/shared${url.pathname}`, import.meta.url)));
    }
    else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(({ "/reader": READER, "/payer": PAYER }[url.pathname] ?? PAGE)(service));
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

test("a page loads the window's part before the click that needs it, and only then", async ({ page }) => {
  const namlu = fakeNamlu();
  const service = await namluServer(namlu);
  const app = await pageServer(service.origin);
  let loaded: string[] = [];
  page.on("request", request => { const file = /\/helpers\/([\w-]+)\.mjs$/u.exec(request.url())?.[1]; if (file) loaded.push(file); });
  try {
    await page.goto(`${app.origin}/reader`);
    await expect.poll(() => loaded).toEqual(["namlu", "namlu-space", "namlu-window"]);
    const popup = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Connect" }).click();
    await popup;
    await expect(page.locator("output")).toHaveText("rows 1");
    // Connected, it shows its rows and asks nothing of the person
    loaded = [];
    await page.reload();
    await expect(page.locator("output")).toHaveText("rows 1");
    await page.waitForTimeout(500);
    expect(loaded).toEqual(["namlu", "namlu-space"]);
  } finally {
    for (const { server } of [app, service]) { server.closeAllConnections(); server.close(); }
  }
});

test("a click before the later parts are there opens the window at once, and does what it says once they are", async ({ page }) => {
  const namlu = fakeNamlu();
  const service = await namluServer(namlu);
  const app = await pageServer(service.origin);
  const parts = /\/helpers\/namlu-(window|purse|money)\.mjs$/u;
  let away = Promise.withResolvers<void>(), asked = 0;
  await page.route(parts, async route => { asked++; await away.promise; await route.continue(); });
  const windows: unknown[] = [];
  page.on("popup", popup => windows.push(popup));
  try {
    await page.goto(`${app.origin}/payer`);
    await page.locator("body[data-ready]").waitFor();
    await page.getByRole("button", { name: "Connect" }).click();
    // Nothing of the part is there, and the person sees that something happens
    await expect.poll(() => windows.length).toBe(1);
    await expect(page.locator("output")).toHaveText("");
    away.resolve();
    await expect(page.locator("output")).toHaveText("connected");
    // Connected and opened anew: the first click pays, and its parts come after it
    away = Promise.withResolvers<void>();
    asked = 0;
    await page.reload();
    await page.locator("body[data-ready]").waitFor();
    // More than the allowance (0), so Namlu has to ask, long after the click
    await page.getByRole("button", { name: "Pay" }).click();
    await expect.poll(() => asked).toBeGreaterThan(0);
    await page.waitForTimeout(6_000);
    await expect(page.locator("output")).toHaveText("");
    away.resolve();
    await expect.poll(() => namlu.worker.filter((call: any) => call.name === "money.pay").length).toBeGreaterThan(0);
    // In a window, or where the browser opens none any more, on Namlu's own page and back
    await expect.poll(() => namlu.payments.get("order-1")?.status).toBe("accepted");
  } finally {
    for (const { server } of [app, service]) { server.closeAllConnections(); server.close(); }
  }
});

test("a part that could not be loaded is said, its window closes, and the next click brings it", async ({ page }) => {
  const namlu = fakeNamlu();
  const service = await namluServer(namlu);
  const app = await pageServer(service.origin);
  const part = /\/helpers\/namlu-window\.mjs$/u;
  await page.route(part, route => route.abort());
  try {
    await page.goto(`${app.origin}/payer`);
    await page.locator("body[data-ready]").waitFor();
    const popup = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Connect" }).click();
    const window = await popup;
    await expect(page.locator("output")).toHaveText("error offline");
    await expect.poll(() => window.isClosed()).toBe(true);
    await page.unroute(part);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.locator("output")).toHaveText("connected");
  } finally {
    for (const { server } of [app, service]) { server.closeAllConnections(); server.close(); }
  }
});

for (const [decide, status] of [["allow", "signed"], ["deny", "declined"]] as const) {
  test(`one window connects the page and asks for an allowance: ${status}`, async ({ page }) => {
    const namlu = fakeNamlu(), visit = namlu.visit, visited: string[] = [];
    namlu.visit = (href: string, browser: unknown) => {
      visited.push(new URL(href).pathname);
      namlu.decide = href.includes("/approve/") ? decide : "allow";
      return visit(href, browser);
    };
    const service = await namluServer(namlu);
    const app = await pageServer(service.origin);
    try {
      await page.goto(`${app.origin}/`);
      let windows = 0;
      page.on("popup", () => { windows++; });
      const popup = page.waitForEvent("popup");
      await page.getByRole("button", { name: "Allow" }).click();
      const window = await popup;
      await expect(page.locator("output")).toHaveText(`allowance ${status}`);
      await expect.poll(() => window.isClosed()).toBe(true);
      expect(visited).toEqual(["/oauth/authorize", "/approve/m_offer"]);
      expect(windows).toBe(1);
    } finally {
      for (const { server } of [app, service]) { server.closeAllConnections(); server.close(); }
    }
  });
}
