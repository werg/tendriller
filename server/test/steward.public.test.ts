import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { afterSignIn } from '../src/accounts/access';
import { invalidateServiceMode } from '../src/service-state';
import { sha256Hex } from '../src/ids';
import { BASE, agentReq, req, testPublicKey, testWrapKey } from './helpers';

async function createAccountSession(email: string, subject = crypto.randomUUID()) {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(subject, accountId, email.split('@')[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(subject, email),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(token), accountId, now, now + 3600_000),
  ]);
  return { accountId, subject, cookie: `__Host-tendriller=${token}` };
}

describe('Personal Home', () => {
  it('provisions Personal Home on opt-in, exposes safe account APIs to Home-granted agents, and redirects OAuth cancel cleanly', async () => {
    const owner = await createAccountSession('autoprovision@example.test');

    const firstVisit = await req('/dashboard', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(firstVisit.headers.get('Location')).toBe('/dashboard/access');
    const chooserPage = await req('/dashboard/access?next=' + encodeURIComponent('/auth/page?tendril=abcdefghijkl&key=secret'), {
      headers: { Cookie: owner.cookie },
    });
    expect(chooserPage.status).toBe(200);
    const chooserHtml = await chooserPage.text();
    expect(chooserHtml).toContain('Automatic');
    expect(chooserHtml).toContain('Only I hold the key');
    expect(chooserHtml).toContain('keeps no key to your Home or your private pages');
    expect(chooserHtml).toContain('It could open the parts of a contact whose own Home it keeps a key to.');
    expect(chooserHtml).toContain('More options &amp; how this works');
    const target = '/auth/page?tendril=abcdefghijkl&key=secret';
    const consent = await req('/dashboard/access', {method:'POST', headers:{Cookie:owner.cookie,Origin:BASE},
      body:new URLSearchParams({choice:'home',method:'private',next:target}).toString(), redirect:'manual'});
    const home = new URL(consent.headers.get('Location')!);
    expect(home.href).not.toContain('secret');
    expect(new URLSearchParams(home.hash.slice(1)).get('method')).toBe('private');
    const finish = '/dashboard/access/finish?flow=' + new URLSearchParams(home.hash.slice(1)).get('access-setup');
    const setupCookie = consent.headers.get('Set-Cookie')!.split(';')[0];
    const returned = await req(finish,{headers:{Cookie:owner.cookie + '; ' + setupCookie}, redirect:'manual'});
    expect(returned.headers.get('Location')).toBe(target);
    expect(returned.headers.get('Set-Cookie')).toContain('Max-Age=0');

    const homeInfo = await (await req('/dashboard/home', { headers: { Cookie: owner.cookie } })).json() as {
      home: { account: { id: string } | null };
    };
    expect(homeInfo.home.account?.id).toMatch(/^[a-z2-7]{12}$/);
    const homeId = homeInfo.home.account!.id;

    // Join an account agent and grant it access to Personal Home.
    const joinIssued = await (await req('/dashboard/agents/join', {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: BASE },
    })).json() as { code: string };
    const joined = await (await req('/api/agents/join', {
      method: 'POST',
      anonymous: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: joinIssued.code, handle: 'home-ops', publicKey: testPublicKey(), wrapKey: testWrapKey() }),
    })).json() as { token: string; agent: { id: string } };
    const grantRes = await req(`/dashboard/t/${homeId}/agents`, {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: joined.agent.id, granted: true }),
    });
    expect(grantRes.status).toBe(200);

    // Granted Home agent can READ billing/quotas and domains through Home.
    const agentBill = await agentReq(joined.token, 'GET', `/api/agent/pages/${homeId}/account/billing`);
    expect(agentBill.status).toBe(200);
    expect((await agentBill.json() as { plan: string }).plan).toBe('free');

    const agentDoms = await agentReq(joined.token, 'GET', `/api/agent/pages/${homeId}/account/domains`);
    expect(agentDoms.status).toBe(200);
    expect(Array.isArray((await agentDoms.json() as { domains: unknown[] }).domains)).toBe(true);

    // Financial & account-destructive endpoints stay strictly owner-browser-only!
    const agentCheckout = await agentReq(joined.token, 'POST', `/api/agent/pages/${homeId}/account/billing/checkout`, { plan: 'pro', interval: 'month' });
    expect(agentCheckout.status).toBe(403);
    expect((await agentCheckout.json() as { error: { code: string } }).error.code).toBe('owner_browser_required');

    const agentDelete = await agentReq(joined.token, 'POST', `/api/agent/pages/${homeId}/account/delete`, { confirm: 'DELETE' });
    expect(agentDelete.status).toBe(403);
    expect((await agentDelete.json() as { error: { code: string } }).error.code).toBe('owner_browser_required');

    // Canceling OAuth redirects smoothly to /auth?error=cancelled instead of a raw 400 error.
    const cancelRes = await req('/auth/callback/github?error=access_denied', { anonymous: true, redirect: 'manual' });
    expect(cancelRes.status).toBe(302);
    expect(cancelRes.headers.get('Location')).toContain('/auth?error=cancelled');
  });
});

describe('Automatic opens the page first and makes Home afterwards', () => {
  const target = '/auth/page?tendril=abcdefghijkl&key=secret';
  const choose = (cookie: string, fields: Record<string, string>) => req('/dashboard/access', {method:'POST', headers:{Cookie:cookie,Origin:BASE},
    body:new URLSearchParams({choice:'home', ...fields}).toString(), redirect:'manual'});
  const account = (id: string) => env.ACCOUNTS.prepare('SELECT access_mode, home_later FROM accounts WHERE id = ?').bind(id).first();
  // Home is allocated after the answer, one tab at a time
  const prepared = (id: string) => vi.waitFor(async () => expect(await env.ACCOUNTS.prepare(`SELECT 1 FROM accounts a JOIN home_tendrils h ON h.scope_id = a.id
    WHERE a.id = ? AND a.home_setup_lease IS NULL`).bind(id).first()).not.toBeNull(), {timeout:10_000});
  const to = async (path: string, cookie: string) => (await req(path, {headers:{Cookie:cookie}, redirect:'manual'})).headers.get('Location')!;

  it('goes on to the page at once, and Home finishes with the saved choice whenever it opens', async () => {
    const owner = await createAccountSession('page-first@example.test');
    const chosen = await choose(owner.cookie, {method:'hosted', next:target});
    expect(chosen.status).toBe(303);
    expect(chosen.headers.get('Location')).toBe(target);
    expect(await account(owner.accountId)).toEqual({access_mode:'setting-up', home_later:'hosted'});
    // Home comes with its first opening, also when nothing prepared it in the meantime
    await prepared(owner.accountId);
    await env.ACCOUNTS.prepare("DELETE FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?").bind(owner.accountId).run();
    const home = new URL(await to('/dashboard', owner.cookie));
    expect(Object.fromEntries(new URLSearchParams(home.hash.slice(1)))).toEqual({'access-setup':'home', method:'hosted'});
    expect(await to('/home', owner.cookie)).toBe(home.href);
    expect(await afterSignIn(env, owner.accountId, 'setting-up', target)).toBe(target);
    expect(await account(owner.accountId)).toEqual({access_mode:'setting-up', home_later:'hosted'});
    // Somebody who opens Home while it is still being made waits for it, and is not asked again
    await env.ACCOUNTS.prepare("DELETE FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?").bind(owner.accountId).run();
    await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = ? WHERE id = ?').bind(Date.now() + 60_000, owner.accountId).run();
    const opened = to('/home', owner.cookie);
    await new Promise(resolve => setTimeout(resolve, 700));
    await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = NULL WHERE id = ?').bind(owner.accountId).run();
    expect(new URLSearchParams(new URL(await opened).hash.slice(1)).get('method')).toBe('hosted');
    // Tabs that open it together get the same Home
    const pages = () => env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM tendrils WHERE owner_account = ?').bind(owner.accountId).first<number>('n');
    await env.ACCOUNTS.prepare("DELETE FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?").bind(owner.accountId).run();
    const before = (await pages())!;
    expect(new Set(await Promise.all([1, 2, 3].map(() => to('/home', owner.cookie)))).size).toBe(1);
    expect(await pages()).toBe(before + 1);
    // While the service takes no writes, opening Home makes none
    await env.ACCOUNTS.prepare("DELETE FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?").bind(owner.accountId).run();
    await env.ACCOUNTS.prepare("UPDATE service_state SET mode = 'read_only' WHERE id = 1").run();
    invalidateServiceMode();
    try {
      expect((await req('/home', {headers:{Cookie:owner.cookie}, redirect:'manual'})).status).toBe(503);
      expect(await pages()).toBe(before + 1);
    } finally { await env.ACCOUNTS.prepare("UPDATE service_state SET mode = 'open' WHERE id = 1").run(); invalidateServiceMode(); }
  });

  it('makes Home first where the service may keep no key or no recovery copy', async () => {
    for (const refusal of ["host_keys = 'none'", 'default_paranoid = 1']) {
      const owner = await createAccountSession(`home-first-${crypto.randomUUID()}@example.test`);
      await env.ACCOUNTS.prepare(`UPDATE accounts SET ${refusal} WHERE id = ?`).bind(owner.accountId).run();
      const chosen = await choose(owner.cookie, {method:'hosted', next:target});
      expect(new URLSearchParams(new URL(chosen.headers.get('Location')!).hash.slice(1)).get('method')).toBe('hosted');
      expect(await account(owner.accountId)).toEqual({access_mode:'setting-up', home_later:null});
    }
  });

  it('a later choice to hold the key alone replaces it', async () => {
    const owner = await createAccountSession('changed-choice@example.test');
    await choose(owner.cookie, {method:'hosted', next:target});
    await prepared(owner.accountId);
    const changed = await choose(owner.cookie, {method:'private', next:target});
    expect(new URLSearchParams(new URL(changed.headers.get('Location')!).hash.slice(1)).get('method')).toBe('private');
    expect(await account(owner.accountId)).toEqual({access_mode:'setting-up', home_later:null});
    expect(await afterSignIn(env, owner.accountId, 'setting-up', target)).toContain('/dashboard/access');
  });
});

it('resumes the requested Tendril if the setup cookie is unavailable on the way back from Home', async () => {
  const owner = await createAccountSession('home-continuation@example.test');
  const target = '/auth/page?tendril=abcdefghijkl&key=synthetic-return-key';
  const consent = await req('/dashboard/access', {method:'POST', headers:{Cookie:owner.cookie,Origin:BASE},
    body:new URLSearchParams({choice:'home',next:target}).toString(), redirect:'manual'});
  expect(consent.status).toBe(303);
  const home = new URL(consent.headers.get('Location')!);
  const setup = new URLSearchParams(home.hash.slice(1));
  const continuation = new URLSearchParams({flow:setup.get('access-setup')!});
  if (setup.has('resume')) continuation.set('resume', setup.get('resume')!);
  expect(home.href).not.toContain('synthetic-return-key');
  const finish = '/dashboard/access/finish?' + continuation;
  const returned = await req(finish,{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(returned.headers.get('Location')).toBe(target);
  const other = await createAccountSession('home-other-continuation@example.test');
  const rejected = await req(finish,{headers:{Cookie:other.cookie},redirect:'manual'});
  expect(rejected.headers.get('Location')).toBe('/dashboard');
});

it('completed Home setup does not reopen a chooser whose separate-page action cannot apply', async () => {
  const owner = await createAccountSession('finished-home-setup@example.test');
  await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='unified' WHERE id=?").bind(owner.accountId).run();
  const response = await req('/dashboard/access', {headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe('/dashboard/recovery');
  const next = '/auth/page?tendril=abcdefghijkl&bare=1';
  const resumed = await req('/dashboard/access?next='+encodeURIComponent(next), {headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(resumed.headers.get('Location')).toBe(next);
  const pages = await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM tendrils WHERE owner_account=?').bind(owner.accountId).first<{n:number}>();
  expect(pages?.n).toBe(0);
});

it('an explicit Home link opens the existing Home when the account normally opens its page list', async () => {
  const owner = await createAccountSession('home-with-page-list@example.test');
  const setup = await req('/dashboard/access', {method:'POST',headers:{Cookie:owner.cookie,Origin:BASE},
    body:new URLSearchParams({choice:'home'}).toString(),redirect:'manual'});
  expect(setup.status).toBe(303);
  const home = new URL(setup.headers.get('Location')!); home.hash = '';
  await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='separate' WHERE id=?").bind(owner.accountId).run();
  const dashboard = await req('/dashboard',{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(dashboard.headers.get('Location')).toBe('/dashboard/pages');
  const explicitHome = await req('/home',{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(explicitHome.headers.get('Location')).toBe(home.href);
});
