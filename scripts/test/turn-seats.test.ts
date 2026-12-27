// Seats in a turn-based window (turn-seats.ts, embedded in the window manager's reducer): only
// a side's holder saves that side's moves; any seated player asks the engine or changes the game;
// a watcher saves nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { frameSeats, turnSeat, turnSeatActive, turnSeatFreed, turnSeatRule } from '../../docs/tutorial/templates/desktop/turn-seats.ts';
import type { Seat } from '../../docs/tutorial/templates/desktop/turn-seats.ts';

const ada = 'a1b2'.padEnd(64, '0'), bo = 'ee00'.padEnd(64, '1'), cy = 'c4f3'.padEnd(64, '2');
const windowOf = (seats: ((Seat & { client?: string }) | null)[]) => ({ kind: 'gui', appName: 'chess', seats, epoch: 1, points: [{ id: 'p0' }] });
const point = (...steps: string[]) => ({ action: { command: ['chess', 'x'.repeat(64), ...steps], summary: '' } });
const seated = windowOf([{ author: ada, client: 't' }, { author: bo, client: 't' }]);

test('a side\'s holder saves its move; the other holder and a watcher cannot', () => {
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), ada), null, 'White moves White');
  assert.equal(turnSeatRule(seated, point('m:e7e5:b'), bo), null, 'Black moves Black');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), bo), 'wm:not_your_seat', 'Black may not move for White');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w'), cy), 'wm:not_your_seat', 'a watcher never moves a side');
  assert.equal(turnSeatRule(seated, point('m:e2e4'), ada), 'wm:not_your_seat', 'a move that names no side is refused');
  assert.equal(turnSeatRule(seated, point('m:e2e4:w', 'm:e7e5:b'), ada), 'wm:not_your_seat', 'one save cannot move both sides');
  const half = windowOf([{ author: ada, client: 't' }, null]);
  assert.equal(turnSeatRule(half, point('m:e7e5:b'), ada), 'wm:not_your_seat', 'a free side is moved only after someone sits there');
});

test('either holder asks the engine, changes the settings or starts a new game; a watcher does none', () => {
  for (const step of ['e:e2e4:20000:16', 's:black', 'n:20000', 'g:two-knights']) {
    assert.equal(turnSeatRule(seated, point(step), bo), null, step + ' by a seated player');
    assert.equal(turnSeatRule(seated, point(step), cy), 'wm:not_seated', step + ' by a watcher');
  }
  // A save that is no app step (undo, a restored moment) needs a seat too
  const undo = { action: { summary: 'Undo' } } as Parameters<typeof turnSeatRule>[1];
  assert.equal(turnSeatRule(seated, undo, ada), null);
  assert.equal(turnSeatRule(seated, undo, cy), 'wm:not_seated', 'a watcher cannot rewind the game');
});

test('windows without turn seats are unchanged: an app without seats, and the first save', () => {
  const unseated = { kind: 'gui', points: [{ id: 'p0' }] };
  assert.equal(turnSeatRule(unseated, point('m:e2e4'), cy), null);
  assert.equal(turnSeatRule({ ...seated, points: [] }, point('g:two-knights'), cy), null, 'the window\'s first save sets up the game');
});

test('an app hears its seats as names and whether each is its own, never a key', () => {
  const name = (key: string): string => /^[0-9a-f]{64}$/u.test(key) ? 'Guest ' + key.slice(0, 4) : key.replace(/^acct:/u, '');
  // The holder's account id, which the app must not hear
  const holders = [{ author: ada, who: 'acct:ada' }, null];
  const told = frameSeats(holders, ada, name);
  assert.deepEqual(told, [{ held: true, mine: true, by: 'Guest a1b2' }, { held: false, mine: false, by: null }]);
  assert.ok(!JSON.stringify(told).includes('acct:'), 'no account id reaches the app');
  // The app learns when another holder's seat may be taken, never when its own may
  assert.deepEqual(frameSeats([null, { author: bo, activeMs: 1000 }], ada, name),
    [{ held: false, mine: false, by: null }, { held: true, mine: false, by: 'Guest ee00', idleAt: 601_000 }]);
  assert.deepEqual(frameSeats([{ author: bo, activeMs: 1000 }], bo, name), [{ held: true, mine: true, by: 'Guest ee00' }]);
  assert.ok(!JSON.stringify(told).includes(ada), 'no key reaches the app');
  assert.equal(frameSeats(undefined, ada, name), null);
});

test('a seat whose holder saved nothing for ten minutes is free to take; a busy one is not', () => {
  const w = { ...seated, seats: [{ author: ada, client: 't', activeMs: 1_000 }, { author: bo, client: 't', activeMs: 500_000 }] };
  assert.equal(turnSeatFreed(w, 0, 1_000 + 600_000), w, 'ten minutes exactly is not yet idle');
  assert.deepEqual(turnSeatFreed(w, 0, 1_000 + 600_001).seats, [null, w.seats[1]], 'after ten minutes White is free');
  assert.equal(turnSeatFreed(w, 1, 1_000 + 600_001), w, 'Black saved since, so it stays held');
  assert.deepEqual(turnSeatActive(w.seats, bo, 900_000).map(s => s?.activeMs), [1_000, 900_000], 'a save marks its author\'s seat active');
});

test('a writer takes a free side when the board opens or when it is admitted with the board open; never after it left or watched', async () => {
  const { turnSeatClaim } = await import('../../docs/tutorial/templates/desktop/game-lobby.ts');
  const free = [{ author: ada, client: 't' }, null], full = [{ author: ada, client: 't' }, { author: bo, client: 't' }];
  const claim = (extra: Record<string, unknown>) => turnSeatClaim({ seats: free, me: cy, canWrite: true, ...extra });
  assert.equal(claim({ could: null }), true, 'an opener who may write sits at once');
  assert.equal(claim({ canWrite: false, could: null }), false, 'a reader watches');
  assert.equal(claim({ could: false }), true, 'admitted while the board is open: sits as an opener does');
  assert.equal(claim({ could: true }), false, 'a writer who watched a full board is not seated when a side frees');
  assert.equal(claim({ could: false, stopped: true }), false, 'a player who left their side stays a watcher');
  assert.equal(turnSeatClaim({ seats: free, me: ada, canWrite: true, could: false }), false, 'a device holding a side takes no other');
  assert.equal(turnSeatClaim({ seats: full, me: cy, canWrite: true, could: false }), false, 'a full board: watch');
  assert.equal(turnSeatClaim({ seats: null, me: cy, canWrite: true }), false, 'a window without sides');
});

test('a side is taken in log order: a free one, never a held one or a second one; only its holder or the owner frees it', () => {
  const none = windowOf([null, null]);
  const seats = (r: ReturnType<typeof turnSeat>) => (r.ok ? r.w.seats?.map(s => s?.author ?? null) : r.code);
  const first = turnSeat(none, { join: true, client: 't' }, ada, false);
  assert.deepEqual(seats(first), [ada, null]);
  assert.ok(first.ok);
  assert.equal(first.w.epoch, none.epoch + 1);
  assert.equal(seats(turnSeat(first.w, { join: true, client: 't', slot: 0 }, bo, false)), 'wm:seat_taken');
  assert.equal(seats(turnSeat(first.w, { join: true, client: 't', slot: 1 }, ada, false)), 'wm:already_seated');
  const again = turnSeat(first.w, { join: true, client: 't' }, ada, false);
  assert.ok(again.ok && again.w === first.w, 'the same tab again changes nothing');
  const full = turnSeat(seated, { join: true, client: 't' }, cy, false);
  assert.ok(full.ok && full.w === seated && full.slot === -1, 'a full board: the claim is accepted and changes nothing');
  assert.equal(seats(turnSeat(seated, { join: false, client: 't', slot: 0, epoch: 1 }, bo, false)), 'wm:seat_owner');
  assert.equal(seats(turnSeat(seated, { join: false, client: 't', slot: 0, epoch: 0 }, bo, true)), 'wm:seat_changed', 'who sat there since stays');
  assert.deepEqual(seats(turnSeat(seated, { join: false, client: 't', slot: 0, epoch: 1 }, bo, true)), [null, bo]);
  assert.equal(seats(turnSeat(seated, { join: true, client: 't', slot: 2 }, cy, false)), 'wm:invalid_seat');
});
