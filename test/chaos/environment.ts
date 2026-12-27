// The real world a chaos run acts on: an isolated packed host, the downloaded
// first-app workspace with N notes pages, one agent program, and persistent
// Chromium profiles. Setup is done once into a "golden" directory; every run
// (and every shrink trial) starts from a fresh copy of it.
import assert from 'node:assert/strict';
import { execFile, type ExecException, type ExecFileOptions } from 'node:child_process';
import { createHash, type BinaryLike } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import type { ChaosAccount, AccountsDatabase, ChaosAgentProcess, ChaosWorld } from './types.ts';
import { verifyFirstAppComposition } from '../../scripts/first-app-composition.ts';
import { FIRST_APP_PROFILES } from '../../scripts/release-composition.ts';
import {
  chooseSeparateAccess, createLocalDispatcher, startPackedHost, writeLocalNetworkPreload, startAgentProgram,
  fixtureBrowserOptions, FIXTURE_OWNER, serviceOrigin,
} from '../../scripts/first-app-fixture.ts';
import { CONTRACT_VERSION } from '../../contract/index.ts';
import { ownedTempDir } from '../../scripts/lib/owned-temp-dir.ts';
import { frontWorkerSource, hostControl } from '../../scripts/harness/front-worker.ts';
import { benchConfigRoot } from '../../scripts/bench/host.ts';
import { startH2Front } from '../../scripts/harness/h2-front.ts';

const execute = promisify(execFile);
const sha256 = (bytes: BinaryLike): string => createHash('sha256').update(bytes).digest('hex');
const jsonFile = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
export const PAGE_SLUGS = Object.freeze(['notes', 'journal', 'diary', 'ledger']);
export const SQL_PAGE_SLUGS = Object.freeze(['inventory', 'warehouse', 'depot', 'stock']);
/** Media pages a fixture prepared with `media: true` adds beside the notes pages (the kit's `call` template). */
export const MEDIA_PAGE_SLUGS = Object.freeze(['call']);
/** Open-write pages a fixture prepared with `open: true` adds (agent-created notes pages, `--access write-anonymous`). */
export const OPEN_PAGE_SLUGS = Object.freeze(['square']);
/** Chromium flags for media runs: fake camera/microphone/screen without permission prompts. */
export const MEDIA_BROWSER_ARGS = Object.freeze([
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required',
]);
export const uiMarker = (version: number | string): string => `chaos-ui-v${version}`;

export const ACCOUNTS = Object.freeze({
  owner: Object.freeze({ id: FIXTURE_OWNER.account, email: FIXTURE_OWNER.email, token: FIXTURE_OWNER.token }),
  friend: Object.freeze({ id: 'chaos-friend', email: 'friend@example.test', token: 'tendriller-local-chaos-friend-session' }),
  stranger: Object.freeze({ id: 'chaos-stranger', email: 'stranger@example.test', token: 'tendriller-local-chaos-stranger-session' }),
});

/** Seed the non-owner accounts (idempotent; the owner is seeded by startPackedHost). */
export async function seedAccounts(accounts: AccountsDatabase, now = Date.now()): Promise<void> {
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

async function writeAgentPreload(path: string, networkPreload: string): Promise<string> {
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

let dispatcherInstalled: ReturnType<typeof createLocalDispatcher> | undefined;
export function installLocalDispatcher() {
  dispatcherInstalled ??= createLocalDispatcher();
  setGlobalDispatcher(dispatcherInstalled);
  return dispatcherInstalled;
}

async function run(command: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  const result = await execute(command, args, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...options });
  return String(result.stdout);
}

export interface GoldenPage {
  slug: string;
  id: string;
  page_url: string;
  nativeDeviceId: string;
  ownerDeviceId?: string;
  built: string;
  template?: string;
}

export interface GoldenDescriptor {
  format: string;
  port: number;
  service: string;
  version: string;
  agentId: string;
  pages: Record<string, GoldenPage>;
  media?: Record<string, GoldenPage>;
  open?: Record<string, GoldenPage>;
  ownerProfile: string;
  profile: string;
  core: { source: unknown; dirty: unknown; version: string };
  chronolog: { source: unknown; dirty: unknown };
  composition: { id: unknown; first_app_sha256: unknown };
  createdAt: string;
}

export async function prepareGolden({
  root,
  firstAppArchive,
  directory,
  port,
  pages: pageCount = 2,
  profile = 'events',
  media: withMedia = false,
  open: withOpen = false,
  log = console.log,
}: {
  root: string;
  firstAppArchive: string;
  directory: string;
  port: number;
  pages?: number;
  profile?: string;
  media?: boolean;
  open?: boolean;
  log?: (line: string) => void;
}): Promise<GoldenDescriptor> {
  const profileSpec = (FIRST_APP_PROFILES as Readonly<Record<string, { packages: readonly string[]; session: string; [key: string]: unknown }>>)[profile];
  if (!profileSpec) throw Error(`Unsupported chaos profile: ${profile}`);
  const isSql = profile === 'sql';
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const proof = await jsonFile(join(root, 'dist/provenance.json'));
  const toolsProof = await jsonFile(join(root, 'dist/tools-manifest.json'));
  const archives: Record<string, string> = Object.fromEntries(['sdk', 'tools', 'engine', 'runtime'].map(name =>
    [name, join(root, 'dist', `tendriller-${name}-${version}.tgz`)]));
  for (const artifact of [...proof.artifacts, ...toolsProof.artifacts])
    assert.equal(sha256(await readFile(join(root, 'dist', artifact.file))), artifact.sha256, `Archive changed: ${artifact.file}`);
  const archive = resolve(firstAppArchive);
  const kitProfile = JSON.parse(await run('tar', ['-xOf', archive, 'first-app-profile.json']));
  assert.equal(kitProfile.profile, 'universal', `The chaos harness needs the universal first-app kit, not ${kitProfile.profile}.`);
  assert.deepEqual({ session: kitProfile.session, packages: kitProfile.packages }, { session: profileSpec.session, packages: profileSpec.packages },
    `The ${kitProfile.profile} first-app kit must select the ${profile} profile's packages.`);
  const release = await jsonFile(join(root, 'dist/manifest.json'));
  const kitManifest = release.first_app;
  const record = release.artifacts.find((item: { role: string; file: string; sha256: string }) => item.role === 'first-app' && item.file === kitManifest?.file);
  assert.ok(record, 'The release manifest must bind the first-app archive.');
  assert.equal(kitManifest.profile, 'universal'); assert.deepEqual(kitManifest.packages, profileSpec.packages);
  assert.equal(sha256(await readFile(archive)), record.sha256, 'The first-app archive must match the release manifest (rebuild artifacts).');
  const composition = JSON.parse(await run('tar', ['-xOf', archive, 'composition.json']));
  assert.deepEqual(composition.profiles?.[profile], profileSpec);

  await mkdir(directory, { recursive: true });
  const app = join(directory, 'application'), engine = join(directory, 'engine');
  const npmCache = process.env.FIRST_APP_NPM_CACHE ? resolve(process.env.FIRST_APP_NPM_CACHE) : join(directory, 'npm-cache');
  await mkdir(app); await mkdir(engine);
  const selectedPackages = join(directory, 'selected-packages'); await mkdir(selectedPackages);
  for (const role of profileSpec.packages) {
    const matches = composition.components.filter((item: { role: string }) => item.role === role); assert.equal(matches.length, 1, `Exactly one ${role} package`);
    const item = matches[0]; assert.equal(item.file, basename(item.file));
    const extracted = await execute('tar', ['-xOf', archive, 'packages/' + item.file], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(extracted.stdout.length, item.size); assert.equal(sha256(extracted.stdout), item.sha256);
    if (archives[role]) assert.equal(sha256(await readFile(archives[role])), item.sha256, `The selected kit ${role} must match the local qualification graph`);
    const path = join(selectedPackages, item.file); await writeFile(path, extracted.stdout); archives[role] = path;
  }
  await verifyFirstAppComposition({ release, composition, coreProof: proof, toolsProof, archives, version, contract: String(CONTRACT_VERSION), profile });
  const kit = { archive, release, composition, record, profile };

  await run('tar', ['-xzf', archives.engine, '-C', engine]);
  log('chaos setup: start isolated packed host');
  const host = await startPackedHost({ root, engine, directory, kit, port });
  let agent: ChaosAgentProcess | undefined;
  let owner: BrowserContext | undefined;
  let setupFront: Awaited<ReturnType<typeof startH2Front>> | undefined;
  try {
    const SERVICE = host.service;
    const readiness = await (await fetch(SERVICE + '/api/readiness')).json() as { creation?: { available?: boolean } };
    assert.equal(readiness.creation?.available, true, 'The isolated host must allow creation.');
    log('chaos setup: install the first-app kit and its exact packages');
    await run('tar', ['-xzf', archive, '-C', app]);
    for (const item of composition.components.filter((c: { role: string }) => profileSpec.packages.includes(c.role))) {
      const path = join(app, 'packages', item.file);
      assert.equal(sha256(await readFile(path)), item.sha256, `First-app package changed: ${item.role}`);
      archives[item.role] = path;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', npmCache,
          archives.sdk, ...(profileSpec.packages.includes('kit') ? [archives.kit] : []), archives.tools, archives[profileSpec.session]], { cwd: app });
        break;
      } catch (error) {
        if (attempt >= 3 || !/ETIMEDOUT|ECONNRESET|EAI_AGAIN|network/i.test(String((error as ExecException).stderr ?? (error as Error).message))) throw error;
        log(`chaos setup: npm install failed (${attempt}), retrying`);
      }
    }
    const nativeEsbuild = existsSync(join(app, 'node_modules/esbuild/package.json'));
    log(`chaos setup: kit install brings ${nativeEsbuild ? 'native esbuild' : 'no native esbuild (page builds use esbuild-wasm)'}`);
    const sessionProof = await jsonFile(join(app, 'node_modules/@chronolog/peer-session/provenance.json'));
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = (args: string[]) => run(process.execPath, ['--import', preload, ...args], { cwd: app });
    const tendril = async (args: string[]) => JSON.parse(await node([cli, ...args]));
    const setup = async (args: string[]) => JSON.parse(await node([join(app, 'setup.mjs'), ...args]));

    log('chaos setup: register the workspace agent');
    await tendril(['workspace', 'init', '--service', SERVICE, '--owner', FIXTURE_OWNER.email, '--handle', 'chaos']);
    if (isSql) await cp(resolve(root, 'test/fixtures/templates/inventory'), join(app, 'templates/inventory'), { recursive: true });
    if (withMedia) await cp(resolve(root, 'test/fixtures/templates/call'), join(app, 'templates/call'), { recursive: true });
    const workspaceFile = await jsonFile(join(app, 'tendriller.json'));
    const pages: Record<string, GoldenPage> = {};
    const templateName = isSql ? 'inventory' : 'notes';
    const slugs = (isSql ? SQL_PAGE_SLUGS : PAGE_SLUGS).slice(0, pageCount);
    for (const slug of slugs) {
      log(`chaos setup: create, prepare and publish page ${slug} v1 (${templateName}, before any browser key)`);
      const created = await setup(['new', slug, '--template', templateName, '--name', `Chaos ${slug}`, '--agent-handle', `chaos-${slug}`]);
      await setup(['init', slug, '--browser-first']);
      const prepared = await jsonFile(join(app, '.tendriller/pages', created.id, 'prepared.json'));
      await markUiVersion(join(app, 'pages', slug), 1);
      const deployStarted = Date.now();
      const published = await setup(['deploy', slug]);
      log(`chaos setup: page ${slug} built and deployed in ${Date.now() - deployStarted} ms`);
      assert.match(published.treeRoot ?? '', /^cas:sha256-[a-f0-9]{64}$/, 'A deploy must name its release tree.');
      pages[slug] = { slug, id: created.id, page_url: created.page_url, nativeDeviceId: prepared.publisherKey, built: join('pages', slug, 'dist') };
    }
    const open: Record<string, GoldenPage> = {};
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
    const media: Record<string, GoldenPage> = {};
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
    setupFront = await startH2Front({ upstreamPort: port });
    const setupOptions = fixtureBrowserOptions({ certificatePin: setupFront.certificatePin, port, frontPort: setupFront.port });
    if (withMedia) setupOptions.args = [...setupOptions.args, ...MEDIA_BROWSER_ARGS];
    const setupWorld = {
      browserOptions: { ...setupOptions, headless: true },
      transport: 'direct',
      trace: false,
      profileDirectory: (id: string) => join(directory, 'profiles', id),
    };
    owner = await launchProfile(setupWorld, OWNER_PROFILE);
    const tabs: Page[] = [];
    for (const page of Object.values(pages)) {
      const tab = await owner.newPage(); tabs.push(tab);
      const messages: string[] = [];
      tab.on('console', message => { if (messages.length < 40) messages.push(`${message.type()}: ${message.text().slice(0, 300)}`); });
      tab.on('pageerror', error => { if (messages.length < 40) messages.push(`pageerror: ${String(error?.stack ?? error).slice(0, 600)}`); });
      tab.on('requestfailed', request => { if (messages.length < 40) messages.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`); });
      try {
        await tab.goto(page.page_url, { timeout: 60_000 });
        await chooseSeparateAccess(tab);
        if (isSql) {
          await waitFor(() => tab.locator('#initialize').isEnabled(), Boolean, 180_000, `owner browser ready on ${page.slug}`);
          await tab.evaluate(() => { location.hash = '#/system/developer'; }); await tab.locator('#initialize').click(); await tab.keyboard.press('Escape');
          await waitFor(() => tab.locator('#summary').textContent(), text => /2 bins/.test(String(text ?? '')), 60_000, `initial SQL tables materialized on ${page.slug}`);
        } else {
          await waitFor(() => tab.locator('#submit').isEnabled(), Boolean, 180_000, `owner browser ready on ${page.slug}`);
        }
        page.ownerDeviceId = await tab.locator('#public-key').inputValue();
      } catch (error) {
        log(`chaos setup: owner tab diagnostics ${page.slug}: url=${tab.url()} hasRuntime=${await tab.evaluate(() => Boolean(window.tendril)).catch(e => e.message)} hasConfig=${await tab.evaluate(() => Boolean(window.__TENDRIL__)).catch(e => e.message)} shows=${await tab.evaluate(() => ['connection-status', 'submission-status', 'count', 'empty'].map(id => `${id}: ${document.getElementById(id)?.textContent?.trim().slice(0, 200) ?? '-'}`).join(' | ')).catch(e => e.message)}\n${messages.join('\n')}`);
        throw error;
      }
    }

    for (const page of Object.values(media)) {
      const tab = await owner.newPage(); tabs.push(tab);
      await tab.goto(page.page_url, { timeout: 60_000 });
      await chooseSeparateAccess(tab);
      await waitFor(() => tab.getByRole('button', { name: 'Join call' }).isVisible(), Boolean, 90_000, `owner browser call lobby on ${page.slug}`);
      page.ownerDeviceId = await waitFor(() => tab.evaluate(() => (window.tendril?.application?.backend as { identity?: { publicKey?: string } } | undefined)?.identity?.publicKey ?? null),
        value => /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(String(value ?? '')), 30_000, `owner device key on ${page.slug}`) ?? undefined;
    }

    const events: Array<Record<string, unknown>> = [];
    const setupAgent = startAgentProgram({ cwd: app, preload, cli, events });
    agent = setupAgent;
    await setupAgent.waitFor((value: Record<string, unknown>) => value.hub === 'connected', 'a hub connection');
    for (const page of Object.values(media)) {
      await setupAgent.waitFor((value: Record<string, unknown>) => value.page === page.id && value.canAuthor === true, `media page ${page.slug} agent admitted`, 90_000).catch(async (error: Error) => {
        log(`chaos setup: media page ${page.slug} agent events: ${JSON.stringify(events.filter(item => item.page === page.id).slice(-8)).slice(0, 3_000)}`);
        for (const tab of tabs) log(`chaos setup: owner tab ${tab.url()}: ${(await tab.evaluate(() => document.body.innerText.slice(0, 400)).catch((e: Error) => e.message)).replace(/\s+/g, ' ')}`);
        throw error;
      });
      const self = await tendril(['--page', page.slug, 'self']);
      assert.equal(self.identity?.publicKey, page.nativeDeviceId, 'The agent page owner must use the shared workspace signer.');
    }
    for (const slug of Object.keys(pages)) {
      await setupAgent.waitFor((value: Record<string, unknown>) => value.page === pages[slug].id && value.canAuthor === true, `page ${slug} agent admitted`, 90_000);
      const self = await tendril(['--page', slug, 'self']);
      assert.equal(self.identity?.publicKey, pages[slug].nativeDeviceId, 'The agent page owner must use the shared workspace signer.');
      if (isSql) {
        await waitFor(
          () => tendril(['--page', slug, 'query', 'inventory', 'null']),
          reply => Array.isArray(reply?.value?.stock) && reply.value.stock.length >= 2,
          60_000,
          `agent received initial SQL schema on ${slug}`,
        );
      }
    }
    for (const page of Object.values(open)) {
      await setupAgent.waitFor((value: Record<string, unknown>) => value.page === page.id && value.state === 'running', `open page ${page.slug} running`, 90_000);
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
    const stopped = await setupAgent.stop(); agent = undefined;
    assert.deepEqual(stopped, { code: 0, signal: null }, 'Setup agent program must exit cleanly.');
    const golden: GoldenDescriptor = {
      format: 'tendriller-chaos-golden-v2', port, service: SERVICE, version, agentId: workspaceFile.agent.id, pages,
      ...(withMedia ? { media } : {}),
      ...(withOpen ? { open } : {}),
      ownerProfile: OWNER_PROFILE, profile,
      core: { source: proof.source, dirty: proof.dirty, version },
      chronolog: { source: sessionProof.source, dirty: sessionProof.dirty },
      composition: { id: composition.id, first_app_sha256: record.sha256 },
      createdAt: new Date().toISOString(),
    };
    await writeFile(join(directory, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
    return golden;
  } finally {
    if (owner) await owner.close().catch(() => {});
    if (agent) await agent.stop().catch(() => {});
    await setupFront?.close().catch(() => {});
    await host.dispose().catch(() => {});
  }
}

export const OWNER_PROFILE = 'owner';

async function waitFor<T>(read: () => Promise<T>, done: (value: T | { error: string }) => boolean, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T | { error: string };
  for (;;) {
    value = await read().catch((error: Error) => ({ error: error.message }));
    if (done(value)) return value as T;
    if (Date.now() >= deadline) throw Error(`Timed out waiting for ${label}: ${JSON.stringify(value)?.slice(0, 400)}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

export async function markUiVersion(built: string, version: number | string): Promise<void> {
  const path = join(built, 'index.html');
  const html = (await readFile(path, 'utf8')).replace(/\n?<!-- chaos-ui-v\d+ -->\n?/g, '');
  await writeFile(path, html.replace(/<\/body>/i, `<!-- ${uiMarker(version)} -->\n</body>`));
}

export async function openWorld({
  golden,
  goldenDirectory,
  directory,
  transport = 'direct',
  trace = true,
  headless = true,
  rateLimit = null,
  log = console.log,
}: {
  golden: GoldenDescriptor;
  goldenDirectory: string;
  directory: string;
  transport?: string;
  trace?: boolean;
  headless?: boolean;
  rateLimit?: number | null;
  log?: (line: string) => void;
}) {
  await rm(directory, { recursive: true, force: true });
  await cp(goldenDirectory, directory, { recursive: true, verbatimSymlinks: true });
  const app = join(directory, 'application');
  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  const logs = join(directory, 'logs'); await mkdir(logs, { recursive: true });
  const engine = join(directory, 'engine');
  const repository = resolve(import.meta.dirname, '../..');
  const host = await startPackedHost({
    root: rateLimit ? await benchConfigRoot({ root: repository, directory, rateLimit }) : repository,
    engine, directory, port: golden.port, seed: false, proxyScript: frontWorkerSource({ trackSockets: true }),
    oauthScopes: ['tendrils:create', 'tendrils:list', 'applications:read', 'applications:write'],
  });
  if (!host.accounts) throw Error('Packed host did not expose an accounts database');
  await seedAccounts(host.accounts);
  const agentPreload = await writeAgentPreload(join(directory, 'agent-preload.mjs'), preload);
  const lifetime = (event: string, detail: Record<string, unknown> = {}) => log(`chaos lifetime: ${new Date().toISOString()} ${event} ${JSON.stringify(detail)}`);
  lifetime('host-start', { port: golden.port });
  const events: Array<Record<string, unknown>> = [];
  let agent: ChaosAgentProcess | undefined;
  let agentGeneration = 0;
  const awaitAgentReady = async (program: ChaosAgentProcess) => {
    await program.waitFor((value: Record<string, unknown>) => value.hub === 'connected', 'a hub connection', 90_000);
    for (const page of [...Object.values(golden.pages), ...Object.values(golden.media ?? {}), ...Object.values(golden.open ?? {})])
      await program.waitFor((value: Record<string, unknown>) => value.page === page.id && value.state === 'running', `page ${page.slug} running`, 90_000);
  };
  const front = await startH2Front({ upstreamPort: golden.port });
  const browserOptions = { ...fixtureBrowserOptions({ certificatePin: front.certificatePin, port: golden.port, frontPort: front.port }), headless };
  if (golden.media) browserOptions.args = [...browserOptions.args, ...MEDIA_BROWSER_ARGS];
  const world: ChaosWorld = {
    golden, directory, app, preload, cli, host, events, logs,
    control: hostControl(host.service),
    agentSkewMs: 0,
    get agent() { return agent; },
    get agentAlive() { return Boolean(agent && agent.child.exitCode === null && agent.child.signalCode === null); },
    unexpectedExits: [] as Array<Record<string, unknown>>,
    async tendril(args: string[], { timeoutMs = 60_000 } = {}) {
      const result = await execute(process.execPath, ['--import', preload, cli, ...args],
        { cwd: app, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, killSignal: 'SIGKILL' });
      return JSON.parse(result.stdout);
    },
    async startAgent({ wait = true } = {}) {
      if (world.agentAlive && agent) {
        lifetime('agent-start-adopted', { generation: agent.generation, pid: agent.child.pid });
        agent.child.kill('SIGCONT');
        if (wait) await awaitAgentReady(agent);
        return agent;
      }
      const generation = ++agentGeneration;
      const out = join(logs, `agent-${generation}.stdout.log`), err = join(logs, `agent-${generation}.stderr.log`);
      const started: ChaosAgentProcess = startAgentProgram({
        cwd: app, preload: agentPreload, cli, events, maxEvents: 20_000, stderrLimit: 20_000,
        env: { CHAOS_CLOCK_SKEW_MS: String(world.agentSkewMs), CHAOS_AGENT_MEMORY: join(logs, `agent-${generation}.memory.jsonl`) },
        onLine: (line: string) => { void appendFile(out, line + '\n').catch(() => {}); },
      });
      agent = started;
      started.generation = generation;
      lifetime('agent-start', { generation, pid: started.child.pid, skewMs: world.agentSkewMs });
      const pid = started.child.pid;
      started.exited.then(exit => {
        const [code, signal] = exit as [number | null, NodeJS.Signals | null];
        lifetime('agent-exit', { generation, pid, code, signal, requested: Boolean(started.requestedExit) });
        if (!started.requestedExit) world.unexpectedExits.push({ generation, pid, code, signal, at: new Date().toISOString(), stderr: started.stderr().slice(-3_000) });
      }, () => {});
      started.child.stderr?.on('data', (bytes: Buffer | string) => { void appendFile(err, bytes).catch(() => {}); });
      if (wait) await awaitAgentReady(started);
      return started;
    },
    async killAgent(signal: NodeJS.Signals = 'SIGKILL') {
      if (!agent) return null;
      const current = agent; agent = undefined;
      current.requestedExit = true;
      if (current.child.exitCode !== null || current.child.signalCode !== null) return { code: current.child.exitCode, signal: current.child.signalCode };
      if (signal === 'SIGTERM') return (await current.stop()) as { code: number | null; signal: NodeJS.Signals | null } | null;
      current.child.kill('SIGCONT'); current.child.kill(signal);
      const [code, exitSignal] = (await current.exited) as [number | null, NodeJS.Signals | null];
      return { code, signal: exitSignal };
    },
    signalAgent(signal: NodeJS.Signals) { if (!agent) throw Error('No agent program'); agent.child.kill(signal); },
    async restartHost() { lifetime('host-restart-begin'); await host.restart(); lifetime('host-restart-ready'); },
    async agentMemory() {
      if (!agent) return null;
      const text = await readFile(join(logs, `agent-${agent.generation}.memory.jsonl`), 'utf8').catch(() => '');
      const last = text.trimEnd().split('\n').at(-1);
      try { return last ? JSON.parse(last) : null; } catch { return null; }
    },
    agentHeapSnapshot() { try { if (world.agentAlive && agent) agent.child.kill('SIGUSR2'); } catch {} },
    async agentRssKiB() {
      const pid = agent?.child.pid;
      if (!pid) return null;
      const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
      const match = /VmRSS:\s+(\d+)/.exec(status);
      return match ? Number(match[1]) : null;
    },
    browser: undefined,
    contexts: new Set<BrowserContext>(),
    front,
    browserOptions,
    transport,
    trace,
    profileDirectory: (id: string) => join(directory, 'profiles', id),
    async close() {
      if (agent) agent.requestedExit = true;
      for (const context of [...world.contexts]) await context.close().catch(() => {});
      if (agent) { agent.requestedExit = true; agent.child.kill('SIGCONT'); await agent.stop().catch(() => {}); }
      await host.dispose().catch(() => {});
      await front.close().catch(() => {});
      lifetime('host-stop');
    },
  };
  log(`chaos world: host ${serviceOrigin(golden.port)}; copy of ${goldenDirectory}`);
  return world;
}

export async function launchProfile(
  world: Pick<ChaosWorld, 'browserOptions' | 'transport' | 'trace' | 'profileDirectory'> & { contexts?: Set<BrowserContext> },
  id: string,
  { trace = world.trace, account = 'owner' } = {},
): Promise<BrowserContext> {
  const signedIn = account === 'anonymous' ? null : (ACCOUNTS as Readonly<Record<string, ChaosAccount>>)[account];
  if (!signedIn && account !== 'anonymous') throw Error(`Unknown chaos account: ${account}`);
  const userDataDir = world.profileDirectory(id);
  await mkdir(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...world.browserOptions,
    viewport: { width: 390, height: 844 },
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  await context.addInitScript(({ mode }: { mode: string }) => {
    const Native = globalThis.RTCPeerConnection;
    const win = window as unknown as { __firstAppRtcPeers: RTCPeerConnection[] };
    win.__firstAppRtcPeers = [];
    globalThis.RTCPeerConnection = class extends Native {
      constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
        if (mode === 'relay') throw new Error('QUALIFICATION_RTC_UNAVAILABLE');
        super(...args); win.__firstAppRtcPeers.push(this);
      }
    };
    // Capture the page session installed on window.tendril.transport.install for chaos probes
    // (`log.bind` for `--preset slow`, `log.perfCounters` for `--preset unified`).
    const define = Object.defineProperty;
    Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor & ThisType<unknown>): T {
      if (target === (window as unknown) && key === 'tendril' && descriptor?.value?.transport?.install) {
        Object.defineProperty = define;
        const api = descriptor.value as { transport: { install(session: unknown): unknown } };
        const transport = api.transport;
        const wrapped = Object.freeze({ ...transport, install(session: unknown) { (window as unknown as { __chaosSession?: unknown }).__chaosSession = session; return transport.install(session); } });
        const copy = Object.create(Object.getPrototypeOf(api), { ...Object.getOwnPropertyDescriptors(api), transport: { value: wrapped, enumerable: true } });
        descriptor = { ...descriptor, value: Object.freeze(copy) };
      }
      return define.call(Object, target, key, descriptor) as T;
    };
  }, { mode: world.transport });
  if (signedIn) {
    await context.addCookies([{
      name: '__Host-tendriller', value: signedIn.token,
      domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax',
    }]);
  }
  const contexts = world.contexts;
  if (contexts) { contexts.add(context); context.on('close', () => contexts.delete(context)); }
  if (trace) await context.tracing.start({ screenshots: true, snapshots: true, title: `chaos ${id}` }).catch(() => {});
  return context;
}

export function makeWorkDirectory({ keep = false } = {}) {
  return ownedTempDir('tch-', { keep });
}
