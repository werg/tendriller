// The command journal (domain.ts `journalSource`) folded directly: a line names the fact that ran
// its command (`factId`, as history names it) beside the write's own id (`opId`, which finds the
// OS's kept result).
import test from 'node:test';
import assert from 'node:assert/strict';
import { journalSource } from '../../docs/tutorial/templates/desktop/domain.ts';
import { resultMoment } from '../../docs/tutorial/shared/helpers/trust.ts';

interface JournalRow {
  factId: string;
  opId: string;
  command: { cmd?: string; argv?: string[]; cwd: string };
}

interface JournalState {
  rows: JournalRow[];
}

interface JournalReduceResult {
  ok: boolean;
  code?: string;
  state: JournalState[];
}

interface JournalReducer {
  reduce(state: JournalState[] | null, tx: unknown, ctx: unknown): JournalReduceResult;
}

const journal = ((await import('data:text/javascript,' + encodeURIComponent(journalSource))) as { default: JournalReducer }).default;
const opId = 'a'.repeat(64), factId = 'f'.repeat(64);
const run = (row: unknown): JournalReduceResult => journal.reduce(null, {
  opId, factId, operationId: 'ls-1', author: 'b'.repeat(64), payload: { command: 'record', arguments: { stream: 'term' } }, updateIndex: 1,
  updates: [{ topic: 'os/desktop' }, { topic: 'os/journals' }],
}, {
  config: { topic: 'os/desktop', drive: 'vfs' },
  resultOf: (i: number) => (i === 0 ? row : null),
});
const osRow = (extra?: Record<string, unknown>) => ({
  opId, user: 'ada', command: { cmd: 'ls', cwd: '/mnt' },
  result: { cwd: '/mnt', stdout: 'notes.txt\n', stderr: '', exitCode: 0 }, ...extra,
});

test('a journal line names the fact that ran its command, and its moment link opens that fact', () => {
  const folded = run(osRow());
  assert.equal(folded.ok, true, folded.code);
  const [line] = folded.state[0].rows;
  assert.equal(line.factId, factId, 'a journal line keeps the fact id of its run');
  assert.equal(line.opId, opId, "and its write's own id, which finds the OS's kept result");
  assert.deepEqual(resultMoment(line, { window: 'term' }), { at: factId, window: 'term' });
});

test('a record is refused unless the update before it in the same write is the run it records', () => {
  for (const row of [null, osRow({ opId: '' }), osRow({ factId: 'c'.repeat(64) }), osRow({ command: { cwd: '/mnt' } }), osRow({ command: { argv: [], cwd: '/mnt' } })]) {
    assert.deepEqual(run(row), { ok: false, code: 'journal:unmatched' });
  }
});

test('a program started by its words is recorded as the line that would start it', () => {
  const folded = run(osRow({ command: { argv: ['node', 'ask me.js', "it's", '--n=1'], cwd: '/mnt' } }));
  assert.equal(folded.ok, true, folded.code);
  assert.deepEqual(folded.state[0].rows[0].command, { cmd: "node 'ask me.js' 'it'\\''s' --n=1", cwd: '/mnt' });
});

test('a line whose run lacked the packages it installs is recorded once, by the write that brings them', () => {
  const lacked = run(osRow({ command: { cmd: 'pkg add figlet', cwd: '/mnt' }, brings: ['cas:sha256-' + '1'.repeat(64)], result: { cwd: '/mnt', stdout: '', stderr: '', exitCode: null } }));
  assert.equal(lacked.ok, true, lacked.code);
  assert.deepEqual(lacked.state, []);
});
