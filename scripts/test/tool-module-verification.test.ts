import assert from 'node:assert/strict';
import test from 'node:test';
import { loadToolModule } from '../../docs/tutorial/shared/helpers/hub-tools.ts';
import { fake } from './helpers/fake.ts';

const revision = { digest: 'one', evidence: 'e'.repeat(32) };
const sent = { pendingOperations: 0 };
const unsent = { pendingOperations: 1 };
const approved = { id: 'editor', topic: 'tool/editor', facetModule: 'verified.mjs', executableApproved: true };
const candidate = { ...approved, topic: '$admission', facetModule: 'forged.mjs', viewRef: { cas: 'forged' }, viewSha: 'ff'.repeat(32) };

type ToolSession = Parameters<typeof loadToolModule>[0];

test('tool code and bridge metadata come from an explicitly verified descriptor, ignoring candidate approvals and code references', async () => {
  const contentReads: unknown[] = [], paths: string[] = [], queries: unknown[][] = [];
  const session = {
    status: sent,
    async query(...args: unknown[]) { queries.push(args); return { revision, value: { tools: [approved] } }; },
    content: { async get(ref: unknown) { contentReads.push(ref); throw Error('unverified content must not load'); } },
  };
  const result = await loadToolModule(fake<ToolSession>(session), candidate, { runtime: { publication: { assetUrl(path: string) {
    paths.push(path); return 'data:text/javascript,export function mount(){return "verified"}';
  } } } });
  try {
    assert.deepEqual(queries, [['hubView', null]]);
    assert.deepEqual(paths, ['verified.mjs']);
    assert.deepEqual(contentReads, []);
    assert.equal(mounted(result.mod), 'verified');
    assert.deepEqual(result.tool, approved);
  } finally { result.dispose(); }
});

/** What the test modules' `mount` answers: they take no container. */
const mounted = (mod: object): unknown => (mod as { mount(): unknown }).mount();

// Each answers `query` with an approved descriptor, and none of them may run it
const refused = (() => {
  const answer = (status: unknown, extra: Record<string, unknown> = {}) => ({ status, async query() { return { revision, value: { tools: [approved] }, ...extra }; } });
  const moving = (before: number, after: number) => {
    const session = { status: { pendingOperations: before },
      async query() { session.status = { pendingOperations: after }; return { revision, value: { tools: [approved] } }; } };
    return () => { session.status = { pendingOperations: before }; return session; };
  };
  return {
    'writes of this device unsent': () => answer(unsent),
    'no status': () => answer(undefined),
    'no count': () => answer({}),
    'a count that is null': () => answer({ pendingOperations: null }),
    'a count that is text': () => answer({ pendingOperations: '0' }),
    'a negative count': () => answer({ pendingOperations: -1 }),
    'a count that is not a number': () => answer({ pendingOperations: NaN }),
    'a write authored during the read': moving(0, 1),
    'a write taken during the read': moving(1, 0),
    'a stale answer': () => answer(sent, { stale: true }),
    'a revision that names no evidence': () => answer(sent, { revision: { digest: 'one' } }),
    'no revision': () => answer(sent, { revision: undefined }),
  };
})();
const descriptorRefused = async (load: typeof loadToolModule, session: unknown): Promise<boolean> => {
  let loaded = false;
  try {
    (await load(session as ToolSession, candidate, { runtime: { publication: { assetUrl() { loaded = true; return 'data:text/javascript,export function mount(){}'; } } } })).dispose();
    return false;
  } catch (error) { return /TOOL_VERIFIED_DESCRIPTOR_REQUIRED/.test((error as Error).message) && !loaded; }
};

test('unsent writes, or no evidence of what the read rests on, load no code even when approval is claimed', async () => {
  for (const [name, session] of Object.entries(refused)) assert.equal(await descriptorRefused(loadToolModule, session()), true, name);
});

test('without a count of unsent writes the final prefix is not read either', async () => {
  let asked = 0;
  for (const status of [undefined, {}, { pendingOperations: '1' }]) {
    assert.equal(await descriptorRefused(loadToolModule, {
      status,
      async query() { return { revision, value: { tools: [approved] } }; },
      async queryFinal() { asked++; return { kind: 'final', value: { tools: [approved] } }; },
    }), true);
  }
  assert.equal(asked, 0);
});

test('a session with unsent writes and queryFinal loads only the finalized approved tool descriptor, ignoring provisional mutations', async () => {
  const finalQueries: unknown[][] = [];
  const forgedProvisional = { ...approved, facetModule: 'provisional-forged.mjs' };
  const paths: string[] = [];
  const session = {
    status: unsent,
    async query() { return { revision, value: { tools: [forgedProvisional] } }; },
    async queryFinal(topic: string, input: unknown) {
      finalQueries.push([topic, input]);
      return { kind: 'final', value: { tools: [approved] } };
    },
  };
  const result = await loadToolModule(fake<ToolSession>(session), candidate, {
    runtime: { publication: { assetUrl(path: string) {
      paths.push(path);
      return 'data:text/javascript,export function mount(){return "from-final"}';
    } } },
  });
  try {
    assert.deepEqual(finalQueries, [['hub', { query: 'hubView', arguments: null }]]);
    assert.deepEqual(paths, ['verified.mjs']);
    assert.equal(mounted(result.mod), 'from-final');
    assert.deepEqual(result.tool, approved);
  } finally {
    result.dispose();
  }

  // If the finalized prefix is still pending, loadToolModule refuses to run code.
  await assert.rejects(loadToolModule(fake<ToolSession>({
    status: unsent,
    async query() { return { revision, value: { tools: [approved] } }; },
    async queryFinal() { return { kind: 'pending', reason: 'not-final' }; },
  }), candidate), /TOOL_VERIFIED_DESCRIPTOR_REQUIRED/);
});

test('candidate-only tools and candidate-only publisher approvals never reach content reads', async () => {
  for (const tools of [[], [{ ...approved, executableApproved: false }]]) {
    let loaded = false;
    await assert.rejects(loadToolModule(fake<ToolSession>({ status: sent, async query() { return { revision, value: { tools } }; },
      content: { async get() { loaded = true; return new Uint8Array(); }, async put() { throw Error('a tool load writes nothing'); } } }), candidate));
    assert.equal(loaded, false);
  }
});
