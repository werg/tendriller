/**
 * Names (docs/MEMBERSHIP.md "Names"): the account's one confirmed name and what pages pre-fill
 * (server/src/accounts/names.ts), each page's choice for the signed-in person
 * (`_tendril/log/name`, server/src/page-names.ts, named in `log/page`), and Home's Profile row
 * (`_tendril/account/name`). Pre-fill: the confirmed name, else the sign-in profile's name, else the
 * provider handle; never an email address.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/ids';
import { accountName, setAccountName, validName } from '../src/accounts/names';
import { provisionHomeWithSteward } from '../src/steward';
import { create, req } from './helpers';

function logBase(pageUrl: string): string {
  return `${pageUrl.endsWith('/') ? pageUrl : `${pageUrl}/`}_tendril/log`;
}

describe('account names', () => {
  it('pre-fills from the profile name, then the GitHub handle, never the email; a confirmed name wins', async () => {
    const accountId = crypto.randomUUID();
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, 'ada@example.test'),
      env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, 'ada-l', 'ada@example.test', ?)")
        .bind(crypto.randomUUID(), accountId, now),
    ]);
    expect(await accountName(env, accountId)).toEqual({ confirmed: null, suggested: 'ada-l' });
    await env.ACCOUNTS.prepare('UPDATE identities SET profile_name = ? WHERE account_id = ?').bind('Ada Lovelace', accountId).run();
    expect(await accountName(env, accountId)).toEqual({ confirmed: null, suggested: 'Ada Lovelace' });
    await setAccountName(env, accountId, 'Ada King');
    expect(await accountName(env, accountId)).toEqual({ confirmed: 'Ada King', suggested: 'Ada King' });
    await expect(setAccountName(env, accountId, 'x'.repeat(65))).rejects.toMatchObject({ code: 'PAGE_NAME_INVALID' });

    // An email-shaped login is never offered
    const other = crypto.randomUUID();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(other, now, 'grace@example.test'),
      env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', ?, ?, 'grace@example.test', 'grace@example.test', ?)")
        .bind(crypto.randomUUID(), other, now),
    ]);
    expect(await accountName(env, other)).toEqual({ confirmed: null, suggested: null });
    expect(validName('Ada\u2028Lovelace')).toBe(false);
    expect(validName('   ')).toBe(false);
  });
});

describe('a page\'s name line (_tendril/log/name)', () => {
  it('names the signed-in person in log/page, keeps its choice per page, and refuses visitors and bad names', async () => {
    const h = await create();
    await env.ACCOUNTS.prepare('UPDATE identities SET profile_name = ? WHERE account_id = ?').bind('Olive Owner', h.account).run();
    const base = logBase(h.page_url);
    const origin = new URL(h.page_url).origin;
    const post = (body: unknown, anonymous = false) => req(`${base}/name`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body), anonymous,
    });

    const page = await (await req(`${base}/page`)).json() as { name: unknown };
    expect(page.name).toEqual({ confirmed: null, suggested: 'Olive Owner', choice: null });
    // A visitor without an account has no name line on the host: it stays anonymous on its device
    const visitor = await req(`${base}/page`, { anonymous: true, headers: { Origin: origin } });
    expect((await visitor.json() as { name?: unknown }).name).toBeUndefined();
    expect((await post({ choice: 'anonymous' }, true)).status).toBe(401);

    // Keeping the pre-filled name confirms it for the account
    const kept = await post({ choice: 'account' });
    expect(kept.status).toBe(200);
    expect(await kept.json()).toEqual({ confirmed: 'Olive Owner', suggested: 'Olive Owner', choice: { choice: 'account' } });
    expect(await accountName(env, h.account!)).toMatchObject({ confirmed: 'Olive Owner' });
    // This page only: the account's name stays
    expect(await (await post({ choice: 'page', name: '  Olive  ' })).json()).toEqual({ confirmed: 'Olive Owner', suggested: 'Olive Owner', choice: { choice: 'page', name: 'Olive' } });
    expect(await accountName(env, h.account!)).toMatchObject({ confirmed: 'Olive Owner' });
    // Anonymous here; the account keeps its name for other pages
    expect((await (await post({ choice: 'anonymous' })).json() as { choice: unknown }).choice).toEqual({ choice: 'anonymous' });
    expect((await (await req(`${base}/name`)).json() as { choice: unknown }).choice).toEqual({ choice: 'anonymous' });
    // Editing everywhere renames the account
    await post({ choice: 'account', name: 'Olive O.' });
    expect(await accountName(env, h.account!)).toMatchObject({ confirmed: 'Olive O.' });

    for (const body of [{ choice: 'page' }, { choice: 'page', name: '' }, { choice: 'page', name: 'x'.repeat(65) }, { choice: 'everyone' }]) {
      expect((await post(body)).status).toBe(400);
    }
  });
});

describe('Home\'s Profile row (_tendril/account/name)', () => {
  it('reads and confirms the account\'s name from the signed-in Home browser only', async () => {
    const accountId = crypto.randomUUID();
    const token = crypto.randomUUID();
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, 'home-name@example.test'),
      env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at, profile_name) VALUES ('github', ?, ?, 'hopper', 'home-name@example.test', ?, 'Grace Hopper')")
        .bind(crypto.randomUUID(), accountId, now),
      env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), accountId, now, now + 3600_000),
    ]);
    const home = await provisionHomeWithSteward(env, { accountId, name: 'Home' });
    const step1 = await req(home.open_url, { headers: { Cookie: `__Host-tendriller=${token}` }, redirect: 'manual' });
    const loc = step1.headers.get('Location')!;
    const cookie = (await req(loc, { redirect: 'manual' })).headers.get('Set-Cookie')!.split(';')[0]!;
    const origin = new URL(loc).origin;
    const call = (init: RequestInit = {}, from = origin) => req(`${origin}/_tendril/account/name`, { ...init, headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: from } });

    expect(await (await call()).json()).toEqual({ confirmed: null, suggested: 'Grace Hopper' });
    const saved = await call({ method: 'POST', body: JSON.stringify({ name: 'Grace' }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ confirmed: 'Grace', suggested: 'Grace' });
    expect((await call({ method: 'POST', body: JSON.stringify({ name: '' }) })).status).toBe(400);
    expect((await call({ method: 'POST', body: JSON.stringify({ name: 'Eve' }) }, 'https://evil.example.test')).status).toBe(403);
    expect(await accountName(env, accountId)).toEqual({ confirmed: 'Grace', suggested: 'Grace' });
  });
});
