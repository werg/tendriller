// Qualify the local runner with complete real release artifacts. Browser pairing
// and signed publication remain covered by the separate exact-kit first-app gate.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { devHostWorkerd, startDevHost, type StartedDevHost } from './dev-host.ts';
import { chooseSeparateAccess } from './first-app-fixture.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

interface SmokePageHandle {
  id: string;
  open_url: string;
  page_url: string;
  token: string;
  application: { id: string };
}

interface SdkSmokeResult {
  handle: SmokePageHandle;
  self: { account: { claimed: boolean } };
  info: { id: string; owner_account_id: string; application: { id: string } };
  hubConnected: boolean;
}

const { values } = parseArgs({ options: { artifacts: { type: 'string' }, seconds: { type: 'string', default: '120' } } });
if (!values.artifacts) throw Error('Usage: node scripts/test-dev-host.ts --artifacts /absolute/release-assets [--seconds 120]');
const artifacts = resolve(values.artifacts);
const execute = promisify(execFile);
const manifest = JSON.parse(await readFile(join(artifacts, 'manifest.json'), 'utf8')) as {
  source_commit: string;
  composition: { id: string };
  runtime: string;
};
// Downloaded at most once per machine, and not part of what the time limit measures
await devHostWorkerd();
const state = ownedTempDir('tendriller-dev-host-smoke-');
const lifetime = new AbortController();
let running: StartedDevHost | undefined;
let stage = 'start verified host';
let forcedExit: ReturnType<typeof setTimeout> | undefined;
// Leave five seconds for normal browser/runtime disposal before the hard bound.
const deadline = setTimeout(() => {
  process.exitCode = 1;
  lifetime.abort(Error('DEV_HOST_SMOKE_TIMEOUT'));
  console.error(`Local release host smoke timed out at ${stage}.`);
  void running?.close().catch(() => {});
  forcedExit = setTimeout(() => process.exit(1), 5000);
}, Number(values.seconds) * 1000);

async function start(): Promise<Page> {
  // No OS image fill: it runs in the background and this smoke creates no Desktop; its hashing
  // (seconds of CPU) would only compete with the browser steps' short timeouts
  running = await startDevHost({
    release: manifest.source_commit,
    artifacts,
    state,
    port: 8791,
    openBrowser: true,
    headless: true,
    signal: lifetime.signal,
    fillImages: false,
  });
  lifetime.signal.throwIfAborted();
  running.browser!.setDefaultTimeout(8000);
  running.browser!.setDefaultNavigationTimeout(8000);
  const firstPage = running.browser!.pages()[0];
  if (!firstPage) throw new Error('Expected dev host browser to open an initial page');
  return firstPage;
}

// The preload stays in the native subprocess: its local-only dispatcher must
// never replace Miniflare's own loopback RPC transport in this controller.
async function sdk(handle?: SmokePageHandle): Promise<SdkSmokeResult> {
  const active = running!;
  const program = `
let text = ''; for await (const chunk of process.stdin) text += chunk;
const input = JSON.parse(text);
const { registerAgent, createAgentClient } = await import(input.sdkUrl);
let handle = input.handle;
if (!handle) {
  const { createSigningIdentity, createWrapKeyPair, destroySigningPrivateKey } = await import(input.peerSessionUrl);
  const identity = await createSigningIdentity(), wrap = await createWrapKeyPair();
  const publicKey = Buffer.from(identity.publicKey, 'hex').toString('base64url'), wrapKey = wrap.publicKey;
  destroySigningPrivateKey(identity.privateKey); wrap.privateKey.fill(0);
  const agent = await registerAgent(input.serviceOrigin, { owner: input.owner, handle: 'local-host-smoke', publicKey, wrapKey });
  const created = await createAgentClient({ service: input.serviceOrigin, token: agent.token }).pages.create({ name: 'Local host smoke' });
  handle = { ...created, token: agent.token };
}
const agent = createAgentClient({ service: input.serviceOrigin, token: handle.token });
const [self, info] = await Promise.all([agent.self(), agent.page(handle.id).info()]);
const hubConnected = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => { agent.hub.close(); reject(new Error('AGENT_HUB_CONNECT_TIMEOUT')); }, 5000);
  const off = agent.hub.onStatus(st => {
    if (st.state === 'connected') { clearTimeout(timer); off(); agent.hub.close(); resolve(true); }
    else if (st.state === 'revoked') { clearTimeout(timer); off(); agent.hub.close(); reject(new Error('AGENT_HUB_REVOKED')); }
  });
  agent.hub.connect();
});
process.stdout.write(JSON.stringify({ handle, self, info, hubConnected }));
`;
  const result = execute(process.execPath, ['--import', active.preload, '--input-type=module', '-e', program], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    signal: lifetime.signal,
  });
  result.child.stdin?.end(JSON.stringify({
    handle,
    serviceOrigin: active.serviceOrigin,
    owner: active.owner,
    sdkUrl: pathToFileURL(join(state, 'release/dist/sdk/client.mjs')).href,
    peerSessionUrl: import.meta.resolve('@chronolog/peer-session'),
    undiciUrl: import.meta.resolve('undici'),
  }));
  return JSON.parse((await result).stdout) as SdkSmokeResult;
}

async function service(page: Page): Promise<string> {
  const active = running!;
  // Fetch inside Chromium so its certificate pin, DNS rules and real cookies
  // apply; Playwright's separate API request client does not use those rules.
  const value = await page.evaluate(async () => {
    const read = async (path: string) => {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error('LOCAL_SERVICE_READ_FAILED');
      return response.json() as Promise<Record<string, unknown>>;
    };
    return { me: await read('/auth/me'), readiness: await read('/api/readiness') };
  });
  const readiness = value.readiness as {
    serviceOrigin: string;
    creation: { available: boolean };
    build: { sourceCommit: string; compositionId: string; runtimeId: string };
  };
  assert.equal(value.me.email, active.owner);
  assert.equal(readiness.serviceOrigin, active.serviceOrigin);
  assert.equal(readiness.creation.available, true);
  assert.equal(readiness.build.sourceCommit, manifest.source_commit);
  assert.equal(readiness.build.compositionId, manifest.composition.id);
  assert.equal(readiness.build.runtimeId, manifest.runtime);
  return value.me.accountId as string;
}

async function claimAndCheck(page: Page, handle: SmokePageHandle, accountId: string): Promise<void> {
  const active = running!;
  // People get open_url (the service's page sign-in step); the browser must end on page_url.
  assert.equal(typeof handle.open_url, 'string', 'Created pages report an open_url.');
  const response = await page.goto(handle.open_url);
  assert(response?.ok(), 'The first-open link loads the page.');
  await chooseSeparateAccess(page);
  await page.waitForURL(handle.page_url);
  assert.equal(page.url(), handle.page_url, 'The first-open link ends on the page URL.');
  const { self, info, hubConnected } = await sdk(handle);
  assert.equal(hubConnected, true, 'Agent hub Durable Object must accept local agent connections.');
  assert.equal(self.account.claimed, true, 'Owner sign-in to a created page claims its agent.');
  assert.equal(info.application.id, handle.application.id);
  assert.equal(info.id, handle.id);
  assert.equal(info.owner_account_id, accountId);
  await page.goto(active.serviceOrigin + '/dashboard');
  const openLink = page.locator(`a[href="/auth/page?tendril=${handle.id}&bare=1"]`);
  await openLink.waitFor({ state: 'visible', timeout: 15_000 });
  // The account list opens the same page at its authenticated bare origin.
  stage = 'dashboard page open after owner claim';
  const barePageUrl = new URL('/', handle.page_url).href;
  await Promise.all([page.waitForURL(barePageUrl), openLink.click()]);
  await page.goto(active.serviceOrigin + '/dashboard');
}

try {
  let page = await start();
  stage = 'owner login';
  await Promise.all([
    page.waitForURL(u => u.href.startsWith(running!.serviceOrigin + '/dashboard') || u.hostname !== new URL(running!.serviceOrigin).hostname),
    page.getByRole('button', { name: 'Open test account', exact: true }).click(),
  ]);
  const accountId = await service(page);
  stage = 'packed SDK creation and browser owner claim';
  const { handle } = await sdk();
  await claimAndCheck(page, handle, accountId);
  stage = 'public release documentation and assets';
  const served = await page.evaluate(async runtime => Promise.all([
    '/docs/BUILD_AN_APP.md', `/_tendril/runtime/${runtime}/kernel.mjs`,
  ].map(async path => {
    const response = await fetch(path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
  })), manifest.runtime);
  assert(served.every(value => value.status === 200 && value.bytes > 0));
  stage = 'persistent host restart';
  await running!.close();
  running = undefined;
  page = await start();
  // Before using the freshly printed login token, prove the original session
  // cookie, account and page survived both browser and host process restarts.
  assert.equal(await service(page), accountId);
  await claimAndCheck(page, handle, accountId);
  console.log('Local release host smoke passed: verified source/composition, synthetic owner login, packed SDK creation, browser claim, public assets, and retained account/page/browser state.');
  console.log('Pairing and signed publication are qualified separately by the exact first-app kit tests.');
} catch (error) {
  // Browser errors and child diagnostics may contain private page or login URLs.
  // Print the message with URLs and credentials redacted so CI shows which check failed.
  const err = error as Error | null;
  const message = String(err?.message ?? error).replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\b(t[a-z]|tok|key|token)[_=][A-Za-z0-9_-]+/gi, '<secret>').slice(0, 600);
  console.error(`Local release host smoke failed at ${stage} (${err?.name ?? 'Error'}): ${message}`);
  process.exitCode = 1;
} finally {
  try { await running?.close(); }
  finally { await rm(state, { recursive: true, force: true }); clearTimeout(deadline); clearTimeout(forcedExit); }
}
