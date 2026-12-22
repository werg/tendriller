import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { BASE, create } from './helpers';

const ISSUER = 'https://namlu.example';
const withNamlu = { ...env, NAMLU_ISSUER_URL: ISSUER, GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'h' } as Env;
const cookiesOf = (res: Response) => res.headers.getSetCookie().map(cookie => cookie.split(';')[0]!);

/** A Namlu issuer: discovery and the sign-in-only token exchange, which checks the PKCE verifier. */
function fakeIssuer(person: { sub: string; handle: string | null }) {
  const seen: { challenge: string; bodies: URLSearchParams[] } = { challenge: '', bodies: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === `${ISSUER}/.well-known/namlu.json`) {
      return Response.json({ issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` });
    }
    if (url.href === `${ISSUER}/token`) {
      const body = new URLSearchParams(String(init?.body));
      seen.bodies.push(body);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier') ?? ''));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (challenge !== seen.challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ ...person, scope: 'namlu:signin' });
    }
    return new Response('unexpected request', { status: 599 });
  });
  return seen;
}

async function signIn(seen: { challenge: string }, returnTo = '/dashboard') {
  const begin = await route(new Request(`${BASE}/auth/namlu?return_to=${encodeURIComponent(returnTo)}`), withNamlu);
  expect(begin.status).toBe(302);
  const authorize = new URL(begin.headers.get('Location')!);
  seen.challenge = authorize.searchParams.get('code_challenge')!;
  const done = await route(new Request(`${BASE}/auth/callback/namlu?code=c1&state=${authorize.searchParams.get('state')}`, {
    headers: { Cookie: cookiesOf(begin).join('; ') },
  }), withNamlu);
  return { authorize, done, session: cookiesOf(done).find(cookie => cookie.startsWith('__Host-tendriller='))! };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('sign in with Namlu', () => {
  it('is offered only where an issuer is configured', async () => {
    const off = await route(new Request(`${BASE}/auth/namlu`), env as Env);
    expect(off.status).toBe(503);
    const without = await (await route(new Request(`${BASE}/auth`), { ...withNamlu, NAMLU_ISSUER_URL: undefined } as Env)).text();
    expect(without).not.toContain('Continue with Namlu');
    const offered = await (await route(new Request(`${BASE}/auth`), withNamlu)).text();
    expect(offered).toContain('Continue with Namlu');
    // Plain http is for a development issuer only.
    expect((await route(new Request(`${BASE}/auth/namlu`), { ...withNamlu, NAMLU_ISSUER_URL: 'http://namlu.example' } as Env)).status).toBe(503);
  });

  it('asks only to sign in, as this origin with PKCE, and makes an account with no email', async () => {
    const seen = fakeIssuer({ sub: `nml-${crypto.randomUUID()}`, handle: 'ana' });
    const { authorize, done, session } = await signIn(seen);
    const origin = new URL(BASE).origin;
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: 'code', client_id: origin, redirect_uri: `${origin}/auth/callback/namlu`,
      scope: 'namlu:signin', code_challenge_method: 'S256',
    });
    expect(seen.bodies[0]!.has('client_secret')).toBe(false);
    expect(seen.bodies[0]!.get('grant_type')).toBe('authorization_code');
    expect(done.status).toBe(302);
    const me = await (await route(new Request(`${BASE}/auth/me`, { headers: { Cookie: session } }), withNamlu)).json() as { accountId: string; email: string | null };
    expect(me.email).toBeNull();
    const row = await env.ACCOUNTS.prepare("SELECT login, email, profile_name FROM identities WHERE provider = 'namlu' AND account_id = ?")
      .bind(me.accountId).first();
    expect(row).toEqual({ login: 'ana', email: null, profile_name: 'ana' });
    // The same person is the same account.
    const again = await signIn(seen);
    const second = await (await route(new Request(`${BASE}/auth/me`, { headers: { Cookie: again.session } }), withNamlu)).json() as { accountId: string };
    expect(second.accountId).toBe(me.accountId);
  });

  it('a page prepared for an email address asks an account without one to link another sign-in', async () => {
    const seen = fakeIssuer({ sub: `nml-${crypto.randomUUID()}`, handle: null });
    const { session } = await signIn(seen);
    const made = await create({ claim: false, owner: `invited-${crypto.randomUUID()}@example.com` });
    const key = new URL(made.page_url).pathname.split('/')[2];
    await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'separate' WHERE id = (SELECT account_id FROM identities WHERE provider = 'namlu' ORDER BY created_at DESC LIMIT 1)").run();
    const res = await route(new Request(`${BASE}/auth/page?tendril=${made.id}&key=${key}`, { headers: { Cookie: session, Accept: 'text/html' } }), withNamlu);
    const text = await res.text();
    expect(res.status).toBe(403);
    expect(text).toContain('Your account has no email address');
    expect(text).toContain('/auth/link/github?return_to=');
  });
});
