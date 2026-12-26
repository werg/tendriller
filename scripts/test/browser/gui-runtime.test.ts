import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { chromium, expect, type Browser, type FrameLocator, type Page } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

interface AppSpec {
  id: string;
  title: string;
  build: string;
  document: string;
  runtime?: string;
}

interface SaveRecord {
  head: string;
  entries: unknown[];
  recovery: { format: string; pending?: string | null };
}

interface GuiPoint {
  id: string;
  parent?: string;
  label?: string;
  time: number;
  author: string;
  action: { kind: string; basis?: string; observed?: unknown };
}

interface StudioFixtureWindow extends Window {
  fixture: {
    open: () => Promise<void>;
    flush: () => Promise<void>;
    list: () => Promise<SaveRecord[]>;
    read: (record: SaveRecord) => Promise<string>;
  };
  settlements: Map<string, { promise: Promise<unknown>; resolve: (outcome: unknown) => void }>;
  settle: (outcome: { outcome: string; rejectionCode?: string }) => void;
  highTrust?: boolean;
  loadCount?: number;
  puzzleCheck: () => Promise<string[]>;
}

interface TerminalWidget {
  terminal: {
    cols: number;
    rows: number;
    write: (data: string, callback: () => void) => void;
    buffer: {
      active: {
        baseY: number;
        cursorY: number;
        viewportY: number;
        getLine: (index: number) => { translateToString: (trim?: boolean) => string } | undefined;
      };
    };
  };
  fit: () => void;
  focus: () => void;
  setAnsiText: (text: string) => void;
  predictRawInput: (text: string) => boolean;
  takeTyped: () => string;
  destroy: () => void;
}

interface TerminalWidgetsWindow extends Window {
  ran: string[];
  stopped: number;
  done?: () => void;
  w: TerminalWidget;
  calls: [string, unknown][];
  resizeTwice: () => void;
  replacePrompt: () => void;
}

interface StudioContext {
  pages: Page[];
  points: () => GuiPoint[];
  submissions: () => number;
  hold: () => void;
  queued: () => Promise<void>;
  release: () => void;
}

interface SubmitOperation {
  updates: {
    topic: string;
    input: {
      arguments: {
        base?: string | null;
        point?: Omit<GuiPoint, 'time' | 'author'>;
        path?: string;
        base64?: string;
      };
    };
  }[];
}

const desktop = new URL('../../../docs/tutorial/templates/desktop/', import.meta.url);
const desktopAssets = new URL('../../../docs/tutorial/templates/desktop-assets/', import.meta.url);
const helpers = new URL('../../shared/helpers/', desktop);

async function readDesktopAsset(file: string): Promise<Buffer> {
  try { return await readFile(new URL(file, desktop)); }
  catch { return await readFile(new URL(file, desktopAssets)); }
}

const fifteenAsset = JSON.parse(await readFile(new URL('fifteen.json', desktop), 'utf8')) as { data: string };
const fifteenDocument = gunzipSync(Buffer.from(fifteenAsset.data, 'base64')).toString('utf8');
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const bridge = fifteenDocument.match(/<script>(\(function installDesktopBridge[\s\S]+?\)\(\);)\(function installPuzzleTheme/)?.[1];
assert.ok(bridge, 'The fixture uses the same embedded bridge as published Desktop apps');
const notebookDocument = `<!doctype html>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
<textarea aria-label="Notebook"></textarea>
<label><input id="left" type="checkbox">Left panel</label>
<label><input id="right" type="checkbox">Right panel</label>
<script>${bridge}</script>
<script>
  let doc = {content:'quiet sky above',panels:{left:false,right:false}};
  const notebook = document.querySelector('textarea');
  const left = document.querySelector('#left'), right = document.querySelector('#right');
  function draw() { notebook.value=doc.content; left.checked=doc.panels.left; right.checked=doc.panels.right; }
  notebook.oninput = () => { doc.content=notebook.value; chronologDesktop.changed(); };
  left.onchange = () => { doc.panels.left=left.checked; chronologDesktop.changed(); };
  right.onchange = () => { doc.panels.right=right.checked; chronologDesktop.changed(); };
  chronologDesktop.register({label:()=> 'Field Notebook',save:()=>new TextEncoder().encode(JSON.stringify(doc)),restore(bytes) {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value.panels.left && value.panels.right) throw Error('Choose a single panel');
    doc=value; draw();
  }});
  draw();
</script>`;

async function bundleApp(app: AppSpec): Promise<string> {
  const source = await build({
    stdin: {
      resolveDir: fileURLToPath(desktop),
      contents: `
      import { sharedGui } from './shared-gui.mjs';
      import { appSaves } from './app-saves.mjs';
      const app = ${JSON.stringify(app)};
      const tabId = new URL(location.href).searchParams.get('tab');
      const project = 'reconciliation-test';
      const saves = appSaves(project);
      let mounted;
      async function json(path, value) {
        return (await fetch(path,{method:value ? 'POST' : 'GET',body:value && JSON.stringify(value)})).json();
      }
      const os = {async writeFiles(entries) {
        for(const entry of entries) {
          const r=await fetch('/file?path='+encodeURIComponent(entry.path),{method:'POST',body:entry.bytes});
          if(!r.ok)throw Error('Failed staging checkpoint');
        }
      },file(path) {return {async readBytes() {
        const result = await fetch('/file?path='+encodeURIComponent(path));
        if (result.ok) return new Uint8Array(await result.arrayBuffer());
      }}}};
      // ?settle=manual: settlement waits for window.settle(outcome), and a reloaded page finds its
      // signed operations again (operations.get), as the session's persisted journal does.
      const manual = new URL(location.href).searchParams.get('settle') === 'manual';
      const settlements = window.settlements = new Map();
      const settled = (operationId, done) => {
        if (!manual) return Promise.resolve(done);
        if (!settlements.has(operationId)) { let resolve; settlements.set(operationId, {promise:new Promise(r => { resolve = r; }), resolve}); }
        return settlements.get(operationId).promise;
      };
      window.settle = outcome => { for (const entry of settlements.values()) entry.resolve(outcome); };
      const session = {
        content: {
          unpublished: 0,
          async put(bytes) {
            const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw))].map(b => b.toString(16).padStart(2, '0')).join('');
            await fetch('/file?path=' + encodeURIComponent('/cas/' + digest), { method: 'POST', body: raw });
            return { profile: 'chronolog-blob-v2', visibility: 'public', hash: digest, bytes: raw.byteLength, mediaType: 'application/octet-stream' };
          },
          async get(ref) {
            const hash = typeof ref === 'string' ? ref : ref?.hash;
            if (!hash) return null;
            const res = await fetch('/file?path=' + encodeURIComponent('/cas/' + hash));
            return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
          },
        },
        async submit(intent) {
          const done = await json('/submit?tab='+tabId,intent);
          return {materialized:async()=>done,finalized:()=>settled(intent.operationId,done)};
        },
        operations:{async get(operationId) {
          return manual ? {finalized:()=>settled(operationId)} : null;
        }},
      };
      async function refresh() {
        const state = await json('/state');
        if (!state) return;
        if (!mounted) mounted = gui.mount(document.querySelector('main'),state,notice=>{
          document.querySelector('#notice').textContent=notice?.text || '';
        });
        else mounted.update(state);
      }
      const gui = sharedGui({os,session,tabId,previewUntilDone:()=>new URL(location.href).searchParams.has('draft'),allowOrdered:()=>!!window.highTrust,canWrite:()=>true,refresh,focus(){},onPoint(){},page:project,
        loadApp:async id=>{window.loadCount=(window.loadCount??0)+1;if(id!==app.id)throw Error('Incorrect app');return app;},
        async open(args) { await json('/open',args); await refresh(); },
      });
      window.fixture = {open:()=>gui.launch(app),flush:()=>mounted.flush({requireSaved:true}),list:()=>saves.list(),async read(record) {
        return new TextDecoder().decode(await saves.load(record,record.entries.at(-1),app));
      }};
      setInterval(()=>void refresh(),75);
    `,
    },
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'source-kit',
      setup(builder) {
        builder.onResolve({ filter: /^@tendriller\/kit\/helpers\/(gui-runtime|gui-reconcile|operation)$/ }, args => ({
          path: fileURLToPath(new URL(args.path.split('/').pop() + '.mjs', helpers)),
        }));
      },
    }],
  });
  return source.outputFiles[0].text;
}

// The leader only decides predecessor acceptance in this fixture. The app,
// snapshots, MessagePorts, replay candidates and IndexedDB are all real.
async function withStudio(
  app: AppSpec,
  check: (ctx: StudioContext) => Promise<void>,
  initialize?: (a: Page, b: Page) => Promise<void>,
  { query = '' }: { query?: string } = {},
): Promise<void> {
  const script = await bundleApp(app);
  let windowState: { points: GuiPoint[]; [key: string]: unknown } | undefined;
  let heldTab: string | null | undefined;
  let pending: { operation: SubmitOperation; res: import('node:http').ServerResponse } | null = null;
  let submissions = 0;
  const files = new Map<string, Buffer>();
  const send = (res: import('node:http').ServerResponse, value: unknown): void => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  };
  async function body<T>(req: import('node:http').IncomingMessage): Promise<T> {
    let input = '';
    for await (const chunk of req) input += chunk;
    return JSON.parse(input) as T;
  }
  function accept(operation: SubmitOperation): { outcome: string; rejectionCode?: string } {
    const wm = operation.updates.find(update => update.topic === 'wm')!.input.arguments;
    if ((windowState!.points.at(-1)?.id ?? null) !== wm.base) return { outcome: 'rejected', rejectionCode: 'wm:gui_stale' };
    for (const entry of operation.updates.filter(update => update.topic === 'vfs')) {
      const { path, base64 } = entry.input.arguments;
      files.set(path!, Buffer.from(base64!, 'base64'));
    }
    windowState!.points.push({ ...wm.point!, time: Date.now(), author: 'participant' });
    return { outcome: 'accepted' };
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/bundle.js') {
        res.setHeader('content-type', 'text/javascript');
        res.end(script);
        return;
      }
      if (url.pathname === '/state') return send(res, windowState ?? null);
      if (url.pathname === '/open') {
        windowState = { ...await body<Record<string, unknown>>(req), points: [] };
        return send(res, {});
      }
      if (url.pathname === '/file') {
        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          files.set(url.searchParams.get('path')!, Buffer.concat(chunks));
          return send(res, {});
        }
        const bytes = files.get(url.searchParams.get('path')!);
        if (!bytes) res.statusCode = 404;
        return res.end(bytes);
      }
      if (url.pathname === '/submit') {
        const operation = await body<SubmitOperation>(req);
        submissions++;
        if (heldTab === url.searchParams.get('tab')) {
          heldTab = null;
          pending = { operation, res };
          return;
        }
        return send(res, accept(operation));
      }
      res.end(`<!doctype html><style>
        body{margin:0}main{width:850px;height:520px}.local-viewport{width:850px;height:410px;position:relative}
        iframe{width:100%;height:100%;border:0}.action-journal[hidden],.local-notice{display:none}
        </style><main></main><p id="notice"></p><script type="module" src="/bundle.js"></script>`);
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
    const port = (server.address() as AddressInfo).port;
    const pages = await Promise.all(['alpha', 'bravo'].map(async tab => {
      const page = await browser!.newPage({ viewport: { width: 950, height: 700 } });
      // Both peers generate and restore the same dungeon at the same game time.
      if (app.id === 'nethack') await page.clock.setFixedTime(new Date('2026-03-10T12:00:00Z'));
      await page.goto(`http://127.0.0.1:${port}/?tab=${tab}${query}`);
      return page;
    }));
    const errors: string[] = [];
    for (const page of pages) page.on('pageerror', error => errors.push(error.message));
    await pages[0].waitForFunction(() => (window as unknown as StudioFixtureWindow).fixture);
    await pages[0].evaluate(() => (window as unknown as StudioFixtureWindow).fixture.open());
    if (initialize) await initialize(pages[0], pages[1]);
    await Promise.all(pages.map(page => count(page, '1 / 1')));
    await check({
      pages,
      points: () => windowState!.points,
      submissions: () => submissions,
      hold() { heldTab = 'bravo'; },
      async queued() {
        const deadline = Date.now() + 10000;
        while (!pending && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        assert.ok(pending, 'The stale write was staged');
      },
      release() {
        const { operation, res } = pending!;
        pending = null;
        send(res, accept(operation));
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const count = (page: Page, text: string) =>
  page.waitForFunction(expected => document.querySelector('.local-history output')?.textContent === expected, text);
const frame = (page: Page): FrameLocator => page.frameLocator('main iframe:not([inert])').first();

test('an uncatalogued GUI merges text, refuses an invalid combined state and recovers after reload', { timeout: 60000 }, async () => {
  const app: AppSpec = { id: 'field-notebook-no-catalog-entry', title: 'Field Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [a, b], points, submissions, hold, queued, release }) => {
    const text = (page: Page) => frame(page).getByRole('textbox', { name: 'Notebook' });
    hold();
    await text(b).fill('bright sky above');
    await queued();
    const staged = await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list());
    assert.equal(staged.length, 1);
    assert.equal(staged[0].recovery.format, 'json');
    await text(a).fill('quiet sky below');
    await count(a, '2 / 2');
    release();
    await Promise.all([count(a, '3 / 3'), count(b, '3 / 3')]);
    for (const page of [a, b]) assert.equal(await text(page).inputValue(), 'bright sky below');
    assert.equal(points().at(-1)!.action.kind, 'merge');

    hold();
    await frame(b).getByRole('checkbox', { name: 'Left panel' }).check();
    await queued();
    await frame(a).getByRole('checkbox', { name: 'Right panel' }).check();
    await count(a, '4 / 4');
    const sent = submissions();
    release();
    await b.locator('.local-detail').filter({ hasText: 'Choose a single panel' }).waitFor();
    await b.getByRole('button', { name: 'Open recovered copy' }).waitFor();
    assert.equal(points().length, 4);
    assert.equal(submissions(), sent, 'The app refusal must precede any merged submission');
    const before = await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list());
    assert.equal(before.length, 1);
    for (const page of [a, b]) {
      assert.equal(await frame(page).getByRole('checkbox', { name: 'Left panel' }).isChecked(), false);
      assert.equal(await frame(page).getByRole('checkbox', { name: 'Right panel' }).isChecked(), true);
    }
    await b.reload();
    await count(b, '4 / 4');
    const after = await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list());
    assert.equal(after[0].head, before[0].head);
    const recovered = JSON.parse(await b.evaluate(record => (window as unknown as StudioFixtureWindow).fixture.read(record), after[0])) as unknown;
    assert.deepEqual(recovered, { content: 'bright sky below', panels: { left: true, right: false } });
  });
});

test('a shared save keeps its device copy out of Resume until it settles, across a reload; a later refusal offers it back', { timeout: 60000 }, async () => {
  const app: AppSpec = { id: 'field-notebook-no-catalog-entry', title: 'Field Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [, b] }) => {
    const text = frame(b).getByRole('textbox', { name: 'Notebook' });
    const copies = () => b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list());
    await text.fill('bright sky above');
    await count(b, '2 / 2');
    // Shared at once; the device copy names the save that has yet to settle
    await expect.poll(async () => (await copies()).map(copy => copy.recovery.pending)).toEqual([expect.stringMatching(/^gui\./u)]);
    // A reload before settlement must not turn an accepted save into a recovered edit
    await b.reload();
    await count(b, '2 / 2');
    assert.equal((await copies())[0]?.recovery.pending?.startsWith('gui.'), true);
    // The reloaded window finds the save again and drops the copy once it settles
    await b.waitForFunction(() => (window as unknown as StudioFixtureWindow).settlements.size === 1);
    await b.evaluate(() => (window as unknown as StudioFixtureWindow).settle({ outcome: 'accepted' }));
    await expect.poll(copies).toEqual([]);
    // A refusal after settlement is an ordinary rejection: the copy is offered back
    await text.fill('bright sky below');
    await count(b, '3 / 3');
    await b.waitForFunction(() => (window as unknown as StudioFixtureWindow).settlements.size === 2);
    await b.evaluate(() => (window as unknown as StudioFixtureWindow).settle({ outcome: 'rejected', rejectionCode: 'wm:gui_stale' }));
    await expect.poll(async () => (await copies()).map(copy => copy.recovery.pending ?? null)).toEqual([null]);
    await b.locator('#notice').filter({ hasText: 'Edit kept in Apps → Resume' }).waitFor();
  }, undefined, { query: '&settle=manual' });
});

test('every bundled puzzle restores its own save', { timeout: 140000 }, async t => {
  const source = await build({
    stdin: {
      resolveDir: fileURLToPath(desktop),
      contents: `
    import {builtin,createAppFrame} from './app-frame.mjs';
    const stage=document.querySelector('main');
    import {catalog} from './gui-catalog.mjs';
    async function roundtrip(app,save){
      const ready=Promise.withResolvers();
      const view=createAppFrame(stage,app,crypto.randomUUID(),'/',{
        ready:ready.resolve,changed(){},navigate(){},focus(){}
      });
      try{
        await ready.promise;
        if(save)await view.request('restore',save.bytes,save.action.observed);
        const snapshot=await view.request('save');
        if(!snapshot.action?.observed || save && snapshot.action.observed!==save.action.observed)
          throw Error('Observed puzzle changed on restore.');
        return snapshot;
      }finally{view.destroy()}
    }
    window.puzzleCheck=async()=>{
      const tested=[];
      for(const spec of catalog.filter(app=>app.runtime==='puzzle')){
        const app=await builtin(spec.id);
        try{
          const save=await roundtrip(app);
          await roundtrip(app,save);
          tested.push(spec.id);
        }catch(error){throw Error(spec.id+' '+error.message)}
      }
      return tested;
    };
  `,
    },
    bundle: true,
    format: 'esm',
    write: false,
  });
  const server = createServer(async (req, res) => {
    if (req.url === '/fixture.mjs') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(source.outputFiles[0].contents);
    }
    const assetMatch = req.url?.match(/^\/(?:_tendril\/assets\/[a-f0-9]{64}\/)?([a-z0-9-]+\.json)$/);
    if (assetMatch) {
      try { return res.end(await readDesktopAsset(assetMatch[1])); }
      catch { res.statusCode = 404; return res.end(); }
    }
    res.setHeader('content-type', 'text/html');
    res.end('<style>iframe,main{width:1024px;height:720px;border:0}</style><main></main><script type=module src="/fixture.mjs"></script>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: ['--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on('pageerror', err => console.error(err.message.slice(0, 160)));
  const port = (server.address() as AddressInfo).port;
  await page.goto('http://127.0.0.1:' + port);
  const ids = await page.evaluate(() => (window as unknown as StudioFixtureWindow).puzzleCheck());
  assert.ok(ids.length > 0);
  assert.equal(await page.locator('iframe').count(), 0);
});

test('two writers insert at the same cursor in high trust mode', async () => {
  const app: AppSpec = { id: 'notebook', title: 'Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [a, b], points, hold, queued, release }) => {
    const text = (page: Page) => frame(page).getByRole('textbox', { name: 'Notebook' });
    await b.evaluate(() => { (window as unknown as StudioFixtureWindow).highTrust = true; });
    hold();
    await text(b).fill('quiet B sky above');
    await queued();
    await text(a).fill('quiet A sky above');
    await count(a, '2 / 2');
    release();
    for (const page of [a, b]) {
      await count(page, '3 / 3');
      assert.equal(await text(page).inputValue(), 'quiet A B sky above');
    }
    assert.equal(points()[2].parent, points()[1].id);
    assert.match(points()[2].label ?? '', /Applied in order/);
    assert.equal((await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list())).length, 0);
  });
});

test('high trust replays a stale Net click in a fresh frame against the accepted board', { timeout: 60000 }, async () => {
  const pack = JSON.parse((await readDesktopAsset('puzzle-net.json')).toString('utf8')) as { data: string; digest: string };
  const document = gunzipSync(Buffer.from(pack.data, 'base64')).toString('utf8');
  assert.equal(digest(document), pack.digest);
  await withStudio({ id: 'puzzle-net', title: 'Net', runtime: 'puzzle', document, build: pack.digest }, async ({ pages: [a, b], points, hold, queued, release }) => {
    const canvas = (page: Page) => frame(page).locator('#puzzlecanvas');
    await b.evaluate(() => { (window as unknown as StudioFixtureWindow).highTrust = true; });
    hold();
    await canvas(b).click({ position: { x: 30, y: 30 } });
    await queued();
    await canvas(a).click({ position: { x: 70, y: 30 } });
    await count(a, '2 / 2');
    release();
    await Promise.all([a, b].map(page => count(page, '3 / 3')));
    const [base, accepted, retry] = points();
    assert.equal(retry.parent, accepted.id);
    assert.equal(retry.action.basis, base.id);
    assert.equal(retry.action.kind, 'input');
    assert.notEqual(retry.action.observed, accepted.action.observed);
    assert.equal((await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list())).length, 0);
  });
});

test('two browsers share a dungeon at idle turns without manual saves', { timeout: 120000 }, async () => {
  const asset = JSON.parse((await readDesktopAsset('nethack.json')).toString('utf8')) as { data: string; digest: string };
  const document = gunzipSync(Buffer.from(asset.data, 'base64')).toString('utf8');
  assert.equal(digest(document), asset.digest);
  await withStudio({ id: 'nethack', title: 'NetHack', build: asset.digest, document }, async ({ pages: [a, b], points }) => {
    const turn = (page: Page, t: number) => frame(page).locator('.status').getByText('T:' + t, { exact: true }).waitFor();
    // A rest that always takes a turn: a bare '.' is refused while a monster stands next to the
    // hero (safe_wait: "Are you waiting to get hit?"), which depends on the random dungeon.
    const rest = async (page: Page) => {
      await page.keyboard.press('m');
      await page.keyboard.press('.');
    };
    await turn(b, 1);
    await turn(a, 1);
    await frame(a).locator('body').evaluate(body => body.ownerDocument.defaultView?.focus());
    await rest(a);
    // A visible turn alone does not confirm the remote checkpoint has been applied.
    await count(b, '2 / 2');
    await turn(b, 2);
    await frame(b).locator('body').evaluate(body => body.ownerDocument.defaultView?.focus());
    await rest(b);
    await turn(b, 3);
    await turn(a, 3);
    await count(a, '3 / 3');
    await a.reload();
    await turn(a, 3);
    assert.equal(points().length, 3);
  }, async (page, observer) => {
    await observer.getByText('Start in this window').waitFor();
    assert.equal(await observer.evaluate(() => (window as unknown as StudioFixtureWindow).loadCount ?? 0), 0);
    const game = frame(page);
    await game.getByText("Shall I pick character's race", { exact: false }).waitFor();
    await page.frames()[1].evaluate(() => window.focus());
    await page.keyboard.press('y');
    await game.getByText('Is this ok?', { exact: false }).waitFor();
    await page.keyboard.press('y');
    await game.locator('.status').getByText('T:1', { exact: true }).waitFor();
    const lore = game.locator('.temporary-windows .text.blocking');
    if (await lore.count()) await lore.click();
    await game.getByText('welcome to NetHack!', { exact: false }).waitFor();
    if (await game.locator('.temporary-windows.backdrop').count()) await page.keyboard.press('Escape');
  });
});

test('foreground terminal preserves cursor-addressed Nano edits and the save question across resize', async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('xterm-terminal.mjs', helpers))],
    bundle: true,
    write: false,
    globalName: 'Widgets',
    loader: { '.css': 'text' },
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="mount" style="width:596px;height:610px"></div>');
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const mount = document.querySelector<HTMLElement>('#mount')!;
    const Widgets = (window as unknown as { Widgets: { createTerminalWidget: (host: HTMLElement, options: unknown) => TerminalWidget } }).Widgets;
    const w = Widgets.createTerminalWidget(mount, { rawKeys: true, mode: 'tui', frameLayout: 'stream' });
    w.fit();
    const term = w.terminal;
    const screen = async () => {
      await new Promise<void>(resolve => term.write('', resolve));
      const b = term.buffer.active;
      return Array.from({ length: 5 }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true).trimEnd());
    };
    const start = '\x1b[?1049h\x1b[2J\x1b[H' + 'GNU nano'.padEnd(term.cols) + '\x1b[2;1H';
    w.setAnsiText(start);
    await screen();
    const predicted = w.predictRawInput('hello');
    const edit = start + 'hello';
    w.setAnsiText(edit);
    const typed = await screen();
    const question = edit + '\x1b[3;1HSave modified buffer?\x1b[4;1HY Yes\x1b[5;1HN No   ^C Cancel';
    w.setAnsiText(question);
    const prompt = await screen();
    mount.style.width = '740px';
    const before = term.cols;
    w.fit();
    const wider = term.cols > before;
    const resized = await screen();
    mount.style.width = '380px';
    w.fit();
    const narrower = term.cols < before;
    const narrow = await screen();
    w.setAnsiText(edit + '\x1b[3;1HCancelled');
    const cancelled = await screen();
    return { predicted, typed, prompt, wider, resized, narrower, narrow, cancelled };
  });
  assert.equal(result.predicted, true);
  assert.equal(result.typed[1], 'hello');
  assert.ok(result.wider && result.narrower);
  for (const rows of [result.prompt, result.resized, result.narrow]) {
    assert.deepEqual(rows, ['GNU nano', 'hello', 'Save modified buffer?', 'Y Yes', 'N No   ^C Cancel']);
  }
  assert.deepEqual(result.cancelled, ['GNU nano', 'hello', 'Cancelled', '', '']);
});

test('shared Nano keeps its recorded grid and fits two pane sizes without sending resize input', async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('xterm-terminal.mjs', helpers))],
    bundle: true,
    write: false,
    globalName: 'Widgets',
    loader: { '.css': 'text' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="mount" style="width:960px;height:754px"></div>');
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const mount = document.querySelector<HTMLElement>('#mount')!;
    const Widgets = (window as unknown as { Widgets: { createTerminalWidget: (host: HTMLElement, options: unknown) => TerminalWidget } }).Widgets;
    const changes: unknown[] = [];
    let grid = { cols: 80, rows: 24 };
    const w = Widgets.createTerminalWidget(mount, {
      rawKeys: true,
      mode: 'tui',
      frameLayout: 'stream',
      getSharedGrid: () => grid,
      onResize: (next: unknown) => changes.push(next),
    });
    const term = w.terminal;
    const views: { cols: number; rows: number; footer: (string | undefined)[]; fits: boolean }[] = [];
    for (const [width, height] of [[960, 754], [390, 400], [840, 600]]) {
      if (width === 840) grid = { cols: 64, rows: 18 };
      mount.style.width = width + 'px';
      mount.style.height = height + 'px';
      w.fit();
      const last = grid.rows;
      w.setAnsiText('\x1b[?1049h\x1b[2J\x1b[H' + 'GNU nano'.padEnd(grid.cols) +
        '\x1b[' + (last - 2) + ';1HSave modified buffer?\x1b[' + (last - 1) + ';1HY Yes\x1b[' + last + ';1HN No');
      await new Promise<void>(resolve => term.write('', resolve));
      await new Promise(resolve => setTimeout(resolve, 130));
      const host = mount.querySelector('.xt-host')!.getBoundingClientRect();
      const screen = mount.querySelector('.xterm-screen')!.getBoundingClientRect();
      const b = term.buffer.active;
      views.push({
        cols: term.cols,
        rows: term.rows,
        footer: Array.from({ length: 3 }, (_, i) => b.getLine(b.viewportY + last - 3 + i)?.translateToString(true)),
        fits: screen.left >= host.left - 1 && screen.right <= host.right + 1 && screen.top >= host.top - 1 &&
          screen.bottom <= host.bottom + 1 && Math.max(screen.width / host.width, screen.height / host.height) > .97,
      });
    }
    w.destroy();
    return { views, changes };
  });
  assert.deepEqual(result.views.map(v => [v.cols, v.rows]), [[80, 24], [80, 24], [64, 18]]);
  assert.deepEqual(result.changes, []);
  for (const v of result.views) {
    assert.equal(v.fits, true);
    assert.deepEqual(v.footer, ['Save modified buffer?', 'Y Yes', 'N No']);
  }
});

test('shared GUI preview keeps several changes local until Done and restores the winner of a stale commit', { timeout: 60000 }, async () => {
  const app: AppSpec = { id: 'field-notebook', title: 'Field Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [a, b], points, submissions, hold, queued, release }) => {
    const text = (page: Page) => frame(page).getByRole('textbox', { name: 'Notebook' });
    const done = (page: Page) => page.getByRole('button', { name: 'Done', exact: true });
    const draft = (page: Page) => page.evaluate(async () => {
      const f = (window as unknown as StudioFixtureWindow).fixture;
      const [copy] = await f.list();
      return copy ? (JSON.parse(await f.read(copy)) as { content: string }).content : null;
    });
    assert.equal(await done(b).count(), 1);
    const start = submissions();
    for (const edit of ['first draft', 'second draft']) {
      await text(b).fill(edit);
      await expect.poll(() => draft(b)).toBe(edit);
    }
    await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.flush());
    assert.equal(submissions(), start);
    assert.equal(await text(a).inputValue(), 'quiet sky above');
    await done(b).click();
    await Promise.all([count(a, '2 / 2'), count(b, '2 / 2')]);
    assert.equal(submissions(), start + 1);
    assert.equal(points()[1].parent, points()[0].id);
    assert.equal(points()[1].action.kind, 'snapshot');
    assert.equal(await text(a).inputValue(), 'second draft');
    await expect.poll(() => draft(b)).toBe(null);

    await b.evaluate(() => { (window as unknown as StudioFixtureWindow).highTrust = true; });
    await text(b).fill('my unsent words');
    await expect.poll(() => draft(b)).toBe('my unsent words');
    hold();
    await done(b).click();
    await queued();
    await text(a).fill('a newer shared revision');
    await done(a).click();
    await count(a, '3 / 3');
    release();
    await count(b, '3 / 3');
    await b.getByRole('button', { name: 'Open recovered copy' }).waitFor();
    assert.equal(await text(b).inputValue(), 'a newer shared revision');
    assert.equal(submissions(), start + 3, 'a stale draft never rebases or retries');
    await b.reload();
    await count(b, '3 / 3');
    assert.equal(await draft(b), 'my unsent words');
    assert.equal(await text(b).inputValue(), 'a newer shared revision');
  }, undefined, { query: '&draft=1' });
});

test('a remote checkpoint replaces an open GUI preview and leaves the draft on this device', { timeout: 30000 }, async () => {
  const app: AppSpec = { id: 'field-notebook', title: 'Field Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [a, b], submissions }) => {
    const text = (page: Page) => frame(page).getByRole('textbox', { name: 'Notebook' });
    const start = submissions();
    await text(b).fill('keep this local');
    await b.locator('.local-detail').filter({ hasText: 'Local preview saved' }).waitFor();
    await text(a).fill('another writer');
    await a.getByRole('button', { name: 'Done', exact: true }).click();
    await b.getByRole('button', { name: 'Open recovered copy' }).waitFor();
    await expect(text(b)).toHaveValue('another writer');
    assert.equal(submissions(), start + 1);
    const saved = await b.evaluate(async () => {
      const f = (window as unknown as StudioFixtureWindow).fixture;
      return JSON.parse(await f.read((await f.list())[0])) as { content: string };
    });
    assert.equal(saved.content, 'keep this local');
  }, undefined, { query: '&draft=1' });
});

test('background checkpoints keep the frame editable and preserve newer input on a stale save', { timeout: 60000 }, async () => {
  const app: AppSpec = { id: 'field-notebook', title: 'Field Notebook', build: digest(notebookDocument), document: notebookDocument };
  await withStudio(app, async ({ pages: [a, b], points, submissions, hold, queued, release }) => {
    const text = (page: Page) => frame(page).getByRole('textbox', { name: 'Notebook' });
    const start = submissions();
    hold();
    await text(b).fill('pending');
    await queued();
    try {
      assert.equal(await b.locator('main iframe').first().evaluate(f => (f as HTMLIFrameElement).inert), false);
      await frame(b).getByRole('checkbox', { name: 'Left panel' }).check();
      await text(b).fill('latest');
      await b.locator('.local-detail').filter({ hasText: 'changes queued' }).waitFor();
      assert.equal(submissions(), start + 1);
    } finally {
      release();
    }
    await Promise.all([count(a, '3 / 3'), count(b, '3 / 3')]);
    assert.equal(await text(a).inputValue(), 'latest');
    assert.equal(await frame(a).getByRole('checkbox', { name: 'Left panel' }).isChecked(), true);
    assert.equal(points()[2].parent, points()[1].id);
    assert.equal(points()[2].action.kind, 'snapshot');

    hold();
    await text(b).fill('first local edit');
    await queued();
    try {
      await text(a).fill('remote winner');
      await count(a, '4 / 4');
      await text(b).fill('last local edit');
    } finally {
      release();
    }
    await count(b, '4 / 4');
    await b.getByRole('button', { name: 'Open recovered copy' }).waitFor();
    assert.equal(await text(b).inputValue(), 'remote winner');
    const copies = await b.evaluate(() => (window as unknown as StudioFixtureWindow).fixture.list());
    assert.equal(copies.length, 1);
    assert.equal((JSON.parse(await b.evaluate(copy => (window as unknown as StudioFixtureWindow).fixture.read(copy), copies[0])) as { content: string }).content, 'last local edit');
    assert.equal(submissions(), start + 4);
  });
});

test('Python holds a locally echoed line across resize and history until Enter or Ctrl+C', async t => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(desktop),
      contents: "export {desktopProcessViews} from './process-views.mjs'; export {mountProcessScrubber} from './scrubber.mjs';",
    },
    bundle: true,
    write: false,
    globalName: 'Views',
    loader: { '.css': 'text' },
    plugins: [{
      name: 'source-kit',
      setup(builder) {
        builder.onResolve({ filter: /^@tendriller\/kit\/helpers\// }, args => ({
          path: fileURLToPath(new URL(args.path.split('/').pop() + '.mjs', helpers)),
        }));
      },
    }],
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<main style="width:650px;height:370px;display:flex;flex-direction:column"></main>');
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as unknown as TerminalWidgetsWindow;
    const Views = (window as unknown as {
      Views: {
        desktopProcessViews: (options: unknown) => {
          mountTuiBody: (win: unknown, body: Element) => { update: () => void; fit: () => void };
        };
        mountProcessScrubber: (body: Element, options: unknown) => unknown;
      };
    }).Views;
    const body = document.querySelector('main')!;
    const proc: {
      pid: string;
      step: number;
      stdout: string;
      checkpointRoot: string;
      stateRoot?: string;
      tty: { cols: number; rows: number; echo: boolean };
      stepHistory: { step: number; stdout: string }[];
    } = {
      pid: 'py',
      step: 2,
      stdout: '>>> ',
      checkpointRoot: 'head',
      tty: { cols: 2, rows: 24, echo: true },
      stepHistory: [{ step: 1, stdout: '>>> ' }, { step: 2, stdout: '>>> ' }],
    };
    // Match canonical tty echo on an accepted line. A guest that never
    // echoes either submission correctly triggers adaptive backoff.
    const project = (updates: { input: { arguments: { data?: string } } }[]) => {
      const data = updates[0].input.arguments.data;
      if (!data) return proc;
      const stdout = data === '4+4\x7f2\r' ? '4+4\b \b2\r\n6\r\n>>> ' : 'x^C\r\n>>> ';
      return { ...proc, step: proc.step + 1, stdout: proc.stdout + stdout };
    };
    const calls: [string, unknown][] = w.calls = [];
    const views = Views.desktopProcessViews({
      session: { applicationId: 'test' },
      shortWho: () => '',
      isFocused: () => false,
      procOf: () => proc,
      treeOf: () => ({ py: proc }),
      scrubberFor: (_win: unknown, host: Element, render: unknown) => Views.mountProcessScrubber(host, { render, open: true }),
      jobFor: () => ({
        submitBatch: async (updates: { command?: string; input: { arguments: { data?: string } } }[]) => {
          calls.push(['submit', updates[0].input.arguments.data ?? updates[0].command]);
          Object.assign(proc, project(updates));
        },
      }),
      refreshFor: async () => {},
      previewProvisional: async () => { calls.push(['preview', undefined]); return { proc }; },
      simulateSubmission: async (_mode: unknown, { updates }: { updates: { command?: string; input: { arguments: { data?: string } } }[] }) => {
        calls.push(['plan', updates[0].input.arguments.data ?? updates[0].command]);
        return { outcomes: updates.map(() => ({ outcome: 'accepted' })), states: { procs: { procs: { py: project(updates) } } } };
      },
    });
    const view = views.mountTuiBody({ id: 'job', job: true, isLocal: true, pid: 'py', appName: 'python' }, body);

    view.update();
    w.resizeTwice = () => { view.fit(); view.fit(); };
    w.replacePrompt = () => { proc.stateRoot = 'different'; view.update(); };
  });
  const terminal = page.locator('.xterm');
  const rows = terminal.locator('.xterm-rows');
  await terminal.locator('textarea').focus();
  await page.keyboard.type('4+4');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('2');
  await expect(rows).toContainText('>>> 4+2');
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).calls), []);
  await page.evaluate(() => { document.querySelector<HTMLElement>('main')!.style.width = '440px'; });
  await page.waitForTimeout(150);
  await expect(rows).toContainText('>>> 4+2');
  await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).resizeTwice());
  // Repeated visits to a checkpoint are not mismatches with the guest.
  for (let visit = 0; visit < 3; visit++) {
    await page.getByLabel('App history').press('Home');
    await expect(rows).not.toContainText('4+2');
    await page.getByText('Back to Live').click();
    await expect(rows).toContainText('>>> 4+2');
  }
  await terminal.locator('textarea').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as unknown as TerminalWidgetsWindow).calls.length >= 2);
  await expect(rows).toContainText('6');
  assert.deepEqual(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).calls), [['plan', '4+4\x7f2\r'], ['submit', '4+4\x7f2\r']]);
  await page.keyboard.type('x');
  await page.keyboard.press('Control+c');
  await page.waitForFunction(() => (window as unknown as TerminalWidgetsWindow).calls.length >= 4);
  assert.deepEqual(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).calls.slice(2)), [['plan', 'x\x03'], ['submit', 'x\x03']]);
  await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).resizeTwice());
  await page.waitForFunction(() => (window as unknown as TerminalWidgetsWindow).calls.length >= 6);
  assert.deepEqual(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).calls.slice(4)), [['plan', 'resize'], ['submit', 'resize']]);
  await page.keyboard.type('pending');
  await expect(rows).toContainText('>>> pending');
  await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).replacePrompt());
  await expect(rows).not.toContainText('pending');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).calls.length), 6);
});

test('what is typed while a command runs waits for it: later commands run in order, Ctrl+C drops them, and a program gets what was typed for it', async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('xterm-terminal.mjs', helpers))],
    bundle: true,
    write: false,
    globalName: 'Widgets',
    loader: { '.css': 'text' },
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="mount" style="width:796px;height:610px"></div>');
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as unknown as TerminalWidgetsWindow;
    const Widgets = (window as unknown as { Widgets: { createTerminalWidget: (host: Element, options: unknown) => TerminalWidget } }).Widgets;
    w.ran = [];
    w.stopped = 0;
    w.w = Widgets.createTerminalWidget(document.querySelector('#mount')!, {
      mode: 'shell',
      prompt: () => '$',
      onInterrupt: () => { w.stopped++; w.done?.(); },
      onSubmit: (line: string) => { w.ran.push(line); return new Promise<void>(resolve => { w.done = resolve; }); },
    });
    w.w.focus();
  });
  const ran = () => page.evaluate(() => (window as unknown as TerminalWidgetsWindow).ran);
  const done = () => page.evaluate(async () => {
    (window as unknown as TerminalWidgetsWindow).done!();
    await new Promise(r => setTimeout(r, 20));
  });
  await page.keyboard.type('one\ntwoo');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('\nthree\nfou');
  assert.deepEqual(await ran(), ['one']);
  await done();
  assert.deepEqual(await ran(), ['one', 'two']);
  await done();
  assert.deepEqual(await ran(), ['one', 'two', 'three']);
  await done();
  await page.keyboard.type('r\nfive\nsix\n');
  assert.deepEqual(await ran(), ['one', 'two', 'three', 'four']);
  await page.keyboard.press('Control+c');
  await page.waitForTimeout(50);
  await page.keyboard.type('seven\nprint(1)\n');
  assert.deepEqual([await ran(), await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).stopped)], [['one', 'two', 'three', 'four', 'seven'], 1]);
  assert.equal(await page.evaluate(() => (window as unknown as TerminalWidgetsWindow).w.takeTyped()), 'print(1)\r');
  await done();
  assert.equal((await ran()).length, 5);

  // Several pasted lines stay several, are one command and wait for Enter, also those pasted while another runs
  const paste = (text: string) => page.evaluate(value => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  const rows = () => page.evaluate(async () => {
    const term = (window as unknown as TerminalWidgetsWindow).w.terminal;
    await new Promise<void>(r => term.write('', r));
    const b = term.buffer.active;
    return Array.from({ length: b.baseY + b.cursorY + 1 }, (_, i) => b.getLine(i)?.translateToString(true)).slice(-3);
  });
  await paste('cd app\r\nnpm install\n');
  await page.keyboard.press('Home');
  await page.keyboard.type('x=1; ');
  await page.keyboard.press('End');
  assert.equal((await ran()).length, 5);
  assert.deepEqual((await rows()).slice(-2), ['$ x=1; cd app', 'npm install']);
  await page.keyboard.press('Enter');
  await paste('one\ntwo');
  await done();
  await page.keyboard.press('Enter');
  assert.deepEqual((await ran()).slice(5), ['x=1; cd app\nnpm install', 'one\ntwo']);
});
