// #166: a fresh device's createLiveView must converge on the complete value at the coherent
// revision after its first sync from an agent, and never keep an empty value labelled with the
// current revision. Covers an async derive reading two topics in several readEvents batches with
// materialization interleaving the derive, and the watchTopics filter.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as p from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';

const reducer = topic => `
export default {
  reduce(state, tx) {
    return { ok: true, state: { count: ((state && state.count) || 0) + 1 }, events: [{ topic: '${topic}', payload: tx.payload.arguments }] };
  },
  query(state, input, ctx) { return { obligations: ctx.topic('obligation')?.count ?? 0, threads: ctx.topic('thread')?.count ?? 0 }; },
};
`;
const command = topic => p.defineCommand({ description: `Add ${topic}`, input: { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'], additionalProperties: false }, topic, command: 'add' });
const readAll = async (view, topic, { pause = false } = {}) => {
  const out = []; let cursor;
  for (;;) {
    const batch = await view.readEvents({ topics: [topic], limit: 2, ...(cursor === undefined ? {} : { cursor }) });
    out.push(...batch.events.map(event => event.payload));
    // Yield between batches so materialization of newly synced facts interleaves the derive.
    if (pause) await new Promise(resolve => setTimeout(resolve, 1));
    if (!batch.hasMore) return out;
    cursor = batch.cursor;
  }
};
const dashboard = async (view, options) => {
  const obligations = await readAll(view, 'obligation', options);
  const threads = await readAll(view, 'thread', options);
  return { obligations: obligations.length, threads: threads.length };
};
const definition = p.defineApplication({ id: 'live-view-first-sync', version: '1',
  commands: { addObligation: command('obligation'), addThread: command('thread'), addFixture: command('fixture') },
  queries: { dashboard: p.defineQuery({ description: 'Counts', input: { type: 'null' }, topic: 'fixture', query: 'dashboard' }) } });

function framedPair() {
  const stop = new AbortController(), queues = [[], []], wakes = [[], []];
  const side = idx => ({
    signal: stop.signal,
    async send(frame) { stop.signal.throwIfAborted(); queues[1 - idx].push(frame.slice()); wakes[1 - idx].splice(0).forEach(fn => fn()); },
    async *frames(sig) {
      const combined = sig ? AbortSignal.any([stop.signal, sig]) : stop.signal;
      while (!combined.aborted) {
        if (queues[idx].length) { yield queues[idx].shift(); continue; }
        await new Promise(resolve => { const wake = () => { combined.removeEventListener('abort', wake); resolve(); }; wakes[idx].push(wake); combined.addEventListener('abort', wake, { once: true }); });
      }
    },
    async close() { if (!stop.signal.aborted) stop.abort(new Error('CLOSED')); wakes.flat().forEach(fn => fn()); },
  });
  return [side(0), side(1)];
}

// A readable revision is (digest, eventsFrom, basis): a fresh device that adopts a snapshot frontier
// can reach the final digest before the folded ops' events are replayed, so a view labelled with the
// current digest alone may still hold a value derived without them; settling the snapshot moves basis.
const sameRevision = (a, b) => a?.digest === b.digest && a?.eventsFrom === b.eventsFrom &&
  a?.basis?.state === b.basis?.state && a?.basis?.control === b.basis?.control;
test('a fresh device\'s live views converge after first sync from an agent, with async multi-batch derive and watchTopics (#166)', {
  timeout: 60_000 }, async t => {
  const agentDevice = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const browserDevice = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await p.createLogGenesis({
    creator: { publicKey: agentDevice.identity.publicKey, wrapKey: agentDevice.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    members: [{ publicKey: browserDevice.identity.publicKey, wrapKey: browserDevice.wrapKey.publicKey, reader: true, writer: true }],
    privateLog: true,
    imports: { 'app/obligation': reducer('obligation'), 'app/thread': reducer('thread'), 'app/fixture': reducer('fixture') },
    topics: { obligation: { module: 'app/obligation' }, thread: { module: 'app/thread' }, fixture: { module: 'app/fixture' } },
  });
  const open = device => p.createApplicationSession({ device, definition, genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
  const agent = await open(agentDevice);
  // The agent seeds 20 ordinary signed operations before the browser exists.
  const seeded = [];
  for (let i = 0; i < 5; i++) seeded.push(await agent.command('addObligation', { i }));
  for (let i = 0; i < 7; i++) seeded.push(await agent.command('addThread', { i }));
  for (let i = 0; i < 8; i++) seeded.push(await agent.command('addFixture', { i }));
  await Promise.all(seeded.map(operation => operation.materialized?.()));
  assert.deepEqual((await agent.query('dashboard', null)).value, { obligations: 5, threads: 7 });

  const browser = await open(browserDevice);
  const views = {
    async: p.createLiveView(browser, view => dashboard(view, { pause: true })),
    filtered: p.createLiveView(browser, view => dashboard(view, { pause: true }), { watchTopics: ['obligation', 'thread'] }),
    sync: p.createLiveView(browser, view => dashboard(view)),
  };
  // Wait until the fresh device has painted its empty pre-sync state, as a real page does.
  for (const view of Object.values(views)) await view.ready({ timeoutMs: 10_000 });
  assert.deepEqual(views.async.snapshot.value, { obligations: 0, threads: 0 });

  const [a, b] = framedPair();
  const links = await Promise.all([agent.connectPeer({ connection: a }), browser.connectPeer({ connection: b })]);
  t.after(async () => {
    for (const view of Object.values(views)) view.close();
    await Promise.allSettled([...links.map(link => link.close()), a.close(), b.close()]);
    await Promise.allSettled([agent.close(), browser.close()]);
  });
  await links[1].synchronize();

  const deadline = Date.now() + 10_000;
  for (;;) {
    const direct = await browser.query('dashboard', null);
    assert.equal(typeof direct.revision.eventsFrom, 'number', 'revisions name where their events start');
    const settled = direct.value.obligations === 5 && direct.value.threads === 7 &&
      Object.values(views).every(view => sameRevision(view.snapshot?.revision, direct.revision));
    if (settled) {
      for (const [name, view] of Object.entries(views))
        assert.deepEqual(view.snapshot.value, direct.value, `${name} live view holds the complete value at the current revision`);
      break;
    }
    // Never an empty (or partial) value labelled with the revision a direct query reads in full.
    for (const [name, view] of Object.entries(views)) {
      if (sameRevision(view.snapshot?.revision, direct.revision))
        assert.deepEqual(view.snapshot.value, direct.value, `${name} live view mislabels a stale value as current`);
    }
    if (Date.now() > deadline) assert.fail(`live views did not converge: ${JSON.stringify({ direct: direct.value, views: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v.snapshot?.value])) })}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
});
