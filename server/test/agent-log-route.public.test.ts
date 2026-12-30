import { expect, it } from 'vitest';
import { env, exports } from 'cloudflare:workers';
import { LOG_WIRE_TYPE, connectLogService, createLog, createLogIdentity, decodeLogValue, encodeLogValue, LogSession, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { CHRONOLOG_PROTOCOL, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import '../src/quickjs';
import { createAgentClient } from '../../contract/client.ts';
import { accountRoleOf, registersOf } from '../../session/log-grants.ts';
import { homeInboxId } from '../../contract/keyring.ts';
import { preparePublication, publishPageRelease, uploadReleaseAssets } from '../../contract/publication.ts';
import { openLogPage } from '../../session/log-page.ts';
import { agentLogApexResponse, agentLogUrls, isAgentLogPath } from '../src/agent-log-route';
import type { Env } from '../src/env';
import { agentReq, base64urlKey, create, createAgent, createPage, failLogIdWrite, grantAgent, joinAccountAgent, req, revokeGrant, sleep, type Handle } from './helpers';

const APEX = 'https://tendriller.site';
const SERVICE = 'https://tendriller.dev';
const raw = (url: string, init: RequestInit = {}) => exports.default.fetch(new Request(url, { ...init, redirect: 'manual' }));
const logPath = (h: Handle, method: string) => `/api/agent/pages/${h.id}/log/${method}`;

/** An agent whose network refuses every page host: it reaches the two origins the service names, nothing else. */
function confined(token: string) {
  const asked: string[] = [];
  return {
    asked,
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url.hostname);
      if (url.hostname !== 'tendriller.site' && url.hostname !== 'tendriller.dev') throw new TypeError('fetch failed');
      const headers = new Headers(init.headers); headers.set('Authorization', `Bearer ${token}`);
      // As every real client asks: the log compresses a large answer, and it must arrive compressed once
      headers.set('Accept-Encoding', 'gzip');
      const { cache: _cache, credentials: _credentials, ...rest } = init as RequestInit & { credentials?: string };
      return raw(url.href, { ...rest, headers });
    }) as typeof fetch,
  };
}

it.each([APEX, SERVICE])('a granted agent opens, writes and follows the page log through %s without the page host', async origin => {
  const h = await create(), net = confined(h.token);
  const page = await (await agentReq(h.token, 'GET', logPath(h, 'page'))).json() as { agentLogUrls: string[]; logId: string | null };
  expect(page.agentLogUrls).toEqual([`${APEX}/api/agent/pages/${h.id}/log`, `${SERVICE}/api/agent/pages/${h.id}/log`]);
  const base = page.agentLogUrls.find(url => url.startsWith(origin + '/'))!;
  const owner = createLogIdentity(), host = connectLogService(base, { fetch: net.fetch, signals: false });
  // `openLog` goes through the page's object, which gives the creating agent the log
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: `agent:${h.agent.id}`,
  });
  const { logId } = genesis;
  const topic = { hash: 'a'.repeat(64), reduce: () => ({ state: [] }) };
  const session = new LogSession({ logId, genesis, host, identity: owner, programs: [topic],
    initialBindings: [{ topic: 'feed', programHash: topic.hash, initialState: [] }] });
  await session.authorCommand({ topic: 'feed', command: 'add', input: { n: 1 } });
  expect((await session.syncWithHost()).pushedCount).toBe(1);
  // What was written there is on the page's own log, and the other way round
  const elsewhere = connectLogService(`${h.page_url}_tendril/log`, { fetch: ((url: string, init: RequestInit) => {
    const { cache: _cache, credentials: _credentials, ...rest } = init as RequestInit & { credentials?: string }; return raw(url, rest);
  }) as typeof fetch, signals: false });
  expect((await elsewhere.pullAfter(logId, '/', '')).entries).toHaveLength(1);
  expect((await host.pullAfter(logId, '/', '')).entries).toHaveLength(1);
  expect(new Set(net.asked)).toEqual(new Set([new URL(origin).hostname]));
});

it('tells a granted agent what a private page stores, as its keyed page address does, and nobody without the grant', async () => {
  const h = await create(), asked = encodeLogValue([null, ['c'.repeat(64)]]) as BodyInit;
  const ask = (url: string, headers: HeadersInit = {}) => raw(`${url}?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE, ...headers }, body: asked });
  const keyed = await ask(`${h.page_url}_tendril/log/holdsContent`);
  expect(keyed.status).toBe(200);
  const answer = await keyed.text();
  for (const origin of [APEX, SERVICE]) {
    const granted = await ask(origin + logPath(h, 'holdsContent'), { Authorization: `Bearer ${h.token}` });
    expect(granted.status, origin).toBe(200);
    expect(await granted.text()).toBe(answer);
    expect((await ask(origin + logPath(h, 'holdsContent'))).status).toBe(401);
  }
  // The page's address without its key still refuses the question
  expect((await ask(`${new URL(h.page_url).origin}/_tendril/log/holdsContent`)).status).toBe(403);
});

it('answers only a live credential with a grant on that page', async () => {
  const h = await create(), other = await create({ name: 'Other' });
  const stranger = await createAgent(`stranger-${crypto.randomUUID()}@example.com`, 'stranger');
  for (const origin of [APEX, SERVICE]) {
    const at = (page: Handle, headers: HeadersInit = {}, method = 'info') =>
      raw(`${origin}${logPath(page, method)}?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE, ...headers }, body: encodeLogValue([]) as BodyInit });
    expect((await at(h)).status).toBe(401);
    expect((await at(h, { Authorization: `Bearer ta_${'a'.repeat(32)}` })).status).toBe(401);
    expect((await at(h, { Authorization: `Bearer ${stranger.token}` })).status).toBe(404);
    expect((await at(other, { Authorization: `Bearer ${h.token}` })).status).toBe(404);
    expect((await at(h, { Authorization: `Bearer ${h.token}` })).status).toBe(200);
  }
  // A grant that may only read the host's facts gets no log
  const helper = await joinAccountAgent(h, 'reader');
  const reader = await grantAgent(h, helper, ['host:read']);
  expect((await raw(`${APEX}${logPath(h, 'info')}?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { Authorization: `Bearer ${reader.token}`, 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([]) as BodyInit })).status).toBe(403);
  // A revoked grant ends the route at once
  const revoked = await grantAgent(h, helper, ['host:read', 'participants:connect']);
  const info = () => raw(`${APEX}${logPath(h, 'info')}?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { Authorization: `Bearer ${revoked.token}`, 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([]) as BodyInit });
  expect((await info()).status).toBe(200);
  await revokeGrant(h, helper.agent.id);
  expect((await info()).status).toBe(404);
});

it('the bare pages domain serves nothing else, and nothing ambient', async () => {
  const h = await create(), auth = { Authorization: `Bearer ${h.token}` };
  // Every other path still sends a visitor to the service origin
  for (const path of ['/', '/api/readiness', '/mcp', '/api/agent', `/api/agent/pages/${h.id}`, `/api/agent/pages/${h.id}/release`,
    `/api/agent/pages/${h.id}/logs`, `/api/agent/pages/${h.id}/log/`, `/api/agent/pages/${h.id}/log/../archive`, `/api/agent/pages/not-a-page/log/page`]) {
    const response = await raw(APEX + path, { headers: auth });
    expect(response.status, path).toBe(308);
    expect(new URL(response.headers.get('Location')!).origin).toBe(SERVICE);
  }
  // www stays a redirect for the log path too
  expect((await raw(`https://www.tendriller.site${logPath(h, 'page')}`, { headers: auth })).status).toBe(308);
  // A page's code could set a cookie for the shared domain: a cookie is no credential there
  const cookie = await raw(APEX + logPath(h, 'page'), { headers: { Cookie: `td_session=x; __Host-td=${h.token}` } });
  expect(cookie.status).toBe(401);
  const answer = await raw(APEX + logPath(h, 'page'), { headers: { ...auth, Origin: 'https://attacker.example', Cookie: 'planted=1' } });
  expect(answer.status).toBe(200);
  expect(answer.headers.get('Content-Type')).toContain('application/json');
  expect(answer.headers.get('Cache-Control')).toBe('no-store');
  expect(answer.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
  for (const name of ['Set-Cookie', 'Access-Control-Allow-Origin']) expect(answer.headers.get(name), name).toBeNull();
  // The page object's internal calls are no more reachable here than on the page host
  for (const method of ['push-signal', 'sync-authority', 'check-session', 'anchor-due'])
    expect((await raw(APEX + logPath(h, method), { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })).status, method).toBe(404);
});

it('names the bare pages domain only where the service answers there', () => {
  const id = 'a'.repeat(12), path = `/api/agent/pages/${id}/log`;
  const urls = (vars: Partial<Env>) => agentLogUrls({ ...env, PAGE_HOST_SUFFIX: '', ...vars } as Env, id);
  expect(urls({})).toEqual([`${APEX}${path}`, `${SERVICE}${path}`]);
  // Staging pages live under the production service's name; loopback and previews have no bare domain of their own
  expect(urls({ PUBLIC_BASE: 'https://staging.tendriller.dev', PAGE_BASE_DOMAIN: 'tendriller.dev' })).toEqual([`https://staging.tendriller.dev${path}`]);
  expect(urls({ PUBLIC_BASE: 'https://service.localhost', PAGE_BASE_DOMAIN: 'pages.localhost' })).toEqual([`https://service.localhost${path}`]);
  expect(urls({ PAGE_HOST_SUFFIX: '--p-0123456789ab' })).toEqual([`${SERVICE}${path}`]);
  expect(isAgentLogPath(`${path}/pullAfter`)).toBe(true);
  expect(isAgentLogPath(`${path}/home/boot`)).toBe(true);
  expect(isAgentLogPath(`${path}/%2e%2e/archive`)).toBe(false);
  expect(agentLogApexResponse(new Response('{}', { headers: { 'Set-Cookie': 'a=1', 'Access-Control-Allow-Origin': '*' } })).headers.get('Set-Cookie')).toBeNull();
});

it('an agent opens a private page and hears a person on it while its network refuses every page host', { timeout: 60_000 }, async () => {
  const identity = createLogIdentity();
  const h = await create({ agentKeys: { publicKey: base64urlKey(identity.publicKeyHex), wrapKey: Array.from(identity.wrapPublicKey, byte => byte.toString(16).padStart(2, '0')).join('') } });
  const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
  const net = confined(h.token), routes: string[] = [];
  const client = createAgentClient({ service: SERVICE, token: h.token }, { fetch: net.fetch });
  const page = client.page(h.id);
  const transport = page.logTransport({ pageUrl: base, onRoute: ({ route }) => routes.push(route) });
  const settings = {
    imports: { 'app/notes': 'export default { reduce: (state, tx) => ({ ok: true, state: [...(state ?? []), tx.payload.arguments.text] }) };' },
    topics: { notes: { module: 'app/notes', initialState: [] } }, privateLog: true, syncIntervalMs: 0, peers: false, signals: false };
  const agent = await openLogPage({ ...settings, base, identity, store: new MemoryBytesStore(), fetch: transport.fetch,
    pageInfo: () => page.request('/log/page'),
    attest: (deviceHex: string) => page.request('/log/attest', { method: 'POST', body: { deviceHex } }),
    stateDefinition: (body: unknown) => page.request('/log/definition', { method: 'PUT', body }),
    openLog: async (param: unknown) => {
      const answer = await page.fetch(`${page.base}/log/openLog?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([param]) as BodyInit });
      return (decodeLogValue(new Uint8Array(await answer.arrayBuffer())) as { result: unknown }).result;
    } } as never);
  let person: Awaited<ReturnType<typeof openLogPage>> | undefined;
  try {
    expect(agent.app.keyrings({ scope: 'central' }), 'the host holds the page\'s key from the start').toHaveLength(1);
    await agent.background;
    expect(agent.created).toBe(true);
    expect(routes).toEqual([`${APEX}/api/agent/pages/${h.id}/log`]);
    // The owner opens the page in a browser, on the page's own host
    person = await openLogPage({ ...settings, base, store: new MemoryBytesStore(),
      fetch: (input: RequestInfo | URL, init?: RequestInit) => req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init) } as never);
    await person.background;
    for (let i = 0; i < 20 && !person.app.isMember(); i++) await person.app.sync();
    await agent.app.sync();
    await person.app.sync();
    await person.app.write('notes', 'add', { command: 'add', arguments: { text: 'is anyone there?' } });
    await person.app.sync();
    for (let i = 0; i < 40 && !(agent.app.topic('notes') as string[] | null)?.length; i++) { await agent.app.sync(); await sleep(50); }
    expect(agent.app.topic('notes')).toEqual(['is anyone there?']);
    // and answers, through the same route
    await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'yes, listening' } });
    await agent.app.sync();
    await person.app.sync();
    expect(person.app.topic('notes')).toEqual(['is anyone there?', 'yes, listening']);
    // The page's host was asked and refused; every answer came from the two origins the service named
    expect(net.asked.filter(name => name.endsWith('.tendriller.site')).length).toBeGreaterThan(0);
    expect(net.asked.filter(name => name === 'tendriller.site').length).toBeGreaterThan(0);
  } finally {
    await person?.app.close();
    await agent.app.close();
    client.close();
  }
});

it('an agent makes a page for its owner with an area agents do not read', { timeout: 60_000 }, async () => {
  const identity = createLogIdentity();
  const h = await create({ agentKeys: { publicKey: base64urlKey(identity.publicKeyHex), wrapKey: Array.from(identity.wrapPublicKey, byte => byte.toString(16).padStart(2, '0')).join('') } });
  const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`, client = createAgentClient({ service: SERVICE, token: h.token }, { fetch: confined(h.token).fetch }), page = client.page(h.id);
  // The owner has a Home, which has published the key pages link with
  const inbox = Array.from(createLogIdentity().wrapPublicKey, byte => byte.toString(16).padStart(2, '0')).join(''), homes = await createPage({ token: h.token, agent: h.agent });
  await env.ACCOUNTS!.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at, inbox_key) VALUES ('account', ?, ?, ?, ?, ?)")
    .bind(h.account!, homes.id, h.account!, Date.now(), inbox).run();
  const program = {
    imports: { 'app/notes': 'export default { reduce: (state, tx) => ({ ok: true, state: [...(state ?? []), tx.payload.arguments.text] }) };' },
    topics: { notes: { module: 'app/notes', initialState: [] }, journal: { module: 'app/notes', initialState: [] } }, groups: { journal: { members: ['owner'], agents: false } },
    privateLog: true, syncIntervalMs: 0, peers: false, signals: false };
  const agent = await openLogPage({ ...program, base, identity, store: new MemoryBytesStore(), fetch: page.logTransport({ pageUrl: base }).fetch,
    pageInfo: () => page.request('/log/page'),
    attest: (deviceHex: string) => page.request('/log/attest', { method: 'POST', body: { deviceHex } }),
    openLog: async (param: unknown) => {
      const answer = await page.fetch(`${page.base}/log/openLog?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([param]) as BodyInit });
      return (decodeLogValue(new Uint8Array(await answer.arrayBuffer())) as { result: unknown }).result;
    } } as never);
  let owner: Awaited<ReturnType<typeof openLogPage>> | undefined;
  try {
    expect(agent.created).toBe(true);
    // The page is its owner's from its first entry on, and the agent stays an administrator
    const regs = registersOf(agent.app);
    expect([accountRoleOf(regs, h.account!), accountRoleOf(regs, `agent:${h.agent.id}`)]).toEqual(['owner', 'admin']);
    expect(agent.app.keyrings({ scope: 'central' })).toHaveLength(1);
    const { seal } = await (await req(`${base}_tendril/log/home-seal`)).json() as { seal: { keyring: string; inbox: string } };
    expect([principalOfSubject(deviceSubjectOf(seal.keyring)), seal.inbox]).toEqual([agent.app.keyrings({ scope: 'home' })[0]!.principalHex, await homeInboxId(inbox)]);
    await agent.background;
    // Its owner makes that area's key, and writes there
    owner = await openLogPage({ ...program, base, store: new MemoryBytesStore(),
      fetch: (input: RequestInfo | URL, init?: RequestInit) => req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init) } as never);
    await owner.background;
    for (let i = 0; i < 40 && (!owner.app.isMember() || owner.app.status.awaitingKeys); i++) { await owner.app.sync(); await sleep(50); }
    await owner.app.write('journal', 'add', { command: 'add', arguments: { text: 'for me alone' } });
    for (let i = 0; i < 40 && owner.app.status.pendingOperations > 0; i++) { await owner.app.sync(); await sleep(50); }
    expect(owner.app.topic('journal')).toEqual(['for me alone']);
    expect(owner.app.status.pendingOperations).toBe(0);
    await agent.app.sync();
    const own = agent.app.groupOfTopic('journal')!;
    expect([agent.app.holdsGroup(own), agent.app.session.getGroupKey(own), agent.app.topic('journal')]).toEqual([false, null, []]);
  } finally { await owner?.app.close(); await agent.app.close(); client.close(); }
});

/** An agent that made a page's first data and first release on its device, with nothing of the log at the host yet. */
async function gathered() {
  const identity = createLogIdentity();
  const h = await create({ agentKeys: { publicKey: base64urlKey(identity.publicKeyHex), wrapKey: Array.from(identity.wrapPublicKey, byte => byte.toString(16).padStart(2, '0')).join('') } });
  const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`, net = confined(h.token), client = createAgentClient({ service: SERVICE, token: h.token }, { fetch: net.fetch }), page = client.page(h.id);
  const opened: number[] = [], wrote: string[] = [], route = page.logTransport({ pageUrl: base }).fetch;
  const agent = await openLogPage({ base, identity, store: new MemoryBytesStore(), gather: true, privateLog: true, syncIntervalMs: 0, peers: false, signals: false,
    imports: { 'app/notes': 'export default { reduce: (state, tx) => ({ ok: true, state: [...(state ?? []), tx.payload.arguments.text] }) };' }, topics: { notes: { module: 'app/notes', initialState: [] } },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => { const at = String(input instanceof Request ? input.url : input); if (at.includes('submitEntries')) wrote.push(at); return route(input as string, init); },
    pageInfo: () => page.request('/log/page'),
    attest: (deviceHex: string) => page.request('/log/attest', { method: 'POST', body: { deviceHex } }),
    openLog: async (param: unknown) => {
      const answer = await page.fetch(`${page.base}/log/openLog?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([param]) as BodyInit });
      opened.push(answer.status);
      const body = decodeLogValue(new Uint8Array(await answer.arrayBuffer())) as { result?: unknown; error?: string };
      if (!answer.ok) throw Object.assign(Error(body.error ?? `The page host answered ${answer.status}`), { code: `http_${answer.status}` });
      return body.result;
    } } as never);
  const release = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>first</title>') }]);
  await publishPageRelease({ ...release, session: agent.app as never, request: (path, init) => page.request(path, init as never) });
  const logId = async () => (await (await agentReq(h.token, 'GET', logPath(h, 'page'))).json() as { logId: string | null }).logId;
  expect(await logId(), 'the page has no log yet').toBeNull();
  const served = async () => (await (await agentReq(h.token, 'GET', `/api/agent/pages/${h.id}`)).json() as { version?: { current?: number } }).version?.current;
  return { h, page, agent, release, opened, wrote, logId, served, close: async () => { await agent.app.close(); client.close(); } };
}

it("serves a page from the request that opens its log, where the agent's first release came along", { timeout: 60_000 }, async () => {
  const { agent, opened, wrote, served, close } = await gathered();
  try {
    await agent.handIn!({ closes: true });
    expect([opened, wrote]).toEqual([[200], []]);
    expect(await served()).toBeGreaterThan(0);
  } finally { await close(); }
});

it('serves that release once the command runs again, where the request failed with the log already there', { timeout: 60_000 }, async () => {
  const { h, page, agent, release, opened, logId, served, close } = await gathered(), restore = await failLogIdWrite(h.id);
  try {
    await expect(agent.handIn!({ closes: true })).rejects.toThrow();
    expect(opened[0]).toBe(400);
    expect(await logId()).not.toBeNull();
    // What a publication does first: its files go to the host, which holds them already
    await uploadReleaseAssets((path, init) => page.request(path, init as never), release.files, release.assets);
    expect(await served() ?? 0).toBeGreaterThan(0);
  } finally { await restore(); await close(); }
});
