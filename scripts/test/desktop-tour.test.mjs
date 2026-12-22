// The Desktop tour's registry (templates/desktop/tour.mjs): other parts of the Desktop register
// their steps by id, the tour offers those available now in order, and a step finishes on a real
// change of the page's state (`waitForState`), never on a timer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { present } from './helpers/present.mjs';
import { registerTourStep, tourSteps, waitForState } from '../../docs/tutorial/templates/desktop/tour.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('../../docs/tutorial/templates/desktop/tour.mjs').TourContext} TourContext */
// A partial page: listing steps reads only which apps are here and the state.
const contextOf = standIn => /** @type {TourContext} */ (fake(standIn));
const ctx = (apps = ['life', 'notebook', 'fifteen'], canWrite = true) => contextOf({ has: id => apps.includes(id), state: () => ({ canWrite }) });

test('the built-in steps come in order and only when their app is here and the visitor can write', () => {
  assert.deepEqual(tourSteps(ctx()).map(step => step.id), ['invite', 'shell', 'life', 'notebook', 'rewind']);
  assert.deepEqual(tourSteps(ctx([], false)).map(step => step.id), ['invite'], 'a reader without apps is only invited');
});

test('a step registered by another part replaces one of the same id, is ordered by `order`, and unregisters', () => {
  const offRewind = registerTourStep({ id: 'rewind', order: 50, title: 'Delete a file, then rewind', available: () => true, run: () => {} });
  const offVerify = registerTourStep({ id: 'ux2.verify', order: 45, title: 'Check a step yourself', act: { label: 'Check it', run: () => {} } });
  const offBroken = registerTourStep({ id: 'broken', order: 1, title: 'Throws', available: () => { throw Error('no'); } });
  assert.deepEqual(tourSteps(ctx([])).map(step => step.id), ['invite', 'shell', 'ux2.verify', 'rewind'],
    'the replacing rewind step needs no Fifteen; a step whose check throws is left out');
  assert.equal(present(tourSteps(ctx([])).find(step => step.id === 'rewind')).title, 'Delete a file, then rewind');
  offVerify();
  offBroken();
  offRewind();
  assert.deepEqual(tourSteps(ctx([])).map(step => step.id), ['invite', 'shell'], 'unregistering removes the replacement, not a new built-in');
  for (const bad of [{}, { id: 'Bad Id', title: 'x' }, { id: 'x', title: '' }, { id: 'x', title: 'x', act: { label: 'go' } }, { id: 'x', title: 'x', order: Number.NaN }]) {
    assert.throws(() => registerTourStep(/** @type {any} any: deliberately invalid */ (bad)), TypeError, JSON.stringify(bad));
  }
});

test('waitForState resolves on the change that makes the test hold, and rejects when the tour moves on', async () => {
  let state = { people: /** @type {{ device: string }[]} */ ([]) };
  const subscribers = new Set();
  const subscribe = fn => { subscribers.add(fn); return () => subscribers.delete(fn); };
  const change = next => { state = next; for (const fn of [...subscribers]) fn(); };
  let joined = false;
  const waiting = waitForState(() => state, subscribe, s => s.people.length > 0, undefined).then(() => { joined = true; });
  change({ people: [] });
  await Promise.resolve();
  assert.equal(joined, false, 'nothing happened yet');
  change({ people: [{ device: 'b' }] });
  await waiting;
  assert.equal(joined, true);
  assert.equal(subscribers.size, 0, 'it stops listening once done');
  const skip = new AbortController();
  const skipped = waitForState(() => state, subscribe, () => false, skip.signal);
  skip.abort(Error('skipped'));
  await assert.rejects(skipped, /skipped/u);
});

test('the Freedoom step comes right after the invite for a writer with Freedoom, and finishes on a real input', async () => {
  const { simInputs } = await import('../../docs/tutorial/templates/desktop/games-tour.mjs');
  let state = { canWrite: true, windows: [{ appName: 'freedoom', sim: { start: 0, sealed: 2, open: [[2, []]] } }] };
  const subscribers = new Set();
  const game = contextOf({ has: id => ['freedoom', 'life'].includes(id), state: () => state, openScene: () => {},
    waitFor: (test, signal) => waitForState(() => state, fn => { subscribers.add(fn); return () => subscribers.delete(fn); }, test, signal) });
  assert.deepEqual(tourSteps(game).map(step => step.id), ['invite', 'freedoom', 'shell', 'life']);
  assert.equal(tourSteps(game)[1].title, 'Play a Doom clone');
  assert.deepEqual(tourSteps(contextOf({ ...game, state: () => ({ ...state, canWrite: false }) })).map(step => step.id), ['invite', 'life'],
    'a reader cannot take a seat, so it is not asked to play');
  assert.equal(simInputs(state.windows, 'freedoom'), 3);
  let done = false;
  const finished = /** @type {Promise<unknown>} */ (present(tourSteps(game)[1].done)(game, new AbortController().signal)).then(() => { done = true; });
  state = { ...state, windows: [{ appName: 'life', sim: { start: 0, sealed: 9, open: [] } }, ...state.windows] };
  for (const fn of [...subscribers]) fn();
  await Promise.resolve();
  assert.equal(done, false, 'input in another game does not count');
  state = { ...state, windows: [{ appName: 'freedoom', sim: { start: 0, sealed: 3, open: [[3, []]] } }] };
  for (const fn of [...subscribers]) fn();
  await finished;
  assert.equal(done, true);
});
