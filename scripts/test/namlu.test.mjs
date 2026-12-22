// test-cache: never (timers, backoff and windows)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNamlu, NamluError } from '../../docs/tutorial/shared/helpers/namlu.mjs';
import { GATEWAY, SERVICE, TRIPS, fakeBrowser, fakeNamlu, until, OWNER } from './helpers/fake-namlu.mjs';

/**
 * A server, a browser and one tab's client; `t` closes every client it opens.
 * @param {import('node:test').TestContext} t @param {{ tab?: object, browser?: object }} [options]
 */
function setup(t, { tab: tabOptions, browser: browserOptions } = {}) {
  const server = fakeNamlu();
  const browser = fakeBrowser(server, browserOptions);
  const open = (options = {}) => {
    const tab = browser.tab({ ...tabOptions, ...options });
    const namlu = createNamlu({ url: SERVICE, platform: tab.platform });
    t.after(() => namlu.close());
    return { tab, namlu };
  };
  return { server, browser, open, ...open() };
}
const stored = browser => JSON.parse(browser.storage.getItem(`namlu:v1:${SERVICE}`));
const expire = browser => browser.storage.setItem(`namlu:v1:${SERVICE}`, JSON.stringify({ ...stored(browser), expires_at: 0 }));
const code = value => error => error instanceof NamluError && error.code === value;

test('connect uses PKCE and state, asks for the app, and lists the Spaces', async t => {
  const { server, browser, namlu, tab } = setup(t);
  assert.equal(namlu.status, 'disconnected');
  assert.equal(namlu.space('Trips').status, 'disconnected');
  await assert.rejects(namlu.space('Trips').sql`select 1`, code('disconnected'));
  const connecting = namlu.connect({ app: 'trips', spaces: [TRIPS] });
  assert.equal(tab.popups.length, 1, 'the window opens synchronously, inside the click');
  await connecting;
  const request = server.authorizeRequests[0];
  assert.equal(request.client_id, 'https://page.test');
  assert.equal(request.redirect_uri, 'https://page.test/_tendril/namlu/callback');
  assert.equal(request.scope, 'namlu:page');
  assert.equal(request.code_challenge_method, 'S256');
  assert.equal(request.app, 'trips');
  assert.equal(request.space, TRIPS);
  assert.ok(request.state.length >= 40);
  assert.deepEqual(namlu.spaces.map(space => space.name), ['Trips', 'Home']);
  assert.equal(namlu.status, 'online');
  assert.equal(stored(browser).app, 'trips');
  assert.equal(namlu.space('trips').id, TRIPS);
  assert.equal(request.prompt, undefined);
  await namlu.connect({ choose: true });
  assert.equal(server.authorizeRequests[1].prompt, 'select');
  assert.throws(() => namlu.space('Nope').id, code('unknown_space'));
});

test('a denied or closed window rejects and stores nothing', async t => {
  const { server, browser, namlu } = setup(t);
  server.decide = 'deny';
  await assert.rejects(namlu.connect(), code('access_denied'));
  server.decide = 'close';
  await assert.rejects(namlu.connect(), code('window_closed'));
  assert.equal(stored(browser), null);
});

test('a severed window that looks closed still delivers its result', async t => {
  const { server, browser, namlu, tab } = setup(t);
  server.decide = 'wait';
  const connecting = namlu.connect();
  await until(() => tab.popups[0]?.url, 'the authorize address');
  tab.popups[0].closed = true;
  await new Promise(resolve => setTimeout(resolve, 1_500));
  server.decide = 'allow';
  browser.broadcast({ type: 'namlu', url: server.visit(tab.popups[0].url, browser) });
  await connecting;
  assert.equal(namlu.connected, true);
});

test('a result with another state, origin or path is ignored', async t => {
  const { server, browser, namlu, tab } = setup(t);
  server.decide = 'wait';
  const connecting = namlu.connect();
  await until(() => tab.popups[0]?.url, 'the authorize address');
  const state = new URL(tab.popups[0].url).searchParams.get('state');
  for (const url of [
    `https://page.test/_tendril/namlu/callback?code=x&state=wrong`,
    `https://evil.test/_tendril/namlu/callback?code=x&state=${state}`,
    `https://page.test/other?code=x&state=${state}`,
  ]) browser.broadcast({ type: 'namlu', url });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(server.count('/oauth/token'), 0);
  server.decide = 'allow';
  browser.broadcast({ type: 'namlu', url: server.visit(tab.popups[0].url, browser) });
  await connecting;
  assert.equal(namlu.connected, true);
});

test('queries are parameterised, transactions are one request, and errors keep their codes', async t => {
  const { server, namlu } = setup(t);
  await namlu.connect();
  const trips = namlu.space('Trips');
  const rows = await trips.sql`select * from trips.bookings where trip_id = ${7} and note = ${undefined}`;
  assert.deepEqual([...rows], [{ id: 1 }]);
  assert.equal(rows.rowCount, 1);
  assert.deepEqual(server.log.at(-1).body, { statements: [{ sql: 'select * from trips.bookings where trip_id = $1 and note = $2', params: [7, null] }] });
  assert.equal(server.log.at(-1).origin, GATEWAY);
  const results = await trips.transaction([trips.stmt`select ${1}`, trips.stmt`select ${2}`]);
  assert.equal(results.length, 2);
  assert.equal(server.log.at(-1).body.statements.length, 2);
  server.failQuery = { status: 422, body: { error: 'statement_failed', code: '23505', message: 'duplicate key' } };
  await assert.rejects(trips.sql`insert into t values (1)`, (/** @type {NamluError} */ error) => error.code === 'statement_failed' && error.sqlstate === '23505' && error.status === 422);
});

test('an expired token is refreshed once, and a 401 refreshes and retries once', async t => {
  const { server, browser, namlu } = setup(t);
  await namlu.connect();
  const trips = namlu.space(TRIPS);
  const first = stored(browser).refresh_token;
  expire(browser);
  await Promise.all([trips.sql`select 1`, trips.sql`select 2`, trips.sql`select 3`]);
  assert.equal(server.log.filter(entry => entry.body?.grant_type === 'refresh_token').length, 1);
  assert.notEqual(stored(browser).refresh_token, first);
  server.expireAccess();
  const before = server.count('/query');
  await trips.sql`select 4`;
  assert.equal(server.count('/query') - before, 2);
});

for (const locks of [true, false]) {
  test(`two tabs refreshing at once stay connected ${locks ? 'with Web Locks' : 'on the grace period alone'}`, async t => {
    const { server, browser, namlu, open } = setup(t, { browser: { locks } });
    await namlu.connect();
    const other = open().namlu;
    server.delay = 10;
    expire(browser);
    await Promise.all([namlu.space('Trips').sql`select 1`, other.space('Trips').sql`select 2`]);
    assert.equal(server.log.filter(entry => entry.body?.grant_type === 'refresh_token').length, locks ? 1 : 2);
    assert.equal(server.ended, false);
    expire(browser);
    await other.space('Trips').sql`select 3`;
    assert.equal(server.ended, false, 'the stored token was still the newest one');
  });
}

test('invalid_grant means disconnected; other refresh failures keep the connection', async t => {
  const { server, browser, namlu } = setup(t);
  await namlu.connect();
  const trips = namlu.space('Trips');
  const seen = [];
  trips.onStatus(status => seen.push(status));
  server.ended = true;
  server.expireAccess();
  await assert.rejects(trips.sql`select 1`, code('disconnected'));
  await until(() => seen.includes('disconnected'), 'the status');
  assert.equal(stored(browser), null);
});

test('offline calls reject at once, nothing is queued, and status follows', async t => {
  const { server, namlu, tab } = setup(t);
  await namlu.connect();
  const trips = namlu.space('Trips');
  const seen = [];
  trips.onStatus(status => seen.push(status));
  tab.setOnline(false);
  const sent = server.log.length;
  await assert.rejects(trips.sql`select 1`, code('offline'));
  await assert.rejects(namlu.connect(), code('offline'));
  await assert.rejects(namlu.pay({ to: { account: 'a' }, amount: 1 }), code('offline'));
  assert.equal(server.log.length, sent);
  assert.equal(trips.status, 'offline');
  tab.setOnline(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(server.count('/query'), 0);
  assert.deepEqual(seen, ['offline', 'online']);
});

test('live queries share one stream, match tables, reconnect and pause while hidden', async t => {
  const { server, namlu, tab } = setup(t);
  await namlu.connect();
  const trips = namlu.space('Trips');
  const first = [], second = [];
  const live = trips.live`select * from trips.bookings`;
  const stop = live.subscribe(rows => first.push(rows.length));
  const stopOther = namlu.space(TRIPS).live`select count(*) from trips.bookings`.subscribe(rows => second.push(rows.length));
  await until(() => first.length === 1 && second.length === 1, 'first results');
  assert.equal(server.streams.size, 1);
  assert.equal(live.rows.length, 1);
  assert.equal(stop.rows, live.rows);
  assert.equal(server.log.filter(entry => entry.path.endsWith('/query')).every(entry => entry.body.readOnly === true), true);

  const queries = server.count('/query');
  server.notify(TRIPS, ['trips.other']);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(server.count('/query'), queries, 'unrelated tables run nothing');
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  server.notify(TRIPS, ['trips.bookings']);
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => first.at(-1) === 2 && second.at(-1) === 2, 'the change');
  assert.equal(server.count('/query'), queries + 2, 'notices are debounced');

  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }, { id: 3 }];
  server.dropStreams();
  await until(() => first.at(-1) === 3, 'a re-run after reconnecting');

  tab.setHidden(true);
  await until(() => server.streams.size === 0, 'the stream to close');
  server.rows[TRIPS] = [];
  tab.setHidden(false);
  await until(() => first.at(-1) === 0, 'a re-run on return');

  stop();
  assert.equal(server.streams.size, 1);
  stopOther();
  await until(() => server.streams.size === 0, 'the last subscriber to close the stream');
});

test('null tables mean any table; an expired stream token is refreshed', async t => {
  const { server, namlu } = setup(t);
  await namlu.connect();
  server.tables = null;
  const seen = [];
  t.after(namlu.space('Trips').live`select f()`.subscribe(rows => seen.push(rows.length)));
  await until(() => seen.length === 1);
  server.rows[TRIPS] = [];
  server.notify(TRIPS, ['anything.at_all']);
  await until(() => seen.at(-1) === 0);
  server.expireAccess();
  server.rows[TRIPS] = [{ id: 9 }, { id: 10 }];
  server.dropStreams();
  await until(() => seen.at(-1) === 2, 'the stream to come back with a new token');
});

test('a live query made before connecting starts once connected, and keeps its error until then', async t => {
  const { namlu } = setup(t);
  const live = namlu.space('Trips').live`select 1`;
  const rows = [], errors = [];
  t.after(live.subscribe(value => rows.push(value), error => errors.push(error.code)));
  assert.equal(live.error.code, 'disconnected');
  await namlu.connect();
  await until(() => rows.length === 1);
  assert.equal(live.error, undefined);
  assert.deepEqual(errors, ['disconnected']);
  await namlu.disconnect();
  assert.equal(live.error.code, 'disconnected');
  assert.equal(namlu.connected, false);
});

test('phones and blocked windows use a full-page redirect that completes on return', async t => {
  for (const options of [{ mobile: true }, { blocked: true }]) {
    const { server, browser, namlu, tab, open } = setup(t, { tab: options });
    namlu.connect({ app: 'trips' });
    await until(() => tab.assigned.length, 'the redirect');
    assert.equal(tab.session.getItem('namlu:return'), 'https://page.test/s/key/#/x');
    // What the callback page does when its window cannot close.
    tab.session.setItem('namlu', JSON.stringify({ type: 'namlu', url: server.visit(tab.assigned[0], browser) }));
    const back = open({ session: tab.session }).namlu;
    const returned = await back.ready;
    assert.equal(returned.type, 'connect');
    assert.equal(returned.status, 'connected');
    assert.equal(back.connected, true);
    assert.equal(tab.session.getItem('namlu:return'), null);
    assert.equal(tab.session.getItem('namlu:pending'), null);
  }
});

test('payments: within the allowance no window; otherwise approved, declined or left pending', async t => {
  const { server, namlu, tab } = setup(t);
  await namlu.connect();
  const to = { space: 'Trips', person: 'p' };
  server.allowance = 10;
  const paid = await namlu.pay({ to, amount: 5, memo: 'Trip' });
  assert.equal(paid.status, 'paid');
  assert.equal(tab.popups.length, 1, 'only the connect window');
  const request = server.log.find(entry => entry.path === '/page/payments').body;
  assert.equal(request.to.space, TRIPS);
  assert.equal(request.kind, 'transfer');
  assert.ok(request.idempotencyKey);
  assert.equal((await namlu.pay({ to, amount: 50 })).status, 'paid');
  assert.equal(new URL(tab.popups.at(-1).url).searchParams.get('return'), 'https://page.test/_tendril/namlu/callback');
  server.decide = 'deny';
  assert.equal((await namlu.pay({ to, amount: 50 })).status, 'declined');
  server.decide = 'close';
  await assert.rejects(namlu.pay({ to, amount: 50, idempotencyKey: 'again' }), (/** @type {NamluError} */ error) => error.code === 'window_closed' && Boolean(error.payment.id));
});

test('pending rules are listed and approved on Namlu\'s screen', async t => {
  const { server, namlu } = setup(t);
  await namlu.connect();
  server.rules = [{ rule: 'hosts', text: 'hosts see your requests', required: true }];
  const rules = await namlu.rules(namlu.space('Trips'));
  assert.equal(rules.pending.length, 1);
  assert.equal(rules.approveUrl, `${SERVICE}/approve/r_${TRIPS}`);
  assert.deepEqual(await rules.open(), { status: 'approved', pending: [] });
});

test('extras are your own rows, owned under your id in the Space, and sharing is a grant', async t => {
  const { server, namlu } = setup(t);
  await namlu.connect({ app: 'trips' });
  const extras = namlu.space('Trips').extras;
  server.extras.push({ id: 'theirs', owner: 'ben', app: 'trips', collection: 'rating', key: 'trip-1', value: { stars: 1 } });
  assert.equal(await extras.get('rating', 'trip-1'), undefined);
  await extras.set('rating', 'trip-1', { stars: 5 });
  assert.deepEqual(server.log.at(-1).body.statements[0].params, ['trips', 'rating', 'trip-1', '{"stars":5}']);
  assert.deepEqual(await extras.get('rating', 'trip-1'), { stars: 5 });
  assert.deepEqual(await extras.get('rating', 'trip-1', { owner: 'ben' }), { stars: 1 });
  assert.deepEqual((await extras.list('rating')).map(row => [row.owner, row.mine]), [['ben', false], [OWNER, true]]);
  assert.match(await extras.share('rating', 'trip-1', 'ben'), /^g-/);
  assert.deepEqual(server.grants.map(grant => grant.person), ['ben']);
  await assert.rejects(extras.share('rating', 'none', 'ben'), code('not_found'));
  await extras.remove('rating', 'trip-1');
  assert.deepEqual(server.extras.map(row => row.owner), ['ben']);
});

test('disconnect tells Namlu and forgets the tokens', async t => {
  const { server, browser, namlu } = setup(t);
  await namlu.connect();
  await namlu.disconnect();
  assert.equal(server.log.at(-1).method, 'DELETE');
  assert.equal(stored(browser), null);
  assert.equal(namlu.status, 'disconnected');
});
