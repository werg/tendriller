import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';

export interface ReviewAccess {
  origin: string;
  accountId: string;
  url: string;
  tokenSha256: string;
  expiresAt?: number;
  loginUrl: string;
  code: string;
  [key: string]: unknown;
}

export interface AuthorizedReview {
  token: string;
  refreshToken: string | null;
  page: Page;
  clientId: string;
  resource: string;
}

export function readReviewAccess(path: string): ReviewAccess {
  const record = JSON.parse(readFileSync(path, 'utf8')) as {
    origin: string;
    accountId: string;
    url: string;
    tokenSha256: string;
    expiresAt?: number;
    [key: string]: unknown;
  };
  const origin = new URL(record.origin);
  if (origin.origin !== record.origin || origin.protocol !== 'https:' || !/^test_[a-f0-9]{32}$/.test(record.accountId)) {
    throw Error('Use a dedicated test-account record on an exact HTTPS origin');
  }
  const saved = new URL(record.url);
  const code = new URLSearchParams(saved.hash.slice(1)).get('token');
  if (
    saved.username || saved.password || saved.search || saved.origin !== origin.origin || saved.pathname !== '/auth/test' ||
    !/^[A-Za-z0-9_-]{43}$/.test(code ?? '') ||
    createHash('sha256').update(code!).digest('hex') !== record.tokenSha256
  ) {
    throw Error('Private test-account credentials are inconsistent');
  }
  return { ...record, loginUrl: origin.origin + '/auth/test', code: code! };
}

/** Static password form and real PKCE consent; authorization codes never leave this test's callback interceptor. */
export async function authorizeReview(
  context: BrowserContext,
  access: ReviewAccess,
  { step = () => {} }: { step?: (label: string) => void } = {},
): Promise<AuthorizedReview> {
  const page = await context.newPage();
  const origin = access.origin;
  step('open reviewer login');
  const login = await page.goto(access.loginUrl);
  if (!login?.ok()) throw Object.assign(Error('Reviewer login unavailable'), { status: login?.status() });
  await page.locator('input[name="token"]').fill(access.code);
  step('submit reviewer login');
  const [submitted] = await Promise.all([
    page.waitForResponse((response) => response.url() === access.loginUrl && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Open test account' }).click(),
  ]);
  if (submitted.status() !== 303) throw Object.assign(Error('Reviewer login rejected'), { status: submitted.status() });
  step('open reviewer account pages');
  await page.waitForURL((url) => url.origin === origin && ['/dashboard/pages', '/dashboard/access'].includes(url.pathname));
  if (new URL(page.url()).pathname === '/dashboard/access') {
    const more = page.locator('details.access-more > summary');
    if (await more.count()) await more.click();
    await page.getByRole('button', { name: 'Manage each page separately', exact: true }).click();
    await page.waitForURL((url) => url.origin === origin && url.pathname === '/dashboard/pages');
  }
  step('discover OAuth resource');
  const discovery = await context.request.get(origin + '/.well-known/oauth-protected-resource/mcp');
  if (!discovery.ok()) throw Error('Protected resource discovery failed');
  const metadata = (await discovery.json()) as { resource?: string; scopes_supported?: string[] };
  const resource = origin + '/mcp';
  if (metadata.resource !== resource || !Array.isArray(metadata.scopes_supported)) throw Error('Unexpected OAuth resource');
  const clientId = 'https://chatgpt.com/oauth/client.json';
  const callbackUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const verifier = randomBytes(32).toString('base64url');
  const state = randomUUID();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUri,
    resource,
    state,
    response_type: 'code',
    scope: metadata.scopes_supported.join(' '),
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  let redirect: string | undefined;
  await page.route((url) => url.origin === origin && url.pathname === '/oauth/authorize', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    redirect = response.headers().location;
    await route.fulfill({ response, headers: { ...response.headers(), location: callbackUri } });
  });
  await page.route(
    (url) => url.origin + url.pathname === callbackUri,
    (route) => route.fulfill({ contentType: 'text/plain', body: 'OAuth consent completed. Preparing the live MCP walkthrough.' }),
  );
  step('open OAuth consent');
  await page.goto(origin + '/oauth/authorize?' + params);
  step('approve OAuth consent');
  const accessChoice = page.getByRole('radio', { name: /Only pages I pick/ });
  if (await accessChoice.count()) await accessChoice.check();
  await page.getByRole('button', { name: 'Allow access' }).click();
  await page.waitForURL(callbackUri);
  const callback = new URL(redirect ?? '');
  if (callback.origin + callback.pathname !== callbackUri || callback.searchParams.get('state') !== state || callback.searchParams.get('iss') !== origin) {
    throw Error('OAuth callback binding did not verify');
  }
  step('exchange OAuth authorization code');
  const response = await context.request.post(origin + '/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      client_id: clientId,
      resource,
      redirect_uri: callbackUri,
      code: callback.searchParams.get('code') ?? '',
      code_verifier: verifier,
    },
  });
  if (!response.ok()) throw Object.assign(Error('PKCE token exchange failed'), { status: response.status() });
  const result = (await response.json()) as { access_token: string; refresh_token?: string | null };
  return { token: result.access_token, refreshToken: result.refresh_token ?? null, page, clientId, resource };
}

/**
 * A fresh access token for the same OAuth grant. Access tokens live minutes (OAUTH_CONFIG_JSON `accessTokenTtlSeconds`,
 * 60 to 600 s) and a run installs, builds, publishes and admits devices before its first MCP call, so the MCP phase
 * starts from a new token instead of the aging one. The grant (`sid`) and its key unwrapping are unchanged. A client
 * the host does not allow to refresh gets no refresh token and keeps the token it has.
 */
export async function renewReviewToken(
  context: BrowserContext,
  access: ReviewAccess,
  authorized: Pick<AuthorizedReview, 'token' | 'refreshToken' | 'clientId' | 'resource'>,
): Promise<string> {
  if (!authorized.refreshToken) return authorized.token;
  const response = await context.request.post(access.origin + '/oauth/token', {
    form: {
      grant_type: 'refresh_token',
      client_id: authorized.clientId,
      resource: authorized.resource,
      refresh_token: authorized.refreshToken,
    },
  });
  if (!response.ok()) throw Object.assign(Error('OAuth refresh failed'), { status: response.status() });
  const result = (await response.json()) as { access_token?: unknown };
  if (typeof result.access_token !== 'string') throw Error('OAuth refresh returned no access token');
  return result.access_token;
}
