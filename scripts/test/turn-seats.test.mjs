// Seats in a turn-based window (turn-seats.mjs, embedded in the window manager's reducer): only
// a side's holder saves that side's moves; any seated player asks the engine or changes the game;
// a watcher saves nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { frameSeats, turnSeatRule } from '../../docs/tutorial/templates/desktop/turn-seats.mjs';

const ada = 'a1b2'.padEnd(64, '0'), bo = 'ee00'.padEnd(64, '1'), cy = 'c4f3'.padEnd(64, '2');
const window = seats => ({ kind: 'gui', appName: 'chess', seats, epoch: 1, points: [{ id: 'p0' }] });
const point = (...steps) => ({ action: { command: ['chess', 'x'.repeat(64), ...steps], summary: '' } });
const seated = window([{ author: ada, client: 't' }, { author: bo, client: 't' }]);

test('a side\'s holder saves its move; the other holder and a watcher cannot', () => {
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), ada), null, 'White moves White');
  assert.equal(turnSeatRule(seated, point('m:e7e5:b'), bo), null, 'Black moves Black');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), bo), 'wm:not_your_seat', 'Black may not move for White');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), cy), 'wm:not_your_seat', 'a watcher never moves a side');
  assert.equal(turnSeatRule(seated, point('m:e2e4'), ada), 'wm:not_your_seat', 'a move that names no side is refused');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w', 'm:e7e5:b'), ada), 'wm:not_your_seat', 'one save cannot move both sides');
  const half = window([{ author: ada, client: 't' }, null]);
  assert.equal(turnSeatRule(half, point('m:e7e5:b'), ada), 'wm:not_your_seat', 'a free side is moved only after someone sits there');
});

test('either holder asks the engine, changes the settings or starts a new game; a watcher does none', () => {
  for (const step of ['e:e2e4:20000:16', 's:black', 'n:20000', 'g:two-knights']) {
    assert.equal(turnSeatRule(seated, point(step), bo), null, step + ' by a seated player');
    assert.equal(turnSeatRule(seated, point(step), cy), 'wm:not_seated', step + ' by a watcher');
  }
  // A save that is no app step (undo, a restored moment) needs a seat too
  assert.equal(turnSeatRule(seated, { action: { summary: 'Undo' } }, ada), null);
  assert.equal(turnSeatRule(seated, { action: { summary: 'Undo' } }, cy), 'wm:not_seated', 'a watcher cannot rewind the game');
});

test('windows without turn seats are unchanged: a simulation, an app without seats, and the first save', () => {
  assert.equal(turnSeatRule({ ...seated, sim: {} }, point('m:e2e4:w'), cy), null);
  assert.equal(turnSeatRule({ kind: 'gui', points: [{ id: 'p0' }] }, point('m:e2e4'), cy), null);
  assert.equal(turnSeatRule({ ...seated, points: [] }, point('g:two-knights'), cy), null, 'the window\'s first save sets up the game');
});

test('an app hears its seats as names and whether each is its own, never a key', () => {
  const name = key => /^[0-9a-f]{64}$/u.test(key) ? 'Guest ' + key.slice(0, 4) : key.replace(/^acct:/u, '');
  const told = frameSeats([{ author: ada, who: 'acct:ada' }, null], ada, name);
  assert.deepEqual(told, [{ held: true, mine: true, by: 'Guest a1b2' }, { held: false, mine: false, by: null }]);
  assert.ok(!JSON.stringify(told).includes('acct:'), 'no account id reaches the app');
  assert.deepEqual(frameSeats([null, { author: bo }], ada, name), [{ held: false, mine: false, by: null }, { held: true, mine: false, by: 'Guest ee00' }]);
  assert.ok(!JSON.stringify(told).includes(ada), 'no key reaches the app');
  assert.equal(frameSeats(undefined, ada, name), null);
});
