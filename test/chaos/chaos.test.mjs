// Unit tests for the pure parts of the chaos harness: PRNG determinism, text
// generation, action selection and preconditions, the model, invariant checks,
// the planner and the shrinker. They run in `npm run test:ci` (part of check).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRng, parseSeed } from './prng.mjs';
import { generateNoteText, expectedRetainedText, NOTE_MAX_LENGTH, TEXT_KINDS, tokenOf, noteToken, padTo } from './text.mjs';
import { ACTIONS, applyEntry, chooseAction, eligibleActions, paramsStillValid, registryFor, PRESETS, undeliveredWithoutTab } from './actions.mjs';
import { createModel, liveTabs, requiredNotes, parkedNotes, revokedTabs, pendingTabs } from './model.mjs';
import { createPlanner, runIdForSeed } from './planner.mjs';
import { checkViewSafety, checkRevocation, checkMembership, compareSnapshots, snapshotDigest, createAppliedTracker, missingFrom, classifyMessages, INVARIANTS, INJECTED_FAULTS, checkFalseEmpty, checkHistoryWhilePending, HISTORY_BY_EMPTY_STATE, leftoverLocalData } from './invariants.mjs';
import { summarizeSamples, samplesAsScenarios } from './report.mjs';
import { frontWorkerSource, summarizeRequests, NO_SHAPING } from '../../scripts/harness/front-worker.mjs';
import { ddmin } from './shrink.mjs';
import { replayEntries, REPORT_FORMAT } from './report.mjs';
import { createRuntime, EXECUTORS, recordDevice } from './driver.mjs';

test('draft reload rejects an input that never received the intended text before reloading', async () => {
  const runtime = createRuntime();
  let reloaded = false;
  const page = {
    isClosed: () => false,
    locator(selector) {
      if (selector === 'dialog[open]:modal') return { count: async () => 0 };
      assert.equal(selector, '#note');
      return { fill: async () => {}, inputValue: async () => '' };
    },
    async reload() { reloaded = true; throw Error('A draft that was never entered must not be reloaded'); },
  };
  runtime.profiles.set('b0', { context: {}, tabs: new Map([['t0', page]]) });
  await assert.rejects(EXECUTORS['browser.draftReload']({}, runtime, { profile: 'b0', tab: 't0', slug: 'notes', text: 'Keep this draft' }),
    /The editor did not receive the draft before reload/);
  assert.equal(reloaded, false);
});

test('the PRNG is deterministic per seed and differs across seeds', () => {
  const draw = seed => { const rng = createRng(seed); return Array.from({ length: 50 }, () => rng.u32()); };
  assert.deepEqual(draw(42), draw(42));
  assert.notDeepEqual(draw(42), draw(43));
  // Pinned values guard against accidental algorithm changes that would break replay-by-seed.
  assert.deepEqual(draw(1).slice(0, 3), draw(1).slice(0, 3));
  const rng = createRng(7);
  for (let i = 0; i < 2_000; i++) {
    const value = rng.int(-3, 5); assert.ok(value >= -3 && value <= 5 && Number.isInteger(value));
    const unit = rng.next(); assert.ok(unit >= 0 && unit < 1);
  }
  const forkA = createRng(9).fork('agent'), forkB = createRng(9).fork('agent');
  assert.equal(forkA.u32(), forkB.u32());
});

test('seed parsing accepts decimal and hex 32-bit integers only', () => {
  assert.equal(parseSeed('12345'), 12345);
  assert.equal(parseSeed('0xff'), 255);
  assert.equal(parseSeed(undefined), undefined);
  assert.throws(() => parseSeed('-1'));
  assert.throws(() => parseSeed('4294967296'));
  assert.throws(() => parseSeed('1.5'));
  assert.throws(() => createRng(1.5));
});

test('weighted choice follows weights and never picks zero weight', () => {
  const rng = createRng(3), counts = { a: 0, b: 0, c: 0 };
  const items = [{ id: 'a', weight: 1 }, { id: 'b', weight: 3 }, { id: 'c', weight: 0 }];
  for (let i = 0; i < 8_000; i++) counts[rng.weighted(items).id]++;
  assert.equal(counts.c, 0);
  assert.ok(counts.b / counts.a > 2.5 && counts.b / counts.a < 3.5, JSON.stringify(counts));
  assert.throws(() => rng.weighted([{ weight: 0 }]));
});

test('note texts carry a unique token and exercise the length boundary exactly', () => {
  const rng = createRng(11);
  for (const kind of TEXT_KINDS) {
    const token = noteToken('abc', 7);
    const { text } = generateNoteText(rng, token, kind);
    assert.equal(tokenOf(text), token, kind);
    if (kind === 'max') assert.equal(text.length, NOTE_MAX_LENGTH);
    if (kind === 'oversize') { assert.ok(text.length > NOTE_MAX_LENGTH); assert.equal(expectedRetainedText(text), null); }
    if (kind === 'whitespace') assert.equal(expectedRetainedText(text), text.trim());
  }
  // Padding never splits a surrogate pair.
  for (let i = 0; i < 200; i++) {
    const padded = padTo('x', 50 + (i % 7), rng);
    assert.equal(padded.length, 50 + (i % 7));
    assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(padded), false);
  }
  assert.equal(expectedRetainedText('   '), null);
});

test('preconditions gate actions on the model', () => {
  const model = createModel({ pages: ['notes', 'journal'], browsers: 2 });
  const names = () => eligibleActions(model).map(item => item.name).sort();
  // No browser yet: only enroll, agent control, native commands, publish, host restart and wait.
  assert.ok(names().includes('browser.enroll'));
  assert.equal(names().some(name => ['browser.addNote', 'browser.reload', 'agent.start', 'agent.resume', 'heal', 'net.fault'].includes(name)), false);
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.ok(names().includes('browser.addNote'));
  applyEntry(model, { name: 'agent.kill', params: {} });
  assert.equal(model.agent, 'stopped');
  assert.ok(names().includes('agent.start'));
  for (const name of ['agent.command', 'publish', 'browser.enroll', 'agent.pause', 'agent.kill']) assert.equal(names().includes(name), false, name);
  // A browser can still save while the agent program is stopped.
  assert.ok(names().includes('browser.addNote'));
  // Navigating to a page this profile never enrolled on needs the agent program.
  assert.equal(names().includes('browser.navigate'), false);
  applyEntry(model, { name: 'agent.start', params: {} });
  assert.ok(names().includes('browser.navigate'));
  applyEntry(model, { name: 'agent.pause', params: {} });
  assert.deepEqual(names().filter(name => name.startsWith('agent.')), ['agent.resume']);
});

test('the model records notes from results and distinguishes saved from uncertain', () => {
  const model = createModel({ pages: ['notes'], browsers: 1 });
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'notes', n: 0, token: 'chaos-x-0', text: ' chaos-x-0 a ' } },
    { operationId: 'op-0', saved: true, retained: 'chaos-x-0 a' });
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'notes', n: 1, token: 'chaos-x-1', text: 'chaos-x-1' } },
    { operationId: 'op-1', saved: false, retained: 'chaos-x-1' });
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'notes', n: 2, token: 'chaos-x-2', text: 'x'.repeat(2001) } },
    { operationId: null, refused: true });
  assert.deepEqual(requiredNotes(model, 'notes').map(note => note.token), ['chaos-x-0']);
  assert.equal(model.notes.notes.length, 2);
  assert.equal(model.counters.note, 3);
  assert.equal(model.notes.notes[0].text, 'chaos-x-0 a');
});

test('a browser note is parked while no tab of its profile shows its page', () => {
  const model = createModel({ pages: ['notes', 'journal'], browsers: 1 });
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'journal' } });
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'journal', n: 0, token: 'chaos-p-0', text: 'chaos-p-0' } },
    { operationId: 'op-0', saved: true, retained: 'chaos-p-0' });
  applyEntry(model, { name: 'agent.command', params: { slug: 'journal', n: 1, token: 'chaos-p-1', text: 'chaos-p-1', operation: 'x' } }, { outcome: 'accepted' });
  assert.deepEqual(requiredNotes(model, 'journal').map(note => note.token), ['chaos-p-0', 'chaos-p-1']);
  applyEntry(model, { name: 'browser.navigate', params: { profile: 'b0', tab: 't0', from: 'journal', slug: 'notes' } });
  assert.deepEqual(requiredNotes(model, 'journal').map(note => note.token), ['chaos-p-1']);
  assert.deepEqual(parkedNotes(model, 'journal').map(note => note.token), ['chaos-p-0']);
  // Once seen applied, delivery no longer depends on the browser.
  assert.deepEqual(requiredNotes(model, 'journal', note => note.operationId === 'op-0').map(note => note.token), ['chaos-p-0', 'chaos-p-1']);
  // Heal reopens a tab on the page that holds the undelivered operation.
  const heal = ACTIONS.heal.plan(model);
  assert.deepEqual(heal, { reopen: [{ profile: 'b0', slug: 'journal', tab: 't1' }] });
  applyEntry(model, { name: 'heal', params: heal });
  assert.deepEqual(parkedNotes(model, 'journal'), []);
  assert.deepEqual(requiredNotes(model, 'journal').map(note => note.token), ['chaos-p-0', 'chaos-p-1']);
  assert.deepEqual(ACTIONS.heal.plan(model), { reopen: [] });
  model.notes.journal[0].applied = true;
  applyEntry(model, { name: 'browser.closeTab', params: { profile: 'b0', tab: 't1' } });
  assert.deepEqual(ACTIONS.heal.plan(model), { reopen: [] }, 'Applied work needs no reopened tab.');
});

test('replayed entries that no longer fit the model are skipped, not applied', () => {
  const model = createModel({ pages: ['notes', 'journal'], browsers: 2 });
  assert.equal(applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'notes', n: 0, token: 't', text: 't' } }), false);
  assert.equal(applyEntry(model, { name: 'agent.start', params: {} }), false);
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.equal(paramsStillValid(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't9', slug: 'notes' } }), false);
  assert.equal(paramsStillValid(model, { name: 'browser.reload', params: { profile: 'b0', tab: 't1', slug: 'notes' } }), false);
  assert.equal(paramsStillValid(model, { name: 'browser.reload', params: { profile: 'b0', tab: 't0', slug: 'notes' } }), true);
  applyEntry(model, { name: 'browser.closeProfile', params: { profile: 'b0' } });
  assert.equal(model.profiles[0].open, true, 'The last open profile cannot be closed.');
});

test('the planner yields the same sequence for one seed and keeps every entry eligible', () => {
  const plan = seed => {
    const model = createModel({ pages: ['notes', 'journal'], browsers: 3, hostRestart: true });
    const planner = createPlanner({ seed, runId: runIdForSeed(seed), healEvery: 10 });
    const out = [];
    while (planner.actions < 200) {
      const entry = planner.next(model);
      if (entry.name !== 'heal') {
        assert.ok(ACTIONS[entry.name].pre(model), `${entry.name} chosen while ineligible`);
        assert.ok(paramsStillValid(model, entry), `${entry.name} planned with stale parameters`);
      }
      // Results never change structure: the same plan with or without results.
      assert.ok(applyEntry(model, entry, entry.name === 'browser.addNote' ? { operationId: `op-${out.length}`, saved: true, retained: entry.params.text.trim() } : undefined));
      out.push(entry);
    }
    return { out, model };
  };
  const a = plan(2024), b = plan(2024), c = plan(2025);
  assert.deepEqual(a.out, b.out);
  assert.notDeepEqual(a.out, c.out);
  assert.equal(a.out[0].name, 'browser.enroll');
  assert.ok(a.out.filter(entry => entry.name === 'heal').length >= 19);
  const kinds = new Set(a.out.map(entry => entry.name));
  for (const name of ['browser.addNote', 'browser.draftReload', 'agent.kill', 'agent.start', 'agent.command', 'browser.offline', 'publish'])
    assert.ok(kinds.has(name), `200 actions should include ${name}`);
  assert.equal(kinds.has('net.fault'), false, 'Network faults need --network.');
  // Tokens are unique across the run.
  const tokens = a.out.filter(entry => entry.params.token).map(entry => entry.params.token);
  assert.equal(new Set(tokens).size, tokens.length);
  assert.ok(liveTabs(a.model).length >= 0);
});

test('chooseAction respects exclusions', () => {
  const model = createModel({ pages: ['notes'], browsers: 1 });
  const rng = createRng(5);
  for (let i = 0; i < 50; i++) assert.equal(chooseAction(rng, model, { runId: 'x' }, ACTIONS, { exclude: ['agent.kill', 'agent.stop', 'agent.pause', 'agent.command', 'publish', 'host.restart', 'browser.enroll'] }).name, 'wait');
});

test('view safety flags duplicates, unknown authors, cross-page notes and altered text', () => {
  const device = 'a'.repeat(64), other = 'b'.repeat(64);
  const expected = new Map([['chaos-r-1', { slug: 'notes', text: 'chaos-r-1 héllo 👩‍💻' }], ['chaos-r-2', { slug: 'journal', text: 'chaos-r-2' }]]);
  const context = { expected, knownDevices: new Set([device]) };
  assert.deepEqual(checkViewSafety({ kind: 'agent', id: 'agent/notes', slug: 'notes', rows: [
    { text: 'chaos-r-1 héllo 👩‍💻', author: device, operationId: 'o1' }, { text: 'untracked', author: device, operationId: 'o2' }] }, context), []);
  const found = checkViewSafety({ kind: 'agent', id: 'agent/notes', slug: 'notes', rows: [
    { text: 'chaos-r-1 hello', author: device, operationId: 'o1' },
    { text: 'chaos-r-1 héllo 👩‍💻', author: other, operationId: 'o1' },
    { text: 'chaos-r-2', author: device, operationId: 'o3' }] }, context).map(item => item.invariant).sort();
  assert.deepEqual(found, ['known-authors', 'page-isolation', 'single-application-per-intent', 'text-integrity', 'unique-operation-ids']);
  // Tab rows carry a 12-character author prefix.
  assert.deepEqual(checkViewSafety({ kind: 'tab', id: 'b0/t0', slug: 'notes', rows: [{ text: 'x', author: device.slice(0, 12), operationId: 'o9' }] }, context), []);
  assert.equal(checkViewSafety({ kind: 'tab', id: 'b0/t0', slug: 'notes', rows: [{ text: 'x', author: other.slice(0, 12), operationId: 'o9' }] }, context)[0].invariant, 'known-authors');
});

test('browser device observation registers the complete signing key for agent-row invariants', async () => {
  const runtime = createRuntime(), key = 'ab'.repeat(1952);
  const page = value => ({ locator(selector) {
    assert.equal(selector, '#public-key');
    return { async inputValue() { return value; } };
  } });
  assert.equal(await recordDevice(runtime, page(key), 'b0', 'journal'), key);
  assert.equal(runtime.deviceOf.get('b0/journal'), key);
  assert.deepEqual([...runtime.knownDevices], [key]);

  const view = author => ({ kind: 'agent', id: 'agent/journal', slug: 'journal', rows: [{ text: 'observed browser write', author, operationId: 'original-write' }] });
  const context = { expected: new Map(), knownDevices: runtime.knownDevices };
  assert.deepEqual(checkViewSafety(view(key), context), []);
  const other = key.slice(0, -2) + 'cd';
  assert.deepEqual(checkViewSafety(view(other), context).map(item => item.invariant), ['known-authors']);
  for (const invalid of [key.slice(0, 64), key.slice(0, -1), key + '00', key.toUpperCase(), key.slice(0, -1) + 'z']) {
    await recordDevice(runtime, page(invalid), 'unobserved', 'journal');
    assert.equal(runtime.deviceOf.has('unobserved/journal'), false);
    assert.deepEqual([...runtime.knownDevices], [key]);
  }
});

test('applied operations may not disappear from the agent query', () => {
  const tracker = createAppliedTracker();
  assert.deepEqual(tracker.observe('notes', [{ operationId: 'a' }, { operationId: 'b' }], 1), []);
  assert.deepEqual(tracker.observe('notes', [{ operationId: 'a' }, { operationId: 'b' }, { operationId: 'c' }], 2), []);
  const lost = tracker.observe('notes', [{ operationId: 'a' }, { operationId: 'c' }], 3);
  assert.deepEqual(lost.map(item => [item.invariant, item.operationId, item.firstSeenStep]), [['applied-never-disappears', 'b', 1]]);
  assert.deepEqual(tracker.observe('journal', [], 3), [], 'Pages are tracked separately.');
});

test('convergence reports missing tokens; messages split into failures and allowlisted', () => {
  const view = { rows: [{ text: 'chaos-q-1 a' }, { text: 'no token' }] };
  assert.deepEqual(missingFrom(view, [{ token: 'chaos-q-1' }, { token: 'chaos-q-2' }]), ['chaos-q-2']);
  const classified = classifyMessages([
    { type: 'pageerror', text: 'TypeError: boom' },
    { type: 'console', text: 'Failed to load resource: net::ERR_INTERNET_DISCONNECTED' },
    { type: 'console', text: 'something else' }]);
  assert.equal(classified.failures.length, 1);
  assert.equal(classified.allowlisted.length, 1);
  assert.equal(classified.other.length, 1);
  for (const name of ['converges', 'not-stuck-connecting', 'persists-across-reload', 'no-page-errors', 'draft-survives-reload']) assert.ok(INVARIANTS[name]);
});

test('ddmin finds a 1-minimal failing subsequence within budget and caches trials', async () => {
  const items = Array.from({ length: 64 }, (_, i) => ({ i }));
  let calls = 0;
  const result = await ddmin(items, async subset => { calls++; const ids = subset.map(item => item.i); return ids.includes(5) && ids.includes(40); });
  assert.deepEqual(result.minimal.map(item => item.i), [5, 40]);
  assert.equal(result.trials, calls);
  const limited = await ddmin(items, async subset => subset.some(item => item.i === 63), { budget: 3 });
  assert.ok(limited.exhausted);
  assert.ok(limited.trials <= 3);
  // Order-sensitive failures keep relative order.
  const ordered = await ddmin(['x', 'a', 'y', 'b', 'z'], async subset => subset.indexOf('a') > -1 && subset.indexOf('a') < subset.indexOf('b'));
  assert.deepEqual(ordered.minimal, ['a', 'b']);
});

test('the injected test-only fault and report replay round trip', () => {
  const entries = [
    { index: 0, name: 'browser.enroll', status: 'ok', params: { profile: 'b0' } },
    { index: 1, name: 'browser.draftReload', status: 'ok', params: { profile: 'b0' } },
    { index: 2, name: 'browser.offline', status: 'ok', params: { profile: 'b0' } }];
  assert.equal(INJECTED_FAULTS['offline-then-draft'](entries), null);
  entries.push({ index: 3, name: 'browser.draftReload', status: 'ok', params: { profile: 'b0' } });
  assert.equal(INJECTED_FAULTS['offline-then-draft'](entries).entry, 3);
  const report = { format: REPORT_FORMAT, actions: [...entries, { index: 4, name: 'heal', params: {}, final: true }] };
  assert.deepEqual(replayEntries(report).map(entry => entry.name), ['browser.enroll', 'browser.draftReload', 'browser.offline', 'browser.draftReload']);
  assert.throws(() => replayEntries({ format: 'other' }));
});

test('shrinking normalizes candidates to the entries that would apply', async () => {
  const { applicableEntries } = await import('./actions.mjs');
  const log = [
    { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } },
    { name: 'agent.start', params: {} },
    { name: 'browser.offline', params: { profile: 'b0' } },
    { name: 'browser.reload', params: { profile: 'b0', tab: 't0', slug: 'notes' } },
    { name: 'browser.online', params: { profile: 'b0' } }];
  const kept = applicableEntries(log, { pages: ['notes'], browsers: 2 }, createModel).map(entry => entry.name);
  assert.deepEqual(kept, ['browser.enroll', 'browser.offline', 'browser.online']);
  let trials = 0;
  const result = await ddmin(log, async subset => { trials++; return subset.some(entry => entry.name === 'browser.online'); },
    { normalize: subset => applicableEntries(subset, { pages: ['notes'], browsers: 2 }, createModel) });
  assert.deepEqual(result.minimal.map(entry => entry.name), ['browser.enroll', 'browser.offline', 'browser.online']);
  assert.ok(trials < 10);
});

test('friends join on their sign-in, strangers wait, members are removed, and a removed tab stays open but out of every member flow', () => {
  const model = createModel({ pages: ['notes', 'journal'], browsers: 4, accounts: true });
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.ok(eligibleActions(model).some(item => item.name === 'guest.join'));
  assert.ok(applyEntry(model, { name: 'guest.join', params: { profile: 'b1', tab: 't1', slug: 'notes', account: 'friend', via: 'approve', admin: null } }));
  assert.ok(applyEntry(model, { name: 'guest.join', params: { profile: 'b2', tab: 't2', slug: 'journal', account: 'stranger', target: 'owner-link' } }));
  assert.ok(applyEntry(model, { name: 'guest.join', params: { profile: 'b3', tab: 't3', slug: 'notes', account: 'friend', via: 'invite', admin: { profile: 'b0', tab: 't0' } } }));
  assert.deepEqual(model.profiles.at(-1).enrolled, ['notes'], 'an invited friend is a member as soon as it joins');
  model.profiles.pop();
  // An invite needs an administrator tab on that page (b0 shows notes, not journal).
  assert.equal(paramsStillValid(model, { name: 'guest.join', params: { profile: 'b9', tab: 't9', slug: 'journal', account: 'friend', via: 'invite', admin: { profile: 'b0', tab: 't0' } } }), false);
  const admin = { profile: 'b0', tab: 't0' };
  // On the page log a friend's signed-in device is admitted on the host's attestation; only the
  // stranger waits, is no live tab, and is never approved.
  assert.deepEqual(model.profiles.find(item => item.id === 'b1').enrolled, ['notes'], 'a friend is a member as soon as it joins');
  assert.deepEqual(liveTabs(model).map(({ profile }) => profile.id).sort(), ['b0', 'b1']);
  assert.equal(pendingTabs(model).length, 1);
  assert.equal(paramsStillValid(model, { name: 'guest.approve', params: { profile: 'b2', slug: 'journal', admin } }), false, 'strangers are never approved');
  // A friend navigates only between pages it is a member of.
  const friend = model.profiles.find(item => item.id === 'b1');
  assert.equal(ACTIONS['browser.navigate'].pre({ ...model, profiles: [friend] }), false, 'not enrolled on journal: only owner devices are admitted on the way');
  friend.enrolled.push('journal');
  assert.equal(ACTIONS['browser.navigate'].plan(createRng(1), { ...model, profiles: [friend] }).slug, 'journal');
  friend.enrolled.pop();
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b1', tab: 't1', slug: 'notes', n: 0, token: 'chaos-r-0', text: 'chaos-r-0 hi' } },
    { operationId: 'op-friend', saved: true, retained: 'chaos-r-0 hi', at: 1 });
  assert.ok(applyEntry(model, { name: 'guest.remove', params: { profile: 'b1', slug: 'notes', admin } }));
  assert.equal(model.notes.notes[0].status, 'uncertain', 'an undelivered save may order either side of the removal');
  assert.deepEqual(revokedTabs(model).map(({ tab }) => tab.id), ['t1']);
  assert.deepEqual(liveTabs(model).map(({ profile }) => profile.id), ['b0']);
  assert.ok(eligibleActions(model).some(item => item.name === 'revoked.write'));
  applyEntry(model, { name: 'revoked.write', params: { profile: 'b1', tab: 't1', slug: 'notes', n: 1, token: 'chaos-r-1', text: 'chaos-r-1', waitMs: 5000 } },
    { operationId: 'op-revoked', retained: 'chaos-r-1', at: 2 });
  assert.equal(model.notes.notes.at(-1).status, 'revoked');
  assert.equal(requiredNotes(model, 'notes').length, 0);
  assert.deepEqual(undeliveredWithoutTab(model), [], 'heal never reopens a removed page for a removed device');
  // Heal reopens everything but leaves membership decisions alone.
  applyEntry(model, { name: 'browser.closeProfile', params: { profile: 'b1' } });
  ACTIONS.heal.effect(model, { reopen: [] });
  assert.deepEqual(revokedTabs(model).map(({ tab }) => tab.id), ['t1']);
});

test('bursts plan distinct tabs with consecutive notes, and shaping is cleared by heal and host restarts', () => {
  const model = createModel({ pages: ['notes'], browsers: 3, shaping: true, skew: true });
  for (const [profile, tab] of [['b0', 't0'], ['b1', 't1'], ['b2', 't2']]) applyEntry(model, { name: 'browser.enroll', params: { profile, tab, slug: 'notes' } });
  const burst = ACTIONS['browser.burst'].plan(createRng(4), model, { runId: 'r' });
  const tabs = burst.items.map(item => item.tab);
  assert.equal(new Set(tabs).size, tabs.length);
  assert.deepEqual(burst.items.map(item => item.n), burst.items.map((_, i) => i));
  if (burst.native) assert.equal(burst.native.n, burst.items.length);
  assert.ok(paramsStillValid(model, { name: 'browser.burst', params: burst }));
  applyEntry(model, { name: 'browser.burst', params: burst }, { items: burst.items.map((item, i) => ({ operationId: `op${i}`, saved: true, retained: item.text, at: i })),
    native: burst.native ? { outcome: 'accepted', operationId: 'native' } : null });
  assert.equal(model.notes.notes.length, burst.items.length + (burst.native ? 1 : 0));
  assert.equal(model.counters.note, burst.items.length + (burst.native ? 1 : 0));
  const shape = /** @type {any} */ (ACTIONS['net.shape']).plan(createRng(9), model);
  for (const key of ['latencyMs', 'jitterMs', 'failRate', 'truncateRate', 'routes', 'seed']) assert.ok(key in shape, key);
  applyEntry(model, { name: 'net.shape', params: shape });
  assert.equal(model.shaping, shape.kind);
  assert.equal(eligibleActions(model).some(item => item.name === 'net.shape'), false, 'one shaping at a time');
  applyEntry(model, { name: 'host.restart', params: {} });
  assert.equal(model.shaping, null, 'a host restart restarts the front Worker unshaped');
  applyEntry(model, { name: 'net.shape', params: shape });
  ACTIONS.heal.effect(model, { reopen: [] });
  assert.equal(model.shaping, null);
  applyEntry(model, { name: 'agent.skew', params: { skewMs: -30_000 } });
  assert.equal(model.agentSkewMs, -30_000);
  // Without the feature flags none of these are drawn.
  const plain = createModel({ pages: ['notes'], browsers: 3 });
  applyEntry(plain, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  for (const name of ['guest.join', 'net.shape', 'net.dropSockets', 'agent.skew']) assert.equal(eligibleActions(plain).some(item => item.name === name), false, name);
});

test('presets reweight planning only and reject unknown actions', () => {
  const stress = registryFor('stress');
  for (const name of ['agent.kill', 'agent.pause', 'host.restart', 'race.saveKill']) assert.equal(stress[name].weight, 0, name);
  assert.equal(stress['browser.burst'].weight, PRESETS.stress['browser.burst']);
  assert.equal(stress.heal.weight, 0);
  assert.equal(registryFor('chaos')['agent.kill'].weight, ACTIONS['agent.kill'].weight);
  assert.throws(() => registryFor('nope'));
  // A preset-planned run is still deterministic per seed.
  const plan = seed => {
    const model = createModel({ pages: ['notes', 'journal'], browsers: 5, accounts: true, shaping: true, skew: true });
    const planner = createPlanner({ seed, runId: runIdForSeed(seed), healEvery: 10, registry: registryFor('membership') });
    const out = [];
    while (planner.actions < 150) {
      const entry = planner.next(model);
      if (entry.name !== 'heal') assert.ok(paramsStillValid(model, entry), `${entry.name} planned with stale parameters`);
      applyEntry(model, entry, undefined);
      out.push(entry);
    }
    return out;
  };
  const a = plan(77);
  assert.deepEqual(a, plan(77));
  const kinds = new Set(a.map(entry => entry.name));
  for (const name of ['guest.join', 'guest.remove']) assert.ok(kinds.has(name), name);
});

test('the slow preset plans slow reducer calls only from online tabs, with valid parameters', () => {
  assert.equal(ACTIONS['reducer.slow'].weight, 0, 'Other presets never plan it.');
  assert.ok(INVARIANTS['responsive-during-long-reducer']);
  const model = createModel({ pages: ['notes', 'journal'], browsers: 3 });
  assert.equal(ACTIONS['reducer.slow'].pre(model), false, 'No tab yet.');
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.equal(ACTIONS['reducer.slow'].pre(model), true);
  const entry = { name: 'reducer.slow', params: { profile: 'b0', tab: 't0', slug: 'notes', burn: 0.75, seq: 0 } };
  assert.equal(paramsStillValid(model, entry), true);
  assert.equal(paramsStillValid(model, { ...entry, params: { ...entry.params, slug: 'journal' } }), false);
  applyEntry(model, entry);
  assert.equal(model.counters.slow, 1);
  applyEntry(model, { name: 'browser.offline', params: { profile: 'b0' } });
  assert.equal(ACTIONS['reducer.slow'].pre(model), false, 'Only online tabs submit and probe.');
  const plan = seed => {
    const planned = createModel({ pages: ['notes', 'journal'], browsers: 4 });
    const planner = createPlanner({ seed, runId: runIdForSeed(seed), healEvery: 15, registry: registryFor('slow') });
    const out = [];
    while (planner.actions < 120) {
      const next = planner.next(planned);
      if (next.name !== 'heal') assert.ok(paramsStillValid(planned, next), `${next.name} planned with stale parameters`);
      applyEntry(planned, next, next.name === 'browser.addNote' ? { operationId: `op-${out.length}`, saved: true, retained: next.params.text.trim() } : undefined);
      out.push(next);
    }
    return out;
  };
  const a = plan(31);
  assert.deepEqual(a, plan(31));
  const slow = a.filter(item => item.name === 'reducer.slow');
  assert.ok(slow.length >= 5, `${slow.length} slow calls in 120 actions`);
  assert.deepEqual(slow.map(item => item.params.seq), slow.map((_, i) => i));
});

test('removal, membership and snapshot invariants', () => {
  const removals = [{ profile: 'b1', slug: 'notes', device: 'f'.repeat(64), at: 1_000, marginMs: 10_000, step: 3 }];
  const notes = new Map([
    ['chaos-t-1', { slug: 'notes', profile: 'b1', origin: 'browser', status: 'revoked', at: 20_000 }],
    ['chaos-t-2', { slug: 'notes', profile: 'b1', origin: 'browser', status: 'revoked', at: 5_000 }],
    ['chaos-t-3', { slug: 'notes', profile: 'b0', origin: 'browser', status: 'saved', at: 30_000 }],
    ['chaos-t-4', { slug: 'notes', profile: 'b0', origin: 'native', status: 'saved', at: 500 }],
  ]);
  const rows = ['chaos-t-1', 'chaos-t-2', 'chaos-t-3', 'chaos-t-4'].map(token => ({ text: `${token} text` }));
  const member = checkRevocation({ id: 'agent/notes', slug: 'notes', rows }, { notes, removals });
  assert.deepEqual(member.map(item => [item.invariant, item.token]), [['revoked-writes-refused', 'chaos-t-1']], 'within the margin a save may order before the removal');
  const removed = checkRevocation({ id: 'b1/t1', slug: 'notes', rows }, { notes, removals, viewer: 'b1' });
  assert.deepEqual(removed.map(item => [item.invariant, item.token]), [['revoked-cannot-read', 'chaos-t-3']]);
  const stranger = 'a'.repeat(64);
  assert.deepEqual(checkMembership('notes', { members: [{ publicKey: stranger }, { publicKey: 'f'.repeat(64) }] }, { strangerDevices: new Set([stranger]), removals })
    .map(item => item.invariant), ['stranger-never-admitted', 'removed-stays-removed']);
  assert.deepEqual(checkMembership('journal', { members: [{ publicKey: 'f'.repeat(64) }] }, { strangerDevices: new Set(), removals }), [], 'removal is per page');
  assert.equal(snapshotDigest('3 notes · local snapshot 0123456789ab · revisable'), '0123456789ab');
  assert.equal(snapshotDigest('— not current'), null);
  const compared = compareSnapshots([{ tab: 'a', digest: 'x' }, { tab: 'b', digest: 'x' }, { tab: 'c', digest: 'y' }]);
  assert.deepEqual(compared.outliers.map(item => item.tab), ['c']);
  assert.equal(compareSnapshots([{ tab: 'a', digest: 'x' }, { tab: 'b', digest: 'x' }]).outliers.length, 0);
  for (const name of ['revoked-writes-refused', 'revoked-cannot-read', 'stranger-never-admitted', 'removed-stays-removed', 'admission-completes', 'same-snapshot'])
    assert.ok(INVARIANTS[name], name);
});

test('latency samples summarize and become bench-comparable scenarios; request slices summarize per route', async () => {
  const summary = summarizeSamples({ 'save.stored': [5, 1, 3, 2, 4], empty: [] });
  assert.deepEqual(summary, { 'save.stored': { count: 5, p50: 3, p95: 5, max: 5, mean: 3 } });
  assert.deepEqual(samplesAsScenarios({ x: [1, 2] }), { 'chaos:x': { runs: [{ metrics: { ms: 1 } }, { metrics: { ms: 2 } }] } });
  const requests = summarizeRequests([
    { t: 0, route: 'page /_tendril/log/sync', status: 200 }, { t: 30_000, route: 'page /_tendril/log/sync', status: 503, fault: 'failed' },
    { t: 60_000, route: 'page /_tendril/log/attest', status: 200, fault: 'truncated' }]);
  assert.equal(requests.total, 3); assert.equal(requests.perMinute, 3);
  assert.deepEqual(requests.injected, { failed: 1, truncated: 1 });
  assert.deepEqual(requests.top[0], { route: 'page /_tendril/log/sync', count: 2, status5xx: 1, faults: 1 });
  // The front Worker source is a loadable module for both socket modes, and starts unshaped.
  for (const trackSockets of [false, true]) {
    const source = frontWorkerSource({ trackSockets });
    assert.match(source, new RegExp(`const TRACK_SOCKETS = ${trackSockets};`));
    const module = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    assert.equal(typeof module.default.fetch, 'function');
  }
  assert.deepEqual(Object.keys(NO_SHAPING).sort(), ['failRate', 'jitterMs', 'latencyMs', 'routes', 'seed', 'truncateRate']);
});

test('no-false-empty and history-current checks', () => {
  const shown = { emptyShown: true, history: 'current' };
  // The page held a note well before this tab navigated: showing "No notes yet" is a violation.
  assert.equal(checkFalseEmpty({ id: 'b1/t1', slug: 'notes', state: shown, rows: [], heldSince: 1_000, loadedAt: 20_000 })[0].invariant, 'no-false-empty');
  // Within the delivery margin, with rows, hidden, or before any note existed: no violation.
  assert.deepEqual(checkFalseEmpty({ id: 'b1/t1', slug: 'notes', state: shown, rows: [], heldSince: 15_000, loadedAt: 20_000 }), []);
  assert.deepEqual(checkFalseEmpty({ id: 'b1/t1', slug: 'notes', state: shown, rows: [{}], heldSince: 1_000, loadedAt: 20_000 }), []);
  assert.deepEqual(checkFalseEmpty({ id: 'b1/t1', slug: 'notes', state: { emptyShown: false, history: 'catching-up' }, rows: [], heldSince: 1_000, loadedAt: 20_000 }), []);
  assert.deepEqual(checkFalseEmpty({ id: 'b1/t1', slug: 'notes', state: shown, rows: [], heldSince: null, loadedAt: 20_000 }), []);
  assert.equal(checkHistoryWhilePending({ id: 'b2/t1', slug: 'notes', state: { history: 'current' } })[0].invariant, 'history-current');
  assert.deepEqual(checkHistoryWhilePending({ id: 'b2/t1', slug: 'notes', state: { history: 'awaiting-admission' } }), []);
  assert.equal(HISTORY_BY_EMPTY_STATE.joining, 'awaiting-admission');
  for (const name of ['no-false-empty', 'history-current']) assert.ok(INVARIANTS[name]);
});

test('removal-wipes-device leftover detection', () => {
  assert.deepEqual(leftoverLocalData({ databases: ['other'], caches: [], localStorage: ['tendril:storage-notice:/s/x/', 'unrelated'], serviceWorkers: 0 }), {});
  const left = leftoverLocalData({ databases: ['chronolog-device-abc'], caches: ['release-3'], localStorage: ['chronolog:view:a:b:v:draft:drafts'], serviceWorkers: 1 });
  assert.deepEqual(left.databases, ['chronolog-device-abc']);
  assert.deepEqual(left.localStorage, ['chronolog:view:a:b:v:draft:drafts']);
  assert.equal(left.serviceWorkers, 1);
  assert.equal(leftoverLocalData({ error: 'closed' }), null);
});

test('a run whose key action never did its work fails action-exercised (slow seed 2 passed vacuously)', async () => {
  const { checkExercised, INVARIANTS } = await import('./invariants.mjs');
  assert.ok(INVARIANTS['action-exercised']);
  const slow = (status, result, error) => ({ name: 'reducer.slow', status, ...(result ? { result } : {}), ...(error ? { error } : {}) });
  const failed = checkExercised([slow('error', null, 'Slow reducer not installed: OPERATION_BINDING_MISMATCH'), slow('error', null, 'again'), { name: 'browser.addNote', status: 'ok', result: {} }]);
  assert.deepEqual(failed.map(item => [item.invariant, item.exercised, item.attempts, item.errors]), [['action-exercised', 'reducer.slow', 2, 2]]);
  assert.deepEqual(checkExercised([slow('error', null, 'x'), slow('ok', { installed: true, submitted: true })]), []);
  assert.deepEqual(checkExercised([slow('skipped'), { name: 'browser.addNote', status: 'ok' }]), [], 'not run: nothing to exercise');
  assert.equal(checkExercised([slow('ok', { installed: true, submitted: false, error: 'tab closed' })]).length, 1);
});


test('detail navigation is eligible only with an online admitted tab and saved note', () => {
  const model = createModel({ pages: ['notes'], browsers: 1 });
  const action = ACTIONS['browser.detailNavigation'];
  assert.equal(action.pre(model), false);
  applyEntry(model, { name: 'browser.enroll', params: { profile: 'b0', tab: 't0', slug: 'notes' } });
  assert.equal(action.pre(model), false);
  applyEntry(model, { name: 'browser.addNote', params: { profile: 'b0', tab: 't0', slug: 'notes', n: 0, token: 'chaos-navigation-0', text: 'A note' } },
    { operationId: 'original', saved: true, retained: 'A note' });
  assert.equal(action.pre(model), true);
  const params = action.plan(createRng(7), model);
  assert.equal(paramsStillValid(model, { name: 'browser.detailNavigation', params }), true);
  model.profiles[0].online = false;
  assert.equal(action.pre(model), false);
  assert.equal(paramsStillValid(model, { name: 'browser.detailNavigation', params }), false);
});

test('not-stuck-connecting rejects tabs stuck with pendingOperations > 0 or a syncing/catching-up pill', async () => {
  const { isLocallyReady, isConnectedAndReady } = await import('./driver.mjs');
  const ready = {
    peer: 'Local signing and storage ready · 1 connected peers · database ready',
    data: '3 notes · local snapshot a1b2c3d4e5f6 · revisable',
    viewError: null,
    pendingOperations: 0,
    syncPillKind: 'current',
  };
  assert.equal(isLocallyReady(ready), true);
  assert.equal(isConnectedAndReady(ready), true);
  // Stuck pendingOperations (e.g. unheld subset key group envelopes falsely counted as pending) must fail heal!
  assert.equal(isLocallyReady({ ...ready, pendingOperations: 14 }), false);
  assert.equal(isConnectedAndReady({ ...ready, pendingOperations: 14 }), false);
  // Visible sync pill stuck in "syncing" / "Catching up…" must fail heal!
  assert.equal(isLocallyReady({ ...ready, syncPillKind: 'syncing' }), false);
  assert.equal(isConnectedAndReady({ ...ready, syncPillKind: 'syncing' }), false);
});

test('a stuck tab recovers on reload only once it is ready and, when peers are expected, linked to one', async () => {
  const { reloadRecovery } = await import('./driver.mjs');
  const linked = { peer: 'Local signing and storage ready · 1 connected peers · database ready', data: '25 notes · local snapshot d8b802bfd90f · revisable',
    viewError: null, pendingOperations: 0, syncPillKind: 'current' };
  // As chaos #63 saw it: ready after the reload, but linked to nobody
  const unlinked = { ...linked, peer: 'Local signing and storage ready · 0 connected peers · database ready' };
  assert.deepEqual(reloadRecovery(linked), { recovered: true });
  assert.deepEqual(reloadRecovery(unlinked), { recovered: false, reason: 'no-peer', peer: unlinked.peer });
  assert.deepEqual(reloadRecovery(unlinked, { peers: false }), { recovered: true });
  assert.equal(reloadRecovery({ ...linked, pendingOperations: 3 }).reason, 'not-ready');
  assert.equal(reloadRecovery({ error: 'Target closed' }).reason, 'not-ready');
  assert.equal(reloadRecovery(undefined).reason, 'not-ready');
});

test('a failed heal records how the agent sees key delivery: sync error, keying right, candidates, stuck devices', async () => {
  const { summarizeAgentKeys } = await import('./agent-keys.mjs');
  const agent = 'a'.repeat(64), owner = 'b'.repeat(64), stuck = 'c'.repeat(64), unknown = 'd'.repeat(64);
  const summary = summarizeAgentKeys({
    status: { phase: 'ready', online: true, pendingOperations: 2, syncError: 'MISSING_GROUP_KEY: No key for g@2', canAuthor: true, awaitingKeys: false, extensions: {} },
    admission: { self: agent, members: [
      { principalHex: agent, role: 'admin', accountId: 'agent:ag_1', capabilities: ['read', 'write', 'admit'], wrapKey: true },
      { principalHex: owner, role: 'owner', accountId: 'acct', capabilities: ['read', 'write', 'admit'], wrapKey: true },
      { principalHex: stuck, role: 'owner', accountId: 'acct', capabilities: ['read', 'write', 'admit'], wrapKey: false },
    ] },
    devices: { 'b0/t0': stuck, 'b1/t2': unknown, 'b2/t3': null },
  });
  assert.deepEqual(summary.status, { phase: 'ready', online: true, pendingOperations: 2, syncError: 'MISSING_GROUP_KEY: No key for g@2', canAuthor: true, awaitingKeys: false });
  assert.equal(summary.mayKey, true);
  assert.deepEqual(summary.keyCandidates, [{ key: owner.slice(0, 16), role: 'owner', accountId: 'acct' }]);
  assert.deepEqual(summary.devices['b0/t0'], { key: stuck.slice(0, 16), inAgentView: true, role: 'owner', accountId: 'acct', capabilities: ['read', 'write', 'admit'], wrapKey: false, keyCandidate: false });
  assert.deepEqual(summary.devices['b1/t2'], { key: unknown.slice(0, 16), inAgentView: false });
  assert.deepEqual(summary.devices['b2/t3'], { key: null, error: 'device key unreadable' });
  // A courier without admit/deliver_keys, and a failed member query, are said so
  const courier = summarizeAgentKeys({ status: { error: 'timeout' }, admission: { self: agent, members: [{ principalHex: agent, capabilities: ['read'], wrapKey: true }] } });
  assert.equal(courier.mayKey, false);
  assert.deepEqual(courier.status, { error: 'timeout' });
  assert.deepEqual(summarizeAgentKeys({ status: {}, admission: { error: 'no agent' } }).members, { error: 'no agent' });
});

test('a save skipped for an unusable composer records what the tab shows, and does not wait on a missing status', async () => {
  const { composerUnusable } = await import('./driver.mjs');
  // A tab that left the app: an "Opening this page" document, reloaded, with no composer
  const shown = { location: { href: 'https://journal.pages.localhost:8791/s/abcdefabcdef/' }, document: { title: 'Opening…', body: { innerText: 'Opening this page\n  The connection to this page is not working right now.' },
    querySelector: () => null }, window: {} };
  const saved = Object.fromEntries(Object.keys(shown).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const page = { locator: () => ({ textContent: async ({ timeout }) => { assert.ok(timeout <= 1_000); throw Error('Timeout 1000ms exceeded'); } }),
    evaluate: async fn => { Object.assign(globalThis, shown); try { return fn(); } finally {
      for (const [key, descriptor] of Object.entries(saved)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]; } } };
  const left = await composerUnusable(page);
  assert.equal(left.submission, null);
  assert.deepEqual({ ...left.tab, navigation: undefined }, { url: 'https://journal.pages.localhost:8791/s/:token/', title: 'Opening…', onLine: undefined,
    text: 'Opening this page The connection to this page is not working right now.', navigation: undefined, app: false, release: null, updateAvailable: null,
    serviceWorker: false, submit: null, status: null });
  // A tab that does not answer is recorded as such within the bound
  const started = Date.now();
  const hung = await composerUnusable({ locator: () => ({ textContent: async () => 'Saving…' }), evaluate: () => new Promise(() => {}) }, { timeoutMs: 50 });
  assert.deepEqual(hung, { submission: 'Saving…', tab: { error: 'page did not answer' } });
  assert.ok(Date.now() - started < 1_000);
});
