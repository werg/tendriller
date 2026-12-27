import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentClient } from '../client.ts';
import { TOKEN, PAGE } from './support/fake-hub.ts';

type HostHandler = (url: URL, init: RequestInit) => Response | Promise<Response>;

const service = 'https://service.test';
const pageUrl = `https://${PAGE}.pages.test/s/${'a'.repeat(26)}/`;
const path = `/api/agent/pages/${PAGE}/log`;
const bare = `https://pages.test${path}`;
const own = `${service}${path}`;
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

/** A network: `hosts[hostname]` answers, or throws as an unreachable host does. */
function network(hosts: Readonly<Record<string, HostHandler | undefined>>, agentLogUrls: unknown[] | null = [bare, own]) {
  const calls: { host: string; path: string; token: string | null; redirect: RequestRedirect | undefined; method: string }[] = [];
  const fetchFn: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    calls.push({ host: url.hostname, path: url.pathname, token: headers.get('Authorization'), redirect: init.redirect, method: init.method ?? 'GET' });
    if (url.href === `${own}/page`) return Response.json({ logId: null, ...(agentLogUrls ? { agentLogUrls } : {}) });
    const answer = hosts[url.hostname];
    if (!answer) throw refused();
    return answer(url, init);
  };
  const routes: { route: string; reason?: string }[] = [];
  const client = createAgentClient({ service, token: TOKEN }, { fetch: fetchFn });
  const open = (page = client.page(PAGE)) => page.logTransport({ pageUrl, onRoute: value => routes.push(value) });
  return { calls, routes, client, open, transport: open() };
}
const ok: HostHandler = url => Response.json({ from: url.hostname });
const pull = (transport: ReturnType<typeof network>['transport']) => transport.fetch(`${pageUrl}_tendril/log/pullAfter?a=1`, { method: 'GET' });

test('the page host is used while it answers, and never sees the token', async () => {
  const { transport, calls, routes } = network({ [`${PAGE}.pages.test`]: ok, 'pages.test': ok, 'service.test': ok });
  assert.deepEqual(await (await pull(transport)).json(), { from: `${PAGE}.pages.test` });
  assert.deepEqual(await transport.check(), { reachable: true, route: null });
  assert.deepEqual(calls.map(call => [call.host, call.token]), [[`${PAGE}.pages.test`, null], [`${PAGE}.pages.test`, null]]);
  assert.deepEqual(routes, []);
});

test('an error answer from the page host is the answer, not a reason to move', async () => {
  const { transport, routes } = network({ [`${PAGE}.pages.test`]: () => new Response('{}', { status: 503 }), 'pages.test': ok });
  assert.equal((await pull(transport)).status, 503);
  assert.deepEqual(await transport.check(), { reachable: false, route: null, status: 503 });
  assert.deepEqual(routes, []);
});

test('a filter that answers with its own web page counts as an unreachable host', async () => {
  const page: HostHandler = () => new Response('<h1>Blocked by policy</h1>', { status: 403, headers: { 'Content-Type': 'text/html' } });
  const { transport, routes } = network({ [`${PAGE}.pages.test`]: page, 'pages.test': page, 'service.test': ok });
  assert.deepEqual(await (await pull(transport)).json(), { from: 'service.test' });
  assert.deepEqual(routes, [{ route: own, reason: 'HTTP 403' }]);
  const nowhere = network({ [`${PAGE}.pages.test`]: page, 'pages.test': page });
  assert.deepEqual(await nowhere.transport.check(), { reachable: false, route: null, status: 403 });
});

test('a refused page host moves the log to the bare pages domain, with the token, and stays there', async () => {
  const { transport, calls, routes } = network({ 'pages.test': ok, 'service.test': ok });
  const answers = await Promise.all([pull(transport), pull(transport), pull(transport)]);
  assert.deepEqual(await Promise.all(answers.map(answer => answer.json())), Array(3).fill({ from: 'pages.test' }));
  assert.equal(calls.filter(call => call.path === `${path}/page`).length, 1, 'concurrent calls find the route once');
  assert.deepEqual(routes, [{ route: bare, reason: 'ECONNREFUSED' }]);
  assert.equal(transport.route, bare);
  const before = calls.length;
  await pull(transport);
  assert.deepEqual(calls.slice(before), [{ host: 'pages.test', path: `${path}/pullAfter`, token: `Bearer ${TOKEN}`, redirect: 'manual', method: 'GET' }]);
  assert.deepEqual(await transport.check(), { reachable: true, route: bare });
});

test('a bare domain that only redirects, serves a web page, or is refused, leaves the service origin', async () => {
  for (const apex of [
    undefined,
    (() => new Response('<h1>Parked</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })) satisfies HostHandler,
    ((url: URL) => new Response(null, { status: 308, headers: { Location: `${service}${url.pathname}` } })) satisfies HostHandler,
  ]) {
    const { transport, routes } = network({ ...(apex ? { 'pages.test': apex } : {}), 'service.test': ok });
    assert.deepEqual(await (await pull(transport)).json(), { from: 'service.test' });
    assert.deepEqual(routes.map(value => value.route), [own]);
  }
});

test('with no address left the caller hears the page host’s own failure', async () => {
  for (const { transport } of [network({}), network({ 'service.test': ok }, null)]) {
    await assert.rejects(pull(transport), (error: unknown) => (error as { cause?: { code?: string } } | null | undefined)?.cause?.code === 'ECONNREFUSED');
    assert.deepEqual(await transport.check(), { reachable: false, route: null, reason: 'ECONNREFUSED' });
  }
});

test('the token goes only to this page’s log path on the service or on the domain the page lives under', async () => {
  const other = 'b'.repeat(12);
  const any = { 'evil.test': ok, 'pages.test': ok, 'service.test': ok, 'test': ok };
  for (const url of [
    `https://evil.test${path}`,
    `http://pages.test${path}`,
    `https://pages.test:8443${path}`,
    `https://pages.test/api/agent/pages/${other}/log`,
    `https://pages.test/api/agent/pages/${PAGE}`,
    `${bare}?x=1`,
    `https://user:pw@pages.test${path}`,
    'not a url',
    7,
  ]) {
    const { transport, calls } = network(any, [url]);
    await assert.rejects(pull(transport), { message: 'fetch failed' }, String(url));
    assert.deepEqual(calls.filter(call => call.token && call.path !== `${path}/page`), [], String(url));
  }
});

test('an address that stops answering gives way to the page host again', async () => {
  const hosts: Record<string, HostHandler | undefined> = { 'pages.test': ok };
  const { transport } = network(hosts);
  await pull(transport);
  assert.equal(transport.route, bare);
  delete hosts['pages.test'];
  hosts[`${PAGE}.pages.test`] = ok;
  assert.deepEqual(await (await pull(transport)).json(), { from: `${PAGE}.pages.test` });
  assert.equal(transport.route, null);
});

test('an address that starts answering with a filter page is left, and a redirect never counts as the log', async () => {
  const blocked: HostHandler = () => new Response('<h1>Blocked</h1>', { status: 403, headers: { 'Content-Type': 'text/html' } });
  const hosts: Record<string, HostHandler | undefined> = { 'pages.test': ok, 'service.test': ok };
  const { transport } = network(hosts);
  await pull(transport);
  assert.equal(transport.route, bare);
  hosts['pages.test'] = () => Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  assert.equal((await pull(transport)).status, 403, 'an error of the log itself is an answer');
  hosts['pages.test'] = blocked;
  assert.deepEqual(await (await pull(transport)).json(), { from: 'service.test' });
  assert.equal(transport.route, own);
  // A captive portal sends the page host's callers to its own sign-in page
  const portal: HostHandler = () => new Response(null, { status: 302, headers: { Location: 'https://portal.test/login' } });
  const captive = network({ [`${PAGE}.pages.test`]: portal });
  assert.deepEqual(await captive.transport.check(), { reachable: false, route: null, status: 302 });
  assert.equal(captive.calls[0]?.redirect, 'manual');
  assert.equal((await network({ [`${PAGE}.pages.test`]: portal, 'pages.test': ok }).transport.check()).route, bare);
});

test('one caller giving up does not end the search the others wait on', async () => {
  let open = () => {};
  const gate = new Promise<void>(resolve => { open = () => resolve(); });
  const slow: HostHandler = async (url, init) => {
    await Promise.race([
      gate,
      new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })),
    ]);
    return ok(url, init);
  };
  const { transport } = network({ 'pages.test': slow, 'service.test': ok });
  const leaving = new AbortController();
  const first = transport.fetch(`${pageUrl}_tendril/log/pullAfter?a=1`, { method: 'GET', signal: leaving.signal });
  const second = pull(transport);
  setTimeout(() => leaving.abort(Error('left')), 20);
  await assert.rejects(first, { message: 'left' });
  open();
  assert.deepEqual(await (await second).json(), { from: 'pages.test' });
  assert.equal(transport.route, bare);
});

test('an aborted call is not retried', async () => {
  const { transport, calls } = network({ 'pages.test': ok });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(transport.fetch(`${pageUrl}_tendril/log/info`, { method: 'POST', body: '[]', signal: controller.signal }));
  assert.equal(calls.length, 1);
});

test('the client\'s next transport of the page starts where the last one found the log', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const hosts: Record<string, HostHandler | undefined> = { 'pages.test': ok, 'service.test': ok };
  const { transport, calls, routes, client, open } = network(hosts);
  await pull(transport);
  const before = calls.length;
  // The CLI opens the page's log again under the application's identity
  const next = open(client.page(PAGE, { applicationId: 'app' }));
  assert.equal(next.route, null);
  assert.deepEqual(await next.check(), { reachable: true, route: bare });
  assert.deepEqual(calls.slice(before).map(call => [call.host, call.path]), [['pages.test', `${path}/capabilities`]], 'the refused host is not tried again');
  assert.deepEqual(routes, Array(2).fill({ route: bare, reason: 'ECONNREFUSED' }));
  // Later on the page's own host has its turn again: it alone carries live signals
  t.mock.timers.tick(5 * 60_000);
  hosts[`${PAGE}.pages.test`] = ok;
  const later = open();
  assert.deepEqual(await (await pull(later)).json(), { from: `${PAGE}.pages.test` });
  assert.equal(later.route, null);
});

test('a kept address that stopped answering is dropped for the page host and a new search', async () => {
  const hosts: Record<string, HostHandler | undefined> = { 'pages.test': ok, 'service.test': ok };
  const { transport, open, routes } = network(hosts);
  await pull(transport);
  delete hosts['pages.test'];
  const next = open();
  assert.deepEqual(await (await pull(next)).json(), { from: 'service.test' });
  assert.deepEqual(routes.map(value => value.route), [bare, bare, own]);
  assert.deepEqual(await open().check(), { reachable: true, route: own });
});

test('addresses an earlier `log/page` named save asking for them', async () => {
  const { transport, calls, client } = network({ 'pages.test': ok });
  await client.page(PAGE, { applicationId: 'app' }).request('/log/page');
  await pull(transport);
  assert.equal(calls.filter(call => call.path === `${path}/page`).length, 1);
  assert.equal(transport.route, bare);
});
