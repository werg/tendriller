import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create, inDO, req } from './helpers';

const navigate = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Accept: 'text/html' };

/**
 * An open-read page answers anyone, so its owner (or a member account) arriving at the plain page
 * address without a page session was served as an anonymous visitor (`openPublic`) and refused
 * owner actions such as hosted MCP connect. The first document navigation now asks the service,
 * without a prompt, whether this browser is signed in: the owner comes back with an owner page
 * session; an anonymous browser comes back marked as checked and is not redirected again.
 */
it('recognizes a signed-in owner on their open-read page by its plain address, and redirects an anonymous visitor at most once', async () => {
  const h = await create();
  await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = 1, private_log = 0 WHERE id = ?').bind(h.id).run();
  await inDO(h.id, t => { t.db.set('open_readers', true); });
  const base = `${new URL(h.page_url).origin}/`;

  // The owner: page address -> silent service check -> page session -> owner principal.
  const first = await req(base, { anonymous: true, redirect: 'manual', headers: navigate });
  expect(first.status).toBe(302);
  const check = new URL(first.headers.get('Location')!);
  expect(check.pathname).toBe('/auth/page');
  expect(Object.fromEntries(check.searchParams)).toMatchObject({ tendril: h.id, bare: '1', silent: '1' });
  const issued = await req(check.pathname + check.search, { anonymous: true, redirect: 'manual', headers: { Cookie: h.session! } });
  expect(issued.status).toBe(303);
  expect(issued.headers.get('Location')).toContain('/_tendril/auth/session?code=');
  const redeemed = await req(issued.headers.get('Location')!, { anonymous: true, redirect: 'manual' });
  expect(redeemed.status).toBe(303);
  const ownerCookie = redeemed.headers.get('Set-Cookie')!.split(';')[0]!;
  const origin = new URL(base).origin;
  expect((await req(`${base}_tendril/mcp/grants`, { anonymous: true, headers: { Cookie: ownerCookie, Origin: origin } })).status).toBe(200);
  // With its page session the owner's next navigation is served directly.
  const owned = await req(base, { anonymous: true, redirect: 'manual', headers: { ...navigate, Cookie: ownerCookie } });
  expect(owned.status).toBe(200);
  expect(await owned.text()).not.toContain('"signedOut":true');

  // An anonymous visitor: no prompt, back to the page marked as checked, then served as before.
  const anonymous = await req(check.pathname + check.search, { anonymous: true, redirect: 'manual' });
  expect(anonymous.status).toBe(303);
  const back = new URL(anonymous.headers.get('Location')!);
  expect(back.pathname).toBe('/_tendril/auth/anonymous');
  const marked = await req(back.href, { anonymous: true, redirect: 'manual', headers: navigate });
  expect(marked.status).toBe(303);
  expect(marked.headers.get('Location')).toBe(base);
  const mark = marked.headers.get('Set-Cookie')!, checked = mark.split(';')[0]!;
  // The mark only ends this redirect: someone who signs in a minute later is recognized on the next visit
  expect(Number(/Max-Age=(\d+)/.exec(mark)![1])).toBeLessThanOrEqual(60);
  expect((await req(base, { anonymous: true, redirect: 'manual', headers: { ...navigate, Cookie: checked } })).status).toBe(200);
  expect((await req(`${base}_tendril/mcp/grants`, { anonymous: true, headers: { Cookie: checked, Origin: origin } })).status).toBe(403);
  // Subresource requests and private pages never take the detour.
  expect((await req(base, { anonymous: true, redirect: 'manual' })).status).toBe(200);
});
