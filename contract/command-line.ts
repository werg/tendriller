// The command tools of every MCP server: `read`, `change` and `manage` take a line of shell. What the page's shell
// runs goes to the page, and each `tendril` command between calls the tool behind it (tendril-commands.ts) as a
// call of that tool would, with the same scopes, rights and limits. Folder, variables, options, `$?` and
// `PIPESTATUS` go on from one part of the line to the next.
import { shellSteps, ShellLineError, type ShellPart, type ShellStep, type ShellWord } from './shell-line.ts';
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
/** Keeps `$?` and `PIPESTATUS`, which the next command of the shell would write over. */
const KEEP_STATUS = '__tendril=$? __tendril_pipe=("${PIPESTATUS[@]}")';
/**
 * `text`, after which the shell says how it ended and what it knows: its traps, its `PIPESTATUS` and the rest.
 * `chained`: && or || takes what it comes to. The group that has it so keeps the status first, as ending it loses that.
 */
const tellState = (text: string, chained: boolean): string => `${chained ? `{\n${text}\n${KEEP_STATUS}\n} && :` : `${text}\n${KEEP_STATUS}`}
printf '%s' '${MARK}'; trap -p; printf '${RS}'; printf '%s ' "\${__tendril_pipe[@]}"; printf '${RS}'; declare -p; declare -f; ${OPTIONS}; exit $__tendril`;
/** What the shell says where it meets `tendril` itself. */
const MISSED = /tendril: (?:command )?not found/u;

/** What a tool answered, as a command prints it: its own words where it has some. */
const printed = (value: unknown, text: string | null): string => text === null ? commandOutput(value) : text.endsWith('\n') ? text : `${text}\n`;

/** `stopped`: it did not run, so nothing after it in its pipe does. `pipe`: the statuses of a pipeline within it.
 * `lost`: it wrote something that this tool does not keep. */
interface Ran { readonly code: number; readonly out: string; readonly stopped?: true; readonly pipe?: readonly number[]; readonly lost?: true }

const quoted = (text: string): string => `'${text.replaceAll('\'', '\'\\\'\'')}'`;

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
  if (shell === null && parts.some(part => part.kind === 'shell' || part.outputs.length > 0 || part.words.some(({ text }) => text === null))) {
    return { exitCode: 126, stdout: '', stderr: `${NO_SHELL} Nothing of this line was run. (needs_own_device)\n` };
  }
  const files = new Set<string>(), several = steps.length > 1 || steps[0]!.parts.length > 1;
  let code = 0, stdout = '', stderr = '', folder = cwd, state = '', ended = false, unkept = false;
  // What `PIPESTATUS` says: one status for each command of the last pipeline
  let pipe: readonly number[] = [0], began = false;
  // Calls of the line that went through
  let done = 0;
  const on = (option: string): boolean => state.split('\n').includes(`set -o ${option}`);
  /** `text`, in a shell that goes on from the parts before it: what it knows, its options, `$?` and `PIPESTATUS`. */
  const goingOn = (text: string): string => {
    if (!began) return text;
    // `! command` leaves `$?` other than what its pipeline came to
    const not = code !== (on('pipefail') ? pipe.findLast(status => status !== 0) ?? 0 : pipe.at(-1)) ? '! ' : '';
    // `&& :` keeps errexit from ending the run here, and would write over both where the status is 0
    return `${state}${not}${pipe.map(status => `(exit ${status})`).join(' | ')}${code !== 0 ? ' && :' : ''}\n${text}`;
  };

  /** `chained`: && or || takes what it comes to, so errexit leaves it be, as it does in one shell. `counts`: a call that
   * a retry of the line must not make again. */
  const inShell = async (text: string, input: string | null, { last = true, alone = false, chained = false, counts = true } = {}): Promise<Ran> => {
    const cmd = goingOn(several && !last ? tellState(text, chained) : chained ? `{\n${text}\n} && :` : text);
    let ran: ShellRun;
    try { ran = await shell!({ cmd, cwd: folder, ...(input === null ? {} : { stdin: input }), keep: kind === 'change' }); }
    catch (error) {
      stderr += `${refusal(error)}\n`;
      // Nothing says how it would have ended, so nothing after it runs, whether for && or for ||
      ended = true;
      return { code: 126, out: '', stopped: true };
    }
    if (counts) done++;
    const lost = ran.changes && !ran.kept;
    if (lost) unkept = true;
    if (ran.kept) for (const file of ran.files) files.add(file);
    folder = ran.cwd;
    stderr += ran.stderr;
    let out = ran.stdout, statuses: number[] | undefined;
    if (several && !last) {
      const at = out.lastIndexOf(MARK);
      // `exit` ends the line, but in a pipe only its own part, which also keeps its variables and options to itself
      if (at < 0) ended = alone;
      else {
        const [traps, said, ...known] = out.slice(at + MARK.length).split(RS);
        out = out.slice(0, at);
        // One set where the line's words do not show it, as with eval or a script: what follows would go on unguarded
        if (traps) {
          stderr += 'tendril: a trap does not go on to the next part of the line, so the line ends here.\n';
          ended = true;
          return { code: 126, out, stopped: true };
        }
        statuses = said?.trim().split(' ').map(Number);
        if (alone) state = `${known.join(RS).replace(FRESH, '').replace(/^declare \S+ __tendril(?:_pipe)?=.*$/gmu, '').replace(/\n{2,}/gu, '\n').trim()}\n`;
      }
    }
    // `command tendril`, `eval` and such: nothing after it may run as if that command had failed, or worked
    if (several && MISSED.test(ran.stderr)) {
      ended = true;
      return { code: 126, out, stopped: true };
    }
    return { code: ran.exitCode, out, ...(statuses ? { pipe: statuses } : {}), ...(lost ? { lost } : {}) };
  };

  const runTendril = async (part: Extract<ShellPart, { kind: 'tendril' }>, input: string | null): Promise<Ran> => {
    const said = (exit: number, words: string): Ran => {
      if (part.errors === 'join') return { code: exit, out: `${words}\n` };
      if (part.errors === 'show') stderr += `${words}\n`;
      return { code: exit, out: '' };
    };
    /** What the shell makes of `list`, or how saying it ended. */
    const expand = async (list: readonly ShellWord[]): Promise<string[] | Ran> => {
      if (list.every(({ text }) => text !== null)) return list.map(({ text }) => text!);
      let ran: ShellRun;
      try { ran = await shell!({ cmd: goingOn(`printf '%s${RS}' ${list.map(({ raw }) => raw).join(' ')}`), cwd: folder, keep: false }); }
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
      return ran.stdout.split(RS).slice(0, -1);
    };
    const words = await expand(part.words);
    if (!Array.isArray(words)) return words;
    if (part.outputs.length === 0) return command(words, input, part.errors, said);
    const targets: string[] = [];
    for (const { target } of part.outputs) {
      const at = await expand([target]);
      if (!Array.isArray(at)) return at;
      if (at.length !== 1) return said(1, `tendril: ${target.raw}: ambiguous redirect`);
      targets.push(at[0]!);
    }
    // As a shell does, open what takes the output first: a command whose output has nowhere to go does not run.
    // Where this tool keeps no files (`keep: false`), write a probe byte so `>> /mnt/existing` also shows as an unkept change.
    const probe = kind === 'change'
      ? `: ${part.outputs.map(({ to }, at) => `${to} ${quoted(targets[at]!)}`).join(' ')}`
      : part.outputs.map(({ to }, at) => `printf x ${to} ${quoted(targets[at]!)}`).join(' && ');
    const opened = await inShell(probe, null, { counts: false });
    if (opened.stopped) return opened;
    if (opened.code !== 0 || opened.lost) {
      stderr += `tendril ${words.slice(0, 2).join(' ')} did not run: its output cannot be written.\n`;
      return { code: opened.code || 1, out: '' };
    }
    const ran = await command(words, input, part.errors, said);
    // Writing a command's output to a file is part of that command: how that went does not stand for how it did
    const written = await inShell(`cat >> ${quoted(targets.at(-1)!)}`, ran.out);
    return { code: written.code || ran.code, out: written.out, ...(written.stopped ? { stopped: written.stopped } : {}) };
  };

  const command = async (words: readonly string[], input: string | null, errors: Extract<ShellPart, { kind: 'tendril' }>['errors'], said: (exit: number, words: string) => Ran): Promise<Ran> => {
    const own = await host.program?.(words, input) ?? null;
    if (own !== null) {
      done++;
      if (errors === 'join') return { code: own.code, out: own.out + own.err };
      if (errors === 'show') stderr += own.err;
      return { code: own.code, out: own.out };
    }
    const helps = words[0] === 'help' || words.length === 0 ? words.slice(1) : words.some(word => word === '--help' || word === '-h') ? words.filter(word => !word.startsWith('-')) : null;
    if (helps !== null) return { code: 0, out: `${commandHelp([...helps], tool => host.schemaOf(tool))}\n` };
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
    const statuses: number[] = [];
    for (const [at, part] of parts.entries()) {
      const redirect = part.kind === 'shell' ? part.redirect : undefined;
      let step: Ran;
      try {
        // A command whose input cannot be read does not run
        step = part.kind === 'shell' ? await inShell(part.text, piped, { last: index === steps.length - 1 && at === parts.length - 1, alone: parts.length === 1, chained })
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
      exit = step.code;
      failed = step.code || failed;
      // A redirect is no command of the pipeline, so it has no status of its own there
      if (redirect === undefined) statuses.push(...step.pipe ?? [step.code]);
      if (step.stopped) break;
    }
    code = on('pipefail') ? failed : exit;
    pipe = statuses.length > 0 ? statuses : [code];
    began = true;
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
