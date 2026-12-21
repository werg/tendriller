// Live Chromium E2E proving zero-esbuild, zero-node_modules on-sandbox Tendriller page builds:
// 1. Boots the real packed Tendriller host (startPackedHost)
// 2. Compiles a TypeScript/TSX Tendriller page (`page.tsx` + `helper.ts` + `domain.mjs` + `index.html`)
//    100% on-sandbox via `tendril-build.wasm` inside `os/commons` using `/_tendril/sdk/*` importmap
// 3. Publishes the tiny (~1.5 KB) derived `chronolog-tree/v1` release directly to the host via
//    `publishSandboxBuild` (no local esbuild, no local node_modules!)
// 4. Opens the live page in real Chromium and proves:
//    - `/_tendril/sdk/*` pre-bundled ESM modules & immutable chunks load with HTTP 200
//    - Compiled `page.mjs` executes `@tendriller/core/sandbox-build` + `./helper.mjs` cleanly
//    - Auto-generated Dedicated Web Worker `worker.mjs` loads `/_tendril/sdk/kit-page-worker.mjs`
//      and executes with zero module/runtime errors!
// Run (after npm run build:artifacts): node --test scripts/test/browser/sandbox-build-e2e.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  bytesToHex,
  createLog,
  createLogIdentity,
  generateMlKemKeyPair,
  JetRegistry,
  LogApplicationSession,
  LogService,
} from '@chronolog/peer-session';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { importWasmOsModule, resolveWasmArtifact } from '../../../tools/cli/lib/wasm-os-runtime.mjs';
const { createOs } = await importWasmOsModule('os.mjs');
import {
  buildPageOnSandbox,
  installSandboxBuilder,
  installTendrillerSdkPackage,
  publishSandboxBuild,
  SANDBOX_BUILD_PROTOCOL,
} from '../../../session/sandbox-build.mjs';
import {
  chooseSeparateAccess,
  createLocalDispatcher,
  FIXTURE_OWNER,
  fixtureBrowserOptions,
  localCertificatePin,
  startPackedHost,
} from '../../first-app-fixture.mjs';
import { creatorOptions } from '../../../contract/log-creator.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);
const PORT = Number(process.env.SANDBOX_E2E_PORT ?? 8784);
const BUILDER_WASM_PATH = resolveWasmArtifact('tendril-build.wasm');

setGlobalDispatcher(createLocalDispatcher());

test('Live Chromium E2E: zero-esbuild on-sandbox Oxc Wasm build publishes and boots against served /_tendril/sdk/*', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tendriller-sandbox-e2e-'));
  const engine = join(dir, 'engine');
  await mkdir(engine, { recursive: true });
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  await execute('tar', ['-xzf', join(root, 'dist', `tendriller-engine-${version}.tgz`), '-C', engine]);

  const host = await startPackedHost({ root, engine, directory: dir, port: PORT });
  let browser;
  try {
    // 1. Verify `/_tendril/sdk/importmap.json` is served live by the packed host
    const imRes = await fetch(`${host.service}/_tendril/sdk/importmap.json`);
    assert.equal(imRes.status, 200);
    const liveImportmap = await imRes.json();
    assert.equal(liveImportmap.imports['@tendriller/core/sandbox-build'], '/_tendril/sdk/core-sandbox-build.mjs');
    assert.equal(liveImportmap.imports['@tendriller/kit/helpers/page-worker'], '/_tendril/sdk/kit-page-worker.mjs');

    // 2. Build a TypeScript/TSX Tendriller page 100% on-sandbox via `tendril-build.wasm` (ZERO esbuild!)
    const logHost = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
    const alice = createLogIdentity();
    const genesis = await createLog(logHost, {
      ...creatorOptions(alice, 'alice'),
      domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/commons'] }],
    });
    const app = await LogApplicationSession.open({
      genesis,
      identity: alice,
      host: logHost,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: true },
      jetRegistry: new JetRegistry({ auditSampleRate: 0 }),
    });
    let built;
    try {
      await app.sync();
      const std = await seedStandardModules(app.cas);
      await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std });
      await app.sync();
      await createOs(app, { name: 'commons', domain: 'os', drive: 'vfs' });
      await installSandboxBuilder(app, { topic: 'os/commons', wasmBytes: new Uint8Array(await readFile(BUILDER_WASM_PATH)) });
      await installTendrillerSdkPackage(app, { topic: 'os/commons', baseUrl: '/_tendril/sdk' });

      built = await buildPageOnSandbox(app, {
        topic: 'os/commons',
        pageDir: '/mnt/app',
        outDir: '/mnt/dist',
        preview: true,
        minify: true,
        sourceFiles: {
          'tendril.json': JSON.stringify({
            format: 'tendriller-page/v1',
            name: 'zero-esbuild-e2e',
            entry: 'page.tsx',
            html: 'index.html',
          }),
          'index.html': '<!doctype html><html><head><title>Zero Esbuild E2E</title></head><body><main id="out">booting...</main><div id="worker-out">pending</div><script type="module" src="./page.mjs"></script></body></html>',
          'helper.ts': 'export function badge(name: string, proto: string): string { return `${name}::${proto}`; }\n',
          'page.tsx': [
            "import { SANDBOX_BUILD_PROTOCOL } from '@tendriller/core/sandbox-build';",
            "import { badge } from './helper.ts';",
            'const el = document.getElementById("out");',
            'if (el) el.textContent = badge("ZERO_ESBUILD_OK", SANDBOX_BUILD_PROTOCOL);',
            'const w = new Worker("./worker.mjs", { type: "module" });',
            'w.addEventListener("error", (ev) => {',
            '  const we = document.getElementById("worker-out");',
            '  if (we) we.textContent = "WORKER_ERR:" + (ev.message || "unknown");',
            '});',
            'w.addEventListener("message", (ev) => {',
            '  const we = document.getElementById("worker-out");',
            '  if (we && ev.data?.kind === "worker_loaded") we.textContent = "WORKER_OK:" + ev.data.hasServe;',
            '});',
          ].join('\n'),
          'worker.mjs': [
            "import { servePageWorker } from '@tendriller/kit/helpers/page-worker';",
            "import { definition } from './domain.mjs';",
            'self.postMessage({ kind: "worker_loaded", hasServe: typeof servePageWorker === "function" && definition?.id === "zero-esbuild-e2e" });',
          ].join('\n'),
          'domain.mjs': 'export const definition = { id: "zero-esbuild-e2e" };\nexport function reduce(s) { return { ok: true, state: s ?? {} }; }\n',
        },
      });
    } finally {
      await app.close();
    }

    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.protocol, SANDBOX_BUILD_PROTOCOL);
    assert.ok(built.totalBytes < 30_000, `Expected tiny user-only build (<30 KB), got ${built.totalBytes} B`);

    // Verify Dedicated Worker bare specifier was rewritten directly to `/_tendril/sdk/kit-page-worker.mjs`
    const workerAsset = built.assets.find(a => a.hash === built.files.find(f => f.path === 'worker.mjs').hash);
    const workerSrc = Buffer.from(workerAsset.bytes, 'base64').toString('utf8');
    assert.ok(workerSrc.includes('/_tendril/sdk/kit-page-worker.mjs'), `Expected rewritten worker import: ${workerSrc}`);

    // 3. Register an agent & create a real page on the packed host, then publish our on-sandbox build via `publishSandboxBuild`!
    const agentIdentity = createLogIdentity();
    const agentPubB64u = Buffer.from(agentIdentity.publicKey).toString('base64url');
    const agentWrapHex = bytesToHex(generateMlKemKeyPair().publicKey);
    const regRes = await fetch(`${host.service}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: FIXTURE_OWNER.email, handle: 'sandboxbot', publicKey: agentPubB64u, wrapKey: agentWrapHex }),
    });
    const regText = await regRes.text();
    assert.equal(regRes.status, 201, regText);
    const { token: agentToken } = JSON.parse(regText);

    const createRes = await fetch(`${host.service}/api/agent/pages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zero Esbuild E2E' }),
    });
    const createText = await createRes.text();
    assert.equal(createRes.status, 201, createText);
    const created = JSON.parse(createText);
    const pageUrl = created.page_url;
    assert.ok(pageUrl, JSON.stringify(created));

    const hostRequest = async (path, init = {}) => {
      const target = `${host.service}/api/agent/pages/${created.id}/${path.replace(/^\/+/u, '')}`;
      const res = await fetch(target, {
        method: init.method ?? 'GET',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await res.text();
      assert.ok(res.ok, `${path} failed (${res.status}): ${text}`);
      return JSON.parse(text);
    };
    const published = await publishSandboxBuild({ request: hostRequest, session: null, built, branch: 'main' });
    assert.equal(published.buildAttestation?.treeRoot?.replace(/^build:/u, 'cas:'), built.treeRoot);
    assert.match(published.treeRoot, /^cas:sha256-[0-9a-f]{64}$/u);
    assert.ok(published.uploaded >= 5);

    // 4. Open the published page in REAL Chromium (claiming as FIXTURE_OWNER) and verify BOTH main-thread ESM + Dedicated Worker execute against `/_tendril/sdk/*`!
    browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    const tab = await ctx.newPage();
    const pageErrors = [];
    const sdkHits = [];
    tab.on('pageerror', err => pageErrors.push(err.message));
    tab.on('console', msg => { if (msg.type() === 'error') pageErrors.push(msg.text()); });
    tab.on('response', res => {
      if (res.url().includes('/_tendril/sdk/')) sdkHits.push({ url: res.url(), status: res.status() });
    });

    await tab.goto(pageUrl);
    await chooseSeparateAccess(tab).catch(() => {});
    try {
      await tab.waitForFunction(() => document.getElementById('out')?.textContent?.includes('ZERO_ESBUILD_OK'), null, { timeout: 15_000 });
      await tab.waitForFunction(() => document.getElementById('worker-out')?.textContent === 'WORKER_OK:true', null, { timeout: 15_000 });
    } catch (err) {
      const diag = { url: tab.url(), title: await tab.title().catch(() => ''), body: (await tab.textContent('body').catch(() => ''))?.slice(0, 400), pageErrors, sdkHits };
      throw new Error(`${err.message}\nDIAG: ${JSON.stringify(diag)}`);
    }

    const outText = await tab.textContent('#out');
    const workerText = await tab.textContent('#worker-out');
    assert.equal(outText, `ZERO_ESBUILD_OK::${SANDBOX_BUILD_PROTOCOL}`);
    assert.equal(workerText, 'WORKER_OK:true');
    assert.deepEqual(pageErrors, []);
    assert.ok(sdkHits.some(h => h.url.includes('core-sandbox-build.mjs') && h.status === 200));
    assert.ok(sdkHits.some(h => h.url.includes('kit-page-worker.mjs') && h.status === 200));
    console.log(`# Zero-esbuild Chromium E2E PASSED: ${built.totalBytes} B user bundle, ${sdkHits.length} /_tendril/sdk/* edge hits, Worker booted cleanly!`);
  } finally {
    await browser?.close().catch(() => {});
    await host.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
