import assert from 'node:assert/strict';
import test from 'node:test';
import { loadToolModule } from '../../docs/tutorial/shared/helpers/hub-tools.mjs';

const verifiedRevision = { basis: { state: 'replayed', control: 'replayed' } };
const approved = { id: 'editor', topic: 'tool/editor', facetModule: 'verified.mjs', executableApproved: true };
const candidate = { ...approved, topic: '$admission', facetModule: 'forged.mjs', viewRef: { cas: 'forged' }, viewSha: 'ff'.repeat(32) };

test('tool code and bridge metadata come from an explicitly verified descriptor, ignoring candidate approvals and code references', async () => {
  const contentReads = [], paths = [], queries = [];
  const session = {
    async query(...args) { queries.push(args); return { revision: verifiedRevision, value: { tools: [approved] } }; },
    content: { async get(ref) { contentReads.push(ref); throw Error('unverified content must not load'); } },
  };
  const result = await loadToolModule(session, candidate, { runtime: { publication: { assetUrl(path) {
    paths.push(path); return 'data:text/javascript,export function mount(){return "verified"}';
  } } } });
  try {
    assert.deepEqual(queries, [['hubView', null, { provisional: false }]]);
    assert.deepEqual(paths, ['verified.mjs']);
    assert.deepEqual(contentReads, []);
    assert.equal(result.mod.mount(), 'verified');
    assert.deepEqual(result.tool, approved);
  } finally { result.dispose(); }
});

test('a facade returning a provisional or unlabelled descriptor cannot load code even when approval is claimed', async () => {
  for (const revision of [{ basis: { state: 'provisional', control: 'replayed' } }, {}]) {
    let loaded = false;
    await assert.rejects(loadToolModule({ async query() { return { revision, value: { tools: [approved] } }; } }, candidate,
      { runtime: { publication: { assetUrl() { loaded = true; return 'data:text/javascript,export function mount(){}'; } } } }), /TOOL_VERIFIED_DESCRIPTOR_REQUIRED/);
    assert.equal(loaded, false);
  }
});

test('candidate-only tools and candidate-only publisher approvals never reach content reads', async () => {
  for (const tools of [[], [{ ...approved, executableApproved: false }]]) {
    let loaded = false;
    await assert.rejects(loadToolModule({ async query() { return { revision: verifiedRevision, value: { tools } }; },
      content: { async get() { loaded = true; } } }, candidate));
    assert.equal(loaded, false);
  }
});
