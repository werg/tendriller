// Where a shared window goes when it arrives (docs/tutorial/templates/desktop/stage-arrivals.mjs):
// a window this person opens, or a link they follow, takes the stage; someone else's takes a free
// place, or one held by a window this person is not using, and otherwise waits in the taskbar
// with a notice. The same on a phone, with one place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RECENT_FOCUS_MS, RECENT_INPUT_MS, arrivalNotice, arrivalPlace, windowInUse } from '../../docs/tutorial/templates/desktop/stage-arrivals.mjs';

const now = 1_000_000;
// On stage: the game this person plays in (focused) and a notes window they left a while ago
const using = new Set(['game']);
const inUse = id => using.has(id);

test('a window this person opens, or a link they follow, takes the stage', () => {
  assert.deepEqual(arrivalPlace({ id: 'mine', own: true, stage: ['game', 'notes'], focused: 'game', inUse: () => true }),
    { stage: true, replaces: 'notes' }, 'own open: beside the focused window, as before');
  assert.deepEqual(arrivalPlace({ id: 'linked', followed: true, stage: ['game', 'notes'], focused: 'game', inUse: () => true }),
    { stage: true, replaces: 'notes' }, 'a followed link');
  assert.deepEqual(arrivalPlace({ id: 'mine', own: true, stage: ['game'], places: 1, focused: 'game', inUse }),
    { stage: true, replaces: 'game' }, 'on a phone it takes the one place');
});

test('someone else\'s window waits in the taskbar while this person uses the stage, never displacing a window in use', () => {
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['notes'], places: 1, focused: 'notes', inUse: () => false }), { stage: false, notice: true },
    'the focused window is never displaced');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game', 'life'], focused: 'life', inUse }), { stage: false, notice: true },
    'someone else\'s take-over while you play: taskbar and a notice');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game', 'notes'], focused: 'game', inUse: () => true }), { stage: false, notice: true },
    'both windows in use');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game'], places: 1, focused: 'game', inUse }), { stage: false, notice: true },
    'a phone\'s one place is the focused window');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game', 'notes'], focused: 'game', inUse }), { stage: true, replaces: 'notes' },
    'a window this person is not using makes room');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game', 'terminal'], focused: 'game', inUse, mine: id => id === 'terminal' }), { stage: false, notice: true },
    'their own terminal stays, also right after a reload, when nothing counts as used yet');
  assert.equal(arrivalNotice('Ada', 'Doom Clone'), 'Ada opened Doom Clone');
  assert.equal(arrivalNotice('someone', 'Chess'), 'Someone opened Chess', 'a sentence starts with a capital');
  assert.equal(arrivalNotice('Ada', 'Doom Clone · fork', 3), 'Ada opened Doom Clone · fork and 2 more', 'several at once: one notice');
});

test('someone else\'s window takes a free place', () => {
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game'], focused: 'game', inUse: () => true }), { stage: true, replaces: null });
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: [], places: 1 }), { stage: true, replaces: null }, 'an empty phone stage');
  assert.deepEqual(arrivalPlace({ id: 'copy', stage: ['game', 'game'], focused: 'game', inUse: () => true }), { stage: true, replaces: null },
    'a window counts once');
});

test('windows already in the room when this person is admitted are not news: free places, then the taskbar without a notice', () => {
  assert.deepEqual(arrivalPlace({ id: 'match', caughtUp: true, stage: ['notes'], focused: 'notes' }), { stage: true, replaces: null },
    'a free place, as on a cold load');
  assert.deepEqual(arrivalPlace({ id: 'match', caughtUp: true, stage: [], places: 1 }), { stage: true, replaces: null }, 'an empty phone stage');
  assert.deepEqual(arrivalPlace({ id: 'match', caughtUp: true, stage: ['notes', 'old'], focused: 'notes', inUse: () => false }),
    { stage: false, notice: false }, 'catching up: no notice and no place taken from another window');
  assert.deepEqual(arrivalPlace({ id: 'later', stage: ['notes', 'match'], focused: 'notes', inUse: id => id === 'match' }),
    { stage: false, notice: true }, 'a window opened after admission is news');
});

test('a window is in use while this person plays in it, or focused it in the last 2 minutes, or typed into it in the last 30 s', () => {
  assert.equal(windowInUse({ now }), false, 'never touched');
  assert.equal(windowInUse({ now, playing: true }), true, 'holding a place in its game');
  assert.equal(windowInUse({ now, focusedAt: now - RECENT_FOCUS_MS + 1 }), true, 'focused just under 2 minutes ago');
  assert.equal(windowInUse({ now, focusedAt: now - RECENT_FOCUS_MS }), false, 'focused 2 minutes ago');
  assert.equal(windowInUse({ now, inputAt: now - RECENT_INPUT_MS + 1 }), true, 'typed into just under 30 s ago');
  assert.equal(windowInUse({ now, inputAt: now - RECENT_INPUT_MS }), false, 'typed into 30 s ago');
  assert.equal(RECENT_FOCUS_MS, 120_000);
  assert.equal(RECENT_INPUT_MS, 30_000);
});
