// Qualify the local runner with complete real release artifacts. Browser pairing
// and signed publication remain covered by the separate exact-kit first-app gate.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { startDevHost } from './dev-host.mjs';

const { values } = parseArgs({ options: { artifacts: { type: 'string' } } });
if (!values.artifacts) throw Error('Usage: node scripts/test-dev-host.mjs --artifacts /absolute/release-assets');
const artifacts = resolve(values.artifacts), execute = promisify(execFile);
const manifest = JSON.parse(await readFile(join(artifacts, 'manifest.json'), 'utf8'));
const state = await mkdtemp(join(tmpdir(), 'tendriller-dev-host-smoke-'));
const lifetime = new AbortController();
let running, stage = 'start verified host', forcedExit;
// Leave five seconds for normal browser/runtime disposal before the hard bound.
const deadline = setTimeout(() => {
  process.exitCode = 1; lifetime.abort(Error('DEV_HOST_SMOKE_TIMEOUT'));
  console.error(`Local release host smoke timed out at ${stage}.`);
  void running?.close().catch(() => {});
  forcedExit = setTimeout(() => process.exit(1), 5000);
}, 55_000);

async function start() {
  running = await startDevHost({ release: manifest.source_commit, artifacts, state, port: 8791,
    openBrowser: true, headless: true, signal: lifetime.signal });
  lifetime.signal.throwIfAborted();
  running.browser.setDefaultTimeout(8000); running.browser.setDefaultNavigationTimeout(8000);
  return running.browser.pages()[0];
}

// The preload stays in the native subprocess: its local-only dispatcher must
// never replace Miniflare's own loopback RPC transport in this controller.
async function sdk(handle) {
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
  const result = execute(process.execPath, ['--import', running.preload, '--input-type=module', '-e', program], {
    timeout: 10_000, maxBuffer: 1024 * 1024, signal: lifetime.signal,
  });
  result.child.stdin.end(JSON.stringify({ handle, serviceOrigin: running.serviceOrigin, owner: running.owner,
    sdkUrl: pathToFileURL(join(state, 'release/dist/sdk/client.mjs')).href, peerSessionUrl: import.meta.resolve('@chronolog/peer-session'), undiciUrl: import.meta.resolve('undici') }));
  return JSON.parse((await result).stdout);
}

async function onService(page, read, input) {
  // Fetch inside Chromium so its certificate pin, DNS rules and real cookies
  // apply. Home lives on a separate page origin; never resolve service routes
  // against it or replace the browser's real cookie with a synthetic API token.
  const servicePage = await page.context().newPage();
  try {
    const response = await servicePage.goto(running.serviceOrigin + '/auth/me');
    assert(response?.ok(), 'The retained browser session authenticates on the service origin.');
    return await servicePage.evaluate(read, input);
  } finally { await servicePage.close(); }
}

async function service(page) {
  const value = await onService(page, async () => {
    const read = async path => {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error('LOCAL_SERVICE_READ_FAILED');
      return response.json();
    };
    return { me: await read('/auth/me'), readiness: await read('/api/readiness') };
  });
  assert.equal(value.me.email, running.owner);
  assert.equal(value.readiness.serviceOrigin, running.serviceOrigin);
  assert.equal(value.readiness.creation.available, true);
  assert.equal(value.readiness.build.sourceCommit, manifest.source_commit);
  assert.equal(value.readiness.build.compositionId, manifest.composition.id);
  assert.equal(value.readiness.build.runtimeId, manifest.runtime);
  return value.me.accountId;
}

async function home(page, accountId) {
  // /dashboard redirects through page sign-in and may commit more than one
  // navigation. Wait for the actual Home UI rather than an intermediate URL.
  await page.getByRole('tablist', { name: 'Home sections', exact: true }).waitFor({ state: 'visible' });
  assert(new URL(page.url()).hostname.endsWith('.pages.localhost'), 'The owner reaches the local Home page origin.');
  const overview = await page.evaluate(async () => {
    const response = await fetch('./_tendril/account/overview', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error('LOCAL_HOME_READ_FAILED');
    return response.json();
  });
  assert.equal(overview.account.id, accountId, 'Home is authenticated to the same owner.');
  assert.equal(overview.serviceOrigin, running.serviceOrigin);
}

async function claimAndCheck(page, handle, accountId) {
  // People get open_url (the service's page sign-in step); the browser must end on page_url.
  assert.equal(typeof handle.open_url, 'string', 'Created pages report an open_url.');
  const response = await page.goto(handle.open_url);
  assert(response?.ok(), 'The first-open link loads the page.');
  assert.equal(page.url(), handle.page_url, 'The first-open link ends on the page URL.');
  const { self, info, hubConnected } = await sdk(handle);
  assert.equal(hubConnected, true, 'Agent hub Durable Object must accept local agent connections.');
  assert.equal(self.account.claimed, true, 'Owner sign-in to a created page claims its agent.');
  assert.equal(info.application.id, handle.application.id);
  assert.equal(info.id, handle.id); assert.equal(info.owner_account_id, accountId);
  await page.goto(running.serviceOrigin + '/dashboard');
  await home(page, accountId);
  const homeUrl = page.url();
  const openLink = page.locator(`a[href="${handle.open_url}"]`).first();
  await openLink.waitFor({ state: 'visible', timeout: 15_000 });
  // Home keeps itself open while its real page card enters the service's
  // first-open sign-in route in a new tab.
  stage = 'Home page open after owner claim';
  const [opened] = await Promise.all([page.context().waitForEvent('page'), openLink.click()]);
  try {
    await opened.waitForURL(handle.page_url);
    assert.equal(opened.url(), handle.page_url, 'Home opens the exact claimed page.');
    assert.equal(page.url(), homeUrl, 'Opening a page preserves Home.');
  } finally { await opened.close(); }
}

try {
  let page = await start();
  stage = 'owner login';
  const [login] = await Promise.all([
    page.waitForResponse(response => response.url() === running.serviceOrigin + '/auth/test' && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Open test account', exact: true }).click(),
  ]);
  assert.equal(login.status(), 303, 'The ordinary owner login accepts the private test token.');
  const accountId = await service(page);
  await home(page, accountId);
  stage = 'packed SDK creation and browser owner claim';
  const { handle } = await sdk();
  await claimAndCheck(page, handle, accountId);
  stage = 'public release documentation and assets';
  const served = await onService(page, async runtime => Promise.all([
    '/docs/BUILD_AN_APP.md', `/_tendril/runtime/${runtime}/kernel.mjs`,
  ].map(async path => {
    const response = await fetch(path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
  })), manifest.runtime);
  assert(served.every(value => value.status === 200 && value.bytes > 0));
  stage = 'persistent host restart';
  await running.close(); running = undefined;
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
  const message = String(error?.message ?? error).replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\b(t[a-z]|tok|key|token)[_=][A-Za-z0-9_-]+/gi, '<secret>').slice(0, 600);
  console.error(`Local release host smoke failed at ${stage} (${error?.name ?? 'Error'}): ${message}`);
  process.exitCode = 1;
} finally {
  try { await running?.close(); }
  finally { await rm(state, { recursive: true, force: true }); clearTimeout(deadline); clearTimeout(forcedExit); }
}
