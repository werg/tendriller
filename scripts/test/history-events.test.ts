// Events as they happen (contract/history-events.ts): a provisional command is delivered at once,
// once; a revision, a different settled outcome and a refusal are delivered as events, never by
// waiting for finality. Against a fake history and against a real page log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { readHistoryEvents, decodeHistoryEventsCursor, type HistoryCommand, type HistoryCommandPart, type HistoryPage } from '../../contract/history-events.ts';
import { admissionExtensions } from '../../session/log-admission.ts';
import { BASE, openLogPage, pageHost } from './helpers/log-page-host.ts';

interface FakeHistoryEntry {
  t: number;
  factId: string;
  final: boolean;
  outcome: NonNullable<HistoryCommandPart['outcome']>;
}

/** A history over `log` (commands with `t`, `factId`, `final`, `outcome`), with place cursors like Chronolog's. */
function fakeHistory(log: FakeHistoryEntry[]) {
  const place = (c: FakeHistoryEntry): string => `${String(c.t).padStart(12, '0')}:${c.factId}`;
  return {
    async history({ final = false, cursor, limit = 50 }: { final?: boolean; cursor?: string | null; limit?: number } = {}): Promise<HistoryPage> {
      const after = cursor ?? '';
      const listed = log.filter(c => place(c) > after && (!final || c.final)).sort((a, b) => place(a) < place(b) ? -1 : 1);
      // Chronolog lists final commands first, then the provisional ones; a final page stops at the first provisional
      const run = final ? listed : [...listed.filter(c => c.final), ...listed.filter(c => !c.final)];
      const page = run.slice(0, limit);
      const finals = page.filter(c => c.final);
      const last = final || page.every(c => c.final) ? page.at(-1) : finals.at(-1);
      return {
        commands: page.map(c => ({ domain: 'd', factId: c.factId, authorHex: 'a', authorTimeMs: c.t, final: c.final, parts: [{ kind: 'command', topic: 'notes', outcome: c.outcome }] })),
        next: last ? place(last) : after, more: run.length > limit,
      };
    },
  };
}
const ids = (page: { commands: readonly (HistoryCommand & { readonly revised?: boolean; readonly refused?: boolean })[] }): string[] =>
  page.commands.map(c => `${c.factId}:${c.final ? 'final' : 'pending'}${c.revised ? ':revised' : ''}${c.refused ? ':refused' : ''}:${c.parts[0]?.outcome ?? '-'}`);

test('a provisional command is delivered once, at once; a revision, another settled outcome and a refusal are events', async () => {
  const log: FakeHistoryEntry[] = [
    { t: 1, factId: 'a', final: true, outcome: 'accepted' },
    { t: 2, factId: 'b', final: false, outcome: 'accepted' },
    { t: 3, factId: 'c', final: false, outcome: 'accepted' },
    { t: 4, factId: 'x', final: false, outcome: 'accepted' },
  ];
  const session = fakeHistory(log);
  let page = await readHistoryEvents(session);
  assert.deepEqual(ids(page), ['a:final:accepted', 'b:pending:accepted', 'c:pending:accepted', 'x:pending:accepted']);
  assert.equal(page.more, false);
  // Nothing changed: nothing again
  page = await readHistoryEvents(session, { cursor: page.next });
  assert.deepEqual(ids(page), []);
  // b settles as delivered (nothing), c is revised in the fold, x is refused, d arrives
  log[1].final = true;
  log[2].outcome = 'rejected';
  log.splice(3, 1);
  log.push({ t: 5, factId: 'd', final: false, outcome: 'accepted' });
  page = await readHistoryEvents(session, { cursor: page.next });
  assert.deepEqual(ids(page), ['c:pending:revised:rejected', 'd:pending:accepted', 'x:pending:refused:-']);
  // c settles accepted after all (another outcome than the last delivered); d settles as delivered
  log[2].outcome = 'accepted';
  log[2].final = true;
  log[3].final = true;
  page = await readHistoryEvents(session, { cursor: page.next });
  assert.deepEqual(ids(page), ['c:final:revised:accepted']);
  assert.deepEqual([...decodeHistoryEventsCursor(page.next).pending.keys()], []);
  page = await readHistoryEvents(session, { cursor: page.next });
  assert.deepEqual(ids(page), []);
});

test('pages hold to the limit and lose nothing; a foreign cursor is refused', async () => {
  const log: FakeHistoryEntry[] = Array.from({ length: 7 }, (_, i) => ({ t: i + 1, factId: `f${i}`, final: i < 3, outcome: 'accepted' }));
  const session = fakeHistory(log);
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await readHistoryEvents(session, { cursor, limit: 2 });
    assert.ok(page.commands.length <= 2);
    seen.push(...ids(page));
    cursor = page.next;
    if (!page.more) break;
  }
  assert.deepEqual(seen, ['f0:final:accepted', 'f1:final:accepted', 'f2:final:accepted', 'f3:pending:accepted', 'f4:pending:accepted', 'f5:pending:accepted', 'f6:pending:accepted']);
  await assert.rejects(readHistoryEvents(session, { cursor: 'not-ours' }), { code: 'HISTORY_CURSOR_INVALID' });
});

test('on a page log, a write is an event as soon as it is folded, and a refused write (a ban the writer had not heard of) arrives as refused', { timeout: 120_000 }, async () => {
  const guestImports = { 'app/book': `export default { reduce(s, tx) { return { ok: true, state: [...(Array.isArray(s) ? s : []), String(tx.payload.text)] }; }, query(s) { return s; } };` };
  const guestTopics = { book: { module: 'app/book', initialState: [] } };
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  // A window far longer than the test: nothing it sees is final unless it was before the writes
  const settlement = { quietMs: 600_000, intervalMs: 20 };
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, settlement });
  const admission = admissionExtensions(owner.app).methods;
  await admission['admission.access']('write');
  await new Promise(r => setTimeout(r, 2));
  let page = await readHistoryEvents(owner.app, { topics: ['book'] });
  assert.deepEqual(page.commands, []);

  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:visitor'), builtins, syncIntervalMs: 0, settlement });
  const first = await visitor.app.write('book', 'sign', { text: 'one' });
  await first.materialized();
  // The visitor's own view: its write is an event at once, not final
  let mine = await readHistoryEvents(visitor.app, { topics: ['book'] });
  assert.deepEqual(mine.commands.map(c => [c.factId, c.final, c.parts[0].outcome]), [[first.id, false, 'accepted']]);
  await visitor.app.sync();
  await owner.app.sync();
  page = await readHistoryEvents(owner.app, { topics: ['book'], cursor: page.next });
  assert.deepEqual(page.commands.map(c => [c.factId, c.final, c.parts[0].outcome]), [[first.id, false, 'accepted']]);

  // Banned meanwhile (the visitor has not heard): its next write folds here and is an event at once,
  // then the service refuses it, and the refusal is an event too
  await admission['admission.ban']({ subject: 'account:acct:visitor' });
  const second = await visitor.app.write('book', 'sign', { text: 'two' });
  await second.materialized();
  mine = await readHistoryEvents(visitor.app, { topics: ['book'], cursor: mine.next });
  assert.deepEqual(mine.commands.map(c => [c.factId, c.final, c.parts[0].outcome]), [[second.id, false, 'accepted']]);
  await visitor.app.sync();
  assert.equal((await second.inspect()).status, 'refused');
  mine = await readHistoryEvents(visitor.app, { topics: ['book'], cursor: mine.next });
  assert.deepEqual(mine.commands.map(c => [c.factId, c.final, c.refused === true]), [[second.id, false, true]]);
  mine = await readHistoryEvents(visitor.app, { topics: ['book'], cursor: mine.next });
  assert.deepEqual(mine.commands, []);
  assert.equal((await owner.app.query('book', null)).length, 1);
  await Promise.all([visitor.app.close(), owner.app.close()]);
});
