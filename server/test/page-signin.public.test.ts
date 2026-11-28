import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { BASE, create, ownerHeaders, req } from './helpers';

const withProviders = { ...env, GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'g', GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'h' } as Env;
const open = async (owner: string, { cookie, query = '' }: { cookie?: string; query?: string } = {}) => {
  const h = await create({ claim: false, owner });
  const key = new URL(h.page_url).pathname.split('/')[2];
  const res = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&key=${key}${query}`,
    cookie ? { headers: { Cookie: cookie } } : {}), withProviders);
  return { res, returnTo: `/auth/page?tendril=${h.id}&key=${key}` };
};

describe('page sign-in prompt', () => {
  for (const provider of ['github', 'google'] as const) {
    it(`a signed-out browser that last signed in with ${provider} continues with ${provider} at once`, async () => {
      const { res, returnTo } = await open(`owner-${crypto.randomUUID()}@example.com`, { cookie: `__Host-tendriller-provider=${provider}` });
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe(`/auth/${provider}?return_to=${encodeURIComponent(returnTo)}`);
    });
  }

  it('?choose=1 keeps the full provider choice', async () => {
    const { res } = await open(`owner-${crypto.randomUUID()}@example.com`, { cookie: '__Host-tendriller-provider=github', query: '&choose=1' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Continue with GitHub');
  });

  it('with no remembered provider the choice is shown, Google first only for a Gmail owner', async () => {
    const gmail = await (await open(`owner-${crypto.randomUUID()}@gmail.com`)).res.text();
    expect(gmail.indexOf('Continue with Google')).toBeGreaterThan(-1);
    expect(gmail.indexOf('Continue with Google')).toBeLessThan(gmail.indexOf('Continue with GitHub'));
    const other = await (await open(`owner-${crypto.randomUUID()}@example.com`)).res.text();
    expect(other.indexOf('Continue with GitHub')).toBeLessThan(other.indexOf('Continue with Google'));
  });

  it('signing out forgets the remembered provider', async () => {
    const res = await route(new Request(`${BASE}/auth/logout`, { method: 'POST', headers: { Origin: new URL(BASE).origin } }), withProviders);
    expect(res.headers.getSetCookie().some(c => c.startsWith('__Host-tendriller-provider=;') && c.includes('Max-Age=0'))).toBe(true);
  });

  it('page sign-out ends this browser\'s page session, clears its cookie, and the next navigation asks to sign in again', async () => {
    const h = await create();
    const headers = ownerHeaders(h.page_url);
    expect((await req(h.page_url, { headers, redirect: 'manual' })).status).toBe(200);
    const out = await req(`${h.page_url}_tendril/auth/logout`, { method: 'POST', headers, redirect: 'manual' });
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie().some(c => c.startsWith('__Host-tendril=;') && c.includes('Max-Age=0'))).toBe(true);
    const after = await req(h.page_url, { headers, redirect: 'manual' });
    expect(after.status).toBe(302);
    expect(after.headers.get('Location')).toContain('/auth/page?');
    // Signing out again with the ended session is a sign-in failure, never a server error.
    expect((await req(`${h.page_url}_tendril/auth/logout`, { method: 'POST', headers, redirect: 'manual' })).status).toBe(401);
  });
});
