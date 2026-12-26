import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/ids';
import { createJoinCode } from '../src/agents';
import { req, testPublicKey, testWrapKey } from './helpers';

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

async function createClaimedAgent(accountId: string, handle = 'home-bot') {
  const { code } = await createJoinCode(env, accountId);
  const joinRes = await req('/api/agents/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      handle,
      publicKey: testPublicKey(),
      wrapKey: testWrapKey(),
    }),
  });
  expect(joinRes.status).toBe(201);
  return await joinRes.json() as { token: string; agent: { id: string } };
}

describe('canonical Personal & Org Home Tendrils (/api/agent/home)', () => {
  it('stores, exposes on /api/agent, renders on /dashboard, enforces org membership, and clears Home pointers', async () => {
    const owner = await createAccountSession('home-owner@example.test', 'gh-home-1');
    const agent = await createClaimedAgent(owner.accountId, 'home-bot');
    const headers = { Authorization: `Bearer ${agent.token}`, 'Content-Type': 'application/json' };

    const createRes = await req('/api/agent/pages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'My Home', slug: 'my-home', semantic_subdomain: true }),
    });
    expect(createRes.status).toBe(201);
    const page = await createRes.json() as { id: string; bare_url: string; subdomain: string | null };

    // Initially empty
    const initRes = await req('/api/agent/home', { headers });
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toEqual({ home: { account: null, orgs: [] } });

    // Set Personal Home Tendril
    const setPersonal = await req('/api/agent/home', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ page_id: page.id }),
    });
    expect(setPersonal.status).toBe(200);
    const personalBody = await setPersonal.json() as { home: { account: { id: string; bare_url: string } | null; orgs: unknown[] } };
    expect(personalBody.home.account?.id).toBe(page.id);
    expect(personalBody.home.account?.bare_url).toBe(page.bare_url);

    // Exposed on GET /api/agent under account.home
    const selfRes = await req('/api/agent', { headers });
    expect(selfRes.status).toBe(200);
    const selfBody = await selfRes.json() as { account: { home: { account: { id: string } | null; orgs: unknown[] } } };
    expect(selfBody.account.home.account?.id).toBe(page.id);

    // Org Home fails closed when account has no verified org membership
    const deniedOrg = await req('/api/agent/home', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ page_id: page.id, org: 'github-org:acme' }),
    });
    expect(deniedOrg.status).toBe(403);

    // Seed verified GitHub org membership for the owner and a teammate
    const teammate = await createAccountSession('teammate@example.test', 'gh-home-2');
    const now = Date.now();
    await env.ACCOUNTS.prepare(
      `INSERT OR REPLACE INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
       VALUES ('github', ?, ?, 'github-org:acme', 'Acme Corp', ?, ?),
              ('github', ?, ?, 'github-org:acme', 'Acme Corp', ?, ?)`,
    ).bind(owner.subject, owner.accountId, now, now + 86_400_000, teammate.subject, teammate.accountId, now, now + 86_400_000).run();

    const memberOnly = await req('/api/agent/home', {
      method: 'PUT', headers, body: JSON.stringify({ page_id: page.id, org: 'acme' }),
    });
    expect(memberOnly.status).toBe(403);
    await env.ACCOUNTS.prepare('INSERT INTO org_home_managers VALUES (?, ?)').bind('github-org:acme', owner.accountId).run();

    // Set Org Home Tendril (works with shorthand "acme" matched against verified groups)
    const setOrg = await req('/api/agent/home', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ page_id: page.id, org: 'acme' }),
    });
    expect(setOrg.status).toBe(200);
    const orgBody = await setOrg.json() as { home: { orgs: Array<{ scope: string; id: string; display_name: string }> } };
    expect(orgBody.home.orgs).toHaveLength(1);
    expect(orgBody.home.orgs[0]?.scope).toBe('github-org:acme');
    expect(orgBody.home.orgs[0]?.display_name).toBe('Acme Corp');

    // Teammate automatically sees the Org Home Tendril via /dashboard/home!
    const dashHomeRes = await req('/dashboard/home', { headers: { Cookie: teammate.cookie } });
    expect(dashHomeRes.status).toBe(200);
    const dashHome = await dashHomeRes.json() as { home: { orgs: Array<{ display_name: string; bare_url: string }> } };
    expect(dashHome.home.orgs.some(o => o.display_name === 'Acme Corp' && o.bare_url === page.bare_url)).toBe(true);

    // Clear Personal Home pointer
    const cleared = await req('/api/agent/home', { method: 'DELETE', headers });
    expect(cleared.status).toBe(200);
    const clearedBody = await cleared.json() as { home: { account: null; orgs: unknown[] } };
    expect(clearedBody.home.account).toBeNull();
    expect(clearedBody.home.orgs).toHaveLength(1);
  });
});
