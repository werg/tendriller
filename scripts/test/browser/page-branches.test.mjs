import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../../session/admission.mjs';
import { browserBranchExtensions } from '../../../session/browser-branches.mjs';

// Real Chromium popup/window/channel/Worker/IndexedDB and the shipped branch UI,
// with actual Chronolog signatures, encryption and state in both participants.
// The source owner RPC and owner HTTP allocation/initialization are fixtures;
// their real host authorization is covered in page-branches.public.test.ts.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const hostKey = 'b1'.repeat(1952), targetId = 'c1'.repeat(32), sourceId = 'd1'.repeat(32), accounts = ['fixture-owner'];
const secret = 'Private state copied into my own branch';
const html = await readFile(root + 'docs/tutorial/templates/notes/index.html', 'utf8');
const css = html.match(/<style>([\s\S]*?)<\/style>/u)[1];
const wasm = await readFile(fileURLToPath(import.meta.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm')));
const sqliteWasm = await readFile(fileURLToPath(import.meta.resolve('@chronolog/peer-session/sqlite-cas.wasm')));
const plugin = { name: 'public-branch-sdk', setup(builder) {
  builder.onResolve({ filter: /^@tendriller\/core\/(branches|browser-branches|home-unlock|home-sharing)$/ }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.mjs' }));
} };
const bundle = async (contents, sourcefile) => (await build({ stdin: { contents, sourcefile, resolveDir: root },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false, plugins: [plugin] })).outputFiles[0].text;
const sourceCode = await bundle(`
  import { mountPageBranches } from './docs/tutorial/shared/helpers/branches-view.mjs';
  const configuration = await (await fetch('/configuration.json')).json();
  const session = {
    branchInfo: () => window.sourceCall('branchInfo', []),
    topic: topic => window.sourceCall('topic', [topic]),
    can: permission => window.sourceCall('can', [permission]),
    onStatus: () => () => {},
    extensions: { call: (name, args) => window.sourceCall(name, args) },
  };
  window.panel = mountPageBranches({ root: document.querySelector('#branches'), session, configuration });
`, 'page-fork-source.mjs');
const targetCode = await bundle(`
  import { openForkHandoffReceiver } from './session/browser-branches.mjs';
  const configuration = await (await fetch('/configuration.json')).json();
  const receiver = openForkHandoffReceiver(configuration);
  configuration.forkReceiverPresent = Boolean(receiver);
  const worker = new Worker('/worker.mjs', { type: 'module' });
  window.worker = worker;
  worker.onmessage = ({ data }) => {
    if (data.type === 'ready') {
      window.result = data;
      document.querySelector('#value').textContent = data.value?.private ?? '';
      document.querySelector('#status').textContent = 'Fork ready';
      receiver?.complete(data.info);
    } else if (data.type === 'updated') {
      document.querySelector('#value').textContent = data.value.private;
    } else if (data.type === 'error') {
      window.workerError = data.message;
      document.querySelector('#status').textContent = data.message;
    }
  };
  document.querySelector('#edit').onclick = () => worker.postMessage({ type: 'edit' });
  worker.postMessage({ type: 'start', configuration });
`, 'page-fork-target.mjs');
const workerCode = await bundle(`
  import { createApplicationSession } from '@chronolog/peer-session';
  import { openBrowserDevice } from '@chronolog/peer-session/worker';
  import { receiveBrowserPageFork } from './session/browser-branches.mjs';
  import { initializePageFork } from './session/branches.mjs';
  let session;
  const request = async (method, path, input) => {
    const response = await fetch(path, { method, ...(input ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) } : {}) });
    if (!response.ok) throw Error('Fixture host request failed: ' + response.status);
    return response.json();
  };
  self.onmessage = async ({ data }) => {
    try {
      if (data.type === 'edit') {
        await (await session.command('notes:set', { key: 'private', value: 'Changed only in the fork' }, { operationId: 'child-edit' })).materialized();
        self.postMessage({ type: 'updated', value: (await session.query('notes')).value });
        return;
      }
      if (data.type !== 'start') return;
      const configuration = data.configuration;
      const device = await openBrowserDevice({ name: 'fork-browser-test-' + configuration.applicationId, create: true });
      const metadata = await request('GET', '/_tendril/application');
      const prepared = await receiveBrowserPageFork({ configuration, device, metadata });
      const wasmModule = await WebAssembly.compile(await (await fetch('/quickjs.wasm')).arrayBuffer());
      const sqliteWasmModule = await WebAssembly.compile(await (await fetch('/sqlite-cas.wasm')).arrayBuffer());
      session = await createApplicationSession({ device, applicationId: configuration.applicationId,
        genesis: prepared.genesisBytes, casNodes: prepared.casNodes, epochKeys: new Map([[0, prepared.epoch0Key]]), wasmModule, sqliteWasmModule });
      await session.initializeBranchKeys(prepared.groupEpochKeys, { operationId: 'fork-key-' + prepared.originHash });
      const facts = await session.exportFacts();
      const peers = { application: () => request('GET', '/_tendril/application'),
        initialize: input => request('POST', '/_tendril/initialize', input) };
      await initializePageFork({ store: device.store, peers, applicationId: configuration.applicationId, prepared,
        publicOps: facts.publicOps, casNodes: facts.casNodes, wasmModule, sqliteWasmModule });
      self.postMessage({ type: 'ready', info: await session.branchInfo(), value: (await session.query('notes')).value,
        creator: device.identity.publicKey, administrator: session.isAdministrator(device.identity.publicKey),
        sourceReader: session.isReader(configuration.sourceAuthor), sourceWriter: session.isWriter(configuration.sourceAuthor),
        sourceAdministrator: session.isAdministrator(configuration.sourceAuthor) });
    } catch (error) { self.postMessage({ type: 'error', message: error.code ?? error.message }); }
  };
`, 'page-fork-worker.mjs');

const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(() => browser.close());

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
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

for (const { viewport, starter } of [
  { viewport: { width: 1100, height: 900 }, starter: 'state' },
  { viewport: { width: 320, height: 760 }, starter: 'follow' },
  { viewport: { width: 320, height: 760 }, starter: 'clean' },
]) {
  test(`fork panel transfers a ${starter} copy to a target-owned Worker, announces after initialization and reloads at ${viewport.width}px`, async t => {
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const genesis = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      hostKey, accounts, topics: { notes: { module: 'chronolog/crdt', export: 'lwwMap' } } });
    const source = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes,
      epochKeys: new Map([[0, genesis.epoch0Key]]) });
    t.after(() => source.close());
    await source.rotateEpoch({ newEpochKey: genesis.epoch0Key });
    await (await source.command('notes:set', { key: 'private', value: secret })).materialized();
    const metadata = { hostAttestationKey: hostKey, admissionAccounts: accounts, selection: { id: targetId }, genesis: null };
    const initializations = [], allocations = [], results = [];
    const extensions = browserBranchExtensions({ session: source, opened: { peers: {
      application: async () => ({ hostAttestationKey: hostKey, admissionAccounts: accounts }),
    } } });
    let targetConfiguration, sourceHost;
    const targetHost = await listen(async (request, response) => {
      if (request.url === '/configuration.json') return sendJson(response, targetConfiguration);
      if (request.url === '/_tendril/application') return sendJson(response, metadata);
      if (request.url === '/_tendril/initialize') {
        const input = await body(request); initializations.push(input); metadata.genesis = input.genesis;
        return sendJson(response, metadata);
      }
      if (request.url === '/quickjs.wasm') { response.setHeader('content-type', 'application/wasm'); return response.end(wasm); }
      if (request.url === '/sqlite-cas.wasm') { response.setHeader('content-type', 'application/wasm'); return response.end(sqliteWasm); }
      if (request.url === '/worker.mjs' || request.url === '/page.mjs') {
        response.setHeader('content-type', 'text/javascript'); return response.end(request.url === '/worker.mjs' ? workerCode : targetCode);
      }
      response.setHeader('content-type', 'text/html');
      response.end(shell('<section><h1>Copied page</h1><p id="status" role="status">Receiving your fork…</p><p id="value"></p><button id="edit">Edit this fork</button></section>', '/page.mjs'));
    });
    t.after(() => targetHost.close());
    sourceHost = await listen(async (request, response) => {
      if (request.url === '/configuration.json') return sendJson(response, { applicationId: sourceId, page_url: sourceHost.origin + '/' });
      if (request.url === '/_tendril/branches') {
        const input = await body(request); allocations.push(input);
        targetConfiguration = { applicationId: targetId, page_url: targetHost.origin + '/', sourceAuthor: source.identity.publicKey,
          forkHandoff: { requestId: input.requestId, sourceOrigin: sourceHost.origin, parentLogId: source.logId,
            mode: input.mode, label: input.name, keepParentWriters: input.keepParentWriters, lifetime: 'ad_hoc', starter: input.starter } };
        return sendJson(response, { id: 'abcdefghijkl', name: input.name, page_url: targetConfiguration.page_url,
          application: { id: targetId }, forkHandoff: targetConfiguration.forkHandoff });
      }
      if (request.url === '/page.mjs') { response.setHeader('content-type', 'text/javascript'); return response.end(sourceCode); }
      response.setHeader('content-type', 'text/html'); response.end(shell('<section id="branches"></section>', '/page.mjs'));
    });
    t.after(() => sourceHost.close());
    const context = await browser.newContext({ viewport });
    t.after(() => context.close());
    const errors = [];
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.exposeFunction('sourceCall', async (name, args) => {
      if (name === 'branchInfo') return source.branchInfo();
      if (name === 'topic') return source.topic(args[0]);
      if (name === 'can') return source.can(args[0]);
      if (name === 'page.branch.announce') assert.equal(initializations.length, 1, 'notice follows initialized child');
      const result = await extensions.call(name, args); results.push(result); return result;
    });
    const page = await context.newPage(); page.setDefaultTimeout(30_000);
    await page.goto(sourceHost.origin);
    await page.getByText(/Original page ·/u).waitFor();
    await page.getByLabel('New page name').fill('My independent copy');
    await page.getByLabel('Notify this page’s community').check();
    assert.equal(await page.getByLabel(/Allow current parent contributors/u).isDisabled(), true);
    const following = starter === 'follow';
    if (following) {
      await page.getByLabel('Parent changes').selectOption('open');
      await page.getByLabel(/Allow current parent contributors/u).check();
      assert.equal(await page.getByLabel('Starting data').isDisabled(), true);
      assert.equal(await page.getByLabel('Starting data').inputValue(), 'state');
    } else await page.getByLabel('Starting data').selectOption(starter);
    const opened = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Fork this page' }).click();
    const target = await opened; target.setDefaultTimeout(30_000);
    await target.getByText('Fork ready', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Open your fork' }).waitFor();
    assert.equal(await target.locator('#value').textContent(), starter === 'clean' ? '' : secret);
    const ready = await target.evaluate(() => window.result);
    assert.equal(ready.administrator, true); assert.equal(ready.sourceReader, false); assert.equal(ready.sourceAdministrator, false);
    assert.equal(ready.sourceWriter, following); assert.equal(ready.info.mode, following ? 'open' : 'closed');
    assert.notEqual(ready.creator, source.identity.publicKey); assert.equal(ready.info.parentLogId, source.logId);
    assert.equal(allocations.length, 1); assert.equal(initializations.length, 1);
    assert.equal(allocations[0].starter, starter);
    assert(!JSON.stringify(initializations).includes(secret), 'host receives encrypted bootstrap, not private state');
    assert(!JSON.stringify(results).includes(secret), 'source document sees only public identifiers and recipient ciphertext');
    assert.equal(Object.values(source.topic('$branches').branches)[0].logId, ready.info.logId);
    await target.getByRole('button', { name: 'Edit this fork' }).click();
    await target.getByText('Changed only in the fork', { exact: true }).waitFor();
    assert.equal((await source.query('notes')).value.private, secret);
    await target.reload();
    await target.getByText('Fork ready', { exact: true }).waitFor();
    assert.equal(await target.locator('#value').textContent(), 'Changed only in the fork');
    assert.equal((await target.evaluate(() => window.result)).info.logId, ready.info.logId);
    assert.equal(initializations.length, 1, 'reload adopts the exact initialized child');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.deepEqual(errors, []);
    const output = root + '.results/browser-page-forks'; await mkdir(output, { recursive: true });
    await page.screenshot({ path: `${output}/source-${starter}-${viewport.width}.png`, fullPage: true });
    await target.screenshot({ path: `${output}/child-${starter}-${viewport.width}.png`, fullPage: true });
  });
}

const recoveryCode = await bundle(`
  import { mountPageBranches } from './docs/tutorial/shared/helpers/branches-view.mjs';
  window.requests = [];
  window.reply = 'rejected';
  window.panel = mountPageBranches({ root: document.querySelector('#branches'), storage: localStorage,
    session: { branchInfo: async () => ({ logId: 'aa'.repeat(32), depth: 0 }), topic: async () => null, can: async () => false },
    async onFork(request) {
      window.requests.push(structuredClone(request));
      if (window.reply === 'ready') return { page_url: 'https://target.example/page/' };
      if (window.reply === 'uncertain') throw Error('The transfer reply was lost. Retry this copy.');
      throw Object.assign(Error('Private attachments need a clean copy or application migration.'), {
        code: 'PAGE_FORK_RESOURCE_REKEY_REQUIRED', canStartAnotherCopy: true,
      });
    },
  });
`, 'page-fork-recovery.mjs');

async function recoveryPanel(t) {
  const page = await browser.newPage({ viewport: { width: 320, height: 760 } });
  t.after(() => page.close());
  await page.route('https://panel.test/**', route => route.fulfill({
    contentType: new URL(route.request().url()).pathname === '/panel.mjs' ? 'text/javascript' : 'text/html',
    body: new URL(route.request().url()).pathname === '/panel.mjs' ? recoveryCode : shell('<section id="branches"></section>', '/panel.mjs'),
  }));
  await page.goto('https://panel.test/');
  await page.getByText(/Original page ·/u).waitFor();
  return page;
}

test('a proven preparation rejection offers an explicit clean copy without changing the retained request silently', async t => {
  const page = await recoveryPanel(t);
  await page.getByLabel('New page name').fill('Review original data');
  await page.getByLabel('Starting data').selectOption('clean');
  await page.getByLabel('Parent changes').selectOption('open');
  assert.equal(await page.getByLabel('Starting data').inputValue(), 'state');
  assert.equal(await page.getByLabel('Starting data').isDisabled(), true);
  await page.getByLabel('Parent changes').selectOption('closed');
  await page.getByRole('button', { name: 'Fork this page' }).click();
  await page.getByRole('button', { name: 'Choose a different copy' }).waitFor();
  for (const label of ['New page name', 'Parent changes', 'Starting data', 'Notify this page’s community']) {
    assert.equal(await page.getByLabel(label).isDisabled(), true, `${label} remains locked until the explicit choice`);
  }
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('page-fork-pending')));
  assert.equal(original.starter, 'state');
  await page.getByRole('button', { name: 'Choose a different copy' }).click();
  await page.getByText('The previously allocated page remains. Choose the options for a new copy.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('page-fork-pending')), null);
  assert.equal(await page.getByLabel('New page name').isEnabled(), true);
  await page.getByLabel('New page name').fill('Clean reviewed copy');
  await page.getByLabel('Starting data').selectOption('clean');
  await page.evaluate(() => { window.reply = 'ready'; });
  await page.getByRole('button', { name: 'Fork this page' }).click();
  await page.getByRole('link', { name: 'Open your fork' }).waitFor();
  const submitted = await page.evaluate(() => window.requests);
  assert.deepEqual(submitted[0], original);
  assert.notEqual(submitted[1].requestId, original.requestId);
  assert.equal(submitted[1].starter, 'clean'); assert.equal(submitted[1].mode, 'closed');
  assert.equal(submitted[1].name, 'Clean reviewed copy');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
});

test('uncertain and restored panel requests keep their exact choices and cannot be replaced after a later preparation rejection', async t => {
  const page = await recoveryPanel(t);
  await page.getByLabel('New page name').fill('Keep this exact copy');
  await page.getByLabel('Starting data').selectOption('clean');
  await page.evaluate(() => { window.reply = 'uncertain'; });
  await page.getByRole('button', { name: 'Fork this page' }).click();
  await page.getByText('The transfer reply was lost. Retry this copy.', { exact: true }).waitFor();
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('page-fork-pending')));
  assert.equal(await page.getByRole('button', { name: 'Choose a different copy' }).isVisible(), false);
  await page.evaluate(() => {
    document.querySelector('#branches-name').value = 'Late synthetic edit';
    document.querySelector('#branches-starter').value = 'state';
    window.reply = 'rejected';
  });
  await page.getByRole('button', { name: 'Retry this copy' }).click();
  await page.getByText('Private attachments need a clean copy or application migration.', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('New page name').inputValue(), original.name);
  assert.equal(await page.getByLabel('Starting data').inputValue(), original.starter);
  assert.deepEqual(await page.evaluate(() => window.requests), [original, original]);
  assert.equal(await page.getByRole('button', { name: 'Choose a different copy' }).isVisible(), false);
  await page.reload();
  await page.getByRole('button', { name: 'Retry this copy' }).waitFor();
  assert.equal(await page.getByLabel('New page name').isDisabled(), true);
  assert.equal(await page.getByLabel('Starting data').isDisabled(), true);
  await page.getByRole('button', { name: 'Retry this copy' }).click();
  await page.getByText('Private attachments need a clean copy or application migration.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Choose a different copy' }).isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.requests), [original]);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('page-fork-pending'))), original);
});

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
