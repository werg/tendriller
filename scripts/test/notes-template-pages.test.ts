import assert from 'node:assert/strict';
import test from 'node:test';
import { definition, imports, topics, readNotes } from '../../docs/tutorial/templates/notes/domain.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

// The starter's query page: `readNotes` reads this many notes when no limit is given
const NOTES_PAGE = 200;

interface NoteRecord {
  id: string;
  text: string;
  authorTimestampMs: string | number;
  source?: { reference?: { id?: string | null } };
}

// The starter notes query never returns the whole collection (a VM result is at most 16,384 JSON
// nodes, which the full list passed at ~2,340 notes): a page by keyset cursor, plus a count.
test('the notes template reads the newest notes page by page, in author-time order, and counts them', { timeout: 120_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ imports, topics, definition }), definition);
  const total = NOTES_PAGE + 50;
  const operations = [];
  for (let i = 0; i < total; i++) {
    operations.push(await session.command('putNote', { noteId: `n${String(i).padStart(4, '0')}`, text: `note ${i}` }));
  }
  for (const operation of operations) {
    assert.equal((await operation.materialized({ signal: AbortSignal.timeout(60_000) })).outcome, 'accepted');
  }

  assert.equal((await session.query('notes', { count: true })).value, total);
  const page = (await session.query('notes', null)).value as NoteRecord[];
  assert.equal(page.length, NOTES_PAGE, 'null reads one page');
  const captured = await session.readView();
  let all: NoteRecord[];
  try { all = (await readNotes(captured, { limit: total + 10 })).notes as NoteRecord[]; } finally { captured.release(); }
  await assert.rejects(session.query('notes', { limit: 501 }), /APPLICATION_INPUT_INVALID/);
  const older = (await session.query('notes', { limit: NOTES_PAGE, before: { authorTimestampMs: page[0].authorTimestampMs, id: page[0].id } })).value as NoteRecord[];
  assert.equal(older.length, total - NOTES_PAGE);
  assert.equal(all.length, total, 'a limit past one page follows the keyset cursor across pages');
  assert.equal(new Set(all.map(note => note.id)).size, total, 'no note is read twice or skipped at a page boundary');
  const order: [bigint, string][] = all.map(note => [BigInt(note.authorTimestampMs), note.id]);
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i - 1][0] < order[i][0] || (order[i - 1][0] === order[i][0] && order[i - 1][1] < order[i][1]), 'author-time order');
  }
  assert.deepEqual(page.map(note => note.id), all.slice(-NOTES_PAGE).map(note => note.id), 'the default page is the newest notes');
  assert.deepEqual(((await session.query('notes', { limit: 7 })).value as NoteRecord[]).map(note => note.id), all.slice(-7).map(note => note.id));
});

test('notes list skips counts and reuses pages across unrelated writes', async () => {
  const { createNotesReader } = await import('../../docs/tutorial/templates/notes/domain.ts');
  const read = createNotesReader();
  let calls = 0;
  // `topicStateRoot` is the notes topic's own state: an unrelated write moves `stateRoot` and not it
  const view = (stateRoot: string, last = 'op', topicRoot = 'notes-1') => ({
    stateRoot,
    bindingsRoot: 'b',
    authorityRoot: 'a',
    topics: ['notes'],
    topicLastOpId: () => last,
    topicStateRoot: () => topicRoot,
    async query(_topic: string, input: { arguments: { count?: unknown } }) {
      calls++;
      assert.equal(input.arguments.count, undefined);
      return [{ id: 'one' }];
    },
  });
  await read(view('a'), 5);
  await read(view('b'), 5);
  assert.equal(calls, 1);
  await read(view('b'), 6);
  await read(view('c', 'next'), 6);
  assert.equal(calls, 3);
  // An earlier-authored note that arrives late revises the list without moving the topic's last operation id
  await read(view('d', 'next', 'notes-2'), 6);
  assert.equal(calls, 4, 'a changed topic state re-reads the list although the last operation id is the same');
  await read(view('e', 'next', 'notes-2'), 6);
  assert.equal(calls, 4, 'and the next unrelated write reuses it');
});

// A caption edit and the undo of a deletion are both a note write; neither may drop the photo the
// note was saved with (its source reference and capture revision).
test('editing an evidence note keeps its photo source, and restoring a deleted one with its evidence brings the photo back', { timeout: 30_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const page = await host.open({ imports, topics, definition });
  const session = pageClient(page, definition);
  const reference = await page.app.content.put(new Uint8Array(1024).fill(7), { visibility: 'private', mediaType: 'image/png' });
  const source = { candidateId: 'c1', sha256: 'a'.repeat(64), reference };
  const run = async (command: string, input: Record<string, unknown>) =>
    assert.equal((await (await session.command(command, input)).materialized({ signal: AbortSignal.timeout(20_000) })).outcome, 'accepted');
  const shown = async () => ((await session.query('notes', null)).value as NoteRecord[]).map(note => [note.id, note.text, note.source?.reference?.id ?? null]);

  await run('addEvidence', { noteId: 'photo', text: 'the whiteboard', source, capturedRevision: 'r1' });
  await run('putNote', { noteId: 'photo', text: 'the whiteboard, edited' });
  assert.deepEqual(await shown(), [['photo', 'the whiteboard, edited', reference.id]], 'a caption edit keeps the photo');

  await run('deleteNote', { noteId: 'photo' });
  assert.deepEqual(await shown(), []);
  await run('addEvidence', { noteId: 'photo', text: 'the whiteboard, edited', source, capturedRevision: 'r1' });
  assert.deepEqual(await shown(), [['photo', 'the whiteboard, edited', reference.id]], 'the undo restores the photo');
});
