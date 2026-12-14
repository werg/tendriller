// The command journal (domain.mjs `journalSource`) folded directly: a line names the fact that ran
// its command (`factId`, as history names it) beside the write's own id (`opId`, which finds the
// OS's kept result), and a line from a run that names no fact links to no moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { journalSource } from '../../docs/tutorial/templates/desktop/domain.mjs';
import { resultMoment } from '../../docs/tutorial/shared/helpers/trust.mjs';

const journal = (await import('data:text/javascript,' + encodeURIComponent(journalSource))).default;
const opId = 'a'.repeat(64), factId = 'f'.repeat(64);
const run = (row, { driveOpId = opId } = {}) => journal.reduce(null, {
  opId, factId, operationId: 'ls-1', author: 'b'.repeat(64), payload: { command: 'record', arguments: { stream: 'term' } }, updateIndex: 2,
  updates: [{ topic: 'os/desktop' }, { topic: 'vfs', input: { command: 'applyFrom', arguments: { topic: 'os/desktop' } } }, { topic: 'os/journals' }],
}, {
  config: { topic: 'os/desktop', drive: 'vfs' },
  topic: name => (name === 'os/desktop' ? { driveOutput: { opId: driveOpId }, results: [row] } : undefined),
});
const osRow = extra => ({ operationId: 'ls-1', opId, timeMs: 1000, user: 'ada', command: { cmd: 'ls', cwd: '/mnt' },
  result: { cwd: '/mnt', stdout: 'notes.txt\n', stderr: '', exitCode: 0 }, ...extra });

test('a journal line names the fact that ran its command, and its moment link opens that fact', () => {
  const folded = run(osRow({ factId }));
  assert.equal(folded.ok, true, folded.code);
  const [line] = folded.state[0].rows;
  assert.equal(line.factId, factId, 'a journal line keeps the fact id of its run');
  assert.equal(line.opId, opId, "and its write's own id, which finds the OS's kept result");
  assert.deepEqual(resultMoment(line, { window: 'term' }), { at: factId, window: 'term' });
});

test('a run that names no fact gives a line with no moment, and a record for another write is refused', () => {
  const folded = run(osRow());
  assert.equal(folded.ok, true, folded.code);
  const [line] = folded.state[0].rows;
  assert.equal(Object.hasOwn(line, 'factId'), false);
  assert.equal(resultMoment(line), null, "a line never links its write's id as a moment");
  assert.deepEqual(run(osRow({ factId }), { driveOpId: 'c'.repeat(64) }), { ok: false, code: 'journal:unmatched' });
});
