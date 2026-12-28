// A program that computes without end would be stepped without end, and what each step computed is
// kept in the log. So after many steps in a row of which nothing is to be seen, a device stops
// stepping the program by itself, and the person says whether it goes on. The device counts the
// steps it submitted: nothing of this is in the log, and no timer runs.
import { outputLength } from '@chronolog/wasm-os/run-output';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';

export type Proc = Partial<ProcRecord>;

/** Steps and time since anything showed, and all the instructions the program ran. */
export interface SilentCost {
  steps: number;
  ms: number;
  instructions: number;
}

/**
 * Steps in a row. A step is as long as a person may wait by this device's clock (4 s, from 1e9 to
 * 16e9 instructions: process-scheduler.ts), so an endless loop gets here after about two hours; what
 * it keeps is bounded by the number of steps. The longest silent work we measured (evaluating a large
 * Nix package) takes about 60e9 instructions, a big compilation 20e9.
 */
export const SILENT_STEPS = 2000;

/** A process, named for a watch. */
export const silenceKey = (tree: { isLocal?: boolean; procTopic?: string }, pid: string): string =>
  `${tree.isLocal ? 'private' : 'shared'}/${tree.procTopic}/${pid}`;

/** What a program did that shows, or null for one that waits or ended. */
const visible = (proc: Proc): string | null => proc.status !== 'yielded' ? null : JSON.stringify([
  proc.incarnation, outputLength(proc), proc.stderrBytes ?? proc.stderr?.length, proc.frame?.count, proc.children?.length,
  proc.savedStep, proc.lastInput, proc.inbox?.length, proc.tty?.cols, proc.tty?.rows]);

/** What a person is told of a paused program. */
export function silentWords(cost: SilentCost | null): string {
  if (!cost) return 'This program has been computing for a while without any output.';
  const minutes = Math.round(cost.ms / 60_000);
  const time = minutes < 1 ? 'less than a minute' : minutes === 1 ? '1 minute' : minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
  const billions = Math.round(cost.instructions / 1e9);
  return `This program has been computing for ${time} without any output. So far it took ${cost.steps.toLocaleString('en')} steps${billions >= 1 ? ` and ${billions.toLocaleString('en')} billion instructions` : ''}; each step is kept.`;
}

export type SilenceWatch = ReturnType<typeof createSilenceWatch>;

/** `unseen`: a program paused, and no listener answered that it shows this. */
export function createSilenceWatch({
  limit = SILENT_STEPS,
  unseen = () => {},
}: { limit?: number; unseen?: (key: string) => unknown } = {}) {
  /** `steps` since it was last told to go on, `silent` since anything showed. */
  const programs = new Map<string, { seen: string; steps: number; silent: number; sinceMs: number; proc: Proc; paused: boolean }>();
  const listeners = new Set<(key: string, paused: boolean) => unknown>();
  const tell = (key: string, paused: boolean) => {
    const shown = [...listeners].map(listener => listener(key, paused));
    if (paused && !shown.includes(true)) unseen(key);
  };
  return {
    /** Whether this device still steps the program by itself. Ask with its latest record before each step. */
    mayStep(key: string, proc: Proc): boolean {
      const seen = visible(proc), known = programs.get(key);
      if (seen === null || !known || known.seen !== seen) {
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
    /** This device stepped the program. */
    stepped(key: string): void {
      const known = programs.get(key);
      if (!known) return;
      known.steps++;
      known.silent++;
    },
    paused: (key: string): boolean => programs.get(key)?.paused === true,
    /** What the program has cost since anything showed. */
    cost(key: string): SilentCost | null {
      const known = programs.get(key);
      return known ? { steps: known.silent, ms: Math.max(0, (known.proc.lastTimeMs ?? 0) - known.sinceMs), instructions: Number(known.proc.fuelUsed ?? 0) } : null;
    },
    /** The same number of steps again. */
    goOn(key: string): void {
      const known = programs.get(key);
      if (!known?.paused) return;
      known.steps = 0;
      known.paused = false;
      tell(key, false);
    },
    /** Ends the subscription when called. */
    onChange(listener: (key: string, paused: boolean) => unknown): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
