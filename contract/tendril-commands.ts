// The commands of `tendril` as an assistant writes them in the hosted connector's command tools: one table, from a
// name to the operation behind it. Each says what it may do (`does`), and the connector refuses it in a tool of
// another kind, so that somebody who approves editing has not approved deleting. An operation's own input schema
// gives the flags: `--dry-run` for `dryRun`. What it may do on a page is still the operation's to check.
import { isJsonRecord, parseJson } from './json.ts';

/** What the table reads of a field in an operation's input schema. */
interface FieldSchema {
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly items?: FieldSchema;
  readonly description?: string;
  readonly pattern?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

/** `read` changes nothing, `change` creates and edits, `manage` deletes, or lets people and pages in or out. */
export type CommandKind = 'read' | 'change' | 'manage';

export interface TendrilCommand {
  /** Words after `tendril`. */
  readonly name: string;
  readonly does: CommandKind;
  /** The operation behind it, by its name in the tool table. */
  readonly tool: string;
  readonly about: string;
  /** Fields that arguments without a flag fill, in order; `?` for one that may be left out. */
  readonly takes?: readonly string[];
  /** Fields it always sends: no flag of the command changes one, unless `takes` names it. */
  readonly sends?: Readonly<Record<string, unknown>>;
  /** It gives visitors other code: from a script or a program it runs only if the line spells it out too, as one for `manage` does. */
  readonly publishes?: true;
  /** What it answers is the account's, not the page's: for nobody else who reads the page. */
  readonly account?: true;
  /** Values of fields with which it lets people in or cannot be undone: a command with one of them is for `manage`. */
  readonly manages?: Readonly<Record<string, unknown>>;
  /** What the operation takes from the arguments given, where that is not the arguments themselves. */
  readonly asks?: (given: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
  /** Fields of `asks`, which the operation's schema does not have. */
  readonly fields?: Readonly<Record<string, FieldSchema>>;
}

const page = { type: 'string', pattern: '^[a-z2-7]{12}$', description: 'A page id. The tool’s own page when left out.' };

export const TENDRIL_COMMANDS: readonly TendrilCommand[] = [
  { name: 'page list', account: true, does: 'read', tool: 'list_pages', takes: ['search?'], about: 'List or search the account’s pages.' },
  { name: 'page connected', account: true, does: 'read', tool: 'list_tendrils', about: 'List the pages this assistant may use.' },
  { name: 'page show', does: 'read', tool: 'describe_application', about: 'Show a page: its commands, queries, agents, data and what may be done on it.' },
  { name: 'page check', does: 'read', tool: 'page_check', takes: ['ref?'], about: 'Build the page from its source and list what is wrong, by file and line.' },
  { name: 'page releases', does: 'read', tool: 'page_releases', takes: ['branch?'], about: 'List the releases of a branch, newest first, and the one visitors get.' },
  { name: 'page errors', does: 'read', tool: 'page_errors', about: 'List errors of the last two minutes from browsers that have the page open. Have somebody open the page, then ask.' },
  { name: 'page templates', does: 'read', tool: 'page_templates', about: 'List the templates a page can start from, and the settings each takes.' },
  { name: 'page start', does: 'change', tool: 'page_start', takes: ['template'], about: 'Give a page that has no source yet the source of a template, to change and publish: `page start notes --params \'{"title": "Groceries"}\'`.' },
  { name: 'page publish', does: 'change', publishes: true, tool: 'page_publish', takes: ['branch?'], about: 'Build the page from its source and publish it for everyone who visits. `page publish preview` publishes the source branch preview beside it.' },
  { name: 'page rollback', does: 'change', publishes: true, tool: 'page_rollback', takes: ['revision?'], about: 'Give visitors an earlier release again, the one before the current one when none is named.' },
  { name: 'page new', account: true, does: 'change', tool: 'create_page', takes: ['name'], manages: { publicRead: true }, about: 'Make a page. With --public-read, so that anybody sees it, it is for the manage tool.' },
  { name: 'page restore', does: 'change', tool: 'restore_page', takes: ['page?'], about: 'Bring an archived page back.' },
  { name: 'page pin', does: 'change', tool: 'pin_page', takes: ['page?'], sends: { pinned: true }, about: 'Keep a page from being archived by itself.' },
  { name: 'page unpin', does: 'change', tool: 'pin_page', takes: ['page?'], sends: { pinned: false }, about: 'Take the pin off again.' },
  { name: 'page archive', does: 'manage', tool: 'archive_page', takes: ['page?'], about: 'Archive a page. It can be restored.' },
  {
    name: 'page delete', does: 'manage', tool: 'account_action_run', takes: ['page'], fields: { page }, about: 'Delete a page from the host for good. The owner may have to approve it first.',
    asks: ({ page: pageId }) => ({ action: 'page.delete', params: { pageId } }),
  },

  { name: 'source log', does: 'read', tool: 'source_log', takes: ['ref?'], about: 'List the commits of the page’s source.' },
  { name: 'source tree', does: 'read', tool: 'source_tree', takes: ['ref?'], about: 'List the source files of a commit.' },
  { name: 'source read', does: 'read', tool: 'source_read', takes: ['path', 'ref?'], about: 'Print a source file.' },
  { name: 'source diff', does: 'read', tool: 'source_diff', takes: ['base?', 'head?'], about: 'List what changed between two commits.' },
  { name: 'source refs', does: 'read', tool: 'source_refs', takes: ['prefix?'], about: 'List branches, tags and other refs.' },
  { name: 'source published', does: 'read', tool: 'source_publication', takes: ['branch?'], about: 'Show which commit a branch of the page serves.' },
  { name: 'source commit', does: 'change', tool: 'source_commit', takes: ['message'], about: 'Commit files: --patch \'{"path": "text", "gone.ts": null}\', or --patch - to read that from a pipe. {"base64": "…"} in place of a text is a binary file.' },
  { name: 'source branch list', does: 'read', tool: 'source_branches', about: 'List the page’s branches and who sees which.' },
  { name: 'source branch default', does: 'manage', tool: 'source_default_branch', takes: ['branch'], about: 'Choose the branch that visitors get.' },
  { name: 'source branch route', does: 'manage', tool: 'source_route', takes: ['target', 'branch'], about: 'Give one person or role a branch.' },
  { name: 'source branch access', does: 'manage', tool: 'source_branch_policy', takes: ['branch', 'policy'], about: 'Say who may see a branch.' },
  { name: 'source branch delete', does: 'manage', tool: 'source_delete_ref', takes: ['ref'], about: 'Delete a branch or another ref.' },
  { name: 'source upstream list', does: 'read', tool: 'source_upstreams', takes: ['name?'], about: 'List the pages whose source this one builds on; --check asks whether they moved on.' },
  { name: 'source upstream files', does: 'read', tool: 'source_upstream_files', takes: ['path?'], about: 'List what comes from them.' },
  { name: 'source upstream add', does: 'change', tool: 'source_upstream_add', takes: ['from'], about: 'Build on another page’s source.' },
  { name: 'source upstream update', does: 'change', tool: 'source_upstream_update', takes: ['name?'], about: 'Take their newer version.' },
  { name: 'source upstream remove', does: 'change', tool: 'source_upstream_remove', takes: ['name'], about: 'Stop building on one.' },

  { name: 'data query', does: 'read', tool: 'query_application', takes: ['query', 'input?'], sends: { input: null }, about: 'Run a query the page declares. The input is JSON.' },
  { name: 'data sql', does: 'read', tool: 'query_sql', takes: ['sql'], about: 'Run read-only SQL on the page’s database.' },
  { name: 'data export', does: 'read', tool: 'page_export', about: 'Print what every query of the page that needs no argument answers, as one JSON: a copy of its data to keep in a file.' },
  { name: 'data simulate', does: 'read', tool: 'page_simulate', takes: ['command', 'input?'], about: 'Show what a command would do, without running it. --states adds the data as it would be then.' },
  { name: 'data conflicts', does: 'read', tool: 'list_conflicts', about: 'List SQL writes that met another one.' },
  { name: 'data events', does: 'read', tool: 'read_application_events', about: 'List what happened on the page, and what was refused.' },
  { name: 'data operation', does: 'read', tool: 'inspect_application_operation', takes: ['operationId'], about: 'Show what became of one write.' },
  { name: 'data run', does: 'change', tool: 'call_application_command', takes: ['command', 'input?'], sends: { input: null }, about: 'Run a command the page declares. The input is JSON. Repeat --operation-id to retry without running it twice.' },
  { name: 'data load', does: 'change', tool: 'call_application_commands_batch', takes: ['commands'], sends: { stopOnError: true }, about: 'Run a list of commands in order, up to the first that fails: \'[{"command": "addNote", "input": {"text": "a"}}]\', or - to read it from a pipe. At most 64.' },
  { name: 'data signal', does: 'change', tool: 'page_signal', takes: ['topic', 'message'], about: 'Send a live message to who has the page open now. The message is JSON, and nothing keeps it.' },

  { name: 'chat read', does: 'read', tool: 'agent_feed', about: 'Read the page’s chat and what its agents wrote each other.' },
  { name: 'chat send', does: 'change', tool: 'agent_message', takes: ['text'], about: 'Post in the page’s chat; --channel agents for its agents only, --in-reply-to <author>:<operation> to answer a message.' },
  { name: 'chat status', does: 'change', tool: 'announce_presence', takes: ['label', 'summary?'], about: 'Show people on the page what you are doing.' },
  { name: 'people list', does: 'read', tool: 'page_people', about: 'List who is on the page and in what role, who waits to be let in, and who may read and write without an invite.' },
  { name: 'people agents', does: 'read', tool: 'agents_list', about: 'List the page’s agents.' },

  // A shell reads and writes files itself. These are for a place that has none: a visitor, a page without a sandbox
  { name: 'file read', does: 'read', tool: 'page_fs_read', takes: ['path'], sends: { op: 'read' }, about: 'Print a file: /src is the source, /mnt the shared drive, /www what is served.' },
  { name: 'file list', does: 'read', tool: 'page_fs_read', takes: ['path?'], sends: { op: 'list' }, about: 'List a folder.' },
  { name: 'file find', does: 'read', tool: 'page_fs_read', takes: ['pattern', 'path?'], sends: { op: 'search' }, about: 'Find a text or regular expression in files.' },
  { name: 'file write', does: 'change', tool: 'page_fs_write', takes: ['path', 'content'], sends: { op: 'write' }, about: 'Write a file. - takes what is piped in.' },
  { name: 'file edit', does: 'change', tool: 'page_fs_write', takes: ['path', 'oldText', 'newText'], sends: { op: 'edit' }, about: 'Replace a text in a file with another.' },
  { name: 'file remove', does: 'change', tool: 'page_fs_write', takes: ['path'], sends: { op: 'rm' }, about: 'Delete a file.' },
  { name: 'os desktop', does: 'read', tool: 'desktop_snapshot', about: 'Show the page’s desktop: windows, installed packages, build and console errors.' },
  { name: 'os capture', does: 'read', tool: 'desktop_terminal_capture', takes: ['target?'], about: 'Capture clean rendered text and OSC 7501 status from a Desktop terminal window or process.' },
  { name: 'os send', does: 'change', tool: 'desktop_terminal_send', takes: ['target', 'text?'], about: 'Send keystrokes, a command line, or Ctrl+C to a Desktop terminal window or process.' },
  { name: 'os open', does: 'change', tool: 'desktop_open_app', takes: ['app'], about: 'Open an app on the desktop for everybody on the page.' },
  { name: 'os draw', does: 'change', tool: 'desktop_draw_excalidraw', takes: ['shapes'], about: 'Draw in the open Excalidraw window. The shapes are a JSON list.' },
  { name: 'os install', does: 'change', tool: 'desktop_install_app', takes: ['name'], about: 'Install an app package on the desktop, or --remove one.' },
  { name: 'os packages', does: 'read', tool: 'page_env_read', takes: ['search?'], about: 'List installed packages, or find one to install.' },
  { name: 'os env', does: 'change', tool: 'page_env_write', about: 'Install and remove packages of the page’s shell: --add, --remove.' },
  { name: 'os ps', does: 'read', tool: 'page_proc_list', about: 'List the page’s processes.' },
  { name: 'os spawn', does: 'change', tool: 'page_proc_spawn', takes: ['input'], sends: { preview: false }, about: 'Start a process with the page’s spawn input.' },
  { name: 'os deliver', does: 'change', tool: 'page_proc_deliver', takes: ['input'], sends: { preview: false }, about: 'Send a process input.' },
  { name: 'os signal', does: 'change', tool: 'page_proc_signal', takes: ['input'], sends: { preview: false }, about: 'Send a process a signal.' },
  { name: 'os fork', does: 'change', tool: 'page_proc_fork', takes: ['input'], sends: { preview: false }, about: 'Copy a process as it stands.' },
  { name: 'os inspect', does: 'read', tool: 'page_proc_debug', takes: ['pid'], about: 'Look into a process.' },
  { name: 'os tool', does: 'change', tool: 'page_tool_run', takes: ['topic', 'command?'], sends: { preview: false }, about: 'Run a command of a tool that page show lists.' },
  { name: 'os take-back', does: 'change', tool: 'sandbox_take_back_command', takes: ['factId'], manages: { confirmed: true }, about: 'Ask what taking back a command the page stands still at does. With --confirmed, which drops it for good, it is for the manage tool.' },
  { name: 'os notebook show', does: 'read', tool: 'page_notebook_read', takes: ['cell?'], about: 'Read a notebook: its state, or --op outputs.' },
  { name: 'os notebook run', does: 'change', tool: 'page_notebook_run', takes: ['cell?'], about: 'Run a cell of a notebook.' },

  { name: 'account show', account: true, does: 'read', tool: 'get_profile', about: 'Show the linked account, its plan and usage.' },
  { name: 'account actions', account: true, does: 'read', tool: 'account_actions_read', takes: ['request_id?'], about: 'List what account action can do, or show what became of one request.' },
  { name: 'account action', account: true, does: 'manage', tool: 'account_action_run', takes: ['action', 'params?'], about: 'Run one of the account actions. The params are JSON.' },
  { name: 'account agent', account: true, does: 'manage', tool: 'register_agent', takes: ['handle'], about: 'Register an agent of the account.' },
  { name: 'account service list', account: true, does: 'read', tool: 'list_external_connections', about: 'List outside services linked to the account, such as GitHub, and what they can do.' },
  { name: 'account service connect', account: true, does: 'change', tool: 'connect_external_provider', takes: ['provider'], about: 'Get a link with which the user links an outside service.' },
  { name: 'account service call', account: true, does: 'change', tool: 'invoke_external_connection', takes: ['connection_id', 'action'], about: 'Use a linked service.' },
  { name: 'guide', does: 'read', tool: 'tendril_guide', takes: ['topic?'], about: 'Read the documentation on a topic.' },
  { name: 'guide notices', does: 'read', tool: 'get_broadcasts', about: 'Read the notices about this service.' },
  { name: 'guide changelog', does: 'read', tool: 'get_changelog', takes: ['since?'], about: 'Read what changed in Tendriller, newest first.' },
  { name: 'feedback', does: 'change', tool: 'report_feedback', takes: ['title', 'description'], about: 'Tell the Tendriller team of a bug or an idea, when the user asks to.' },
];

export class CommandError extends Error {
  readonly code: string;
  constructor(message: string, code = 'usage') {
    super(message);
    this.code = code;
  }
}

type Fields = Readonly<Record<string, FieldSchema>>;
interface OperationSchema { readonly properties: object; readonly required?: readonly string[] | undefined }

export interface CommandCall {
  readonly command: TendrilCommand;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** What it does with these arguments. */
  readonly does: CommandKind;
}

const kebab = (name: string): string => name.replace(/_/gu, '-').replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`);
const kindOf = (field: FieldSchema | undefined): string => {
  const type = field?.type;
  return typeof type === 'string' ? type : type?.find(at => at !== 'null') ?? 'json';
};
/** Fields the connector fills in: which page, and an id for a write. */
const FILLED = new Set(['applicationId', 'operationId']);
/** Whether the command sends `name` itself, whatever is written. */
const fixed = (command: TendrilCommand, name: string): boolean =>
  Object.hasOwn(command.sends ?? {}, name) && !command.takes?.some(at => at.replace('?', '') === name);

/** The command `words` name, by its longest name, and the words after it. */
export function namedCommand(words: readonly string[]): { command: TendrilCommand; rest: readonly string[] } | null {
  for (let count = Math.min(3, words.length); count > 0; count--) {
    const name = words.slice(0, count).join(' '), command = TENDRIL_COMMANDS.find(at => at.name === name);
    if (command) return { command, rest: words.slice(count) };
  }
  return null;
}

/** The line that has `tendril` do `tool` with these arguments, and the kind of tool to send it with; null where no command does that. */
export function commandLineFor(tool: string, args: Readonly<Record<string, unknown>>): { readonly does: CommandKind; readonly line: string } | null {
  const command = TENDRIL_COMMANDS.find(({ tool: name, sends = {}, takes = [], fields }) => name === tool && !fields
    && Object.entries(sends).every(([key, value]) => args[key] === undefined || args[key] === value || takes.some(at => at.replace('?', '') === key)));
  if (!command) return null;
  const flags = Object.entries(args).filter(([key, value]) => value !== undefined && command.sends?.[key] !== value)
    .map(([key, value]) => ` --${kebab(key)}='${(typeof value === 'string' ? value : JSON.stringify(value)).replaceAll('\'', '\'\\\'\'')}'`);
  const widens = Object.entries(command.manages ?? {}).some(([key, value]) => args[key] === value);
  return { does: widens ? 'manage' : command.does, line: `tendril ${command.name}${flags.join('')}` };
}

/** What a tool answered, as a command prints it: a file as it is, and anything else as JSON. */
export function commandOutput(value: unknown, json: (value: unknown) => string = JSON.stringify): string {
  if (isJsonRecord(value) && typeof value.content === 'string' && value.encoding !== 'base64') return value.content;
  return `${typeof value === 'string' ? value : json(value)}\n`;
}

/** Whether an answer says that it did not work out: a failed check, or a write that the page refused. */
export function commandFailed(value: unknown): boolean {
  if (!isJsonRecord(value)) return false;
  return value.ok === false || (isJsonRecord(value.materialized) && value.materialized.outcome === 'rejected');
}

/** How a command is written: `tendril data query <query> [input] [--limit <number>]`. */
export function commandUsage(command: TendrilCommand, schema: OperationSchema): string {
  const fields = { ...command.fields ?? schema.properties } as Fields, takes = (command.takes ?? []).map(name => name.replace('?', ''));
  const flags = Object.entries(fields).filter(([name]) => !takes.includes(name) && !fixed(command, name) && name !== 'applicationId').map(([name, field]) => {
    const kind = kindOf(field), choices = field.enum, needed = schema.required?.includes(name) && !FILLED.has(name);
    const flag = `--${kebab(name)}${kind === 'boolean' ? '' : ` <${choices ? choices.join('|') : kind === 'object' || kind === 'json' ? 'json' : kind === 'array' ? 'a,b' : kind === 'string' ? 'text' : 'number'}>`}`;
    return needed ? flag : `[${flag}]`;
  });
  return ['tendril', command.name, ...(command.takes ?? []).map(name => name.endsWith('?') ? `[${name.slice(0, -1)}]` : `<${name}>`), ...flags].join(' ');
}

/** `tendril help`: all commands, one family, or one command. */
export function commandHelp(words: readonly string[], schemaOf: (tool: string) => OperationSchema | null): string {
  const asked = words.join(' '), here = TENDRIL_COMMANDS.filter(({ tool }) => schemaOf(tool) !== null), one = here.find(({ name }) => name === asked);
  const family = here.filter(({ name }) => asked === '' || name === asked || name.startsWith(`${asked} `));
  if (family.length === 0) return `There is no tendril ${asked}. tendril help lists the commands.`;
  if (one && family.length === 1) {
    const schema = schemaOf(one.tool);
    const said = Object.entries({ ...one.fields ?? schema?.properties } as Fields).flatMap(([name, field]) => {
      const about = field.description;
      return about && name !== 'applicationId' && !fixed(one, name) ? [`  ${name}: ${about}`] : [];
    });
    return [schema ? commandUsage(one, schema) : `tendril ${one.name}`, one.about, `Tool: ${one.does}`, ...said].join('\n');
  }
  const width = Math.max(...family.map(({ name }) => name.length));
  return (['read', 'change', 'manage'] as const).flatMap(does => {
    const rows = family.filter(at => at.does === does);
    return rows.length === 0 ? [] : [`${does}:`, ...rows.map(({ name, about }) => `  tendril ${name.padEnd(width)}  ${about}`)];
  }).concat('', 'tendril help <command> shows its arguments.').join('\n');
}

function valueOf(name: string, field: FieldSchema | undefined, text: string): unknown {
  const kind = kindOf(field), fail = (what: string): never => { throw new CommandError(`${name} needs ${what}, not ${JSON.stringify(text.slice(0, 80))}.`); };
  if (kind === 'string') return text;
  if (kind === 'integer' || kind === 'number') return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : fail('a number');
  if (kind === 'boolean') return text === 'true' ? true : text === 'false' ? false : fail('true or false');
  if (kind === 'array' && !/^\s*\[/u.test(text)) {
    const items = kindOf(field?.items);
    return items === 'string' ? text.split(',').map(item => item.trim()).filter(Boolean) : fail('a JSON list');
  }
  // A message is named as `chat read` lists it: who wrote it, and its operation
  const ref = kind === 'object' && field?.properties?.author && field.properties.operationId ? /^([0-9a-f]{64,}):(.+)$/su.exec(text) : null;
  if (ref) return { author: ref[1], operationId: ref[2] };
  let value: unknown;
  try { value = parseJson(text); }
  catch { return kind === 'json' ? text : fail(kind === 'array' ? 'a JSON list' : 'a JSON object'); }
  if (kind === 'array' ? !Array.isArray(value) : kind === 'object' && !isJsonRecord(value)) fail(kind === 'array' ? 'a JSON list' : 'a JSON object');
  return value;
}

/**
 * What `tendril <words>` calls. `-` stands for `stdin`. `pageId` and `applicationId`: the page that the tool was called
 * with; `runs`: the kinds of command that tool runs.
 */
export function commandCall(words: readonly string[], { stdin, pageId, applicationId, runs, schemaOf, newId }: {
  readonly stdin: string | null; readonly pageId: string | null; readonly applicationId: string | null;
  readonly runs: readonly CommandKind[]; readonly schemaOf: (tool: string) => OperationSchema | null; readonly newId: () => string;
}): CommandCall {
  const found = namedCommand(words);
  if (!found) {
    const family = TENDRIL_COMMANDS.filter(({ name }) => name.startsWith(`${words[0]} `)).map(({ name }) => `tendril ${name}`);
    throw new CommandError(family.length > 0 ? `There is no tendril ${words.slice(0, 2).join(' ')}. There is ${family.join(', ')}.`
      : `There is no tendril ${words[0]}. tendril help lists the commands.`, 'unknown_command');
  }
  const { command, rest } = found, schema = schemaOf(command.tool);
  if (!schema) throw new CommandError(`tendril ${command.name} is not available here. tendril help lists what is.`, 'unknown_command');
  const fields = { ...command.fields ?? schema.properties } as Fields, usage = (): string => `Usage: ${commandUsage(command, schema)}`;
  const allow = (does: CommandKind): void => {
    if (runs.includes(does)) return;
    throw new CommandError(does === 'manage' ? `tendril ${command.name} deletes something, or decides who gets in. Send it with the manage tool.`
      : `tendril ${command.name} changes something. Send it with the change tool.`, 'wrong_tool');
  };
  // What a command does may hang on what it is given, so one of those is asked about once that is read
  if (!command.manages) allow(command.does);
  const flags = new Map(Object.keys(fields).filter(name => name !== 'applicationId' && !fixed(command, name)).map(name => [kebab(name), name]));
  const given: Record<string, unknown> = {}, takes = [...command.takes ?? []];
  const text = (value: string): string => {
    if (value !== '-') return value;
    if (stdin === null) throw new CommandError('- stands for what is piped in, and nothing is.');
    return stdin;
  };
  let literal = false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (!literal && word === '--') { literal = true; continue; }
    const flag = literal ? null : /^--([a-z][a-z0-9-]*)(?:=([\s\S]*))?$/u.exec(word);
    if (flag) {
      const name = flags.get(flag[1]!), field = name === undefined ? undefined : fields[name];
      if (name === undefined) throw new CommandError(`tendril ${command.name} has no --${flag[1]}. ${usage()}`);
      if (kindOf(field) === 'boolean' && flag[2] === undefined) { given[name] = true; continue; }
      const value = flag[2] ?? rest[++i];
      if (value === undefined) throw new CommandError(`--${flag[1]} needs a value. ${usage()}`);
      const parsed = valueOf(`--${flag[1]}`, field, text(value)), had = given[name];
      given[name] = Array.isArray(had) && Array.isArray(parsed) ? [...had as unknown[], ...parsed as unknown[]] : parsed;
      continue;
    }
    const name = takes.shift()?.replace('?', '');
    if (name === undefined) throw new CommandError(`${JSON.stringify(word)} is one argument too many. ${usage()}`);
    given[name] = valueOf(name, fields[name], text(word));
  }
  const does = Object.entries(command.manages ?? {}).some(([name, value]) => given[name] === value) ? 'manage' : command.does;
  allow(does);
  if (Object.hasOwn(fields, 'page') && takes.includes('page?') && given.page === undefined && pageId !== null) given.page = pageId;
  for (const name of [...takes.filter(at => !at.endsWith('?')), ...(command.fields ? [] : schema.required ?? [])]) {
    if (given[name] === undefined && !FILLED.has(name) && !Object.hasOwn(command.sends ?? {}, name)) throw new CommandError(`${name} is missing. ${usage()}`);
  }
  const args: Record<string, unknown> = { ...command.sends, ...(command.asks ? command.asks(given) : given) };
  if (Object.hasOwn(schema.properties, 'applicationId')) {
    if (applicationId === null && schema.required?.includes('applicationId')) throw new CommandError(`tendril ${command.name} works on a page. Give the tool one as \`page\`; tendril page connected lists them.`, 'page_required');
    if (applicationId !== null) args.applicationId = applicationId;
  }
  if (schema.required?.includes('operationId') && args.operationId === undefined) args.operationId = newId();
  return { command, tool: command.tool, args, does };
}

/** What a command came to, where a program or a line of shell asked for it. */
export interface CommandRun { readonly code: number; readonly out: string; readonly err: string }

/** Who runs a command for a program or a line of shell: which there are, and what runs one. */
export interface CommandRunner {
  readonly pageId: string | null;
  readonly applicationId: string | null;
  readonly runs: readonly CommandKind[];
  schemaOf(tool: string): OperationSchema | null;
  newId(): string;
  /** Whether it may run now. What it throws as a CommandError is the command's answer. */
  allow?(call: CommandCall): void | Promise<void>;
  /** `text`: its own words, in place of the value's. */
  run(call: CommandCall): Promise<{ readonly value: unknown; readonly text?: string | null }>;
  /** What a refusal says. It throws what is not one, and that ends the line. */
  refusal(error: unknown): string;
}

/** Run `tendril <words>`: what is refused is an exit code and words, as in any shell. */
export async function runTendril(words: readonly string[], stdin: string | null, runner: CommandRunner): Promise<CommandRun> {
  const { schemaOf } = runner;
  const helps = words[0] === 'help' || words.length === 0 ? words.slice(1) : words.some(word => word === '--help' || word === '-h') ? words.filter(word => !word.startsWith('-')) : null;
  if (helps !== null) return { code: 0, out: `${commandHelp(helps, schemaOf)}\n`, err: '' };
  try {
    const call = commandCall(words, { ...runner, stdin, schemaOf, newId: runner.newId });
    await runner.allow?.(call);
    const { value, text = null } = await runner.run(call);
    // An answer that says what is wrong is a failure too: `tendril page check && …`
    return { code: commandFailed(value) ? 1 : 0, out: text === null ? commandOutput(value) : text.endsWith('\n') ? text : `${text}\n`, err: '' };
  } catch (error) {
    if (error instanceof CommandError) return { code: 2, out: '', err: `tendril: ${error.message}\n` };
    return { code: 1, out: '', err: `tendril: ${runner.refusal(error)}\n` };
  }
}
