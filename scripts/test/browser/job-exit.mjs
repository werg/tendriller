// The line a terminal prints when a foreground job ends (shell-window.mjs, followJob):
// `[<program>-<uuid>] exited with status <n>`. A job's id is its program's name, a dash and a
// whole UUID (startJob), so the id holds dashes: a pattern that reads it as `\w+` stops at the
// first dash and never meets the `]`, and the wait runs out although the screen shows the line.

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * A pattern for a job's exit line in a terminal screen's text. `program` is the command the job
 * runs (`python3`, `pip`, `sqlite3`); `status` is its exit code (a number, matched whole: 7 is not
 * 70) or a regular expression's source for several (`'[1-9]'`: any failure; the default: any).
 * @param {string} program
 * @param {string | number} [status]
 */
export function exitedWithStatus(program, status = '\\d+') {
  const code = typeof status === 'number' ? `${status}(?!\\d)` : status;
  return new RegExp(`\\[${escape(program)}-[\\w-]+\\] exited with status ${code}`, 'u');
}
