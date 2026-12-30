// The command tools of every MCP server: `read`, `change` and `manage` take a line of shell, which runs in the page's own
// shell. `tendril` in it, also in a loop or a script, asks here for its command (os-tendril.ts), and each
// calls the tool behind it (tendril-commands.ts) as a call of that tool would, with the same scopes, rights
// and limits. A line that only spells out such commands needs no shell, and works on a page that has none.
import { readAsk, tendrilAnswer } from './os-tendril.ts';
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
  /** Calls of the line that went through, and the one it is at. */
  let done = 0, at: string | null = null;

  /** `asked`: a program of the line asks for it, and the line itself may not say so. */
  const tendril = async (words: readonly string[], input: string | null, asked: boolean): Promise<CommandRun> => {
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
        if (asked && keep && command.account) {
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
  if (shell === null) return { exitCode: 126, stdout: '', stderr: `${NO_SHELL} Nothing of this line was run. (needs_own_device)\n` };

  const ended = (stderr: string, exitCode: number): CommandLineResult => ({ exitCode, stdout: '', stderr, ...(cwd === undefined ? {} : { cwd }) });
  const input: ShellInput = { cmd: line, cwd, ...(stdin === undefined ? {} : { stdin }), keep };
  const limit = `A line may make ${CALL_LIMIT} tendril calls: send it in parts.`;
  let calls = 0, stopped: { readonly error: unknown } | null = null;
  const answer = async (body: string): Promise<string> => {
    if (++calls > CALL_LIMIT) return tendrilAnswer({ code: 1, out: '', err: `tendril: ${limit}\n` });
    const { words, stdin: given } = readAsk(body);
    try { return tendrilAnswer(await tendril(words, given, true)); }
    catch (error) {
      stopped ??= { error };
      throw error;
    }
  };
  try {
    let ran = await shell(input, answer);
    while ('asks' in ran) {
      if (calls === CALL_LIMIT) return ended(`The line was stopped at its call number ${CALL_LIMIT + 1}, and what it wrote to files is not kept. ${limit}\n`, 1);
      const { asks, answers }: ShellAsks = ran;
      ran = await shell({ ...input, answers, answer: { to: asks, body: await answer(asks.body) } }, answer);
    }
    // The program that asked was told nothing, and the line may have gone on without it
    if (stopped) throw (stopped as { readonly error: unknown }).error;
    let { exitCode, stderr } = ran;
    if (ran.changes && !ran.kept) {
      stderr += `Nothing on the page was changed: ${kind === 'read' ? 'this tool only reads' : 'this tool keeps no changes to files'}. Send the line with the change tool to keep what it writes.\n`;
      exitCode ||= 1;
    }
    return { exitCode, stdout: cut(ran.stdout), stderr: cut(stderr), cwd: ran.cwd, ...(ran.kept && ran.files.length > 0 ? { files: ran.files } : {}) };
  } catch (error) {
    if (done > 0) return ended(stoppedAt(error), 1);
    return ended(`${refusal(error)}\n`, 126);
  }
}
