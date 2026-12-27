// The live games' lobby (docs/tutorial/templates/desktop/game-lobby.ts): who plays and who watches,
// where Play sits a tab, when the page seats someone by itself, touch input, keys, Life's feed and
// stamps. Who may sit is the process tree's rule (Chronolog OS live-tree.ts); this is what each
// viewer is shown of it, and none of it names a place: no "seat", no P1 or P2.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AWAY_MS, boardRests, boardSeating, lobbyView, netStats, openBoardSeatsItself, sampledKeys, seatChanges, seatClaimRetryMs, seatsItself, touchVector, type SeatHolder,
} from '../../docs/tutorial/templates/desktop/game-lobby.ts';
import { LIFE_STAMPS, lifeDeed, stampCells, stampInput } from '../../docs/tutorial/templates/desktop/life-board.ts';
import { gameFailure, gameStartsHere, liveGame, runOpensNow, runWaits } from '../../docs/tutorial/templates/desktop/live-games.ts';
import { present } from './helpers/present.ts';

const ADA = 'a1b2'.padEnd(64, '0');
const BOB = '3f00'.padEnd(64, '1');
const CY = 'ffee'.padEnd(64, '2');
const DEE = '0042'.padEnd(64, '3');
const NOW = 100 * AWAY_MS;
const holder = (key: string, atMs = NOW): SeatHolder => ({ key, atMs });
const labels = new Map([[BOB, 'Bob']]);
// What a person reads: no place numbers, no seats
const NO_PLACES = /\bP\d+\b|\bseats?\b/iu;
const said = (view: ReturnType<typeof lobbyView>): string[] => [view.headline, view.invite ?? '', ...view.players.map(p => p.name)];

test('a player sees the people playing, by name and colour; someone idle for long is away and may be replaced', () => {
  const view = lobbyView({
    seats: [holder(ADA), holder(BOB), null, holder(CY, NOW - AWAY_MS - 1)], me: ADA, seat: 0, canWrite: true, labels, viewers: [ADA, BOB, CY, DEE], now: NOW,
  });
  assert.equal(view.role, 'player');
  assert.deepEqual(view.players.map(p => [p.name, p.colourName, p.here, p.away]), [
    ['You', 'green', true, false], ['Bob', 'indigo', false, false], ['Witty Moose ee', 'red', false, true],
  ]);
  assert.equal(view.headline, "You're playing in green");
  assert.equal(view.place, -1, 'a player has nowhere else to sit');
  assert.equal(view.watching, 1, 'Dee has the window open and does not play');
  assert.equal(view.free, 2, 'an empty place and the idle one');
  for (const text of said(view)) assert.doesNotMatch(text, NO_PLACES, text);
});

test('a watcher sees whether there is room; Play sits it on its own place, else a free one, never a held one; a reader only watches', () => {
  const four = [holder(ADA), holder(BOB), null, null];
  const view = lobbyView({ seats: four, me: DEE, canWrite: true, labels, now: NOW });
  assert.deepEqual([view.role, view.place, view.returning], ['spectator', 2, false]);
  assert.equal(view.headline, 'Watching · 2 players · there is room to join');
  const back = lobbyView({ seats: four, me: BOB, canWrite: true, now: NOW });
  assert.deepEqual([back.place, back.returning], [1, true], 'its own seat, held from before a reload');
  const full = lobbyView({ seats: [holder(ADA), holder(BOB)], me: DEE, canWrite: true, now: NOW });
  assert.deepEqual([full.place, full.headline], [-1, 'Watching · 2 players · the game is full']);
  const reader = lobbyView({ seats: four, me: DEE, canWrite: false, now: NOW });
  assert.deepEqual([reader.place, reader.headline], [-1, 'Watching · 2 players · you can watch only']);
  for (const v of [view, back, full, reader]) for (const text of said(v)) assert.doesNotMatch(text, NO_PLACES, text);
});

test('an empty lobby asks for as many friends as there is room for; a started game or a reader is not asked', () => {
  const empty = [null, null, null, null];
  const invite = (extra: Parameters<typeof lobbyView>[0]) => lobbyView({ me: ADA, canWrite: true, now: NOW, ...extra }).invite;
  assert.equal(invite({ seats: empty }), 'Invite up to 3 friends to play together in real time');
  assert.equal(invite({ seats: [holder(ADA), holder(BOB), holder(CY), null], seat: 0 }), 'Invite up to 1 friend to play together in real time');
  assert.equal(invite({ seats: [holder(BOB), holder(CY), holder(DEE), null] }), null, 'the last free place is for this visitor');
  assert.equal(invite({ seats: empty, started: true }), null);
  assert.equal(invite({ seats: empty, canWrite: false }), null);
});

test('a game is there to join once somebody else sits at it, though the log has none of its ticks yet', () => {
  const started = (seats: Parameters<typeof lobbyView>[0]['seats'], tick = 0) => lobbyView({ seats, me: BOB, started: tick > 0, canWrite: true, now: NOW }).started;
  assert.equal(started([holder(ADA), null]), true, 'Join Game');
  assert.equal(started([null, null]), false, 'Play');
  assert.equal(started([holder(BOB), null]), false, 'nobody but me');
  assert.equal(started([null, null], 35), true, 'played before, and everybody left');
});

test('the page seats a writer when the window opens or when it gains write access, never after it stopped playing', () => {
  assert.equal(seatsItself({ canWrite: true, mounting: true }), true, 'an opener plays at once');
  assert.equal(seatsItself({ canWrite: false, mounting: true }), false, 'a reader watches');
  assert.equal(seatsItself({ canWrite: true, could: false }), true, 'admitted while the window is open: plays as an opener does');
  assert.equal(seatsItself({ canWrite: true, could: true }), false, 'a watcher joins only by pressing Join');
  assert.equal(seatsItself({ canWrite: true, could: false, stopped: true }), false, 'Stop playing is final until Join');
});

test('a paused board rests while its player is alone and idle; whoever only watches keeps it going', () => {
  const rests = { paused: true, idle: true, tick: 7, acted: 7, me: ADA, seat: 0, viewers: [ADA] };
  assert.equal(boardRests(rests), true, 'another tab of the same device is nobody else');
  for (const [why, not] of [['it runs', { paused: false }], ['an input', { idle: false }], ['one that shows a tick later', { acted: 8 }], ['no seat', { seat: -1 }], ['a watcher', { viewers: [BOB] }]] as const)
    assert.equal(boardRests({ ...rests, ...not }), false, why);
});

test("a game is started by its opener's page alone; one that nobody promised to start, by whoever sees it", () => {
  const starts = (starting: boolean | undefined, openedHere: boolean, mine: boolean) => gameStartsHere({ starting, openedHere, mine });
  assert.deepEqual([starts(true, true, true), starts(true, false, true), starts(true, false, false), starts(undefined, false, false)], [true, true, false, true]);
});

test('whoever has a seat finds the game ready before pressing Play, and it waits for them unless others play', () => {
  const lobby = true, playing = false;
  assert.deepEqual([runOpensNow({ lobby, playing, seated: true }), runOpensNow({ lobby, playing, seated: false }), runOpensNow({ lobby, playing: true, seated: false })], [true, false, true]);
  assert.equal(runOpensNow({ lobby: false, playing, seated: false }), true, 'a board is there for everybody');
  const waits = (more: Partial<Parameters<typeof runWaits>[0]>) => runWaits({ lobby, playing, others: 0, isPrivate: false, looks: true, ...more });
  assert.deepEqual([waits({}), waits({ playing: true }), waits({ others: 1 }), waits({ lobby: false })], [true, false, false, false]);
  assert.deepEqual([waits({ isPrivate: true, playing: true, looks: false }), waits({ playing: true, looks: false })], [true, false], 'out of sight only what nobody else sees waits');
});

test('a board seats the device that started it, and otherwise only the first to find it empty', () => {
  assert.equal(openBoardSeatsItself([holder(BOB), null], true), true, 'the opener, though someone sat first');
  assert.equal(openBoardSeatsItself([holder(BOB), null], false), false, 'anyone else sits by drawing');
  assert.equal(openBoardSeatsItself([null, null], false), true, 'an empty board seats whoever finds it');
});

test("whoever started a board and whose start the log took back sits down beside the other one, once; a watcher and one who lost the seat otherwise don't", () => {
  const at = (seats: Parameters<typeof lobbyView>[0]['seats'], owner: string, seat: number | null) => ({ seats: present(seats), owner, seat });
  const ada = (start: { taken: boolean; wanted: boolean }) => { const seating = boardSeating(ADA); seating.start(start); return seating; };
  const opener = ada({ taken: true, wanted: true });
  assert.equal(opener.sits(at([holder(ADA), null], ADA, 0)), false, 'it sits');
  assert.equal(opener.sits(at([holder(BOB), null], BOB, 0)), false, 'its run has not heard yet');
  assert.equal(opener.sits(at([holder(BOB), null], BOB, -1)), true);
  assert.equal(opener.sits(at([holder(BOB), holder(ADA)], BOB, 1)), false);
  assert.equal(opener.sits(at([holder(BOB), holder(CY)], BOB, -1)), false, 'someone took over');
  assert.equal(ada({ taken: false, wanted: true }).sits(at([holder(BOB), null], BOB, null)), true, 'refused at once');
  assert.equal(ada({ taken: true, wanted: false }).sits(at([holder(BOB), null], BOB, -1)), false, 'it only saw a window without a game');
  assert.equal(ada({ taken: true, wanted: true }).sits(at([holder(BOB), null], ADA, -1)), false, 'its start stands: it lost the seat to someone');
});

test('a game that lacks memory is told in plain words, and any other fault as it is', () => {
  const memory = "The game couldn't start: not enough memory";
  for (const text of ['HOST_FAULT: wasm continuation: the engine could not instantiate a program', 'wasi: the host refused to grow memory below the program maximum', 'Out of memory'])
    assert.equal(gameFailure(new Error(text)), memory, text);
  assert.equal(gameFailure('This game has not started.'), 'This game has not started.');
});

test('seats that changed are told as people who came, left or took over', () => {
  assert.deepEqual(seatChanges([holder(ADA), holder(BOB), null], [holder(CY), null, holder(BOB)], labels).map(c => [c.slot, c.kind, c.text]), [
    [0, 'replaced', 'Witty Moose ee took over from Nimble Fox b2'], [1, 'left', 'Bob left'], [2, 'joined', 'Bob joined'],
  ]);
  assert.deepEqual(seatChanges([holder(ADA)], [holder(ADA, NOW + 1)]), [], 'playing on is no change');
});

test('the connection is told from the run: nothing to predict alone, poor when far ahead of the slowest player', () => {
  const at = { seat: 0, tick: 100, closed: 100, sealed: 65, hz: 35, delay: 2 };
  assert.deepEqual([netStats({ ...at, others: 0 }).level, netStats({ ...at, others: 1 }).level], ['solo', 'good']);
  const late = netStats({ ...at, closed: 60, others: 1, corrected: [3, 20] });
  assert.equal(late.level, 'poor');
  assert.equal(late.text, 'input delay 57 ms · predicting 40 ticks (1143 ms) · corrected 20 ticks (571 ms) · last 1.0 s not yet in the log');
});

test("touch input stays inside every field's bounds and adds to the keys", () => {
  const { fields, touch } = present(liveGame('freedoom'));
  assert.deepEqual(fields.map(f => f[0]), ['forward', 'side', 'turn', 'weapon', 'fire', 'use']);
  assert.deepEqual(touchVector(fields, touch, { stick: [0, -1] }), [25, 0, 0, 0, 0, 0]);
  assert.deepEqual(touchVector(fields, touch, { stick: [0.5, 0.1] }), [0, 12, 0, 0, 0, 0]);
  assert.deepEqual(touchVector(fields, touch, { stick: [-3, 3], held: [['turn', 1], ['fire', 1]] }), [-25, -24, 820, 0, 1, 0]);
  assert.deepEqual(touchVector(fields, touch, { held: [['turn', -1], ['turn', -1], ['use', -1]] }), [0, 0, -820, 0, 0, 0]);
});

test('a short press lasts until a tick took it, though the key is up again; losing the focus drops it', () => {
  const keys = sampledKeys();
  keys.down('KeyF');
  keys.up('KeyF');
  keys.read();
  assert.equal(keys.has('KeyF'), true, 'read, but no tick was due: it is sent again');
  keys.read();
  keys.down('KeyW');
  keys.taken();
  assert.deepEqual([keys.has('KeyF'), keys.has('KeyW')], [false, true], 'what came after the reading stays');
  keys.up('KeyW');
  assert.equal(keys.has('KeyW'), true);
  keys.clear();
  assert.equal(keys.has('KeyW'), false);
});

test("the Life feed says who paused, stamped and set the speed; drawing isn't told", () => {
  const seats = [holder(ADA), holder(BOB)];
  assert.deepEqual(lifeDeed({ seat: 0, op: 5 }, seats, labels), { text: 'Nimble Fox b2 paused', colour: '#4caf50' });
  assert.deepEqual(lifeDeed({ seat: 1, op: 10, x: 3 }, seats, labels), { text: 'Bob set the speed to one generation every 3 ticks', colour: '#7272e8' });
  assert.equal(lifeDeed({ seat: 1, op: 1 }, seats, labels), null);
  // Someone who left since is still told apart by colour
  assert.deepEqual(lifeDeed({ seat: 1, op: 8 }, [null, null], labels), { text: 'Someone cleared the board', colour: '#7272e8' });
});

test('a stamp is centred on the pointer, turned and wrapped as its preview shows', () => {
  const { fields } = present(liveGame('life')), [W, H] = [present(fields[1])[2] + 1, present(fields[2])[2] + 1];
  assert.deepEqual([W, H], [96, 64]);
  const sorted = (cells: readonly number[][] | null) => [...present(cells)].sort((p, q) => present(p[1]) - present(q[1]) || present(p[0]) - present(q[0]));
  // A gun centred on (50, 30): its box is (32, 26)-(67, 34)
  assert.deepEqual(stampInput('gun', 50, 30, 0, W, H), [11, 32, 26, 0, 0]);
  const gun = sorted(stampCells('gun', 50, 30, 0, W, H));
  assert.equal(gun.length, 36);
  assert.deepEqual(gun.slice(0, 5), [[56, 26], [54, 27], [56, 27], [44, 28], [45, 28]]);
  // Turned upside down and mirrored (3) next to the corner, so it wraps on both axes
  assert.deepEqual(stampInput('gun', 2, 1, 3, W, H), [11, 80, 61, 3, 0]);
  assert.deepEqual(sorted(stampCells('gun', 2, 1, 3, W, H)).slice(0, 4), [[2, 0], [3, 0], [5, 0], [9, 0]]);
  // The pulsar does not turn; the soup is random, so it has no preview cells
  assert.deepEqual(stampInput('pulsar', 40, 20, 3, W, H), [present(LIFE_STAMPS.pulsar).op, 34, 14, 0, 0]);
  assert.equal(stampCells('soup', 40, 20, 0, W, H), null);
  assert.throws(() => stampInput('spaceship', 1, 1, 0, W, H), /Unknown stamp/);
});

test("a claim to a seat that never reached the log is made again; the log's refusal is final", () => {
  const opening = Error('The shared workspace is still opening.');
  assert.deepEqual([0, 1, 2, 5, 9].map(tries => seatClaimRetryMs(opening, tries)), [250, 500, 1000, 8000, 8000]);
  assert.equal(seatClaimRetryMs(Error('wm:guest_read_only'), 0), null);
  assert.equal(seatClaimRetryMs(Error('proc:seat_taken'), 0), null);
});
