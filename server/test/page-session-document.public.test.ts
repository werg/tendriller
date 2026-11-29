import { describe, expect, it } from 'vitest';
import { BASE, create, req, type Handle } from './helpers';

const NAVIGATE = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

/** A fresh single-use page sign-in exchange URL for the page's owner. */
async function exchangeUrl(h: Handle): Promise<string> {
  const key = new URL(h.page_url).pathname.split('/')[2];
  const step = await req(`/auth/page?tendril=${h.id}&key=${key}`, { headers: { Cookie: h.session! }, redirect: 'manual' });
  expect(step.status).toBe(303);
  const location = step.headers.get('Location')!;
  expect(location).toContain('_tendril/auth/session?code=');
  return location;
}

describe('first-open links', () => {
  it('open_url is where the page base sends a browser without a page session, and leads to the page document', async () => {
    const h = await create();
    const info = await (await req(`/api/agent/pages/${h.id}`, { headers: { Authorization: `Bearer ${h.token}` } })).json() as { page_url: string; open_url: string };
    expect(info.page_url).toBe(h.page_url);
    const base = await req(h.page_url, { anonymous: true, redirect: 'manual' });
    expect(base.status).toBe(302);
    expect(info.open_url).toBe(base.headers.get('Location'));
    expect(info.open_url.startsWith(`${BASE}/auth/page?`)).toBe(true);
    // Signed in to the service, the link goes straight to the page's sign-in exchange.
    const step = await req(info.open_url.slice(BASE.length), { headers: { Cookie: h.session! }, redirect: 'manual' });
    expect(step.status).toBe(303);
    expect(step.headers.get('Location')).toMatch(new RegExp(`^${h.page_url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}_tendril/auth/session\\?code=`));
  });
});

describe('page sign-in exchange', () => {
  it('answers a navigation with the page document itself, never stored, its address replaced with the clean base', async () => {
    const h = await create();
    const response = await req(await exchangeUrl(h), { anonymous: true, headers: NAVIGATE, redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Vary')).toMatch(/\bCookie\b/i);
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const cookie = response.headers.get('Set-Cookie')!.split(';')[0]!;
    expect(cookie).toMatch(/^(__Host-tendril|tendril_local)=/);
    const html = await response.text();
    const base = new URL(h.page_url).pathname;
    // The replacement runs first in <head>, before the runtime or any page script.
    expect(html).toMatch(new RegExp(`<head\\b[^>]*><script>history\\.replaceState\\(history\\.state,"",${JSON.stringify(base).replace(/[/]/g, '\\/')}\\+location\\.hash\\)</script>`));
    // The new session cookie opens the page like the redirect's would.
    const page = await req(h.page_url, { anonymous: true, headers: { Cookie: cookie }, redirect: 'manual' });
    expect(page.status).toBe(200);
  });

  it('spends the code once: a repeat navigation (a reload before the address was replaced) goes to the clean base, signed out', async () => {
    const h = await create();
    const url = await exchangeUrl(h);
    expect((await req(url, { anonymous: true, headers: NAVIGATE, redirect: 'manual' })).status).toBe(200);
    const again = await req(url, { anonymous: true, headers: NAVIGATE, redirect: 'manual' });
    expect(again.status).toBe(303);
    expect(again.headers.get('Location')).toBe(h.page_url);
    expect(again.headers.get('Set-Cookie')).toBeNull();
    expect(again.headers.get('Cache-Control')).toBe('no-store');
  });

  it('keeps the redirect for anything that is not a top-level navigation, and refuses a spent code there', async () => {
    const h = await create();
    const url = await exchangeUrl(h);
    const redirect = await req(url, { anonymous: true, redirect: 'manual' });
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('Location')).toBe(h.page_url);
    expect(redirect.headers.get('Set-Cookie')).toMatch(/^(__Host-tendril|tendril_local)=/);
    expect((await req(url, { anonymous: true, redirect: 'manual' })).status).toBe(403);
  });
});
