import { devices, expect, test, webkit, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentClient } from '../../dist/sdk/client.mjs';
import { newAgentSigner, publishAssetGraph, registrationKey, registrationWrapKey, type AgentSigner } from './publication-helpers';
import { staging, stagingSession } from './staging-session';

/** A page plus the token and shared signing key of the one synthetic agent that created it. */
type Handle = { id: string; page_url: string; api: string; token: string; application: { id: string }; signer: AgentSigner };
const client = (handle: Handle) => createAgentClient({ service: staging, token: handle.token }).page(handle.id, { applicationId: handle.application.id });
const handles: Handle[] = [];
const createAttempts: number[] = [];
let owner: Awaited<ReturnType<typeof stagingSession>>;

test.beforeAll(async () => { owner = await stagingSession(); });
test.beforeEach(async ({ context }) => { await owner.signIn(context); });
async function cleanPages() {
  const failed = await Promise.all(handles.map(async handle => {
    const remove = async (url: string, gone: number) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(5_000),
            headers: { Authorization: `Bearer ${handle.token}` } });
          // A deleted page (404) or revoked agent (401) is already cleaned up.
          if (response.ok || response.status === gone) return true;
        } catch { /* Retry a lost deletion response with the same handle. */ }
        if (attempt < 2) await delay(500);
      }
      return false;
    };
    // Each test page has its own agent; revoke it after deleting its only page.
    return await remove(handle.api, 404) && await remove(`${staging}/api/agent`, 401) ? null : handle;
  }));
  handles.splice(0, handles.length, ...failed.filter((handle): handle is Handle => handle !== null));
}
test.afterEach(async () => {
  await cleanPages();
  expect(handles.map(handle => handle.id), 'staging test pages pending cleanup').toEqual([]);
});
test.afterAll(async () => {
  await cleanPages();
  owner?.close();
  expect(handles.map(handle => handle.id), 'staging test pages pending final cleanup').toEqual([]);
});

async function createPage(name: string, intendedOwner = owner.email): Promise<Handle> {
  // Staging allows five creations per minute per runner IP.
  if (createAttempts.length === 5) {
    const first = createAttempts.shift()!;
    await delay(Math.max(0, first + 61_000 - Date.now()));
  }
  createAttempts.push(Date.now());
  const failure = async (step: string, response: Response) => {
    const body = await response.json().catch(() => null);
    const reason = body?.error?.message;
    return new Error(`${step} returned HTTP ${response.status}${typeof reason === 'string' ? ` (${reason})` : ''}`);
  };
  const signer = await newAgentSigner(), publicKey = registrationKey(signer);
  const registered = await fetch(`${staging}/api/agents`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: intendedOwner, handle: 'staging-acceptance', publicKey, wrapKey: registrationWrapKey() }) });
  if (registered.status !== 201) throw await failure('Agent registration', registered);
  const { token } = await registered.json() as { token: string };
  const response = await fetch(`${staging}/api/agent/pages`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name }) });
  if (response.status !== 201) {
    const error = await failure('Page creation', response);
    await fetch(`${staging}/api/agent`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    throw error;
  }
  const handle = { ...await response.json(), token, signer } as Handle;
  handles.push(handle);
  expect(new URL(handle.api).origin).toBe(staging);
  return handle;
}

async function openHoldingPage(page: Page, handle: Handle) {
  await page.goto(handle.page_url);
  await expect(page.getByRole('heading')).toHaveText(/is getting ready/);
  expect(new URL(page.url()).origin).toBe(new URL(handle.page_url).origin);
}

function publish(handle: Handle, name: string) {
  return publishAssetGraph(client(handle).peers, handle.signer, {
    'index.html': { type: 'text/html', body: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Staging test</title><main><h1>${name}</h1></main></html>` },
  });
}

test('ChatGPT client can link and revoke its account through the live OAuth issuer', async ({ page }) => {
  const clientId = 'https://chatgpt.com/oauth/client.json';
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const resource = `${staging}/mcp`;
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, resource, state,
    response_type: 'code', scope: 'tendrils:list applications:read', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  await page.goto(`${staging}/oauth/authorize?${params}`);
  await expect(page.getByRole('heading', { name: 'Connect ChatGPT' })).toBeVisible();
  let redirect = '';
  await page.route(url => url.origin === staging && url.pathname === '/oauth/authorize', async route => {
    const response = await route.fetch({ maxRedirects: 0 });
    redirect = response.headers().location ?? '';
    // Preserve the real browser's cross-origin form redirect without sending a
    // synthetic account's authorization code to ChatGPT.
    await route.fulfill({ response, headers: { ...response.headers(), location: redirectUri } });
  });
  await page.route(redirectUri, route => route.fulfill({ contentType: 'text/plain', body: 'Staging OAuth callback captured' }));
  const returned = page.waitForURL(redirectUri);
  await page.getByRole('button', { name: 'Allow access' }).click();
  await returned;
  const callback = new URL(redirect);
  expect(callback.origin + callback.pathname).toBe(redirectUri);
  expect(callback.searchParams.get('state') === state && callback.searchParams.get('iss') === staging && callback.searchParams.has('code')).toBe(true);

  const exchange = await page.request.post(`${staging}/oauth/token`, { form: {
    grant_type: 'authorization_code', client_id: clientId, resource, redirect_uri: redirectUri,
    code: callback.searchParams.get('code')!, code_verifier: verifier,
  } });
  expect(exchange.status()).toBe(200);
  const { access_token: access } = await exchange.json();
  const profile = () => page.request.post(resource, { headers: { Authorization: `Bearer ${access}` },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_profile', arguments: {} } } });
  const linked = await profile();
  expect(linked.status()).toBe(200);
  expect((await linked.json()).result.structuredContent.id).toBeTruthy();

  await page.goto(`${staging}/oauth/connections`);
  await page.getByRole('button', { name: 'Revoke authorization' }).click();
  await expect(page.getByText(/Revoked or expired/)).toBeVisible();
  expect((await profile()).status()).toBe(401);
});

test('owner claim, reconnect for pushed first publication and live invitations', async ({ page, browser }) => {
  const handle = await createPage('First publication');
  const anonymous = await browser.newContext();
  try {
    const response = await anonymous.request.get(handle.page_url, { maxRedirects: 0 });
    expect(response.status()).toBe(302);
    expect(new URL(response.headers().location, handle.page_url).origin).toBe(staging);
  } finally {
    await anonymous.close();
  }

  let connections = 0, checks = 0;
  const messages: Array<string | Buffer> = [];
  await page.routeWebSocket(url => url.pathname.endsWith('/_tendril/publication-ready'), route => {
    if (++connections === 1) return route.close({ code: 1011 });
    route.connectToServer().onMessage(message => {
      messages.push(message);
      route.send(message);
    });
  });
  await page.route(url => url.pathname.endsWith('/_tendril/publication-ready'), route => {
    checks++;
    return route.fulfill({ status: 503 });
  });
  const failure = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/_tendril/publication-ready')
    && response.request().method() === 'HEAD' && response.status() === 503);
  await openHoldingPage(page, handle);
  await failure;
  await expect.poll(() => connections).toBe(2);
  const peers = client(handle).peers;
  const release = await publish(handle, 'First signed release');
  await expect(page.getByRole('heading', { name: 'First signed release' })).toBeVisible({ timeout: 10_000 });
  expect(messages.map(value => JSON.parse(String(value)).current)).toContain(1);
  expect(messages.every(value => JSON.parse(String(value)).type === 'publication')).toBe(true);
  expect(checks).toBe(1);
  expect(await peers.publication()).toEqual(release);

  // Each connection of a device has its own instance (docs/MULTI_TAB.md).
  const agentInstance = 'tab-agentaaaa', browserInstance = 'tab-browserbb';
  const agentPeerId = handle.signer.publicKey, browserPeerId = (await newAgentSigner()).publicKey;
  const listener = peers.listenInvitations(agentPeerId, { instance: agentInstance });
  try {
    await listener.ready;
    await page.evaluate(async ({ agentInstance, browserInstance, agentPeerId, browserPeerId }) => {
      const peers = (window as any).tendril.host.peers;
      const browserListener = peers.listenInvitations(browserPeerId, { instance: browserInstance });
      (window as any).browserInvitation = browserListener.invitations[Symbol.asyncIterator]().next();
      await browserListener.ready;
      await peers.invite(agentPeerId, { channel: 'from-browser', requesterPeerId: browserPeerId, requesterInstance: browserInstance }, { instance: agentInstance });
    }, { agentInstance, browserInstance, agentPeerId, browserPeerId });
    const incoming = await listener.invitations[Symbol.asyncIterator]().next();
    expect(incoming.value).toMatchObject({ channel: 'from-browser', requesterPeerId: browserPeerId, requesterInstance: browserInstance });
    await peers.invite(browserPeerId, { channel: 'from-agent', requesterPeerId: agentPeerId, requesterInstance: agentInstance }, { instance: browserInstance });
    expect(await page.evaluate(async () => (await (window as any).browserInvitation).value))
      .toMatchObject({ channel: 'from-agent', requesterPeerId: agentPeerId, requesterInstance: agentInstance });
  } finally {
    listener.close();
  }

  const canonicalBase = await page.evaluate(() => (window as any).tendril.identity.base);
  await publish(handle, 'Second signed release');
  await expect(page.getByRole('heading')).toHaveText('Second signed release', { timeout: 15_000 });
  await page.reload();
  await expect(page.getByRole('heading')).toHaveText('Second signed release');
  expect(await page.evaluate(() => (window as any).tendril.publication.pinned)).toBe(false);

  // Only an explicitly versioned URL retains the old release. Its standard menu
  // must still offer a return to the latest selected release.
  await page.goto(new URL(`_publications/${release.version}/`, canonicalBase).href);
  await expect(page.getByRole('heading')).toHaveText('First signed release');
  expect(await page.evaluate(() => (window as any).tendril.publication.pinned)).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading')).toHaveText('First signed release');
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.getByRole('link', { name: 'Open latest version' }).click();
  await expect(page.getByRole('heading')).toHaveText('Second signed release');
});

test('signed page origins isolate storage and reject sibling participant requests', async ({ page, context }) => {
  const a = await createPage('Origin one'), b = await createPage('Origin two');
  const other = await context.newPage();
  await openHoldingPage(page, a);
  await openHoldingPage(other, b);
  await publish(a, 'Origin one');
  await publish(b, 'Origin two');
  await expect(page.getByRole('heading', { name: 'Origin one', exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(other.getByRole('heading', { name: 'Origin two', exact: true })).toBeVisible({ timeout: 25_000 });
  expect(new URL(page.url()).origin).not.toBe(new URL(other.url()).origin);
  await page.evaluate(() => localStorage.setItem('isolation-proof', 'from-a'));
  expect(await other.evaluate(() => localStorage.getItem('isolation-proof'))).toBeNull();

  const endpoint = `${b.page_url}_tendril/sync/control`;
  const blocked = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST');
  await page.evaluate(async ({ endpoint, applicationId }) => {
    await fetch(endpoint, { method: 'POST', credentials: 'include', mode: 'no-cors', body: new Uint8Array([0xa0]) }).catch(() => {});
  }, { endpoint, applicationId: b.application.id });
  expect((await blocked).status()).toBe(403);
});

test('Chronolog SQL peers share guarded changes, recover and reopen through the live host', async ({ page }) => {
  const consumer = process.env.E2E_CHRONOLOG_CONSUMER;
  test.skip(!consumer, 'Install an exact --sql-native Chronolog archive and set E2E_CHRONOLOG_CONSUMER');
  const { runStagingSql } = await import('./staging-sql');
  const handle = await createPage('Chronolog shared task board');
  await openHoldingPage(page, handle);
  await runStagingSql({ consumer: consumer!, handle, page, peers: client(handle).peers });
});

test('field inspection keeps a photo and notes through offline reload and reconnect', async ({ page, context }) => {
  const { readFile } = await import('node:fs/promises');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (new URL(response.url()).pathname.endsWith('/inspection.mjs') && !response.ok()) errors.push(`Inspection module HTTP ${response.status()}`);
  });
  const handle = await createPage('Field inspection');
  await openHoldingPage(page, handle);
  await publishAssetGraph(client(handle).peers, handle.signer, {
    'index.html': { type: 'text/html', body: await readFile('test/e2e/specimens/inspection.html', 'utf8') },
    'inspection.mjs': { type: 'text/javascript', body: await readFile('test/e2e/specimens/inspection.mjs', 'utf8') },
  });
  await expect(page.getByRole('heading', { name: 'Field inspection', exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('main')).toHaveAttribute('data-ready', 'true', { timeout: 10_000 }).catch(error => {
    throw new Error(`Inspection UI failed to start: ${errors.join('; ') || 'no browser error recorded'}`, { cause: error });
  });
  const status = page.locator('#result');
  await page.getByRole('button', { name: 'Keep this page available offline' }).click();
  await expect(status).toHaveText('This page is available offline.', { timeout: 25_000 });
  await context.setOffline(true);
  try {
    await page.getByLabel('Inspection notes').fill('Left hinge needs inspection');
    await page.getByLabel('Evidence photo').setInputFiles({ name: 'hinge.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64') });
    await page.getByRole('button', { name: 'Save draft on this device' }).click();
    await expect(status).toHaveText('Draft saved on this device.');
    await page.reload();
    await expect(page.getByLabel('Inspection notes')).toHaveValue('Left hinge needs inspection');
    await expect(page.getByRole('img', { name: 'Inspection evidence' })).toBeVisible();
    await expect.poll(() => page.locator('#preview').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(status).toHaveText('Restored your local draft.');
  } finally {
    await context.setOffline(false);
  }
  await page.reload();
  await expect(page.getByLabel('Inspection notes')).toHaveValue('Left hinge needs inspection');
  await page.getByLabel('Evidence photo').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Not a photo') });
  await page.getByRole('button', { name: 'Save draft on this device' }).click();
  await expect(status).toHaveText('Choose a PNG or JPEG under 512 KB.');
  await page.reload();
  await expect(page.getByLabel('Inspection notes')).toHaveValue('Left hinge needs inspection');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export saved draft' }).click();
  const exported = await (await download).path();
  expect(exported).toBeTruthy();
  await page.getByRole('button', { name: 'Discard local draft' }).click();
  await page.reload();
  await expect(page.getByLabel('Inspection notes')).toBeEmpty();
  await expect(page.getByRole('img', { name: 'Inspection evidence' })).toBeHidden();
  await page.getByLabel('Restore exported draft').setInputFiles(exported!);
  await expect(status).toHaveText('Exported draft restored on this device.');
  await expect(page.getByLabel('Inspection notes')).toHaveValue('Left hinge needs inspection');
  await expect.poll(() => page.locator('#preview').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await context.grantPermissions(['camera'], { origin: new URL(handle.page_url).origin });
  await page.getByRole('button', { name: 'Take evidence photo' }).click();
  await expect(status).toHaveText('Photo captured. Save the draft to keep it on this device.').catch(async error => {
    throw new Error(`Virtual camera failed: ${await status.getAttribute('data-camera-error') || 'no error recorded'}`, { cause: error });
  });
  expect(await page.locator('#preview').getAttribute('src')).toMatch(/^data:image\/jpeg/);
  await expect.poll(() => page.evaluate(() => (window as any).tendril.sensors.status().active)).not.toContain('camera');
  await page.getByRole('button', { name: 'Save draft on this device' }).click();
  await expect(status).toHaveText('Draft saved on this device.');
  await page.reload();
  expect(await page.locator('#preview').getAttribute('src')).toMatch(/^data:image\/jpeg/);
  await page.getByRole('button', { name: 'Discard local draft' }).click();
});

test('private intake permits corrections and releases only a reviewed aggregate to a separate audience', async ({ page, browser }) => {
  const consumer = process.env.E2E_CHRONOLOG_CONSUMER;
  test.skip(!consumer, 'Install an exact --sql-native Chronolog archive and set E2E_CHRONOLOG_CONSUMER');
  const { runStagingSql } = await import('./staging-sql');
  const handle = await createPage('Private intake');
  await openHoldingPage(page, handle);
  const outsider = await stagingSession();
  const context = await browser.newContext();
  try {
    await outsider.signIn(context);
    const response = await context.request.get(handle.page_url);
    expect(response.status()).toBe(403);
    const summary = await runStagingSql({ consumer: consumer!, handle, page, peers: client(handle).peers, privateIntake: true });
    expect(summary).toEqual({ count: 1, revision: 2 });
    const shared = await createPage('Reviewed intake summary', outsider.email);
    const display = await context.newPage();
    await openHoldingPage(display, shared);
    await publishAssetGraph(client(shared).peers, shared.signer, {
      'index.html': { type: 'text/html', body: '<!doctype html><html lang="en"><head><title>Reviewed results</title></head><body><h1>Reviewed results</h1><p id="count"></p><script type="module" src="./results.mjs"></script></body></html>' },
      'results.mjs': { type: 'text/javascript', body: `const summary = ${JSON.stringify(summary)}; document.querySelector("#count").textContent = \`Responses received: \${summary.count} · Reviewed revision \${summary.revision}\`;` },
    });
    await expect(display.getByText('Responses received: 1 · Reviewed revision 2')).toBeVisible({ timeout: 25_000 });
    expect(shared.application.id).not.toBe(handle.application.id);
    expect(await display.locator('body').textContent()).not.toContain('Corrected private answer');
    const result = await context.request.get(new URL('results.mjs', display.url()).href);
    expect(await result.text()).not.toContain('private answer');
  } finally {
    await context.close();
    await cleanPages();
    outsider.close();
  }
});

test('mobile inspection keeps drafts across connectivity loss and offers camera fallback', async ({ browser }) => {
  test.skip(process.env.E2E_MOBILE_MATRIX !== '1', 'Install Chromium and WebKit and set E2E_MOBILE_MATRIX=1');
  const { readFile } = await import('node:fs/promises');
  const handle = await createPage('Mobile inspection');
  const mobileWebKit = await webkit.launch({ args: [], executablePath: process.env.E2E_WEBKIT_EXECUTABLE_PATH || undefined });
  try {
    const android = await browser.newContext({ ...devices['Pixel 7'] });
    const iphone = await mobileWebKit.newContext({ ...devices['iPhone 14'] });
    try {
      for (const context of [android, iphone]) {
        await owner.signIn(context);
        await context.addInitScript(() => {
          if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
            throw new DOMException('Permission denied by the test device', 'NotAllowedError');
          };
        });
      }
      const pages = await Promise.all([android.newPage(), iphone.newPage()]);
      await Promise.all(pages.map(page => openHoldingPage(page, handle)));
      await publishAssetGraph(client(handle).peers, handle.signer, {
        'index.html': { type: 'text/html', body: await readFile('test/e2e/specimens/inspection.html', 'utf8') },
        'inspection.mjs': { type: 'text/javascript', body: await readFile('test/e2e/specimens/inspection.mjs', 'utf8') },
      });
      for (const [index, page] of pages.entries()) {
        await expect(page.locator('main')).toHaveAttribute('data-ready', 'true', { timeout: 25_000 });
        await page.getByRole('button', { name: 'Take evidence photo' }).tap();
        await expect(page.locator('#result')).toHaveText('Could not take a photo. You can choose an image instead.');
        await page.getByLabel('Evidence photo').setInputFiles({ name: 'inspection.png', mimeType: 'image/png',
          buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64') });
        const draft = `Mobile draft ${index + 1}`;
        await page.getByLabel('Inspection notes').fill(draft);
        await page.context().setOffline(true);
        try {
          await page.getByRole('button', { name: 'Save draft on this device' }).tap();
          await expect(page.locator('#result')).toHaveText('Draft saved on this device.');
        } finally { await page.context().setOffline(false); }
        await page.reload();
        await expect(page.getByLabel('Inspection notes')).toHaveValue(draft);
        await expect(page.getByRole('img', { name: 'Inspection evidence' })).toBeVisible();
      }
    } finally { await Promise.all([android.close(), iphone.close()]); }
  } finally { await mobileWebKit.close(); }
});

for (const isPrivate of [false, true]) {
  test(`real Chromium SQL: ${isPrivate ? 'private intake correction' : 'shared checklist and reopen'}`, async ({ page, browser }) => {
    const consumer = process.env.E2E_CHRONOLOG_CONSUMER;
    test.skip(!consumer, 'Requires the pinned Chronolog v2 session consumer');
    const { openBrowserSqlSpecimen } = await import('./staging-browser-sql');
    const handle = await createPage(isPrivate ? 'Browser intake' : 'Browser checklist');
    const secondContext = await browser.newContext();
    const guest = await stagingSession();
    try {
      await guest.signIn(secondContext);
      const second = await secondContext.newPage();
      await openHoldingPage(page, handle);
      const invitation = await fetch(`${handle.api}/links`, { method: 'POST',
        headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'guest', label: 'Acceptance guest' }) });
      expect(invitation.status).toBe(201);
      const { url: guestUrl } = await invitation.json();
      await second.goto(guestUrl);
      await expect(second.getByRole('heading')).toHaveText(/is getting ready/, { timeout: 20_000 });
      const fixture = await test.step('Publish and open browser SQL peers', () => openBrowserSqlSpecimen({ consumer: consumer!,
        peers: client(handle).peers, pageUrl: handle.page_url, applicationId: handle.application.id,
        pages: [page, second], isPrivate, guestAccount: guest.id }));
      async function expectReplication(source: Page, target: Page, text: string) {
        try {
          await expect(source.locator('#status')).toHaveText(
            /Applied here|Shared with another device/, { timeout: 15_000 });
          await expect(target.getByText(text)).toBeVisible({ timeout: 15_000 });
        } catch (error) {
          const status = (peer: Page) => peer.locator('#status').textContent({ timeout: 1_000 }).catch(() => 'unavailable');
          const [sender, receiver] = await Promise.all([status(source), status(target)]);
          throw new Error(`Replication did not become visible. Sender: ${sender}. Receiver: ${receiver}.`, { cause: error });
        }
      }
      if (isPrivate) {
        await page.getByRole('textbox', { name: 'Your answer' }).fill('First answer');
        await page.getByRole('button', { name: 'Save answer' }).click();
        await expectReplication(page, second, 'Current answer: First answer');
        await expect(second.getByRole('textbox', { name: 'Your answer' })).toHaveCount(0);
        await page.getByRole('textbox', { name: 'Your answer' }).fill('Corrected answer');
        await page.getByRole('button', { name: 'Save answer' }).click();
        await expectReplication(page, second, 'Current answer: Corrected answer');
      } else {
        await page.getByLabel('Task title').fill('Check the spare tire');
        await page.getByRole('button', { name: 'Add task' }).click();
        await expectReplication(page, second, 'Check the spare tire · Open');
        await second.getByRole('button', { name: 'Claim task' }).click();
        await expectReplication(second, page, 'Check the spare tire · Claimed by a teammate');
        await expect(page.getByRole('button', { name: 'Claim task' })).toBeDisabled();
        await second.getByRole('button', { name: 'Complete task' }).click();
        await expectReplication(second, page, 'Check the spare tire · Done');
        await secondContext.setOffline(true);
        await page.getByLabel('Task title').fill('Check the jack');
        await expect(page.getByText('Draft saved on this device.')).toBeVisible();
        const reopened = await fixture.reopenFirst();
        await expect(reopened.getByText('Check the spare tire · Done')).toBeVisible();
        await expect(reopened.getByLabel('Task title')).toHaveValue('Check the jack');
        await expect(reopened.getByText('Restored draft from this device. It has not been submitted.')).toBeVisible();
        await reopened.getByRole('button', { name: 'Add task' }).click();
        await expect(reopened.getByText('Check the jack · Open')).toBeVisible();
        await expect(reopened.getByRole('status').first()).toHaveText('Applied here. Waiting for another device to retain the change.');
        await secondContext.setOffline(false);
        await fixture.reconnect();
        await expectReplication(reopened, second, 'Check the jack · Open');
        await expect(reopened.getByRole('status').first()).toHaveText('Shared with another device.', { timeout: 15_000 });
      }
    } finally {
      await secondContext.close();
      guest.close();
    }
  });
}
