// What a page adds to Chronolog OS's own process commands: a refusal that knows its operation, and windows that begin with a process.
import type { SettledWrite } from '@chronolog/wasm-os/operation';
import type { CommandUpdate, OsApp } from '@chronolog/wasm-os/shapes';
import { launchUpdates, type LaunchOptions } from '@chronolog/wasm-os/jobs';
import { processRefusal } from '@chronolog/wasm-os/proc-interactions';

export { roomProcessPermissions } from '@chronolog/wasm-os/proc-interactions';

/**
 * The error for a write the log refused: processRefusal's (`outcome: 'rejected'`, the refusal code
 * as its message), carrying where it came from: `operation`, the write the session returned, and
 * `verdict`, its `materialized()` outcome. A page that tells refusals as they come can then
 * recognise one it told already (the Desktop's refused-writes.mjs alreadyTold).
 */
export function writeRefusal(
  verdict: Partial<SettledWrite> | null | undefined,
  { operation = null, fallback = 'refused' }: { operation?: unknown; fallback?: string } = {},
): Error & { outcome: 'rejected'; verdict: Partial<SettledWrite> | null; operation: unknown } {
  return Object.assign(processRefusal(verdict?.rejectionCode ?? fallback), { verdict: verdict ?? null, operation });
}

// A process and its initial window have one fate.
/**
 * @param window `openWindow`'s arguments.
 */
export async function submitProcessWindow(
  session: Required<Pick<OsApp, 'submit' | 'simulate'>>,
  proc: CommandUpdate,
  window: Record<string, unknown>,
  operationId: string,
) {
  const open = { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: window } };
  const ref = await session.submit({ operationId, updates: [proc, open] });
  // A session's handle answers by `materialized`; a branch's answer is itself the outcome
  const result = (await (ref as { materialized: () => Promise<unknown> }).materialized()) as SettledWrite;
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw writeRefusal(result, { operation: ref, fallback: 'Shared app creation was refused.' });
  }
  return result;
}

/** A window to open with a job. */
export interface JobWindow {
  id: string;
  title: string;
}

export type TerminalJobUpdatesInput = Omit<LaunchOptions, 'name' | 'procs'> & {
  /** The OS's topic, `os/<name>`. */
  topic: string;
  procTopic?: string;
  win?: JobWindow | null;
  expectedPid?: string;
  /** Optional `/tmp` snapshot (`chronolog-proc-tmp/v4`) to hydrate before the first quantum. */
  tmpRoot?: string | null;
  /** Persist `/tmp` on exit into `proc.tmpRoot`. */
  persistTmp?: boolean;
};

/**
 * Build a foreground job's updates (`launchUpdates`: `os/<name> exec` and the process's `start`),
 * with an optional `wm openWindow`.
 */
export function terminalJobUpdates({ topic, procTopic, win, expectedPid, ...launch }: TerminalJobUpdatesInput) {
  const updates = launchUpdates({ ...launch, name: topic.replace(/^os\//u, ''), ...(procTopic !== undefined && { procs: procTopic }) } as LaunchOptions);
  return win
    ? [...updates, { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: {
      id: win.id, title: win.title, kind: 'terminal', pid: launch.pid, appName: (launch.argv[0] ?? '').slice(0, 64),
      ...(expectedPid !== undefined && { expectedPid }),
    } } }]
    : updates;
}
