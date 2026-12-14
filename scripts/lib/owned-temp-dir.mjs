// A temporary directory a script owns for as long as its process runs, removed on every way out.
//
// `ownedTempDir(prefix)` makes `<TMPDIR>/<prefix><pid>-XXXXXX` and removes it when the process
// exits: normally, through process.exit, from an uncaught error, or on SIGINT, SIGTERM or SIGHUP
// (which then end the process, unless the script handles that signal itself and exits on its own).
// A process killed outright (SIGKILL, a crashed parent) cannot clean up: the next script that asks
// for a directory with the same prefix removes those of processes that are gone.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIGNAL_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

/** Removes the `<prefix><pid>-*` directories under `base` whose process has ended; returns their names. */
export function sweepStale(prefix, { base = tmpdir(), isAlive = alive } = {}) {
  const swept = [];
  for (const name of readdirSync(base)) {
    const match = name.startsWith(prefix) && /^(\d+)-/.exec(name.slice(prefix.length));
    if (!match || Number(match[1]) === process.pid || isAlive(Number(match[1]))) continue;
    rmSync(join(base, name), { recursive: true, force: true });
    swept.push(name);
  }
  return swept;
}

/**
 * A fresh directory `<TMPDIR>/<prefix><pid>-XXXXXX`, removed when this process ends (kept with
 * `keep: true`, for a run someone wants to inspect).
 */
export function ownedTempDir(prefix, { keep = false } = {}) {
  sweepStale(prefix);
  const dir = mkdtempSync(join(tmpdir(), `${prefix}${process.pid}-`));
  if (keep) return dir;
  const remove = () => rmSync(dir, { recursive: true, force: true });
  process.once('exit', remove);
  for (const [signal, code] of Object.entries(SIGNAL_CODES)) {
    const onSignal = () => {
      // A script with its own handler for this signal decides when to exit (and 'exit' removes the directory)
      if (process.listenerCount(signal) === 0) process.exit(code);
    };
    process.once(signal, onSignal);
  }
  return dir;
}
