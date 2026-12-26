/** A declared command or query (`defineCommand`, `defineQuery`). */
export interface PinnedRoute {
  readonly topic?: string;
  readonly command?: string;
  readonly query?: string;
  readonly description?: string;
  readonly input?: unknown;
}

export interface PinApplicationInterfaceOptions {
  topic: string;
  commands?: Readonly<Record<string, PinnedRoute>>;
  queries?: Readonly<Record<string, PinnedRoute>>;
  diagnosticQuery?: boolean;
}

/**
 * Assemble a pinned application module from its authored program and declarative interface.
 * `source` defines `applicationProgram` (reduce/query); it contains all application behavior.
 * Only serializable route descriptions and schemas enter the generated boundary. The canonical
 * Chronolog reducer validates both the envelope and arguments inside the execution VM.
 * Returns the module source.
 */
export function pinApplicationInterface(
  source: string,
  { topic, commands = {}, queries = {}, diagnosticQuery = false }: PinApplicationInterfaceOptions,
): string {
  if (typeof source !== 'string' || typeof topic !== 'string' || !topic) throw Error('PINNED_INTERFACE_INVALID');
  const select = (entries: Readonly<Record<string, PinnedRoute>>, field: 'command' | 'query') => {
    const routes = new Map<string, { description: string | undefined; input: unknown }>();
    for (const entry of Object.values(entries)) {
      if (entry.topic !== topic) continue;
      const description = { description: entry.description, input: entry.input };
      const name = String(entry[field]);
      const previous = routes.get(name);
      if (previous && JSON.stringify(previous) !== JSON.stringify(description)) throw Error('PINNED_INTERFACE_AMBIGUOUS');
      routes.set(name, description);
    }
    return [...routes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  };
  const commandEntries = select(commands, 'command'), queryEntries = select(queries, 'query');
  if (!commandEntries.length && !queryEntries.length) throw Error('PINNED_INTERFACE_EMPTY');
  return `import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';
${source}
const applicationBoundary = defineApplicationReducer({
  commands: Object.fromEntries(${JSON.stringify(commandEntries)}.map(([name, entry]) => [name, {
    ...entry,
    run: (state, _arguments, tx, ctx) => applicationProgram.reduce(state, tx, ctx),
  }])),
  queries: Object.fromEntries(${JSON.stringify(queryEntries)}.map(([name, entry]) => [name, {
    ...entry,
    run: (state, arguments_, ctx) => applicationProgram.query(state, { query: name, arguments: arguments_ }, ctx),
  }])),
});
export default ${diagnosticQuery ? `{
  ...applicationBoundary,
  // Deliberate diagnostic view; application queries always use the declared boundary.
  query: (state, request, ctx) => request == null
    ? applicationProgram.query(state, null, ctx)
    : applicationBoundary.query(state, request, ctx),
}` : 'applicationBoundary'};
`;
}
