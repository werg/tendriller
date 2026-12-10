// Hosted connections are short-lived. Only declared routes on the currently authorized
// application are addressable. Never turn a caller-provided topic into a raw submission.
type Routes = {
  commands: Readonly<Record<string, { topic: string; command: string }>>;
  queries: Readonly<Record<string, { topic: string; query: string }>>;
};

export const hostedComputerTools = [
  { name: 'page_env_inspect', kind: 'query', operation: 'environment', description: 'Read the approved environment view on os/dev or a named OS.' },
  { name: 'page_proc_list', kind: 'query', operation: 'tree', description: 'List the process tree through an approved page query.' },
  { name: 'page_proc_spawn', kind: 'command', operation: 'spawn', description: 'Start a process with the page’s declared spawn input.' },
  { name: 'page_proc_deliver', kind: 'command', operation: 'deliver', description: 'Deliver a message or stdin to a process.' },
  { name: 'page_proc_signal', kind: 'command', operation: 'signal', description: 'Send a signal to a process.' },
  { name: 'page_proc_fork', kind: 'command', operation: 'fork', description: 'Fork a process at its current checkpoint.' },
] as const;

type ComputerTool = (typeof hostedComputerTools)[number];
type Access = { commands: string[] | null; queries: string[] | null };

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
  const os = tool.name === 'page_env_inspect';
  const topic = params.topic === undefined ? (os ? 'os/dev' : 'procs') : params.topic;
  if (typeof topic !== 'string' || !(os ? /^os\/[a-z0-9][a-z0-9._-]{0,63}$/u : /^procs?(?:\/[a-zA-Z0-9._-]{1,64})?$/u).test(topic)) return null;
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

export function validProcessInput(operation: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { pid, signal, childPid } = input as Record<string, unknown>;
  const validPid = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._-]{1,64}$/u.test(v);
  return validPid(pid) && (operation !== 'fork' || validPid(childPid)) &&
    (operation !== 'signal' || (typeof signal === 'string' && ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGQUIT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'].includes(signal)));
}
