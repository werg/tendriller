import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/env';
import { sha256Hex } from '../src/ids';
import { route } from '../src/router';
import { BASE, create, ownerHeaders, req } from './helpers';

const withProviders = { ...env, GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'g', GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'h' } as Env;
const open = async (owner: string, { cookie, accept, query = '' }: { cookie?: string; accept?: string; query?: string } = {}) => {
  const h = await create({ claim: false, owner });
  const key = new URL(h.page_url).pathname.split('/')[2];
  const res = await route(new Request(`${BASE}/auth/page?tendril=${h.id}&key=${key}${query}`,
    { headers: { ...(cookie ? { Cookie: cookie } : {}), ...(accept ? { Accept: accept } : {}) } }), withProviders);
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

  it('a page prepared for an email address asks an account without one to link another sign-in', async () => {
    // GitHub can return an account with no verified address.
    const account = `acct-${crypto.randomUUID()}`, token = crypto.randomUUID(), now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare("INSERT INTO accounts (id, created_at, access_mode) VALUES (?, ?, 'separate')").bind(account, now),
      env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, created_at) VALUES ('github', ?, ?, 'ana', ?)").bind(crypto.randomUUID(), account, now),
      env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), account, now, now + 60_000),
    ]);
    const { res } = await open(`invited-${crypto.randomUUID()}@example.com`, { cookie: `__Host-tendriller=${token}`, accept: 'text/html' });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('Your account has no email address');
    expect(html).toContain('/auth/link/github?return_to=');
  });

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
    for (const bad of ['https://evil.example/phish', '//evil.example/phish', '/\\evil.example', '/\t/evil.example/phish']) {
      const blocked = await route(new Request(`${BASE}/auth/logout`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ return_to: bad }).toString(),
      }), withProviders);
      expect(blocked.status).toBe(302);
      expect(blocked.headers.get('Location')).toBe('/');
    }
  });

  it('account sign-out from a page requires an inert service confirmation and a same-origin POST', async () => {
    const h = await create();
    const cookie = `${h.session}; __Host-tendriller-provider=google`;
    const signedIn = () => route(new Request(`${BASE}/auth/me`, { headers: { Cookie: cookie } }), withProviders);
    expect((await signedIn()).status).toBe(200);

    // URL parsers remove TABs: this relative-looking value would become an
    // external authority if it reached a Location header unchanged.
    const unsafeSignInReturn = await route(new Request(`${BASE}/auth?return_to=${encodeURIComponent('/\t/evil.example/phish')}`, {
      headers: { Cookie: cookie },
    }), withProviders);
    expect(unsafeSignInReturn.status).toBe(302);
    expect(unsafeSignInReturn.headers.get('Location')).toBe('/dashboard');
    expect(unsafeSignInReturn.headers.getSetCookie()).toEqual([]);
    expect((await signedIn()).status).toBe(200);

    const back = '/auth/page?tendril=abcdef234567&choose=1';
    const confirmation = await route(new Request(`${BASE}/auth/logout?return_to=${encodeURIComponent(back)}`, {
      headers: { Cookie: cookie, Origin: new URL(h.page_url).origin },
    }), withProviders);
    expect(confirmation.status).toBe(200);
    expect(confirmation.headers.getSetCookie()).toEqual([]);
    const html = await confirmation.text();
    expect(html).toContain('<form method="post" action="/auth/logout">');
    expect(html).toContain('<button type="submit">Sign out of Tendriller account</button>');
    expect(html).toContain('name="return_to" value="/auth/page?tendril=abcdef234567&amp;choose=1"');
    expect(confirmation.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
    expect((await signedIn()).status).toBe(200);

    for (const bad of ['https://evil.example/phish', '//evil.example/phish', '/\\evil.example', '/\t/evil.example/phish', '/\r\nInjected: yes']) {
      const inert = await route(new Request(`${BASE}/auth/logout?return_to=${encodeURIComponent(bad)}`, {
        headers: { Cookie: cookie },
      }), withProviders);
      expect(inert.status).toBe(200);
      expect(inert.headers.getSetCookie()).toEqual([]);
      expect(await inert.text()).toContain('name="return_to" value="/"');
    }
    for (const origin of [new URL(h.page_url).origin, 'https://evil.example', 'null']) {
      const denied = await route(new Request(`${BASE}/auth/logout`, {
        method: 'POST', headers: { Cookie: cookie, Origin: origin },
      }), withProviders);
      expect(denied.status).toBe(403);
      expect(denied.headers.getSetCookie()).toEqual([]);
    }
    expect((await signedIn()).status).toBe(200);

    const confirmed = await route(new Request(`${BASE}/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: new URL(BASE).origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ return_to: back }).toString(),
    }), withProviders);
    expect(confirmed.status).toBe(302);
    expect(confirmed.headers.get('Location')).toBe(back);
    for (const name of ['__Host-tendriller', '__Host-tendriller-provider']) {
      expect(confirmed.headers.getSetCookie().some(c => c.startsWith(`${name}=;`) && c.includes('Max-Age=0'))).toBe(true);
    }
    expect((await signedIn()).status).toBe(401);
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
    const matchBare = /name="return_to" value="([^"]+)"/.exec(bareHtml);
    expect(matchBare?.[1]?.replaceAll('&amp;', '&')).toBe(`/auth/page?tendril=${h.id}&bare=1&choose=1`);

    // 3. On-log invitation screen preserves /invite/<page>/<inviteId> on Sign out & switch account.
    const inviteId = 'a'.repeat(64);
    const inviteRes = await route(new Request(`${BASE}/invite/${h.id}/${inviteId}`, {
      headers: { Cookie: wrongCookie, Accept: 'text/html' },
    }), withProviders);
    expect(inviteRes.status).toBe(200);
    const inviteHtml = await inviteRes.text();
    const matchInvite = /name="return_to" value="([^"]+)"/.exec(inviteHtml);
    expect(matchInvite?.[1]).toBe(`/invite/${h.id}/${inviteId}`);

    // 4. Submitting the logout form signs out and redirects right back to the page sign-in prompt!
    const switched = await route(new Request(`${BASE}/auth/logout`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: wrongCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ return_to: expectedKeyed }).toString(),
    }), withProviders);
    expect(switched.status).toBe(302);
    expect(switched.headers.get('Location')).toBe(expectedKeyed);
    const promptAfter = await route(new Request(`${BASE}${expectedKeyed}`), withProviders);
    expect(promptAfter.status).toBe(200);
    expect(await promptAfter.text()).toContain('Continue with GitHub');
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
    const retry = await route(new Request(`${BASE}/auth/callback/google?state=${encodeURIComponent(state1)}&code=fake`, {
      headers: { Accept: 'text/html' },
    }), withGoogle);
    expect(retry.status).toBe(403);
    const html = await retry.text();
    expect(html).toContain('Start sign-in again');
    expect(html).not.toContain(state1);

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
