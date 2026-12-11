// Hosted connections are short-lived. Only declared routes on the currently authorized
// application are addressable. Never turn a caller-provided topic into a raw submission
// for a connection limited to approved routes (`rawAccessAllowed`).
type Routes = {
  commands: Readonly<Record<string, { topic: string; command: string }>>;
  queries: Readonly<Record<string, { topic: string; query: string }>>;
};

export const hostedComputerTools = [
  { name: 'page_env_inspect', kind: 'query', operation: 'environment', topicKind: 'os', description: 'Read the approved environment view on os/dev or a named OS.' },
  { name: 'page_proc_list', kind: 'query', operation: 'tree', topicKind: 'procs', description: 'List the process tree through an approved page query.' },
  { name: 'page_proc_spawn', kind: 'command', operation: 'spawn', topicKind: 'procs', description: 'Start a process with the page’s declared spawn input.' },
  { name: 'page_proc_deliver', kind: 'command', operation: 'deliver', topicKind: 'procs', description: 'Deliver a message or stdin to a process.' },
  { name: 'page_proc_signal', kind: 'command', operation: 'signal', topicKind: 'procs', description: 'Send a signal to a process.' },
  { name: 'page_proc_fork', kind: 'command', operation: 'fork', topicKind: 'procs', description: 'Fork a process at its current checkpoint.' },
  { name: 'page_vfs_read', kind: 'query', operation: 'readRange', topicKind: 'vfs', description: 'Read a file from the page VFS through an approved page query.' },
  { name: 'page_vfs_tree', kind: 'query', operation: 'readdir', topicKind: 'vfs', description: 'List directory entries in the page VFS through an approved page query.' },
  { name: 'page_vfs_write', kind: 'command', operation: 'writeFile', topicKind: 'vfs', description: 'Write a file to the page VFS through an approved page command.' },
  { name: 'page_proposal_list', kind: 'query', operation: 'state', topicKind: 'wm', description: 'List live agent proposals and workspace state through an approved wm query.' },
  { name: 'page_proposal_open', kind: 'command', operation: 'openProposal', topicKind: 'wm', description: 'Open a staged agent edit proposal on the shared workspace.' },
  { name: 'page_proposal_accept', kind: 'command', operation: 'acceptProposal', topicKind: 'wm', description: 'Accept an open proposal on the shared workspace.' },
  { name: 'page_proposal_reject', kind: 'command', operation: 'rejectProposal', topicKind: 'wm', description: 'Reject an open proposal on the shared workspace.' },
] as const;

type ComputerTool = (typeof hostedComputerTools)[number];
type Access = { commands: string[] | null; queries: string[] | null };

const TOPIC_SPEC: Record<ComputerTool['topicKind'], { defaultTopic: string; pattern: RegExp }> = {
  os: { defaultTopic: 'os/dev', pattern: /^os\/[a-z0-9][a-z0-9._-]{0,63}$/u },
  procs: { defaultTopic: 'procs', pattern: /^procs?(?:\/[a-zA-Z0-9._-]{1,64})?$/u },
  vfs: { defaultTopic: 'vfs', pattern: /^vfs(?:\/[a-zA-Z0-9._-]{1,64})?$/u },
  wm: { defaultTopic: 'wm', pattern: /^wm(?:\/[a-zA-Z0-9._-]{1,64})?$/u },
};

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
  if (tool.topicKind === 'wm') {
    return typeof obj.id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/u.test(obj.id);
  }
  return true;
}
