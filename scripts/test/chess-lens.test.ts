import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText, describeChange } from '../../docs/tutorial/shared/helpers/format-lens.ts';
import { chessLens as lens } from '../../docs/tutorial/shared/helpers/chess-lens.ts';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.ts';

interface ChessHeader {
  name: string;
  value: string;
}

interface ChessEngine {
  build: string;
  nodes: number;
  hash: number;
}

interface ChessMove {
  ply: number;
  id: string;
  uci: string;
  san: string;
  engine?: ChessEngine;
}

interface ChessDoc {
  [key: string]: unknown;
  headers: ChessHeader[];
  moves: ChessMove[];
}

// Games as the Desktop Chess app shares them: PGN tags and moves keyed by ply,
// each move with the id of the line it ends (opaque here; the app checks them).
const tags = (engine = 'none', black = 'Black'): ChessHeader[] => [
  ['Event', 'Chronolog Desktop game'], ['Site', 'Chronolog Desktop'], ['Date', '????.??.??'], ['Round', '-'],
  ['White', 'White'], ['Black', black], ['Result', '*'], ['Engine', engine], ['EngineNodes', '100000'],
].map(([name, value]) => ({ name, value }));

const move = (ply: number, uci: string, san: string, line: string, engine?: ChessEngine): ChessMove =>
  ({ ply, id: line, uci, san, ...(engine && { engine }) });

const game = (moves: ChessMove[], headers: ChessHeader[] = tags()): ChessDoc =>
  lens.document({ headers, moves }) as unknown as ChessDoc;

const bytes = (doc: ChessDoc): Uint8Array => new TextEncoder().encode(canonicalText(doc));
const decode = (value: Uint8Array | undefined): ChessDoc => JSON.parse(new TextDecoder().decode(value)) as ChessDoc;
const reconcile = (
  base: ChessDoc,
  mine: ChessDoc,
  theirs: ChessDoc,
  options?: Parameters<typeof reconcileGuiCheckpoint>[3],
) => reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs), options);

const opening = [move(1, 'e2e4', 'e4', 'a1'), move(2, 'e7e5', 'e5', 'a2')];
const base = game(opening);
const knight = game([...opening, move(3, 'g1f3', 'Nf3', 'a3')]);
const bishop = game([...opening, move(3, 'f1c4', 'Bc4', 'b3')]);
const engine: ChessEngine = { build: 'stockfish-19-lite-single@ee4f115bdb2d', nodes: 100000, hash: 16 };

test('the chess lens keys tags by name and moves by ply, whatever order they arrive in', () => {
  assert.deepEqual(lens.keyed, { headers: { key: 'name', sorted: true }, moves: { key: 'ply', sorted: true } });
  const doc = game([...opening].reverse(), [...tags()].reverse());
  assert.deepEqual(doc.moves.map(item => item.ply), [1, 2]);
  assert.deepEqual(doc.headers.map(item => item.name),
    ['Black', 'Date', 'Engine', 'EngineNodes', 'Event', 'Result', 'Round', 'Site', 'White']);
  assert.deepEqual(lens.parse(canonicalText(doc)), doc);
  assert.throws(() => lens.parse(canonicalText({ ...doc, moves: [...doc.moves, doc.moves[0]] })), /Invalid moves/);
  assert.equal(describeChange(lens, base, knight), "Added move 'Nf3'");
  assert.equal(describeChange(lens, knight, game([...knight.moves, move(4, 'd7d5', 'd5', 'a4', engine)])),
    "Added engine move 'd5'");
});

test('two different moves at one ply conflict in either trust mode; the same move merges', async () => {
  for (const ordered of [false, true]) {
    const result = await reconcile(base, bishop, knight, { ordered });
    assert.equal(result.bytes, undefined, 'a second move at ply 3 must not join the game');
    assert.ok(result.conflicts.includes('moves 3 · added twice with different content'), result.conflicts.join());
  }
  const same = await reconcile(base, knight, knight);
  assert.deepEqual(same.conflicts, []);
  assert.deepEqual(decode(same.bytes), knight);
});

test('a move and a change of players merge; two different player changes conflict', async () => {
  const players = game(opening, tags('black', 'Stockfish 19 lite (100000 nodes)'));
  const merged = await reconcile(base, knight, players);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.decision, 'disjoint');
  assert.deepEqual(decode(merged.bytes), game(knight.moves, players.headers));
  const white = game(opening, tags('white'));
  const both = await reconcile(base, white, players);
  assert.equal(both.bytes, undefined);
  assert.ok(both.conflicts.includes('headers Engine · both changed value'), both.conflicts.join());
});
