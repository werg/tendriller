import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { rewriteRelativeToMjs } from '../../lib/package-types.ts';
import { build } from '../../lib/esbuild.ts';
import { coreSource } from '../helpers/core-from-source.ts';
import { chromium } from '@playwright/test';
import type { PrivateAppApi } from '../../../docs/tutorial/shared/helpers/private-app-loader.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

// Real Chromium: a private release boots, also offline, and a participant routed to a branch view
// can open another one.

interface RoutingWindow {
  __TENDRIL_PRIVATE__: PrivateAppApi;
  booted?: string | boolean;
  reads: string[];
  more: () => Promise<{ more: [boolean, string] }>;
  near: () => Promise<{ part: unknown }>;
  part: unknown;
  opens: string[];
  online: boolean;
  fetchedTwo?: boolean;
  reloads: number;
  update: { phase: string };
  publish: (n: number, topics?: string[]) => void;
  tendril: { publication: { updateAvailable: boolean } };
  ran?: string[];
  reachable: boolean;
  refused: number;
  dispatchEvent: Window['dispatchEvent'];
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const plugin = {
  name: 'public-branch-sdk',
  setup(builder: Parameters<NonNullable<Parameters<typeof build>[0]['plugins']>[number]['setup']>[0]) {
    builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link)$/ }, args => ({
      path: root + 'session/' + args.path.split('/').at(-1) + '.ts',
    }));
  },
};
const bundle = async (contents: string, sourcefile: string): Promise<string> =>
  (await build({
    stdin: { contents, sourcefile, resolveDir: root },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    plugins: [plugin],
  })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(() => browser.close());

// The private loader and the helpers it imports, as a page serves them
const helper = async (name: string): Promise<string> =>
  rewriteRelativeToMjs(stripTypeScriptTypes(await readFile(new URL(`../../../docs/tutorial/shared/helpers/${name}`, import.meta.url), 'utf8')));
const loaderScripts = async (): Promise<Record<string, string>> => ({
  '/loader.mjs': await helper('private-app-loader.ts'),
  '/approval-words.mjs': await helper('approval-words.ts'),
  '/browser-profile.mjs': await helper('browser-profile.ts'),
  '/page-storage.mjs': await helper('page-storage.ts'),
  '/release.mjs': await bundle("export * from './contract/private-publication.ts';", 'private-release.mjs'),
});

/** An HTTP server on a free loopback port, which a browser treats as a secure origin. */
async function listen(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
  const server = createServer((request, response) => {
    void handler(request, response).catch(error => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

for (const worker of [false, true]) {
  test(`a release with more modules than it opens with reads what the app imports, ${worker ? 'through the service worker' : 'on a cold visit'}`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const scripts = { ...await loaderScripts() };
    const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
      <main id="app"></main><script type="module">
      import { bootPrivateApp } from './loader.mjs';
      const root = '1'.repeat(64), encode = text => new TextEncoder().encode(text), svg = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>';
      const here = { 'app.mjs': 'import { late } from "./late.mjs"; import { part } from "./part.mjs"; window.part = part; window.more = () => import(\`./sub/more.mjs\`); window.near = () => import(\`./part.mjs\`); export function mount(root) { root.querySelector("p").textContent = late; }', 'app.html': '<html><head><style>:root { --paper: url(./paper.svg) } main { background-image: var(--paper) } p { background-image: url(https://elsewhere.example/x.png) }</style></head><body><main id="app"><p></p><img src="./here.svg"><img src="./late.svg"></main><script type="module" src="./page.mjs"><\\/script></body></html>', 'here.svg': svg, 'part.mjs': 'export const part = {};' };
      const lazy = { 'late.svg': svg, 'paper.svg': svg, 'late.mjs': 'import { word } from "./later.mjs"; export const late = "Usable " + word;', 'later.mjs': 'export const word = "late";', 'sub/more.mjs': 'import { part } from "../part.mjs"; import { deep } from "./deep.mjs"; export const more = [part === window.part, deep];', 'sub/deep.mjs': 'export const deep = "deep";', 'sim/worker.mjs': 'import { part } from "../part.mjs"; const ENGINES = { one: () => import(\`../engine.mjs\`) }; self.base = import.meta.url; onmessage = async e => postMessage([(await ENGINES[e.data]()).engine, typeof part, new URL("./x", self.base).pathname]);', 'engine.mjs': 'import { deep } from "./sub/deep.mjs"; export const engine = "engine " + deep;', 'unused.mjs': '' };
      const reads = window.reads = [];
      const file = ([path, code]) => ({ path, bytes: encode(code), type: path.endsWith('.svg') ? 'image/svg+xml' : path.endsWith('.html') ? 'text/html' : 'text/javascript' });
      const release = { entry: 'app.mjs', files: [], treeRoot: 'cas:sha256-' + root };
      const session = { extensions: { async call(method, [args]) {
        if (method === 'privatePub.readFile') { reads.push(args.path); return file([args.path, lazy[args.path]]); }
        return { ...release, files: Object.entries(here).map(file), params: {}, css: [], lazy: Object.keys(lazy).map(path => ({ path })) };
      } } };
      if (${worker}) {
        await navigator.serviceWorker.register('./sw.js');
        if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      }
      window.booted = bootPrivateApp({ session, publicationsByGroup: { default: { defaultBranch: 'main', branches: { main: { current: release } } } } }).then(() => navigator.serviceWorker?.controller ? 'worker' : 'cold');
      </script>`;
    // As the page's own worker: it serves what it was given, and nothing else
    scripts['/sw.js'] = `let files; oninstall = () => skipWaiting(); onactivate = e => e.waitUntil(clients.claim());
      onmessage = e => { if (e.data.t !== 'private_mount') return; files = new Map(e.data.files.map(f => [e.data.releaseId + '/' + f.path, f])); e.ports[0].postMessage({ status: 'ready' }); };
      onfetch = e => { const at = e.request.url.split('/_tendril/private/')[1]; if (at) { const f = files?.get(at); e.respondWith(new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.type ?? 'text/plain' } })); } };`;
    const asked: string[] = [];
    const server = await listen(async (request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost');
      asked.push(pathname);
      const script = scripts[pathname];
      response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
      response.end(script ?? html);
    });
    t.after(() => server.close());
    await page.goto(server.origin + '/');
    await page.waitForFunction(() => Boolean((window as unknown as RoutingWindow).booted));
    assert.equal(await page.evaluate(() => (window as unknown as RoutingWindow).booted), worker ? 'worker' : 'cold');
    assert.equal(await page.locator('#app p').textContent(), 'Usable late');
    const reads = async (kind: string) => (await page.evaluate(() => (window as unknown as RoutingWindow).reads)).filter(p => p.endsWith(kind)).sort();
    assert.deepEqual(await reads('.mjs'), ['late.mjs', 'later.mjs'], 'nothing more than it needs');
    assert.deepEqual(await page.evaluate(async () => (await (window as unknown as RoutingWindow).more()).more), [true, 'deep'], 'a dynamic import reads the rest, and shares modules');
    assert.equal(await page.evaluate(async () => {
      const win = window as unknown as RoutingWindow;
      return (await win.near()).part === win.part;
    }), true, 'also one that was there all along');
    assert.deepEqual(await reads('.mjs'), ['late.mjs', 'later.mjs', 'sub/deep.mjs', 'sub/more.mjs']);
    // A worker brings everything it may import along: it cannot ask the page
    assert.deepEqual(await page.evaluate(async () => {
      const workerScript = await (window as unknown as RoutingWindow).__TENDRIL_PRIVATE__.workerUrl('./sim/worker.mjs');
      if (!workerScript) throw Error('missing worker url');
      const w = new Worker(workerScript, { type: 'module' });
      return new Promise((resolve, reject) => {
        w.onmessage = e => resolve(e.data);
        w.onerror = e => reject(Error(e.message || 'did not start'));
        w.postMessage('one');
      });
    }), ['engine deep', 'object', '/x']);
    // Its images too, those it did not open with included, and the network is never asked for them
    await page.waitForFunction(() => [...document.images].length === 2 && [...document.images].every(i => i.naturalWidth === 9));
    await page.waitForFunction(() => {
      const main = document.querySelector('main');
      return main ? /^url\("(blob:|http).*"\)$/.test(getComputedStyle(main).backgroundImage) : false;
    });
    assert.match(await page.locator('#app p').evaluate(p => getComputedStyle(p).backgroundImage), /elsewhere\.example/);
    assert.deepEqual(await reads('.svg'), ['late.svg', 'paper.svg']);
    assert.deepEqual(asked.filter(path => path.endsWith('.svg')), []);
  });
}

test('a participant routed to supervisor can explicitly open main and reload it', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = { ...await loaderScripts() };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
    <main id="app"></main><script type="module">
    import { bootPrivateApp } from './loader.mjs';
    const release = { entry: 'app.mjs', files: [], treeRoot: 'cas:sha256-' + '1'.repeat(64) };
    const branch = { current: release };
    const publicationsByGroup = { default: { branches: { supervisor: branch, main: branch }, routes: { 'pk:alice': 'supervisor' } } };
    const code = 'export function mount(root, { privateApp }) { root.textContent = privateApp.branch; }';
    const session = { identity: { publicKey: 'alice' }, extensions: { async call() {
      return { ...release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
    } } };
    await bootPrivateApp({ session, publicationsByGroup });
    </script>`;
  await page.route('https://private.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private.test/');
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'supervisor');
  // A tracked private group can exist before its first readable release arrives.
  // Change it while the initial list is in flight, with no peer or polling tick.
  const reads = await page.evaluate(async () => {
    const loaderUrl: string = '/loader.mjs';
    const { waitForEncryptedPublication } = await import(loaderUrl);
    // As a session does: every listener hears a change
    const listeners = new Set<() => void>();
    const notify = () => { for (const listener of listeners) listener(); };
    let first: ((value: unknown) => void) | undefined;
    let calls = 0;
    const listed = { default: { branches: { main: { current: { files: [] } } } } };
    const session = {
      onChange(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
      extensions: {
        async call() {
          calls++;
          if (calls === 1) return new Promise(resolve => { first = resolve; });
          return { publicationsByGroup: listed };
        },
      },
    };
    const pending = waitForEncryptedPublication(session, { timeoutMs: 1000 });
    notify();
    first?.({ publicationsByGroup: { default: { branches: {} } } });
    const found = await pending;
    return { calls, readable: Boolean(found?.default.branches.main) };
  });
  assert.deepEqual(reads, { calls: 2, readable: true });
  await page.evaluate(() => (window as unknown as RoutingWindow).__TENDRIL_PRIVATE__.switchBranch('main'));
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'main');
  assert.equal(new URL(page.url()).hash, '#~main');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'main');
});

test('a page opened before its newest private release reached this device runs the release it ran before, and fetches the newer one once online', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  t.after(() => context.close());
  const scripts = { ...await loaderScripts() };
  // ?v=1: release 1 is the newest. ?v=2: release 2 was published while this device was offline,
  // the log names it but its files are not here. The device started from a checkpoint after
  // release 1's publish, so its log history names release 2 only.
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
    <main id="app"></main><script type="module">
    import { bootPrivateApp } from './loader.mjs';
    const file = { path: 'app.mjs', hash: 'a'.repeat(64), size: 1, type: 'text/javascript', content: 'cas:sha256-' + 'a'.repeat(64) };
    const one = { entry: 'app.mjs', files: [file], treeRoot: 'cas:sha256-' + '1'.repeat(64) };
    const two = { entry: 'app.mjs', files: [file], treeRoot: 'cas:sha256-' + '2'.repeat(64) };
    const newest = new URL(location.href).searchParams.get('v') === '2' ? two : one;
    window.opens = [];
    const missing = () => Object.assign(new Error('Private file tendriller-build.json is not available yet.'), { code: 'private_content_missing' });
    // The Worker's sealed device store, as the test keeps it across loads (a ref names nothing)
    const sealedStore = JSON.parse(sessionStorage.getItem('test-device-store') ?? '{}');
    const session = { extensions: { async call(method, [args]) {
      if (method === 'privatePub.history') return [{ ...newest, revision: 1 }];
      if (method === 'privatePub.remember') {
        const id = 'sealed-' + args.release.treeRoot.slice(-1);
        sealedStore[id] = args.release; sessionStorage.setItem('test-device-store', JSON.stringify(sealedStore));
        return { sealed: id };
      }
      if (method === 'privatePub.recall') return sealedStore[args.ref.sealed] ?? null;
      if (method === 'privatePub.forget') return true;
      if (method !== 'privatePub.open') throw Error('unexpected ' + method);
      window.opens.push(args.release.treeRoot.slice(-1));
      if (args.release.treeRoot === two.treeRoot && !window.fetchedTwo) throw missing();
      const code = 'export function mount(root) { root.textContent = "Release ' + args.release.treeRoot.slice(-1) + '"; }';
      return { ...args.release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
    } } };
    await bootPrivateApp({ session, configuration: { applicationId: 'c'.repeat(64) }, publicationsByGroup: { default: { defaultBranch: 'main', branches: { main: { current: newest } } } } });
    </script>`;
  await page.route('https://private-offline.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  // This device is offline as the page sees it (its own files come from the test's routes)
  await page.addInitScript(() => {
    const win = window as unknown as RoutingWindow;
    win.online = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => win.online });
  });
  await page.goto('https://private-offline.test/?v=1');
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'Release 1');
  // The page's own storage keeps sealed references only: no release identity, path or hash
  await page.waitForFunction(() => Object.keys(localStorage).some(key => key.includes('private-releases:default:main')));
  const kept = await page.evaluate(() => Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\n'));
  for (const name of ['1'.repeat(64), 'app.mjs', 'a'.repeat(64)]) assert.equal(kept.includes(name), false, name);
  await page.goto('https://private-offline.test/?v=2');
  // The page runs release 1, not an error
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'Release 1');
  assert.equal(await page.evaluate(() => (window as unknown as RoutingWindow).__TENDRIL_PRIVATE__.treeRoot.slice(-1)), '1');
  // Online again: release 2 is fetched for the next load (the app keeps running release 1 meanwhile)
  const before = await page.evaluate(() => (window as unknown as RoutingWindow).opens.length);
  await page.evaluate(() => {
    const win = window as unknown as RoutingWindow;
    win.fetchedTwo = true;
    win.online = true;
    win.dispatchEvent(new Event('online'));
  });
  await page.waitForFunction(count => {
    const opens = (window as unknown as RoutingWindow).opens;
    return opens.length > count && opens.at(-1) === '2';
  }, before);
  assert.equal(await page.evaluate(() => document.querySelector('#app')?.textContent), 'Release 1');
});

test('a private page holds a release switch until its newest private release is on the device', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = { ...await loaderScripts() };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script><main id="app"></main>`;
  await page.route('https://private-guard.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private-guard.test/');
  const steps = await page.evaluate(async () => {
    const loaderUrl: string = '/loader.mjs';
    const { followPrivateRelease, PRIVATE_RELEASE_PENDING } = await import(loaderUrl);
    // The update controller's contract: a switch waits for every hold, then asks each before-reload handler
    const holds = new Set<{ reason: string }>();
    let handler: ((ctx: Record<string, never>) => Promise<boolean | undefined>) | undefined;
    let reloads = 0;
    const attempt = async () => { if (holds.size === 0 && (await handler?.({})) !== false) reloads++; };
    const publication = {
      hold(reason: string) { const token = { reason }; holds.add(token); return () => { holds.delete(token); void attempt(); }; },
      onBeforeReload(h: (ctx: Record<string, never>) => Promise<boolean | undefined>) { handler = h; return () => {}; },
    };
    let newest = { treeRoot: 'r1' };
    let online = false;
    const fetched: string[] = [];
    const fetchRelease = async (release: { treeRoot: string }) => {
      if (!online) throw Object.assign(new Error('offline'), { code: 'private_content_missing' });
      fetched.push(release.treeRoot);
    };
    const target = new EventTarget();
    followPrivateRelease({ session: {}, publication, group: 'default', branch: 'main', running: 'r1', newest: async () => newest, fetchRelease, target });
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20));
    const state = () => ({ reloads, held: [...holds].map(h => h.reason), fetched: [...fetched] });
    const out: Record<string, unknown> = {};
    // The release it runs is the newest: a switch goes ahead
    await attempt();
    out.same = state();
    // A newer private release, offline: the switch is held, not taken
    newest = { treeRoot: 'r2' };
    await attempt();
    await settle();
    out.offline = state();
    // Online: the release is fetched, the hold released, and the switch goes ahead
    online = true;
    target.dispatchEvent(new Event('online'));
    await settle();
    out.online = state();
    out.reason = PRIVATE_RELEASE_PENDING;
    return out;
  });
  assert.deepEqual(steps.same, { reloads: 1, held: [], fetched: [] });
  assert.deepEqual(steps.offline, { reloads: 1, held: [steps.reason], fetched: [] });
  assert.deepEqual(steps.online, { reloads: 2, held: [], fetched: ['r2'] });
});

test('an open private page switches to a private release published after it, though the host announces nothing', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts: Record<string, string> = {
    ...await loaderScripts(),
    '/updates.mjs': await bundle("export { watchPublicationUpdates } from './runtime/src/updates.ts';", 'updates.mjs'),
  };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
    <input id="note"><main id="app"></main><script type="module">
    import { bootPrivateApp } from './loader.mjs';
    import { watchPublicationUpdates } from './updates.mjs';
    window.reloads = 0; window.opens = [];
    // The page runtime's own update controller. The host's release (the shell) stays as it is
    const publication = watchPublicationUpdates({ base: '/', version: 2, publication: {} }, { pinned: false, reload: () => { window.reloads++; }, prepare: async () => true });
    publication.onUpdate(update => { window.update = update; });
    window.tendril = { publication };
    const release = n => ({ entry: 'app.mjs', files: [], treeRoot: 'tree:sha256-' + String(n).repeat(64) });
    let current = release(1), changed;
    window.publish = (n, topics = ['tendriller.releases']) => { current = release(n); changed({ kind: 'materialized', changedTopics: topics }); };
    const code = 'export function mount(root) { root.textContent = "Mounted"; }';
    const session = { onChange(listener) { changed = listener; return () => {}; }, extensions: { async call(method, [args] = []) {
      if (method === 'privatePub.list') return { publicationsByGroup: { default: { defaultBranch: 'main', branches: { main: { current } } } } };
      if (method !== 'privatePub.open') return null;
      window.opens.push(args.release.treeRoot.slice(-1));
      return { ...args.release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
    } } };
    await bootPrivateApp({ session });
    window.booted = true;
    </script>`;
  await page.route('https://private-follow.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private-follow.test/');
  await page.waitForFunction(() => Boolean((window as unknown as RoutingWindow).booted));
  assert.equal(await page.evaluate(() => (window as unknown as RoutingWindow).tendril.publication.updateAvailable), false);
  // A typed draft defers this switch as it does any other; the release is fetched meanwhile
  await page.locator('#note').pressSequentially('unsent');
  await page.evaluate(() => (window as unknown as RoutingWindow).publish(2));
  await page.waitForFunction(() => (window as unknown as RoutingWindow).tendril.publication.updateAvailable);
  assert.deepEqual(
    await page.evaluate(() => {
      const win = window as unknown as RoutingWindow;
      return { reloads: win.reloads, opens: win.opens, phase: win.update.phase };
    }),
    { reloads: 0, opens: ['1', '2'], phase: 'deferred' },
  );
  assert.equal(await page.locator('#note').inputValue(), 'unsent');
  // Back to the release it runs: nothing to switch to
  await page.evaluate(() => (window as unknown as RoutingWindow).publish(1));
  await page.waitForFunction(() => !(window as unknown as RoutingWindow).tendril.publication.updateAvailable);
  await page.evaluate(() => (window as unknown as RoutingWindow).publish(3));
  await page.waitForFunction(() => (window as unknown as RoutingWindow).tendril.publication.updateAvailable);
  await page.locator('#note').press('ControlOrMeta+a');
  await page.locator('#note').press('Delete');
  await page.waitForFunction(() => (window as unknown as RoutingWindow).reloads === 1);
});

for (const when of ['before the boot', 'while the release opens', 'never'] as const) {
  test(`a private release published ${when === 'never' ? 'never: opening reads the list once' : `${when} is noticed with no further change`}`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const scripts = { ...await loaderScripts() };
    const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
      <main id="app"></main><script type="module">
      import { bootPrivateApp, waitForEncryptedPublication } from './loader.mjs';
      const when = ${JSON.stringify(when)};
      window.lists = 0; window.announced = [];
      window.tendril = { publication: { hold: () => () => {}, onBeforeReload: () => () => {}, privateRelease: newer => window.announced.push(newer) } };
      const release = n => ({ entry: 'app.mjs', files: [], treeRoot: 'tree:sha256-' + String(n).repeat(64) });
      // A notice reaches only who is subscribed when it is sent
      let current = release(1); const listeners = new Set();
      const publish = () => { current = release(2); for (const l of listeners) l({ kind: 'materialized', changedTopics: ['tendriller.releases'] }); };
      const code = 'export function mount(root) { root.textContent = "Mounted"; }';
      const session = { onChange(l) { listeners.add(l); return () => listeners.delete(l); }, extensions: { async call(method, [args] = []) {
        if (method === 'privatePub.list') { window.lists++; return { publicationsByGroup: { default: { defaultBranch: 'main', branches: { main: { current } } } } }; }
        if (method !== 'privatePub.open') return null;
        if (when === 'while the release opens' && args.release.treeRoot === release(1).treeRoot) publish();
        return { ...args.release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
      } } };
      // As the shell boots: it waits for a readable release, then boots from that list
      const publicationsByGroup = await waitForEncryptedPublication(session);
      if (when === 'before the boot') publish();
      await bootPrivateApp({ session, publicationsByGroup });
      window.booted = true;
      </script>`;
    await page.route('https://private-during.test/**', route => {
      const script = scripts[new URL(route.request().url()).pathname];
      return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
    });
    await page.goto('https://private-during.test/');
    await page.waitForFunction(() => Boolean((window as unknown as RoutingWindow).booted));
    const seen = () => page.evaluate(() => {
      const win = window as unknown as { lists: number; announced: boolean[] };
      return { lists: win.lists, announced: win.announced };
    });
    if (when !== 'never') await page.waitForFunction(() => (window as unknown as { announced: boolean[] }).announced.includes(true), null, { timeout: 5_000 });
    else assert.deepEqual(await seen(), { lists: 1, announced: [] });
  });
}

test('a private page that missed two releases opens the newest, never the one between', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts: Record<string, string> = {
    ...await loaderScripts(),
    '/updates.mjs': await bundle("export { watchPublicationUpdates } from './runtime/src/updates.ts';", 'updates.mjs'),
  };
  // Real reloads: the tab's session storage stands for the log on this device, and lists what each load ran
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
    <main id="app"></main><script type="module">
    import { bootPrivateApp } from './loader.mjs';
    import { watchPublicationUpdates } from './updates.mjs';
    window.tendril = { publication: watchPublicationUpdates({ base: '/', version: 2, publication: {} }, { pinned: false, prepare: async () => true }) };
    const release = n => ({ entry: 'app.mjs', files: [], treeRoot: 'tree:sha256-' + String(n).repeat(64) });
    let newest = Number(sessionStorage.getItem('newest') ?? 1), changed;
    window.reachable = true; window.refused = 0;
    window.publish = n => { newest = n; sessionStorage.setItem('newest', n); changed({ kind: 'materialized', changedTopics: ['tendriller.releases'] }); };
    const code = 'export function mount(root) { root.textContent = "Mounted"; }';
    const session = { onChange(listener) { changed = listener; return () => {}; }, extensions: { async call(method, [args] = []) {
      if (method === 'privatePub.list') return { publicationsByGroup: { default: { defaultBranch: 'main', branches: { main: { current: release(newest) } } } } };
      if (method !== 'privatePub.open') return null;
      if (!window.reachable) { window.refused++; throw Object.assign(new Error('offline'), { code: 'private_content_missing' }); }
      return { ...args.release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
    } } };
    const app = await bootPrivateApp({ session });
    window.ran = [...JSON.parse(sessionStorage.getItem('ran') ?? '[]'), app.treeRoot.slice(-1)];
    sessionStorage.setItem('ran', JSON.stringify(window.ran));
    </script>`;
  await page.route('https://private-missed.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private-missed.test/');
  await page.waitForFunction(() => (window as unknown as RoutingWindow).ran?.length === 1);
  // Offline: neither release's files can be fetched, and the page stays on its own
  await page.evaluate(() => {
    const win = window as unknown as RoutingWindow;
    win.reachable = false;
    win.publish(2);
  });
  await page.waitForFunction(() => (window as unknown as RoutingWindow).refused === 1);
  await page.evaluate(() => (window as unknown as RoutingWindow).publish(3));
  await page.waitForFunction(() => (window as unknown as RoutingWindow).refused === 2);
  assert.deepEqual(await page.evaluate(() => (window as unknown as RoutingWindow).ran), ['1']);
  await page.evaluate(() => {
    const win = window as unknown as RoutingWindow;
    win.reachable = true;
    win.dispatchEvent(new Event('online'));
  });
  await page.waitForFunction(() => (window as unknown as RoutingWindow).ran?.length === 2);
  assert.deepEqual(await page.evaluate(() => (window as unknown as RoutingWindow).ran), ['1', '3']);
  // Awake again: both reach the log one after the other, while the first is still being fetched
  await page.evaluate(() => {
    const win = window as unknown as RoutingWindow;
    win.publish(4);
    win.publish(5);
  });
  await page.waitForFunction(() => (window as unknown as RoutingWindow).ran?.length === 3);
  assert.deepEqual(await page.evaluate(() => (window as unknown as RoutingWindow).ran), ['1', '3', '5']);
});

test('an encrypted page publishes its private release before the public shell that opens it', async () => {
  const code = (await build({
    entryPoints: [root + 'docs/tutorial/shared/publish.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    write: false,
    plugins: [{
      name: 'core',
      setup(builder) {
        builder.onResolve({ filter: /^@tendriller\/core\// }, args => ({ path: fileURLToPath(coreSource(args.path)) }));
      },
    }],
  })).outputFiles[0].text;
  // The code lies beside the page, not in it: a page of that size goes up in more than one batch
  const dir = ownedTempDir('publish-order-'), codeDir = ownedTempDir('publish-order-code-');
  try {
    await writeFile(codeDir + '/publish.mjs', code);
    await writeFile(dir + '/index.html', '<!doctype html><title>shell</title>');
    const { publishEncryptedPage } = (await import(pathToFileURL(codeDir + '/publish.mjs').href)) as {
      publishEncryptedPage: (ctx: unknown, opts: unknown) => Promise<unknown>;
    };
    const run = async ({ refusePrivate = false } = {}) => {
      const order: string[] = [];
      const session = {
        logId: 'a'.repeat(64),
        extensions: {
          async call(method: string) {
            // Long enough for the shell's files to arrive meanwhile
            await new Promise(resolve => setTimeout(resolve, 50));
            order.push(method);
            if (refusePrivate) throw Object.assign(Error('refused'), { code: 'refused' });
            return { group: 'default', revision: 1, treeRoot: 'tree:sha256-' + '1'.repeat(64) };
          },
        },
        async publishRelease() { order.push('publishRelease'); },
      };
      const context = {
        page: { pageUrl: 'https://page.test/' },
        host: {
          async request(path: string, init?: { body?: { have?: string[] } }) {
            order.push('host:' + path);
            return init?.body?.have ? { missing: init.body.have } : {};
          },
        },
      };
      const failure = await publishEncryptedPage(context, {
        session,
        publicRoot: pathToFileURL(dir + '/'),
        encryptedFiles: [{ path: 'app.mjs', bytes: new Uint8Array([1]) }],
      }).then(() => null, (error: { code?: string }) => error.code);
      return { order, failure };
    };
    // The shell's files are only stored early, once. Its release, which open pages follow, comes last
    assert.deepEqual(await run(), { order: ['host:/log/assets', 'host:/log/assets', 'privatePub.publish', 'publishRelease'], failure: null });
    assert.deepEqual(await run({ refusePrivate: true }), { order: ['host:/log/assets', 'host:/log/assets', 'privatePub.publish'], failure: 'refused' });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(codeDir, { recursive: true, force: true });
  }
});

test('an invitee routed via encrypted tendriller.releases lands on their prepared branch without a #~ hash', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = { ...await loaderScripts() };
  const inviteId = 'd'.repeat(64);
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs","@tendriller/core/private-publication-pure":"./release.mjs"}}</script>
    <main id="app"></main><script type="module">
    import { waitForEncryptedPublication, bootPrivateApp } from './loader.mjs';
    const release = { entry: 'app.mjs', files: [], treeRoot: 'tree:sha256-' + '2'.repeat(64) };
    const branch = { current: release };
    const publicationsByGroup = {
      default: {
        branches: { main: branch, supervisor: branch },
        routes: { 'invite:${inviteId}': 'supervisor' },
      },
    };
    const code = 'export function mount(root, { privateApp }) { root.textContent = privateApp.branch; }';
    const session = {
      identity: { publicKey: 'bob' },
      extensions: {
        async call(method) {
          if (method === 'privatePub.list') {
            return { publicationsByGroup, selfPublicKey: 'bob', selfInviteId: '${inviteId}', selfInviteIds: ['${inviteId}'] };
          }
          if (method === 'privatePub.open') {
            return { ...release, files: [{ path: 'app.mjs', bytes: new TextEncoder().encode(code), type: 'text/javascript' }], params: {}, css: [], lazy: [] };
          }
          throw Error('unexpected ' + method);
        },
      },
    };
    const pubs = await waitForEncryptedPublication(session, { timeoutMs: 2000 });
    await bootPrivateApp({ session, publicationsByGroup: pubs });
    </script>`;
  await page.route('https://private-invite.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private-invite.test/');
  await page.waitForFunction(() => document.querySelector('#app')?.textContent === 'supervisor');
  assert.equal(new URL(page.url()).hash, '');
});
