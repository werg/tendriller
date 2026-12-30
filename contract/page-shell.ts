// One line in a page's own shell, for the command tools (command-line.ts), wherever they run: what it answered, what it
// changed and whether that was kept. Chronolog's OS library comes with the call, since no page loads it for this.
import type { ShellRun } from './command-line.ts';
import { Refusal } from './error-codes.ts';

type OsRun = typeof import('./os-run.ts');
type OsApp = Parameters<OsRun['submitRun']>[0];
/** A run as the page's OS records it: output too long for the record is fetched. */
interface RunResult { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly cwd: string; readonly stdoutRef?: never; readonly stderrRef?: never }

export interface ShellLine {
  readonly topic: string;
  readonly cmd: string;
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined;
  readonly signal?: AbortSignal;
}

/** Run `line` on the page's OS. With `preview` it is only tried: nothing of it is written. */
export async function runShellLine(app: object, { topic, cmd, cwd, stdin, signal }: ShellLine, { preview, operationId = `shell.${crypto.randomUUID()}` }: { readonly preview: boolean; readonly operationId?: string }): Promise<ShellRun> {
  const os = app as OsApp;
  const [{ osWriteCapability, submitRun }, { readRunOutput }] = await Promise.all([import('./os-run.ts'), import('@chronolog/wasm-os/run-output')]);
  const writes = await osWriteCapability(os, topic, null);
  const done = await submitRun(os, {
    operationId,
    updates: [{
      topic, command: 'run', input: {
        command: { cmd, ...(cwd === undefined ? {} : { cwd }), ...(stdin === undefined ? {} : { stdin }) },
        ...(writes.length > 0 ? { writes } : {}),
      },
    }],
    ...(signal === undefined ? {} : { signal }),
  }, { preview });
  const record = done.record as { result?: RunResult | null; wrote?: readonly string[] } | null;
  if (!record?.result) throw new Refusal(409, 'command_refused', `The page refused the command: ${done.reason ?? 'no reason given'}. Nothing was changed.`);
  const { exitCode, stdout, stderr, cwd: ended } = await readRunOutput(os, record.result);
  const changes = done.stored || done.outcomes.some(({ applies }) => (applies?.length ?? 0) > 0);
  return { exitCode: exitCode ?? 1, stdout, stderr, cwd: ended, changes, files: (record.wrote ?? []).filter(path => !path.includes('/.git/')).map(path => `/mnt${path}`), kept: done.stored };
}
