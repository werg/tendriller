// The real world a chaos run acts on: an isolated packed host, the downloaded
// first-app workspace with N notes pages, one agent program, and persistent
// Chromium profiles. Setup is done once into a "golden" directory (pages created,
// prepared and published v1, initialized by the harness owner browser, the agent
// admitted by that browser from its signed host grant, then the agent and host stopped);
// every run (and every shrink trial) starts from a fresh copy of it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { chromium } from '@playwright/test';
import { verifyFirstAppComposition } from '../../scripts/first-app-composition.mjs';
import { FIRST_APP_PROFILES } from '../../scripts/release-composition.mjs';
import { chooseSeparateAccess, createLocalDispatcher, startPackedHost, writeLocalNetworkPreload, startAgentProgram,
  fixtureBrowserOptions, FIXTURE_OWNER, serviceOrigin } from '../../scripts/first-app-fixture.mjs';
import { CONTRACT_VERSION } from '../../contract/index.mjs';
import { ownedTempDir } from '../../scripts/lib/owned-temp-dir.mjs';
import { frontWorkerSource, hostControl } from '../../scripts/harness/front-worker.mjs';
import { benchConfigRoot } from '../../scripts/bench/host.mjs';
import { startH2Front } from '../../scripts/harness/h2-front.mjs';

const execute = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
export const PAGE_SLUGS = Object.freeze(['notes', 'journal', 'diary', 'ledger']);
export const SQL_PAGE_SLUGS = Object.freeze(['inventory', 'warehouse', 'depot', 'stock']);
/** Media pages a fixture prepared with `media: true` adds beside the notes pages (the kit's `call` template). */
export const MEDIA_PAGE_SLUGS = Object.freeze(['call']);
/** Open-write pages a fixture prepared with `open: true` adds (agent-created notes pages, `--access write-anonymous`). */
export const OPEN_PAGE_SLUGS = Object.freeze(['square']);
/** Chromium flags for media runs: fake camera/microphone/screen without permission prompts. */
export const MEDIA_BROWSER_ARGS = Object.freeze(['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required']);
export const uiMarker = version => `chaos-ui-v${version}`;

/**
 * Synthetic accounts of a chaos world. `owner` is the fixture owner (every page's
 * owner account: its devices are admitted automatically). `friend` is a second person
 * the owner approves, and may later remove. `stranger` signs in but is never approved.
 */
export const ACCOUNTS = Object.freeze({
  owner: Object.freeze({ id: FIXTURE_OWNER.account, email: FIXTURE_OWNER.email, token: FIXTURE_OWNER.token }),
  friend: Object.freeze({ id: 'chaos-friend', email: 'friend@example.test', token: 'tendriller-local-chaos-friend-session' }),
  stranger: Object.freeze({ id: 'chaos-stranger', email: 'stranger@example.test', token: 'tendriller-local-chaos-stranger-session' }),
});

/** Seed the non-owner accounts (idempotent; the owner is seeded by startPackedHost). */
export async function seedAccounts(accounts, now = Date.now()) {
  const statements = [];
  for (const [name, account] of Object.entries(ACCOUNTS)) {
    if (name === 'owner') continue;
    statements.push(
      accounts.prepare("INSERT OR IGNORE INTO accounts (id, created_at, email, access_mode) VALUES (?, ?, ?, 'separate')").bind(account.id, now, account.email),
      accounts.prepare('INSERT OR IGNORE INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('github', `${account.id}-subject`, account.id, account.id, account.email, now),
      accounts.prepare('INSERT OR IGNORE INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)').bind('github', `${account.id}-subject`, account.email),
      accounts.prepare('INSERT OR REPLACE INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind(sha256(account.token), account.id, now, now + 7 * 86_400_000));
  }
  await accounts.batch(statements);
}

/**
 * The agent program's preload: the fixture's local network preload, then an optional
 * wall-clock skew (CHAOS_CLOCK_SKEW_MS) applied to Date, so its signed operations carry
 * skewed author timestamps like a device with a wrong clock.
 */
async function writeAgentPreload(path, networkPreload) {
  await writeFile(path, `import ${JSON.stringify(new URL('file://' + networkPreload).href)};
const skew = Number(process.env.CHAOS_CLOCK_SKEW_MS ?? 0);
if (Number.isFinite(skew) && skew !== 0) {
  const RealDate = globalThis.Date;
  const realNow = RealDate.now.bind(RealDate);
  function SkewedDate(...args) {
    if (!new.target) return new RealDate(realNow() + skew).toString();
    return args.length ? new RealDate(...args) : new RealDate(realNow() + skew);
  }
  SkewedDate.prototype = RealDate.prototype;
  SkewedDate.now = () => realNow() + skew;
  SkewedDate.parse = RealDate.parse;
  SkewedDate.UTC = RealDate.UTC;
  globalThis.Date = SkewedDate;
}
// Memory breakdown every 5 s (JS heap vs external/WASM linear memory), and a heap snapshot on SIGUSR2.
const memoryLog = process.env.CHAOS_AGENT_MEMORY;
if (memoryLog) {
  const { appendFileSync } = await import('node:fs');
  const sample = () => { try { const m = process.memoryUsage(); appendFileSync(memoryLog, JSON.stringify({ t: Date.now(), pid: process.pid, rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers }) + '\\n'); } catch {} };
  sample(); setInterval(sample, 5_000).unref();
  const v8 = await import('node:v8');
  process.on('SIGUSR2', () => { try { v8.writeHeapSnapshot(memoryLog.replace(/\\.jsonl$/, '') + '-' + process.pid + '-' + Date.now() + '.heapsnapshot'); } catch {} });
}
`);
  return path;
}

let dispatcherInstalled;
export function installLocalDispatcher() {
  dispatcherInstalled ??= createLocalDispatcher();
  setGlobalDispatcher(dispatcherInstalled);
  return dispatcherInstalled;
}

async function run(command, args, options = {}) {
  const result = await execute(command, args, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024, ...options });
  return result.stdout;
}

/** Prepare the golden fixture directory. Returns its description (also written to golden.json). */
// Authored-time CRDT first-app lifecycle, following scripts/test-first-app.mjs:
// events profile kit packages (sdk/kit/tools/session) extracted and verified;
// register the workspace agent; per page `new`/`init`/`deploy` (signed v1 before any
// browser key); the first authorized browser (a dedicated harness "owner" profile kept
// in the golden copy) creates each page's data (`init --browser-first`); the agent
// program is then started while those tabs stay online, the owner browser admits
// the agent from its signed host grant and wraps the page keys to it (no copied
// artifacts), every page is verified open and authoring, then it is stopped cleanly.
export async function prepareGolden({ root, firstAppArchive, directory, port, pages: pageCount = 2, profile = 'events', media: withMedia = false, open: withOpen = false, log = console.log }) {
  const profileSpec = FIRST_APP_PROFILES[profile];
  if (!profileSpec) throw Error(`Unsupported chaos profile: ${profile}`);
  const isSql = profile === 'sql';
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const proof = await jsonFile(join(root, 'dist/provenance.json'));
  const toolsProof = await jsonFile(join(root, 'dist/tools-manifest.json'));
  const archives = Object.fromEntries(['sdk', 'tools', 'engine', 'runtime'].map(name =>
    [name, join(root, 'dist', `tendriller-${name}-${version}.tgz`)]));
  for (const artifact of [...proof.artifacts, ...toolsProof.artifacts])
    assert.equal(sha256(await readFile(join(root, 'dist', artifact.file))), artifact.sha256, `Archive changed: ${artifact.file}`);
  const archive = resolve(firstAppArchive);
  // One universal kit serves both app profiles (notes over events, inventory over SQL)
  const kitProfile = JSON.parse(await run('tar', ['-xOf', archive, 'first-app-profile.json']));
  assert.equal(kitProfile.profile, 'universal', `The chaos harness needs the universal first-app kit, not ${kitProfile.profile}.`);
  assert.deepEqual({ session: kitProfile.session, packages: kitProfile.packages }, { session: profileSpec.session, packages: profileSpec.packages },
    `The ${kitProfile.profile} first-app kit must select the ${profile} profile's packages.`);
  const release = await jsonFile(join(root, 'dist/manifest.json'));
  const kitManifest = release.first_app;
  const record = release.artifacts.find(item => item.role === 'first-app' && item.file === kitManifest?.file);
  assert.ok(record, 'The release manifest must bind the first-app archive.');
  assert.equal(kitManifest.profile, 'universal'); assert.deepEqual(kitManifest.packages, profileSpec.packages);
  assert.equal(sha256(await readFile(archive)), record.sha256, 'The first-app archive must match the release manifest (rebuild artifacts).');
  const composition = JSON.parse(await run('tar', ['-xOf', archive, 'composition.json']));
  assert.deepEqual(composition.profiles?.[profile], profileSpec);

  await mkdir(directory, { recursive: true });
  const app = join(directory, 'application'), engine = join(directory, 'engine');
  const npmCache = process.env.FIRST_APP_NPM_CACHE ? resolve(process.env.FIRST_APP_NPM_CACHE) : join(directory, 'npm-cache');
  await mkdir(app); await mkdir(engine);
  // The exact selected package archives come out of the kit itself (as in test-first-app).
  const selectedPackages = join(directory, 'selected-packages'); await mkdir(selectedPackages);
  for (const role of profileSpec.packages) {
    const matches = composition.components.filter(item => item.role === role); assert.equal(matches.length, 1, `Exactly one ${role} package`);
    const item = matches[0]; assert.equal(item.file, basename(item.file));
    const extracted = await execute('tar', ['-xOf', archive, 'packages/' + item.file], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(extracted.stdout.length, item.size); assert.equal(sha256(extracted.stdout), item.sha256);
    if (archives[role]) assert.equal(sha256(await readFile(archives[role])), item.sha256, `The selected kit ${role} must match the local qualification graph`);
    const path = join(selectedPackages, item.file); await writeFile(path, extracted.stdout); archives[role] = path;
  }
  await verifyFirstAppComposition({ release, composition, coreProof: proof, toolsProof, archives, version, contract: CONTRACT_VERSION, profile });
  const kit = { archive, release, composition, record, profile };

  await run('tar', ['-xzf', archives.engine, '-C', engine]);
  log('chaos setup: start isolated packed host');
  const host = await startPackedHost(({ root, engine, directory, kit, port }));
  let agent, owner, setupFront;
  try {
    const SERVICE = host.service;
    const readiness = await (await fetch(SERVICE + '/api/readiness')).json();
    assert.equal(readiness.creation?.available, true, 'The isolated host must allow creation.');
    log('chaos setup: install the first-app kit and its exact packages');
    await run('tar', ['-xzf', archive, '-C', app]);
    for (const item of composition.components.filter(item => profileSpec.packages.includes(item.role))) {
      const path = join(app, 'packages', item.file);
      assert.equal(sha256(await readFile(path)), item.sha256, `First-app package changed: ${item.role}`);
      archives[item.role] = path;
    }
    // The kit's packages resolve their own dependencies from the registry; retry a
    // transient network failure once rather than failing the whole run in setup.
    for (let attempt = 1; ; attempt++) {
      try {
        await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', npmCache,
          archives.sdk, ...(profileSpec.packages.includes('kit') ? [archives.kit] : []), archives.tools, archives[profileSpec.session]], { cwd: app });
        break;
      } catch (error) {
        if (attempt >= 3 || !/ETIMEDOUT|ECONNRESET|EAI_AGAIN|network/i.test(String(/** @type {import('node:child_process').ExecException} */ (error).stderr ?? /** @type {Error} */ (error).message))) throw error;
        log(`chaos setup: npm install failed (${attempt}), retrying`);
      }
    }
    // Exactly what a person's `npm install` of the kit brings: no extra build tools, so page builds
    // run (and are timed) on the real path. Record which esbuild that is.
    const nativeEsbuild = existsSync(join(app, 'node_modules/esbuild/package.json'));
    log(`chaos setup: kit install brings ${nativeEsbuild ? 'native esbuild' : 'no native esbuild (page builds use esbuild-wasm)'}`);
    const sessionProof = await jsonFile(join(app, 'node_modules/@chronolog/peer-session/provenance.json'));
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = args => run(process.execPath, ['--import', preload, ...args], { cwd: app });
    const tendril = async args => JSON.parse(await node([cli, ...args]));
    const setup = async args => JSON.parse(await node([join(app, 'setup.mjs'), ...args]));

    log('chaos setup: register the workspace agent');
    await tendril(['workspace', 'init', '--service', SERVICE, '--owner', FIXTURE_OWNER.email, '--handle', 'chaos']);
    // Stage migrated global-catalog fixture templates locally for offline chaos runs.
    if (isSql) await cp(resolve(root, 'test/fixtures/templates/inventory'), join(app, 'templates/inventory'), { recursive: true });
    if (withMedia) await cp(resolve(root, 'test/fixtures/templates/call'), join(app, 'templates/call'), { recursive: true });
    const workspaceFile = await jsonFile(join(app, 'tendriller.json'));
    const pages = {};
    const templateName = isSql ? 'inventory' : 'notes';
    const slugs = (isSql ? SQL_PAGE_SLUGS : PAGE_SLUGS).slice(0, pageCount);
    for (const slug of slugs) {
      log(`chaos setup: create, prepare and publish page ${slug} v1 (${templateName}, before any browser key)`);
      const created = await setup(['new', slug, '--template', templateName, '--name', `Chaos ${slug}`, '--agent-handle', `chaos-${slug}`]);
      await setup(['init', slug, '--browser-first']);
      const prepared = await jsonFile(join(app, '.tendriller/pages', created.id, 'prepared.json'));
      // The build copies the page's index.html; mark it so v1 is an observable version.
      await markUiVersion(join(app, 'pages', slug), 1);
      const deployStarted = Date.now();
      const published = await setup(['deploy', slug]);
      log(`chaos setup: page ${slug} built and deployed in ${Date.now() - deployStarted} ms`);
      assert.match(published.treeRoot ?? '', /^cas:sha256-[a-f0-9]{64}$/, 'A deploy must name its release tree.');
      pages[slug] = { slug, id: created.id, page_url: created.page_url, nativeDeviceId: prepared.publisherKey,
        built: join('pages', slug, 'dist') };
    }
    // Open-write pages: the agent creates the page log with open reader and writer roles (a public
    // log); the owner browser takes no part. Not notes pages of the model either. Closing signed
    // history frontiers is not on the page log yet, so the page has no admission schedule.
    const open = {};
    if (withOpen) for (const slug of OPEN_PAGE_SLUGS) {
      log(`chaos setup: create, prepare and publish open-write page ${slug} v1 (${templateName}, agent-created genesis)`);
      const signer = Object.values(pages)[0].nativeDeviceId;
      const created = await setup(['new', slug, '--template', templateName, '--name', `Chaos ${slug}`, '--agent-handle', `chaos-${slug}`]);
      await setup(['init', slug, '--access', 'write-anonymous']);
      const prepared = await jsonFile(join(app, '.tendriller/pages', created.id, 'prepared.json'));
      assert.equal(prepared.publisherKey, signer, 'The open page must use the shared workspace signer.');
      await markUiVersion(join(app, 'pages', slug), 1);
      const deployStarted = Date.now();
      const published = await setup(['deploy', slug]);
      log(`chaos setup: page ${slug} built and deployed in ${Date.now() - deployStarted} ms`);
      assert.match(published.treeRoot ?? '', /^cas:sha256-[a-f0-9]{64}$/, 'A deploy must name its release tree.');
      open[slug] = { slug, id: created.id, page_url: created.page_url, nativeDeviceId: prepared.publisherKey, built: join('pages', slug, 'dist') };
    }
    // Media pages (call template): not notes pages, so the notes invariants never look at them.
    const media = {};
    if (withMedia) for (const slug of MEDIA_PAGE_SLUGS) {
      log(`chaos setup: create, prepare and publish media page ${slug} v1 (call)`);
      const created = await setup(['new', slug, '--template', 'call', '--name', `Chaos ${slug}`, '--agent-handle', `chaos-${slug}`]);
      await setup(['init', slug, '--browser-first']);
      const prepared = await jsonFile(join(app, '.tendriller/pages', created.id, 'prepared.json'));
      await markUiVersion(join(app, 'pages', slug), 1);
      const deployStarted = Date.now();
      const published = await setup(['deploy', slug]);
      log(`chaos setup: page ${slug} built and deployed in ${Date.now() - deployStarted} ms`);
      assert.match(published.treeRoot ?? '', /^cas:sha256-[a-f0-9]{64}$/, 'A deploy must name its release tree.');
      media[slug] = { slug, id: created.id, page_url: created.page_url, nativeDeviceId: prepared.publisherKey, built: join('pages', slug, 'dist'), template: 'call' };
    }
    log('chaos setup: owner browser initializes each page, then admits the agent from its signed grant');
    // Browsers reach the host over HTTP/2, as they reach Cloudflare (scripts/harness/h2-front.mjs).
    setupFront = await startH2Front({ upstreamPort: port });
    const setupOptions = fixtureBrowserOptions({ certificatePin: setupFront.certificatePin, port, frontPort: setupFront.port });
    if (withMedia) setupOptions.args = [...setupOptions.args, ...MEDIA_BROWSER_ARGS];
    const setupWorld = { browserOptions: { ...setupOptions, headless: true }, transport: 'direct', trace: false,
      profileDirectory: id => join(directory, 'profiles', id) };
    owner = await launchProfile(setupWorld, OWNER_PROFILE);
    const tabs = [];
    for (const page of Object.values(pages)) {
      const tab = await owner.newPage(); tabs.push(tab);
      const messages = [];
      tab.on('console', message => { if (messages.length < 40) messages.push(`${message.type()}: ${message.text().slice(0, 300)}`); });
      tab.on('pageerror', error => { if (messages.length < 40) messages.push(`pageerror: ${String(error?.stack ?? error).slice(0, 600)}`); });
      tab.on('requestfailed', request => { if (messages.length < 40) messages.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`); });
      try {
      await tab.goto(page.page_url, { timeout: 60_000 });
      await chooseSeparateAccess(tab);
      if (isSql) {
        await waitFor(() => tab.locator('#initialize').isEnabled(), Boolean, 180_000, `owner browser ready on ${page.slug}`);
        // The setup button lives in ⋯ → Developer tools on the inventory page.
        await tab.evaluate(() => { location.hash = '#/system/developer'; }); await tab.locator('#initialize').click(); await tab.keyboard.press('Escape');
        await waitFor(() => tab.locator('#summary').textContent(), text => /2 bins/.test(text ?? ''), 60_000, `initial SQL tables materialized on ${page.slug}`);
      } else {
        await waitFor(() => tab.locator('#submit').isEnabled(), Boolean, 180_000, `owner browser ready on ${page.slug}`);
      }
      page.ownerDeviceId = await tab.locator('#public-key').inputValue();
      } catch (error) { log(`chaos setup: owner tab diagnostics ${page.slug}: url=${tab.url()} hasRuntime=${await tab.evaluate(() => Boolean(window.tendril)).catch(e => e.message)} hasConfig=${await tab.evaluate(() => Boolean(window.__TENDRIL__)).catch(e => e.message)} shows=${await tab.evaluate(() => ['connection-status', 'submission-status', 'count', 'empty'].map(id => `${id}: ${document.getElementById(id)?.textContent?.trim().slice(0, 200) ?? '-'}`).join(' | ')).catch(e => e.message)}\n${messages.join('\n')}`); throw error; }
    }

    for (const page of Object.values(media)) {
      const tab = await owner.newPage(); tabs.push(tab);
      await tab.goto(page.page_url, { timeout: 60_000 });
      await chooseSeparateAccess(tab);
      // The call room renders its lobby once the local session is open (the browser-first owner created the page data).
      await waitFor(() => tab.getByRole('button', { name: 'Join call' }).isVisible(), Boolean, 90_000, `owner browser call lobby on ${page.slug}`);
      page.ownerDeviceId = await waitFor(() => tab.evaluate(() => window.tendril?.application?.backend?.identity?.publicKey ?? null),
        value => /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value ?? ''), 30_000, `owner device key on ${page.slug}`);
    }

    const events = [];
    agent = startAgentProgram(({ cwd: app, preload, cli, events }));
    await agent.waitFor(value => value.hub === 'connected', 'a hub connection');
    for (const page of Object.values(media)) {
      await agent.waitFor(value => value.page === page.id && value.canAuthor === true, `media page ${page.slug} agent admitted`, 90_000).catch(async error => {
        log(`chaos setup: media page ${page.slug} agent events: ${JSON.stringify(events.filter(item => item.page === page.id).slice(-8)).slice(0, 3_000)}`);
        for (const tab of tabs) log(`chaos setup: owner tab ${tab.url()}: ${(await tab.evaluate(() => document.body.innerText.slice(0, 400)).catch(e => e.message)).replace(/\s+/g, ' ')}`);
        throw error;
      });
      const self = await tendril(['--page', page.slug, 'self']);
      assert.equal(self.identity?.publicKey, page.nativeDeviceId, 'The agent page owner must use the shared workspace signer.');
    }
    for (const slug of Object.keys(pages)) {
      // The online owner tab verifies the host attestation for the granted agent, signs its admission and wraps the keys.
      await agent.waitFor(value => value.page === pages[slug].id && value.canAuthor === true, `page ${slug} agent admitted`, 90_000);
      const self = await tendril(['--page', slug, 'self']);
      assert.equal(self.identity?.publicKey, pages[slug].nativeDeviceId, 'The agent page owner must use the shared workspace signer.');
      if (isSql) {
        // Wait for the owner browser's encrypted initial SQL migration to replicate to the agent before closing the owner tab.
        await waitFor(
          () => tendril(['--page', slug, 'query', 'inventory', 'null']),
          reply => Array.isArray(reply?.value?.stock) && reply.value.stock.length >= 2,
          60_000,
          `agent received initial SQL schema on ${slug}`,
        );
      }
    }
    for (const page of Object.values(open)) {
      await agent.waitFor(value => value.page === page.id && value.state === 'running', `open page ${page.slug} running`, 90_000);
      // The setup deploy is the open page's first release: the host serves it to an
      // anonymous visitor (no account cookie) on the bare origin, who can then write.
      const visitor = await launchProfile(setupWorld, `anonymous-${page.slug}`, { account: 'anonymous' });
      try {
        const tab = visitor.pages()[0] ?? await visitor.newPage();
        await waitFor(async () => {
          if (!tab.url().startsWith(new URL('/', page.page_url).origin) || /WAITING FOR PUBLICATION/i.test(await tab.locator('body').innerText({ timeout: 2_000 }).catch(() => '')))
            await tab.goto(new URL('/', page.page_url).href, { timeout: 60_000 });
          return tab.locator('#submit').isEnabled({ timeout: 2_000 });
        }, Boolean, 120_000, `open page ${page.slug} writable by an anonymous visitor`);
      } finally { await visitor.close().catch(() => {}); }
    }
    for (const tab of tabs) await tab.close();
    await owner.close(); owner = undefined;
    const stopped = await agent.stop(); agent = undefined;
    assert.deepEqual(stopped, { code: 0, signal: null }, 'Setup agent program must exit cleanly.');
    const golden = { format: 'tendriller-chaos-golden-v2', port, service: SERVICE, version, agentId: workspaceFile.agent.id, pages,
      ...(withMedia ? { media } : {}),
      ...(withOpen ? { open } : {}),
      ownerProfile: OWNER_PROFILE, profile,
      core: { source: proof.source, dirty: proof.dirty, version },
      chronolog: { source: sessionProof.source, dirty: sessionProof.dirty },
      composition: { id: composition.id, first_app_sha256: record.sha256 }, createdAt: new Date().toISOString() };
    await writeFile(join(directory, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
    return golden;
  } finally {
    if (owner) await owner.close().catch(() => {});
    if (agent) await agent.stop().catch(() => {});
    await setupFront?.close().catch(() => {});
    await host.dispose().catch(() => {});
  }
}

/** The harness profile that created every page (its administrator); new owner-account browsers are admitted automatically by any online member. */
export const OWNER_PROFILE = 'owner';

async function waitFor(read, done, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let value;
  for (;;) {
    value = await read().catch(error => ({ error: error.message }));
    if (done(value)) return value;
    if (Date.now() >= deadline) throw Error(`Timed out waiting for ${label}: ${JSON.stringify(value)?.slice(0, 400)}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** Replace the chaos UI marker in a built page so each publication is a distinct, observable version. */
export async function markUiVersion(built, version) {
  const path = join(built, 'index.html');
  const html = (await readFile(path, 'utf8')).replace(/\n?<!-- chaos-ui-v\d+ -->\n?/g, '');
  await writeFile(path, html.replace(/<\/body>/i, `<!-- ${uiMarker(version)} -->\n</body>`));
}

/**
 * Start a run world from a golden copy. Returns an object with the host, agent
 * program control, CLI helpers, browser-profile management and log files.
 */
export async function openWorld({ golden, goldenDirectory, directory, transport = 'direct', trace = true, headless = true, rateLimit = null, log = console.log }) {
  await rm(directory, { recursive: true, force: true });
  await cp(goldenDirectory, directory, { recursive: true, verbatimSymlinks: true });
  const app = join(directory, 'application');
  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  const logs = join(directory, 'logs'); await mkdir(logs, { recursive: true });
  const engine = join(directory, 'engine');
  const repository = resolve(import.meta.dirname, '../..');
  // The shared front Worker (scripts/harness/front-worker.mjs) logs every request and
  // shapes traffic on demand; `rateLimit` raises the host's rate limits (stress runs).
  const host = await startPackedHost(({ root: rateLimit ? await benchConfigRoot({ root: repository, directory, rateLimit }) : repository,
    engine, directory, port: golden.port, seed: false, proxyScript: frontWorkerSource({ trackSockets: true }),
    // Hosted MCP actions (hosted preset) mint their own grant with the application scopes.
    oauthScopes: ['tendrils:create', 'tendrils:list', 'applications:read', 'applications:write'] }));
  await seedAccounts(host.accounts);
  const agentPreload = await writeAgentPreload(join(directory, 'agent-preload.mjs'), preload);
  const lifetime = (event, detail = {}) => log(`chaos lifetime: ${new Date().toISOString()} ${event} ${JSON.stringify(detail)}`);
  lifetime('host-start', { port: golden.port });
  const events = [];
  let agent, agentGeneration = 0;
  /** The agent program has connected to the hub and every fixture page reports running. */
  const awaitAgentReady = async program => {
    await program.waitFor(value => value.hub === 'connected', 'a hub connection', 90_000);
    for (const page of [...Object.values(golden.pages), ...Object.values(golden.media ?? {}), ...Object.values(golden.open ?? {})])
      await program.waitFor(value => value.page === page.id && value.state === 'running', `page ${page.slug} running`, 90_000);
  };
  const world = {
    golden, directory, app, preload, cli, host, events, logs,
    control: hostControl(host.service),
    /** Wall-clock skew of the agent program (applied on its next start). */
    agentSkewMs: 0,
    get agent() { return agent; },
    /** Whether the agent program process is alive (it may have crashed while the model says running). */
    get agentAlive() { return Boolean(agent && agent.child.exitCode === null && agent.child.signalCode === null); },
    unexpectedExits: [],
    /** Run the attach CLI; resolves parsed JSON or throws with stderr. */
    async tendril(args, { timeoutMs = 60_000 } = {}) {
      const result = await execute(process.execPath, ['--import', preload, cli, ...args],
        { cwd: app, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, killSignal: 'SIGKILL' });
      return JSON.parse(result.stdout);
    },
    async startAgent({ wait = true } = {}) {
      // The model can call an agent stopped while its process is still alive (a start whose readiness wait failed,
      // a kill that has not fired yet, a frozen process). Starting means "an agent program is serving"; a second
      // instance would only be refused by the single-instance fence, so adopt the live one and wait for readiness.
      if (world.agentAlive) {
        lifetime('agent-start-adopted', { generation: agent.generation, pid: agent.child.pid });
        agent.child.kill('SIGCONT');
        if (wait) await awaitAgentReady(agent);
        return agent;
      }
      const generation = ++agentGeneration;
      const out = join(logs, `agent-${generation}.stdout.log`), err = join(logs, `agent-${generation}.stderr.log`);
      agent = startAgentProgram({ cwd: app, preload: agentPreload, cli, events, maxEvents: 20_000, stderrLimit: 20_000,
        env: { CHAOS_CLOCK_SKEW_MS: String(world.agentSkewMs), CHAOS_AGENT_MEMORY: join(logs, `agent-${generation}.memory.jsonl`) },
        onLine: line => { void appendFile(out, line + '\n').catch(() => {}); } });
      agent.generation = generation;
      lifetime('agent-start', { generation, pid: agent.child.pid, skewMs: world.agentSkewMs });
      const pid = agent.child.pid;
      const program = agent;
      agent.exited.then(([code, signal]) => {
        lifetime('agent-exit', { generation, pid, code, signal, requested: Boolean(program.requestedExit) });
        // An exit the harness did not ask for (a crash) is reported by the runner as `agent-stays-up`.
        if (!program.requestedExit) world.unexpectedExits.push({ generation, pid, code, signal, at: new Date().toISOString(), stderr: program.stderr().slice(-3_000) });
      }, () => {});
      agent.child.stderr.on('data', bytes => { void appendFile(err, bytes).catch(() => {}); });
      if (wait) await awaitAgentReady(agent);
      return agent;
    },
    async killAgent(signal = 'SIGKILL') {
      if (!agent) return null;
      const current = agent; agent = undefined;
      current.requestedExit = true;
      if (current.child.exitCode !== null || current.child.signalCode !== null) return { code: current.child.exitCode, signal: current.child.signalCode };
      if (signal === 'SIGTERM') return current.stop();
      current.child.kill('SIGCONT'); current.child.kill(signal);
      const [code, exitSignal] = await current.exited;
      return { code, signal: exitSignal };
    },
    signalAgent(signal) { if (!agent) throw Error('No agent program'); agent.child.kill(signal); },
    async restartHost() { lifetime('host-restart-begin'); await host.restart(); lifetime('host-restart-ready'); },
    /** Resident memory (KiB) of the agent program, or null. */
    /** The agent program's latest memory breakdown (bytes), from its preload's 5 s samples. */
    async agentMemory() {
      if (!agent) return null;
      const text = await readFile(join(logs, `agent-${agent.generation}.memory.jsonl`), 'utf8').catch(() => '');
      const last = text.trimEnd().split('\n').at(-1);
      try { return last ? JSON.parse(last) : null; } catch { return null; }
    },
    /** Write a V8 heap snapshot of the agent program next to its logs (SIGUSR2). */
    agentHeapSnapshot() { try { if (world.agentAlive) agent.child.kill('SIGUSR2'); } catch {} },
    async agentRssKiB() {
      const pid = agent?.child.pid;
      if (!pid) return null;
      const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
      const match = /VmRSS:\s+(\d+)/.exec(status);
      return match ? Number(match[1]) : null;
    },
    browser: undefined, contexts: new Set(),
    async close() {
      // Shutting the world down is never an agent crash, whatever exits first.
      if (agent) agent.requestedExit = true;
      // Every browser context this world launched (launchProfile registers them), not only tracked profiles.
      for (const context of [...world.contexts]) await context.close().catch(() => {});
      if (agent) { agent.requestedExit = true; agent.child.kill('SIGCONT'); await agent.stop().catch(() => {}); }
      await host.dispose().catch(() => {});
      await front.close().catch(() => {});
      lifetime('host-stop');
    },
  };
  const front = await startH2Front({ upstreamPort: golden.port });
  world.front = front;
  world.browserOptions = { ...fixtureBrowserOptions({ certificatePin: front.certificatePin, port: golden.port, frontPort: front.port }), headless };
  // Media runs launch every profile with fake camera, microphone and screen capture.
  if (golden.media) world.browserOptions.args = [...world.browserOptions.args, ...MEDIA_BROWSER_ARGS];
  world.transport = transport;
  world.trace = trace;
  world.profileDirectory = id => join(directory, 'profiles', id);
  log(`chaos world: host ${serviceOrigin(golden.port)}; copy of ${goldenDirectory}`);
  return world;
}

/** Launch (or relaunch) a persistent Chromium profile with the fixture's trust, cookie and transport setup. */
export async function launchProfile(world, id, { trace = world.trace, account = 'owner' } = {}) {
  // `anonymous`: a visitor with no account (no session cookie), for open pages.
  const signedIn = account === 'anonymous' ? null : ACCOUNTS[account];
  if (!signedIn && account !== 'anonymous') throw Error(`Unknown chaos account: ${account}`);
  const userDataDir = world.profileDirectory(id);
  await mkdir(userDataDir, { recursive: true });
  // The harness owns signal handling (scripts/test-chaos.mjs closes agent, browsers and host together);
  // Playwright's own handlers would close only the browser and exit, orphaning the agent program.
  const context = await chromium.launchPersistentContext(userDataDir, { ...world.browserOptions, viewport: { width: 390, height: 844 },
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  await context.addInitScript(({ mode }) => {
    const Native = globalThis.RTCPeerConnection;
    window.__firstAppRtcPeers = [];
    globalThis.RTCPeerConnection = class extends Native {
      constructor(...args) {
        if (mode === 'relay') throw new Error('QUALIFICATION_RTC_UNAVAILABLE');
        super(...args); window.__firstAppRtcPeers.push(this);
      }
    };
    // Capture the page session installed on window.tendril.transport.install for chaos probes
    // (`log.bind` for `--preset slow`, `log.perfCounters` for `--preset unified`).
    const define = Object.defineProperty;
    Object.defineProperty = function (target, key, descriptor) {
      if (target === window && key === 'tendril' && descriptor?.value?.transport?.install) {
        Object.defineProperty = define;
        const api = descriptor.value, transport = api.transport;
        const wrapped = Object.freeze({ ...transport, install(session) { /** @type {any} */ (window).__chaosSession = session; return transport.install(session); } });
        const copy = Object.create(Object.getPrototypeOf(api), { ...Object.getOwnPropertyDescriptors(api), transport: { value: wrapped, enumerable: true } });
        descriptor = { ...descriptor, value: Object.freeze(copy) };
      }
      return /** @type {typeof target} */ (define.call(Object, target, key, descriptor));
    };
  }, { mode: world.transport });
  if (signedIn) await context.addCookies([{ name: '__Host-tendriller', value: signedIn.token,
    domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  if (world.contexts) { world.contexts.add(context); context.on('close', () => world.contexts.delete(context)); }
  if (trace) await context.tracing.start({ screenshots: true, snapshots: true, title: `chaos ${id}` }).catch(() => {});
  // A persistent context opens one blank page; reuse it as a spare.
  return context;
}

/** The run's work directory, removed however the run ends unless `keep` (see scripts/lib/owned-temp-dir.mjs). */
export function makeWorkDirectory({ keep = false } = {}) {
  // Short paths: the agent program's attach socket must fit sun_path limits.
  return ownedTempDir('tch-', { keep });
}
