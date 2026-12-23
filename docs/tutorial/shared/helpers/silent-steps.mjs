// A program that computes without end would be stepped without end, and what each step computed is
// kept in the log. So after many steps in a row of which nothing is to be seen, a device stops
// stepping the program by itself, and the person says whether it goes on. The device counts the
// steps it submitted: nothing of this is in the log, and no timer runs.
import { outputLength } from '@chronolog/wasm-os/run-output';

/** @typedef {Partial<import('@chronolog/wasm-os/shapes').ProcRecord>} Proc */

/**
 * Steps in a row, of up to 1e9 instructions each. The longest silent work we measured (evaluating a
 * large Nix package) takes about 60, a big compilation 20. An endless loop gets here after 20
 * minutes with 50 MB kept if it changes little memory, and after 3 hours with 4 GB if it rewrites
 * 16 MB in each step.
 */
export const SILENT_STEPS = 2000;

/** A process, named for a watch. @param {{ isLocal?: boolean, procTopic?: string }} tree @param {string} pid */
export const silenceKey = (tree, pid) => `${tree.isLocal ? 'private' : 'shared'}/${tree.procTopic}/${pid}`;

/** What a program did that shows, or null for one that waits or ended. @param {Proc} proc */
const visible = proc => proc.status !== 'yielded' ? null : JSON.stringify([
  proc.incarnation, outputLength(proc), proc.stderrBytes ?? proc.stderr?.length, proc.frame?.count, proc.children?.length,
  proc.lastInput, proc.inbox?.length, proc.tty?.cols, proc.tty?.rows]);

/** Steps and time since anything showed, and all the instructions the program ran. @typedef {{ steps: number, ms: number, instructions: number }} SilentCost */

/** What a person is told of a paused program. @param {SilentCost | null} cost */
export function silentWords(cost) {
  if (!cost) return 'This program has been computing for a while without any output.';
  const minutes = Math.round(cost.ms / 60_000);
  const time = minutes < 1 ? 'less than a minute' : minutes === 1 ? '1 minute' : minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
  const billions = Math.round(cost.instructions / 1e9);
  return `This program has been computing for ${time} without any output. So far it took ${cost.steps.toLocaleString('en')} steps${billions >= 1 ? ` and ${billions.toLocaleString('en')} billion instructions` : ''}; each step is kept.`;
}

/** @typedef {ReturnType<typeof createSilenceWatch>} SilenceWatch */
/** @param {{ limit?: number, unseen?: (key: string) => unknown }} [options] `unseen`: a program paused, and no listener answered that it shows this */
export function createSilenceWatch({ limit = SILENT_STEPS, unseen = () => {} } = {}) {
  /** `steps` since it was last told to go on, `silent` since anything showed. @type {Map<string, { seen: string, steps: number, silent: number, sinceMs: number, proc: Proc, paused: boolean }>} */
  const programs = new Map();
  /** @type {Set<(key: string, paused: boolean) => unknown>} */
  const listeners = new Set();
  const tell = (/** @type {string} */ key, /** @type {boolean} */ paused) => {
    const shown = [...listeners].map(listener => listener(key, paused));
    if (paused && !shown.includes(true)) unseen(key);
  };
  return {
    /** Whether this device still steps the program by itself. Ask with its latest record before each step. */
    mayStep(/** @type {string} */ key, /** @type {Proc} */ proc) {
      const seen = visible(proc), known = programs.get(key);
      if (seen === null || known?.seen !== seen) {
        if (seen === null) programs.delete(key);
        else programs.set(key, { seen, steps: 0, silent: 0, sinceMs: proc.lastTimeMs ?? 0, proc, paused: false });
        if (known?.paused) tell(key, false);
        return true;
      }
      known.proc = proc;
      if (known.steps < limit) return true;
      if (!known.paused) {
        known.paused = true;
        tell(key, true);
      }
      return false;
    },
    /** This device stepped the program. @param {string} key @param {{ readonly savedFiles?: boolean } | null | undefined} result the step's */
    stepped(key, result) {
      const known = programs.get(key);
      if (!known) return;
      if (result?.savedFiles) programs.delete(key);
      else {
        known.steps++;
        known.silent++;
      }
    },
    paused: (/** @type {string} */ key) => programs.get(key)?.paused === true,
    /** What the program has cost since anything showed. @returns {SilentCost | null} */
    cost(/** @type {string} */ key) {
      const known = programs.get(key);
      return known ? { steps: known.silent, ms: Math.max(0, (known.proc.lastTimeMs ?? 0) - known.sinceMs), instructions: Number(known.proc.fuelUsed ?? 0) } : null;
    },
    /** The same number of steps again. */
    goOn(/** @type {string} */ key) {
      const known = programs.get(key);
      if (!known?.paused) return;
      known.steps = 0;
      known.paused = false;
      tell(key, false);
    },
    /** @param {(key: string, paused: boolean) => unknown} listener @returns {() => void} ends it */
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
