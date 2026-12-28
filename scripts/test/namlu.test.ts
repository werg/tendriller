// test-cache: never (timers, backoff and windows)
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createLiveView } from '@chronolog/peer-session';
import { syncState } from '../../docs/tutorial/shared/helpers/persisted-view.ts';
import { NamluError, openSpaces } from '../../docs/tutorial/shared/helpers/namlu.ts';
import type { NamluSpace, NamluView } from '../../docs/tutorial/shared/helpers/namlu-types.d.mts';
import { GATEWAY, HOME, SERVICE, TRIPS, fakeBrowser, fakeNamlu, until, OWNER } from './helpers/fake-namlu.ts';

const SOURCES = {
  trips: { space: 'trips', rights: 'write', why: 'Who has booked what' },
  home: { space: HOME, why: 'Who is in' },
} as const;

/** A server, a browser and one tab's client; `t` closes every client it opens. */
function setup(t: TestContext, { tab: tabOptions, browser: browserOptions }: { tab?: Record<string, unknown>; browser?: Record<string, unknown> } = {}) {
  const server = fakeNamlu();
  const browser = fakeBrowser(server, browserOptions);
  const open = (options: Record<string, unknown> = {}) => {
    const tab = browser.tab({ ...tabOptions, ...options });
    const { spaces, connection } = openSpaces({ url: SERVICE, sources: SOURCES, platform: tab.platform });
    t.after(() => connection.close());
    return { tab, ...spaces, connection };
  };
  return { server, browser, open, ...open() };
}

const stored = (browser: ReturnType<typeof fakeBrowser>) => {
  const raw = browser.storage.getItem(`namlu:v1:${SERVICE}`);
  return raw === null ? null : JSON.parse(raw);
};
const expire = (browser: ReturnType<typeof fakeBrowser>) =>
  browser.storage.setItem(`namlu:v1:${SERVICE}`, JSON.stringify({ ...stored(browser), expires_at: 0 }));

/** Follows a Space as a page does: the number of rows each time something is to be drawn, and the errors. */
function follow(
  t: TestContext,
  space: NamluSpace,
  derive: (view: NamluView) => Promise<unknown[]> = view => view.sql`select * from trips.bookings`,
) {
  const seen: number[] = [];
  const errors: (string | undefined)[] = [];
  const live = createLiveView(
    space as unknown as Parameters<typeof createLiveView>[0],
    derive as unknown as Parameters<typeof createLiveView>[1],
    { onError: (error: unknown) => errors.push((error as { code?: string }).code) },
  );
  live.subscribe(({ value }) => seen.push((value as unknown[]).length));
  t.after(() => live.close());
  return { live, seen, errors };
}

/** A promise and the way to settle it. */
const gate = () => {
  let open: () => void = () => {};
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait: () => wait, open };
};
const settled = () => new Promise(resolve => setTimeout(resolve, 100));
const code = (value: string) => (error: unknown) => error instanceof NamluError && error.code === value;

test('join uses PKCE and state, and asks for all sources in one window', async t => {
  const { server, browser, trips, home, connection, tab } = setup(t);
  assert.equal(connection.connected, false);
  assert.deepEqual([trips.isMember(), trips.id, trips.name, trips.rights], [false, null, null, null]);
  assert.equal(syncState(trips.status).kind, 'joining');
  await assert.rejects(trips.sql`select 1`, code('disconnected'));
  const joining = trips.join();
  assert.equal(tab.popups.length, 1, 'the window opens synchronously, inside the click');
  await joining;
  const request = server.authorizeRequests[0];
  assert.equal(request.client_id, 'https://page.test');
  assert.equal(request.redirect_uri, 'https://page.test/_tendril/namlu/callback');
  assert.equal(request.scope, 'namlu:page');
  assert.equal(request.code_challenge_method, 'S256');
  assert.deepEqual(JSON.parse(request.sources), SOURCES);
  assert.ok(request.state.length >= 40);
  assert.deepEqual([trips.id, trips.name, trips.rights], [TRIPS, 'Trips', 'write']);
  assert.deepEqual([home.id, home.name, home.rights], [HOME, 'Home', 'read']);
  assert.equal(syncState(home.status).kind, 'current');
  assert.deepEqual(stored(browser).sources, server.granted);
  assert.equal(request.prompt, undefined);
  await home.join({ choose: true });
  assert.equal(server.authorizeRequests[1].prompt, 'select');
});

test('a source left out waits, the others work, and asking again asks for all', async t => {
  const { server, trips, home, connection } = setup(t);
  server.without = ['home'];
  await trips.join();
  assert.deepEqual([trips.isMember(), home.isMember(), connection.connected], [true, false, true]);
  assert.equal(home.status.extensions.history, 'awaiting-admission');
  await trips.sql`select 1`;
  await assert.rejects(home.sql`select 1`, code('not_connected'));
  const { seen, errors } = follow(t, home);
  await until(() => errors.length === 1);
  server.without = [];
  await home.join();
  await until(() => seen.length === 1);
  assert.deepEqual(Object.keys(JSON.parse(server.authorizeRequests[1].sources)), ['trips', 'home']);
});

test('a refusal is in the status until the person allows it', async t => {
  const { server, trips } = setup(t);
  const said: (string | undefined)[] = [];
  trips.onStatus(status => said.push(status.error?.code));
  server.decide = 'deny';
  await assert.rejects(trips.join(), code('access_denied'));
  assert.deepEqual(trips.status.error, { code: 'access_denied', message: 'The connection was not allowed.' });
  server.decide = 'allow';
  await trips.join();
  assert.equal(trips.status.error, undefined);
  assert.deepEqual(said, ['access_denied', undefined]);
});

test('a Space the person has left is gone at the next token, and its rights are what Namlu says', async t => {
  const { server, browser, trips, home } = setup(t);
  await trips.join();
  const { errors, seen } = follow(t, home);
  await until(() => seen.length === 1);
  server.granted = { trips: { id: TRIPS, name: 'Trips', rights: 'read' } };
  expire(browser);
  await trips.sql`select 1`;
  await until(() => errors.includes('not_connected'));
  assert.deepEqual([home.isMember(), trips.rights], [false, 'read']);
});

test('a denied or closed window rejects and stores nothing', async t => {
  const { server, browser, connection } = setup(t);
  server.decide = 'deny';
  await assert.rejects(connection.connect(), code('access_denied'));
  server.decide = 'close';
  await assert.rejects(connection.connect(), code('window_closed'));
  assert.equal(stored(browser), null);
});

test('a severed window that looks closed still delivers its result', async t => {
  const { server, browser, connection, tab } = setup(t);
  server.decide = 'wait';
  const connecting = connection.connect();
  await until(() => Boolean(tab.popups[0]?.url), 'the authorize address');
  tab.popups[0].closed = true;
  await new Promise(resolve => setTimeout(resolve, 1_500));
  server.decide = 'allow';
  browser.broadcast({ type: 'namlu', url: server.visit(tab.popups[0].url!, browser) });
  await connecting;
  assert.equal(connection.connected, true);
});

test('a result with another state, origin or path is ignored', async t => {
  const { server, browser, connection, tab } = setup(t);
  server.decide = 'wait';
  const connecting = connection.connect();
  await until(() => Boolean(tab.popups[0]?.url), 'the authorize address');
  const state = new URL(tab.popups[0].url!).searchParams.get('state');
  for (const url of [
    `https://page.test/_tendril/namlu/callback?code=x&state=wrong`,
    `https://evil.test/_tendril/namlu/callback?code=x&state=${state}`,
    `https://page.test/other?code=x&state=${state}`,
  ]) browser.broadcast({ type: 'namlu', url });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(server.count('/oauth/token'), 0);
  server.decide = 'allow';
  browser.broadcast({ type: 'namlu', url: server.visit(tab.popups[0].url!, browser) });
  await connecting;
  assert.equal(connection.connected, true);
});

test('queries are parameterised, transactions are one request, and errors keep their codes', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const rows = await trips.sql`select * from trips.bookings where trip_id = ${7} and note = ${undefined}`;
  assert.deepEqual([...rows], [{ id: 1 }]);
  assert.equal(rows.rowCount, 1);
  assert.deepEqual(server.log.at(-1)!.body, { statements: [{ sql: 'select * from trips.bookings where trip_id = $1 and note = $2', params: [7, null] }] });
  assert.equal(server.log.at(-1)!.origin, GATEWAY);
  const results = await trips.transaction([trips.stmt`select ${1}`, trips.stmt`select ${2}`]);
  assert.equal(results.length, 2);
  assert.equal((server.log.at(-1)!.body as { statements: unknown[] }).statements.length, 2);
  server.failQuery = { status: 422, body: { error: 'statement_failed', code: '23505', message: 'duplicate key' } };
  await assert.rejects(trips.sql`insert into t values (1)`, (error: NamluError) => error.code === 'statement_failed' && error.sqlstate === '23505' && error.status === 422);
});

test('an expired token is refreshed once, and a 401 refreshes and retries once', async t => {
  const { server, browser, trips, connection } = setup(t);
  await connection.connect();
  const first = stored(browser).refresh_token;
  expire(browser);
  await Promise.all([trips.sql`select 1`, trips.sql`select 2`, trips.sql`select 3`]);
  assert.equal(server.log.filter(entry => (entry.body as { grant_type?: string } | undefined)?.grant_type === 'refresh_token').length, 1);
  assert.notEqual(stored(browser).refresh_token, first);
  server.expireAccess();
  const before = server.count('/query');
  await trips.sql`select 4`;
  assert.equal(server.count('/query') - before, 2);
});

for (const locks of [true, false]) {
  test(`two tabs refreshing at once stay connected ${locks ? 'with Web Locks' : 'on the grace period alone'}`, async t => {
    const { server, browser, trips, connection, open } = setup(t, { browser: { locks } });
    await connection.connect();
    const other = open();
    server.delay = 10;
    expire(browser);
    await Promise.all([trips.sql`select 1`, other.trips.sql`select 2`]);
    assert.equal(server.log.filter(entry => (entry.body as { grant_type?: string } | undefined)?.grant_type === 'refresh_token').length, locks ? 1 : 2);
    assert.equal(server.ended, false);
    expire(browser);
    await other.trips.sql`select 3`;
    assert.equal(server.ended, false, 'the stored token was still the newest one');
  });
}

test('invalid_grant means disconnected; other refresh failures keep the connection', async t => {
  const { server, browser, trips, connection } = setup(t);
  await connection.connect();
  const seen: string[] = [];
  trips.onStatus(status => seen.push(status.extensions.history));
  server.ended = true;
  server.expireAccess();
  await assert.rejects(trips.sql`select 1`, code('disconnected'));
  await until(() => seen.includes('awaiting-admission'), 'the status');
  assert.equal(stored(browser), null);
});

test('offline calls reject at once, nothing is queued, and status follows', async t => {
  const { server, trips, connection, tab } = setup(t);
  await connection.connect();
  const seen: [boolean, string][] = [];
  trips.onStatus(status => seen.push([status.online, syncState(status).kind]));
  tab.setOnline(false);
  const sent = server.log.length;
  await assert.rejects(trips.sql`select 1`, code('offline'));
  await assert.rejects(connection.connect(), code('offline'));
  await assert.rejects(connection.money('trips').pay({ to: 'a'.repeat(64), amount: 1 }), code('offline'));
  assert.equal(server.log.length, sent);
  assert.equal(trips.status.online, false);
  tab.setOnline(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(server.count('/query'), 0);
  assert.deepEqual(seen, [[false, 'offline'], [true, 'current']]);
});

test('live views share one stream, ask again only for what changed, reconnect and pause while hidden', async t => {
  const { server, trips, connection, tab } = setup(t);
  await connection.connect();
  server.answer = ({ sql }) => (sql.includes('trips.notes') ? [{ note: 1 }] : undefined);
  const first = follow(t, trips);
  const second = follow(t, trips);
  await until(() => first.seen.length === 1 && second.seen.length === 1, 'first results');
  assert.equal(server.streams.size, 1);
  assert.equal(server.log.filter(entry => entry.path.endsWith('/query')).every(entry => (entry.body as { readOnly?: boolean } | undefined)?.readOnly === true), true);
  await until(() => syncState(trips.status).kind === 'current');

  const queries = server.count('/query');
  server.notify(TRIPS, ['trips.other']);
  await settled();
  assert.equal(server.count('/query'), queries, 'unrelated tables run nothing');
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  server.notify(TRIPS, ['trips.bookings']);
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => first.seen.at(-1) === 2 && second.seen.at(-1) === 2, 'the change');
  await settled();
  assert.equal(server.count('/query'), queries + 2, 'an answer that contains the second change too is not asked for again');
  // Asked again, and the same as before: nothing to draw
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => server.count('/query') === queries + 4);
  await settled();
  assert.deepEqual(first.seen, [1, 2]);

  // Another view of the same session, on another table
  server.tables = ['trips.notes'];
  const notes = follow(t, trips, view => view.sql`select * from trips.notes`);
  await until(() => notes.seen.length === 1);
  await settled();
  server.tables = ['trips.bookings'];
  const before = server.count('/query');
  server.rows[TRIPS] = [];
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => first.seen.at(-1) === 0 && second.seen.at(-1) === 0);
  await settled();
  assert.equal(server.count('/query'), before + 2, 'the notes are answered from what is held');
  notes.live.close();

  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }, { id: 3 }];
  server.dropStreams();
  await until(() => first.seen.at(-1) === 3, 'a re-run after reconnecting');

  tab.setHidden(true);
  await until(() => server.streams.size === 0, 'the stream to close');
  server.rows[TRIPS] = [];
  tab.setHidden(false);
  await until(() => first.seen.at(-1) === 0, 'a re-run on return');
  await until(() => server.streams.size === 1);

  first.live.close();
  assert.equal(server.streams.size, 1);
  second.live.close();
  await until(() => server.streams.size === 0, 'the last one to close the stream');
  assert.deepEqual([first.errors, second.errors], [[], []]);
});

test('what a view asks in one go is one transaction; the revision covers all of it', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  let round = 0;
  server.answer = ({ params }) => [{ n: params?.[0], round }];
  const view = await trips.readView();
  const { revision } = view;
  const [a, b] = await Promise.all([view.sql`select ${1}`, view.sql`select ${2}`]);
  assert.deepEqual([a[0].n, b[0].n, a.rowCount], [1, 2, 1]);
  assert.equal(server.count('/query'), 1);
  assert.equal((server.log.at(-1)!.body as { statements: unknown[] }).statements.length, 2);
  const two = revision.digest;
  await view.sql`select ${3}`;
  assert.equal(server.count('/query'), 2);
  assert.notEqual(revision.digest, two);
  assert.equal(view.revision, revision);
  // The same rows again, and others
  const digest = async () => { const next = await trips.readView(); await Promise.all([next.sql`select ${1}`, next.sql`select ${2}`]); return next.revision.digest; };
  assert.equal(await digest(), two);
  round = 1;
  assert.notEqual(await digest(), two);
});

test('once is enough when nothing changed between the rows and the stream', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const stream = gate();
  const said: string[] = [];
  trips.onStatus(status => said.push(status.extensions.history));
  server.before.changes = stream.wait;
  const { seen } = follow(t, trips);
  await until(() => seen.length === 1, 'rows before the stream is there');
  assert.equal(server.streams.size, 0);
  assert.equal(trips.status.extensions.history, 'catching-up');
  stream.open();
  await until(() => trips.status.extensions.history === 'current');
  await settled();
  assert.equal(server.count('/query'), 1);
  assert.deepEqual(said, ['catching-up', 'current']);
});

test('the stream opens once the first questions are answered, also if one of them fails', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const order = () => server.log.map(entry => entry.path.split('/').at(-1)).filter(what => what === 'query' || what === 'changes');
  const three = async () => {
    for (let i = 0; i < 3; i += 1) {
      const view = await trips.readView();
      await view.sql`select * from trips.bookings where id = ${i}`;
    }
  };
  t.after(trips.onChange(() => undefined));
  await three();
  await until(() => server.streams.size === 1);
  assert.deepEqual(order(), ['query', 'query', 'query', 'changes']);
  // Nothing was missed meanwhile, so nothing is asked again
  await settled();
  assert.equal(server.count('/query'), 3);
  const other = setup(t);
  await other.connection.connect();
  other.server.failQuery = { status: 400, body: { error: 'query_failed' } };
  t.after(other.trips.onChange(() => undefined));
  await assert.rejects((await other.trips.readView()).sql`select nonsense`);
  await until(() => other.server.streams.size === 1);
});

test('a change between the answer and the stream is not lost', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const stream = gate();
  server.before.changes = stream.wait;
  const { seen, live } = follow(t, trips);
  const drawn: (number | undefined)[] = [];
  trips.onStatus(status => { if (status.extensions.history === 'current') drawn.push((live.snapshot?.value as unknown[] | undefined)?.length); });
  await until(() => seen.length === 1);
  // Nobody listens yet, so nobody is told
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  server.notify(TRIPS, ['trips.bookings']);
  stream.open();
  await until(() => seen.at(-1) === 2, 'the row written in between');
  await settled();
  assert.equal(server.count('/query'), 2);
  assert.deepEqual(drawn, [2], 'current only once it shows that row');
});

for (const listening of [true, false]) {
  test(`a change after the answer and before the stream is asked for is not lost, ${listening ? 'with' : 'without'} a position in the answer`, async t => {
    const { server, trips, connection } = setup(t);
    await connection.connect();
    server.listening = listening;
    // Of three questions in turn the first is about the bookings; they change while the last is on its way
    const last = gate();
    const { seen } = follow(t, trips, async view => {
      const rows = await view.sql`select * from trips.bookings`;
      await view.sql`select 2`;
      if (server.count('/query') === 2) server.held.query = last.wait;
      await view.sql`select 3`;
      return rows;
    });
    await until(() => server.count('/query') === 3);
    await settled();
    assert.equal(server.count('/changes'), 0, 'nobody listens yet');
    server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
    server.notify(TRIPS, ['trips.bookings']);
    delete server.held.query;
    last.open();
    await until(() => seen.at(-1) === 2, 'the row written in between');
    await until(() => trips.status.extensions.history === 'current');
    const asked = server.count('/query');
    await settled();
    assert.equal(server.count('/query'), asked, 'and then it rests');
  });
}

test('an answer without a position is asked for again once, when the stream is ready', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const stream = gate();
  server.before.changes = stream.wait;
  server.listening = false;
  const { seen } = follow(t, trips);
  await until(() => seen.length === 1);
  await settled();
  assert.equal(server.count('/query'), 1);
  assert.equal(trips.status.extensions.history, 'catching-up');
  stream.open();
  await until(() => trips.status.extensions.history === 'current');
  await settled();
  // The second one came without a position too, but after the stream was ready it can't lack anything
  assert.equal(server.count('/query'), 2);
  server.rows[TRIPS] = [];
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => seen.at(-1) === 0);
  await settled();
  assert.equal(server.count('/query'), 3);
});

test('rows it still has are not sent again', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const tags = () => server.log.filter(entry => entry.path.endsWith('/query')).map(entry => (entry.body as { statements: { tag?: string }[] }).statements[0].tag);
  const { seen, live } = follow(t, trips);
  await until(() => trips.status.extensions.history === 'current');
  // Something changed at the table, and nothing this person sees: the answer has no rows, and nothing is drawn
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => tags().length === 2);
  await settled();
  assert.equal(tags()[0], undefined);
  assert.equal(typeof tags()[1], 'string');
  assert.deepEqual([seen, (live.snapshot?.value as unknown[]).length], [[1], 1]);
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => seen.at(-1) === 2);
  // Then the tag is that of the new rows
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => tags().length === 4);
  await settled();
  assert.equal(tags()[2], tags()[1]);
  assert.notEqual(tags()[3], tags()[1]);
  assert.deepEqual([seen, (live.snapshot?.value as unknown[]).length], [[1, 2], 2]);
  // Another person's session holds nothing of it
  await connection.disconnect();
  await connection.connect();
  await until(() => tags().length === 5);
  assert.equal(tags()[4], undefined);
});

test('a change while an answer is on its way is asked for again only if the answer lacks it', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const { seen } = follow(t, trips);
  await until(() => seen.length === 1 && server.streams.size === 1);
  await settled();
  // Read, then changed, then delivered
  let answer = gate();
  server.held.query = answer.wait;
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => server.count('/query') === 2);
  await settled();
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  server.notify(TRIPS, ['trips.bookings']);
  await settled();
  delete server.held.query;
  answer.open();
  await until(() => seen.at(-1) === 2, 'the row the first answer lacks');
  assert.equal(server.count('/query'), 3);
  // Changed, then read: the notice comes while the answer is on its way, and the answer has it
  const asked = gate();
  answer = gate();
  server.before.query = asked.wait;
  server.held.query = answer.wait;
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => server.count('/query') === 4);
  server.rows[TRIPS] = [];
  server.notify(TRIPS, ['trips.bookings']);
  asked.open();
  await settled();
  answer.open();
  await until(() => seen.at(-1) === 0);
  await settled();
  assert.equal(server.count('/query'), 4);
});

test('an own write is in the next read, whatever has been told of', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const { seen, live } = follow(t, trips);
  await until(() => seen.length === 1 && server.streams.size === 1);
  // Just told of a change, so what is held could be handed out
  server.notify(TRIPS, ['trips.bookings']);
  await until(() => server.count('/query') === 2);
  await settled();
  await trips.sql`insert into trips.bookings values (2)`;
  server.rows[TRIPS] = [{ id: 1 }, { id: 2 }];
  assert.equal(((await live.refresh()).value as unknown[]).length, 2);
});

test('two gateways count for themselves: each asks once more, and not for ever', async t => {
  let run = 0;
  const { server, trips, connection } = setup(t);
  await connection.connect();
  server.position = () => `run${run += 1}.0`;
  const { seen } = follow(t, trips);
  await until(() => server.count('/query') === 2);
  await settled();
  assert.equal(server.count('/query'), 2);
  assert.equal(seen.length, 1);
});

test('the addresses of an earlier visit serve at once and are renewed beside it', async t => {
  const { server, connection, open } = setup(t);
  await connection.connect();
  const later = open();
  const slow = gate();
  server.before['namlu.json'] = slow.wait;
  assert.equal((await later.trips.sql`select 1`).length, 1);
  assert.equal(server.count('/namlu.json'), 2);
  slow.open();
  await settled();
  await later.trips.sql`select 2`;
  assert.equal(server.count('/namlu.json'), 2);
});

test('a page whose kept address is wrong goes on at the new one; a write that got no answer is not sent twice', async t => {
  const cases: [() => Response, boolean][] = [
    [() => new Response('<h1>Not here</h1>', { status: 404 }), true],
    [() => { throw new TypeError('no such host'); }, false],
  ];
  for (const [elsewhere, answers] of cases) {
    const { server, connection, open } = setup(t);
    await connection.connect();
    server.gateway = 'https://moved.namlu.test';
    server.elsewhere = elsewhere;
    const { trips } = open();
    const writing = trips.sql`insert into trips.bookings values (1)`;
    const { seen } = follow(t, trips);
    if (answers) await writing;
    else await assert.rejects(writing, code('offline'));
    await until(() => seen.length === 1 && server.streams.size === 1, 'the rows and the stream from the new address');
    assert.equal(server.log.filter(entry => entry.origin === server.gateway && !(entry.body as { readOnly?: boolean } | undefined)?.readOnly && entry.path.endsWith('/query')).length, answers ? 1 : 0);
    await trips.sql`insert into trips.bookings values (2)`;
  }
});

test('null tables mean any table; an expired stream token is refreshed', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  server.tables = null as unknown as string[];
  const { seen } = follow(t, trips, view => view.sql`select f()`);
  await until(() => seen.length === 1);
  server.rows[TRIPS] = [];
  server.notify(TRIPS, ['anything.at_all']);
  await until(() => seen.at(-1) === 0);
  server.expireAccess();
  server.rows[TRIPS] = [{ id: 9 }, { id: 10 }];
  server.dropStreams();
  await until(() => seen.at(-1) === 2, 'the stream to come back with a new token');
});

test('a view made before connecting shows its rows once connected, and says when the connection ends', async t => {
  const { server, trips, connection } = setup(t);
  const { seen, errors } = follow(t, trips);
  await until(() => errors.length === 1);
  assert.deepEqual(errors, ['disconnected']);
  await trips.join();
  await until(() => seen.length === 1);
  assert.equal(trips.isMember(), true);
  await connection.disconnect();
  await until(() => errors.length === 2);
  assert.deepEqual(errors, ['disconnected', 'disconnected']);
  assert.equal(server.streams.size, 0);
  assert.equal(connection.connected, false);
});

test('a closed session ends its views and leaves the others; the last one ends it all', async t => {
  const { server, trips, home, tab } = setup(t);
  await trips.join();
  const one = follow(t, trips);
  const other = follow(t, home);
  await until(() => one.seen.length === 1 && other.seen.length === 1 && server.streams.size === 2);
  trips.close();
  assert.equal(one.live.status?.phase, 'closed');
  await until(() => server.streams.size === 1);
  server.rows[HOME] = [{ id: 1 }];
  server.notify(HOME, ['trips.bookings']);
  await until(() => other.seen.at(-1) === 1);
  home.close();
  await until(() => server.streams.size === 0);
  const sent = server.log.length;
  tab.setHidden(true);
  tab.setHidden(false);
  await settled();
  assert.equal(server.log.length, sent);
});

test('phones and blocked windows use a full-page redirect that completes on return', async t => {
  for (const options of [{ mobile: true }, { blocked: true }]) {
    const { server, browser, connection, tab, open } = setup(t, { tab: options });
    connection.connect();
    await until(() => tab.assigned.length > 0, 'the redirect');
    assert.equal(tab.session.getItem('namlu:return'), 'https://page.test/s/key/#/x');
    // What the callback page does when its window cannot close.
    tab.session.setItem('namlu', JSON.stringify({ type: 'namlu', url: server.visit(tab.assigned[0], browser) }));
    const { connection: back } = open({ session: tab.session });
    const returned = await back.ready;
    assert.ok(returned);
    assert.equal(returned.type, 'connect');
    assert.equal(returned.status, 'connected');
    assert.equal(back.connected, true);
    assert.equal(tab.session.getItem('namlu:return'), null);
    assert.equal(tab.session.getItem('namlu:pending'), null);
  }
});

test('after a redirect the status says what happened: allowed, refused, or failed', async t => {
  for (const [decide, token, expected] of [['allow', true, undefined], ['deny', true, 'access_denied'], ['allow', false, 'http_503']] as const) {
    const { server, browser, trips, tab, open } = setup(t, { tab: { mobile: true } });
    trips.join();
    await until(() => tab.assigned.length > 0, 'the redirect');
    server.decide = decide;
    tab.session.setItem('namlu', JSON.stringify({ type: 'namlu', url: server.visit(tab.assigned[0], browser) }));
    if (!token) server.token = () => new Response('Busy', { status: 503 });
    const back = open({ session: tab.session }).trips;
    const said: string[] = [];
    back.onStatus(status => said.push(status.error?.code ?? status.extensions.history));
    await until(() => said.length === 1, 'the outcome');
    assert.deepEqual([said, back.isMember()], [[expected ?? 'current'], expected === undefined]);
  }
});

test('money: within the allowance no window; otherwise approved, declined or left waiting', async t => {
  const { server, connection, tab } = setup(t);
  await connection.connect();
  const ku = connection.money('trips');
  server.allowance = 10;
  const paid = await ku.pay({ to: '@ben', amount: 5, id: 'order-1' });
  assert.deepEqual([paid.status, paid.to, paid.amount], ['accepted', 'a'.repeat(64), 5]);
  assert.equal(tab.popups.length, 1, 'only the connect window');
  const [whose] = server.worker.at(-1)!.args as [Record<string, unknown>];
  assert.deepEqual({ ...whose, token: undefined }, { namlu: SERVICE, connection: 'connection-1', space: TRIPS, money: server.money[0], token: undefined });
  assert.equal((await ku.pay({ to: '@ben', amount: 50 })).status, 'accepted');
  assert.equal(new URL(tab.popups.at(-1)!.url!).searchParams.get('return'), 'https://page.test/_tendril/namlu/callback');
  server.decide = 'deny';
  assert.equal((await ku.pay({ to: '@ben', amount: 50 })).status, 'declined');
  server.decide = 'close';
  const left = await ku.pay({ to: '@ben', amount: 50, id: 'later' });
  assert.equal(left.status, 'approval');
  assert.ok(left.approveUrl);
  server.expireAccess();
  assert.equal((await ku.payment('later'))?.status, 'approval', 'an expired token is replaced');
  await assert.rejects(connection.money('trips', 'gold').balance(), { code: 'no_money' });
  await assert.rejects(connection.money('nope').balance(), { code: 'not_connected' });
});

test('connecting offers an allowance in the same window, and connects whatever the person says', async t => {
  for (const [decide, status] of [['allow', 'signed'], ['deny', 'declined']] as const) {
    const { server, connection, tab } = setup(t);
    const visit = server.visit;
    // The connection is allowed; the answer is about the allowance
    server.visit = (href, browser) => { server.decide = href.includes('/approve/') ? decide : 'allow'; return visit(href, browser); };
    const terms = { perDay: 20, days: 30 };
    const connected = await connection.connect({ allow: terms });
    assert.deepEqual(connected.allowance, { status });
    assert.equal(tab.popups.length, 1);
    assert.equal(tab.popups[0].closed, true);
    assert.deepEqual(server.worker.find(call => call.name === 'money.offer')?.args[1], { ...terms, again: undefined });
    // Asked once
    assert.deepEqual((await connection.connect({ allow: terms })).allowance, { status });
    await until(() => tab.popups[1].closed, 'the window to close');
    assert.ok(tab.popups[1].url?.includes('/oauth/authorize'));
  }
  const { server, connection, tab } = setup(t);
  server.money = [];
  const without = await connection.connect({ allow: { perDay: 5, days: 30 } });
  assert.equal(without.allowance?.status, 'failed');
  assert.equal(without.allowance?.error?.code, 'no_money');
  assert.equal(connection.connected, true);
  assert.equal(tab.popups[0].closed, true);
});

test('a click asks again after a no, and one answer is enough', async t => {
  const { server, connection, tab } = setup(t);
  await connection.connect();
  const ku = connection.money('trips');
  const terms = { perDay: 20, days: 30 };
  const windows = () => tab.popups.length;
  server.decide = 'deny';
  assert.equal((await ku.offer(terms)).status, 'declined');
  assert.equal((await ku.offer(terms)).status, 'declined');
  assert.equal(windows(), 2, 'asked once');
  assert.equal((await ku.offer({ ...terms, again: true })).status, 'declined');
  assert.equal(windows(), 3, 'looking for the answer does not ask again');
  server.decide = 'allow';
  assert.equal((await ku.offer({ ...terms, again: true })).status, 'signed');
  assert.equal(windows(), 4);
  assert.equal((await connection.connect({ allow: { ...terms, again: true } })).allowance?.status, 'signed');
});

test('whoever a hold is for keeps it in the window, and a no leaves it there', async t => {
  const { server, connection, tab } = setup(t);
  await connection.connect();
  server.holds.set('h1', { id: 'h1', from: 'b'.repeat(64), to: 'a'.repeat(64), amount: 100, until: Date.now() + 60_000, open: true, status: 'final' });
  const [held] = await connection.money('trips').holds();
  server.decide = 'deny';
  const no = await held.capture(80);
  assert.deepEqual([no.status, no.open], ['declined', true]);
  assert.equal((await connection.money('trips').findHold('h1'))?.status, 'final');
  server.decide = 'allow';
  const back = await held.release();
  assert.deepEqual([back.status, back.open], ['accepted', false]);
  assert.equal(tab.popups.length, 3);
  assert.ok(tab.popups.every(popup => popup.closed));
});

test('what was paid for something is found by what it is for, also once it was taken', async t => {
  const { server, connection } = setup(t);
  await connection.connect();
  const reference = createHash('sha256').update('namlu/hold-reference/v1\nbooking-1').digest('hex');
  server.holds.set('h1', { id: 'h1', from: 'b'.repeat(64), to: 'a'.repeat(64), amount: 100, until: Date.now() + 60_000, reference, open: false, captured: 80, status: 'final' });
  const ku = connection.money('trips');
  assert.deepEqual((await ku.holds({ for: 'booking-1' })).map(found => [found.id, found.open, found.captured]), [['h1', false, 80]]);
  assert.deepEqual(await ku.holds({ for: 'booking-1', open: true }), []);
  assert.deepEqual(await ku.holds({ for: 'booking-2' }), []);
  assert.deepEqual(await ku.holds(), []);
});

test('a phone goes to Namlu again for the allowance and for a payment', async t => {
  const { server, browser, connection, tab, open } = setup(t, { tab: { mobile: true } });
  connection.connect({ allow: { perDay: 20, days: 30 } });
  await until(() => tab.assigned.length > 0, 'the redirect');
  const comeBack = () => tab.session.setItem('namlu', JSON.stringify({ type: 'namlu', url: server.visit(tab.assigned.pop()!, browser) }));
  comeBack();
  const back = open({ session: tab.session });
  assert.equal((await back.connection.ready)?.type, 'connect');
  await until(() => back.tab.assigned.length > 0, 'the second redirect');
  tab.assigned.push(back.tab.assigned.pop()!);
  comeBack();
  const again = open({ session: tab.session });
  assert.deepEqual(await again.connection.ready, { type: 'allowance', status: 'approved', source: 'trips', id: undefined });
  again.connection.money('trips').pay({ to: '@ben', amount: 50, id: 'order-2' });
  await until(() => again.tab.assigned.length > 0, 'the payment');
  tab.assigned.push(again.tab.assigned.pop()!);
  comeBack();
  assert.deepEqual(await open({ session: tab.session }).connection.ready, { type: 'payment', status: 'approved', source: 'trips', id: 'order-2' });
});

test('the code for money comes from Namlu, once, and only when money is used', async t => {
  const { server, trips, connection, tab } = setup(t);
  await connection.connect();
  await trips.sql`select * from trips.bookings`;
  const ku = connection.money('trips'), home = connection.money('home');
  await until(() => tab.popups[0].closed, 'the window to close');
  assert.equal(server.count('/page.js'), 0);
  server.allowance = 10;
  assert.deepEqual((await Promise.all([ku.pay({ to: '@ben', amount: 1, id: 'a' }), home.pay({ to: '@ben', amount: 1, id: 'b' })])).map(paid => paid.status), ['accepted', 'accepted']);
  assert.equal(await connection.money('trips').payment('none'), null);
  assert.equal(server.count('/page.js'), 1);
});

test('code for money is taken from the Namlu service the page named, or not at all', async t => {
  for (const [address, expected] of [
    ['https://elsewhere.test/money/1/page.js', 'money_code_refused'],
    ['http://namlu.test/money/1/page.js', 'money_code_refused'],
    ['/money/1/page.js', 'money_code_refused'],
    ['data:text/javascript,export const pageMoney = 1', 'money_code_refused'],
    [undefined, 'money_code_missing'],
  ] as const) {
    const { server, connection, tab } = setup(t);
    server.money = [{ ...server.money[0], code: address }];
    let loaded = 0;
    const load = tab.platform.load;
    tab.platform.load = found => { loaded++; return load(found); };
    const { connection: page } = openSpaces({ url: SERVICE, sources: SOURCES, platform: tab.platform });
    t.after(() => page.close());
    await connection.connect();
    await assert.rejects(page.money('trips').balance(), { name: 'NamluError', code: expected }, `${address}`);
    assert.equal(loaded, 0, `${address}`);
  }
});

test('code that could not be loaded is said, and the next call loads it', async t => {
  const { server, connection } = setup(t);
  await connection.connect();
  server.codeDown = true;
  const ku = connection.money('trips');
  await assert.rejects(ku.payment('order'), { name: 'NamluError', code: 'money_code_unavailable' });
  server.codeDown = false;
  assert.equal(await ku.payment('order'), null);
});

test('addresses kept from an earlier visit name code that Namlu has replaced: the new one is loaded', async t => {
  const { server, connection, open } = setup(t);
  await connection.connect();
  await connection.money('trips').payment('order');
  server.code = `${SERVICE}/money/2/page.js`;
  server.money = [{ ...server.money[0], code: server.code }];
  assert.equal(await open().connection.money('trips').payment('order'), null);
});

test('disconnecting deletes the keys, also after a reload; a page that never used money loads nothing', async t => {
  const bare = setup(t);
  await bare.connection.connect();
  await bare.connection.disconnect();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([bare.server.count('/page.js'), bare.server.worker], [0, []]);

  const { server, connection, open } = setup(t);
  await connection.connect();
  await connection.money('trips').payment('order');
  await open().connection.disconnect();
  await until(() => server.worker.some(call => call.name === 'money.forget'), 'the keys to go');
  assert.deepEqual(server.worker.at(-1)!.args, ['connection-1']);
});

test('pending rules are listed and approved on Namlu\'s screen', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  server.rules = [{ rule: 'hosts', text: 'hosts see your requests', required: true }];
  const rules = await trips.rules();
  assert.equal(rules.pending.length, 1);
  assert.equal(rules.approveUrl, `${SERVICE}/approve/r_${TRIPS}`);
  assert.deepEqual(await rules.open(), { status: 'approved', pending: [] });
});

test('extras are your own rows, owned under your id in the Space, and sharing is a grant', async t => {
  const { server, trips, connection } = setup(t);
  await connection.connect();
  const extras = trips.extras;
  server.extras.push({ id: 'theirs', owner: 'ben', app: 'trips', collection: 'rating', key: 'trip-1', value: { stars: 1 } });
  assert.equal(await extras.get('rating', 'trip-1'), undefined);
  await extras.set('rating', 'trip-1', { stars: 5 });
  assert.deepEqual((server.log.at(-1)!.body as { statements: { params: unknown[] }[] }).statements[0].params, ['trips', 'rating', 'trip-1', '{"stars":5}']);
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
  const { server, browser, connection } = setup(t);
  await connection.connect();
  await connection.disconnect();
  assert.equal(server.log.at(-1)!.method, 'DELETE');
  assert.equal(stored(browser), null);
  assert.equal(connection.connected, false);
});
