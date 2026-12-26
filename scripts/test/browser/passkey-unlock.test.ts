import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import type { BrowserPageSession } from '../../../session/browser.ts';
import type { AdmissionState } from '../../../session/log-admission.ts';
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
import type { AgentLine } from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

// Passkey self-admission end to end: the packed host under Miniflare, the downloaded first-app
// starter (notes template) published browser-first, and Chromium with CDP virtual authenticators
// that support WebAuthn PRF. The owner's first browser sets up the account-wide passkey through the
// service broker; a new browser profile then lets itself in with that passkey while no member is
// online (the agent program never ran) and reads the page. Without PRF the agent admits the device.
//
// Chromium's virtual authenticator cannot export a credential's PRF secret (CDP credentials carry
// only the signing key), so the new profile's WebAuthn `get()` on the service origin is relayed to
// the tab whose authenticator holds the passkey, the way a synced passkey or a phone over hybrid
// answers it. Everything else (broker, page, Worker session, host) is the shipped code.
// Run (after npm run build:artifacts): node --test scripts/test/browser/passkey-unlock.test.ts

interface PasskeyWorld {
  host: Awaited<ReturnType<typeof startPackedHost>>;
  app: string;
  preload: string;
  cli: string;
  pageUrl: string;
  pageId: string;
}

interface PasskeyWindow {
  __passkeyRelay: (opts: { rpId?: string; salt: number[] }) => Promise<number[]>;
  tendril?: {
    application?: {
      backend?: BrowserPageSession;
    };
  };
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
const shots = join(root, 'test-results/passkey-unlock');
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

/** Host + downloaded starter workspace + one browser-first notes page, published. */
async function world(directory: string): Promise<PasskeyWorld> {
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string) => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[]): Promise<string> =>
    (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    const pack = async (name: string): Promise<string> => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))])) as Array<{ filename: string }>;
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', [
      'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`),
    ]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async (args: string[]) => JSON.parse(await run(process.execPath, ['--import', preload, ...args])) as Record<string, unknown>;
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'passkey']);
    const page = (await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Passkey notes', '--icon', '🔑'])) as { id: string };
    await node([join(app, 'setup.mjs'), 'init', 'notes', '--browser-first']);
    await node([join(app, 'setup.mjs'), 'deploy', 'notes']);
    const record = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, pageUrl: record.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

const authenticator = async (page: Page, { prf = true }: { prf?: boolean } = {}) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: prf,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
};

async function profile(
  browserInstance: Browser,
  { viewport = { width: 1280, height: 900 }, mobile = false }: { viewport?: { width: number; height: number }; mobile?: boolean } = {},
) {
  const context = await browserInstance.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const errors: string[] = [];
  context.on('weberror', error => errors.push(String(error.error()?.message ?? error.error())));
  return { context, errors };
}

const notes = (page: Page) => page.locator('#notes li');
const devices = (page: Page) => page.locator('#devices');
const canAuthor = (page: Page) =>
  page.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 120_000 });

let directory: string | undefined;
let w: PasskeyWorld | undefined;
let browser: Browser | undefined;
let agent: ReturnType<typeof startAgentProgram> | null = null;

test.before(async () => {
  directory = ownedTempDir('tpk-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
  await mkdir(shots, { recursive: true });
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  // Only this run's own temporary world.
  if (directory?.startsWith(join(tmpdir(), 'tpk-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('a new device opens the page with the account passkey while no member is online; without PRF the agent admits it', { timeout: 600_000 }, async () => {
  if (!browser || !w) throw Error('test setup incomplete');
  // 1. The owner's first browser creates the page data and sets up the passkey (the agent never ran).
  const owner = await profile(browser);
  const ownerTab = await owner.context.newPage();
  const ownerKey = await authenticator(ownerTab);
  await ownerTab.goto(w.pageUrl);
  await chooseSeparateAccess(ownerTab);
  await canAuthor(ownerTab);
  // Central access is on by default: the host would seal the page keys to the phone itself, and whether
  // it does before the phone renders its passkey offer is a race. This test is about the passkey, so the
  // owner turns central access off first (the host forgets its keyring secret and delivers nothing).
  const central = (await ownerTab.evaluate(async () => {
    const url = new URL('_tendril/log/central-access', location.href);
    const off = await fetch(url, { method: 'DELETE', credentials: 'same-origin' });
    if (!off.ok) return { error: off.status };
    return (await fetch(url, { credentials: 'same-origin', cache: 'no-store' })).json();
  })) as { state?: string; error?: number };
  assert.equal(central.state, 'off', `central access is off: ${JSON.stringify(central)}`);
  await ownerTab.locator('#note').fill('Written on the laptop');
  await ownerTab.locator('#submit').click();
  await notes(ownerTab).filter({ hasText: 'Written on the laptop' }).waitFor({ timeout: 60_000 });
  await ownerTab.evaluate(() => { location.hash = '#/system/devices'; });
  const setup = devices(ownerTab).locator('.passkey-unlock[data-passkey="setup"]');
  await setup.waitFor({ timeout: 60_000 });
  assert.match(await setup.innerText(), /Set up a passkey so this page opens instantly on your new devices/u);
  const ownerBroker = ownerTab.frameLocator('.passkey-unlock iframe.passkey-broker');
  await ownerBroker.locator('#passkey').waitFor();
  assert.equal(await ownerBroker.locator('#passkey').innerText(), 'Set up a passkey');
  await setup.screenshot({ path: join(shots, 'setup-desktop.png') });
  // No passkey yet: the broker offers to create one, then creates it and enrolls the keyring.
  await ownerBroker.locator('#passkey').click();
  await ownerBroker.locator('#passkey', { hasText: 'Create a passkey' }).waitFor();
  await ownerBroker.locator('#passkey').click();
  await devices(ownerTab).locator('.passkey-unlock[data-passkey="on"]').waitFor({ timeout: 30_000 });
  await devices(ownerTab).locator('.admission-members li', { hasText: 'Passkey unlock' }).waitFor();
  const { credentials } = await ownerKey.cdp.send('WebAuthn.getCredentials', { authenticatorId: ownerKey.authenticatorId });
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].rpId, 'service.localhost', 'one account-wide passkey on the service origin');
  await devices(ownerTab).screenshot({ path: join(shots, 'devices-with-passkey-desktop.png') });
  // The laptop goes away: its tab now only holds the authenticator (the "synced passkey").
  await ownerTab.goto(`${w.host.service}/passkey/broker`);

  // 2. A new device of the same account: nobody is online to admit it.
  const phone = await profile(browser, { viewport: { width: 390, height: 844 }, mobile: true });
  await phone.context.exposeBinding('__passkeyRelay', async (_source, options: { rpId?: string; salt: number[] }) =>
    ownerTab.evaluate(async ({ rpId, salt }) => {
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rpId,
          userVerification: 'required',
          extensions: { prf: { eval: { first: new Uint8Array(salt) } } },
        },
      });
      return Array.from(new Uint8Array((credential as PublicKeyCredential).getClientExtensionResults().prf?.results?.first as ArrayBuffer));
    }, options));
  await phone.context.addInitScript(service => {
    if (location.origin !== service || window === top) return;
    navigator.credentials.get = (async ({ publicKey }: CredentialRequestOptions) => {
      const first = await (window as unknown as PasskeyWindow).__passkeyRelay({
        rpId: publicKey?.rpId,
        salt: Array.from(new Uint8Array(publicKey?.extensions?.prf?.eval?.first as ArrayBuffer)),
      });
      return { getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(first).buffer } } }) } as unknown as PublicKeyCredential;
    }) as typeof navigator.credentials.get;
  }, w.host.service);
  const phoneTab = await phone.context.newPage();
  await phoneTab.goto(w.pageUrl);
  await phoneTab.evaluate(() => { location.hash = '#/system/devices'; });
  const unlock = devices(phoneTab).locator('.passkey-unlock[data-passkey="unlock"]');
  await unlock.waitFor({ timeout: 90_000 }).catch(async error => {
    await phoneTab.screenshot({ path: join(shots, 'phone-unlock-failure.png'), fullPage: true }).catch(() => {});
    const seen = await phoneTab.evaluate(async () => {
      const s = (window as unknown as PasskeyWindow).tendril?.application?.backend;
      const a = (await s?.extensions?.call('admission.state', []).catch(e => String(e))) as Partial<AdmissionState> | undefined;
      return {
        status: s?.status,
        phase: a?.phase,
        member: a?.members?.some(m => m.self),
        waiting: a?.waitingForKeys,
        awaiting: a?.awaitingKeys,
        epochs: a?.keyEpochs,
        keyrings: a?.keyrings,
        passkeyUnlock: a?.passkeyUnlock,
        keyringUnlock: a?.keyringUnlock,
        card: (document.querySelector('.passkey-unlock') as HTMLElement | null)?.dataset.passkey,
      };
    }).catch(e => String(e));
    throw Object.assign(error, { message: `${error.message}\n${JSON.stringify(seen)}` });
  });
  assert.match(await devices(phoneTab).locator('.admission-banner').innerText(), /With a passkey, your new devices open this page instantly\./u);
  const phoneBroker = phoneTab.frameLocator('.passkey-unlock iframe.passkey-broker');
  await phoneBroker.locator('#passkey', { hasText: 'Open with passkey' }).waitFor();
  assert.equal(await phoneTab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the waiting screen fits a phone');
  await devices(phoneTab).screenshot({ path: join(shots, 'waiting-phone.png') });
  const started = Date.now();
  await phoneBroker.locator('#passkey').click();
  // Opened: the card turns to "Passkey unlock is on" once this device holds the page keys
  // (the composer was usable all along: writes made while waiting are sent once a key arrives)
  await devices(phoneTab).locator('.passkey-unlock[data-passkey="on"]').waitFor({ timeout: 60_000 })
    .catch(async error => { throw Object.assign(error, { message: `${error.message}\n${await devices(phoneTab).innerText()}` }); });
  await canAuthor(phoneTab);
  const admittedMs = Date.now() - started;
  // Close the Devices sheet: focus back on the page first (the passkey frame would keep Escape)
  await phoneTab.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.focus();
  });
  await phoneTab.keyboard.press('Escape');
  await devices(phoneTab).waitFor({ state: 'hidden', timeout: 10_000 });
  await notes(phoneTab).filter({ hasText: 'Written on the laptop' }).waitFor({ timeout: 60_000 }).catch(async error => {
    await phoneTab.screenshot({ path: join(shots, 'phone-notes-failure.png'), fullPage: true });
    const seen = await phoneTab.evaluate(async () => {
      const s = (window as unknown as PasskeyWindow).tendril?.application?.backend;
      const a = (await s?.extensions?.call('admission.state', []).catch(e => String(e))) as Partial<AdmissionState> | undefined;
      return {
        status: s?.status,
        notes: (document.querySelector('#notes') as HTMLElement | null)?.innerText,
        waiting: a?.waitingForKeys,
        awaiting: a?.awaitingKeys,
        epochs: a?.keyEpochs,
        keyrings: a?.keyrings,
        passkeyNote: document.querySelector('.passkey-status')?.textContent,
      };
    }).catch(e => String(e));
    throw Object.assign(error, { message: `${error.message}\n${JSON.stringify(seen)}` });
  });
  // On a phone the composer opens from its New button
  if (await phoneTab.locator('#new').isVisible()) await phoneTab.locator('#new').click();
  await phoneTab.locator('#note').fill('Written on the phone');
  await phoneTab.locator('#submit').click({ timeout: 30_000 }).catch(async error => {
    await phoneTab.screenshot({ path: join(shots, 'phone-composer-failure.png'), fullPage: true });
    throw Object.assign(error, { message: `${error.message}\ncomposer: ${await phoneTab.locator('.composer').getAttribute('class')}` });
  });
  await notes(phoneTab).filter({ hasText: 'Written on the phone' }).waitFor({ timeout: 30_000 });
  await phoneTab.evaluate(() => { location.hash = '#/system/devices'; });
  await devices(phoneTab).screenshot({ path: join(shots, 'admitted-phone.png') });
  console.log(`# passkey unlock: page keys ${admittedMs} ms after the tap, with no member online`);
  assert.deepEqual(phone.errors, []);

  // 3. Fallback: a browser without PRF never sees a passkey button; the agent program admits it.
  // The phone (an administrator) is online, so it admits the agent program first.
  const events: AgentLine[] = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(
    value => value.page === w?.pageId && value.canAuthor === true && value.keyState === 'ready',
    'agent admitted with page keys',
    180_000,
  );
  await phone.context.close();
  const desk = await profile(browser);
  await desk.context.addInitScript(() => {
    if (typeof PublicKeyCredential === 'function') PublicKeyCredential.getClientCapabilities = async () => ({ 'extension:prf': false });
  });
  const deskTab = await desk.context.newPage();
  await deskTab.goto(w.pageUrl);
  await canAuthor(deskTab);
  // The account's device is admitted with the owner grant; its page keys can come only from the agent program
  // (the phone is closed, the laptop holds only the authenticator, and this browser cannot use the passkey),
  // so reading the phone's note shows the agent sealed it the keys.
  await notes(deskTab).filter({ hasText: 'Written on the phone' }).waitFor({ timeout: 60_000 });
  assert.equal(await devices(deskTab).locator('.passkey-unlock').getAttribute('data-passkey'), 'none', 'no passkey offer without PRF');
  assert.equal(await deskTab.locator('iframe.passkey-broker').count(), 0);
  await agent.stop();
  agent = null;
  await desk.context.close();
  await owner.context.close();
});
