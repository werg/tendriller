// `tendril connect` between two machines on a real host, in Chromium: one makes and publishes a page;
// a second with no agent asks for it, the owner approves the link, and the second publishes. A third
// asks without knowing the page and gets the page list alone.
// Run (after npm run build:artifacts): node --test scripts/test/browser/agent-connect.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  chooseSeparateAccess,
  createLocalDispatcher,
  FIXTURE_OWNER,
  fixtureBrowserOptions,
  localCertificatePin,
  startAgentProgram,
  startPackedHost,
  writeLocalNetworkPreload,
} from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

type PackedHost = Awaited<ReturnType<typeof startPackedHost>>;
type AgentHandle = ReturnType<typeof startAgentProgram>;
type AgentEvents = Parameters<typeof startAgentProgram>[0]['events'];

interface WorldState {
  host: PackedHost;
  app: string;
  preload: string;
  cli: string;
  directory: string;
  pageUrl: string;
  keyedUrl: string;
  pageId: string;
}

interface TendrilResult {
  code: number;
  stderr: string;
  value: {
    daemon?: { pid?: number };
    approve_url?: string;
    code?: string;
    can_publish?: boolean;
    state?: string;
    source?: { source?: string; template?: string };
    context?: string;
    treeRoot?: string;
    pages?: { id: string; granted: boolean }[];
  } | null;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
// The workspace is the temporary application's, never a TENDRIL_WORKSPACE the developer's shell (or a
// session hook) exports: every CLI and agent program below inherits this process's environment.
delete process.env.TENDRIL_WORKSPACE;
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function world(directory: string): Promise<WorldState> {
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string): string => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[]): Promise<string> =>
    String((await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout);
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    const pack = async (name: string): Promise<string> => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))])) as { filename: string }[];
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async <T = Record<string, unknown>>(args: string[]): Promise<T> =>
      JSON.parse(await run(process.execPath, ['--import', preload, ...args])) as T;
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'notes-smoke']);
    // Machine one: a public page made from a template, served by its own agent program
    const page = await node<{ bare_url: string; page_url: string; id: string }>([cli, 'page', 'new', 'notes', '--template', 'notes', '--name', 'Shared notes', '--icon', '📝', '--access', 'read']);
    return { host, app, preload, cli, directory, pageUrl: page.bare_url, keyedUrl: page.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

let directory: string | undefined;
let w: WorldState | undefined;
let browser: Browser | undefined;
let first: AgentHandle | null = null;
/** The agent programs the CLI started on demand; they outlive the commands. */
const daemons = new Set<number>();

/** The CLI on one machine: its own home and agent store, the same installed tools. */
async function tendril(cwd: string, args: string[]): Promise<TendrilResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd, TENDRIL_HOME: '', XDG_DATA_HOME: '', CLAUDECODE: '1', NODE_OPTIONS: `--import=${w!.preload}` };
  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number }>(done =>
    execFile(process.execPath, [w!.cli, ...args], { cwd, env, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
      (error, out, err) => done({ stdout: String(out), stderr: String(err), code: error ? (typeof error.code === 'number' ? error.code : 1) : 0 })));
  const value = stdout.trim() ? JSON.parse(stdout) as TendrilResult['value'] : null;
  if (value?.daemon?.pid) daemons.add(value.daemon.pid);
  return { code, stderr, value };
}

test.before(async () => {
  directory = ownedTempDir('tconnect-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await first?.stop().catch(() => {});
  for (const pid of daemons) try { process.kill(pid, 'SIGTERM'); } catch { /* ended by itself */ }
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tconnect-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('an agent on a second machine asks, the owner approves in the browser, and it publishes the page', { timeout: 600_000 }, async () => {
  const worldState = w!;
  // The owner's first sign-in to the page claims it
  const key = /\/s\/([a-z2-7]{26})\//u.exec(worldState.keyedUrl)![1];
  const claim = await fetch(`${worldState.host.service}/auth/page?tendril=${worldState.pageId}&key=${key}`, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
  await claim.body?.cancel();
  assert.equal(claim.status, 303);
  // The owner's browser is admitted while machine one is online; then machine one goes away for good
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const events: AgentEvents = [];
  first = startAgentProgram({ cwd: worldState.app, preload: worldState.preload, cli: worldState.cli, events });
  await first.waitFor(value => value.page === worldState.pageId && value.canAuthor === true, 'its page', 25_000)
    .catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`${msg}\n${events.slice(-30).map(e => JSON.stringify(e)).join('\n')}`);
    });
  const home = await context.newPage();
  await home.goto(`${worldState.host.service}/auth/page?tendril=${worldState.pageId}&bare=1`);
  await chooseSeparateAccess(home);
  await home.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 40_000 })
    .catch(async (error: unknown) => {
      throw new Error(`${await home.locator('body').innerText()}\n${events.slice(-30).map(e => JSON.stringify(e)).join('\n')}\n${first!.stderr()}`, { cause: error });
    });
  await home.close();
  await first.stop();
  first = null;
  const second = join(worldState.directory, 'second');
  await mkdir(join(second, 'work'), { recursive: true });
  const connect = (): Promise<TendrilResult> => tendril(second, ['connect', worldState.pageUrl, '--service', worldState.host.service]);
  const asked = await connect();
  assert.equal(asked.code, 75, asked.stderr);

  const stranger = await browser!.newContext();
  assert.equal((await (await stranger.newPage()).goto(asked.value!.approve_url!))?.status(), 401);
  await stranger.close();
  const tab = await context.newPage();
  await tab.goto(asked.value!.approve_url!);
  await tab.getByText(asked.value!.code!).waitFor({ timeout: 8_000 }).catch(async (error: unknown) => {
    throw new Error(`${tab.url()}: ${await tab.locator('body').innerText()}`, { cause: error });
  });
  await tab.getByText('Shared notes').waitFor();
  const shots = join(root, 'test-results');
  await mkdir(shots, { recursive: true });
  for (const [name, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]] as const) {
    await tab.setViewportSize({ width, height });
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: no sideways scrolling`);
    await tab.screenshot({ path: join(shots, `agent-connect-${name}.png`), fullPage: true });
  }
  const waiting = connect();
  await tab.getByRole('button', { name: 'Approve' }).click();
  await tab.getByRole('heading', { name: 'Approved' }).waitFor();
  // The owner's own browser gives the agent its role on the page's log
  const [opened] = await Promise.all([context.waitForEvent('page'), tab.getByRole('link', { name: 'Open Shared notes' }).click()]);
  const connected = await waiting;
  assert.equal(connected.code, 0, connected.stderr);
  assert.equal(connected.value?.can_publish, true, connected.stderr + JSON.stringify(connected.value) + opened.url() + await opened.evaluate(() => document.body.innerText.slice(0, 500)));
  assert.deepEqual([connected.value?.state, connected.value?.source?.source, connected.value?.source?.template], ['connected', 'template', 'notes'], JSON.stringify(connected.value));

  const slug = connected.value!.context!;
  const published = await tendril(second, ['page', 'publish', slug]);
  assert.equal(published.code, 0, published.stderr);
  assert.match(published.value?.treeRoot ?? '', /^(?:cas|tree):sha256-[0-9a-f]{64}$/u, JSON.stringify(published.value));
  await context.close();

  // Without a page: the picker, and the page list alone
  const owner = await browser!.newContext({ viewport: { width: 390, height: 844 } });
  await owner.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const third = join(worldState.directory, 'third');
  await mkdir(third, { recursive: true });
  const list = (): Promise<TendrilResult> => tendril(third, ['connect', '--owner', FIXTURE_OWNER.email, '--service', worldState.host.service]);
  const unknown = await list();
  const phone = await owner.newPage();
  await phone.goto(`${worldState.host.service}/connect`);
  await phone.getByRole('link', { name: 'Review' }).first().click();
  await phone.getByLabel('Enter the code your agent shows').fill(unknown.value!.code!);
  assert.equal(await phone.getByLabel(/Let it see the names/).isChecked(), true);
  await phone.screenshot({ path: join(shots, 'agent-connect-picker.png'), fullPage: true });
  await phone.getByRole('button', { name: 'Approve' }).click();
  await phone.getByRole('heading', { name: 'Approved' }).waitFor();
  const listed = await list();
  assert.equal(listed.code, 0, listed.stderr);
  const pages = await tendril(third, ['pages', '--all']);
  assert.equal(pages.code, 0, pages.stderr);
  assert.deepEqual(pages.value?.pages?.map(page => [page.id, page.granted]), [[worldState.pageId, false]]);
  await owner.close();
});
