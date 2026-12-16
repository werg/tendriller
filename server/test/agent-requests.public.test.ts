import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { newAgentToken, newAgentId, sha256Hex } from '../src/ids';
import { agentReq, req } from './helpers';

async function createAccountSession(email: string, subject = crypto.randomUUID()) {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS.prepare(
      "INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)",
    ).bind(subject, accountId, email.split('@')[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(
      subject,
      email,
    ),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(
      await sha256Hex(token),
      accountId,
      now,
      now + 3600_000,
    ),
  ]);
  return { accountId, subject, email, cookie: `__Host-tendriller=${token}` };
}

async function fixture(owner: { accountId: string; cookie: string }) {
  const token = newAgentToken(),
    id = newAgentId();
  await env.ACCOUNTS.prepare(
    'INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,created_at,claimed_at) VALUES (?,?,?,?,?,?,?,?)',
  )
    .bind(
      id,
      owner.accountId,
      'assistant' + id,
      await sha256Hex(token),
      'a'.repeat(64),
      'a'.repeat(2368),
      Date.now(),
      Date.now(),
    )
    .run();
  const api = '/api/agent/requests';
  const ask = (body: object) => agentReq(token, 'POST', api, body);
  async function prepare(body: object) {
    const response = await ask(body);
    expect(response.status, await response.clone().text()).toBe(202);
    return response.json<{ id: string; reviewUrl: string }>();
  }
  const get = (url: string, cookie = owner.cookie) => req(url, { headers: { Cookie: cookie } });
  const decide = (url: string, value = 'approve', origin = 'https://tendriller.dev', cookie = owner.cookie) =>
    req(url, { method: 'POST', headers: { Cookie: cookie, Origin: origin }, body: 'decision=' + value });
  const poll = async (key: string) =>
    (await agentReq(token, 'GET', api + '/' + key)).json<{ state: string; result: object }>();
  return { token, id, api, ask, prepare, get, decide, poll };
}

it('a claimed agent without a Home grant can request one owner-reviewed setup and collect only public settings', async () => {
  const owner = await createAccountSession('request@release.example', '603348');
  const other = await createAccountSession('stranger@release.example');
  const { token, api, ask, prepare, get, decide, poll } = await fixture(owner);
  const intent = { action: 'setup-releases', slug: 'release-bot' };
  expect((await ask({ ...intent, action: 'rotate' })).status).toBe(400);
  expect((await ask({ ...intent, role: 'owner' })).status).toBe(400);
  const catalog = await (await agentReq(token, 'GET', api)).json<{ actions: { action: string }[] }>();
  expect(catalog.actions.map((a) => a.action)).toContain('setup-releases');
  const link = await prepare(intent);
  expect(await prepare(intent)).toEqual(link);
  expect((await get(link.reviewUrl, other.cookie)).status).toBe(404);
  expect((await decide(link.reviewUrl, 'approve', 'https://tendriller.dev', other.cookie)).status).toBe(404);
  expect((await decide(link.reviewUrl, 'approve', 'https://other.example')).status).toBe(403);
  expect(await (await get(link.reviewUrl)).text()).toContain('Approve once');
  expect(await env.ACCOUNTS.prepare('SELECT id FROM teams WHERE slug=?').bind(intent.slug).first()).toBeNull();
  const done = await decide(link.reviewUrl);
  expect(done.status, await done.clone().text()).toBe(200);
  expect(await done.text()).toContain('Completed');
  const result = await poll(link.id);
  expect(result.state).toBe('completed');
  expect(Object.keys(result.result).sort()).toEqual(['base', 'pins']);
  expect(await (await decide(link.reviewUrl)).text()).toContain('completed');
  expect(await poll(link.id)).toEqual(result);
  const invite = await prepare({ action: 'invite', slug: intent.slug, role: 'member', email: 'friend@example.com' });
  expect(await (await decide(invite.reviewUrl)).text()).toContain('/team/invite/');
  expect((await poll(invite.id)).result).toEqual({ slug: intent.slug });
  const invalid = await prepare({
    action: 'mount',
    slug: intent.slug,
    path: 'notes',
    kind: 'page',
    tendrilId: 'aaaaaaaaaaaa',
  });
  expect((await decide(invalid.reviewUrl)).status).toBe(403);
  expect((await poll(invalid.id)).state).toBe('failed');
});

it('decline, expiry and revocation prevent execution', async () => {
  const { token, id, api, prepare, decide, poll } = await fixture(await createAccountSession('expiry@release.example'));
  const denied = await prepare({ action: 'create', slug: 'denied-team' });
  await decide(denied.reviewUrl, 'deny');
  expect((await poll(denied.id)).state).toBe('declined');
  const expired = await prepare({ action: 'create', slug: 'timed-out' });
  await env.ACCOUNTS.prepare('UPDATE agent_requests SET expires=0 WHERE id=?').bind(expired.id).run();
  expect((await decide(expired.reviewUrl)).status).toBe(410);
  const revoked = await prepare({ action: 'create', slug: 'revoked-team' });
  await env.ACCOUNTS.prepare('UPDATE agents SET revoked_at=? WHERE id=?').bind(Date.now(), id).run();
  expect((await decide(revoked.reviewUrl)).status).toBe(404);
  expect((await agentReq(token, 'GET', api + '/' + revoked.id)).status).toBe(401);
});

it('rejects review creation when the account creation limiter refuses it', async () => {
  const { agentRequest } = await import('../src/agent-requests');
  const limited = Object.assign(Object.create(env), { CREATE_RATE: { limit: async () => ({ success: false }) } });
  const url = new URL('https://tendriller.dev/api/agent/requests');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ action: 'create', slug: 'too-many' }) });
  await expect(agentRequest(limited, request, url, { account_id: 'owner', id: 'ag_test' })).rejects.toMatchObject({
    code: 'rate_limited',
  });
});
