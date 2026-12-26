// The shared games' lobby (docs/tutorial/templates/desktop/sim-lobby.ts): who plays and who
// watches, where Play sits a tab, when the page seats someone by itself, the ready hold before a
// gated match, the Life activity feed, touch
// input, and Life stamps placed by the real engine exactly where the preview shows them. The place
// rules on the log are in simulation-runtime.test.ts; this is what each viewer is shown of them,
// and none of it names a place: no "seat", no P1 or P2.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import {
  LIFE_STAMPS,
  clockHeld,
  lifeActivity,
  lobbyView,
  matchStarted,
  openCanvasSeatsItself,
  seatsItself,
  stampCells,
  stampInput,
  touchVector,
} from '../../docs/tutorial/templates/desktop/sim-lobby.ts';
import type { SimFact, SimHolder, SimState } from '../../docs/tutorial/shared/helpers/simulation-runtime.ts';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.ts';
import { present } from './helpers/present.ts';
import { fake } from './helpers/fake.ts';

const ADA = 'a1b2'.padEnd(64, '0');
const BOB = '3f00'.padEnd(64, '1');
const CY = 'ffee'.padEnd(64, '2');
const DEE = '0042'.padEnd(64, '3');
const holder = (author: string, client = 'tab', extra: Partial<SimHolder> = {}): SimHolder =>
  ({ author, client, since: 0, last: null, ready: false, ...extra });
const fresh: SimState = { start: 0, sealed: 0, base: 0, open: [], idle: [], tail: [], tape: [], snaps: [], marks: [], split: null, origin: null };
const labels = new Map([[BOB, 'Bob']]);
// What a person reads: no place numbers, no seats
const NO_PLACES = /\bP\d+\b|\bseats?\b/iu;
const said = (view: ReturnType<typeof lobbyView>): string[] => [view.headline, view.invite ?? '', ...view.players.map(p => p.name)];

test('a player sees the people playing, by name and colour, with no actions; idle players are away', () => {
  const seats = [holder(ADA), holder(BOB, 'x', { ready: true }), null, holder(CY)];
  const view = lobbyView({
    seats,
    sim: fresh,
    me: { author: ADA, client: 'tab' },
    canWrite: true,
    stale: h => h.author === CY,
    labels,
    live: new Set([1]),
    viewers: [ADA, BOB, CY, DEE],
  });
  assert.equal(view.seat, 0);
  assert.equal(view.role, 'player');
  assert.deepEqual(view.players.map(p => [p.name, p.colourName, p.here, p.live, p.away]), [
    ['You', 'green', true, true, false],
    ['Bob', 'indigo', false, true, false],
    ['Witty Moose ee', 'red', false, false, true],
  ]);
  assert.ok(view.players.every(p => !('action' in p) && !('button' in p)), 'a player entry has no buttons');
  assert.equal(view.headline, "You're playing in green");
  assert.equal(view.place, -1, 'a player has nowhere else to sit');
  assert.equal(view.watching, 1, 'Dee has the window open and does not play');
  // The idle player is not waited for; Ada is not ready, Bob is
  assert.equal(view.started, false);
  assert.equal(view.allReady, false);
  assert.equal(view.free, 2);
  for (const text of said(view)) assert.doesNotMatch(text, NO_PLACES, text);
});

test('a watcher sees whether there is room; Play sits it in a free place, never a held one; a reader only watches', () => {
  const seats = [holder(ADA), null, holder(BOB), null];
  const me = { author: DEE, client: 'tab' };
  const view = lobbyView({ seats, sim: { ...fresh, sealed: 3 }, me, canWrite: true, labels });
  assert.equal(view.seat, -1);
  assert.equal(view.role, 'spectator');
  assert.equal(view.headline, 'Watching · 2 players · there is room to join');
  assert.deepEqual([view.place, view.returning, view.watching], [1, false, 1]);
  const reader = lobbyView({ seats, sim: fresh, me, canWrite: false });
  assert.equal(reader.place, -1, 'a reader may not join');
  assert.equal(reader.headline, 'Watching · 2 players · you can watch only');
  // Every place held: nothing to join, even an idle player's
  const full = lobbyView({
    seats: [holder(ADA), holder(BOB), holder(CY), holder(ADA, 'other')],
    sim: fresh,
    me,
    canWrite: true,
    stale: h => h.author === CY,
  });
  assert.equal(full.place, -1, 'Play never takes over another player, even an idle one');
  assert.equal(full.headline, 'Watching · 3 players · the game is full');
  // The same device in another tab: Play resumes its place here, even with a free one before it
  const other = lobbyView({ seats: [null, holder(DEE, 'old')], sim: fresh, me, canWrite: true });
  assert.deepEqual([other.place, other.returning, other.players[0].name], [1, true, 'You, in another tab']);
  assert.equal(lobbyView({ seats: [null, holder(DEE, 'old')], sim: fresh, me }).place, -1, 'a reader resumes nothing');
  for (const v of [view, reader, full, other]) for (const text of said(v)) assert.doesNotMatch(text, NO_PLACES, text);
});

test('the page seats a writer when the window opens or when it gains write access, never after it stopped playing', () => {
  assert.equal(seatsItself({ canWrite: true, mounting: true }), true, 'an opener plays at once');
  assert.equal(seatsItself({ canWrite: false, mounting: true }), false, 'a reader watches');
  assert.equal(seatsItself({ canWrite: true, could: false }), true, 'admitted while the window is open: plays as an opener does');
  assert.equal(seatsItself({ canWrite: true, could: true }), false, 'a watcher joins only by pressing Join');
  assert.equal(seatsItself({ canWrite: true, could: false, stopped: true }), false, 'Stop playing is final until Join');
  assert.equal(seatsItself({ canWrite: true, mounting: true, playing: true }), false, 'a player is already playing');
});

test('a canvas seats the device that opened it, and otherwise only the first to find it empty', () => {
  const taken = [holder(BOB, 'tab'), null];
  assert.equal(openCanvasSeatsItself({ openedBy: ADA, seats: taken }, ADA), true, 'the opener, though someone sat first');
  assert.equal(openCanvasSeatsItself({ openedBy: ADA, seats: taken }, DEE), false, 'anyone else sits by drawing');
  assert.equal(openCanvasSeatsItself({ openedBy: ADA, seats: [null, null] }, DEE), true, 'an empty board seats whoever finds it');
});

test('a gated match holds its clock only before its first input, until everyone playing is ready', () => {
  const me = { author: ADA, client: 'tab' };
  const both = (a: boolean, b: boolean) => lobbyView({ seats: [holder(ADA, 'tab', { ready: a }), holder(BOB, 'tab', { ready: b })], sim: fresh, me, labels });
  const hold = (view: ReturnType<typeof lobbyView>, extra: Record<string, unknown> = {}) =>
    clockHeld({ seat: view.seat, started: view.started, allReady: view.allReady, ...extra });
  assert.equal(hold(both(true, false)), true);
  assert.equal(hold(both(true, true)), false);
  assert.equal(hold(both(true, false), { override: true }), false, 'Start now');
  assert.equal(hold(both(true, false), { peerAhead: true }), false, 'a peer already started');
  // Once the log holds any input, nothing holds: a late joiner plays at once
  for (const sim of [{ ...fresh, sealed: 1 }, { ...fresh, open: [[0, [null, null]]] as SimState['open'] }]) {
    assert.equal(matchStarted(sim), true);
    const view = lobbyView({ seats: [holder(ADA), holder(BOB)], sim, me, labels });
    assert.equal(hold(view), false);
    assert.equal(view.headline, "You're playing in green");
  }
  // A watcher never holds, and an ungated app (Life) is started from the first moment
  assert.equal(clockHeld({ seat: -1, started: false, allReady: false }), false, 'a spectator never holds the clock');
  assert.equal(lobbyView({ seats: [holder(ADA)], sim: fresh, me, gated: false }).started, true);
});

test('an empty lobby asks for up to 3 friends to play together in real time; a started match or a reader is not asked', () => {
  const me = { author: ADA, client: 'tab' };
  const empty = [null, null, null, null];
  assert.equal(lobbyView({ seats: empty, sim: fresh, me, canWrite: true }).invite, 'Invite up to 3 friends to play together in real time');
  assert.equal(
    lobbyView({ seats: [holder(ADA), null, null, null], sim: fresh, me, canWrite: true }).invite,
    'Invite up to 3 friends to play together in real time',
    'a player invites as many as there is room for',
  );
  assert.equal(
    lobbyView({ seats: [holder(ADA), holder(BOB), holder(CY), null], sim: fresh, me, canWrite: true }).invite,
    'Invite up to 1 friend to play together in real time',
  );
  assert.equal(
    lobbyView({ seats: [holder(BOB), holder(CY), holder(DEE), null], sim: fresh, me, canWrite: true }).invite,
    null,
    'the last free place is for this visitor',
  );
  assert.equal(lobbyView({ seats: empty, sim: fresh, me, canWrite: false }).invite, null, 'a reader cannot play, so it invites nobody');
  assert.equal(lobbyView({ seats: [holder(ADA), null], sim: { ...fresh, sealed: 1 }, me, canWrite: true }).invite, null, 'the match began');
  assert.equal(lobbyView({ seats: empty, sim: fresh, me, canWrite: true, gated: false }).invite, null, 'an ungated board never waits');
});

test('the Life feed says who paused, stamped and set the speed, once per input however often it arrives', () => {
  const seats: (SimHolder | null)[] = [holder(ADA), holder(BOB)];
  const feed = lifeActivity({ seats: () => seats, labels: () => labels, limit: 4 });
  const facts: SimFact[] = [
    [0, 10, [5, 0, 0, 0, 0]],
    [1, 11, [11, 4, 5, 1, 0]],
    [1, 12, [1, 3, 3, 4, 4]],
    [0, 13, [10, 1, 0, 0, 0]],
    [1, 14, [0, 0, 0, 0, 0]],
    [0, 15, [10, 3, 0, 0, 0]],
  ];
  assert.equal(feed.add(facts), 4);
  assert.equal(feed.add(facts), 0, 'a repeated live frame or a sealed copy adds nothing');
  assert.deepEqual(feed.entries().map(e => [e.tick, e.colour, e.text]), [
    [15, '#4caf50', 'Nimble Fox b2 set the speed to one generation every 3 ticks'],
    [13, '#4caf50', 'Nimble Fox b2 set the speed to Fast'],
    [11, '#7272e8', 'Bob stamped a glider gun'],
    [10, '#4caf50', 'Nimble Fox b2 paused'],
  ]);
  // Someone who has left since is still told apart by colour, never by a place number
  const gone = lifeActivity({ seats: () => [null, null], limit: 4 });
  gone.add([[1, 20, [8, 0, 0, 0, 0]]]);
  assert.deepEqual(gone.entries().map(e => [e.colour, e.text]), [['#7272e8', 'Someone cleared the board']]);
});

test('touch input stays inside every field\'s bounds and adds to the keys', () => {
  const doom = present(simulations.find(s => s.id === 'freedoom'));
  const fields = doom.fields;
  assert.deepEqual(fields.map(f => f[0]), ['forward', 'side', 'turn', 'use', 'fire']);
  assert.deepEqual(touchVector(fields, doom.touch, { stick: [0, -1] }), [25, 0, 0, 0, 0]);
  assert.deepEqual(touchVector(fields, doom.touch, { stick: [0.5, 0.1] }), [0, 12, 0, 0, 0]);
  assert.deepEqual(touchVector(fields, doom.touch, { stick: [-3, 3], held: [['turn', 1], ['fire', 1]] }), [-25, -24, 820, 0, 1]);
  assert.deepEqual(touchVector(fields, doom.touch, { held: [['turn', -1], ['turn', -1], ['use', -1]] }), [0, 0, -820, 0, 0]);
});

async function lifeEngine(seats: number) {
  const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
  const { createEngine, ops } = await import(new URL('life-engine.ts', desktop).href) as typeof import('../../docs/tutorial/templates/desktop/life-engine.ts');
  const pack = JSON.parse(await readFile(new URL('life.json', desktop), 'utf8')) as { data: string };
  return { engine: await createEngine({ board: gunzipSync(Buffer.from(pack.data, 'base64')), seats }), ops };
}
const cellsOf = (engine: { save(): Uint8Array }, width: number): [number, number][] => {
  const state = engine.save();
  const out: [number, number][] = [];
  for (let i = 32; i < state.length; i++) if (state[i]) out.push([(i - 32) % width, Math.floor((i - 32) / width)]);
  return out;
};
const sorted = (cells: readonly (readonly [number, number])[]) => [...cells].sort((p, q) => p[1] - q[1] || p[0] - q[0]);

test('a stamp lands on exactly the cells its preview shows: centred, turned and wrapped', async () => {
  const life = present(simulations.find(s => s.id === 'life'));
  assert.equal(life.fields[0][2], 11, 'the gun is op 11');
  const [W, H] = [Number(life.fields[1][2]) + 1, Number(life.fields[2][2]) + 1];
  assert.deepEqual([W, H], [96, 64]);
  const { engine, ops } = await lifeEngine(2);
  const idle = { op: 0, x: 0, y: 0, a: 0, b: 0 };
  const input = ([op, x, y, a, b]: readonly number[]) => ({ op, x, y, a, b });
  engine.tick({ inputs: [{ ...idle, op: ops.pause }, { ...idle, op: ops.clear }] });
  // A gun centred on (50, 30): its box is (32, 26)-(67, 34)
  assert.deepEqual(stampInput('gun', 50, 30, 0, W, H), [11, 32, 26, 0, 0]);
  engine.tick({ inputs: [idle, input(fake(stampInput('gun', 50, 30, 0, W, H)))] });
  const gun = sorted(present(stampCells('gun', 50, 30, 0, W, H)) as [number, number][]);
  assert.equal(gun.length, 36);
  assert.deepEqual(gun.slice(0, 5), [[56, 26], [54, 27], [56, 27], [44, 28], [45, 28]]);
  assert.deepEqual(cellsOf(engine, W), gun);
  // Turned upside down and mirrored (3) next to the corner, so it wraps on both axes
  engine.tick({ inputs: [{ ...idle, op: ops.clear }, idle] });
  assert.deepEqual(stampInput('gun', 2, 1, 3, W, H), [11, 80, 61, 3, 0]);
  engine.tick({ inputs: [input(fake(stampInput('gun', 2, 1, 3, W, H))), idle] });
  const wrapped = sorted(present(stampCells('gun', 2, 1, 3, W, H)) as [number, number][]);
  assert.deepEqual(cellsOf(engine, W), wrapped);
  assert.deepEqual(wrapped.slice(0, 4), [[2, 0], [3, 0], [5, 0], [9, 0]]);
  // Every stamp with a fixed pattern, every facing: the engine and the preview agree
  for (const name of Object.keys(LIFE_STAMPS).filter(n => LIFE_STAMPS[n]?.cells)) {
    for (let facing = 0; facing < 4; facing++) {
      engine.tick({ inputs: [{ ...idle, op: ops.clear }, idle] });
      engine.tick({ inputs: [idle, input(fake(stampInput(name, 40, 20, facing, W, H)))] });
      assert.deepEqual(cellsOf(engine, W), sorted(present(stampCells(name, 40, 20, facing, W, H)) as [number, number][]), name + ' facing ' + facing);
    }
  }
  // The pulsar does not turn; the soup is random, so it has no preview cells
  assert.deepEqual(stampInput('pulsar', 40, 20, 3, W, H), [4, 34, 14, 0, 0]);
  assert.equal(stampCells('soup', 40, 20, 0, W, H), null);
  assert.throws(() => stampInput('spaceship', 1, 1, 0, W, H), /Unknown stamp/);
});

test('a tap between frames is sampled once, while focus loss clears unsampled keys', async () => {
  const { sampledKeys } = await import('../../docs/tutorial/templates/desktop/sim-lobby.ts');
  const keys = sampledKeys();
  keys.down('KeyF');
  keys.up('KeyF');
  assert.equal(keys.has('KeyF'), true);
  keys.sampled();
  assert.equal(keys.has('KeyF'), false);
  keys.down('KeyW');
  keys.sampled();
  assert.equal(keys.has('KeyW'), true);
  keys.up('KeyW');
  assert.equal(keys.has('KeyW'), false);
  keys.down('KeyF');
  keys.clear();
  assert.equal(keys.has('KeyF'), false);
});

test('idle simulation skips redundant steps but wakes for new input, durable state or diagnostics', async () => {
  const { needsStep } = await import('../../docs/tutorial/templates/desktop/sim-lobby.ts');
  assert.equal(needsStep(15, 15, 0, null, 25), false);
  assert.equal(needsStep(16, 15, 0, null, 25), true);
  assert.equal(needsStep(15, 15, 1, null, 25), true);
  assert.equal(needsStep(15, 15, 0, {}, 25), true);
  assert.equal(needsStep(15, 15, 0, null, 251), true);
});

test('pausing a Life board, or stepping a paused one, skips to the end of its segment; nothing else does', async () => {
  const { lifePauseEnd } = await import('../../docs/tutorial/templates/desktop/sim-lobby.ts');
  const life = present(simulations.find(s => s.id === 'life'));
  const S = life.segment;
  const at = (op: number, atTick: number, paused: boolean, limit = Infinity) => lifePauseEnd([op, 0, 0, 0, 0], { atTick, paused, segment: S, limit });
  assert.equal(at(5, S + 7, false), 2 * S, 'pause ends the segment holding it');
  assert.equal(at(7, S + 7, true), 2 * S, 'a step on a paused board ends its segment');
  assert.equal(at(7, 2 * S, true), 3 * S, 'a step on a boundary ends the segment it starts');
  assert.equal(at(7, S + 7, false), null, 'a running board never skips ahead');
  for (const op of [0, 1, 3, 6, 8, 10]) assert.equal(at(op, S + 7, true), null, `op ${op} never skips ahead`);
  assert.equal(at(5, 10 * S - 1, false, 10 * S - 5), 10 * S - 5, 'never past the end of a match that has one');
});

test('an automatic seat claim that never reached the log is made again; the log\'s refusal is final', async () => {
  const { seatClaimRetryMs } = await import('../../docs/tutorial/templates/desktop/sim-lobby.ts');
  const opening = Error('The shared workspace is still opening.');
  assert.deepEqual([0, 1, 2, 5, 9].map(tries => seatClaimRetryMs(opening, tries)), [250, 500, 1000, 8000, 8000]);
  assert.equal(seatClaimRetryMs(new TypeError('Failed to fetch'), 0), 250);
  assert.equal(seatClaimRetryMs(Error('wm:guest_read_only'), 0), null);
  assert.equal(seatClaimRetryMs(Error('wm:seat_taken'), 3), null);
});
