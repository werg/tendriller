// One line in a page's own shell, for the command tools (command-line.ts), wherever they run: what it answered, what it
// changed and whether that was kept. It is tried first and written only if it changes something. One that asks for a
// command of `tendril` ends there and says so, and is run again with the answer. Chronolog's OS library comes with the
// call, since no page loads it for this.
import type { ShellAsks, ShellInput, ShellRun } from './command-line.ts';
import { Refusal } from './error-codes.ts';
import type { GivenAnswer, OutsideRequest } from './os-run.ts';
import { TENDRIL_FUNCTION, TENDRIL_ORIGIN } from './os-tendril.ts';

type OsRun = typeof import('./os-run.ts');
type OsApp = Parameters<OsRun['submitRun']>[0];
/** A run as the page's OS records it: output too long for the record is fetched. */
interface RunResult { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly cwd: string; readonly stdoutRef?: never; readonly stderrRef?: never }

export interface ShellLine extends ShellInput {
  readonly topic: string;
  readonly signal?: AbortSignal;
}

/** A program of the line asks for a command of `tendril`: whoever sent the line answers. */
class Asks extends Error {
  readonly request: OutsideRequest;
  constructor(request: OutsideRequest) { super('ASKS'); this.request = request; }
}

/** Run a line on the page's OS, and keep what it changed, if `keep`. */
export async function runShellLine(app: object, { topic, cmd, cwd, stdin, keep, answers: earlier = [], answer, signal }: ShellLine): Promise<ShellRun | ShellAsks> {
  const os = app as OsApp;
  const [{ givenAnswer, osWriteCapability, submitRun }, { readRunOutput }] = await Promise.all([import('./os-run.ts'), import('@chronolog/wasm-os/run-output')]);
  const answers = [...earlier] as GivenAnswer[];
  if (answer) answers.push(await givenAnswer(os, topic, answer.to, { status: 200, body: new TextEncoder().encode(answer.body) }));
  const writes = await osWriteCapability(os, topic, null);
  try {
    const done = await submitRun(os, {
      operationId: `shell.${crypto.randomUUID()}`,
      updates: [{
        topic, command: 'run', input: {
          command: { cmd: TENDRIL_FUNCTION + cmd, ...(cwd === undefined ? {} : { cwd }), ...(stdin === undefined ? {} : { stdin }) },
          ...(writes.length > 0 ? { writes } : {}),
        },
      }],
      ...(signal === undefined ? {} : { signal }),
    }, {
      preview: !keep, answers,
      outside: async request => {
        if (new URL(request.url).origin === TENDRIL_ORIGIN) throw new Asks(request);
        return { error: 'offline' };
      },
    });
    const record = done.record as { result?: RunResult | null; wrote?: readonly string[] } | null;
    if (!record?.result) throw new Refusal(409, 'command_refused', `The page refused the command: ${done.reason ?? 'no reason given'}. Nothing was changed.`);
    const { exitCode, stdout, stderr, cwd: ended } = await readRunOutput(os, record.result);
    const changes = done.stored || done.outcomes.some(({ applies }) => (applies?.length ?? 0) > 0);
    return { exitCode: exitCode ?? 1, stdout, stderr, cwd: ended, changes, files: (record.wrote ?? []).filter(path => !path.includes('/.git/')).map(path => `/mnt${path}`), kept: done.stored };
  } catch (error) {
    if (!(error instanceof Asks)) throw error;
    const { digest, method, url, body } = error.request;
    return { asks: { digest, method, url, body: new TextDecoder().decode(body) }, answers };
  }
}
