// The command tools of every MCP server: `read`, `change` and `manage` take a line of shell. What the page's shell
// runs goes to the page, and each `tendril` command between calls the tool behind it (tendril-commands.ts) as a
// call of that tool would, with the same scopes, rights and limits. Folder and variables go on from one part of
// the line to the next.
import { shellSteps, ShellLineError, type ShellPart, type ShellStep } from './shell-line.ts';
import { commandCall, CommandError, commandFailed, commandHelp, commandOutput, type CommandKind } from './tendril-commands.ts';

/** Commands that each tool runs. A changing tool reads too, since a line often does both. */
const RUNS: Readonly<Record<CommandKind, readonly CommandKind[]>> = { read: ['read'], change: ['read', 'change'], manage: ['read', 'manage'] };
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(Object.keys(RUNS));

/** More than this of an answer is cut: an assistant reads all it is sent. */
const OUTPUT_LIMIT = 60_000;
/** Commands of one line, each of which is a call. */
const STEP_LIMIT = 24;

export const MAX_LINE = 256 * 1024;

/** A line that ran in a page's own shell. */
export interface ShellRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The folder it ended in, where the next command goes on. */
  readonly cwd: string;
  /** Whether it changes something on the page, and the files among that. */
  readonly changes: boolean;
  readonly files: readonly string[];
  /** Whether that change was kept. */
  readonly kept: boolean;
}

/** Said where a server cannot run a page's shell. */
export const NO_SHELL = 'This server runs no page’s shell, only tendril commands (`tendril help`). Run the line on a device of the page: `tendril os exec` with the CLI, or a terminal on the page.';

export interface CommandHost {
  /** The page of the call: its id and application id, or null for a call that named none. */
  readonly page: { readonly pageId: string; readonly applicationId: string } | null;
  schemaOf(tool: string): { readonly properties: object; readonly required?: readonly string[] } | null;
  /** Call a tool of the table, which its command has by `does`; an error it answers is thrown. */
  call(tool: string, args: Record<string, unknown>, does: CommandKind): Promise<{ readonly value: unknown; readonly text: string | null }>;
  /** Run a line in the shell of the page; null where this server runs none. */
  readonly shell: ((input: { readonly cmd: string; readonly cwd?: string | undefined; readonly stdin?: string | undefined; readonly keep: boolean }) => Promise<ShellRun>) | null;
  /**
   * A tendril command that this host does its own way, such as one of the CLI on the computer it runs on, or help on
   * one; null for any other, which goes by the table.
   */
  readonly program?: (words: readonly string[], stdin: string | null) => Promise<{ readonly code: number; readonly out: string; readonly err: string } | null>;
  /** What a page or tool refused, in words for the line's own errors; null for a fault or a limit of the connection, which ends the line. */
  refusal(error: unknown): string | null;
  /** An error that stopped a line partway, in words the assistant may read. */
  fault(error: unknown): string;
}

export interface CommandLineResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Where the next line may go on. */
  readonly cwd?: string;
  /** Files of the page that the line changed. */
  readonly files?: readonly string[];
}

const RS = '\u001e', MARK = `${RS}tendril-state${RS}`;
/** Variables that each run has anew. */
const FRESH = /^declare -\S+ (?:CHRONOLOG_\w+|BASH_\w+|CONFIG_SITE|PWD|UID|USER)=.*$/gmu;

/** The shell's options that change how a line runs, as the commands that set them. */
const OPTIONS = '{ shopt -po errexit nounset noglob noclobber allexport pipefail; shopt -p nullglob dotglob globstar extglob failglob nocaseglob nocasematch; } || :';
/** `text`, after which the shell says how it ended and what it knows. */
const tellState = (text: string): string => `${text}\n__tendril=$?; printf '%s' '${MARK}'; declare -p; declare -f; ${OPTIONS}; exit $__tendril`;
/** What the shell says where it meets `tendril` itself. */
const MISSED = /tendril: (?:command )?not found/u;

/** What a tool answered, as a command prints it: its own words where it has some. */
const printed = (value: unknown, text: string | null): string => text === null ? commandOutput(value) : text.endsWith('\n') ? text : `${text}\n`;

/** `stopped`: it did not run, so nothing after it in its pipe does. */
interface Ran { readonly code: number; readonly out: string; readonly stopped?: true }

const cut = (text: string): string => text.length <= OUTPUT_LIMIT ? text
  : `${text.slice(0, OUTPUT_LIMIT)}\n… ${text.length - OUTPUT_LIMIT} more characters. Print less, for example with head, grep or jq.\n`;

/** Run `line` for the tool `kind`. What a command refuses is its exit code and its words, as in any shell. */
export async function runCommandLine(kind: CommandKind, { line, cwd, stdin }: { readonly line: string; readonly cwd?: string | undefined; readonly stdin?: string | undefined }, host: CommandHost): Promise<CommandLineResult> {
  let steps: ShellStep[];
  try { steps = shellSteps(line); }
  catch (error) {
    if (error instanceof ShellLineError) return { exitCode: 2, stdout: '', stderr: `${error.message}\n` };
    throw error;
  }
  const parts = steps.flatMap(step => step.parts);
  // A pipe makes one step of any number of commands, so both are counted
  const length = Math.max(steps.length, parts.filter(part => part.kind === 'tendril').length);
  if (length > STEP_LIMIT) return { exitCode: 2, stdout: '', stderr: `The line has ${length} commands, and may have ${STEP_LIMIT}. Send it in parts.\n` };
  const { shell } = host;
  const refusal = (error: unknown): string => {
    const said = host.refusal(error);
    if (said === null) throw error;
    return said;
  };
  // Without a shell nothing says how a test before ||, `set -e` or `$x` comes out, so nothing of such a line runs
  if (shell === null && parts.some(part => part.kind === 'shell' || part.words.some(({ text }) => text === null))) {
    return { exitCode: 126, stdout: '', stderr: `${NO_SHELL} Nothing of this line was run. (needs_own_device)\n` };
  }
  const files = new Set<string>(), several = steps.length > 1 || steps[0]!.parts.length > 1;
  let code = 0, stdout = '', stderr = '', folder = cwd, state = '', ended = false, unkept = false;
  // Calls of the line that went through
  let done = 0;
  const on = (option: string): boolean => state.split('\n').includes(`set -o ${option}`);
  /** `text`, in a shell that goes on from the parts before it: what it knows, its options and `$?`. */
  const goingOn = (text: string): string => `${state}${state || code !== 0 ? `(exit ${code}) && :\n` : ''}${text}`;

  /** `chained`: && or || takes what it comes to, so errexit leaves it be, as it does in one shell. */
  const inShell = async (text: string, input: string | null, last: boolean, alone: boolean, chained: boolean): Promise<Ran> => {
    const body = chained ? `{\n${text}\n} && :` : text;
    const cmd = goingOn(several && !last ? tellState(body) : body);
    let ran: ShellRun;
    try { ran = await shell!({ cmd, cwd: folder, ...(input === null ? {} : { stdin: input }), keep: kind === 'change' }); }
    catch (error) {
      stderr += `${refusal(error)}\n`;
      // Nothing says how it would have ended, so nothing after it runs, whether for && or for ||
      ended = true;
      return { code: 126, out: '', stopped: true };
    }
    done++;
    if (ran.changes && !ran.kept) unkept = true;
    if (ran.kept) for (const file of ran.files) files.add(file);
    folder = ran.cwd;
    stderr += ran.stderr;
    let out = ran.stdout;
    if (several && !last) {
      const at = out.lastIndexOf(MARK);
      // `exit` ends the line, but in a pipe only its own part, which also keeps its variables and options to itself
      if (at < 0) ended = alone;
      else {
        if (alone) state = `${out.slice(at + MARK.length).replace(FRESH, '').replace(/^declare \S+ __tendril=.*$/mu, '').replace(/\n{2,}/gu, '\n').trim()}\n`;
        out = out.slice(0, at);
      }
    }
    // `command tendril`, `eval` and such: nothing after it may run as if that command had failed, or worked
    if (several && MISSED.test(ran.stderr)) {
      ended = true;
      return { code: 126, out, stopped: true };
    }
    return { code: ran.exitCode, out };
  };

  const runTendril = async (part: Extract<ShellPart, { kind: 'tendril' }>, input: string | null): Promise<Ran> => {
    const said = (exit: number, words: string): Ran => {
      if (part.errors === 'join') return { code: exit, out: `${words}\n` };
      if (part.errors === 'show') stderr += `${words}\n`;
      return { code: exit, out: '' };
    };
    let words = part.words.map(({ text }) => text ?? '');
    if (part.words.some(({ text }) => text === null)) {
      let ran: ShellRun;
      try { ran = await shell!({ cmd: goingOn(`printf '%s${RS}' ${part.words.map(({ raw }) => raw).join(' ')}`), cwd: folder, keep: false }); }
      catch (error) {
        ended = true;
        return { ...said(126, refusal(error)), stopped: true };
      }
      // A word the shell cannot say ends a shell's script too
      if (ran.exitCode !== 0) {
        ended = true;
        return { ...said(ran.exitCode, ran.stderr.trimEnd()), stopped: true };
      }
      stderr += ran.stderr;
      words = ran.stdout.split(RS).slice(0, -1);
    }
    const own = await host.program?.(words, input) ?? null;
    if (own !== null) {
      done++;
      if (part.errors === 'join') return { code: own.code, out: own.out + own.err };
      if (part.errors === 'show') stderr += own.err;
      return { code: own.code, out: own.out };
    }
    const helps = words[0] === 'help' || words.length === 0 ? words.slice(1) : words.some(word => word === '--help' || word === '-h') ? words.filter(word => !word.startsWith('-')) : null;
    if (helps !== null) return { code: 0, out: `${commandHelp(helps, tool => host.schemaOf(tool))}\n` };
    try {
      const { tool, args, command } = commandCall(words, {
        stdin: input, pageId: host.page?.pageId ?? null, applicationId: host.page?.applicationId ?? null,
        runs: RUNS[kind], schemaOf: tool => host.schemaOf(tool), newId: () => `mcp.${crypto.randomUUID()}`,
      });
      const { value, text } = await host.call(tool, args, command.does);
      done++;
      // An answer that says what is wrong is a failure too: `tendril page check && …`
      return { code: commandFailed(value) ? 1 : 0, out: printed(value, text) };
    } catch (error) {
      if (error instanceof CommandError) return said(2, `tendril: ${error.message}`);
      return said(1, `tendril: ${refusal(error)}`);
    }
  };

  for (const [index, { when, parts }] of steps.entries()) {
    if (ended) break;
    if (when === 'ok' && code !== 0 || when === 'failed' && code === 0) continue;
    const chained = steps[index + 1] !== undefined && steps[index + 1]!.when !== 'always';
    // `exit`: what the last command of the pipe came to; `failed`: the last that failed, which pipefail takes
    let piped: string | null = index === 0 ? stdin ?? null : null, exit = 0, failed = 0, unread = 0;
    for (const [at, part] of parts.entries()) {
      const redirect = part.kind === 'shell' ? part.redirect : undefined;
      let step: Ran;
      try {
        // A command whose input cannot be read does not run
        step = part.kind === 'shell' ? await inShell(part.text, piped, index === steps.length - 1 && at === parts.length - 1, parts.length === 1, chained)
          : unread !== 0 ? { code: unread, out: '' } : await runTendril(part, piped);
      } catch (error) {
        // A limit of the connection or a fault is the whole answer only while nothing has run: after that the
        // answer says what did, or a retry would do it all again
        if (done === 0) throw error;
        const name = part.kind === 'tendril' ? `tendril ${part.words.slice(0, 3).map(({ raw }) => raw).join(' ')}`.slice(0, 120) : 'a part for the shell';
        stderr += `tendril: the line stopped at ${name}: ${host.fault(error)}\n${done} of its calls ran before that: do not send those again. The one it stopped at may have run too.\n`;
        ended = true;
        exit = failed = 1;
        break;
      }
      piped = step.out;
      unread = redirect === 'input' ? step.code : 0;
      // Writing a command's output to a file is part of that command: how that went does not stand for how it did
      exit = redirect === 'output' ? step.code || exit : step.code;
      failed = step.code || failed;
      if (step.stopped) break;
    }
    code = on('pipefail') ? failed : exit;
    stdout += piped ?? '';
    // The shell ends a line under errexit by itself, but it does not see what a tendril command came to
    if (code !== 0 && !chained && on('errexit') && parts.some(part => part.kind === 'tendril')) ended = true;
  }
  if (MISSED.test(stderr)) {
    stderr += 'tendril runs only at the top level of the line: not in eval, command, xargs or a script. Pipe into it, or send one line for each.\n';
  }
  if (unkept) {
    stderr += `Nothing on the page was changed: ${kind === 'read' ? 'this tool only reads' : 'this tool keeps no changes to files'}. Send the line with the change tool to keep what it writes.\n`;
    if (code === 0) code = 1;
  }
  return { exitCode: code, stdout: cut(stdout), stderr: cut(stderr), ...(folder === undefined ? {} : { cwd: folder }), ...(files.size > 0 ? { files: [...files] } : {}) };
}
