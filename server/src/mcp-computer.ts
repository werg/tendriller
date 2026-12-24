// Hosted connections are short-lived. Only declared routes on the currently authorized
// application are addressable. Never turn a caller-provided topic into a raw submission
// for a connection limited to approved routes (`rawAccessAllowed`).
type Routes = {
  commands: Readonly<Record<string, { topic: string; command: string }>>;
  queries: Readonly<Record<string, { topic: string; query: string }>>;
};

const SAVED = 'Files the program writes while it handles this are saved with it; a connection limited to some commands needs one that writes files for that.';
/** The commands that make a process run. */
const RUNS = ['spawn', 'step', 'deliver', 'interact', 'signal', 'resize', 'completeVirtualHttp'];

export const hostedComputerTools = [
  { name: 'page_proc_list', kind: 'query', operation: 'tree', topicKind: 'procs', description: 'List the process tree through an approved page query.' },
  { name: 'page_proc_spawn', kind: 'command', operation: 'spawn', topicKind: 'procs', description: `Start a process with the page’s declared spawn input. ${SAVED}` },
  { name: 'page_proc_deliver', kind: 'command', operation: 'deliver', topicKind: 'procs', description: `Deliver a message or stdin to a process. ${SAVED}` },
  { name: 'page_proc_signal', kind: 'command', operation: 'signal', topicKind: 'procs', description: `Send a signal to a process. ${SAVED}` },
  { name: 'page_proc_fork', kind: 'command', operation: 'fork', topicKind: 'procs', description: 'Fork a process at its current checkpoint.' },
  { name: 'page_vfs_read', kind: 'query', operation: 'readRange', topicKind: 'vfs', description: 'Read a file from the page VFS through an approved page query.' },
  { name: 'page_vfs_tree', kind: 'query', operation: 'readdir', topicKind: 'vfs', description: 'List directory entries in the page VFS through an approved page query.' },
  { name: 'page_vfs_write', kind: 'command', operation: 'writeFile', topicKind: 'vfs', description: 'Write a file to the page VFS through an approved page command.' },
] as const;

type ComputerTool = (typeof hostedComputerTools)[number];
type Access = { commands: string[] | null; queries: string[] | null };

const TOPIC_SPEC: Record<ComputerTool['topicKind'], { defaultTopic: string; pattern: RegExp }> = {
  procs: { defaultTopic: 'procs', pattern: /^procs?(?:\/[a-zA-Z0-9._-]{1,64})?$/u },
  vfs: { defaultTopic: 'vfs', pattern: /^vfs(?:\/[a-zA-Z0-9._-]{1,64})?$/u },
};

/** The files a previewed process tree's programs write (`outcomes[i].applies`), or null. */
export function writtenFiles(outcomes: readonly { readonly applies?: readonly { readonly commands?: readonly { readonly arguments?: { readonly path?: unknown } }[] }[] }[] | undefined): string[] | null {
  const commands = (outcomes ?? []).flatMap(outcome => (outcome?.applies ?? []).flatMap(a => a?.commands ?? []));
  if (!commands.length) return null;
  return [...new Set(commands.map(item => item?.arguments?.path).filter((path): path is string => typeof path === 'string'))].slice(0, 32);
}

/** The approval a connection lacks to run a program that writes files, in words, or null. A connection
 * limited to some commands needs one of the page's that write files among them: approving a program's
 * command does not approve every file the program may write. */
export function missingFileApproval(definition: Routes | null, access: Pick<Access, 'commands'>, route: { command: string } | undefined): string | null {
  if (!route || !RUNS.includes(route.command) || !access.commands) return null;
  const writers = Object.entries(definition?.commands ?? {}).filter(([, own]) => own.command === 'writeFile' && TOPIC_SPEC.vfs.pattern.test(own.topic)).map(([name]) => name).sort();
  if (writers.some(name => access.commands!.includes(name))) return null;
  return writers.length ? `Missing approval: the command ${writers.map(name => `"${name}"`).join(' or ')}, which writes files. The page's owner can approve it for this connection.`
    : 'Missing approval: this page declares no command that writes files, so only a connection approved for all its commands may run such a program.';
}

/** Let describe_application identify each shortcut and its approved route, including
 * named sandboxes and applications with multiple names for the same operation. */
export function computerRoutes(definition: Routes | null, access: Access & { read: boolean; write: boolean }) {
  if (!definition) return [];
  return hostedComputerTools.flatMap(tool => {
    if (!(tool.kind === 'command' ? access.write : access.read)) return [];
    const entries = tool.kind === 'command' ? definition.commands : definition.queries;
    return Object.keys(entries).sort().flatMap(route => {
      const { topic } = entries[route]!;
      return computerRoute(tool, definition, access, { route, topic }) === route
        ? [{ name: tool.name, route, topic }] : [];
    });
  });
}

/** Match exactly one approved route, optionally selecting it by its public application name. */
export function computerRoute(
  tool: ComputerTool,
  definition: Routes | null,
  access: Access,
  params: Record<string, unknown>,
): string | null {
  if (!definition) return null;
  const spec = TOPIC_SPEC[tool.topicKind];
  const topic = params.topic === undefined ? spec.defaultTopic : params.topic;
  if (typeof topic !== 'string' || !spec.pattern.test(topic)) return null;
  const allowed = tool.kind === 'command' ? access.commands : access.queries;
  const entries = tool.kind === 'command' ? definition.commands : definition.queries;
  const names = params.route === undefined ? Object.keys(entries)
    : typeof params.route === 'string' && Object.hasOwn(entries, params.route) ? [params.route] : [];
  const matches = names.filter(name => {
    const target = entries[name]!;
    const op = 'command' in target ? target.command : target.query;
    return target.topic === topic && tool.operation === op && (!allowed || allowed.includes(name));
  });
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Whether a connection may use a tool that names its own topic, command or SQL instead of an
 * approved route (`page_tool_run`, `page_build`, `query_sql`, `list_conflicts`,
 * `read_application_events`, the `source_*` tools). A connection whose owner approved only some
 * queries reads nothing past them, and one approved for only some commands writes nothing past
 * them: a raw write also answers with what it read, so it needs both lists open.
 */
export function rawAccessAllowed(access: Access, kind: 'read' | 'write'): boolean {
  return access.queries === null && (kind === 'read' || access.commands === null);
}

export function validProcessInput(operation: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { pid, signal, childPid } = input as Record<string, unknown>;
  const validPid = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._-]{1,64}$/u.test(v);
  return validPid(pid) && (operation !== 'fork' || validPid(childPid)) &&
    (operation !== 'signal' || (typeof signal === 'string' && ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGQUIT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'].includes(signal)));
}

export function validComputerInput(tool: ComputerTool, input: unknown): boolean {
  if (tool.topicKind === 'procs') return validProcessInput(tool.operation, input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const obj = input as Record<string, unknown>;
  if (tool.topicKind === 'vfs') {
    const path = obj.path;
    const validPath = typeof path === 'string' && path.startsWith('/') && path.length <= 512 && !path.split('/').includes('..');
    if (tool.operation === 'writeFile') return validPath && typeof obj.text === 'string';
    return validPath;
  }
  return true;
}
