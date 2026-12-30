import { expect, test, type Page } from '@playwright/test';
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
          console.warn('Staging cleanup', gone === 404 ? 'page' : 'agent', attempt + 1, response.status);
        } catch (error) {
          console.warn('Staging cleanup', gone === 404 ? 'page' : 'agent', attempt + 1,
            error instanceof Error ? error.name : 'request error');
        }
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

/** A published page shows its HTML before the runtime, which comes from the shared static origin, has run. */
const runtimeRan = (page: Page) => page.waitForFunction(() => 'tendril' in window);

/** What a page had when its menu did not come up, without the page's key. */
async function menuState(page: Page): Promise<string> {
  const state = await page.evaluate(async () => {
    const at = window as unknown as { tendril?: { identity?: { role?: string } }; __TENDRIL__?: { sharedRuntimeBase?: string } };
    const base = at.__TENDRIL__?.sharedRuntimeBase;
    const load = base ? await import(new URL('utility.mjs', base).href).then(() => 'loads', error => String(error)) : 'no shared runtime';
    return JSON.stringify({ role: at.tendril?.identity?.role, runtime: Boolean(at.tendril), load, sw: navigator.serviceWorker.controller !== null,
      menu: document.querySelector('tendril-utility') !== null,
      buttons: [...document.querySelector('tendril-utility')?.shadowRoot?.querySelectorAll('nav button') ?? []].map(button => [button.getAttribute('aria-label'), (button as HTMLElement).hidden]),
      resources: performance.getEntriesByType('resource').map(entry => entry.name).filter(name => /utility|tendril\.js/u.test(name)) });
  });
  return state.replace(/\/s\/[a-z2-7]+/gu, '/s/…');
}

async function openHoldingPage(page: Page, handle: Handle) {
  await page.goto(handle.page_url);
  await expect(page.getByRole('heading')).toHaveText(/is getting ready/);
  expect(new URL(page.url()).origin).toBe(new URL(handle.page_url).origin);
}

function publish(handle: Handle, name: string) {
  return publishAssetGraph(client(handle), {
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
  await page.getByRole('radio', { name: /Only pages I pick/ }).check();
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
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { command: 'tendril account show' } } } });
  const linked = await profile();
  expect(linked.status()).toBe(200);
  expect(JSON.parse((await linked.json()).result.structuredContent.stdout).id).toBeTruthy();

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

  const said: string[] = [];
  page.on('console', message => { if (message.type() === 'warning' || message.type() === 'error') said.push(message.text()); });
  page.on('pageerror', error => said.push(String(error)));
  // The console says a request failed, not which one; the address alone, without what it was asked with
  page.on('response', response => {
    if (response.status() >= 500) said.push(`${response.status()} ${new URL(response.url()).host}${new URL(response.url()).pathname}`);
  });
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
  const release = await publish(handle, 'First signed release');
  await expect(page.getByRole('heading', { name: 'First signed release' })).toBeVisible({ timeout: 10_000 });
  expect(messages.map(value => JSON.parse(String(value)).current)).toContain(1);
  expect(messages.every(value => JSON.parse(String(value)).type === 'publication')).toBe(true);
  expect(checks).toBe(1);
  expect((await client(handle).info() as { version?: { current?: number } }).version?.current).toBe(release.version);

  await runtimeRan(page);
  expect(await page.evaluate(() => 'peers' in (window as unknown as { tendril: { host: Record<string, unknown> } }).tendril.host)).toBe(false);

  const canonicalBase = await page.evaluate(() => (window as unknown as { tendril: { identity: { base: string } } }).tendril.identity.base);
  await publish(handle, 'Second signed release');
  await expect(page.getByRole('heading')).toHaveText('Second signed release', { timeout: 15_000 });
  await page.reload();
  await expect(page.getByRole('heading')).toHaveText('Second signed release');
  await runtimeRan(page);
  expect(await page.evaluate(() => (window as unknown as { tendril: { publication: { pinned: boolean } } }).tendril.publication.pinned)).toBe(false);

  // Only an explicitly versioned URL retains the old release. Its standard menu
  // must still offer a return to the latest selected release.
  await page.goto(new URL(`_publications/${release.version}/`, canonicalBase).href);
  await expect(page.getByRole('heading')).toHaveText('First signed release');
  await runtimeRan(page);
  expect(await page.evaluate(() => (window as unknown as { tendril: { publication: { pinned: boolean } } }).tendril.publication.pinned)).toBe(true);
  // Scripts the served page has beyond what was published, e.g. ones the host's CDN adds
  console.log('module scripts:', await page.evaluate(() => [...document.querySelectorAll('script[type="module"]')].map(script => (script as HTMLScriptElement).src.replace(/\/s\/[a-z2-7]+/gu, '/s/…') || 'inline').join(' ') || 'none'));
  await page.reload();
  await expect(page.getByRole('heading')).toHaveText('First signed release');
  // The button's name says as well that there is a newer version
  await page.getByRole('button', { name: /^Page options/ }).click().catch(async error => {
    console.log(await menuState(page).catch(String), JSON.stringify(said).replace(/\/s\/[a-z2-7]+/gu, '/s/…'));
    throw error;
  });
  await page.getByRole('link', { name: 'Open latest version' }).click();
  await expect(page.getByRole('heading')).toHaveText('Second signed release');
});
