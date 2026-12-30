// The command tools of every MCP server: `read`, `change` and `manage` take a line of shell. Top-level `tendril`
// commands are cut out between shell segments (`shell-line.ts`) so each shell edit commits before the next `tendril`
// command runs and multi-call chains stay O(N). `tendril` inside loops, `if`, `$(…)`, traps or scripts runs as a
// program in the page's own Chronolog OS shell (`os-tendril.ts`) and asks here via `Asks`. A line that only spells
// out `tendril` commands needs no shell and works on a page that has none.
import { readAsk, tendrilAnswer } from './os-tendril.ts';
import { shellSteps, type ShellPart, type ShellWord } from './shell-line.ts';
import { spelledCommands, spells, type SpelledCommand } from './shell-words.ts';
import { CommandError, runTendril, type CommandKind, type CommandRun } from './tendril-commands.ts';

/** Commands that each tool runs. A changing tool reads too, since a line often does both. */
const RUNS: Readonly<Record<CommandKind, readonly CommandKind[]>> = { read: ['read'], change: ['read', 'change'], manage: ['read', 'manage'] };
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(Object.keys(RUNS));

/** More than this of an answer is cut: an assistant reads all it is sent. */
const OUTPUT_LIMIT = 60_000;
/** `tendril` commands of one line, each of which is a call. */
const CALL_LIMIT = 24;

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

/** What a program of the line asks for before the line can end: the line is run again with the answer. */
export interface ShellAsks {
  readonly asks: { readonly digest: string; readonly method: string; readonly url: string; readonly body: string };
  /** What the run was told until then. Whoever runs it again passes it on. */
  readonly answers: readonly unknown[];
}
export interface ShellInput {
  readonly cmd: string;
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined;
  readonly keep: boolean;
  readonly answers?: readonly unknown[] | undefined;
  readonly answer?: { readonly to: ShellAsks['asks']; readonly body: string } | undefined;
}

/** Said where a server cannot run a page's shell. */
export const NO_SHELL = 'This server runs no page’s shell, only tendril commands (`tendril help`). Run the line on a device of the page: `tendril os exec` with the CLI, or a terminal on the page.';

export interface CommandHost {
  /** The page of the call: its id and application id, or null for a call that named none. */
  readonly page: { readonly pageId: string; readonly applicationId: string } | null;
  schemaOf(tool: string): { readonly properties: object; readonly required?: readonly string[] } | null;
  /** Call a tool of the table, which its command has by `does`; an error it answers is thrown. */
  call(tool: string, args: Record<string, unknown>, does: CommandKind): Promise<{ readonly value: unknown; readonly text: string | null }>;
  /**
   * Run a line in the shell of the page; null where this server runs none. `answer` says what a program of the line
   * reads for what it asked, to a shell that can wait for it; any other ends the run with what is asked.
   */
  readonly shell: ((input: ShellInput, answer: (body: string) => Promise<string>) => Promise<ShellRun | ShellAsks>) | null;
  /**
   * A tendril command that this host does its own way, such as one of the CLI on the computer it runs on, or help on
   * one; null for any other, which goes by the table. `spelled` is false where a script of the line asks for it, and
   * the line itself does not say it.
   */
  readonly program?: (words: readonly string[], stdin: string | null, spelled: boolean) => Promise<CommandRun | null>;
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

/** A command that a script of the line asks for, though it wants the person's own words. */
export const notSpelled = (name: string): string =>
  `tendril ${name} runs only where the line itself says it, word for word, and not from a script, a variable or a quoted text. Write out the whole command in the line.`;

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

/** `stopped`: it did not run, so nothing after it in its pipe does. `pipe`: the statuses of a pipeline within it.
 * `lost`: it wrote something that this tool does not keep. */
interface Ran { readonly code: number; readonly out: string; readonly stopped?: true; readonly pipe?: readonly number[]; readonly lost?: true }

const quoted = (text: string): string => `'${text.replaceAll('\'', '\'\\\'\'')}'`;

const cut = (text: string): string => text.length <= OUTPUT_LIMIT ? text
  : `${text.slice(0, OUTPUT_LIMIT)}\n… ${text.length - OUTPUT_LIMIT} more characters. Print less, for example with head, grep or jq.\n`;

/** Run `line` for the tool `kind`. What a command refuses is its exit code and its words, as in any shell. */
export async function runCommandLine(kind: CommandKind, { line, cwd, stdin }: { readonly line: string; readonly cwd?: string | undefined; readonly stdin?: string | undefined }, host: CommandHost): Promise<CommandLineResult> {
  const { shell } = host, { commands, whole } = spelledCommands(line), keep = kind === 'change';
  const refusal = (error: unknown): string => {
    const said = host.refusal(error);
    if (said === null) throw error;
    return said;
  };
  /** Calls of the line that went through, `tendril` calls attempted, and the one it is at. */
  let done = 0, calls = 0, at: string | null = null;
  const limit = `A line may make ${CALL_LIMIT} tendril calls: send it in parts.`;

  /** `asked`: a program or variable expansion asks for it, and the line itself may not say so; `touchesPage`: its output may stay on the page. */
  const tendril = async (words: readonly string[], input: string | null, asked: boolean, touchesPage = false): Promise<CommandRun> => {
    at = `tendril ${words.slice(0, 3).join(' ')}`.slice(0, 120);
    const own = await host.program?.(words, input, !asked || spells(line, words)) ?? null;
    if (own !== null) {
      done++;
      return own;
    }
    return runTendril(words, input, {
      pageId: host.page?.pageId ?? null, applicationId: host.page?.applicationId ?? null,
      runs: RUNS[kind], schemaOf: name => host.schemaOf(name), newId: () => `mcp.${crypto.randomUUID()}`, refusal,
      allow: ({ command, does }) => {
        if (asked && (does === 'manage' || command.publishes) && !spells(line, words)) {
          throw new CommandError(notSpelled(command.name), 'not_spelled');
        }
        if (touchesPage && keep && command.account) {
          throw new CommandError(`What tendril ${command.name} answers is about your account, and would stay on the page with this line. Send it as a line of its own.`, 'account_command');
        }
      },
      run: async ({ tool, args, does }) => {
        const answer = await host.call(tool, args, does);
        done++;
        return answer;
      },
    });
  };
  /** A limit of the connection or a fault is the whole answer only while nothing has run: after that the answer says what did, or a retry would do it all again. */
  const stoppedAt = (error: unknown): string => {
    if (done === 0) throw error;
    return `tendril: the line stopped at ${at ?? 'its start'}: ${host.fault(error)}\n${done} of its calls ran before that: do not send those again. The one it stopped at may have run too.\n`;
  };

  const spelledOut = async (spelled: readonly SpelledCommand[]): Promise<CommandLineResult> => {
    let code = 0, stdout = '', stderr = '';
    for (const { when, words, stdin: given } of spelled) {
      if (when === 'ok' && code !== 0 || when === 'failed' && code === 0) continue;
      try {
        const ran = await tendril(words, given ?? stdin ?? null, false);
        code = ran.code;
        stdout += ran.out;
        stderr += ran.err;
      } catch (error) {
        stderr += stoppedAt(error);
        code = 1;
        break;
      }
    }
    return { exitCode: code, stdout: cut(stdout), stderr: cut(stderr), ...(cwd === undefined ? {} : { cwd }) };
  };

  if (whole && commands.length > 0) {
    if (commands.length > CALL_LIMIT) return { exitCode: 2, stdout: '', stderr: `The line has ${commands.length} tendril commands, and may have ${CALL_LIMIT}. Send it in parts.\n` };
    return spelledOut(commands);
  }

  const steps = shellSteps(line);
  const allParts = steps.flatMap(step => step.parts);
  const topTendrilCount = allParts.filter(part => part.kind === 'tendril').length;
  if (Math.max(steps.length, topTendrilCount) > CALL_LIMIT) {
    const count = Math.max(steps.length, topTendrilCount);
    return { exitCode: 2, stdout: '', stderr: `The line has ${count} commands, and may have ${CALL_LIMIT}. Send it in parts.\n` };
  }
  const needsShell = allParts.some(part => part.kind === 'shell' || part.outputs.length > 0 || part.words.some(({ text }) => text === null));
  if (shell === null && needsShell) {
    return { exitCode: 126, stdout: '', stderr: `${NO_SHELL} Nothing of this line was run. (needs_own_device)\n` };
  }

  const files = new Set<string>(), several = steps.length > 1 || steps[0]!.parts.length > 1;
  let code = 0, stdout = '', stderr = '', folder = cwd, state = '', ended = false, unkept = false;
  // What `PIPESTATUS` says: one status for each command of the last pipeline
  let pipe: readonly number[] = [0], began = false;
  const on = (option: string): boolean => state.split('\n').includes(`set -o ${option}`);

  /** `text`, in a shell that goes on from the parts before it: what it knows, its options, `$?` and `PIPESTATUS`. */
  const goingOn = (text: string): string => {
    if (!began) return text;
    // `! command` leaves `$?` other than what its pipeline came to
    const not = code !== (on('pipefail') ? pipe.findLast(status => status !== 0) ?? 0 : pipe.at(-1)) ? '! ' : '';
    // `&& :` keeps errexit from ending the run here, and would write over both where the status is 0
    return `${state}${not}${pipe.map(status => `(exit ${status})`).join(' | ')}${code !== 0 ? ' && :' : ''}\n${text}`;
  };

  /** Run `input` in the page's OS shell, answering any `/pkg/tendril` `Asks` along the way. */
  const execShell = async (input: ShellInput): Promise<ShellRun | { readonly limitHit: true }> => {
    let stopped: { readonly error: unknown } | null = null;
    const answer = async (body: string): Promise<string> => {
      if (++calls > CALL_LIMIT) return tendrilAnswer({ code: 1, out: '', err: `tendril: ${limit}\n` });
      const { words, stdin: given } = readAsk(body);
      try { return tendrilAnswer(await tendril(words, given, true, true)); }
      catch (error) {
        stopped ??= { error };
        throw error;
      }
    };
    let ran = await shell!(input, answer);
    while ('asks' in ran) {
      if (calls >= CALL_LIMIT) return { limitHit: true };
      const { asks, answers }: ShellAsks = ran;
      ran = await shell!({ ...input, answers, answer: { to: asks, body: await answer(asks.body) } }, answer);
    }
    if (stopped) throw (stopped as { readonly error: unknown }).error;
    return ran;
  };

  /** `chained`: && or || takes what it comes to, so errexit leaves it be, as it does in one shell. `counts`: a call that
   * a retry of the line must not make again. */
  const inShell = async (text: string, input: string | null, { last = true, alone = false, chained = false, counts = true } = {}): Promise<Ran> => {
    const cmd = goingOn(several && !last ? tellState(text, chained) : chained ? `{\n${text}\n} && :` : text);
    let ran: ShellRun;
    try {
      const outcome = await execShell({ cmd, cwd: folder, ...(input === null ? {} : { stdin: input }), keep });
      if ('limitHit' in outcome) {
        stderr += `The line was stopped at its call number ${CALL_LIMIT + 1}, and what it wrote to files is not kept. ${limit}\n`;
        ended = true;
        return { code: 1, out: '', stopped: true };
      }
      ran = outcome;
    } catch (error) {
      stderr += `${refusal(error)}\n`;
      // Nothing says how it would have ended, so nothing after it runs, whether for && or for ||
      ended = true;
      return { code: 126, out: '', stopped: true };
    }
    if (counts && ran.kept) done++;
    const lost = ran.changes && !ran.kept;
    if (lost) unkept = true;
    if (ran.kept) for (const file of ran.files) files.add(file);
    folder = ran.cwd;
    stderr += ran.stderr;
    let out = ran.stdout, statuses: number[] | undefined;
    if (several && !last) {
      const atMark = out.lastIndexOf(MARK);
      // `exit` ends the line, but in a pipe only its own part, which also keeps its variables and options to itself
      if (atMark < 0) ended = alone;
      else {
        const [traps, said, ...known] = out.slice(atMark + MARK.length).split(RS);
        out = out.slice(0, atMark);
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
    return { code: lost ? ran.exitCode || 1 : ran.exitCode, out, ...(statuses ? { pipe: statuses } : {}), ...(lost ? { lost } : {}) };
  };

  const runDirectTendril = async (part: Extract<ShellPart, { kind: 'tendril' }>, input: string | null): Promise<Ran> => {
    const said = (exit: number, words: string): Ran => {
      if (part.errors === 'join') return { code: exit, out: `${words}\n` };
      if (part.errors === 'show') stderr += `${words}\n`;
      return { code: exit, out: '' };
    };
    const expand = async (list: readonly ShellWord[]): Promise<string[] | Ran> => {
      if (list.every(({ text }) => text !== null)) return list.map(({ text }) => text!);
      let ran: ShellRun;
      try {
        const outcome = await execShell({ cmd: goingOn(`printf '%s${RS}' ${list.map(({ raw }) => raw).join(' ')}`), cwd: folder, keep: false });
        if ('limitHit' in outcome) {
          ended = true;
          return { ...said(1, `The line was stopped at its call number ${CALL_LIMIT + 1}. ${limit}`), stopped: true };
        }
        ran = outcome;
      } catch (error) {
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
    const dynamic = part.words.some(({ text }) => text === null);
    const words = await expand(part.words);
    if (!Array.isArray(words)) return words;

    const invoke = async (): Promise<Ran> => {
      if (++calls > CALL_LIMIT) {
        ended = true;
        return { ...said(1, `tendril: ${limit}`), stopped: true };
      }
      const ran = await tendril(words, input, dynamic, needsShell);
      if (part.errors === 'join') return { code: ran.code, out: ran.out + ran.err };
      if (part.errors === 'show') stderr += ran.err;
      return { code: ran.code, out: ran.out };
    };

    if (part.outputs.length === 0) return invoke();
    const targets: string[] = [];
    for (const { target } of part.outputs) {
      const targetWords = await expand([target]);
      if (!Array.isArray(targetWords)) return targetWords;
      if (targetWords.length !== 1) return said(1, `tendril: ${target.raw}: ambiguous redirect`);
      targets.push(targetWords[0]!);
    }
    // As a shell does, open what takes the output first: a command whose output has nowhere to go does not run.
    // Where this tool keeps no files (`keep: false`), write a probe byte so `>> /mnt/existing` also shows as an unkept change.
    const probe = keep
      ? `: ${part.outputs.map(({ to }, idx) => `${to} ${quoted(targets[idx]!)}`).join(' ')}`
      : part.outputs.map(({ to }, idx) => `printf x ${to} ${quoted(targets[idx]!)}`).join(' && ');
    const opened = await inShell(probe, null, { counts: false });
    if (opened.stopped) return opened;
    if (opened.code !== 0 || opened.lost) {
      stderr += `tendril ${words.slice(0, 2).join(' ')} did not run: its output cannot be written.\n`;
      return { code: opened.code || 1, out: '' };
    }
    const ran = await invoke();
    // Writing a command's output to a file is part of that command: how that went does not stand for how it did
    const written = await inShell(`cat >> ${quoted(targets.at(-1)!)}`, ran.out);
    return { code: written.code || ran.code, out: written.out, ...(written.stopped ? { stopped: written.stopped } : {}) };
  };

  // When a line needs the page's shell later but starts with a bare `tendril` command, verify the shell is open before mutating anything.
  const firstPart = steps[0]?.parts[0];
  if (needsShell && firstPart?.kind === 'tendril' && firstPart.outputs.length === 0) {
    const ready = await inShell(':', null, { counts: false });
    if (ready.stopped) return { exitCode: ready.code, stdout: '', stderr: cut(stderr), ...(folder === undefined ? {} : { cwd: folder }) };
  }

  for (const [index, { when, parts }] of steps.entries()) {
    if (ended) break;
    if (when === 'ok' && code !== 0 || when === 'failed' && code === 0) continue;
    const chained = steps[index + 1] !== undefined && steps[index + 1]!.when !== 'always';
    // `exit`: what the last command of the pipe came to; `failed`: the last that failed, which pipefail takes
    let piped: string | null = index === 0 ? stdin ?? null : null, exit = 0, failed = 0, unread = 0;
    const statuses: number[] = [];
    for (const [pos, part] of parts.entries()) {
      const redirect = part.kind === 'shell' ? part.redirect : undefined;
      let step: Ran;
      try {
        // A command whose input cannot be read does not run
        step = part.kind === 'shell' ? await inShell(part.text, piped, { last: index === steps.length - 1 && pos === parts.length - 1, alone: parts.length === 1, chained })
          : unread !== 0 ? { code: unread, out: '' } : await runDirectTendril(part, piped);
      } catch (error) {
        stderr += stoppedAt(error);
        piped = '';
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
    // The shell ends a line under errexit by itself, but it does not see what a cut tendril command came to
    if (code !== 0 && !chained && on('errexit') && parts.some(part => part.kind === 'tendril')) ended = true;
  }
  if (unkept) {
    stderr += `Nothing on the page was changed: ${kind === 'read' ? 'this tool only reads' : 'this tool keeps no changes to files'}. Send the line with the change tool to keep what it writes.\n`;
    if (code === 0) code = 1;
  }
  return { exitCode: code, stdout: cut(stdout), stderr: cut(stderr), ...(folder === undefined ? {} : { cwd: folder }), ...(files.size > 0 ? { files: [...files] } : {}) };
}
