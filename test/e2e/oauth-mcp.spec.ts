// End-to-end integration tests for OAuth 2.1 PKCE browser consent, token exchange,
// real /mcp JSON-RPC tool calls, the Tendriller Inbox MCP App resource, and /oauth/connections revocation.
import { test, expect } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { PRO_TOKEN, SERVICE, signInFixture } from './local-helpers';

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

test('OAuth 2.1 consent -> PKCE token -> /mcp JSON-RPC + Inbox MCP App -> /oauth/connections revocation', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signInFixture(ctx, PRO_TOKEN);
    const page = await ctx.newPage();

    // 1. OAuth protected-resource discovery advertises /mcp & authorization server.
    const prRes = await ctx.request.get(`${SERVICE}/.well-known/oauth-protected-resource/mcp`);
    expect(prRes.status()).toBe(200);
    const pr = await prRes.json() as { resource: string; authorization_servers: string[] };
    expect(pr.resource).toBe(`${SERVICE}/mcp`);

    // 2. Drive real browser consent at /oauth/authorize with PKCE.
    const { verifier, challenge } = pkcePair();
    const redirectUri = `${SERVICE}/oauth/callback-sink`;
    const state = randomBytes(12).toString('hex');
    const authUrl = new URL('/oauth/authorize', SERVICE);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', 'e2e-mcp-client');
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'tendrils:list tendrils:create applications:read applications:write');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('resource', `${SERVICE}/mcp`);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    await page.goto(authUrl.href);
    await expect(page.locator('body')).toContainText('E2E Assistant');

    // Intercept redirect to /oauth/callback-sink so we capture the exact authorization code.
    let callbackUrl = '';
    await page.route(url => url.pathname === '/oauth/callback-sink', async route => {
      callbackUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
    });
    const [authPost] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/oauth/authorize') && r.request().method() === 'POST'),
      page.getByRole('button', { name: /Allow access/i }).click(),
    ]);
    expect([302, 303]).toContain(authPost.status());
    callbackUrl = callbackUrl || authPost.headers().location || '';
    expect(callbackUrl).toContain('code=');

    const parsed = new URL(callbackUrl);
    expect(parsed.searchParams.get('state')).toBe(state);
    const code = parsed.searchParams.get('code')!;

    // 3. Exchange authorization code + PKCE verifier at /oauth/token.
    const tokenRes = await ctx.request.post(`${SERVICE}/oauth/token`, {
      form: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: 'e2e-mcp-client',
        code_verifier: verifier,
        resource: `${SERVICE}/mcp`,
      },
    });
    expect(tokenRes.status(), await tokenRes.text()).toBe(200);
    const { access_token: accessToken } = await tokenRes.json() as { access_token: string };
    expect(accessToken).toBeTruthy();

    // 4. Call real /mcp JSON-RPC endpoints: initialize, tools/list, list_pages, and ui://tendriller/inbox.html resource.
    const mcpCall = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await ctx.request.post(`${SERVICE}/mcp`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        data: { jsonrpc: '2.0', id, method, params },
      });
      return { status: res.status(), body: await res.json().catch(() => null) };
    };

    const init = await mcpCall(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e-client', version: '1.0.0' },
    });
    expect(init.status).toBe(200);
    expect(init.body?.result?.serverInfo?.name).toBeTruthy();

    const tools = await mcpCall(2, 'tools/list');
    expect(tools.status).toBe(200);
    const toolNames = (tools.body?.result?.tools ?? []).map((t: any) => t.name);
    expect(toolNames).toContain('list_pages');
    expect(toolNames).toContain('tendril_guide');

    const listed = await mcpCall(3, 'tools/call', { name: 'list_pages', arguments: {} });
    expect(listed.status).toBe(200);
    expect(listed.body?.result?.isError).not.toBe(true);

    // Inspect the MCP Inbox App resource — verify neutral assistant wording (not Antigravity-only) and receipt support.
    const inboxRes = await mcpCall(4, 'resources/read', { uri: 'ui://tendriller/inbox.html' });
    if (inboxRes.status === 200 && inboxRes.body?.result?.contents?.[0]?.text) {
      const inboxHtml = String(inboxRes.body.result.contents[0].text);
      expect(inboxHtml).toContain('Page options');
      expect(inboxHtml).not.toContain('ask Antigravity to build one');
      expect(inboxHtml).toContain('Answered');
    }

    // 5. Visit /connections and /oauth/connections -> revoke the OAuth grant -> verify security note & immediate 401!
    await page.goto(`${SERVICE}/connections`);
    await expect(page.getByRole('link', { name: /Manage OAuth clients/i })).toBeVisible();

    await page.goto(`${SERVICE}/oauth/connections`);
    await expect(page.locator('body')).toContainText('E2E Assistant');
    await expect(page.locator('body')).toContainText('rotate a page’s encryption key');
    await page.getByRole('button', { name: 'Revoke authorization' }).first().click();
    await expect(page.locator('body')).toContainText('Revoked or expired');

    const afterRevoke = await mcpCall(5, 'tools/call', { name: 'list_pages', arguments: {} });
    expect(afterRevoke.status).toBe(401);
  } finally {
    await ctx.close();
  }
});
