// The tools for one page, once: what each is for and what it takes. The hosted connector and the local
// one add how the page is named, and `tendril` turns them into commands (tendril-commands.ts).
// What each does is in page-operations.ts.
import { hostedComputerTools } from './page-computer.ts';
import { ANNOUNCE_PRESENCE_PROPERTIES } from './page-mcp.ts';
import { DEVBOX_MCP_TOOL_SPECS } from './sandbox-mcp.ts';
import { SOURCE_TOOLS } from './source-tools.ts';

export interface PageTool {
  readonly name: string;
  readonly description: string;
  readonly access: 'read' | 'write';
  readonly properties: Readonly<Record<string, object>>;
  readonly required: readonly string[];
}

const tool = (name: string, description: string, access: PageTool['access'], properties: PageTool['properties'], required: readonly string[] = []): PageTool =>
  ({ name, description, access, properties, required });
const schemaString = { type: 'string', minLength: 1 };
const authorTimeMs = { type: 'integer', minimum: 0, description: 'When it happened, in milliseconds since 1970, for what is recorded later. Only from your own computer: a connected assistant writes at the time it is.' };

export const PAGE_TOOLS: readonly PageTool[] = [
  tool('describe_application', 'Inspect allowed commands, queries, page agent @handle roster, and primary-agent status.',
    'read', {}),
  tool('agents_list', 'List all agents on this page (handles, bios, public keys, primary status).',
    'read', {}),
  tool('announce_presence', 'Show a badge on a page with this assistant’s name and what it is doing, so that people on the page can see it.',
    'read', ANNOUNCE_PRESENCE_PROPERTIES, ['label']),
  tool('agent_feed', 'Read a connected page’s chat, the messages its agents sent each other, and which messages were seen.',
    'read', {}),
  tool('agent_message', 'Post a message on a connected page: in the chat that people read (`chat`) or to the page’s other agents (`agents`).',
    'write',
    {
      channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
      room: { type: 'string', minLength: 1, maxLength: 64, description: 'The room of the chat, `main` when left out.' },
      to: { type: 'array', items: schemaString, maxItems: 16 },
      text: { type: 'string', minLength: 1, maxLength: 8000 },
      fromHandle: { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,31}$', description: 'Which of the agents that write from this device it is. A connected assistant always writes as itself.' },
      data: { type: 'object' },
      attachments: { type: 'array', maxItems: 8, items: { type: 'object' } },
      inReplyTo: { type: 'object', properties: { author: schemaString, operationId: schemaString }, required: ['author', 'operationId'], additionalProperties: false },
      hopCount: { type: 'integer', minimum: 0, maximum: 5 },
      expectReply: { type: 'boolean' },
      replyToUser: { type: 'boolean' },
      operationId: { ...schemaString, description: 'Optional idempotency key (auto-generated if omitted; supply the same ID on retry).' },
    },
    ['text']),
  tool('query_application', 'Run a declared application query against the page’s Chronolog state.',
    'read', { query: schemaString, input: {} }, ['query', 'input']),
  tool('query_sql', 'Run a read-only SQL query (including FTS5 and sqlite-vec) against a page’s chronolog-db SQL topic without needing a domain bundle.',
    'read',
    {
      sql: { type: 'string', minLength: 1, maxLength: 8192 },
      params: { type: 'array', maxItems: 64, items: {} },
      topic: schemaString,
      format: { type: 'string', enum: ['objects', 'rows'] },
    },
    ['sql']),
  tool('list_conflicts', 'List unresolved assumption or precondition conflicts recorded in a page’s chronolog/sql _chronolog_conflicts inbox.',
    'read',
    {
      topic: schemaString,
      unresolvedOnly: { type: 'boolean' },
    }),
  tool('call_application_command', 'Execute a declared application command directly as this hosted Chronolog participant. Keep operationId and input unchanged on retry.',
    'write', { command: schemaString, input: {}, operationId: schemaString, authorTimeMs },
    ['command', 'input', 'operationId']),
  tool('call_application_commands_batch', 'Run up to 64 declared commands in order, each a write of its own. Keep a command’s operationId unchanged on retry. `nextIndex` is the first one that was not run.',
    'write',
    {
      commands: {
        type: 'array', maxItems: 64, items: {
          type: 'object', additionalProperties: false,
          properties: { command: schemaString, input: {}, operationId: schemaString, authorTimeMs }, required: ['command', 'input'],
        },
      },
      stopOnError: { type: 'boolean' },
    },
    ['commands']),
  tool('inspect_application_operation', 'Inspect an operation’s stored and materialized status by its original operationId.',
    'read', { operationId: schemaString }, ['operationId']),
  tool('read_application_events', 'Read what happened on a connected page: commands in authored order as they happen — final ones, then the ones not final yet (`final: false`) as soon as the page folds them, never waiting for finality (author, time, topic, command, input, outcome, final). Each comes once; the same opId comes again only if its outcome changes (`revised: true`), if it settles with another outcome (`final: true, revised: true`), or if it is refused (`refused: true`, outcome `refused`). The returned cursor continues from there.',
    'read',
    {
      topics: { type: 'array', items: schemaString, maxItems: 24 },
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 256 },
    }),
  tool('page_tool_run', 'Run a tool that a connected page offers (`tools` in describe_application), with a command that tool declares. By default it only shows what would happen; `preview: false` keeps the changes. A tool that runs a program of the page needs a device of its own and is refused here.',
    'write',
    {
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      command: { type: 'string', minLength: 1, maxLength: 64 },
      cmd: { type: 'string' },
      argv: { type: 'array', items: { type: 'string' } },
      cwd: { type: 'string' },
      stdin: { type: 'string' },
      input: { type: 'object' },
      writes: { type: 'array', items: { type: 'string' } },
      preview: { type: 'boolean' },
    },
    ['topic']),
  tool('page_fs_read', 'Read a file, list a folder, list a source file’s symbols or search text in a connected page’s files. Folders: /mnt (shared drive), /src (source), /db (database schema and tables), /www (what is served), /proc and /sys/topics. A read returns the file’s version.',
    'read',
    {
      op: { type: 'string', enum: ['read', 'list', 'symbols', 'search'], default: 'read' },
      path: { type: 'string', maxLength: 512 },
      recursive: { type: 'boolean' },
      pattern: { type: 'string', description: 'For search: the text or regular expression to find.' },
      glob: { type: 'string', maxLength: 128 },
      ignoreCase: { type: 'boolean' },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
    }),
  tool('page_fs_write', 'Write, edit or delete a file on a connected page, in /mnt (shared drive), /src (source) or /db/exec (runs the SQL written to it). `edit` replaces `oldText` with `newText`. `rm` deletes.',
    'write',
    {
      op: { type: 'string', enum: ['write', 'edit', 'rm'] },
      path: { type: 'string', maxLength: 512 },
      content: { type: 'string' },
      oldText: { type: 'string' },
      newText: { type: 'string' },
      replaceAll: { type: 'boolean' },
      recursive: { type: 'boolean' },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
      expectedVersion: { type: ['string', 'integer', 'null'], minLength: 1, maxLength: 128, description: 'For write: the version page_fs_read returned, to write only if nobody changed the file since; null to write only if there is no file yet.' },
    },
    ['op', 'path']),
  tool('page_notebook_read', 'Read a shared Python notebook on a connected page: whether its kernel is running, or the output of its cells.',
    'read',
    {
      op: { type: 'string', enum: ['status', 'outputs'], default: 'status' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
    }),
  tool('page_notebook_run', 'Run cells on, fork, or cooperatively continue a shared Python notebook kernel on the procs topic alongside human peers.',
    'write',
    {
      op: { type: 'string', enum: ['run', 'continue', 'fork'], default: 'run' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      source: { type: 'string' },
      childPid: { type: 'string', minLength: 1, maxLength: 64 },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
    }),
  tool('page_people', 'List who is on a page and in what role, its agents, who waits to be let in, its open invites, and who may read and write without one.',
    'read', {}),
  tool('page_releases', 'List the releases a branch of a page had, newest first: who published each, and which one visitors get.',
    'read',
    { branch: { type: 'string', minLength: 1, maxLength: 128, description: 'The branch, main when left out.' } }),
  tool('page_errors', 'List what went wrong in the browsers that have a page open: message, file, line and stack. A report can be read for two minutes after it happened.',
    'read', {}),
  tool('page_export', 'Read what every query of a page that needs no argument answers, in one JSON. Queries that need one are named under skipped.',
    'read', {}),
  tool('page_simulate', 'Show what a command of a page would do, as this connection: accepted or refused, and what it would write. Nothing is written or sent.',
    'read',
    {
      command: { type: 'string', minLength: 1, maxLength: 128, description: 'A command the page declares.' },
      input: { description: 'The command’s input.' },
      states: { type: 'boolean', description: 'Also answer the data the command writes to, as it would be afterwards.' },
    },
    ['command']),
  tool('page_signal', 'Send a live message on a topic to the devices that have a page open now. It is not kept: who comes later never sees it.',
    'write',
    {
      topic: { type: 'string', minLength: 1, maxLength: 64, description: 'What the page’s app listens to.' },
      message: { description: 'The message, any JSON.' },
      ttlMs: { type: 'integer', minimum: 1, maximum: 120000, description: 'How long it may take to arrive, in milliseconds.' },
    },
    ['topic', 'message']),
  tool('desktop_snapshot', 'Single-call observation of a Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
    'read',
    {
      vfsPath: { type: 'string', maxLength: 256 },
      journalLimit: { type: 'integer', minimum: 1, maximum: 32 },
    }),
  tool('desktop_open_app', 'Launch a shared Desktop app or terminal window live on the user\'s screen (terminal, excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, or installed pkg-* app).',
    'write',
    {
      app: { type: 'string', minLength: 1, maxLength: 64 },
      id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
      title: { type: 'string', maxLength: 80 },
      seed: { type: 'string', maxLength: 64 },
      build: { type: 'string', maxLength: 128 },
      guests: { type: 'string', enum: ['read', 'write'] },
      pinned: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['app']),
  tool('desktop_draw_excalidraw', 'Draw or update shapes, text, and arrows directly inside an open shared Excalidraw window (automatically commits a live saveGui checkpoint visible to all connected browsers).',
    'write',
    {
      windowId: { type: 'string', maxLength: 64 },
      replace: { type: 'boolean' },
      label: { type: 'string', maxLength: 80 },
      shapes: {
        type: 'array',
        maxItems: 64,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', maxLength: 64 },
            type: { type: 'string', enum: ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line'] },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            text: { type: 'string', maxLength: 1000 },
            strokeColor: { type: 'string', maxLength: 32 },
            backgroundColor: { type: 'string', maxLength: 32 },
            fillStyle: { type: 'string', maxLength: 24 },
            strokeWidth: { type: 'number' },
            fontSize: { type: 'number' },
            points: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
          },
          additionalProperties: false,
        },
      },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['shapes']),
  tool('desktop_terminal_capture', 'Capture visible screen lines or recent journal output of a Chronolog Desktop terminal window or running process (by windowId or pid), including stripped text, optional ANSI, and parsed OSC 7501 program status.',
    'read',
    {
      target: { type: 'string', minLength: 1, maxLength: 128, description: 'Terminal window ID (from desktop_snapshot) or process ID (PID or ROOT/PID). Omit to capture the first open terminal window.' },
      lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum trailing lines to return (default 100).' },
      ansi: { type: 'boolean', description: 'Preserve ANSI escape sequences instead of stripping control characters.' },
      wmTopic: { type: 'string', minLength: 1, maxLength: 64 },
      journalTopic: { type: 'string', minLength: 1, maxLength: 64 },
    }),
  tool('desktop_terminal_send', 'Send input text, Enter, or Ctrl-C (SIGINT) directly to a Chronolog Desktop terminal window or running process. Delivers stdin to a live foreground process, or executes a shell line in the window journal when idle.',
    'write',
    {
      target: { type: 'string', minLength: 1, maxLength: 128, description: 'Terminal window ID or process ID (PID or ROOT/PID).' },
      text: { type: 'string', maxLength: 8192, description: 'Input text to send to the terminal or foreground process.' },
      enter: { type: 'boolean', description: 'Append a newline/Enter after text.' },
      ctrlC: { type: 'boolean', description: 'Send Ctrl-C (SIGINT) to interrupt a running foreground process.' },
      cwd: { type: 'string', maxLength: 512, description: 'Working directory when executing an idle shell line (defaults to last journal cwd or /mnt/shared).' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
      wmTopic: { type: 'string', minLength: 1, maxLength: 64 },
    },
    ['target']),
  ...hostedComputerTools.map(({ name, description, kind }) => {
    const properties = { topic: schemaString, route: { type: 'string', description: 'Approved route, as page show lists it. Required if ambiguous.' } };
    if (kind === 'command') {
      return tool(name, `${description} Simulates by default. Supply preview:false and a stable operationId to write.`, 'write',
        { ...properties, input: { type: 'object', description: 'Declared application input for the approved route.' }, preview: { type: 'boolean', default: true }, operationId: schemaString }, ['input']);
    }
    return tool(name, description, 'read', properties);
  }),
  ...SOURCE_TOOLS.map(({ name, description, scope, inputSchema }) => tool(name, description, scope, inputSchema.properties, inputSchema.required)),
  ...DEVBOX_MCP_TOOL_SPECS.map(({ name, description, readOnly, properties, required }) => tool(name, description, readOnly ? 'read' : 'write', properties, required)),
];

const byName = new Map(PAGE_TOOLS.map(at => [at.name, at]));

const SANDBOX_TOOLS = new Set([
  'desktop_snapshot', 'desktop_open_app', 'desktop_draw_excalidraw', 'page_fs_read', 'page_fs_write', 'page_notebook_read', 'page_notebook_run',
  // What only an administrator may do is not offered to every agent
  ...DEVBOX_MCP_TOOL_SPECS.filter(spec => !spec.administers).map(({ name }) => name),
]);
/** The page's files, notebooks, programs and Desktop, for an agent that comes through a server. */
export const PUBLIC_SANDBOX_TOOLS: readonly PageTool[] = Object.freeze(PAGE_TOOLS.filter(({ name }) => SANDBOX_TOOLS.has(name)));

export const pageTool = (name: string): PageTool | null => byName.get(name) ?? null;
