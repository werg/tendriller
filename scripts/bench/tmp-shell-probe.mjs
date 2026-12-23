// Temporary: which requests of a desktop's first visit carry chronolog-shell.wasm, before and after a terminal.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setGlobalDispatcher } from 'undici';
import { encodeCasBody, encodeCasNode, hashCasNode, putBlobDag } from '@chronolog/peer-session/kernel';
import { FIXTURE_OWNER, createLocalDispatcher, localCertificatePin, startAgentProgram } from '../first-app-fixture.mjs';
import { hostLog as createHostLog } from './host.mjs';
import { prepareWorld } from './workspace.mjs';
import { launchBrowser, newProfile } from './browser.mjs';
import { ownedTempDir } from '../lib/owned-temp-dir.mjs';
import { nixCatalogue } from '../lib/os-images.mjs';

const root = join(import.meta.dirname, '../..'), port = 8797, log = m => console.log(`[${new Date().toISOString().slice(11, 23)}] ${m}`);
const wasm = new Uint8Array(readFileSync(join(root, 'node_modules/@chronolog/wasm-os/artifacts/chronolog-shell.wasm')));
const nodes = new Map();
await putBlobDag(/** @type {any} */ ({ async put(bytes, links = []) { const hash = await hashCasNode(bytes, links); nodes.set(hash, encodeCasBody(encodeCasNode(bytes, links))); return hash; } }), wasm, 'public');
const total = [...nodes.values()].reduce((n, body) => n + body.byteLength, 0);
log(`shell wasm ${wasm.byteLength} bytes, ${nodes.size} CAS nodes, ${total} bytes as stored (compressed)`);
setGlobalDispatcher(createLocalDispatcher());
const directory = ownedTempDir('tbp-');
// The image fill runs on a loopback-only network: its download goes into the machine's cache first
await (await nixCatalogue())?.store();
const world = await prepareWorld({ root, directory, port, pages: [{ slug: 'desktop', template: 'desktop', browserFirst: false, access: 'write' }], log });
const page0 = world.pages.desktop;
const claim = await fetch(page0.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
await claim.body?.cancel();
const agent = startAgentProgram({ cwd: world.app, preload: world.preload, cli: world.cli, events: [] });
await agent.waitFor(value => value.page === page0.id && value.canAuthor === true, 'agent online', 240_000);
const { startH2Front } = await import('../harness/h2-front.mjs');
const front = await startH2Front({ upstreamPort: port });
const browser = await launchBrowser({ certificatePin: front.certificatePin ?? await localCertificatePin(port), port, frontPort: front.port, headless: true });
const profile = await newProfile(browser, { label: 'probe' });
let phase = 'open';
const rows = [];
profile.context.on('requestfinished', async request => {
  const at = phase, response = await request.response();
  const body = await response?.body().catch(() => null);
  const url = new URL(request.url()), post = request.postDataBuffer();
  const inUrl = [...nodes.keys()].filter(hash => url.href.includes(hash));
  const inBody = body ? [...nodes].filter(([, stored]) => body.indexOf(Buffer.from(stored)) >= 0).map(([hash]) => hash) : [];
  const asked = post ? [...nodes.keys()].filter(hash => post.includes(hash) || post.includes(Buffer.from(hash, 'hex'))) : [];
  rows.push({ phase: at, path: url.pathname.replace(/[a-f0-9]{64}/gu, m => m.slice(0, 8)), bytes: body?.byteLength ?? 0, encoding: response?.headers()['content-encoding'] ?? '', wire: (await request.sizes()).responseBodySize,
    worker: !!request.serviceWorker(), shell: [...new Set([...inUrl, ...inBody])], asked });
});
const page = await profile.context.newPage();
const started = Date.now();
await page.goto(page0.page_url, { waitUntil: 'commit', timeout: 120_000 });
await page.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, null, { timeout: 180_000, polling: 50 });
log(`session ready after ${Date.now() - started} ms; windows: ${await page.locator('.wm-window').count()} (${await page.locator('.wm-window[data-win-kind="terminal"]').count()} terminals)`);
await new Promise(done => setTimeout(done, 45_000));
log(`45 s later: terminals ${await page.locator('.wm-window[data-win-kind="terminal"]').count()}`);
const report = name => {
  const all = rows.filter(row => row.phase === name), shell = all.filter(row => row.shell.length);
  const got = new Set(shell.flatMap(row => row.shell));
  log(`${name}: ${all.length} requests, ${all.reduce((n, r) => n + r.wire, 0)} bytes on the wire; shell nodes received ${got.size}/${nodes.size} in ${shell.length} responses, ${shell.reduce((n, r) => n + r.wire, 0)} bytes`);
  for (const row of shell.slice(0, 40)) console.log(`  ${row.path} ${row.wire} B ${row.encoding} nodes=${row.shell.length}`);
  for (const row of all.filter(row => row.asked.length).slice(0, 10)) console.log(`  asked for shell nodes: ${row.path} ${row.asked.length}`);
  console.log('  largest: ' + [...all].sort((a, b) => b.wire - a.wire).slice(0, 8).map(r => `${r.path} ${r.wire} ${r.encoding}`).join(' | '));
};
report('open');
phase = 'terminal';
if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').click().catch(() => {});
await page.locator('#open-local-shell').click().catch(error => log(`terminal: ${error.message.split('\n')[0]}`));
await page.locator('.wm-window[data-win-kind="terminal"] .xterm').first().waitFor({ timeout: 180_000 }).catch(error => log(`terminal: ${error.message.split('\n')[0]}`));
await new Promise(done => setTimeout(done, 20_000));
report('terminal');
await browser.close(); await front.close(); await agent.stop(); await world.host.dispose();
process.exit(0);
