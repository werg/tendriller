/**
 * The Namlu helper in a real browser: the connect window, the real callback page on the page's
 * origin, cross-origin queries and the change stream, against the in-memory Namlu over HTTP.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { expect, test } from "@playwright/test";
import { rewriteRelativeToMjs } from "../../scripts/lib/package-types.ts";
import { NAMLU_CALLBACK_PATH, namluCallback } from "../../server/src/namlu-callback";
// @ts-expect-error an untyped test helper
import { fakeNamlu, TRIPS } from "../../scripts/test/helpers/fake-namlu.ts";
import { listen, namluServer } from "../../scripts/test/helpers/namlu-server.ts";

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
  const app = await listen(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://page");
    if (url.pathname === NAMLU_CALLBACK_PATH) {
      const response = await namluCallback(new Request(url, { method: req.method }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } else if (/^\/(helpers|vendor)\/[\w/-]+\.m?js$/u.test(url.pathname)) {
      const tsPath = url.pathname.endsWith(".mjs") ? `${url.pathname.slice(0, -4)}.ts` : null;
      const tsUrl = tsPath ? new URL(`../../docs/tutorial/shared${tsPath}`, import.meta.url) : null;
      const body = tsUrl && existsSync(tsUrl)
        ? rewriteRelativeToMjs(stripTypeScriptTypes(await readFile(tsUrl, "utf8"), { mode: "strip" }))
        : await readFile(new URL(`../../docs/tutorial/shared${url.pathname}`, import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript" }).end(body);
    }
    else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(({ "/reader": READER, "/payer": PAYER }[url.pathname] ?? PAGE)(service));
  });
  return { ...app, origin: `http://127.0.0.1:${app.port}` };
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
    app.close(); service.close();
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
    await expect.poll(() => namlu.worker.filter((call: { name?: string }) => call.name === "money.pay").length).toBeGreaterThan(0);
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
      app.close(); service.close();
    }
  });
}
