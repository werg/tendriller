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

  it('signing out forgets the remembered provider and preserves a safe return_to path', async () => {
    const origin = new URL(BASE).origin;
    const res = await route(new Request(`${BASE}/auth/logout`, { method: 'POST', headers: { Origin: origin } }), withProviders);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
    expect(res.headers.getSetCookie().some(c => c.startsWith('__Host-tendriller-provider=;') && c.includes('Max-Age=0'))).toBe(true);

    // Safe relative return_to is preserved on form submit.
    const back = '/auth/page?tendril=abcdef234567&key=deadbeef&choose=1';
    const withReturn = await route(new Request(`${BASE}/auth/logout`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ return_to: back }).toString(),
    }), withProviders);
    expect(withReturn.status).toBe(302);
    expect(withReturn.headers.get('Location')).toBe(back);

    // Open-redirect attempts are rejected and fall back to '/'.
    for (const bad of ['https://evil.example/phish', '//evil.example/phish', '/\\evil.example']) {
      const blocked = await route(new Request(`${BASE}/auth/logout`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ return_to: bad }).toString(),
      }), withProviders);
      expect(blocked.status).toBe(302);
      expect(blocked.headers.get('Location')).toBe('/');
    }
  });

  it('Home account sign-out confirms on the service origin before revoking the session', async () => {
    const h = await create();
    const cookie = `${h.session!}; __Host-tendriller-provider=github`;
    const headers = { Cookie: cookie };
    const accountStatus = async () => (await req('/auth/me', { headers })).status;
    expect(await accountStatus()).toBe(200);

    // Navigating from a page origin only displays a confirmation; GET never signs out.
    const confirmation = await req('/auth/logout', { headers: { ...headers, Accept: 'text/html' }, redirect: 'manual' });
    expect(confirmation.status).toBe(200);
    expect(confirmation.headers.get('Set-Cookie')).toBeNull();
    const html = await confirmation.text();
    expect(html).toContain('<h1>Sign out of Tendriller?</h1>');
    expect(html).toContain('method="post" action="/auth/logout"');
    expect(confirmation.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
    expect(confirmation.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(await accountStatus()).toBe(200);

    // Even the real Home/page origin cannot submit account logout directly.
    for (const origin of [new URL(h.page_url).origin, 'https://forged.example', 'null', null]) {
      const blocked = await req('/auth/logout', {
        method: 'POST', headers: { ...headers, ...(origin === null ? {} : { Origin: origin }) }, redirect: 'manual',
      });
      expect(blocked.status).toBe(403);
      expect(blocked.headers.get('Set-Cookie')).toBeNull();
      expect(await accountStatus()).toBe(200);
    }

    const signedOut = await req('/auth/logout', {
      method: 'POST', headers: { ...headers, Origin: new URL(BASE).origin }, redirect: 'manual',
    });
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('Location')).toBe('/');
    expect(signedOut.headers.getSetCookie().some(c => c.startsWith('__Host-tendriller=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(signedOut.headers.getSetCookie().some(c => c.startsWith('__Host-tendriller-provider=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(await accountStatus()).toBe(401);
  });

  it('wrong-account recovery screens and on-log invite screens preserve the page URL through Sign out & switch account', async () => {
    const h = await create();
    const other = await create();
    const wrongCookie = other.session!;
    const key = new URL(h.page_url).pathname.split('/')[2];
    const origin = new URL(BASE).origin;

    // 1. Keyed private page opened while signed into the wrong account.
    const keyedRes = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&key=${key}`, {
      headers: { Cookie: wrongCookie, Accept: 'text/html' },
    }), withProviders);
    expect(keyedRes.status).toBe(403);
    const keyedHtml = await keyedRes.text();
    const expectedKeyed = `/auth/page?tendril=${h.id}&key=${key}&choose=1`;
    const matchKeyed = /name="return_to" value="([^"]+)"/.exec(keyedHtml);
    expect(matchKeyed?.[1]?.replaceAll('&amp;', '&')).toBe(expectedKeyed);

    // 2. Bare page URL opened while signed into the wrong account.
    const bareRes = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&bare=1`, {
      headers: { Cookie: wrongCookie, Accept: 'text/html' },
    }), withProviders);
    expect(bareRes.status).toBe(403);
    const bareHtml = await bareRes.text();
    const expectedBare = `/auth/page?tendril=${h.id}&bare=1&choose=1`;
    const matchBare = /name="return_to" value="([^"]+)"/.exec(bareHtml);
    expect(matchBare?.[1]?.replaceAll('&amp;', '&')).toBe(expectedBare);

    // 3. On-log invitation screen preserves /invite/<page>/<inviteId> on Sign out & switch account.
    const inviteId = 'a'.repeat(32);
    const inviteRes = await route(new Request(`${BASE}/invite/${h.id}/${inviteId}`, {
      headers: { Cookie: wrongCookie, Accept: 'text/html' },
    }), withProviders);
    expect(inviteRes.status).toBe(200);
    const inviteHtml = await inviteRes.text();
    const matchInvite = /name="return_to" value="([^"]+)"/.exec(inviteHtml);
    expect(matchInvite?.[1]).toBe(`/invite/${h.id}/${inviteId}`);

    // Both page forms return to an explicit account choice, even with a remembered provider.
    for (const returnTo of [expectedKeyed, expectedBare]) {
      const switched = await route(new Request(`${BASE}/auth/logout`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: wrongCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ return_to: returnTo }).toString(),
      }), withProviders);
      expect(switched.status).toBe(302);
      expect(switched.headers.get('Location')).toBe(returnTo);
      const promptAfter = await route(new Request(`${BASE}${returnTo}`, {
        headers: { Cookie: '__Host-tendriller-provider=github' },
      }), withProviders);
      expect(promptAfter.status).toBe(200);
      expect(await promptAfter.text()).toContain('Continue with GitHub');
    }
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

  it('preserves concurrent OAuth state tokens across parallel sign-in tabs without relaxing CSRF checks', async () => {
    const withGoogle = { ...env, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec' } as Env;
    const cookieOf = (res: Response) => res.headers.getSetCookie().find(c => c.startsWith('__Host-tendriller-oauth='))?.split(';')[0] ?? '';
    const stateOf = (res: Response) => new URL(res.headers.get('Location') ?? '').searchParams.get('state') ?? '';

    // Tab 1 starts Google OAuth for page A
    const tab1 = await route(new Request(`${BASE}/auth/google?return_to=${encodeURIComponent('/auth/page?tendril=aaaaaaaaaaaa')}`), withGoogle);
    expect(tab1.status).toBe(302);
    const state1 = stateOf(tab1);
    const jar1 = cookieOf(tab1);
    expect(state1.length).toBeGreaterThanOrEqual(16);
    expect(jar1).toBe(`__Host-tendriller-oauth=${state1}`);

    // Tab 2 starts Google OAuth for page B in the same browser -> appends state2 without overwriting state1
    const tab2 = await route(new Request(`${BASE}/auth/google?return_to=${encodeURIComponent('/auth/page?tendril=bbbbbbbbbbbb')}`, {
      headers: { Cookie: jar1 },
    }), withGoogle);
    expect(tab2.status).toBe(302);
    const state2 = stateOf(tab2);
    const jar2 = cookieOf(tab2);
    expect(jar2).toBe(`__Host-tendriller-oauth=${state1}.${state2}`);

    // A foreign browser with no cookie still gets 403 invalid_state
    const foreign = await route(new Request(`${BASE}/auth/callback/google?state=${encodeURIComponent(state1)}&code=fake`), withGoogle);
    expect(foreign.status).toBe(403);

    // Tab 2 cancels -> removes only state2 from the cookie, leaving state1 intact and usable
    const cancel2 = await route(new Request(`${BASE}/auth/callback/google?state=${encodeURIComponent(state2)}&error=access_denied`, {
      headers: { Cookie: jar2 },
    }), withGoogle);
    expect(cancel2.status).toBe(302);
    expect(cancel2.headers.get('Location')).toContain(encodeURIComponent('/auth/page?tendril=bbbbbbbbbbbb'));
    const jarAfterCancel2 = cookieOf(cancel2);
    expect(jarAfterCancel2).toBe(`__Host-tendriller-oauth=${state1}`);

    // Tab 1 cancels with the remaining cookie -> still recognized (resolves return_to to page A) and clears the cookie
    const cancel1 = await route(new Request(`${BASE}/auth/callback/google?state=${encodeURIComponent(state1)}&error=access_denied`, {
      headers: { Cookie: jarAfterCancel2 },
    }), withGoogle);
    expect(cancel1.status).toBe(302);
    expect(cancel1.headers.get('Location')).toContain(encodeURIComponent('/auth/page?tendril=aaaaaaaaaaaa'));
    expect(cancel1.headers.getSetCookie().some(c => c.startsWith('__Host-tendriller-oauth=;') && c.includes('Max-Age=0'))).toBe(true);
  });
});
