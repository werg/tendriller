import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { agentReq, api, create, createAgent, createPage, dashboard, grantAgent, inDO, joinAccountAgent, randomTestIp, req, revokeGrant, testWrapKey,
  signInAsOwner, testPublicKey, type Handle } from './helpers';
import { SETUP_WATCH_PROTOCOL } from '../src/setup-watch';
import { listHubSubscribers } from '../src/hub-streams';

const HUB = 'tendriller.hub.v1';
type Frame = Record<string, any>;

/** A test hub client: the real router upgrade, JSON frames and a frame queue. */
async function hub(token: string) {
  const response = await req('/api/agent/hub', { anonymous: true, headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${HUB}, ${token}` } });
  expect(response.status).toBe(101);
  expect(response.headers.get('Sec-WebSocket-Protocol')).toBe(HUB);
  const socket = response.webSocket!, frames: Frame[] = [], waiting: ((frame: Frame) => void)[] = [];
  let closed: { code: number; reason: string } | null = null;
  const closing = new Promise<{ code: number; reason: string }>(resolve => socket.addEventListener('close', event => { closed = { code: event.code, reason: event.reason }; resolve(closed); }));
  socket.addEventListener('message', event => {
    const frame = JSON.parse(event.data as string);
    const next = waiting.shift();
    if (next) next(frame); else frames.push(frame);
  });
  socket.accept();
  return {
    send: (frame: Frame) => socket.send(JSON.stringify(frame)),
    next: () => frames.length ? Promise.resolve(frames.shift()!) : new Promise<Frame>(resolve => waiting.push(resolve)),
    /** Waits for the next frame matching `match`, keeping the others queued. */
    async until(match: (frame: Frame) => boolean): Promise<Frame> {
      const index = frames.findIndex(match);
      if (index >= 0) return frames.splice(index, 1)[0];
      for (;;) {
        const frame = await new Promise<Frame>(resolve => waiting.push(resolve));
        if (match(frame)) return frame;
        frames.push(frame);
      }
    },
    closing, get closed() { return closed; },
    close: () => socket.close(1000, 'test done'),
  };
}

it('creates an unclaimed agent, lists only its granted pages and claims it and all its pages with the owner’s first page sign-in', async () => {
  const email = `agent-owner-${crypto.randomUUID()}@example.com`;
  const bad = await req('/api/agents', { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': randomTestIp() },
    body: JSON.stringify({ owner: email, handle: 'ab', publicKey: 'not a key' }) });
  expect(bad.status).toBe(400);
  const badHandle = await req('/api/agents', { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': randomTestIp() },
    body: JSON.stringify({ owner: email, handle: 'Bad Handle!', publicKey: testPublicKey() }) });
  expect(badHandle.status).toBe(400);
  const agent = await createAgent(email, 'garden-keeper', 'Tends the garden notes');
  expect(agent.token).toMatch(/^ta_[a-z2-7]{32}$/);
  expect(agent.agent).toMatchObject({ handle: 'garden-keeper', bio: 'Tends the garden notes', claimed: false, owner_email: email });
  expect(agent.agent.id).toMatch(/^ag_[a-z2-7]{26}$/);
  expect(await (await agentReq(agent.token, 'GET', '/api/agent')).json()).toMatchObject({
    agent: { id: agent.agent.id, claimed: false }, account: { claimed: false, owner_email: email }, grants: 0 });
  expect(await (await agentReq(agent.token, 'GET', '/api/agent/pages')).json()).toEqual({ pages: [], next_cursor: null, total: 0 });
  expect((await agentReq(agent.token, 'POST', '/api/agent/pages', { name: 'x', owner: 'other@example.com' })).status).toBe(400);
  const first = await createPage(agent, { name: 'First' }), second = await createPage(agent, { name: 'Second' });
  expect(first).toMatchObject({ name: 'First', claimed: false, api: `https://tendriller.dev/api/agent/pages/${first.id}` });
  const listed = await (await agentReq(agent.token, 'GET', '/api/agent/pages')).json() as { pages: any[]; next_cursor: string | null };
  const ids = [first.id, second.id].sort();
  expect(listed.pages.map(page => page.id)).toEqual(ids);
  expect(listed.pages[0]).toMatchObject({ scopes: expect.arrayContaining(['host:manage', 'publication:write']), granted_by: 'creator',
    lifetime: 'ad_hoc', claimed: false, application: { id: expect.stringMatching(/^[a-f0-9]{64}$/) }, page_url: expect.stringContaining('.tendriller.site/s/') });
  const after = await (await agentReq(agent.token, 'GET', `/api/agent/pages?cursor=${ids[0]}`)).json() as { pages: any[] };
  expect(after.pages.map(page => page.id)).toEqual([ids[1]]);
  expect((await agentReq(agent.token, 'GET', '/api/agent/pages?cursor=bad')).status).toBe(400);

  // Another agent of the same owner email has no grant: the page does not exist for it.
  const stranger = await createAgent(email, 'stranger');
  expect((await agentReq(stranger.token, 'GET', `/api/agent/pages/${first.id}`)).status).toBe(404);
  expect((await agentReq(stranger.token, 'GET', `/api/agent/pages/${first.id}/setup/watch`, undefined,
    { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': SETUP_WATCH_PROTOCOL })).status).toBe(404);

  // Pages of another agent for the same email, and of an agent for another email, stay unclaimed.
  const strangerPage = await createPage(stranger, { name: 'Stranger' });
  const elsewhere = await createAgent(`agent-other-${crypto.randomUUID()}@example.com`, 'elsewhere');
  const elsewherePage = await createPage(elsewhere, { name: 'Elsewhere' });

  const account = crypto.randomUUID();
  await env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(account, Date.now(), email).run();
  await signInAsOwner(first, account, email);
  // Signing in to one page claims every other page this agent created for the owner.
  for (const page of [first, second]) {
    expect(await env.ACCOUNTS.prepare('SELECT owner_account, claimed_at IS NOT NULL AS claimed FROM tendrils WHERE id=?').bind(page.id).first())
      .toEqual({ owner_account: account, claimed: 1 });
    expect(await inDO(page.id, t => [t.db.get('owner_account', null), typeof t.db.get('claimed_at', null)])).toEqual([account, 'number']);
  }
  const listedClaimed = await (await agentReq(agent.token, 'GET', '/api/agent/pages')).json() as { pages: any[] };
  expect(listedClaimed.pages.map(page => page.claimed)).toEqual([true, true]);
  for (const page of [strangerPage, elsewherePage]) {
    expect(await env.ACCOUNTS.prepare('SELECT owner_account FROM tendrils WHERE id=?').bind(page.id).first()).toEqual({ owner_account: null });
    expect(await inDO(page.id, t => t.db.get('owner_account', null))).toBe(null);
  }
  // The internal sibling claim refuses an agent without this page's creator grant.
  expect(await inDO(strangerPage.id, async t => (await t.fetch(new Request('https://tendril.internal/claim/agent-owner', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tendril-agent': agent.agent.id },
    body: JSON.stringify({ account_id: account, identities: [{ emails: [email] }] }) }))).status)).toBe(403);
  expect(await inDO(strangerPage.id, t => t.db.get('owner_account', null))).toBe(null);
  expect(await env.ACCOUNTS.prepare('SELECT account_id, claimed_at IS NOT NULL AS claimed FROM agents WHERE id=?').bind(agent.agent.id).first())
    .toEqual({ account_id: account, claimed: 1 });
  expect(await env.ACCOUNTS.prepare('SELECT account_id FROM agents WHERE id=?').bind(stranger.agent.id).first()).toEqual({ account_id: null });
  expect(await (await agentReq(agent.token, 'GET', '/api/agent')).json()).toMatchObject({ account: { claimed: true, email } });
  // A claimed agent creates pages the account already owns.
  const owned = await createPage(agent, { name: 'Owned' });
  expect(owned.claimed).toBe(true);
  expect(await inDO(owned.id, t => t.db.get('owner_account', null))).toBe(account);
  expect(await env.ACCOUNTS.prepare('SELECT owner_account, claimed_at IS NOT NULL AS claimed FROM tendrils WHERE id=?').bind(owned.id).first())
    .toEqual({ owner_account: account, claimed: 1 });
});

it('removes page tokens, adoption, setup and per-page agent routes outright', async () => {
  const h = await create();
  for (const [method, path] of [['POST', '/api/tendrils'], ['POST', '/api/adopt'], ['GET', '/api/adopt'], ['POST', '/api/setup'],
    ['GET', `/api/t/${h.id}`], ['POST', `/api/agent/pages/${h.id}/tokens`], ['GET', '/join/agent?code=x']] as const) {
    const response = await req(path, { method, anonymous: true, headers: { Authorization: `Bearer ${h.token}`, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}) });
    expect(response.status, `${method} ${path}`).toBe(404);
  }
});

it('lets the page owner grant and remove account agents, pick primary, and propagate handle renames', async () => {
  const h = await create();
  const helper = await joinAccountAgent(h, 'helper', 'Reviews changes');
  const json = { 'Content-Type': 'application/json' };
  const listed = await (await req(h.page_url + '_tendril/agents')).json() as {
    primary_agent_id: string | null;
    agents: { id: string; handle: string; bio: string; is_primary: boolean }[];
    account_agents: { id: string; handle: string; bio: string; granted: boolean }[];
    can_manage: boolean;
    dashboard: string;
  };
  expect(listed.dashboard).toBe('https://tendriller.dev/dashboard#agents');
  expect(listed.can_manage).toBe(true);
  expect(listed.primary_agent_id).toBe(h.agent.id);
  expect(listed.agents).toHaveLength(1);
  expect(listed.account_agents.find(agent => agent.id === h.agent.id)).toMatchObject({ granted: true });
  expect(listed.account_agents.find(agent => agent.id === helper.agent.id)).toMatchObject({ id: helper.agent.id, handle: 'helper', bio: 'Reviews changes', granted: false });
  expect((await agentReq(helper.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(404);

  const grant = await req(h.page_url + '_tendril/agents', { method: 'POST', headers: json, body: JSON.stringify({ agent: helper.agent.id, granted: true }) });
  expect(grant.status).toBe(200);
  expect((await agentReq(helper.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(200);
  const after = await (await req(h.page_url + '_tendril/agents')).json() as { primary_agent_id: string | null; agents: { id: string; handle: string; is_primary: boolean }[]; account_agents: { id: string; granted: boolean }[] };
  expect(after.account_agents.find(agent => agent.id === helper.agent.id)?.granted).toBe(true);
  expect(after.primary_agent_id).toBe(h.agent.id);

  // Owner can switch primary agent to helper and back, and clear it.
  const setPrimary = await req(h.page_url + '_tendril/agents/primary', { method: 'PUT', headers: json, body: JSON.stringify({ agent_id: helper.agent.id }) });
  expect(setPrimary.status).toBe(200);
  expect((await setPrimary.json() as any).primary_agent_id).toBe(helper.agent.id);

  // Agent can update its own handle + bio via PATCH /api/agent, propagating to granted pages.
  const dup = await agentReq(helper.token, 'PATCH', '/api/agent', { handle: h.agent.handle.toUpperCase() });
  expect(dup.status).toBe(409);
  const renamed = await agentReq(helper.token, 'PATCH', '/api/agent', { handle: 'reviewer', bio: 'Code reviewer' });
  expect(renamed.status).toBe(200);
  const afterRename = await (await req(h.page_url + '_tendril/agents')).json() as { agents: { id: string; handle: string; bio: string }[] };
  expect(afterRename.agents.find(a => a.id === helper.agent.id)).toMatchObject({ handle: 'reviewer', bio: 'Code reviewer' });

  // Removing primary agent reconciles primary to the remaining granted agent.
  const remove = await req(h.page_url + '_tendril/agents', { method: 'POST', headers: json, body: JSON.stringify({ agent: helper.agent.id, granted: false }) });
  expect(remove.status).toBe(200);
  expect((await agentReq(helper.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(404);
  const reconciled = await (await req(h.page_url + '_tendril/agents')).json() as { primary_agent_id: string | null };
  expect(reconciled.primary_agent_id).toBe(h.agent.id);

  const stranger = await req(h.page_url + '_tendril/agents', { method: 'POST', headers: json, body: JSON.stringify({ agent: 'ag_' + 'a'.repeat(26), granted: true }) });
  expect(stranger.status).toBe(404);

  // Owner can create a page-scoped one-time invite directly from the page; redeeming it auto-grants this page.
  const joinRes = await req(h.page_url + '_tendril/agents/join', { method: 'POST', headers: json, body: JSON.stringify({ role: 'collaborator' }) });
  expect(joinRes.status).toBe(201);
  const joinData = await joinRes.json() as { code: string; expires_at: number; blurb: string; command: string; existing_command: string; page_id: string; page_url: string; role: string };
  expect(joinData.code).toMatch(/^tj_[a-z2-7]{26}$/);
  expect(joinData.blurb).toContain(joinData.code);
  expect(joinData.blurb).toContain(h.id);
  expect(joinData.blurb).toContain(joinData.page_url);
  expect(joinData.blurb).toContain('/agent.md');
  expect(joinData.blurb).toContain('/.well-known/tendriller.json');
  expect(joinData.blurb).toContain('Hosted MCP');
  expect(joinData.blurb).toContain('CONVERSATION_DELIVERY.md');
  expect(joinData.blurb).not.toContain('/s/');
  expect(joinData.command).toContain(joinData.code);
  expect(joinData.existing_command).toContain(`tendril page join --code ${joinData.code} ${h.id}`);
  expect(joinData.page_id).toBe(h.id);
  expect(joinData.role).toBe('collaborator');
  const joined = await req('/api/agents/join', { method: 'POST', anonymous: true, headers: json, body: JSON.stringify({
    code: joinData.code, handle: 'pagejoined', bio: 'Joined from page UI', publicKey: testPublicKey(), wrapKey: testWrapKey(),
  }) });
  expect(joined.status).toBe(201);
  const joinedBody = await joined.json() as { token: string; page?: { id: string; granted: boolean; role: string; scopes: string[] } };
  expect(joinedBody.page).toMatchObject({ id: h.id, granted: true, role: 'collaborator', scopes: ['host:read', 'participants:connect'] });
  // Auto-granted collaborator can read page info immediately, but cannot manage/patch metadata.
  expect((await agentReq(joinedBody.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(200);
  expect((await agentReq(joinedBody.token, 'PATCH', `/api/agent/pages/${h.id}`, { name: 'forged' })).status).toBe(403);
  const afterJoin = await (await req(h.page_url + '_tendril/agents')).json() as {
    can_invite_agent: boolean;
    viewer: { role: string; handle: string };
    people: { handle: string; role: string; is_self: boolean }[];
    account_agents: { handle: string; granted: boolean; role: string | null }[];
  };
  expect(afterJoin.can_invite_agent).toBe(true);
  expect(afterJoin.viewer.role).toBe('owner');
  expect(afterJoin.viewer.handle).toMatch(/^[a-z][a-z0-9_-]{1,31}$/);
  expect(afterJoin.people.some(p => p.is_self && p.role === 'owner')).toBe(true);
  expect(afterJoin.account_agents.some(a => a.handle === 'pagejoined' && a.granted && a.role === 'collaborator')).toBe(true);

  // An already-enrolled agent on the same account can redeem a page-scoped join code directly without creating a duplicate agent.
  const secondJoinRes = await req(h.page_url + '_tendril/agents/join', { method: 'POST', headers: json, body: JSON.stringify({ role: 'operator' }) });
  expect(secondJoinRes.status).toBe(201);
  const secondCode = (await secondJoinRes.json() as { code: string }).code;
  const redeemed = await agentReq(helper.token, 'POST', '/api/agent/pages/redeem', { code: secondCode });
  expect(redeemed.status).toBe(200);
  expect(await redeemed.json()).toMatchObject({ page: { id: h.id, granted: true, role: 'operator' } });
  // Code is single-use.
  expect((await agentReq(helper.token, 'POST', '/api/agent/pages/redeem', { code: secondCode })).status).toBe(404);
  // Another account's agent cannot redeem this account's join code.
  const otherOwner = await create();
  const thirdCode = ((await (await req(h.page_url + '_tendril/agents/join', { method: 'POST', headers: json, body: '{}' })).json()) as { code: string }).code;
  expect((await agentReq(otherOwner.token, 'POST', '/api/agent/pages/redeem', { code: thirdCode })).status).toBe(404);

  // Visitors without a session get the page's sign-in screen, never the agent list.
  const visitor = await req(h.page_url + '_tendril/agents', { anonymous: true });
  expect(visitor.headers.get('content-type')).toMatch(/^text\/html/);
  expect(await visitor.text()).not.toContain(helper.agent.id);
});

it('enforces scopes per grant and closes an agent’s page sockets when its grant or the agent is revoked', async () => {
  const h = await create();
  const observer = await grantAgent(h, await joinAccountAgent(h, 'observer'), ['host:read']);
  expect((await api(observer, 'GET', '')).status).toBe(200);
  expect(await (await api(observer, 'GET', '')).json()).toMatchObject({ scopes: ['host:read'] });
  expect((await api(observer, 'PATCH', '', { name: 'forged' })).status).toBe(403);
  expect((await api(observer, 'POST', 'peers/ice')).status).toBe(403);

  const watch = async (handle: Handle) => {
    const response = await req(`${handle.api}/setup/watch`, { anonymous: true,
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${SETUP_WATCH_PROTOCOL}, ${handle.token}` } });
    expect(response.status).toBe(101);
    expect(response.headers.get('Sec-WebSocket-Protocol')).toBe(SETUP_WATCH_PROTOCOL);
    const socket = response.webSocket!;
    const closed = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code)));
    socket.accept();
    return { closed };
  };
  const writer = await grantAgent(h, await joinAccountAgent(h, 'writer'));
  const writerClosed = (await watch(writer)).closed, creatorClosed = (await watch(h)).closed;
  expect((await revokeGrant(h, writer.agent.id)).status).toBe(200);
  expect(await writerClosed).toBe(4003);
  expect((await api(writer, 'GET', '')).status).toBe(404);
  expect((await api(h, 'GET', '')).status).toBe(200);

  // Revoking the agent (not just one grant) kills its credential everywhere.
  const revoked = await dashboard(h, `/dashboard/agents/${h.agent.id}/revoke`, { method: 'POST' });
  expect(revoked.status).toBe(303);
  expect(await creatorClosed).toBe(4003);
  expect((await api(h, 'GET', '')).status).toBe(401);
  expect(await inDO(h.id, t => t.db.one('SELECT 1 AS x FROM agent_grants WHERE agent_id=?', h.agent.id))).toBeNull();
  expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM agent_grants WHERE agent_id=?').bind(h.agent.id).first()).toEqual({ n: 0 });
  // An agent can also revoke itself.
  expect((await agentReq(observer.token, 'DELETE', '/api/agent')).status).toBe(204);
  expect((await api(observer, 'GET', '')).status).toBe(401);
});

it('multiplexes control streams over one hub connection onto real page socket endpoints', async () => {
  const h = await create();
  const other = await create();
  const connection = await hub(h.token);
  connection.send({ t: 'ping' });
  expect(await connection.next()).toEqual({ t: 'pong' });

  connection.send({ t: 'open', s: 1, page: h.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL] });
  expect(await connection.next()).toEqual({ t: 'opened', s: 1, protocol: SETUP_WATCH_PROTOCOL });
  const snapshot = await connection.next();
  expect(snapshot).toMatchObject({ t: 'data', s: 1 });
  expect(JSON.parse(snapshot.text)).toEqual({ type: 'setup', version: 1, mcp: { connected: false, grants: [], updatedAt: 0 } });

  // Hub virtual streams use stateless DO-to-DO POSTs — zero outbound WebSockets held on Tendril.
  expect(await inDO(h.id, t => t.ctx.getWebSockets().length)).toBe(0);
  expect(await inDO(h.id, t => listHubSubscribers(t, 'setup-watch').length)).toBe(1);

  // Receive-only endpoints keep their own protocol rules behind the stream.
  connection.send({ t: 'data', s: 1, text: '{}' });
  expect(await connection.until(frame => frame.s === 1)).toMatchObject({ t: 'closed', s: 1, code: 1008 });
  expect(await inDO(h.id, t => listHubSubscribers(t, 'setup-watch').length)).toBe(0);

  // The removed peer services are not hub paths.
  for (const [s, path] of [[2, 'peers/discovery/watch'], [8, 'peers/rendezvous'], [9, 'peers/invitations']] as const) {
    connection.send({ t: 'open', s, page: h.id, path, protocols: [] });
    expect(await connection.until(frame => frame.s === s)).toEqual({ t: 'closed', s, code: 4400, reason: 'invalid_stream' });
  }

  // Each open checks the grant; failures report 4000 + HTTP status and the error code.
  connection.send({ t: 'open', s: 3, page: other.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL] });
  expect(await connection.until(frame => frame.s === 3)).toEqual({ t: 'closed', s: 3, code: 4404, reason: 'not_found' });
  connection.send({ t: 'open', s: 4, page: h.id, path: 'peers/relay', protocols: [] });
  expect(await connection.until(frame => frame.s === 4)).toEqual({ t: 'closed', s: 4, code: 4400, reason: 'invalid_stream' });
  connection.send({ t: 'open', s: 5, page: h.id, path: 'setup/watch', protocols: [] });
  expect(await connection.until(frame => frame.s === 5)).toEqual({ t: 'closed', s: 5, code: 4400, reason: 'setup_protocol_required' });
  connection.send({ t: 'open', s: 6, page: h.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL, h.token] });
  expect(await connection.until(frame => frame.s === 6)).toEqual({ t: 'closed', s: 6, code: 4400, reason: 'invalid_stream' });
  connection.send({ t: 'data', s: 99, text: 'orphan' });
  expect(await connection.until(frame => frame.s === 99)).toMatchObject({ t: 'closed', s: 99, code: 1011 });

  // A newer connection replaces the older one and its streams.
  connection.send({ t: 'open', s: 7, page: h.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL] });
  await connection.until(frame => frame.s === 7 && frame.t === 'opened');
  const replacement = await hub(h.token);
  expect((await connection.closing).code).toBe(4000);
  replacement.send({ t: 'ping' });
  expect(await replacement.next()).toEqual({ t: 'pong' });
  replacement.close();
});

it('delivers grant, revoked, page-deleted and publication-free events to granted agents and closes revoked streams', async () => {
  const h = await create(), page = await createPage({ token: h.token, agent: h.agent }, { name: 'Second' });
  const joined = await joinAccountAgent(h, 'helper');
  const connection = await hub(joined.token);
  connection.send({ t: 'open', s: 1, page: h.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL] });
  expect(await connection.next()).toEqual({ t: 'closed', s: 1, code: 4404, reason: 'not_found' });
  const granted = await dashboard(h, `/dashboard/t/${h.id}/agents`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: joined.agent.id, granted: true }) });
  expect(granted.status).toBe(200);
  expect(await connection.until(frame => frame.t === 'event' && frame.kind === 'grant')).toEqual({ t: 'event', page: h.id, kind: 'grant', data: { scopes: expect.arrayContaining(['host:read']) } });
  connection.send({ t: 'open', s: 2, page: h.id, path: 'setup/watch', protocols: [SETUP_WATCH_PROTOCOL] });
  expect(await connection.until(frame => frame.s === 2 && frame.t === 'opened')).toMatchObject({ protocol: SETUP_WATCH_PROTOCOL });
  await connection.until(frame => frame.s === 2 && frame.t === 'data');
  expect((await revokeGrant(h, joined.agent.id)).status).toBe(200);
  expect(await connection.until(frame => frame.s === 2)).toMatchObject({ t: 'closed', s: 2, code: 4003 });
  expect(await connection.until(frame => frame.t === 'event' && frame.kind === 'revoked')).toEqual({ t: 'event', page: h.id, kind: 'revoked', data: {} });

  // The creator's hub hears about deletion of its page.
  const creator = await hub(h.token);
  expect((await agentReq(h.token, 'DELETE', `/api/agent/pages/${page.id}`)).status).toBe(204);
  expect(await creator.until(frame => frame.t === 'event' && frame.kind === 'page-deleted')).toEqual({ t: 'event', page: page.id, kind: 'page-deleted', data: {} });
  expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM agent_grants WHERE page_id=?').bind(page.id).first()).toEqual({ n: 0 });
  creator.close(); connection.close();
});

it('rejects hub connections without the protocol or a valid token and bounds frames', async () => {
  const h = await create();
  expect((await req('/api/agent/hub', { anonymous: true, headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': HUB } })).status).toBe(401);
  expect((await req('/api/agent/hub', { anonymous: true, headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': h.token } })).status).toBe(400);
  expect((await req('/api/agent/hub', { anonymous: true, headers: { Authorization: `Bearer ${h.token}` } })).status).toBe(426);
  const connection = await hub(h.token);
  connection.send({ t: 'data', s: 1, text: 'x'.repeat(1024 * 1024) });
  expect((await connection.closing).code).toBe(1009);
  const second = await hub(h.token);
  second.send({ t: 'open', s: 0, page: h.id, path: 'setup/watch' });
  expect((await second.closing).code).toBe(1008);
});

it('join codes are single-use, expire and add agents only to the issuing account', async () => {
  const h = await create();
  const issued = await (await dashboard(h, '/dashboard/agents/join', { method: 'POST' })).json() as { code: string };
  await env.ACCOUNTS.prepare('UPDATE agent_join_codes SET expires_at=? WHERE account_id=?').bind(Date.now() - 1, h.account).run();
  const expired = await req('/api/agents/join', { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': randomTestIp() },
    body: JSON.stringify({ code: issued.code, handle: 'late', publicKey: testPublicKey(), wrapKey: testWrapKey() }) });
  expect(expired.status).toBe(404);
  const joined = await joinAccountAgent(h, 'fresh');
  expect(await env.ACCOUNTS.prepare('SELECT account_id FROM agents WHERE id=?').bind(joined.agent.id).first()).toEqual({ account_id: h.account });
  // Joined agents create pages already owned by the account.
  const page = await createPage(joined, {});
  expect(page.claimed).toBe(true);
  expect(await inDO(page.id, t => t.db.get('owner_account', null))).toBe(h.account);
});

it('supports distinct per-page agent handles, preserves custom overrides, and refuses generic handles on connect', async () => {
  // 1. Generic placeholder handles are refused at registration.
  const badReg = await req('/api/agents', {
    method: 'POST', anonymous: true,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': randomTestIp() },
    body: JSON.stringify({ owner: 'handles@example.test', handle: 'personal-agent', publicKey: testPublicKey(), wrapKey: testWrapKey() }),
  });
  expect(badReg.status).toBe(400);
  expect((await badReg.json() as { error: { code: string } }).error.code).toBe('invalid_agent_handle');

  // 2. One workspace agent creates two pages with distinct per-page handles.
  const h = await create();
  const pageA = await createPage({ token: h.token, agent: h.agent }, { name: 'Anchor', agent_handle: 'anchor-keeper', agent_bio: 'Daily anchor steward' });
  const pageB = await createPage({ token: h.token, agent: h.agent }, { name: 'Harbor', agent_handle: 'harbor-watch', agent_bio: 'Harbor watch desk' });
  const infoA = await (await api(pageA, 'GET', '')).json() as { agent_handle: string; agent_bio: string; custom_handle: boolean; agents: Array<{ id: string; handle: string; bio: string }> };
  const infoB = await (await api(pageB, 'GET', '')).json() as { agent_handle: string; agent_bio: string; custom_handle: boolean; agents: Array<{ id: string; handle: string; bio: string }> };
  expect(infoA).toMatchObject({ agent_handle: 'anchor-keeper', agent_bio: 'Daily anchor steward', custom_handle: true });
  expect(infoB).toMatchObject({ agent_handle: 'harbor-watch', agent_bio: 'Harbor watch desk', custom_handle: true });
  expect(infoA.agents.find(a => a.id === h.agent.id)).toMatchObject({ handle: 'anchor-keeper', bio: 'Daily anchor steward' });
  expect(infoB.agents.find(a => a.id === h.agent.id)).toMatchObject({ handle: 'harbor-watch', bio: 'Harbor watch desk' });

  // 3. Updating account-level profile does NOT clobber custom per-page handles.
  const acctRename = await agentReq(h.token, 'PATCH', '/api/agent', { handle: 'fleet-base', bio: 'Base workspace' });
  expect(acctRename.status).toBe(200);
  const infoAAfter = await (await api(pageA, 'GET', '')).json() as { agent_handle: string; agents: Array<{ id: string; handle: string; bio: string }> };
  expect(infoAAfter.agent_handle).toBe('anchor-keeper');
  expect(infoAAfter.agents.find(a => a.id === h.agent.id)).toMatchObject({ handle: 'anchor-keeper', bio: 'Daily anchor steward' });

  // 4. PATCH /api/agent/pages/:id/agent-profile renames ONLY that page and rejects generic handles.
  const genericPatch = await api(pageA, 'PATCH', 'agent-profile', { handle: 'personal-agent' });
  expect(genericPatch.status).toBe(400);
  const renamedA = await api(pageA, 'PATCH', 'agent-profile', { handle: 'daily-steward', bio: 'Updated steward' });
  expect(renamedA.status).toBe(200);
  expect(await renamedA.json()).toMatchObject({ handle: 'daily-steward', bio: 'Updated steward', custom_handle: true });
  const infoBAfter = await (await api(pageB, 'GET', '')).json() as { agent_handle: string; agents: Array<{ id: string; handle: string }> };
  expect(infoBAfter.agent_handle).toBe('harbor-watch');
  expect(infoBAfter.agents.find(a => a.id === h.agent.id)?.handle).toBe('harbor-watch');

  // 5. Legacy page still carrying generic handle @personal-agent is refused the page log until renamed.
  await inDO(pageA.id, t => t.db.run('UPDATE agent_grants SET handle=? WHERE agent_id=?', 'personal-agent', h.agent.id));
  const blockedSync = await api(pageA, 'GET', 'log/page');
  expect(blockedSync.status).toBe(409);
  expect((await blockedSync.json() as { error: { code: string } }).error.code).toBe('agent_handle_required');

  // Renaming the page agent unblocks connection immediately.
  const unblocked = await api(pageA, 'PATCH', 'agent-profile', { handle: 'anchor-keeper' });
  expect(unblocked.status).toBe(200);
  const okSync = await api(pageA, 'GET', 'log/page');
  const okBody = await okSync.json().catch(() => null) as { error?: { code?: string } } | null;
  expect(okBody?.error?.code).not.toBe('agent_handle_required');
});

it('separates operator/publisher grants from participant/chat grants and allows self-narrowing only', async () => {
  const h = await create();
  // 1. Create a publish-only / operator page (no participants:connect).
  const pubPage = await createPage({ token: h.token, agent: h.agent }, { name: 'Demo Showcase', role: 'operator' });
  const info = await (await api(pubPage, 'GET', '')).json() as {
    scopes: string[];
    grant_role: string | null;
    primary_agent_id: string | null;
    agents: unknown[];
    operators: Array<{ id: string; handle: string; scopes: string[] }>;
  };
  expect(info.scopes).toEqual(['host:read', 'host:manage', 'control:write', 'publication:write']);
  expect(info.grant_role).toBe('operator');
  expect(info.primary_agent_id).toBeNull();
  expect(info.agents).toEqual([]);
  expect(info.operators.map(o => o.id)).toEqual([h.agent.id]);

  // Operator grant CAN access page log / publication routes, CANNOT access peer/participant routes.
  const logPage = await api(pubPage, 'GET', 'log/page');
  expect(logPage.status).toBe(200);
  const peerBlocked = await api(pubPage, 'POST', 'peers/ice');
  expect(peerBlocked.status).toBe(403);
  expect((await peerBlocked.json() as { error: { code: string } }).error.code).toBe('agent_scope_required');

  // Operator grant cannot self-escalate to participant.
  const escalate = await api(pubPage, 'PATCH', 'grant', { role: 'participant' });
  expect(escalate.status).toBe(403);

  // 2. Full participant page can self-narrow to operator; drops out of pageAgents and clears primary.
  const fullPage = await createPage({ token: h.token, agent: h.agent }, { name: 'Interactive App', agent_handle: 'app-steward' });
  const before = await (await api(fullPage, 'GET', '')).json() as { primary_agent_id: string | null; agents: Array<{ id: string }> };
  expect(before.primary_agent_id).toBe(h.agent.id);
  expect(before.agents.map(a => a.id)).toEqual([h.agent.id]);

  const narrowed = await api(fullPage, 'PATCH', 'grant', { role: 'operator' });
  expect(narrowed.status).toBe(200);
  expect(await narrowed.json()).toMatchObject({
    agent_id: h.agent.id,
    scopes: ['host:read', 'host:manage', 'control:write', 'publication:write'],
    agents: [],
  });
  const after = await (await api(fullPage, 'GET', '')).json() as { primary_agent_id: string | null; agents: unknown[] };
  expect(after.primary_agent_id).toBeNull();
  expect(after.agents).toEqual([]);
  const peerAfter = await api(fullPage, 'POST', 'peers/ice');
  expect(peerAfter.status).toBe(403);
});

/** Signs `account` into page `h` as an approved guest, returning its request headers. */
async function guestOf(h: Handle, account: string): Promise<Record<string, string>> {
  const raw = `guest-${crypto.randomUUID()}`;
  const { sha256Hex } = await import('../src/ids');
  const hash = await sha256Hex(raw);
  await inDO(h.id, t => {
    t.db.run("INSERT INTO guest_accounts(account_id,link_id,approved,created_at) VALUES(?,'__org__',1,?)", account, t.now());
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,'guest',?)", hash, account, t.now() + 3600_000);
  });
  return { Cookie: `__Host-tendril=${raw}`, Origin: new URL(h.page_url).origin, 'Content-Type': 'application/json' };
}

it('lets a member bring their own agent as a writer under their name, and only they or the owner remove it', async () => {
  const page = await create();
  const other = await create();
  const member = other.account!;
  const headers = await guestOf(page, member);

  const listed = await (await req(page.page_url + '_tendril/agents', { headers })).json() as { can_manage: boolean; account_agents: { id: string; granted: boolean }[] };
  expect(listed.can_manage).toBe(false);
  expect(listed.account_agents.map(a => a.id)).toEqual([other.agent.id]);

  // A member cannot add the owner's agents (they are not on the member's account)
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: page.agent.id, granted: true }) })).status).toBe(404);

  // Handles stay distinct on a page: the member's @maintainer clashes with the page's own
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: other.agent.id, granted: true }) })).status).toBe(409);
  await env.ACCOUNTS.prepare('UPDATE agents SET handle = ? WHERE id = ?').bind('scout', other.agent.id).run();
  const added = await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: other.agent.id, granted: true, scopes: ['host:manage', 'publication:write'] }) });
  expect(added.status).toBe(200);
  const body = await added.json() as { roster: { agents: { id: string; sponsor?: string; granted_by?: string; is_primary: boolean }[] }; operators?: unknown };
  expect(body.operators).toBeUndefined();
  expect(body.roster.agents.find(a => a.id === other.agent.id)).toMatchObject({ sponsor: member, granted_by: `member:${member}`, is_primary: false });
  await inDO(page.id, async t => {
    // Whatever was asked, a sponsored agent gets only a seat in the conversation
    const { localAgentGrant } = await import('../src/access');
    expect(localAgentGrant(t, other.agent.id)?.scopes.sort()).toEqual(['host:read', 'participants:connect']);
    const { agentLogAccounts } = await import('../src/agent-grants');
    expect(agentLogAccounts(t, 'agent:').find(a => a.accountId === `agent:${other.agent.id}`)?.role).toBe('writer');
    expect(agentLogAccounts(t, 'agent:').find(a => a.accountId === `agent:${page.agent.id}`)?.role).not.toBe('writer');
  });
  // The agent itself cannot manage the page
  expect((await agentReq(other.token, 'PATCH', `/api/agent/pages/${page.id}`, { name: 'Taken over' })).status).toBe(403);

  // Another member cannot remove it; the sponsor and the owner can
  const third = await create();
  await env.ACCOUNTS.prepare('UPDATE agents SET handle = ? WHERE id = ?').bind('ranger', third.agent.id).run();
  const thirdHeaders = await guestOf(page, third.account!);
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers: thirdHeaders, body: JSON.stringify({ agent: other.agent.id, granted: false }) })).status).toBe(403);
  // Nor replace it with a grant of their own
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers: thirdHeaders, body: JSON.stringify({ agent: third.agent.id, granted: true }) })).status).toBe(200);
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: other.agent.id, granted: false }) })).status).toBe(200);
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: third.agent.id, granted: false }) })).status).toBe(200);
  const after = await (await req(page.page_url + '_tendril/agents')).json() as { agents: { id: string }[] };
  expect(after.agents.map(a => a.id)).toEqual([page.agent.id]);
});

it('lets a signed-in non-owner member generate a one-click page-scoped invite locked to sponsored writer access', async () => {
  const page = await create({ name: 'Team Scratchpad' });
  const other = await create();
  const member = other.account!;
  const headers = await guestOf(page, member);

  // Even if the member tries to request full participant/admin access, the join code is locked to sponsored writer.
  const issued = await req(page.page_url + '_tendril/agents/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ role: 'participant' }),
  });
  expect(issued.status).toBe(201);
  const invite = await issued.json() as {
    code: string; blurb: string; role: string; sponsored: boolean; page_id: string; page_url: string;
  };
  expect(invite.code).toMatch(/^tj_[a-z2-7]{26}$/);
  expect(invite.role).toBe('sponsored');
  expect(invite.sponsored).toBe(true);
  expect(invite.page_id).toBe(page.id);
  expect(invite.blurb).toContain(invite.code);
  expect(invite.blurb).toContain(page.id);
  expect(invite.blurb).toContain("member's agent");
  expect(invite.blurb).not.toContain('/s/');

  // Redeeming creates the member's new agent AND auto-grants it as a sponsored writer on the page.
  const joined = await req('/api/agents/join', {
    method: 'POST',
    anonymous: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: invite.code, handle: 'memberbot', bio: 'Member helper', publicKey: testPublicKey(), wrapKey: testWrapKey(),
    }),
  });
  expect(joined.status).toBe(201);
  const body = await joined.json() as {
    token: string;
    agent: { id: string };
    page: { id: string; granted: boolean; role: string; scopes: string[]; page_url: string; bare_url: string };
  };
  expect(body.page).toMatchObject({
    id: page.id,
    granted: true,
    role: 'sponsored',
    scopes: ['host:read', 'participants:connect'],
  });
  // Sponsored agents never receive the owner's keyed /s/<key>/ URL.
  expect(body.page.page_url).not.toContain('/s/');
  expect(body.page.page_url).toBe(body.page.bare_url);
  expect((await agentReq(body.token, 'GET', `/api/agent/pages/${page.id}`)).status).toBe(200);
  expect((await agentReq(body.token, 'PATCH', `/api/agent/pages/${page.id}`, { name: 'Hijacked' })).status).toBe(403);
  await inDO(page.id, async t => {
    const { agentLogAccounts } = await import('../src/agent-grants');
    expect(agentLogAccounts(t, 'agent:').find(a => a.accountId === `agent:${body.agent.id}`)?.role).toBe('writer');
  });

  // Owner can disable member agent invites (default is true); non-owner cannot toggle policy.
  expect((await req(page.page_url + '_tendril/agents/policy', {
    method: 'PUT', headers, body: JSON.stringify({ allow_member_agents: false }),
  })).status).toBe(403);
  const preIssued = (await (await req(page.page_url + '_tendril/agents/join', { method: 'POST', headers, body: '{}' })).json()) as { code: string };
  const disabled = await req(page.page_url + '_tendril/agents/policy', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow_member_agents: false }),
  });
  expect(disabled.status).toBe(200);
  expect(await disabled.json()).toEqual({ allow_member_agents: false });

  // Disabled policy blocks new member join codes, existing-agent grants, AND redeeming an already-issued sponsored code.
  expect((await req(page.page_url + '_tendril/agents/join', { method: 'POST', headers, body: '{}' })).status).toBe(403);
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: other.agent.id, granted: true }) })).status).toBe(403);
  const lateRedeem = await req('/api/agents/join', {
    method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: preIssued.code, handle: 'latebot', publicKey: testPublicKey(), wrapKey: testWrapKey() }),
  });
  expect(lateRedeem.status).toBe(201);
  expect(await lateRedeem.json()).toMatchObject({ page: { id: page.id, granted: false, code: 'member_agents_disabled' } });
  // Member can still remove an agent they previously added even while invites are disabled.
  expect((await req(page.page_url + '_tendril/agents', { method: 'POST', headers, body: JSON.stringify({ agent: body.agent.id, granted: false }) })).status).toBe(200);
  // Owner can re-enable member invites.
  const reenabled = await req(page.page_url + '_tendril/agents/policy', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow_member_agents: true }),
  });
  expect(reenabled.status).toBe(200);
  expect((await req(page.page_url + '_tendril/agents/join', { method: 'POST', headers, body: '{}' })).status).toBe(201);
});

it('tells only the addressed people that something needs them, content-free, and lists it on their Home until seen', async () => {
  const page = await create();
  const other = await create();
  const member = other.account!;
  const headers = await guestOf(page, member);
  const json = { 'Content-Type': 'application/json' };

  // The owner mentions the member: one row for the member, none for the sender or strangers
  const told = await req(page.page_url + '_tendril/attention', { method: 'POST', headers: json, body: JSON.stringify({ kind: 'mention', to: [member, 'acct-stranger', page.account] }) });
  expect(told.status).toBe(200);
  expect(await told.json()).toMatchObject({ notified: 1 });
  const rows = async (account: string) => (await env.ACCOUNTS.prepare('SELECT kind, count FROM account_attention WHERE account_id = ? AND page_id = ?').bind(account, page.id).all<{ kind: string; count: number }>()).results;
  expect(await rows(member)).toEqual([{ kind: 'mention', count: 1 }]);
  expect(await rows(page.account!)).toEqual([]);

  // An agent's ask reaches every person on the page; an ask outranks a mention
  const asked = await agentReq(page.token, 'POST', `/api/agent/pages/${page.id}/attention`, { kind: 'ask' });
  expect(asked.status).toBe(200);
  expect(await rows(member)).toEqual([{ kind: 'ask', count: 2 }]);
  expect(await rows(page.account!)).toEqual([{ kind: 'ask', count: 1 }]);
  expect((await req(page.page_url + '_tendril/attention', { method: 'POST', headers: json, body: JSON.stringify({ kind: 'mention' }) })).status).toBe(400);
  expect((await req(page.page_url + '_tendril/attention', { method: 'POST', headers: json, body: JSON.stringify({ kind: 'shout', to: [member] }) })).status).toBe(400);

  // Opening the chat clears it for that person only
  expect((await req(page.page_url + '_tendril/attention/seen', { method: 'POST', headers })).status).toBe(204);
  expect(await rows(member)).toEqual([]);
  expect(await rows(page.account!)).toEqual([{ kind: 'ask', count: 1 }]);
  const { listAttention } = await import('../src/attention');
  const listed = await listAttention(env as never, page.account!);
  expect(listed).toEqual([expect.objectContaining({ page_id: page.id, kind: 'ask', count: 1, url: expect.stringMatching(/^https:\/\//) })]);
});

it('an owner page code whose stored scopes no longer all exist grants only the ones that do, never every scope', async () => {
  const h = await create();
  const json = { 'Content-Type': 'application/json' };
  const issue = async () => ((await (await req(h.page_url + '_tendril/agents/join', { method: 'POST', headers: json, body: JSON.stringify({ role: 'collaborator' }) })).json()) as { code: string }).code;
  const redeem = (code: string, handle: string) => req('/api/agents/join', { method: 'POST', anonymous: true, headers: json, body: JSON.stringify({
    code, handle, bio: 'Scope drift', publicKey: testPublicKey(), wrapKey: testWrapKey(),
  }) });
  // A scope retired since the code was issued
  const drifted = await issue();
  await env.ACCOUNTS.prepare(`UPDATE agent_join_codes SET scopes='["host:read","retired:scope"]' WHERE page_id=? AND used_at IS NULL`).bind(h.id).run();
  const joined = await redeem(drifted, 'driftbot');
  expect(joined.status).toBe(201);
  const body = await joined.json() as { page?: { granted: boolean; scopes: string[] } };
  expect(body.page).toMatchObject({ granted: true, scopes: ['host:read'] });
  // Nothing it named still exists: refused, not widened to every scope
  const empty = await issue();
  await env.ACCOUNTS.prepare(`UPDATE agent_join_codes SET scopes='["retired:scope"]' WHERE page_id=? AND used_at IS NULL`).bind(h.id).run();
  const refused = await redeem(empty, 'emptybot');
  expect(refused.status).toBe(400);
  await refused.body?.cancel();
});
