import assert from 'node:assert/strict';

// Live signals on a page log: the page's log service relays them between the log's readers,
// names each one's author from the sender's authenticated connection and stamps the time it
// took it. Nothing is stored; a private page's signals travel sealed under its key group.
const TOPIC = 'first-app-signal-relay';
const REPLY = TOPIC + '-reply';

// Serialized by qualificationPageSource. All imports are public consumer APIs.
export async function createSignalQualification(owned) {
  const session = owned.session;
  let stop, collecting, failure;
  const observed = [];
  const close = async () => { stop?.abort(); await collecting; if (failure) throw failure; };
  return { close, actions: {
    async 'signal-qualification-begin'() {
      if (stop) throw Error('SIGNAL_QUALIFICATION_ALREADY_STARTED');
      stop = new AbortController();
      collecting = (async () => {
        for await (const signal of session.signals.subscribe({ topics: ['first-app-signal-relay'], mode: 'all', signal: stop.signal })) {
          if (observed.length >= 16) throw Error('SIGNAL_QUALIFICATION_UNEXPECTED_DELIVERY');
          observed.push({ label: signal.payload, authorId: signal.authorId, sentAtMs: signal.sentAtMs, scope: signal.scope });
        }
      })().catch(error => { if (!stop.signal.aborted) failure = error; });
      return { started: true, available: session.signals.available, delivery: session.signals.delivery };
    },
    async 'signal-qualification-snapshot'() {
      if (failure) throw failure;
      return { observed: [...observed], aborted: session.signal.aborted, applicationId: session.applicationId };
    },
    async 'signal-qualification-send'({ label, to }) {
      await session.signals.send('first-app-signal-relay-reply', label, { ttlMs: 10_000, ...(to ? { to } : {}) });
      return { sent: true };
    },
  } };
}

/** Actual browser/native signals through the page's log service, both ways. */
export async function qualifyFirstAppSignals({ page, peer, expect, agentKey }) {
  const snapshot = () => peer.request('signal-qualification-snapshot');
  const labels = async () => (await snapshot()).observed.map(item => item.label);
  const send = (label, options = {}) => page.evaluate(async ({ topic, label, options }) => {
    await window.tendril.signals.ready();
    await window.tendril.signals.send(topic, label, { ttlMs: 10_000, ...options });
  }, { topic: TOPIC, label, options });
  const begun = await peer.request('signal-qualification-begin');
  // The agent links peers (native-page.mjs gives its session a link factory): its signals go over
  // its peer links, and through the page's relay to a reader it has no link to
  assert.equal(begun.available, true); assert.equal(begun.delivery, 'peers');
  const browserKey = await page.locator('#public-key').inputValue();
  // The subscription starts its relay watch on its first wait: retry the first send until it lands
  await expect.poll(async () => { await send('first'); return (await labels()).includes('first'); }, { timeout: 30_000, intervals: [1000, 2000] }).toBe(true);
  const sentAt = Date.now();
  await send('second');
  await expect.poll(labels, { timeout: 30_000 }).toContain('second');
  // Addressed to the agent: delivered; addressed to another member: never delivered to the agent
  await send('to-agent', { to: agentKey });
  await send('to-someone-else', { to: browserKey });
  await send('after-addressed');
  await expect.poll(labels, { timeout: 30_000 }).toContain('after-addressed');
  const checked = await snapshot();
  assert.ok(checked.observed.some(item => item.label === 'to-agent'), 'A signal addressed to the agent reaches it');
  assert.equal(checked.observed.some(item => item.label === 'to-someone-else'), false, 'A signal addressed elsewhere must not reach the agent');
  for (const item of checked.observed) {
    assert.equal(item.authorId, browserKey, 'The log service names the authenticated sender');
    assert.equal(item.scope, checked.applicationId, 'A log signal is scoped to the page');
    assert.ok(Number.isSafeInteger(item.sentAtMs));
  }
  const second = checked.observed.find(item => item.label === 'second');
  assert.ok(second.sentAtMs >= sentAt - 60_000 && second.sentAtMs <= Date.now() + 60_000, 'The service stamps the time it took the signal');

  await page.evaluate(async topic => {
    window.__firstAppSignalReply = { stop: new AbortController(), values: [], error: null };
    const state = window.__firstAppSignalReply;
    void (async () => {
      for await (const signal of window.tendril.signals.subscribe({ topics: [topic], mode: 'all', signal: state.stop.signal })) state.values.push({ label: signal.payload, authorId: signal.authorId });
    })().catch(error => { if (!state.stop.signal.aborted) state.error = error.code || error.name; });
  }, REPLY);
  let reply;
  try {
    await expect.poll(async () => {
      await peer.request('signal-qualification-send', { label: 'native-reply', to: browserKey });
      return page.evaluate(() => window.__firstAppSignalReply.values.find(item => item.label === 'native-reply') ?? null);
    }, { timeout: 30_000, intervals: [1000, 2000] }).not.toBeNull();
    reply = await page.evaluate(() => ({ values: window.__firstAppSignalReply.values, error: window.__firstAppSignalReply.error }));
    assert.equal(reply.error, null);
    assert.ok(reply.values.every(item => item.authorId === agentKey), 'The browser sees the agent as the reply\'s author');
  } finally {
    await page.evaluate(() => { window.__firstAppSignalReply?.stop.abort(); delete window.__firstAppSignalReply; });
  }

  const browserText = 'Browser durable command beside live signals';
  await page.locator('#note').fill(browserText); await page.locator('#submit').click();
  await expect(page.locator('#notes')).toContainText(browserText, { timeout: 30_000 });
  await expect.poll(async () => (await peer.request('query')).value.some(note => note.text === browserText), { timeout: 30_000 }).toBe(true);
  const nativeText = 'Native durable command beside live signals';
  const durable = await peer.request('command', { text: nativeText, operationId: 'first-app-signal-relay-native' });
  assert.equal(durable.outcome, 'accepted');
  await expect(page.locator('#notes')).toContainText(nativeText, { timeout: 30_000 });
  assert.equal((await snapshot()).aborted, false);
  return { status: 'passed', delivery: 'log service relay', deliveredBrowserSignals: checked.observed.map(item => item.label),
    addressedElsewhereWithheld: true, authenticatedAuthor: true, nativeReplyDelivered: true, durableReplicationBothDirections: true,
    limits: ['Real local Chromium/native devices and a local log service; not Internet qualification.'] };
}
