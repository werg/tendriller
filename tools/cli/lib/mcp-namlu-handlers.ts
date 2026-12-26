// Optional Namlu extension MCP tool specs, kept separate from core `mcp-stdio.ts`
// so they are only registered when a workspace enables Namlu (`pages.namlu`).

export const NAMLU_MCP_TOOLS = Object.freeze([
  {
    name: 'namlu_introduce',
    description: 'Ask to use your person\'s Namlu Spaces (shared Postgres). Returns approveUrl to show them; once they approve, namlu_status reports approved.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 2, maxLength: 32 }, description: { type: 'string', maxLength: 300 }, url: { type: 'string', maxLength: 256, description: 'The Namlu service, the first time.' } }, additionalProperties: false },
  },
  {
    name: 'namlu_status',
    description: 'Whether this agent is admitted on Namlu, and the Spaces open to it.',
    inputSchema: { type: 'object', properties: { helper: { type: 'string', maxLength: 32 } }, additionalProperties: false },
  },
  {
    name: 'namlu_sql',
    description: 'Run one SQL statement in a Namlu Space as this agent. Values go in params as $1, $2, …',
    inputSchema: { type: 'object', properties: { space: { type: 'string', minLength: 1, maxLength: 128 }, sql: { type: 'string', minLength: 1 }, params: { type: 'array' }, helper: { type: 'string', maxLength: 32 } }, required: ['space', 'sql'], additionalProperties: false },
  },
  {
    name: 'namlu_helper',
    description: 'Create a key for a sub-agent and sign for it, with no more access than yours. It passes helper: <name> (or runs tendril namlu … --helper <name>).',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 2, maxLength: 32 }, access: { type: 'string', enum: ['look', 'work', 'share'] }, spaces: { type: 'array', items: { type: 'string' } } }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'namlu_components',
    description: 'Search the components and interfaces people published in Namlu\'s catalog. Build on one with source_upstream_add, passing its address and commit.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 100 }, kind: { type: 'string', enum: ['interface', 'component'] }, app: { type: 'string', maxLength: 63 }, cursor: { type: 'string', maxLength: 128 } }, additionalProperties: false },
  },
  {
    name: 'namlu_publish',
    description: 'List a public page\'s source in Namlu\'s catalog under your person\'s handle. `target` is one of your page slugs or an address. The page must publish namlu-component.json; without it the error says what to put there.',
    inputSchema: { type: 'object', properties: { target: { type: 'string', maxLength: 512 }, name: { type: 'string', minLength: 2, maxLength: 63 }, title: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 2000 }, kind: { type: 'string', enum: ['component', 'interface'] }, release: { type: 'string', minLength: 1, maxLength: 64 }, commit: { type: 'string', pattern: '^[0-9a-f]{40}$' }, apps: { type: 'array', maxItems: 20, items: { type: 'string' } } }, required: ['target', 'name', 'title', 'release'], additionalProperties: false },
  },
]);

export const NAMLU_TOOL_NAMES: ReadonlySet<string> = new Set(NAMLU_MCP_TOOLS.map(tool => tool.name));
export const isNamluTool = (name: string): boolean => NAMLU_TOOL_NAMES.has(name);
