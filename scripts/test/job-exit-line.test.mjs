// A job's exit line as the terminal prints it, and the pattern the browser scenarios wait for it with
// (scripts/test/browser/job-exit.mjs). DESKTOP_MOBILE waited 60 s for `[python3-\w+] exited with
// status 7` while the screen showed `[python3-5b2db5a7-9b0b-4a94-8482-88223a9a5674] exited with
// status 7`: the job's id is a whole UUID, and `\w+` does not cross its dashes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { exitedWithStatus as exitedWithStatusImpl } from './browser/job-exit.mjs';
// A status is a number or a pattern.
const exitedWithStatus = /** @type {(program: string, status?: number | string) => ReturnType<typeof exitedWithStatusImpl>} */ (exitedWithStatusImpl);

// A job's id as shell-window.mjs's startJob makes it
const jobId = program => `${program}-${crypto.randomUUID()}`;
const exitLine = (program, status) => `[${jobId(program)}] exited with status ${status}`;

test('the terminal still names a job by its program and a whole UUID, and ends it with this line', () => {
  const source = readFileSync(new URL('../../docs/tutorial/templates/desktop/shell-window.mjs', import.meta.url), 'utf8');
  assert.match(source, /\|\| 'job'\}-\$\{crypto\.randomUUID\(\)\}`/u, 'a job id is the program, a dash and a UUID');
  assert.match(source, /`\[\$\{ended\}\] exited with status \$\{proc\.exitCode \?\? 0\}`/u, 'the exit line names the job id and the status');
});

test('the pattern DESKTOP_MOBILE waited with never matched a real exit line', () => {
  assert.equal(/\[python3-\w+\] exited with status 7/u.test(exitLine('python3', 7)), false, '\\w+ stops at the first dash of the UUID');
  assert.equal(exitedWithStatus('python3', 7).test(exitLine('python3', 7)), true);
});

test('a job that exited with the status is found in the screen, by its program', () => {
  const screen = `Shared terminal · everyone on this page sees the commands.\n${exitLine('python3', 7)}\nshared:/mnt/shared$`;
  assert.equal(exitedWithStatus('python3', 7).test(screen), true, 'python3 exited with status 7');
  assert.equal(exitedWithStatus('python3').test(screen), true, 'any status');
  assert.equal(exitedWithStatus('pip', 0).test(`${exitLine('pip', 0)}\n`), true, 'pip exited with status 0');
  assert.equal(exitedWithStatus('sqlite3', 0).test(`${exitLine('sqlite3', 0)}\n`), true, 'sqlite3 exited with status 0');
});

test('another status, another program, or a job that was stopped is not it', () => {
  const screen = `${exitLine('python3', 70)}\n[${jobId('pip')}] exited with status 7\n[${jobId('python3')}] stopped\n`;
  assert.equal(exitedWithStatus('python3', 7).test(screen), false, 'status 70 is not status 7');
  assert.equal(exitedWithStatus('python3', 7).test(`${exitLine('python3', 1)}\n`), false, 'status 1');
  assert.equal(exitedWithStatus('python3', 7).test(`${exitLine('pip', 7)}\n`), false, 'pip is not python3');
  assert.equal(exitedWithStatus('python3', 7).test(`[${jobId('python3')}] stopped\n`), false, 'a stopped job exited with no status');
  assert.equal(exitedWithStatus('python3', 7).test('python3 -c "exit(7)"  exited with status 7'), false, 'a command line says no job id');
});

test('a failure is any status from 1 up, never 0', () => {
  const failed = exitedWithStatus('pip', '[1-9]');
  assert.equal(failed.test(`${exitLine('pip', 1)}\n`), true);
  assert.equal(failed.test(`${exitLine('pip', 12)}\n`), true);
  assert.equal(failed.test(`${exitLine('pip', 0)}\n`), false, 'success is not failure');
});
