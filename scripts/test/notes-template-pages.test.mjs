import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as p from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import { definition, imports, topics, NOTES_PAGE, readNotes } from '../../docs/tutorial/templates/notes/domain.mjs';
import { genesisForDevices } from '../../collaboration/test/physical-fixture.mjs';

// The starter notes query never returns the whole collection (a VM result is at most 16,384 JSON
// nodes, which the full list passed at ~2,340 notes): a page by keyset cursor, plus a count.
test('the notes template reads the newest notes page by page, in author-time order, and counts them', { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'notes-pages-'));
  const device = await openNativeDevice({ path: join(directory, 'device.sqlite'), create: true });
  let session;
  t.after(async () => { try { await (session ? session.close() : device.close()); } finally { await rm(directory, { recursive: true, force: true }); } });
  const { genesisBytes, casNodes, key: epoch0Key } = await genesisForDevices([device], { imports, topics });
  session = await p.createApplicationSession({ device, definition, genesis: genesisBytes, casNodes, epochKeys: new Map([[0, epoch0Key]]) });
  const total = NOTES_PAGE + 50;
  const operations = [];
  for (let i = 0; i < total; i++) operations.push(await session.command('putNote', { noteId: `n${String(i).padStart(4, '0')}`, text: `note ${i}` }));
  for (const operation of operations) assert.equal((await operation.materialized({ signal: AbortSignal.timeout(60_000) })).outcome, 'accepted');

  assert.equal((await session.query('notes', { count: true })).value, total);
  const page = (await session.query('notes', null)).value;
  assert.equal(page.length, NOTES_PAGE, 'null reads one page');
  const captured = await session.readView();
  let all;
  try { all = (await readNotes(captured, { limit: total + 10 })).notes; } finally { captured.release(); }
  await assert.rejects(session.query('notes', { limit: 501 }), /APPLICATION_INPUT_INVALID/);
  const older = (await session.query('notes', { limit: NOTES_PAGE, before: { authorTimestampMs: page[0].authorTimestampMs, id: page[0].id } })).value;
  assert.equal(older.length, total - NOTES_PAGE);
  assert.equal(all.length, total, 'a limit past one page follows the keyset cursor across pages');
  assert.equal(new Set(all.map(note => note.id)).size, total, 'no note is read twice or skipped at a page boundary');
  const order = all.map(note => [BigInt(note.authorTimestampMs), note.id]);
  for (let i = 1; i < order.length; i++) assert.ok(order[i - 1][0] < order[i][0] || (order[i - 1][0] === order[i][0] && order[i - 1][1] < order[i][1]), 'author-time order');
  assert.deepEqual(page.map(note => note.id), all.slice(-NOTES_PAGE).map(note => note.id), 'the default page is the newest notes');
  assert.deepEqual((await session.query('notes', { limit: 7 })).value.map(note => note.id), all.slice(-7).map(note => note.id));
});
