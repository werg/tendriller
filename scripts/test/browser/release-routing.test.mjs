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
    '/loader.mjs': await readFile(new URL('../../../docs/tutorial/shared/helpers/private-app-loader.mjs', import.meta.url), 'utf8'),
    '/release.mjs': await bundle("export * from './session/private-publication.mjs';", 'private-release.mjs'),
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
    '/loader.mjs': await readFile(new URL('../../../docs/tutorial/shared/helpers/private-app-loader.mjs', import.meta.url), 'utf8'),
    '/release.mjs': await bundle("export * from './session/private-publication.mjs';", 'private-release.mjs'),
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
