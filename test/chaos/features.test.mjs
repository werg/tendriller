// Unit tests for the pure parts of the history, open-write and hosted MCP chaos actions
// (history-actions.mjs, open-actions.mjs, hosted-actions.mjs). Part of `npm run test:ci`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, applyEntry, paramsStillValid, registryFor, OPEN_PRESETS } from './actions.mjs';
import { createModel } from './model.mjs';
import { createPlanner, runIdForSeed } from './planner.mjs';
import { INVARIANTS } from './invariants.mjs';
import { checkCoveredDownloads, coveredSegments, summarizeManifest } from './history-actions.mjs';
import { checkClosedExcluded, closedOpenNotes, compareTokenSets, requiredOpenNotes } from './open-actions.mjs';
import { checkCpuBudgetReply, checkMcpRead } from './hosted-actions.mjs';
import { checkDerivedRelease, checkForkBootstrap, checkMerge, requiredForkNotes } from './forks-actions.mjs';

/** Plan `steps` actions of a preset against a model, applying each with plausible results; asserts eligibility. */
function plan(preset, seed, { steps = 150, open = [], browsers = 6, accounts = false } = {}) {
  const model = createModel({ pages: ['notes', 'journal'], browsers, open, accounts });
  const registry = registryFor(preset);
  const planner = createPlanner({ seed, runId: runIdForSeed(seed), healEvery: 15, registry });
  const out = [];
  while (planner.actions < steps) {
    const entry = planner.next(model);
    if (entry.name !== 'heal') {
      assert.ok(registry[entry.name].pre(model), `${entry.name} chosen while ineligible`);
      assert.ok(paramsStillValid(model, entry), `${entry.name} planned with stale parameters`);
    }
    const result = entry.name === 'browser.addNote' || entry.name === 'open.anonWrite' ? { operationId: `op-${out.length}`, saved: true, retained: entry.params.text?.trim(), at: out.length }
      : entry.name === 'open.memberWrite' || entry.name === 'history.lateOp' || entry.name === 'mcp.write' || entry.name === 'fork.edit' ? { outcome: 'accepted', operationId: `op-${out.length}` } : undefined;
    assert.ok(applyEntry(model, entry, result), `${entry.name} did not apply`);
    out.push(entry);
  }
  return { out, model };
}

test('the history preset plans fills, seals, checkpoint joins and late operations deterministically', () => {
  const a = plan('history', 7), b = plan('history', 7);
  assert.deepEqual(a.out, b.out);
  const kinds = new Set(a.out.map(entry => entry.name));
  for (const name of ['history.fill', 'history.seal', 'history.join', 'history.lateOp']) assert.ok(kinds.has(name), name);
  // A join is a brand-new owner profile on its page; profiles never exceed --browsers.
  assert.ok(a.model.profiles.length <= 6);
  assert.ok(a.model.profiles.some(profile => profile.checkpointJoin));
  // Fills are big enough for the checkpoint writer (16 uncovered operations), sometimes a whole archive segment (256).
  for (const entry of a.out.filter(item => item.name === 'history.fill')) { const count = entry.params.items.length; assert.ok(count === 256 || (count >= 16 && count <= 64), String(count)); }
  for (const name of ['checkpoint-boot-converges', 'checkpoint-boot-no-covered-download', 'checkpoint-boot-survives-reload', 'late-earlier-op-converges']) assert.ok(INVARIANTS[name], name);
});

test('history.seal needs an online owner tab on its page; history.fill records accepted notes as saved', () => {
  const model = createModel({ pages: ['notes'], browsers: 3 });
  assert.equal(ACTIONS['history.seal'].pre(model), false);
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.equal(paramsStillValid(model, { name: 'history.seal', params: { profile: 'b0', tab: 't0', slug: 'notes' } }), true);
  applyEntry(model, { name: 'browser.offline', params: { profile: 'b0' } });
  assert.equal(ACTIONS['history.seal'].pre(model), false);
  const items = [0, 1, 2].map(n => ({ n, token: `chaos-x-${n}`, text: `chaos-x-${n}`, operation: `f-${n}` }));
  applyEntry(model, { name: 'history.fill', params: { slug: 'notes', items } }, { results: [{ outcome: 'accepted', operationId: 'f-0' }, { outcome: 'rejected' }] });
  assert.deepEqual(model.notes.notes.map(note => [note.token, note.status]), [['chaos-x-0', 'saved'], ['chaos-x-1', 'uncertain']]);
  assert.equal(model.counters.note, 3);
});

test('covered segments and the no-covered-download check', () => {
  const manifest = summarizeManifest({ revision: 3n, segments: [
    { hash: 'a', kind: 'control', firstSeq: 1n, lastSeq: 9n, count: 9n, bytes: 10n, covered: true },
    { hash: 'b', kind: 'envelopes', firstSeq: 1, lastSeq: 40, count: 40, bytes: 99, covered: true },
    { hash: 'c', kind: 'envelopes', firstSeq: 41, lastSeq: 60, count: 20, bytes: 50 },
    { hash: 'd', kind: 'ops', firstSeq: 1, lastSeq: 256, count: 256, bytes: 500 },
    { hash: 'e', kind: 'ops', firstSeq: 257, lastSeq: 512, count: 256, bytes: 500 }],
  stateSnapshot: { outputRef: 'r', coversThroughSeq: 300, bundle: { opCount: 300 } } });
  assert.equal(manifest.revision, 3);
  assert.deepEqual(coveredSegments(manifest).map(segment => segment.hash), ['a', 'b', 'd']);
  assert.deepEqual(checkCoveredDownloads({ device: 'b1/t1', slug: 'notes', hashes: ['c', 'e'], manifests: [manifest], trusted: true }), []);
  assert.equal(checkCoveredDownloads({ device: 'b1/t1', slug: 'notes', hashes: ['b', 'c', 'b'], manifests: [manifest], trusted: true })[0].segments.length, 1);
  // A provisional (verifying) snapshot may backfill covered history.
  assert.deepEqual(checkCoveredDownloads({ device: 'b1/t1', slug: 'notes', hashes: ['b'], manifests: [manifest], trusted: false }), []);
  assert.deepEqual(summarizeManifest(null), { error: 'no history manifest' });
});

test('the open preset needs the open page; a history close puts unseen earlier anonymous notes behind the frontier', () => {
  assert.ok(OPEN_PRESETS.includes('open') && OPEN_PRESETS.includes('hosted'));
  const plain = createModel({ pages: ['notes'] });
  for (const name of ['open.visit', 'open.memberWrite', 'open.close', 'mcp.connect', 'open.fill']) assert.equal(ACTIONS[name].pre(plain), false, name);
  const { model, out } = plan('open', 11, { open: ['square'] });
  const kinds = new Set(out.map(entry => entry.name));
  for (const name of ['open.visit', 'open.anonWrite', 'open.memberWrite', 'open.close']) assert.ok(kinds.has(name), name);
  assert.ok(model.open.visitors.length <= 3);

  const fresh = createModel({ pages: ['notes'], open: ['square'] });
  applyEntry(fresh, { name: 'open.visit', params: { profile: 'a0', tab: 't0', slug: 'square' } });
  const write = (n, at) => applyEntry(fresh, { name: 'open.anonWrite', params: { profile: 'a0', tab: 't0', slug: 'square', n, token: `chaos-o-${n}`, text: `chaos-o-${n}`, offline: false } },
    { operationId: `anon-${n}`, saved: true, retained: `chaos-o-${n}`, at });
  write(0, 100); write(1, 200); write(2, 300); write(3, 900);
  applyEntry(fresh, { name: 'open.close', params: { slug: 'square', lagMs: 0 } }, { closedThroughMs: 500, seenBefore: ['anon-0'], seenAfter: ['anon-0', 'anon-1'] });
  const status = Object.fromEntries(fresh.open.notes.square.map(note => [note.token, note.status]));
  assert.deepEqual(status, { 'chaos-o-0': 'saved', 'chaos-o-1': 'uncertain', 'chaos-o-2': 'closed', 'chaos-o-3': 'saved' });
  assert.deepEqual(requiredOpenNotes(fresh, 'square').map(note => note.token), ['chaos-o-0', 'chaos-o-3']);
  assert.deepEqual(closedOpenNotes(fresh, 'square').map(note => note.operationId), ['anon-2']);
  const found = checkClosedExcluded({ id: 'agent/square', slug: 'square', rows: [{ text: 'chaos-o-2', operationId: 'anon-2' }, { text: 'chaos-o-2', operationId: 'anon-2~r1' }] }, closedOpenNotes(fresh, 'square'));
  assert.deepEqual(found.map(item => [item.invariant, item.operationId]), [['closed-anon-excluded', 'anon-2']]);
  // Heal brings every visitor back online.
  applyEntry(fresh, { name: 'open.anonOffline', params: { profile: 'a0' } });
  applyEntry(fresh, { name: 'heal', params: { reopen: [] } });
  assert.equal(fresh.open.visitors[0].online, true);
});

test('open page views agree only on equal note sets', () => {
  assert.deepEqual(compareTokenSets([{ id: 'agent', tokens: ['a', 'b'] }, { id: 'a0/t0', tokens: ['b', 'a'] }]), []);
  assert.deepEqual(compareTokenSets([{ id: 'agent', tokens: ['a', 'b'] }, { id: 'a0/t0', tokens: ['a', 'c'] }]), [{ view: 'a0/t0', missing: ['b'], extra: ['c'] }]);
});

test('the hosted preset connects once, then writes and reads; MCP reads and CPU-budget refusals are checked', () => {
  const { model, out } = plan('hosted', 5, { open: ['square'] });
  assert.equal(out.filter(entry => entry.name === 'mcp.connect').length, 1);
  assert.ok(model.mcp.connected);
  const kinds = new Set(out.map(entry => entry.name));
  for (const name of ['mcp.write', 'mcp.read', 'open.fill']) assert.ok(kinds.has(name), name);
  assert.equal(paramsStillValid(model, { name: 'mcp.connect', params: { slug: 'square' } }), false);

  const known = new Set(['chaos-h-1', 'chaos-h-2']);
  assert.deepEqual(checkMcpRead({ slug: 'square', rows: [{ text: 'chaos-h-1 x', operationId: 'o1' }], known, closedOperationIds: new Set(), confirmed: ['chaos-h-1'] }), []);
  const found = checkMcpRead({ slug: 'square', rows: [{ text: 'chaos-h-9', operationId: 'o9' }, { text: 'chaos-h-2', operationId: 'closed' }, { text: 'chaos-h-2 again', operationId: 'o2' }],
    known, closedOperationIds: new Set(['closed']), confirmed: ['chaos-h-1'] }).map(item => item.detail).sort();
  assert.deepEqual(found, ['a confirmed hosted write is missing', 'closed anonymous operation applied', 'token twice', 'unknown note']);
  assert.deepEqual(checkCpuBudgetReply({ result: { isError: true, structuredContent: { code: 'hosted_cpu_budget', message: 'm' } } }), []);
  assert.equal(checkCpuBudgetReply({ result: { structuredContent: { value: 1, note: 'hosted_cpu_budget' } } })[0].invariant, 'hosted-cpu-budget-clean');
  assert.deepEqual(checkCpuBudgetReply({ result: { structuredContent: { value: [] } } }), []);
  for (const name of ['mcp-reads-consistent', 'mcp-converges', 'hosted-cpu-budget-clean', 'open-peers-agree', 'open-member-writes-kept', 'open-readiness-settles', 'closed-anon-excluded']) assert.ok(INVARIANTS[name], name);
});

test('the forks preset forks the open page at most twice, edits forks and merges them back', () => {
  const { model, out } = plan('forks', 3, { open: ['square'] });
  const kinds = new Set(out.map(entry => entry.name));
  for (const name of ['fork.create', 'fork.edit', 'fork.merge']) assert.ok(kinds.has(name), name);
  assert.deepEqual(model.forks.map(fork => fork.slug), ['fork0', 'fork1']);
  assert.ok(requiredForkNotes(model, 'fork0').length > 0);

  const fresh = createModel({ pages: ['notes'], open: ['square'] });
  applyEntry(fresh, { name: 'fork.create', params: { parent: 'square', slug: 'fork0' } });
  assert.equal(paramsStillValid(fresh, { name: 'fork.create', params: { parent: 'square', slug: 'fork0' } }), false);
  applyEntry(fresh, { name: 'fork.edit', params: { slug: 'fork0', n: 0, token: 'chaos-f-0', text: 'chaos-f-0', operation: 'e0' } }, { outcome: 'accepted', operationId: 'e0' });
  applyEntry(fresh, { name: 'fork.merge', params: { slug: 'fork0', parent: 'square', seq: 0 } }, { mergedTokens: ['chaos-f-0'] });
  assert.deepEqual(requiredOpenNotes(fresh, 'square').map(note => [note.token, note.origin]), [['chaos-f-0', 'merge']]);
  // Merging again adds nothing twice.
  applyEntry(fresh, { name: 'fork.merge', params: { slug: 'fork0', parent: 'square', seq: 1 } }, { mergedTokens: ['chaos-f-0'] });
  assert.equal(requiredOpenNotes(fresh, 'square').length, 1);

  assert.deepEqual(checkMerge({ fork: 'fork0', expected: ['e0', 'e1'], previewed: ['e1', 'e0'] }), []);
  assert.deepEqual(checkMerge({ fork: 'fork0', expected: ['e0'], previewed: ['e0', 'p9'], missingAfter: ['chaos-f-0'] }).map(item => item.detail),
    ['preview selection differs from the fork\'s own writes', 'the parent lacks merged notes']);
  assert.deepEqual(checkForkBootstrap({ fork: 'fork0', forkTokens: ['a'], parentTokens: ['a', 'b'] }), []);
  assert.equal(checkForkBootstrap({ fork: 'fork0', forkTokens: ['c'], parentTokens: ['a'] })[0].detail, 'the fork holds notes its parent did not');
  assert.equal(checkForkBootstrap({ fork: 'fork0', error: 'PAGE_FORK_CONTROL_DEPENDENCY_UNKNOWN', forkTokens: [], parentTokens: [] })[0].invariant, 'fork-bootstrap');
});

test('the keys preset mixes removals (key rotations) with checkpoint joins after them', () => {
  const { out } = plan('keys', 9, { accounts: true, steps: 200 });
  const names = out.map(entry => entry.name);
  for (const name of ['guest.join', 'guest.approve', 'guest.remove', 'history.fill', 'history.seal']) assert.ok(names.includes(name), name);
  assert.deepEqual(plan('keys', 9, { accounts: true, steps: 200 }).out, out);
});

test('a source publication is served as published and re-derives to its tree', () => {
  const root = `cas:sha256-${'a'.repeat(64)}`, other = `cas:sha256-${'b'.repeat(64)}`;
  assert.deepEqual(checkDerivedRelease({ slug: 'square', published: root, served: root, derived: root }), []);
  assert.deepEqual(checkDerivedRelease({ slug: 'square', published: root, served: root }), []);
  assert.equal(checkDerivedRelease({ slug: 'square', published: root, served: other })[0].detail, 'the served release is not the published tree');
  assert.equal(checkDerivedRelease({ slug: 'square', published: root, served: root, derived: other })[0].detail, 're-deriving the release yields another tree');
  assert.ok(ACTIONS['source.publish'] && INVARIANTS['served-release-is-derived']);
});

test('the unified chaos preset deterministically plans /_tendril/log/*, epoch-rewrap, and #~branch actions', () => {
  const { out } = plan('unified', 19, { steps: 120 });
  const names = out.map(entry => entry.name);
  for (const name of ['log.reconcile', 'log.epochRewrap', 'branch.encryptedSwitch']) {
    assert.ok(ACTIONS[name], `missing action ${name}`);
    assert.ok(names.includes(name), `unified preset did not schedule ${name}`);
  }
  for (const inv of ['log-proof-valid', 'epoch-rewrap-enforced', 'branch-switch-clean']) {
    assert.ok(INVARIANTS[inv], `missing invariant ${inv}`);
  }
  assert.deepEqual(plan('unified', 19, { steps: 120 }).out, out);
});
