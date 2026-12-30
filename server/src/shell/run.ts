// One command line in a page's own shell, for a hosted session whose programs run in the shell
// runner Worker (lane.ts). It is tried before it is written: a write whose run ends without an
// answer would stand in the page's log, and hold it up, until somebody takes it back.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { ShellRun } from '../../../contract/command-line.ts';
import { runShellLine, type ShellLine } from '../../../contract/page-shell.ts';
import { withStops } from '../../../contract/page-stops.ts';
import { HttpError } from '../http.ts';

/** What the gateway asks a page for, to run a line in its shell. No tool has this name: it is not for a client to call. */
export const SHELL_METHOD = 'shell/run';
export const SHELL_TIMEOUT_MS = 20_000;

export interface ShellRunOptions extends Omit<ShellLine, 'signal'> {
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
export async function runPageShell(app: LogApplicationSession, { keep, timeoutMs, ...line }: ShellRunOptions): Promise<ShellRun> {
  const run = (preview: boolean): Promise<ShellRun> => runShellLine(app, { ...line, signal: AbortSignal.timeout(timeoutMs) }, { preview, operationId });
  const operationId = `shell.${crypto.randomUUID()}`;
  let tried;
  try { tried = await run(true); }
  catch (error) {
    const why = refusal(error);
    throw why === null ? error : new HttpError(409, 'needs_own_device', `${why} Nothing was changed.`);
  }
  if (!keep || !tried.changes) return tried;
  const before = new Set((await withStops(app).stopped.list()).map(({ factId }) => factId));
  try {
    const kept = await run(false);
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
