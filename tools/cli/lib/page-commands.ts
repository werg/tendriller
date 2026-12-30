// `tendril data …`, `chat …`, `people …`, `source …`, `os …` and `page show`: the commands for one page,
// from the same table as the connector's (contract/tendril-commands.ts). This only reads the words. The
// command runs where the page's log is, in the agent program, with this computer's rights on the page.
import { commandCall, commandFailed, CommandError, commandHelp, commandOutput, namedCommand } from '@tendriller/core/tendril-commands';
import { pageTool } from '@tendriller/core/page-tools';
import type { AttachedSession } from './agent.ts';
import { withRefused } from './session.ts';

export { namedCommand };

/** What says where the page is, on any of these commands: the rest of the words are the command's own. */
export interface PageTarget {
  page?: string;
  url?: string;
  context?: string;
  project?: string;
  workspace?: string;
  local?: boolean;
  pretty?: boolean;
  timeout?: string;
}
const VALUES = ['page', 'url', 'context', 'project', 'workspace', 'timeout'] as const, SWITCHES = ['local', 'pretty'] as const;

/** Commands of the table that this computer does its own way: it keeps the reports it heard, installs packages from its own files, and a page's folder follows its upstreams. */
const OWN = /^(?:page_errors|page_env_write|source_upstream.*)$/u;
/** The table's tool of a command that runs where the page's log is. */
export const toolOnPage = (tool: string) => OWN.test(tool) ? null : pageTool(tool);
/** The families that only have such commands, so that a word no command has is told by what there is. */
const FAMILIES = new Set(['data', 'chat', 'people', 'file']);

/** The words of a command for one page, and where that is; null for any other command. */
export function pageCommand(argv: readonly string[]): { words: string[]; target: PageTarget } | null {
  const words: string[] = [], target: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!, [, name, value] = /^--([a-z-]+)(?:=([\s\S]*))?$/u.exec(word) ?? [];
    if (name !== undefined && (SWITCHES as readonly string[]).includes(name)) target[name] = value === undefined || value === 'true';
    else if (name !== undefined && (VALUES as readonly string[]).includes(name)) {
      const given = value ?? argv[++i];
      if (given === undefined) throw Object.assign(Error(`--${name} needs a value`), { exit: 64 });
      target[name] = given;
    } else if (word === '-p') target.pretty = true;
    else words.push(word);
  }
  const named = namedCommand(words)?.command;
  return (named ? toolOnPage(named.tool) !== null : FAMILIES.has(words[0] ?? '')) ? { words, target } : null;
}

/** `tendril help <words>` (or `<words> --help`), or null where these commands have nothing by that name. */
export function pageCommandHelp(words: readonly string[]): string | null {
  const help = commandHelp(words, toolOnPage);
  return help.startsWith('There is no tendril') ? null : help;
}

const invalid = (message: string): Error => Object.assign(Error(message), { exit: 64 });

/** Run the command on `session`; returns what it prints and its exit code. */
export async function runPageCommand(words: readonly string[], session: AttachedSession, { stdin, json }: { stdin: () => Promise<string>; json: (value: unknown) => string }): Promise<{ text: string; failed: boolean }> {
  let call: ReturnType<typeof commandCall>;
  try {
    call = commandCall(words, {
      stdin: words.includes('-') ? await stdin() : null, pageId: null, applicationId: null,
      runs: ['read', 'change', 'manage'], schemaOf: toolOnPage, newId: () => `cli.${crypto.randomUUID()}`,
    });
  } catch (error) { throw error instanceof CommandError ? invalid(error.message) : error; }
  const value = await callOnPage(session, call.tool, call.args, call.command.does === 'read');
  return { text: commandOutput(value, json), failed: commandFailed(value) };
}

/** Have the program that holds the page's log run a tool. A write's answer also tells of earlier writes that were refused since. */
export async function callOnPage(session: AttachedSession, tool: string, args: Record<string, unknown>, reads: boolean): Promise<unknown> {
  let value: unknown;
  try { value = await session.extensions.call(reads ? 'tendril.read' : 'tendril.write', [tool, args]); } catch (error) {
    // The answer can be lost where the write was not: say what became of it here
    const operationId = args.operationId as string | undefined;
    if (operationId !== undefined && error instanceof Error && Object.isExtensible(error)) {
      const operation = await session.operations.get(operationId).catch(() => null);
      Object.assign(error, { operation: await operation?.inspect() ?? { operationId, stored: false } });
    }
    if ((error as { code?: string }).code === 'EXTENSION_UNKNOWN') Object.assign(error as Error, { hint: 'The program that holds this page is from before this command: `tendril workspace upgrade`, then start `tendril agent run` again.' });
    throw error;
  }
  return reads ? value : withRefused(session, value as object, commandFailed(value) ? [String(args.operationId)] : []);
}
