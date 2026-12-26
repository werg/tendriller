import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { agentReq, create, createAgent, joinAccountAgent, randomTestIp, req, testPublicKey, testWrapKey, type Handle } from './helpers';

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => req(path, { method: 'POST', anonymous: true,
  headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': randomTestIp(), ...headers }, body: JSON.stringify(body) });
const keys = () => ({ publicKey: testPublicKey(), wrapKey: testWrapKey() });
type Asked = { secret: string; user_code: string; approve_url: string; expires_at: number };
async function ask(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Asked> {
  const res = await post('/api/agents/access', body, headers);
  expect(res.status, await res.clone().text()).toBe(201);
  return await res.json() as Asked;
}
const status = async (asked: Asked) => await (await post('/api/agents/access/status', { secret: asked.secret })).json() as Record<string, unknown>;
const open = (h: Handle | null, url: string) => { const at = new URL(url); return req(at.pathname + at.search, { anonymous: true, redirect: 'manual', headers: h ? { Cookie: h.session! } : {} }); };
const decide = (h: Handle, asked: Asked, fields: [string, string][], origin = 'https://tendriller.dev') => {
  const at = new URL(asked.approve_url);
  return req(at.pathname + at.search, { method: 'POST', anonymous: true, redirect: 'manual',
    headers: { Cookie: h.session!, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
};
const approval = (asked: Asked, ...rest: [string, string][]): [string, string][] => [['decision', 'approve'], ['code', asked.user_code], ['role', 'participant'], ...rest];

it('an agent on a new machine asks for a page, its owner approves, and only the asking keys join with publish access', async () => {
  const h = await create({ name: 'Garden' }), mine = keys();
  const asked = await ask({ page: h.page_url, handle: 'laptop', bio: 'Publishes the garden', ...mine });
  expect(asked.approve_url).not.toContain(new URL(h.page_url).pathname.split('/')[2]);
  expect(await status(asked)).toMatchObject({ state: 'pending' });
  expect((await post('/api/agents/join', { code: asked.secret, handle: 'laptop', ...mine })).status).toBe(404);

  const signedOut = await open(null, asked.approve_url);
  expect(signedOut.status).toBe(401);
  expect(await signedOut.text()).not.toContain('laptop');
  const review = await (await open(h, asked.approve_url)).text();
  expect(asked.user_code).toMatch(/^[A-HJKMNP-Z2-7]{4}-[A-HJKMNP-Z2-7]{4}$/);
  for (const text of ['@laptop', 'Garden', asked.user_code, 'Publishes the garden']) expect(review).toContain(text);

  expect((await decide(h, asked, approval(asked), 'https://evil.example')).status).toBe(403);
  expect((await decide(h, asked, [['decision', 'approve'], ['code', 'AAAA-AAAA'], ['role', 'participant']])).status).toBe(400);
  expect(await status(asked)).toMatchObject({ state: 'pending' });
  expect((await decide(h, asked, approval(asked))).status).toBe(200);
  expect(await status(asked)).toMatchObject({ state: 'approved', enrolled: false, handle: 'laptop', pages: [{ id: h.id }], list_pages: false });

  expect((await post('/api/agents/join', { code: asked.secret, handle: 'laptop', ...keys() })).status).toBe(404);
  const joined = await post('/api/agents/join', { code: asked.secret, handle: 'renamed', ...mine });
  expect(joined.status).toBe(201);
  const agent = await joined.json() as { token: string; agent: Record<string, unknown>; page: Record<string, unknown> };
  expect(agent.agent).toMatchObject({ handle: 'laptop', claimed: true });
  expect(agent.page).toMatchObject({ id: h.id, granted: true, scopes: expect.arrayContaining(['host:manage', 'publication:write']) });
  expect((await agentReq(agent.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(200);
  expect((await agentReq(agent.token, 'GET', '/api/agent/pages?scope=account')).status).toBe(403);
  expect((await post('/api/agents/join', { code: asked.secret, handle: 'laptop', ...mine })).status).toBe(404);
});

it('declined, expired and foreign requests give nothing', async () => {
  const h = await create({ name: 'Mine' }), other = await create({ name: 'Other' });
  const denied = await ask({ page: h.id, handle: 'denied-one', ...keys() });
  expect((await decide(h, denied, [['decision', 'deny']])).status).toBe(200);
  expect(await status(denied)).toEqual(expect.objectContaining({ state: 'denied' }));
  expect(await (await decide(h, denied, approval(denied))).text()).toContain('Declined');
  expect(await status(denied)).toMatchObject({ state: 'denied' });

  const foreign = await ask({ page: h.id, handle: 'foreign-one', ...keys() });
  expect((await open(other, foreign.approve_url)).status).toBe(403);
  expect((await decide(other, foreign, approval(foreign, ['page', h.id]))).status).toBe(403);
  // A picked page must be the approver's own too
  const picked = await ask({ handle: 'picked-one', ...keys() });
  expect((await decide(other, picked, approval(picked, ['page', h.id]))).status).toBe(400);
  expect(await status(picked)).toMatchObject({ state: 'pending' });

  await env.ACCOUNTS.prepare('UPDATE agent_access_requests SET expires_at=? WHERE handle=?').bind(Date.now() - 1, 'foreign-one').run();
  expect((await decide(h, foreign, approval(foreign))).status).toBe(410);
  expect(await status(foreign)).toMatchObject({ state: 'expired' });
  expect((await post('/api/agents/access/status', { secret: 'tj_' + 'a'.repeat(26) })).status).toBe(404);
  // A page made for the signed-in person, but not claimed yet, says how to claim it
  const email = await env.ACCOUNTS.prepare('SELECT email FROM accounts WHERE id=?').bind(h.account).first<string>('email');
  const early = await create({ claim: false, owner: email! });
  const unclaimed = await ask({ page: early.id, handle: 'early-one', ...keys() });
  expect((await open(h, unclaimed.approve_url)).status).toBe(409);
  expect((await decide(h, unclaimed, approval(unclaimed))).status).toBe(409);
  expect((await open(other, unclaimed.approve_url)).status).toBe(403);
  // The answer does not tell whether a page or an account exists
  const unknown = await ask({ page: 'zzzzzzzzzzzz', handle: 'unknown-one', ...keys() });
  expect(Object.keys(unknown).sort()).toEqual(Object.keys(foreign).sort());
});

it('without a page the owner named by email finds the request, picks pages and may share only the page list', async () => {
  const h = await create({ name: 'First' });
  const email = await env.ACCOUNTS.prepare('SELECT email FROM accounts WHERE id=?').bind(h.account).first<string>('email');
  const taken = await joinAccountAgent(h, 'claude');
  const page = await agentReq(taken.token, 'POST', '/api/agent/pages', { name: 'Second' });
  expect(page.status).toBe(201);
  const second = (await page.json() as { id: string }).id;
  const mine = keys(), asked = await ask({ owner: email!.toUpperCase(), handle: 'claude', ...mine });
  const index = await (await open(h, 'https://tendriller.dev/connect')).text();
  expect(index).toContain('@claude');
  expect(index).not.toContain(asked.user_code);
  const stranger = await create({ name: 'Stranger' });
  expect(await (await open(stranger, 'https://tendriller.dev/connect')).text()).not.toContain('@claude');
  // Found from the list, the code is not filled in: the person types what the agent shows
  const bare = await (await open(h, asked.approve_url.split('?')[0]!)).text();
  expect(bare).not.toContain(asked.user_code);
  expect(bare).toContain('@claude-2');
  const byCode = await req('/connect', { method: 'POST', anonymous: true, redirect: 'manual', headers: { Cookie: h.session!, Origin: 'https://tendriller.dev', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: asked.user_code.toLowerCase() }).toString() });
  expect(byCode.headers.get('Location')).toBe(new URL(asked.approve_url).pathname + '?code=' + asked.user_code);

  expect((await decide(h, asked, approval(asked, ['page', second], ['list', '1']))).status).toBe(200);
  const agent = await (await post('/api/agents/join', { code: asked.secret, handle: 'claude', ...mine })).json() as { token: string; agent: { id: string; [key: string]: unknown }; page: Record<string, unknown>; list_pages: boolean };
  expect(agent).toMatchObject({ agent: { handle: 'claude-2' }, list_pages: true, page: { id: second, granted: true } });
  const listed = await (await agentReq(agent.token, 'GET', '/api/agent/pages?scope=account')).json() as { pages: Array<{ id: string; [key: string]: unknown }> };
  const first = listed.pages.find(item => item.id === h.id);
  expect(first).toMatchObject({ name: 'First', granted: false, scopes: [], bare_url: expect.any(String), page_url: null, open_url: null });
  expect(JSON.stringify(first)).not.toContain('/s/');
  expect(listed.pages.find(item => item.id === second)).toMatchObject({ granted: true });
  expect((await agentReq(agent.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(404);

  // The connected agent asks for the page it found; approval grants it at once, with the role chosen
  const more = await ask({ page: h.id }, { Authorization: `Bearer ${agent.token}` });
  expect((await decide(h, more, [['decision', 'approve'], ['code', more.user_code], ['role', 'collaborator']])).status).toBe(200);
  expect(await status(more)).toMatchObject({ state: 'approved', enrolled: true, role: 'collaborator', pages: [{ id: h.id }] });
  expect((await agentReq(agent.token, 'GET', `/api/agent/pages/${h.id}`)).status).toBe(200);
  expect((await agentReq(agent.token, 'PATCH', `/api/agent/pages/${h.id}`, { name: 'x' })).status).toBe(403);
  expect((await open(stranger, more.approve_url))).toBeTruthy();

  await req('/connect', { method: 'POST', anonymous: true, headers: { Cookie: h.session!, Origin: 'https://tendriller.dev', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ unlist: agent.agent.id }).toString() });
  expect((await agentReq(agent.token, 'GET', '/api/agent/pages?scope=account')).status).toBe(403);
});

it('an agent without an account and malformed requests are refused by name', async () => {
  const unclaimed = await createAgent(`nobody-${crypto.randomUUID()}@example.com`, 'unclaimed-one');
  const refused = await post('/api/agents/access', {}, { Authorization: `Bearer ${unclaimed.token}` });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: 'claim_required' } });
  for (const [body, code] of [[{ page: 'nope' }, 'invalid_page'], [{ owner: 'nope' }, 'invalid_owner'], [{ role: 'owner' }, 'invalid_agent_role'], [{ extra: 1 }, 'bad_request']] as const)
    expect(await (await post('/api/agents/access', { handle: 'bad-one', ...keys(), ...body })).json()).toMatchObject({ error: { code } });
});
