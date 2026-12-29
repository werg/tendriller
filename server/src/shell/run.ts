// One command line in a page's own shell, for a hosted session whose programs run in the shell
// runner Worker (lane.ts). It is tried before it is written: a write whose run ends without an
// answer would stand in the page's log, and hold it up, until somebody takes it back.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { readRunOutput } from '@chronolog/wasm-os/run-output';
import { osWriteCapability, submitRun } from '../../../contract/os-run.ts';
import { withStops } from '../../../contract/page-stops.ts';
import { HttpError } from '../http.ts';
import type { ShellRun } from '../mcp-commands.ts';

type OsApp = Parameters<typeof submitRun>[0];
/** A run as the page's OS records it: output too long for the record is fetched. */
interface RunResult { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly cwd: string; readonly stdoutRef?: never; readonly stderrRef?: never }

/** What the gateway asks a page for, to run a line in its shell. No tool has this name: it is not for a client to call. */
export const SHELL_METHOD = 'shell/run';
export const SHELL_TIMEOUT_MS = 20_000;

export interface ShellRunOptions {
  readonly topic: string;
  readonly cmd: string;
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined;
  /** Whether what it changes stays. */
  readonly keep: boolean;
  /** How long it may take, in ms. */
  readonly timeoutMs: number;
}

const LATER_SESSIONS = '0'.repeat(64) as Parameters<LogApplicationSession['session']['claimsAsked']>[0];

const NOT_HERE = 'Run it on a device of the page instead: `tendril os exec` with the CLI, or a terminal on the page.';

export const NO_SHELL_ON_PAGE = 'This page has no shell yet: it gets one when somebody opens it in a browser. tendril commands work without it, such as tendril source read and tendril source commit.';

/** Why a run ended without an answer, in words; null where that says nothing about the command. */
function refusal(error: unknown): string | null {
  const causes: string[] = [];
  for (let at: unknown = error; at instanceof Error && causes.length < 8; at = at.cause) causes.push(at.message);
  const said = causes.join('\n');
  if (/code generation disallowed/iu.test(said)) {
    return `This address runs the page's shell and its programs for text and files (grep, sed, awk, jq, rg, git, tar), in the version that a browser last gave the page. The command needs another program, such as Python, sqlite3 or an installed one, or the page's own programs are older: opening the page once in a browser updates them. ${NOT_HERE}`;
  }
  if (/memory/iu.test(said)) return `The command needs more memory than a command may have here. ${NOT_HERE}`;
  if (/abort|timed? ?out/iu.test(said)) return `The command took longer than one may take here. ${NOT_HERE}`;
  return null;
}

/**
 * Sign what the commands of this session came to, so that the next one, which runs nothing it finds in the log, takes it from there.
 * Chronolog leaves out what a device runs sooner than it fetches, unless somebody waits who cannot run it: this server's own sessions do.
 */
async function signResults(app: LogApplicationSession): Promise<void> {
  app.session.claimsAsked(LATER_SESSIONS, { runs: false, signers: 1, of: null });
  await app.session.publishAttestations();
  await app.sync();
}

/** Run `cmd` on the page's OS and keep what it changed, if `keep`. */
export async function runPageShell(app: LogApplicationSession, { topic, cmd, cwd, stdin, keep, timeoutMs }: ShellRunOptions): Promise<ShellRun> {
  const os = app as unknown as OsApp;
  const writes = await osWriteCapability(os, topic, null);
  const run = (preview: boolean, operationId: string) => submitRun(os, {
    operationId,
    updates: [{
      topic, command: 'run', input: {
        command: { cmd, ...(cwd === undefined ? {} : { cwd }), ...(stdin === undefined ? {} : { stdin }) },
        ...(writes.length > 0 ? { writes } : {}),
      },
    }],
    signal: AbortSignal.timeout(timeoutMs),
  }, { preview });
  const answer = async (done: Awaited<ReturnType<typeof run>>): Promise<ShellRun> => {
    const record = done.record as { result?: RunResult | null; wrote?: readonly string[] } | null;
    if (!record?.result) throw new HttpError(409, 'command_refused', `The page refused the command: ${done.reason ?? 'no reason given'}. Nothing was changed.`);
    const { exitCode, stdout, stderr, cwd: ended } = await readRunOutput(os, record.result);
    const changes = done.stored || done.outcomes.some(({ applies }) => (applies?.length ?? 0) > 0);
    return { exitCode: exitCode ?? 1, stdout, stderr, cwd: ended, changes, files: (record.wrote ?? []).filter(path => !path.includes('/.git/')).map(path => `/mnt${path}`), kept: done.stored };
  };

  const operationId = `shell.${crypto.randomUUID()}`;
  let tried;
  try { tried = await answer(await run(true, operationId)); }
  catch (error) {
    const why = refusal(error);
    throw why === null ? error : new HttpError(409, 'needs_own_device', `${why} Nothing was changed.`);
  }
  if (!keep || !tried.changes) return tried;
  const before = new Set((await withStops(app).stopped.list()).map(({ factId }) => factId));
  try {
    const kept = await answer(await run(false, operationId));
    await signResults(app);
    return kept;
  }
  catch (error) {
    // The page changed in between and the command, stored by now, came to something else: it goes, or the page would wait for it
    const stopped = withStops(app).stopped;
    for (const { factId, author, takeBack } of await stopped.list()) {
      if (factId !== null && author?.you && takeBack.allowed && !before.has(factId)) await stopped.takeBack(factId, { confirmed: true });
    }
    const why = refusal(error);
    throw why === null ? error : new HttpError(409, 'needs_own_device', `${why} Nothing was changed.`);
  }
}
