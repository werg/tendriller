import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';

// Real Chromium: a private release is fetched alongside service-worker readiness, and a
// participant routed to a branch view can open another one.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const html = await readFile(root + 'docs/tutorial/templates/notes/index.html', 'utf8');
const css = html.match(/<style>([\s\S]*?)<\/style>/u)[1];
const plugin = { name: 'public-branch-sdk', setup(builder) {
  builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link)$/ }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.mjs' }));
} };
const bundle = async (contents, sourcefile) => (await build({ stdin: { contents, sourcefile, resolveDir: root },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false, plugins: [plugin] })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(() => browser.close());

const sendJson = (response, value) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
const shell = (content, script) => `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><main>${content}</main><script type="module" src="${script}"></script>`;
// The private loader and the helpers it imports, as a page serves them
const helper = name => readFile(new URL(`../../../docs/tutorial/shared/helpers/${name}`, import.meta.url), 'utf8');
const loaderScripts = async () => ({
  '/loader.mjs': await helper('private-app-loader.mjs'),
  '/browser-profile.mjs': await helper('browser-profile.mjs'),
  '/page-storage.mjs': await helper('page-storage.mjs'),
  '/release.mjs': await bundle("export * from './session/private-publication.mjs';", 'private-release.mjs'),
});
async function listen(handler) {
  const server = createServer((request, response) => void handler(request, response).catch(error => {
    response.statusCode = 500; sendJson(response, { error: error.message });
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}

test('private release retrieval overlaps service-worker readiness before mounting the app', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = {
    ...await loaderScripts(),
  };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs"}}</script>
    <main id="app"></main><script type="module">
    import {bootPrivateApp} from './loader.mjs';
    let controllerChanged;
    Object.defineProperty(navigator,'serviceWorker',{value:{controller:null,ready:new Promise(()=>{}),
      addEventListener(type,listener){controllerChanged=listener;window.controllerWaitStarted=true;},removeEventListener(){}}});
    const release={entry:'app.mjs',files:[],treeRoot:'cas:sha256-'+ '1'.repeat(64)};
    const session={extensions:{call:async()=>new Promise(resolve=>{window.finishContent=()=>{
      controllerChanged?.();
      resolve({...release,files:[{path:'app.mjs',bytes:new TextEncoder().encode('export function mount(root){root.textContent="Usable";}'),type:'text/javascript'}],params:{},css:[],lazy:[]});
    };})}};
    window.boot=bootPrivateApp({session,publicationsByGroup:{default:{defaultBranch:'main',branches:{main:{current:release}}}}});
    </script>`;
  await page.route('https://private-startup.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({contentType:script?'text/javascript':'text/html',body:script??html});
  });
  await page.goto('https://private-startup.test/');
  await page.waitForFunction(()=>typeof window.finishContent==='function');
  assert.equal(await page.evaluate(()=>window.controllerWaitStarted),true,'SW readiness already overlaps the blocked content read');
  await page.evaluate(async()=>{window.finishContent();await window.boot;});
  await page.getByText('Usable',{exact:true}).waitFor();
});

test('a participant routed to supervisor can explicitly open main and reload it', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = {
    ...await loaderScripts(),
  };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs"}}</script>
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
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'supervisor');
  // A tracked private group can exist before its first readable release arrives.
  // Change it while the initial list is in flight, with no peer or polling tick.
  const reads = await page.evaluate(async () => {
    const {waitForEncryptedPublication} = await import('/loader.mjs');
    let notify, first, calls = 0;
    const listed = {default:{branches:{main:{current:{files:[]}}}}};
    const session = {
      onChange(listener) { notify = listener; return () => {}; },
      extensions:{async call() {
        calls++;
        if (calls === 1) return new Promise(resolve => { first = resolve; });
        return {publicationsByGroup:listed};
      }},
    };
    const pending = waitForEncryptedPublication(session, {timeoutMs:1000});
    notify();
    first({publicationsByGroup:{default:{branches:{}}}});
    const found = await pending;
    return {calls, readable:Boolean(found?.default.branches.main)};
  });
  assert.deepEqual(reads, {calls:2, readable:true});
  await page.evaluate(() => window.__TENDRIL_PRIVATE__.switchBranch('main'));
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'main');
  assert.equal(new URL(page.url()).hash, '#~main');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'main');
});

test('a page opened before its newest private release reached this device runs the release it ran before, and fetches the newer one once online', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  t.after(() => context.close());
  const scripts = {
    ...await loaderScripts(),
  };
  // ?v=1: release 1 is the newest. ?v=2: release 2 was published while this device was offline,
  // the log names it but its files are not here. The device started from a checkpoint after
  // release 1's publish, so its log history names release 2 only.
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs"}}</script>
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
  await page.addInitScript(() => { window.online = false; Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => window.online }); });
  await page.goto('https://private-offline.test/?v=1');
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'Release 1');
  // The page's own storage keeps sealed references only: no release identity, path or hash
  await page.waitForFunction(() => Object.keys(localStorage).some(key => key.includes('private-releases:default:main')));
  const kept = await page.evaluate(() => Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\n'));
  for (const name of ['1'.repeat(64), 'app.mjs', 'a'.repeat(64)]) assert.equal(kept.includes(name), false, name);
  await page.goto('https://private-offline.test/?v=2');
  // The page runs release 1, not an error
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'Release 1');
  assert.equal(await page.evaluate(() => window.__TENDRIL_PRIVATE__.treeRoot.slice(-1)), '1');
  // Online again: release 2 is fetched for the next load (the app keeps running release 1 meanwhile)
  const before = await page.evaluate(() => window.opens.length);
  await page.evaluate(() => { window.fetchedTwo = true; window.online = true; window.dispatchEvent(new Event('online')); });
  await page.waitForFunction(count => window.opens.length > count && window.opens.at(-1) === '2', before);
  assert.equal(await page.evaluate(() => document.querySelector('#app').textContent), 'Release 1');
});

test('a private page holds a release switch until its newest private release is on the device', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = {
    ...await loaderScripts(),
  };
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs"}}</script><main id="app"></main>`;
  await page.route('https://private-guard.test/**', route => {
    const script = scripts[new URL(route.request().url()).pathname];
    return route.fulfill({ contentType: script ? 'text/javascript' : 'text/html', body: script ?? html });
  });
  await page.goto('https://private-guard.test/');
  const steps = await page.evaluate(async () => {
    const { guardPrivateSwitch, PRIVATE_RELEASE_PENDING } = await import('/loader.mjs');
    // The update controller's contract: a switch waits for every hold, then asks each before-reload handler
    const holds = new Set(); let handler; let reloads = 0;
    const attempt = async () => { if (holds.size === 0 && await handler({}) !== false) reloads++; };
    const publication = {
      hold(reason) { const token = { reason }; holds.add(token); return () => { holds.delete(token); void attempt(); }; },
      onBeforeReload(h) { handler = h; return () => {}; },
    };
    let newest = { treeRoot: 'r1' }, online = false;
    const fetched = [];
    const fetchRelease = async release => { if (!online) throw Object.assign(new Error('offline'), { code: 'private_content_missing' }); fetched.push(release.treeRoot); };
    const target = new EventTarget();
    guardPrivateSwitch({ session: {}, publication, group: 'default', branch: 'main', running: 'r1', newest: async () => newest, fetchRelease, target });
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    const state = () => ({ reloads, held: [...holds].map(h => h.reason), fetched: [...fetched] });
    const out = {};
    // The release it runs is the newest: a switch goes ahead
    await attempt(); out.same = state();
    // A newer private release, offline: the switch is held, not taken
    newest = { treeRoot: 'r2' };
    await attempt(); await settle(); out.offline = state();
    // Online: the release is fetched, the hold released, and the switch goes ahead
    online = true; target.dispatchEvent(new Event('online')); await settle(); out.online = state();
    out.reason = PRIVATE_RELEASE_PENDING;
    return out;
  });
  assert.deepEqual(steps.same, { reloads: 1, held: [], fetched: [] });
  assert.deepEqual(steps.offline, { reloads: 1, held: [steps.reason], fetched: [] });
  assert.deepEqual(steps.online, { reloads: 2, held: [], fetched: ['r2'] });
});

test('an encrypted page publishes its private release before the public shell that opens it', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const code = (await build({ entryPoints: [root + 'docs/tutorial/shared/publish.mjs'], bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false,
    plugins: [{ name: 'core', setup(builder) { builder.onResolve({ filter: /^@tendriller\/core\// }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.mjs' })); } }] })).outputFiles[0].text;
  const dir = await mkdtemp(tmpdir() + '/publish-order-');
  try {
    await writeFile(dir + '/publish.mjs', code);
    await writeFile(dir + '/index.html', '<!doctype html><title>shell</title>');
    const { publishEncryptedPage } = await import(pathToFileURL(dir + '/publish.mjs').href);
    const order = [];
    const session = { extensions: { async call(method) { order.push(method); return { group: 'default', revision: 1, treeRoot: 'tree:sha256-' + '1'.repeat(64) }; } } };
    // The host refuses the shell's upload: by then the private release must already be published
    const context = { page: { pageUrl: 'https://page.test/' }, host: { async request(path) { order.push('host:' + String(path).split('?')[0]); throw Object.assign(Error('stop'), { code: 'stop' }); } } };
    await publishEncryptedPage(context, { session, publicRoot: pathToFileURL(dir + '/'), encryptedFiles: [{ path: 'app.mjs', bytes: new Uint8Array([1]) }] }).catch(() => {});
    assert.equal(order[0], 'privatePub.publish', order.join(' '));
    assert.ok(order.slice(1).some(step => step.startsWith('host:')), order.join(' '));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an invitee routed via encrypted tendriller.releases lands on their prepared branch without a #~ hash', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const scripts = { ...await loaderScripts() };
  const inviteId = 'd'.repeat(64);
  const html = `<!doctype html><script type="importmap">{"imports":{"@tendriller/core/private-publication":"./release.mjs"}}</script>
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
  await page.waitForFunction(() => document.querySelector('#app').textContent === 'supervisor');
  assert.equal(new URL(page.url()).hash, '');
});
