// Real multi-user Chromium E2E for the Commons template (docs/tutorial/templates/commons) on the
// packed page log host with the bundled standalone Wasm-native `os/commons` reducer (zero sibling
// checkout required!):
// - Signed-out visitor: read-only UI gating (#claim, #shared-form, #machine-form hidden; #post-button disabled)
// - Signed-in owner: claim /home/ada, save .plan, publish public & /shared files, wall post + 5s rate-limit
//   draft preservation, `try locally` ephemeral branch (`session.branch({ domain: 'os' })`) isolation,
//   publish to shared log, and reset
// - Signed-in guest writer with non-plain account ID (`acct:bob@example.test`): finger ada, claim /home/bob,
//   converge Wasm-OS shell writes across browsers, enforce /home/ada write isolation, and recognize existing
//   home across a brand-new browser context (empty localStorage) via SHA-256 principal hashing.
// The host's OS image fill (minutes on a loaded machine), the workspace and the deploy run once in
// the before hook under their own bound, never on the scenario's clock. Every step prints when it
// starts and ends, a line every 30 s while it runs, and fails by name past its bound, with the tabs',
// the agent's and the host's state, before node:test's own timeout could cancel the test silently.
// Run (after npm run build:artifacts): node --test scripts/test/browser/commons-template.test.mjs
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  chooseSeparateAccess, createLocalDispatcher, FIXTURE_OWNER, fixtureBrowserOptions, localCertificatePin, startAgentProgram, startPackedHost, writeLocalNetworkPreload,
} from '../../first-app-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.COMMONS_E2E_PORT ?? 8794);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
const sha256 = value => createHash('sha256').update(value).digest('hex');

// The fill's bound: the bench's desktop-create filled the same images into a local host in 819 s
const FILL_BOUND_MS = 1_800_000;
// Everything else the before hook does: unpacking, installing, the host, the page's setup and deploy
const SETUP_BOUND_MS = 900_000;
// The browser scenario's steps, together
const SCENARIO_MS = 600_000;
// Left after the scenario's deadline for the diagnostics and the cleanup, inside the test's timeout
const DIAGNOSTICS_MS = 60_000;

const started = Date.now();
const say = message => console.error(`[commons +${((Date.now() - started) / 1000).toFixed(1)} s] ${message}`);
let deadline = Infinity, currentStep = null;
/**
 * One named step: logged when it starts and ends, with a line every 30 s while it runs, and failed
 * with its name once `boundMs` (or what is left before the scenario's deadline) has passed.
 */
async function step(name, boundMs, run) {
  const bound = Math.max(1_000, Math.min(boundMs, deadline - Date.now()));
  const began = Date.now();
  currentStep = name;
  say(`${name}…`);
  const beat = setInterval(() => say(`… still ${name} (${Math.round((Date.now() - began) / 1000)} s of at most ${Math.round(bound / 1000)} s)`), 30_000);
  let timer;
  try {
    const value = await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`COMMONS_STEP_TIMEOUT: "${name}" did not finish within ${Math.round(bound / 1000)} s`)), bound);
    })]);
    say(`${name}: done in ${((Date.now() - began) / 1000).toFixed(1)} s`);
    return value;
  } finally {
    clearInterval(beat); clearTimeout(timer);
  }
}
/** `promise`'s value, or a line saying why there is none within `ms`: diagnostics and cleanup never hang. */
function within(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(error => `${label}: ${error?.message ?? error}`),
    new Promise(resolve => { timer = setTimeout(() => resolve(`${label}: no answer within ${ms} ms`), ms); }),
  ]).finally(() => clearTimeout(timer));
}
/** Run a command, printing each line of its output as it comes; killed and failed past `timeoutMs`. */
function streamed(label, command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const tail = [];
    const relay = stream => createInterface({ input: stream }).on('line', line => {
      tail.push(line); if (tail.length > 40) tail.shift();
      say(`${label}: ${line}`);
    });
    relay(child.stdout); relay(child.stderr);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
      reject(new Error(`${label} did not finish within ${Math.round(timeoutMs / 1000)} s; its last lines:\n${tail.join('\n')}`));
    }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`${label} exited ${code ?? signal}; its last lines:\n${tail.join('\n')}`));
    });
  });
}
/** The host's shared OS image roots and their states (`filling`, `complete`). */
async function hostImages(service) {
  const listed = await fetch(`${service}/_tendril/shared/roots`, { signal: AbortSignal.timeout(10_000) });
  if (!listed.ok) return { listing: `HTTP ${listed.status}` };
  const { images = [] } = await listed.json();
  const states = {};
  for (const root of images) {
    states[root] = (await (await fetch(`${service}/_tendril/shared/roots/${root}`, { signal: AbortSignal.timeout(10_000) })).json()).state;
  }
  return states;
}

const BOB = Object.freeze({
  // Deliberately non-plain (contains `:` and `@`) to exercise SHA-256 principal hashing in recognize().
  account: 'acct:bob@example.test',
  email: 'bob@example.test',
  token: 'tendriller-local-bob-e2e-session',
});

setGlobalDispatcher(createLocalDispatcher());

async function chronologArchives() {
  const out = {};
  for (const [role, name] of [['session', 'peer-session'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    out[role] = join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}.tgz`);
  }
  return out;
}

async function seedGuestAccount(accounts, user) {
  const now = Date.now();
  await accounts.batch([
    accounts.prepare('INSERT INTO accounts (id, created_at, email, plan) VALUES (?, ?, ?, ?)').bind(user.account, now, user.email, 'free'),
    accounts.prepare('INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind('github', `sub-${user.account}`, user.account, 'bob-guest', user.email, now),
    accounts.prepare('INSERT INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)').bind('github', `sub-${user.account}`, user.email),
    accounts.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(sha256(user.token), user.account, now, now + 86_400_000),
  ]);
}

async function world(directory) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  // Deliberately do NOT set TENDRIL_SANDBOX_ROOT — proves zero-checkout standalone wasm-os bundling!
  const env = { ...process.env };
  delete env.TENDRIL_SANDBOX_ROOT;
  const RUN_MS = 300_000;
  const run = async (command, args) => (await execute(command, args, { cwd: app, env, timeout: RUN_MS, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await step('unpack the engine', RUN_MS, () => run('tar', ['-xzf', archive('engine'), '-C', engine]));
  const host = await step('start the packed host', 120_000, () => startPackedHost({ root, engine, directory, port: PORT }));
  try {
    await seedGuestAccount(host.accounts, BOB);
    await step('download and unpack the starter workspace', RUN_MS, async () => {
      const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(source.status, 200);
      await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
      await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    });
    // Copy the live commons template from this repository checkout into the unpacked workspace.
    await cp(join(root, 'docs/tutorial/templates/commons'), join(app, 'templates/commons'), { recursive: true });
    const setupText = await readFile(join(app, 'setup.mjs'), 'utf8');
    await writeFile(join(app, 'setup.mjs'), setupText.replace('console.error(`${error.code??error.name}: ${error.message}`)', 'console.error(error?.stack ?? error)'));
    const pack = async name => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]));
      return join(directory, result[0].filename);
    };
    await step('install the public archives', 2 * RUN_MS, async () => {
      const chronolog = await chronologArchives();
      await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
        archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
        await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    });
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
    // As a deploy does: the host gets the release's OS images from this checkout before the page,
    // which names the host's copy (the workspace, like a user's, has no image package;
    // docs/design/SHARED_OS_IMAGE.md). Once, here: nothing else in this file fills.
    await step('fill the host\'s OS images', FILL_BOUND_MS + 30_000, () => streamed('fill', process.execPath,
      ['--import', preload, join(root, 'scripts/fill-shared-images.mjs'), host.service], { cwd: root, env, timeoutMs: FILL_BOUND_MS }));
    // A root still filling would make the setup wait for it (shared-os-image.mjs) past RUN_MS
    const images = await step('check the host holds its OS images whole', 30_000, () => hostImages(host.service));
    say(`host OS images: ${JSON.stringify(images)}`);
    assert.ok(Object.keys(images).length > 0 && Object.values(images).every(state => state === 'complete'),
      `The host holds every OS image its release admits after the fill: ${JSON.stringify(images)}`);
    await step('workspace init', RUN_MS, () => node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'commons-pilot']));
    const page = await step('create the commons page', RUN_MS, () => node([join(app, 'setup.mjs'), 'new', 'commons', '--template', 'commons', '--name', 'Town Square', '--icon', '🏡']));
    await step('init the page (access write)', RUN_MS, () => node([join(app, 'setup.mjs'), 'init', 'commons', '--access', 'write']));
    await step('deploy the page', RUN_MS, () => node([join(app, 'setup.mjs'), 'deploy', 'commons']));
    const record = await jsonFile(join(app, '.tendriller/pages', page.id, 'page.json'));
    const publicUrl = new URL('/', record.page_url).href;
    return { host, app, preload, cli, node, pageUrl: record.page_url, publicUrl, pageId: page.id };
  } catch (error) {
    await within(host.dispose(), 30_000, 'host dispose');
    throw error;
  }
}

const debugState = tab => tab.evaluate(() => ({
  status: document.getElementById('status')?.textContent ?? '',
  note: document.getElementById('note')?.textContent ?? '',
  machineState: document.getElementById('machine-state')?.textContent ?? '',
  claimHidden: document.getElementById('claim')?.hidden ?? null,
  homeHidden: document.getElementById('home')?.hidden ?? null,
  sharedFormHidden: document.getElementById('shared-form')?.hidden ?? null,
  machineFormHidden: document.getElementById('machine-form')?.hidden ?? null,
  postDisabled: document.getElementById('post-button')?.disabled ?? null,
  people: [...document.querySelectorAll('#people .person')].map(el => el.textContent.trim()),
  wall: [...document.querySelectorAll('#wall li')].map(el => el.textContent.trim()),
  shared: [...document.querySelectorAll('#shared li')].map(el => el.textContent.trim()),
  myFiles: [...document.querySelectorAll('#my-files li')].map(el => el.textContent.trim()),
  transcript: [...document.querySelectorAll('#transcript .entry')].map(el => el.textContent.trim().slice(0, 160)),
}));

function attachDiagnostics(context, label, logs) {
  context.on('weberror', error => logs.push(`[${label}] weberror: ${error.error()?.stack ?? error.error()}`));
  context.on('console', msg => { if (['error', 'warning'].includes(msg.type())) logs.push(`[${label}] ${msg.type()}: ${msg.text()}`); });
  context.on('response', async res => {
    if (res.status() >= 400) {
      const body = await res.text().catch(() => '');
      logs.push(`[${label}] http ${res.status()}: ${res.url()} -> ${body.slice(0, 300)}`);
    }
  });
}

const directory = await mkdtemp(join(tmpdir(), 'tcommons-'));
let w;
before(async () => { w = await world(directory); }, { timeout: FILL_BOUND_MS + SETUP_BOUND_MS });
after(async () => {
  if (w) await within(w.host.dispose(), 30_000, 'host dispose');
  if (directory.startsWith(join(tmpdir(), 'tcommons-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
}, { timeout: 90_000 });

test('Commons multi-user E2E: signed-out gating, owner home/wall/local-branch, guest writer convergence & SHA-256 principal recognition', {
  timeout: SCENARIO_MS + DIAGNOSTICS_MS,
}, async () => {
  deadline = Date.now() + SCENARIO_MS;
  let browser, agent, anonTab, ownerTab, bobTab;
  const contexts = [];
  const logs = [];
  const events = [];
  const signIn = async (tab, label) => {
    await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
    await tab.locator('#status a', { hasText: 'Sign in' }).click();
    if (label !== 'bob-2nd') await chooseSeparateAccess(tab);
  };
  const openContext = async (label, cookie) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    attachDiagnostics(context, label, logs);
    if (cookie) await context.addCookies([{ name: '__Host-tendriller', value: cookie, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    return context.newPage();
  };
  try {
    await step('the agent comes online', 130_000, async () => {
      agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
      await agent.waitFor(value => value.page === w.pageId && value.canAuthor === true, 'agent online for commons', 120_000);
    });
    browser = await step('launch Chromium', 120_000, async () => chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT })));

    // 1. Signed-out visitor: read-only UI gating (cannot see claim, shared-form, or machine-form).
    await step('a signed-out visitor sees the page read-only', 160_000, async () => {
      anonTab = await openContext('anon');
      await anonTab.goto(w.publicUrl);
      await anonTab.waitForFunction(() => /Sign in/u.test(document.getElementById('status')?.textContent ?? ''), null, { timeout: 90_000 });
      await anonTab.waitForFunction(() => /command/u.test(document.getElementById('machine-state')?.textContent ?? ''), null, { timeout: 60_000 });
      const anonState = await debugState(anonTab);
      assert.equal(anonState.claimHidden, true, 'signed-out visitor must not see #claim');
      assert.equal(anonState.sharedFormHidden, true, 'signed-out visitor must not see #shared-form');
      assert.equal(anonState.machineFormHidden, true, 'signed-out visitor must not see #machine-form');
      assert.equal(anonState.postDisabled, true, 'signed-out visitor must have #post-button disabled');
    });

    // 2. Signed-in Owner (`e2e-owner`): claim /home/ada, save .plan, publish public & /shared files,
    //    test wall post + 5s rate-limit draft preservation, and exercise `try locally` branch.
    await step('the owner signs in', 160_000, async () => {
      ownerTab = await openContext('owner', FIXTURE_OWNER.token);
      await ownerTab.goto(w.pageUrl);
      await signIn(ownerTab, 'owner');
      await ownerTab.waitForFunction(() => document.getElementById('claim')?.hidden === false && /command/u.test(document.getElementById('machine-state')?.textContent ?? ''), null, { timeout: 90_000 });
    });

    await step('the owner claims /home/ada, saves .plan and publishes files', 160_000, async () => {
      await ownerTab.locator('#claim-name').fill('ada');
      await ownerTab.locator('#claim-button').click();
      await ownerTab.waitForFunction(() => document.getElementById('home')?.hidden === false && /You are ada\./u.test(document.getElementById('status')?.textContent ?? ''), null, { timeout: 60_000 });

      await ownerTab.locator('#plan').fill('Building a shared commons.');
      await ownerTab.locator('#plan-form button').click();
      await ownerTab.waitForFunction(() => document.getElementById('plan-note')?.textContent === 'Saved.', null, { timeout: 30_000 });

      await ownerTab.locator('#file-name').fill('hello.txt');
      await ownerTab.locator('#file-text').fill('Hello from Ada!');
      await ownerTab.locator('#file-form button').click();
      await ownerTab.locator('#my-files li', { hasText: 'hello.txt' }).waitFor({ timeout: 30_000 });

      await ownerTab.locator('#shared-name').fill('welcome.txt');
      await ownerTab.locator('#shared-text').fill('Welcome everyone!');
      await ownerTab.locator('#shared-form button').click();
      await ownerTab.locator('#shared li', { hasText: 'welcome.txt' }).waitFor({ timeout: 30_000 });
    });

    await step('a wall post, and a second one too fast keeps its draft', 90_000, async () => {
      // Wall post + immediate rate-limit check: rejected second post MUST keep its draft in #post-text!
      await ownerTab.locator('#post-text').fill('First wall message');
      await ownerTab.locator('#post-button').click();
      await ownerTab.locator('#wall li', { hasText: 'First wall message' }).waitFor({ timeout: 30_000 });
      // The wall can render the post (a change notice) just before the command's own outcome clears the draft
      await ownerTab.waitForFunction(() => document.getElementById('post-text')?.value === '', null, { timeout: 15_000 });

      await ownerTab.locator('#post-text').fill('Too fast draft kept');
      await ownerTab.locator('#post-button').click();
      await ownerTab.waitForFunction(() => /one post every 5 seconds/u.test(document.getElementById('note')?.textContent ?? ''), null, { timeout: 30_000 });
      assert.equal(await ownerTab.locator('#post-text').inputValue(), 'Too fast draft kept', 'rejected wall post must preserve the user draft');
    });

    await step('try locally: isolated until Publish, and Reset discards', 300_000, async () => {
      // `try locally` ephemeral branch (`session.branch({ domain: 'os' })`): isolated until Publish, and Reset discards!
      await ownerTab.locator('#machine-mode button', { hasText: 'try locally' }).click();
      await ownerTab.locator('#machine-cmd').fill('echo local-branch-ok && printf "from-local" > /mnt/home/ada/public/local.txt');
      await ownerTab.locator('#machine-run').click();
      await ownerTab.locator('#transcript .entry', { hasText: 'local-branch-ok' }).waitFor({ timeout: 60_000 });
      await ownerTab.locator('#machine-mode button', { hasText: 'Publish (1)' }).waitFor({ timeout: 30_000 });
      assert.equal(await ownerTab.locator('#my-files li', { hasText: 'local.txt' }).count(), 0, 'unpublished local branch write must not leak into shared drive');

      await ownerTab.locator('#machine-mode button', { hasText: 'Publish (1)' }).click();
      await ownerTab.locator('#my-files li', { hasText: 'local.txt' }).waitFor({ timeout: 60_000 });
      await ownerTab.waitForFunction(() => /0 unpublished local commands/u.test(document.getElementById('machine-state')?.textContent ?? ''), null, { timeout: 30_000 });

      // Local Reset path: run a throwaway local command, verify pending(1), reset, verify gone.
      await ownerTab.locator('#machine-cmd').fill('echo discard-local-only');
      await ownerTab.locator('#machine-run').click();
      await ownerTab.locator('#transcript .entry', { hasText: 'discard-local-only' }).waitFor({ timeout: 60_000 });
      await ownerTab.locator('#machine-mode button', { hasText: 'Reset' }).click();
      await ownerTab.waitForFunction(() => /0 unpublished local commands/u.test(document.getElementById('machine-state')?.textContent ?? ''), null, { timeout: 30_000 });
      assert.equal(await ownerTab.locator('#transcript .entry', { hasText: 'discard-local-only' }).count(), 0);
    });

    // In-browser self-hosting flow: scaffold a TypeScript app on /mnt, compile it inside the
    // browser's own `os/commons` Wasm OS via `/pkg/tendril-build` (Oxc Wasm), and verify the
    // freshly compiled bundle boots live in-browser against served `/_tendril/sdk/*`!
    await step('scaffold, build in the browser and preview an app', 280_000, async () => {
      await ownerTab.locator('#builder-panel').waitFor({ state: 'visible', timeout: 30_000 });
      await ownerTab.locator('#scaffold-app').click();
      await ownerTab.waitForFunction(() => /starter written/u.test(document.getElementById('build-status')?.textContent ?? ''), null, { timeout: 60_000 });
      await ownerTab.locator('#build-app').click();
      await ownerTab.waitForFunction(() => /treeRoot:\s*cas:sha256-[a-f0-9]{64}/u.test(document.getElementById('build-output')?.textContent ?? ''), null, { timeout: 60_000 });
      await ownerTab.locator('#build-preview-frame').waitFor({ state: 'visible', timeout: 30_000 });
      const previewFrame = ownerTab.frameLocator('#build-preview-frame');
      await previewFrame.locator('#app-title', { hasText: 'Built in-browser by ada (Oxc Wasm)' }).waitFor({ timeout: 60_000 });
      await previewFrame.locator('#app-meta', { hasText: 'liveView=function' }).waitFor({ timeout: 30_000 });
      // TENDRIL_SCREENSHOTS=<dir> saves how the owner's page looks, for design review.
      if (process.env.TENDRIL_SCREENSHOTS) await ownerTab.screenshot({ path: `${process.env.TENDRIL_SCREENSHOTS}/commons-owner.png`, fullPage: true });
    });

    // 3. Signed-in Guest Visitor (`acct:bob@example.test`, non-plain account ID):
    //    finger ada, claim /home/bob, run real Wasm-OS command writing /shared/bob.txt, verify convergence
    //    to Ada's tab, and verify refusal when trying to write into /home/ada.
    await step('a guest signs in and sees ada\'s home, wall and shared files', 330_000, async () => {
      bobTab = await openContext('bob', BOB.token);
      await bobTab.goto(w.publicUrl);
      await signIn(bobTab, 'bob');
      await bobTab.waitForFunction(() => document.getElementById('claim')?.hidden === false, null, { timeout: 90_000 });
      await bobTab.locator('#people .person', { hasText: 'ada' }).waitFor({ timeout: 60_000 });
      await bobTab.locator('#wall li', { hasText: 'First wall message' }).waitFor({ timeout: 60_000 });
      await bobTab.locator('#shared li', { hasText: 'welcome.txt' }).waitFor({ timeout: 60_000 });

      // Finger ada and verify .plan + published public files (including the published local branch file!).
      await bobTab.locator('#people .person', { hasText: 'ada' }).click();
      await bobTab.waitForFunction(() => document.getElementById('finger')?.hidden === false && /Building a shared commons\./u.test(document.getElementById('finger-plan')?.textContent ?? ''), null, { timeout: 30_000 });
      await bobTab.locator('#finger-files li', { hasText: 'hello.txt' }).waitFor({ timeout: 15_000 });
      await bobTab.locator('#finger-files li', { hasText: 'local.txt' }).waitFor({ timeout: 15_000 });
    });

    await step('the guest claims /home/bob, and its shell write reaches every tab', 300_000, async () => {
      // Claim /home/bob as a guest writer.
      await bobTab.locator('#claim-name').fill('bob');
      await bobTab.locator('#claim-button').click();
      await bobTab.waitForFunction(() => document.getElementById('home')?.hidden === false && /You are bob\./u.test(document.getElementById('status')?.textContent ?? ''), null, { timeout: 60_000 });

      // Run a real Wasm-OS command on the shared commons machine that writes /mnt/shared/bob.txt.
      await bobTab.locator('#machine-cmd').fill('printf "bob-was-here" > /mnt/shared/bob.txt && cat /mnt/shared/bob.txt');
      await bobTab.locator('#machine-run').click();
      await bobTab.locator('#transcript .entry', { hasText: 'bob-was-here' }).waitFor({ timeout: 60_000 });
      await bobTab.locator('#shared li', { hasText: 'bob.txt' }).waitFor({ timeout: 30_000 });
      // Converges live to Ada's tab AND anonymous visitor's tab!
      await ownerTab.locator('#shared li', { hasText: 'bob.txt' }).waitFor({ timeout: 60_000 });
      await anonTab.locator('#shared li', { hasText: 'bob.txt' }).waitFor({ timeout: 60_000 });
    });

    await step('the guest cannot write into ada\'s home', 100_000, async () => {
      // Isolation check: Bob attempts to tamper with Ada's home via the shared Wasm OS -> must be refused!
      await bobTab.locator('#machine-cmd').fill('printf "tampered" > /mnt/home/ada/public/hello.txt');
      await bobTab.locator('#machine-run').click();
      await bobTab.locator('#transcript .entry pre.err', { hasText: /someone else's home/u }).waitFor({ timeout: 60_000 });
      // Verify Ada's hello.txt content is unchanged.
      await ownerTab.locator('#my-files a', { hasText: 'hello.txt' }).click();
      await ownerTab.waitForFunction(() => /Hello from Ada!/u.test(document.getElementById('finger-plan')?.textContent ?? ''), null, { timeout: 30_000 });
    });

    // 4. Fresh 3rd browser context for Bob (empty localStorage & IndexedDB):
    //    `recognize()` must SHA-256-hash `acct:bob@example.test` to match `os/commons` account principal
    //    and recognize `/home/bob` automatically without showing #claim!
    await step('a new browser of the guest recognizes /home/bob', 160_000, async () => {
      const bobSecondTab = await openContext('bob-2nd', BOB.token);
      await bobSecondTab.goto(w.publicUrl);
      await signIn(bobSecondTab, 'bob-2nd');
      await bobSecondTab.waitForFunction(
        () => document.getElementById('home')?.hidden === false
          && document.getElementById('claim')?.hidden === true
          && /You are bob\./u.test(document.getElementById('status')?.textContent ?? ''),
        null,
        { timeout: 90_000 },
      );
    });
  } catch (error) {
    // What needs no page first: a tab busy in a long task cannot hold the rest back
    console.error(`Failed at step "${currentStep}": ${error?.message ?? error}`);
    console.error('browser logs:', logs.slice(-60).join('\n'));
    console.error('agent events:', events.slice(-30).map(e => JSON.stringify(e)).join('\n'));
    if (agent?.stderr?.()) console.error('agent stderr:', agent.stderr());
    console.error('host OS images:', JSON.stringify(await within(hostImages(w.host.service), 15_000, 'host OS images')));
    for (const [i, ctx] of contexts.entries()) {
      for (const tab of ctx.pages()) {
        console.error(`tab[${i}] ${tab.url()}:`, JSON.stringify(await within(debugState(tab), 5_000, 'page state'), null, 1));
      }
    }
    throw error;
  } finally {
    await within(Promise.all(contexts.map(c => c.close().catch(() => {}))), 10_000, 'contexts close');
    await within(agent?.stop(), 25_000, 'agent stop');
    await within(browser?.close(), 15_000, 'browser close');
  }
});
