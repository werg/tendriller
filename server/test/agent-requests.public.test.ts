import { identityForReview } from '../src/accounts/required-identity';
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
  const limited = { ...env, CREATE_RATE: { limit: async () => ({ success: false }) } };
  const url = new URL('https://tendriller.dev/api/agent/requests');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ action: 'create', slug: 'too-many' }) });
  await expect(agentRequest(limited, request, url, { account_id: 'owner', id: 'ag_test' })).rejects.toMatchObject({
    code: 'rate_limited',
  });
});

it('lets the owner link GitHub without consuming the request and still allows declining', async () => {
  const owner = await createAccountSession('unlinked@example.org');
  const { prepare, get, decide, poll } = await fixture(owner);
  const link = await prepare({ action: 'setup-releases', slug: 'waiting-owner' });
  const html = await (await get(link.reviewUrl)).text();
  expect(html).toContain('/auth/link/github?return_to=' + encodeURIComponent(new URL(link.reviewUrl).pathname));
  expect(html).not.toContain('Approve once');
  const path = new URL(link.reviewUrl).pathname;
  expect(await identityForReview(env, owner.accountId, path)).toMatchObject({ provider: 'github', subject: '603348' });
  expect(await identityForReview(env, crypto.randomUUID(), path)).toBe('unavailable');
  expect(await identityForReview(env, owner.accountId, '/dashboard')).toBeNull();
  expect((await decide(link.reviewUrl)).status).toBe(403);
  expect((await poll(link.id)).state).toBe('pending');
  expect((await decide(link.reviewUrl, 'deny')).status).toBe(200);
  expect((await poll(link.id)).state).toBe('declined');
  expect(await identityForReview(env, owner.accountId, path)).toBe('unavailable');
});

it('previews without a request and permits only the exact owner-selected route until revocation or expiry', async () => {
  const owner = await createAccountSession('repeat@example.org');
  const stranger = await createAccountSession('elsewhere@example.org');
  const { token, api, prepare, get, decide, ask, poll } = await fixture(owner);
  const second = await fixture(owner);
  const plan = { action: 'create', slug: 'repeat-test' };
  const preview = async (body: object, credential = token) =>
    (await agentReq(credential, 'POST', api + '/check', body)).json<{ mode: string }>();
  expect((await preview({ ...plan, action: 'setup-releases' })).mode).toBe('blocked');
  expect((await preview(plan)).mode).toBe('owner_review');
  const creation = await prepare(plan);
  expect(await (await get(creation.reviewUrl)).text()).not.toContain('allow repeats');
  expect((await decide(creation.reviewUrl, 'week-aaaaaaaaaaaa')).status).toBe(400);
  expect((await decide(creation.reviewUrl)).status).toBe(200);
  const db = env.ACCOUNTS;
  const team = (await db
    .prepare('SELECT id,home_tendril_id AS home FROM teams WHERE slug=?')
    .bind(plan.slug)
    .first<{ id: string; home: string }>())!;
  const route = { action: 'mount', slug: plan.slug, path: 'notes', kind: 'page', tendrilId: team.home };
  const count = () =>
    db.prepare('SELECT COUNT(*) AS n FROM agent_requests WHERE account_id=?').bind(owner.accountId).first('n');
  const mounted = () =>
    db.prepare("SELECT tendril_id FROM team_routes WHERE team_id=? AND path='notes'").bind(team.id).first('tendril_id');
  expect((await preview(route)).mode).toBe('owner_review');
  expect(await count()).toBe(1);
  expect(await mounted()).toBeNull();
  const first = await prepare(route);
  expect(await (await get(first.reviewUrl)).text()).toContain('allow repeats for 7 days');
  const decision = await decide(first.reviewUrl, 'week-' + team.id);
  expect(await decision.text()).toContain('Allowed for 7 days');
  expect(await mounted()).toBe(team.home);
  expect((await preview(route)).mode).toBe('permitted');
  expect((await preview(route, second.token)).mode).toBe('owner_review');
  for (const patch of [
    { path: 'another' },
    { kind: 'template' },
    { slug: 'other-team' },
    { tendrilId: 'aaaaaaaaaaaa' },
  ])
    expect((await preview({ ...route, ...patch })).mode).toBe('owner_review');
  const remove = { action: 'unmount', slug: plan.slug, path: 'notes' };
  expect((await preview(remove)).mode).toBe('owner_review');
  const deletion = await prepare(remove);
  expect((await decide(deletion.reviewUrl, 'week-' + team.id)).status).toBe(200);
  expect(await mounted()).toBeNull();
  const again = await ask(route);
  expect(again.status, await again.clone().text()).toBe(200);
  const receipt = await again.json<{ id: string }>();
  expect((await poll(receipt.id)).state).toBe('completed');
  expect(await mounted()).toBe(team.home);
  expect((await ask(remove)).status).toBe(200);
  expect(await mounted()).toBeNull();
  const manage = '/review-agent/permissions';
  expect(await (await get(manage)).text()).toContain('repeat-test');
  expect(await (await get(manage, stranger.cookie)).text()).not.toContain('repeat-test');
  const revoke = (cookie: string, origin = 'https://tendriller.dev') =>
    req(manage, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin },
      body: 'revoke=' + first.id,
      redirect: 'manual',
    });
  expect((await revoke(owner.cookie, 'https://other.example')).status).toBe(403);
  await revoke(stranger.cookie);
  expect((await preview(route)).mode).toBe('permitted');
  await revoke(owner.cookie);
  expect((await preview(route)).mode).toBe('owner_review');
  expect((await ask(route)).status).toBe(202);
  expect(await mounted()).toBeNull();
  await db.prepare('UPDATE agent_team_permissions SET expires=0 WHERE id=?').bind(deletion.id).run();
  expect((await preview(remove)).mode).toBe('owner_review');
  await db
    .prepare('UPDATE agent_team_permissions SET expires=? WHERE id=?')
    .bind(Date.now() + 60000, deletion.id)
    .run();
  expect((await preview(remove)).mode).toBe('permitted');
  await db
    .prepare("INSERT INTO team_members(team_id,account_id,role,joined_at) VALUES (?,?,'owner',?)")
    .bind(team.id, stranger.accountId, Date.now())
    .run();
  await db
    .prepare("UPDATE team_members SET role='admin' WHERE team_id=? AND account_id=?")
    .bind(team.id, owner.accountId)
    .run();
  expect((await preview(remove)).mode).toBe('owner_review');
  await db
    .prepare("UPDATE team_members SET role='owner' WHERE team_id=? AND account_id=?")
    .bind(team.id, owner.accountId)
    .run();

  expect((await preview(remove)).mode).toBe('owner_review');
});
