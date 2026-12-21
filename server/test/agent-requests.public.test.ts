import { identityForReview } from '../src/accounts/required-identity';
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { newAgentToken, newAgentId, sha256Hex } from '../src/ids';
import { agentReq, inDO, req } from './helpers';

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

async function fixture(owner: { accountId: string; cookie: string }, delegation: 'scoped' | 'review' | 'trusted' = 'scoped') {
  const token = newAgentToken(),
    id = newAgentId();
  await env.ACCOUNTS.prepare(
    'INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,delegation,created_at,claimed_at) VALUES (?,?,?,?,?,?,?,?,?)',
  )
    .bind(
      id,
      owner.accountId,
      'bot-' + id.slice(-8),
      await sha256Hex(token),
      'A'.repeat(2603),
      'a'.repeat(2368),
      delegation,
      Date.now(),
      Date.now(),
    )
    .run();
  const api = '/api/agent/actions';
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
    (await agentReq(token, 'GET', api + '/' + key)).json<{ state: string; result: Record<string, unknown> }>();
  return { token, id, api, ask, prepare, get, decide, poll };
}

async function createOwnedPage(token: string, name: string) {
  const res = await agentReq(token, 'POST', '/api/agent/pages', { name });
  expect(res.status, await res.clone().text()).toBe(201);
  return res.json<{ id: string }>();
}

it('singular approval bottleneck handles team setup, invites, required GitHub identity, and failure cleanly', async () => {
  const owner = await createAccountSession('request@release.example', '603348');
  const other = await createAccountSession('stranger@release.example');
  const { token, api, ask, prepare, get, decide, poll } = await fixture(owner);
  const intent = { action: 'team.releases', params: { slug: 'release-bot', op: 'setup' } };
  expect((await ask({ action: 'account.delete', params: {} })).status).toBe(400);
  expect((await ask({ action: 'billing.payg', params: {} })).status).toBe(400);
  expect((await ask({ action: 'team.releases', params: { slug: 'release-bot', role: 'owner' } })).status).toBe(400);
  const catalog = await (await agentReq(token, 'GET', api)).json<{ delegation: string; actions: { action: string }[] }>();
  expect(catalog.delegation).toBe('scoped');
  expect(catalog.actions.map((a) => a.action)).toEqual(expect.arrayContaining(['team.releases', 'page.delete', 'team.delete']));
  expect(catalog.actions.map((a) => a.action)).not.toContain('account.delete');

  const link = await prepare(intent);
  expect(await prepare(intent)).toEqual(link);
  expect((await get(link.reviewUrl, other.cookie)).status).toBe(404);
  expect((await decide(link.reviewUrl, 'approve', 'https://tendriller.dev', other.cookie)).status).toBe(404);
  expect((await decide(link.reviewUrl, 'approve', 'https://other.example')).status).toBe(403);
  const html = await (await get(link.reviewUrl)).text();
  expect(html).toContain('Approve once');
  expect(html).toContain('approval-free');
  expect(await env.ACCOUNTS.prepare('SELECT id FROM teams WHERE slug=?').bind('release-bot').first()).toBeNull();

  const done = await decide(link.reviewUrl);
  expect(done.status, await done.clone().text()).toBe(200);
  expect(await done.text()).toContain('Completed');
  const result = await poll(link.id);
  expect(result.state).toBe('completed');
  expect(Object.keys(result.result).sort()).toEqual(['base', 'pins', 'slug']);
  expect(await (await decide(link.reviewUrl)).text()).toContain('completed');
  expect(await poll(link.id)).toEqual(result);

  // In review mode, invite links are shown only to the owner and omitted from the agent receipt.
  const invite = await prepare({ action: 'team.invite', params: { slug: 'release-bot', role: 'member', email: 'friend@example.com' } });
  expect(await (await decide(invite.reviewUrl)).text()).toContain('/team/invite/');
  expect((await poll(invite.id)).result).toEqual({ slug: 'release-bot' });

  const invalid = await prepare({
    action: 'team.mount',
    params: { slug: 'release-bot', path: 'notes', kind: 'page', tendrilId: 'aaaaaaaaaaaa' },
  });
  expect((await decide(invalid.reviewUrl)).status).toBe(403);
  expect((await poll(invalid.id)).state).toBe('failed');
});

it('Approve & trust upgrades delegation to approval-free for destructive ops, and agents can only self-downgrade', async () => {
  const owner = await createAccountSession('autopilot@tendriller.example');
  const { token, id, api, ask, prepare, decide, poll } = await fixture(owner, 'scoped');

  const p1 = await createOwnedPage(token, 'Disposable 1');
  const p2 = await createOwnedPage(token, 'Disposable 2');

  // An agent cannot self-escalate.
  expect((await agentReq(token, 'PATCH', '/api/agent/delegation', { delegation: 'trusted' })).status).toBe(403);
  expect((await agentReq(token, 'PATCH', '/api/agent/delegation', { delegation: 'review' })).status).toBe(403);

  // First destructive op goes to review; owner clicks "Approve and trust".
  const first = await prepare({ action: 'page.delete', params: { pageId: p1.id } });
  const approved = await decide(first.reviewUrl, 'trust');
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await approved.text()).toContain('now trusted for approval-free actions');
  expect((await poll(first.id)).state).toBe('completed');
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(p1.id).first()).toBeNull();

  // Check endpoint now reports allow.
  const check = await (await agentReq(token, 'POST', api + '/check', { action: 'page.delete', params: { pageId: p2.id } })).json<{ mode: string; delegation: string }>();
  expect(check).toMatchObject({ mode: 'allow', delegation: 'trusted' });

  // Second destructive op runs immediately, approval-free (even with a corrupt/legacy R2 manifest!).
  await inDO(p2.id, t => t.db.set('log_service_log', 'deadbeef'.repeat(8)));
  await env.FILES.put(`t/${p2.id}/log-store/manifest`, JSON.stringify({ leaves: [['l:tendriller/page', 'legacy-leaf']], bytes: 99 }));
  const second = await ask({ action: 'page.delete', params: { pageId: p2.id } });
  expect(second.status, await second.clone().text()).toBe(200);
  expect(await second.json()).toMatchObject({ state: 'completed', mode: 'trusted', result: { deleted: p2.id } });
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(p2.id).first()).toBeNull();

  // Trusted agent can also create & delete a team and update account settings approval-free.
  expect((await ask({ action: 'team.create', params: { slug: 'auto-team', name: 'Auto Team' } })).status).toBe(200);
  expect((await ask({ action: 'team.delete', params: { slug: 'auto-team' } })).status).toBe(200);
  expect((await ask({ action: 'account.settings', params: { autoDeleteArchived: false } })).status).toBe(200);

  // Trusted agent can still never delete the account or change spend caps.
  expect((await ask({ action: 'account.delete', params: {} })).status).toBe(400);

  // Monotonic self-downgrade works: trusted -> review -> scoped, then blocked from raising back.
  expect((await agentReq(token, 'PATCH', '/api/agent/delegation', { delegation: 'review' })).status).toBe(200);
  expect((await agentReq(token, 'PATCH', '/api/agent/delegation', { delegation: 'trusted' })).status).toBe(403);
  expect((await agentReq(token, 'PATCH', '/api/agent/delegation', { delegation: 'scoped' })).status).toBe(200);

  // Owner can also manage delegation directly from /dashboard/agents/:id/delegation and /review-agent/delegation.
  const dash = await req(`/dashboard/agents/${id}/delegation`, {
    method: 'POST',
    headers: { Cookie: owner.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
    body: JSON.stringify({ delegation: 'trusted' }),
  });
  expect(dash.status).toBe(200);
  expect(await dash.json()).toMatchObject({ kind: 'agent', id, delegation: 'trusted' });

  const manage = await req('/review-agent/delegation', { headers: { Cookie: owner.cookie } });
  expect(manage.status).toBe(200);
  expect(await manage.text()).toContain('Workspace agents');
});

it('DELETE /api/agent/pages/:id deletes a page even when its R2 notary manifest is unreadable', async () => {
  const owner = await createAccountSession('broken-agent-del@tendriller.example');
  const { token } = await fixture(owner, 'scoped');
  const page = await createOwnedPage(token, 'Broken Page');
  await inDO(page.id, t => t.db.set('log_service_log', 'deadbeef'.repeat(8)));
  await env.FILES.put(`t/${page.id}/log-store/manifest`, JSON.stringify({ leaves: [['l:tendriller/page', 'legacy-leaf']], bytes: 99 }));

  const del = await agentReq(token, 'DELETE', `/api/agent/pages/${page.id}`);
  expect(del.status, await del.clone().text()).toBe(204);
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(page.id).first()).toBeNull();
});

it('DELETE /api/agent/pages/:id leaves a held page to the operator, as every agent call does', async () => {
  const owner = await createAccountSession('held-agent-del@tendriller.example');
  const { token } = await fixture(owner, 'scoped');
  const page = await createOwnedPage(token, 'Held Page');
  await inDO(page.id, t => { t.db.set('disabled', true); t.db.set('disabled_at', t.now()); });
  const del = await agentReq(token, 'DELETE', `/api/agent/pages/${page.id}`);
  expect([403, 404]).toContain(del.status);
  await del.body?.cancel();
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(page.id).first()).not.toBeNull();
});

it('hosted MCP grants share the exact same review and trusted delegation path', async () => {
  const owner = await createAccountSession('mcp-delegation@tendriller.example');
  const { token: agentToken } = await fixture(owner, 'scoped');
  const page = await createOwnedPage(agentToken, 'MCP Target');

  const grantId = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `INSERT INTO integration_oauth_grants(id, account_id, client_id, resource, scope, wrap_public_key, created_at, expires_at)
     VALUES (?, ?, 'test-mcp-client', 'https://tendriller.dev/mcp', 'tendrils:list tendrils:create', ?, ?, ?)`,
  ).bind(grantId, owner.accountId, 'a'.repeat(2368), now, now + 3600_000).run();

  const { submitAgentAction } = await import('../src/agent-actions');
  const pending = await submitAgentAction(
    env,
    { kind: 'mcp', id: grantId, principal: `mcp:${grantId}`, accountId: owner.accountId, label: 'test-mcp-client', delegation: 'scoped' },
    { action: 'page.delete', params: { pageId: page.id } },
  );
  expect(pending.status).toBe(202);
  const reviewUrl = pending.body.reviewUrl as string;

  const approved = await req(reviewUrl, {
    method: 'POST',
    headers: { Cookie: owner.cookie, Origin: 'https://tendriller.dev' },
    body: 'decision=trust',
  });
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(page.id).first()).toBeNull();
  const updatedGrant = await env.ACCOUNTS.prepare('SELECT delegation FROM integration_oauth_grants WHERE id=?').bind(grantId).first<{ delegation: string }>();
  expect(updatedGrant?.delegation).toBe('trusted');

  // Now approval-free for the next destructive action.
  const page2 = await createOwnedPage(agentToken, 'MCP Target 2');
  // A dry run asked for in the body (`check: true`) only reports the mode, on the plain route too
  const dryRun = await submitAgentAction(
    env,
    { kind: 'mcp', id: grantId, principal: `mcp:${grantId}`, accountId: owner.accountId, label: 'test-mcp-client', delegation: 'trusted' },
    { action: 'page.delete', pageId: page2.id, check: true },
  );
  expect(dryRun.status).toBe(200);
  expect(dryRun.body).toMatchObject({ mode: 'allow' });
  expect(dryRun.body).not.toHaveProperty('state');
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(page2.id).first()).not.toBeNull();
  const immediate = await submitAgentAction(
    env,
    { kind: 'mcp', id: grantId, principal: `mcp:${grantId}`, accountId: owner.accountId, label: 'test-mcp-client', delegation: 'trusted' },
    { action: 'page.delete', params: { pageId: page2.id } },
  );
  expect(immediate.status).toBe(200);
  expect(immediate.body).toMatchObject({ state: 'completed', mode: 'trusted', result: { deleted: page2.id } });
  expect(await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id=?').bind(page2.id).first()).toBeNull();

  // A trusted join code: the live answer carries the code once; the audit row and a later poll never do
  const { SHOWN_ONCE, storedReceipt } = await import('../src/agent-actions');
  const trustedPrincipal = { kind: 'mcp' as const, id: grantId, principal: `mcp:${grantId}`, accountId: owner.accountId, label: 'test-mcp-client', delegation: 'trusted' as const };
  const joinCode = await submitAgentAction(env, trustedPrincipal, { action: 'account.agent_join_code' });
  const live = joinCode.body.result as { code: string; blurb: string; expires_at: number };
  expect(live.code).toMatch(/^tj_[a-z2-7]{26}$/);
  const row = await env.ACCOUNTS.prepare('SELECT receipt FROM agent_actions WHERE id=?').bind(joinCode.body.id).first<{ receipt: string }>();
  expect(row!.receipt).not.toContain(live.code);
  expect(JSON.parse(row!.receipt)).toMatchObject({ code: SHOWN_ONCE, blurb: SHOWN_ONCE, expires_at: live.expires_at });
  const polled = await submitAgentAction(env, trustedPrincipal, null, { requestId: joinCode.body.id as string });
  expect(JSON.stringify(polled.body)).not.toContain(live.code);
  // Keyed page links are bearer links too; plain page ids and bare URLs stay
  expect(storedReceipt({ page: { id: 'abcdefghijkl', page_url: 'https://abcdefghijkl.example/s/k3y_secret/', bare_url: 'https://abcdefghijkl.example/' } }))
    .toEqual({ page: { id: 'abcdefghijkl', page_url: SHOWN_ONCE, bare_url: 'https://abcdefghijkl.example/' } });
});

it('decline, expiry, revocation and missing GitHub identity guard pending actions', async () => {
  const owner = await createAccountSession('decline@release.example');
  const { token, id, api, ask, prepare, get, decide, poll } = await fixture(owner);

  // Missing GitHub @werg identity blocks team.releases check and review approval.
  const blocked = await (await agentReq(token, 'POST', api + '/check', { action: 'team.releases', params: { slug: 'needs-gh', op: 'setup' } })).json<{ mode: string; reason: string }>();
  expect(blocked).toMatchObject({ mode: 'blocked', reason: 'release_owner_required' });
  const ghReq = await prepare({ action: 'team.releases', params: { slug: 'needs-gh', op: 'setup' } });
  expect(await identityForReview(env, owner.accountId, '/review-agent/' + ghReq.id)).toMatchObject({ provider: 'github', subject: '603348' });
  expect((await decide(ghReq.reviewUrl, 'approve')).status).toBe(403);
  expect((await decide(ghReq.reviewUrl, 'deny')).status).toBe(200);
  expect((await poll(ghReq.id)).state).toBe('declined');

  // Expired request returns 410 and polls as expired.
  const exp = await prepare({ action: 'team.create', params: { slug: 'exp-team' } });
  await env.ACCOUNTS.prepare('UPDATE agent_actions SET expires=? WHERE id=?').bind(Date.now() - 1000, exp.id).run();
  expect((await get(exp.reviewUrl)).status).toBe(410);
  expect((await poll(exp.id)).state).toBe('expired');

  // Revoking the agent invalidates pending reviews.
  const rev = await prepare({ action: 'team.create', params: { slug: 'rev-team' } });
  await env.ACCOUNTS.prepare('UPDATE agents SET revoked_at=? WHERE id=?').bind(Date.now(), id).run();
  expect((await decide(rev.reviewUrl, 'approve')).status).toBe(404);
  expect((await ask({ action: 'team.create', params: { slug: 'after-rev' } })).status).toBe(401);
});

it('GET /api/agent/pages?scope=account lists all account pages for review/trusted agents only', async () => {
  const owner = await createAccountSession('scope-list@tendriller.example');
  const creator = await fixture(owner, 'scoped');
  const manager = await fixture(owner, 'trusted');
  const reviewer = await fixture(owner, 'review');

  // Creator creates a page (granted only to creator, NOT to manager or reviewer).
  const created = await createOwnedPage(creator.token, 'Ungranted Browser Page');
  const mgrOwn = await createOwnedPage(manager.token, 'Manager Own Page');

  // Scoped agent cannot use scope=account.
  expect((await agentReq(creator.token, 'GET', '/api/agent/pages?scope=account')).status).toBe(403);
  expect((await agentReq(manager.token, 'GET', '/api/agent/pages?scope=bogus')).status).toBe(400);

  // Default scope remains granted-only so `tendril agent run` never attaches to ungranted pages.
  const defaultList = await (await agentReq(manager.token, 'GET', '/api/agent/pages')).json<{ pages: { id: string; granted: boolean }[] }>();
  expect(defaultList.pages.map(p => p.id)).toEqual([mgrOwn.id]);
  expect(defaultList.pages[0]?.granted).toBe(true);

  // `scope=account` returns every page owned by the account for both `trusted` and `review` agents.
  for (const agent of [manager, reviewer]) {
    const accountList = await (await agentReq(agent.token, 'GET', '/api/agent/pages?scope=account')).json<{ pages: { id: string; granted: boolean; scopes: string[] }[] }>();
    const byId = new Map(accountList.pages.map(p => [p.id, p]));
    expect(byId.has(created.id)).toBe(true);
    expect(byId.has(mgrOwn.id)).toBe(true);
    expect(byId.get(created.id)?.granted).toBe(false);
    expect(byId.get(created.id)?.scopes).toEqual([]);
  }
});
