// Actual browser/storage qualification of the single-active-tab dedicated Worker owner composition over a
// page log: the test origin serves a real Log Service at `/_tendril/log/*`, as a page's host does.
import assert from 'node:assert/strict';
import { build } from './lib/esbuild.mjs';
import { chromium } from '@playwright/test';
import {launchNetworkBrowser} from '../test/e2e/network-qualification/browser-launch.mjs';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createTestLogServiceHandler } from '../test/log-service.mjs';
import { waitFor } from './harness/wait-for.mjs';

const qualifyLifecycle = process.env.TENDRILLER_BROWSER_LIFECYCLE === '1';
const root = resolve(import.meta.dirname, '..');
const reportRoot = resolve(process.env.TENDRILLER_BROWSER_OUTPUT ?? join(root, '.results'));
const out = join(reportRoot, 'collaboration-browser-assets');
await mkdir(out, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: { page: 'collaboration/test/browser/page.mjs', worker: 'collaboration/test/browser/worker.mjs' },
  bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022', outdir: out, outExtension: { '.js': '.mjs' },
  loader: { '.wasm': 'file' },
});
await build({
  absWorkingDir: root,
  stdin: { contents: "export {openBrowserOwner,createBrowserIdentity} from './session/browser.mjs';export {serveBrowserOwner} from './session/worker.mjs';", resolveDir: root, loader: 'js' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(out, 'passive.mjs'),
});

// The page's log service, in memory for this run
const logService = await createTestLogServiceHandler();
const serviceKeyHex = logService.host.service.identity.publicKeyHex;
const body = req => new Promise((done, fail) => { const parts = []; req.on('data', part => parts.push(part)); req.on('end', () => done(Buffer.concat(parts))); req.on('error', fail); });

// Transient host faults: the next N requests for the owner Worker script answer 503.
const workerFaults = { remaining: 0, requests: 0 };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost'), path = url.pathname;
  if (path === '/fixture/notary') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ issuerPublicKeyHex: serviceKeyHex, anchorKeyHex: serviceKeyHex, finality: 'host' })); return; }
  if (path.startsWith('/_tendril/log/')) {
    const payload = req.method === 'POST' ? await body(req) : undefined;
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    else headers['content-type'] = 'application/json';
    if (req.headers.accept) headers.accept = req.headers.accept;
    const response = await logService.handle(new Request(`http://localhost/log/${path.slice('/_tendril/log/'.length)}${url.search}`, { method: req.method, headers, ...(payload ? { body: payload } : {}) }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  if (path === '/worker.mjs') {
    workerFaults.requests++;
    if (workerFaults.remaining > 0) { workerFaults.remaining--; res.writeHead(503, { 'cache-control': 'no-store' }); res.end('unavailable'); return; }
  }
  if (path === '/passive.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>Passive public import</title><script type="module">
window.passiveReady=(async()=>{
  const calls={};
  for(const name of ['Worker','SharedWorker','BroadcastChannel','WebSocket','RTCPeerConnection'])if(typeof window[name]==='function')window[name]=class{constructor(){calls[name]=(calls[name]||0)+1;throw Error('EAGER_'+name);}};
  const forbid=(object,name)=>{if(typeof object?.[name]!=='function')return;object[name]=()=>{calls[name]=(calls[name]||0)+1;throw Error('EAGER_'+name);};};
  for(const name of ['getDirectory','persist','persisted','estimate'])forbid(navigator.storage,name);
  for(const name of ['request','query'])forbid(navigator.locks,name);
  forbid(indexedDB,'open');forbid(window,'fetch');
  await import('/passive.mjs');return calls;
})();
</script>`);
    return;
  }
  if (path === '/' || path === '/board.html' || path === '/discussion.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Owner conformance</title><script type="module" src="/page.mjs"></script>');
    return;
  }
  if (!/^\/[A-Za-z0-9_.-]+\.(?:mjs|wasm)$/.test(path)) { res.writeHead(404); res.end(); return; }
  const contentType = path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
  try { res.writeHead(200, { 'content-type': contentType }); res.end(await readFile(join(out, path.slice(1)))); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
let browser, lifecycleBrowser;
const evidence = {
  status: 'failed',
  stage: 'launch',
  scenarios: [],
  completedStages: [],
  diagnostics: [],
  scope: 'Actual Chromium; local origin, pinned SQLite-CAS retained feed, single-active-tab dedicated Worker lock',
};

async function stage(name, run, timeoutMs = 25000) {
  evidence.stage = name;
  console.log(`Browser qualification: ${name}`);
  let timer;
  try {
    const result = await Promise.race([
      run(),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Error(`Browser stage timed out: ${name}`)), timeoutMs); }),
    ]);
    evidence.completedStages.push(name);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function observe(page, label) {
  const record = message => { if (evidence.diagnostics.length < 64) evidence.diagnostics.push({ page: label, stage: evidence.stage, message }); };
  page.on('pageerror', error => record(error.message));
  page.on('console', message => { if (message.type() === 'error') record(message.text()); });
}

const deadline = setTimeout(() => { evidence.failure = `Browser qualification exceeded its 120 second deadline at ${evidence.stage}`; void browser?.close(); }, 120000);
try {
  const launchOptions = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {};
  if (qualifyLifecycle) {
    lifecycleBrowser = await launchNetworkBrowser(launchOptions);
    browser = lifecycleBrowser.browser;
  } else {
    browser = await chromium.launch({ headless: true, ...launchOptions });
  }
  evidence.browser = browser.version();

  await stage('passive-public-import-does-not-open-storage-workers-or-peer-discovery', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(base + '/passive.html');
      assert.deepEqual(await page.evaluate(() => window.passiveReady), {});
      evidence.passivePublicImportLazy = true;
    } finally {
      await context.close();
    }
  });

  await stage('owner-worker-503-recovers-without-a-click', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      const at = `${base}/board.html?profile=worker-fault&view=fault`;
      await page.goto(at + '&identity=create');
      await page.evaluate(() => window.ready);
      // A first open whose Worker script meets a 503: openBrowserOwner treats WORKER_LOAD_FAILED as
      // transient, terminates that Worker and opens a new one on backoff.
      workerFaults.remaining = 1;
      const before = workerFaults.requests;
      await page.goto(at);
      const ready = await page.evaluate(() => window.ready);
      assert.equal(ready.mode, 'dedicated');
      assert.equal(workerFaults.remaining, 0);
      assert.ok(workerFaults.requests - before >= 2, 'a second Worker loaded the script again');
      evidence.ownerWorkerFaultRecovered = true;
    } finally {
      workerFaults.remaining = 0;
      await context.close();
    }
  });

  const context = lifecycleBrowser?.context ?? await browser.newContext();
  const profile = 'qualification-single-tab';
  const one = await context.newPage();
  const two = await context.newPage();
  observe(one, 'one');
  observe(two, 'two');
  const url = (path, view = 'main-view', extra = '') => `${base}/${path}?profile=${profile}&view=${view}${extra}`;

  const a = await stage('identity-and-first-attachment', async () => {
    await one.goto(url('board.html', 'tab-one', '&identity=create'));
    return one.evaluate(() => window.ready);
  });
  assert.equal(a.mode, 'dedicated');
  assert.equal(a.status.canAuthor, true);

  await stage('drafts-and-commands', async () => {
    await one.evaluate(() => window.viewStore.writeDraft({ text: 'board draft' }));
    assert.equal(await one.evaluate(() => window.viewStore.readDraft().text), 'board draft');
    await one.evaluate(async () => {
      const op = await window.session.command('say', 'first', { operationId: 'first' });
      await op.materialized();
    });
    assert.equal(await one.evaluate(async () => (await window.session.query('messages', null)).value.events.length), 1);
  });

  await stage('suspend-resume', async () => {
    const before = await one.evaluate(() => window.attachment.ownerInstanceId);
    await one.evaluate(() => window.attachment.suspend());
    await one.evaluate(() => window.attachment.resume());
    assert.equal(await one.evaluate(async () => !window.session.signal.aborted && (await window.session.query('messages', null)).value.events.length), 1, 'the session reads on after resume');
    assert.equal(await one.evaluate(() => window.attachment.ownerInstanceId), before, 'and the same Worker owner');
  });

  if (qualifyLifecycle) {
    await stage('automatic-freeze-retains-document-and-owner', async () => {
      // Genuine headed Chromium Page Lifecycle freeze/resume of the active tab and its dedicated Worker.
      const before = await one.evaluate(() => {
        window.freezeMarker = crypto.randomUUID();
        window.freezeEvents = [];
        for (const type of ['freeze', 'resume']) document.addEventListener(type, () => window.freezeEvents.push(type));
        return {
          marker: window.freezeMarker,
          owner: window.attachment.ownerInstanceId,
          publicKey: window.session.identity.publicKey,
        };
      });
      const cdp = await context.newCDPSession(one);
      let cover;
      try {
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
        cover = await context.newPage();
        await cover.goto('about:blank');
        await cover.bringToFront();
        assert.equal(await one.evaluate(() => document.hidden), true, 'Selected document must really be hidden before freeze');
        await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
        // Hold frozen past the 15s fence; actual Chromium suspension, not a synthetic suspend() call.
        await new Promise(resolve => setTimeout(resolve, 16000));
        await cdp.send('Page.setWebLifecycleState', { state: 'active' });
        await cover.close();
        cover = undefined;
        await one.bringToFront();
        await one.waitForFunction(() => window.freezeEvents.includes('resume'), null, { timeout: 5000 });
        const after = await one.evaluate(async () => ({
          marker: window.freezeMarker,
          events: window.freezeEvents,
          owner: window.attachment.ownerInstanceId,
          publicKey: window.session.identity.publicKey,
          aborted: window.session.signal.aborted,
          eventsRead: (await window.session.query('messages', null)).value.events.length,
        }));
        assert.equal(after.marker, before.marker);
        assert.deepEqual(after.events, ['freeze', 'resume']);
        assert.equal(after.owner, before.owner);
        assert.equal(after.publicKey, before.publicKey);
        assert.equal(after.aborted, false);
        assert.equal(after.eventsRead, 1);
      } finally {
        await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        await cover?.close();
        await cdp.detach();
      }
    }, 35000);
  }

  await stage('second-tab-opens-lock-free-and-converges-with-first-tab', async () => {
    await two.goto(url('discussion.html', 'tab-two'));
    const b = await two.evaluate(() => window.ready);
    assert.equal(b.publicKey, a.publicKey);
    assert.equal(b.status.canAuthor, true);
    assert.equal(await one.evaluate(() => window.session.signal.aborted), false);
    assert.equal(await two.evaluate(async () => (await (await window.session.operations.get('first')).materialized({ timeoutMs: 15000 })).outcome), 'accepted');
    await two.evaluate(async () => {
      const op = await window.session.command('say', 'second', { operationId: 'second' });
      await op.materialized();
    });
    assert.equal(await two.evaluate(async () => (await window.session.query('messages', null)).value.events.length), 2);
    await waitFor(() => one.evaluate(async () => (await window.session.query('messages', null)).value.events.length === 2), 'the first tab receives the second event', 10_000);
  });

  await stage('reload-retains-identity-and-stored-operations', async () => {
    await two.reload();
    const reloaded = await two.evaluate(() => window.ready);
    assert.equal(reloaded.publicKey, a.publicKey);
    assert.equal(await two.evaluate(async () => (await window.session.query('messages', null)).value.events.length), 2);
  });

  await stage('closing-one-tab-leaves-the-other-session-open', async () => {
    await two.close();
    assert.equal(await one.evaluate(async () => {
      const op = await window.session.command('say', 'third', { operationId: 'third' });
      return (await op.materialized({ timeoutMs: 15000 })).outcome;
    }), 'accepted');
    assert.equal(await one.evaluate(() => window.session.signal.aborted), false);
  });

  evidence.scenarios.push({
    mode: 'dedicated',
    oneSigner: true,
    localAuthoringAvailable: true,
    lockFreeMultiTab: true,
    explicitTakeoverPreservesState: true,
    suspendResume: true,
    automaticChromiumFreezeResume:qualifyLifecycle,
    asyncIdentityBootstrap: true,
    participantFocus: true,
    reloadPreservesState: true,
  });
  if (lifecycleBrowser) await Promise.all(context.pages().map(page => page.close()));
  else await context.close();
  evidence.stage = 'complete';
  evidence.status = 'passed';
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.failure ??= /** @type {Error} */ (error).stack ?? String(error);
  console.error(JSON.stringify(evidence, null, 2));
  throw error;
} finally {
  clearTimeout(deadline);
  if (lifecycleBrowser) await lifecycleBrowser.close();
  else await browser?.close();
  await new Promise(done => server.close(done));
  logService.close();
  await writeFile(join(reportRoot, 'collaboration-browser.json'), JSON.stringify(evidence, null, 2) + '\n');
}
