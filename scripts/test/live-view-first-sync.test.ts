// #166: a fresh device's createLiveView must converge on the complete value at the coherent
// revision after its first sync from an agent, and never keep an empty value labelled with the
// current revision. Covers an async derive reading two topics with materialization interleaving the
// derive, and the watchTopics filter, on devices of one page log.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as p from '@chronolog/peer-session';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

interface RevisionLike {
  digest?: string;
  evidence?: string;
}

interface ViewReader {
  query: (topic: string, input: null) => Promise<unknown>;
}

interface DashboardValue {
  obligations: unknown;
  threads: unknown;
}

const reducer = `
export default {
  reduce(state) { return { ok: true, state: { count: ((state && state.count) || 0) + 1 } }; },
  query(state) { return (state && state.count) || 0; },
};
`;

const command = (topic: string) =>
  p.defineCommand({
    description: `Add ${topic}`,
    input: { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'], additionalProperties: false },
    topic,
    command: 'add',
  });

const pause = (): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, 1));

// Yield between the topic reads so materialization of newly synced facts interleaves the derive.
const dashboard = async (view: ViewReader, { slow = false }: { slow?: boolean } = {}): Promise<DashboardValue> => {
  const obligations = await view.query('obligation', null);
  if (slow) await pause();
  const threads = await view.query('thread', null);
  if (slow) await pause();
  return { obligations, threads };
};

const definition = p.defineApplication({
  id: 'live-view-first-sync',
  version: '1',
  commands: { addObligation: command('obligation'), addThread: command('thread'), addFixture: command('fixture') },
  queries: {},
});

// A readable revision is its digest and its evidence (a digest of what each domain's state rests on).
const sameRevision = (a?: RevisionLike | null, b?: RevisionLike | null): boolean =>
  a?.digest === b?.digest && a?.evidence === b?.evidence;

test('a fresh device\'s live views converge after first sync from an agent, with an async multi-topic derive and watchTopics (#166)', {
  timeout: 60_000,
}, async t => {
  const host = pageLogHost();
  const imports = { 'app/counter': reducer };
  const topics = { obligation: { module: 'app/counter' }, thread: { module: 'app/counter' }, fixture: { module: 'app/counter' } };
  // The agent creates the page's log and seeds 20 ordinary signed writes before the browser exists.
  const agent = pageClient(await host.open({ account: 'agent:machine', imports, topics, definition }), definition);
  const seeded = [];
  for (let i = 0; i < 5; i++) seeded.push(await agent.command('addObligation', { i }));
  for (let i = 0; i < 7; i++) seeded.push(await agent.command('addThread', { i }));
  for (let i = 0; i < 8; i++) seeded.push(await agent.command('addFixture', { i }));
  await Promise.all(seeded.map(operation => operation.materialized()));
  await agent.sync();

  const browser = pageClient(await host.open({ imports, topics, definition, syncIntervalMs: 50 }), definition);
  const views = {
    async: p.createLiveView(browser, view => dashboard(view, { slow: true })),
    filtered: p.createLiveView(browser, view => dashboard(view, { slow: true }), { watchTopics: ['obligation', 'thread'] }),
    sync: p.createLiveView(browser, view => dashboard(view)),
  };
  t.after(async () => {
    for (const view of Object.values(views)) view.close();
    await host.close();
  });
  for (const view of Object.values(views)) await view.ready({ timeoutMs: 10_000 });
  // The agent's device keys the new member; the browser then reads what it seeded
  const keying = setInterval(() => { void agent.sync().catch(() => {}); }, 50);
  t.after(() => clearInterval(keying));

  const deadline = Date.now() + 20_000;
  for (;;) {
    const captured = await browser.readView();
    let direct: { value: DashboardValue; revision: RevisionLike };
    try {
      direct = { value: await dashboard(captured), revision: captured.revision };
    } finally {
      await captured.release();
    }
    const settled =
      direct.value.obligations === 5 &&
      direct.value.threads === 7 &&
      Object.values(views).every(view => sameRevision(view.snapshot?.revision, direct.revision));
    if (settled) {
      for (const [name, view] of Object.entries(views)) {
        assert.ok(view.snapshot);
        assert.deepEqual(view.snapshot.value, direct.value, `${name} live view holds the complete value at the current revision`);
      }
      break;
    }
    // Never an empty (or partial) value labelled with the revision a direct read sees in full.
    for (const [name, view] of Object.entries(views)) {
      if (sameRevision(view.snapshot?.revision, direct.revision)) {
        assert.ok(view.snapshot);
        assert.deepEqual(view.snapshot.value, direct.value, `${name} live view mislabels a stale value as current`);
      }
    }
    if (Date.now() > deadline) {
      assert.fail(`live views did not converge: ${JSON.stringify({ direct: direct.value, views: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v.snapshot?.value])) })}`);
    }
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
});
