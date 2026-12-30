// The command tools of hosted MCP: `read`, `change` and `manage` take a line of shell, which runs in the page's own
// shell. `tendril` in it, also in a loop or a script, asks here for its command (contract/os-tendril.ts), and each
// calls the tool behind it (contract/tendril-commands.ts) as a call of that tool would, with the same scopes, rights
// and limits. A line that only spells out such commands needs no shell, and works on a page that has none.
import { readAsk, tendrilAnswer } from '../../contract/os-tendril.ts';
import { spelledCommands, type SpelledCommand } from '../../contract/shell-words.ts';
import { commandCall, CommandError, commandHelp, type CommandKind } from '../../contract/tendril-commands.ts';
import { HttpError, isPlainObject } from './http.ts';

/** Commands that each tool runs. A changing tool reads too, since a line often does both. */
const RUNS: Readonly<Record<CommandKind, readonly CommandKind[]>> = { read: ['read'], change: ['read', 'change'], manage: ['read', 'manage'] };
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(Object.keys(RUNS));

/** Operations that only a command reaches: a line of the three tools, not a tool more in everybody's list. */
export const COMMAND_ONLY: ReadonlySet<string> = new Set(['page_check', 'page_people', 'page_releases', 'page_errors', 'page_publish', 'page_templates', 'page_start', 'page_rollback', 'page_export', 'page_simulate', 'page_signal', 'get_changelog']);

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
  /** Call a tool of the table; an error it answers is thrown. */
  call(tool: string, args: Record<string, unknown>): Promise<{ readonly value: unknown; readonly text: string | null }>;
  /** Run a line in the shell of the page; null where this server runs none. */
  readonly shell: ((input: ShellInput) => Promise<ShellRun | ShellAsks>) | null;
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

/** What a tool answered, as a command prints it. */
function printed(value: unknown, text: string | null): string {
  if (text !== null) return text.endsWith('\n') ? text : `${text}\n`;
  if (isPlainObject(value) && typeof value.content === 'string' && value.encoding !== 'base64') return value.content;
  return `${typeof value === 'string' ? value : JSON.stringify(value)}\n`;
}

/** What a page or tool refuses, in words. The limits of the connection itself are its caller's to answer. */
function refusal(error: unknown): string {
  if (!(error instanceof HttpError) || error.code === 'rate_limited' || error.code === 'quota_exceeded') throw error;
  return error.message === error.code ? error.code : `${error.message} (${error.code})`;
}

const cut = (text: string): string => text.length <= OUTPUT_LIMIT ? text
  : `${text.slice(0, OUTPUT_LIMIT)}\n… ${text.length - OUTPUT_LIMIT} more characters. Print less, for example with head, grep or jq.\n`;

const saysTheSame = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((word, at) => word === b[at]);

/** Run `line` for the tool `kind`. What a command refuses is its exit code and its words, as in any shell. */
export async function runCommandLine(kind: CommandKind, { line, cwd, stdin }: { readonly line: string; readonly cwd?: string | undefined; readonly stdin?: string | undefined }, host: CommandHost): Promise<CommandLineResult> {
  const { shell } = host, { commands, whole } = spelledCommands(line), keep = kind === 'change';
  /** Calls of the line that went through, and the one it is at. */
  let done = 0, at: string | null = null;

  /** `asked`: a program of the line asks for it, and the line itself may not say so. */
  const tendril = async (words: readonly string[], input: string | null, asked: boolean): Promise<{ code: number; out: string; err: string }> => {
    const helps = words[0] === 'help' || words.length === 0 ? words.slice(1) : words.some(word => word === '--help' || word === '-h') ? words.filter(word => !word.startsWith('-')) : null;
    if (helps !== null) return { code: 0, out: `${commandHelp(helps, tool => host.schemaOf(tool))}\n`, err: '' };
    at = `tendril ${words.slice(0, 3).join(' ')}`.slice(0, 120);
    try {
      const { command, tool, args, does } = commandCall(words, {
        stdin: input, pageId: host.page?.pageId ?? null, applicationId: host.page?.applicationId ?? null,
        runs: RUNS[kind], schemaOf: name => host.schemaOf(name), newId: () => `mcp.${crypto.randomUUID()}`,
      });
      if (asked && (does === 'manage' || command.publishes) && !commands.some(spelled => saysTheSame(spelled.words, words))) {
        throw new CommandError(`tendril ${command.name} runs only where the line itself says it, word for word, and not from a script, a variable or a quoted text. Write out the whole command in the line.`, 'not_spelled');
      }
      if (asked && keep && command.account) {
        throw new CommandError(`What tendril ${command.name} answers is about your account, and would stay on the page with this line. Send it as a line of its own.`, 'account_command');
      }
      const { value, text } = await host.call(tool, args);
      done++;
      // An answer that says what is wrong is a failure too: `tendril page check && …`
      return { code: isPlainObject(value) && value.ok === false ? 1 : 0, out: printed(value, text), err: '' };
    } catch (error) {
      if (error instanceof CommandError) return { code: 2, out: '', err: `tendril: ${error.message}\n` };
      return { code: 1, out: '', err: `tendril: ${refusal(error)}\n` };
    }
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
  try {
    let ran = await shell(input);
    for (let calls = 0; 'asks' in ran; calls++) {
      if (calls === CALL_LIMIT) return ended(`The line was stopped at its call number ${CALL_LIMIT + 1}, and what it wrote to files is not kept. A line may make ${CALL_LIMIT} tendril calls: send it in parts.\n`, 1);
      const { asks, answers }: ShellAsks = ran, { words, stdin: given } = readAsk(asks.body);
      const answer = { to: asks, body: tendrilAnswer(await tendril(words, given, true)) };
      ran = await shell({ ...input, answers, answer });
    }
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
