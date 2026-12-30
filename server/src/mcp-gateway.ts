import { branded } from './brand';
import { isJsonRecord, parseJson } from '../../contract/json.ts';
import { channelNotices } from "./channel-notices";
import { DEVBOX_MCP_TOOL_SPECS } from "../../contract/sandbox-mcp.ts";
/**
 * Hosted `/mcp` JSON-RPC gateway, `/v1/apps/:appId/*` HTTPS polling gateway, and `/connections` UI.
 *
 * Uses OAuth-token-wrapped keys (`wrapPrivateKey` extracted from the Bearer token in RAM only)
 * to execute directly inside each page's hosted Chronolog MCP participant with zero local daemon
 * or WebSocket adapter proxy.
 */
import { archivePage, lifecycleUsage, listAccountPages, parseListQuery, restorePage, setPinned } from './page-lifecycle';
import { createOwnerPage } from './owner-pages';
import { actionCatalog, delegationManagePath, submitAgentAction, type AgentDelegation } from './agent-actions';
import { registerAccountAgent } from './agents';
import { getAccountEntitlements } from './billing/entitlements';
import { getChangelog, listActiveBroadcasts } from './broadcasts';
import type { Env } from './env';
import { assistantDiscovery, assistantGuide, assistantGuides } from './mcp-guide';
import { MCP_APP_INBOX_URI, MCP_APP_MIME_TYPE, renderTendrillerMcpAppHtml } from './mcp-app-inbox';
import { serviceIdentity } from './service-identity';
import { browserIdentity, ensureOAuthSchema, redirect } from './accounts/oauth-data';
import { inspectAccessToken } from './accounts/oauth-tokens';
import { clientLabel } from './accounts/oauth-open-clients';
import { base64url } from './accounts/oauth-support';
import { accountNav, renderShell, servicePage } from './accounts/ui';
import { copyAttrs, renderCopyText, SITE_COPY } from './site-copy';
import { escapeHtml } from './inject';
import {
  mcpConnectExternalProvider,
  mcpInvokeExternalConnection,
  mcpListExternalConnections,
  renderAccountExternalConnectionsSection,
  renderExternalConnectionsSectionHtml,
  type ExternalConnectionsView,
} from './oauth-outbound/routes';
import { knownCode, logFault } from './mcp-errors';
import { HttpError, isPlainObject, json, readBody } from './http';
import { hostedComputerTools } from './mcp-computer';
import { FEEDBACK_TOOL_SCHEMA } from '../../contract/feedback.ts';
import { recordAgentFeedback } from './feedback';
import { sourceTool, sourceToolDescriptors } from '../../contract/source-tools.ts';
import { sha256Hex } from './ids';
import { OWNED_WAIT_SCOPE, ownedPage, ownedWaitResult, requireOwnedPage } from './mcp-owned-wait';
import { repeatable, toolListed, toolTitle, toolWithheld } from './mcp-tool-list';
import { validateSchema } from '../../contract/index.ts';
import { connectedPage, listConnected, MAY_USE, resolveConnection } from './assistant-access';
import { APP_ID, REQUEST_LIMIT, REQUEST_READ_MS, mcpOAuth, fields, requireScope, string, type McpPrincipal, type Rpc, UNPORTED_TOOLS } from './mcp-shared';
import {
  clientOffersTasks, completedText, openWaitTask, pageLabel, signWaitTask, TASKS_EXTENSION, unknownTask,
  WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, waitPollMs, WAIT_TOOL, WAIT_TOOL_DESCRIPTION, waitMemoKey, waitTasksAvailable, type WaitCheck, type WaitTask,
} from './mcp-wait';
import { holdWait, WAIT_HEADER } from './mcp-wait-hold';
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  clampListenSeconds,
  formatReplyWithListen,
  formatReplyWithoutListen,
  listenLoopInstructions,
  type IncomingFeedMessage,
} from '../../contract/agent-listen.ts';
import { ANNOUNCE_PRESENCE_PROPERTIES, listenOutcome, PROGRAM_TOOLS } from '../../contract/page-mcp.ts';
import { COMMAND_ONLY, COMMAND_TOOLS, MAX_LINE, NO_SHELL, runCommandLine, type ShellAsks, type ShellRun } from './mcp-commands';
import { SHELL_METHOD } from './shell/run';
import type { CommandKind } from '../../contract/tendril-commands.ts';
import { clientSpeaksFinalEvents, eventError, EVENT_TYPES, EVENTS_EXTENSION, eventsAvailable, parseEventRequest } from './mcp-events';

const PROTOCOL = '2025-11-25';
const supported = [PROTOCOL, '2025-06-18', '2025-03-26', '2026-07-28'];
const discoveryMethods = new Set(['initialize', 'server/discover', 'ping', 'tools/list', 'resources/list', 'resources/templates/list', 'resources/read']);
const schemaString = { type: 'string', minLength: 1 };
const app = { applicationId: { type: 'string', pattern: '^[a-f0-9]{64}$' } };
const handlePattern = '^[a-z][a-z0-9_-]{1,31}$';

const tool = (name: string, description: string, scope: string | null, properties: object, required: string[], readOnlyHint = true) => ({
  name,
  title: toolTitle(name),
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  securitySchemes: [{ type: 'oauth2', scopes: scope ? [scope] : [] }],
  annotations: { title: toolTitle(name), readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: repeatable(name, properties, required), openWorldHint: !readOnlyHint },
  scope,
});

const commandTool = (name: CommandKind, description: string) => tool(name, description, name === 'read' ? 'applications:read' : 'applications:write', {
  command: { type: 'string', minLength: 1, maxLength: MAX_LINE, description: 'A line of shell, for example `rg -n total /src | head` or `tendril data query items | jq length`.' },
  page: { type: 'string', pattern: '^[a-z2-7]{12}$', description: 'The page, by its id. Optional when one page is connected, or for a tendril command that needs none.' },
  cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'The folder to run in: the `cwd` of the last result, to go on there.' },
  stdin: { type: 'string', description: 'Text for the first command to read.' },
}, ['command'], name === 'read');

const tools = [
  commandTool('read', 'Look at the pages of the account with a line of shell. Changes nothing. A page’s own shell has its files: /src (source), /mnt (shared drive), /db (data), /www (what is served); with ls, cat, rg, sed, jq, git and pipes. `tendril` commands read the rest: pages, queries, SQL, events, chat, history. `tendril help` lists them.'),
  commandTool('change', 'Change a page with a line of shell, and keep what it writes: edit files in /src or /mnt, commit, run a page command, post in its chat, make a page. `tendril help` lists the commands. Deleting pages and branches, and who gets in, is for the manage tool.'),
  commandTool('manage', 'Run a tendril command that deletes something or decides who sees it: archive or delete a page, make one that anybody sees, choose, limit or delete a branch, drop a command the page stands at, run an account action. Some wait for the owner’s approval. `tendril help` lists them under manage.'),
  {
    ...tool('tendril_guide', 'Read Tendriller’s documentation on one topic: building a page, connecting one, its capabilities, pricing, security or troubleshooting. Returns the document’s text. Works before sign-in.', null,
      { topic: { type: 'string', enum: Object.keys(assistantGuides), default: 'start' } }, []),
    securitySchemes: [{ type: 'noauth' }],
  },
  {
    ...tool('get_broadcasts', 'Read the notices Tendriller has published about this service: maintenance, security advisories and updates, with the public keys that verify them. Works before sign-in.', null,
      {
        audience: { type: 'string', enum: ['agents', 'mcp', 'page_owners', 'page_all', 'dashboard'] },
        since: { type: 'integer', minimum: 0 },
      }, []),
    securitySchemes: [{ type: 'noauth' }],
  },
  tool('get_changelog', 'Read what changed in Tendriller: new features, breaking changes, security fixes and what goes away.', null, {
      since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'From this day on, YYYY-MM-DD.' },
      category: { type: 'string', enum: ['feature', 'deprecation', 'breaking', 'security'] },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 10 },
    }, []),
  {
    ...tool('get_profile', 'Show which Tendriller account is linked, its plan and usage, and the address of this service.', null, {}, []),
    _meta: { 'openai/profile': true },
    outputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, serviceOrigin: { type: 'string' }, environment: { type: 'object' }, build: { type: 'object' },
        readiness: { type: 'object' }, setup: { type: 'object' }, broadcasts: { type: 'object' }, account: { type: 'object' },
      },
      required: ['id'],
    },
  },
  tool('report_feedback', 'Send a bug report or feature request to the Tendriller team when the user asks to. It sends only the fields given here, and the team can read them.', null,
    FEEDBACK_TOOL_SCHEMA.properties, [...FEEDBACK_TOOL_SCHEMA.required], false),
  tool('register_agent', 'Register a workspace maintenance agent under this linked account. Choose a short, speakable lowercase handle (e.g. atlas, reviewer) and optional bio, generate an ML-DSA-65 signing key and one post-quantum ML-KEM-768 key-wrap key pair first (`tendril workspace key` prints the public keys), and send only the public keys. One agent uses this one key set across all its pages. Returns a private agent token once. Calling again with the same handle rotates the token and keys only while that agent has no page access, raised delegation or connections; otherwise use another handle.',
    'tendrils:create',
    {
      handle: { type: 'string', pattern: handlePattern, description: 'Self-chosen lowercase handle (2-32 chars: a-z, 0-9, _, -).' },
      bio: { type: 'string', maxLength: 160, description: 'Optional short summary of this agent’s role or capabilities.' },
      publicKey: { type: 'string', pattern: '^[A-Za-z0-9_-]{2603}$' },
      wrapKey: { type: 'string', pattern: '^[0-9a-f]{2368}$', description: 'ML-KEM-768 key-wrap public key (2368 lowercase hex) that page members seal data keys to.' },
    },
    ['handle', 'publicKey', 'wrapKey'], false),
  tool('list_tendrils', 'List the pages this assistant may use, 100 per call: those made through this server, by any assistant of the account, and those the owner let it use. Only these can be read or changed here. `list_pages` lists all pages of the account.',
    'tendrils:list', { cursor: { type: 'string', pattern: '^[a-z2-7]{12}$' } }, []),
  tool('list_pages', 'List and search every page of the linked account (active, archived, or archived with the host copy deleted), with active-page and storage usage. Total pages are unlimited; only active pages count toward the plan limit.',
    'tendrils:list', {
      search: { type: 'string', maxLength: 100, description: 'Match title, workspace slug, page id or subdomain.' },
      state: { type: 'string', enum: ['all', 'active', 'archived', 'host_data_deleted', 'pinned'] },
      sort: { type: 'string', enum: ['last_active', 'created', 'size'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string', maxLength: 64 },
    }, []),
  tool('archive_page', 'Archive a page to free an active-page slot. Nothing is deleted on any device; the page stays listed and can be restored.',
    'tendrils:create', { page: { type: 'string', pattern: '^[a-z2-7]{12}$' } }, ['page'], false),
  tool('create_page', 'Create a new Tendriller page owned by the linked account. Returns the new page id and URL. Its first source commit, with its tendril.json, begins the page. Every assistant connected to the account may use the page, those connected later too.',
    'tendrils:create', {
      name: { type: 'string', minLength: 1, maxLength: 100, description: 'Display name for the new page.' },
      publicRead: { type: 'boolean', description: 'When true, allow signed-out visitors to read the page.' },
      icon: { type: 'string', maxLength: 16, description: 'Optional emoji or short icon label.' },
      theme_color: { type: 'string', maxLength: 32, description: 'Optional CSS hex theme color.' },
    }, ['name'], false),
  tool('restore_page', 'Restore an archived page to active (archiving the least recently used idle page first if the account is at its active limit). When the host copy was deleted, the result says reseed: "required": a device or the agent that has the page re-seeds it (tendril page restore <slug>).',
    'tendrils:create', { page: { type: 'string', pattern: '^[a-z2-7]{12}$' } }, ['page'], false),
  tool('pin_page', 'Pin or unpin a page. Pinned pages are never archived or deleted automatically.',
    'tendrils:create', { page: { type: 'string', pattern: '^[a-z2-7]{12}$' }, pinned: { type: 'boolean' } }, ['page', 'pinned'], false),
  tool('account_actions_read', 'List the account actions this assistant can run or request, and whether they run at once or wait for the owner’s approval. With `request_id`, show what became of one request.',
    'tendrils:create', { request_id: { type: 'string', pattern: '^[a-f0-9-]{36}$', description: 'A request that account_action_run returned.' } }, []),
  tool('account_action_run', 'Run one account action from account_actions_read: delete or fork a page, change its address or who can use it, change account settings, or manage a team. It runs at once only if the owner set this connection to trusted. Otherwise it changes nothing and returns a `reviewUrl` where the owner approves it.',
    'tendrils:create',
    {
      action: { type: 'string', minLength: 1, maxLength: 64, description: 'An action name from account_actions_read, for example page.delete.' },
      params: { type: 'object', description: 'What that action takes.' },
      check: { type: 'boolean', description: 'Only say whether it would run at once or need approval.' },
    }, ['action'], false),
  {
    ...tool(
      'open_tendriller_inbox',
      'Show the connected pages and the latest chat messages of one of them, as an interactive view where the client can display one and as text elsewhere.',
      'tendrils:list',
      { applicationId: app.applicationId },
      [],
    ),
    _meta: {
      ui: { resourceUri: MCP_APP_INBOX_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Tendriller Inbox' },
          { type: 'global', title: 'Tendriller' },
        ],
      },
    },
  },
  tool('list_external_connections', 'List this account’s external OAuth connections (Google, GitHub, Linear, Notion, Slack, etc.) and live provider availability/actions on this host.',
    'applications:read', {}, []),
  tool('connect_external_provider', 'Start a wrapped Tier B (host-brokered) external OAuth connection so this MCP assistant can access an external service even when no browser UI or local agent is open. Share the returned authorize_url with the user in chat; K_conn auto-seals to this MCP grant’s wrap key (zero plaintext tokens or keys at rest). Request only the exact minimal scopes needed.',
    'applications:write',
    {
      provider: { type: 'string', pattern: '^(?:[a-z0-9][a-z0-9_-]{1,31}|custom:[a-z0-9][a-z0-9_-]{1,31})$', description: 'Built-in provider id (e.g. google, github, linear) or custom:<slug>.' },
      scopes: { type: 'array', items: schemaString, maxItems: 32, description: 'Minimal OAuth scopes to request (Google uses incremental authorization).' },
      actions: { type: 'array', items: schemaString, maxItems: 64, description: 'Optional subset of allowlisted action IDs (defaults to provider actions).' },
      custody: { type: 'string', enum: ['personal', 'page'], default: 'personal' },
      page_id: { type: 'string', pattern: '^[a-z2-7]{12}$' },
      label: { type: 'string', maxLength: 80 },
    },
    ['provider'], false),
  tool('invoke_external_connection', 'Invoke an allowlisted action on a connected external OAuth provider (e.g. google.calendar.events:list, github.issues:list) through Tendriller’s SSRF-hardened wrapped proxy, with no browser UI or local agent required.',
    'applications:write',
    {
      connection_id: { type: 'string', pattern: '^oc_[a-z2-7]{26}$' },
      action: schemaString,
      params: { type: 'object' },
      query: { type: 'object' },
      body: {},
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      url: schemaString,
      headers: { type: 'object' },
      connection_key: { type: 'string', maxLength: 64, description: 'Optional explicit K_conn if the connection was not created by this MCP grant.' },
    },
    ['connection_id', 'action'], false),
  tool('describe_application', 'Inspect allowed commands, queries, page agent @handle roster, and primary-agent status.',
    'applications:read', app, ['applicationId']),
  tool('agents_list', 'List all agents on this page (handles, bios, public keys, primary status).',
    'applications:read', app, ['applicationId']),
  tool('announce_presence', 'Show a badge on a page with this assistant’s name and what it is doing, so that people on the page can see it.',
    'applications:read', { ...app, ...ANNOUNCE_PRESENCE_PROPERTIES }, ['applicationId', 'label'], false),
  tool('agent_feed', 'Read a connected page’s chat, the messages its agents sent each other, and which messages were seen.',
    'applications:read', app, ['applicationId']),
  tool(WAIT_TOOL, WAIT_TOOL_DESCRIPTION, 'applications:read',
    {
      applicationId: { ...app.applicationId, description: 'The page to wait on. Optional when this connection has exactly one page.' },
      page: { type: 'string', pattern: '^[a-z2-7]{12}$', description: 'Any page the linked account owns (an id from list_pages, or the page you just made), with no /connections step. Content-free unless the page is also connected. Use instead of applicationId.' },
      after: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,78}$', description: `The \`after\` cursor the last ${WAIT_TOOL} result returned: wait for messages/writes after it. Omit to wait from now.` },
      timeoutSeconds: { type: 'integer', minimum: 0, maximum: HOSTED_LISTEN_MAX_SECONDS, description: `Seconds to long-poll on MCP clients without MCP tasks (default ${HOSTED_LISTEN_DEFAULT_SECONDS}, max ${HOSTED_LISTEN_MAX_SECONDS}; 0 checks immediately).` },
    }, []),
  tool('agent_message', 'Post a message on a connected page: in the chat that people read (`chat`) or to the page’s other agents (`agents`). A chat message then waits up to `timeoutSeconds` for the next one and returns it in the same result. `listenAfter: false` returns at once.',
    'applications:write',
    {
      ...app,
      channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
      to: { type: 'array', items: schemaString, maxItems: 16 },
      text: { type: 'string', minLength: 1, maxLength: 8000 },
      data: { type: 'object' },
      attachments: { type: 'array', maxItems: 8, items: { type: 'object' } },
      inReplyTo: { type: 'object', properties: { author: schemaString, operationId: schemaString }, required: ['author', 'operationId'], additionalProperties: false },
      hopCount: { type: 'integer', minimum: 0, maximum: 5 },
      expectReply: { type: 'boolean' },
      replyToUser: { type: 'boolean' },
      listenAfter: { type: 'boolean', description: 'Whether to wait for the next message after posting, as wait_for_messages does. Default true in `chat` unless expectReply is false.' },
      timeoutSeconds: { type: 'integer', minimum: 0, maximum: HOSTED_LISTEN_MAX_SECONDS, description: `Seconds to long-poll when listenAfter is active on non-task clients (default ${HOSTED_LISTEN_DEFAULT_SECONDS}, max ${HOSTED_LISTEN_MAX_SECONDS}).` },
      operationId: { ...schemaString, description: 'Optional idempotency key (auto-generated if omitted; supply the same ID on retry).' },
    },
    ['applicationId', 'text'], false),
  tool('query_application', 'Run a declared application query against the page’s Chronolog state.',
    'applications:read', { ...app, query: schemaString, input: {} }, ['applicationId', 'query', 'input']),
  tool('query_sql', 'Run a read-only SQL query (including FTS5 and sqlite-vec) against a page’s chronolog-db SQL topic without needing a domain bundle.',
    'applications:read',
    {
      ...app,
      sql: { type: 'string', minLength: 1, maxLength: 8192 },
      params: { type: 'array', maxItems: 64, items: {} },
      topic: schemaString,
      format: { type: 'string', enum: ['objects', 'rows'] },
    },
    ['applicationId', 'sql']),
  tool('query_as_of', 'Time-travel read-only query against a historical opId or timestamp without mutating live state.',
    'applications:read',
    {
      ...app,
      topic: schemaString,
      sql: { type: 'string', minLength: 1, maxLength: 8192 },
      params: { type: 'array', maxItems: 64, items: {} },
      input: {},
      format: { type: 'string', enum: ['objects', 'rows'] },
      opId: schemaString,
      atTimestampMs: { type: 'integer', minimum: 0 },
    },
    ['applicationId', 'topic']),
  tool('list_conflicts', 'List unresolved assumption or precondition conflicts recorded in a page’s chronolog/sql _chronolog_conflicts inbox.',
    'applications:read',
    {
      ...app,
      topic: schemaString,
      unresolvedOnly: { type: 'boolean' },
    },
    ['applicationId']),
  tool('propose_sql_branch', 'Run speculative SQL edits in an isolated zero-copy branch, compute exact row diffs and row-version guards, and submit a human-reviewable Data PR into a chronolog/workflow topic without mutating live tables.',
    'applications:write',
    {
      ...app,
      title: { type: 'string', minLength: 1, maxLength: 200 },
      statements: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sql: { type: 'string', minLength: 1, maxLength: 8192 },
            params: { type: 'array', maxItems: 64, items: {} },
          },
          required: ['sql'],
        },
      },
      topic: schemaString,
      workflowTopic: schemaString,
      withRowGuards: { type: 'boolean' },
      operationId: schemaString,
    },
    ['applicationId', 'title', 'statements', 'operationId'], false),
  tool('query_multiple_applications', 'Run up to 8 read-only queries at once on connected pages, each one a query the page declares or read-only SQL.',
    'applications:read',
    {
      targets: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...app,
            query: schemaString,
            input: {},
            sql: { type: 'string', minLength: 1, maxLength: 8192 },
            params: { type: 'array', maxItems: 64, items: {} },
            topic: schemaString,
            format: { type: 'string', enum: ['objects', 'rows'] },
          },
          required: ['applicationId'],
        },
      },
    },
    ['targets']),
  tool('call_application_command', 'Execute a declared application command directly as this hosted Chronolog participant. Keep operationId and input unchanged on retry.',
    'applications:write', { ...app, command: schemaString, input: {}, operationId: schemaString },
    ['applicationId', 'command', 'input', 'operationId'], false),
  ...hostedComputerTools.map(({ name, description, kind, topicKind }) => {
    const selector = { ...app, topic: schemaString, route: { type: 'string', description: 'Approved route from describe_application. Required if ambiguous.' } };
    if (kind === 'query') {
      const props = topicKind === 'vfs'
        ? { ...selector, input: { type: 'object', description: 'Query input (e.g. { path: "/shared" } or { path: "/shared/app/page.tsx", encoding: "utf8" }).' } }
        : selector;
      return tool(name, description, 'applications:read', props, topicKind === 'vfs' ? ['applicationId', 'input'] : ['applicationId']);
    }
    return tool(name, description + ' Simulates by default. Supply preview:false and a stable operationId to write.',
      'applications:write', { ...selector, input: { type: 'object', description: 'Declared application input for the approved route.' },
        preview: { type: 'boolean', default: true }, operationId: schemaString },
      ['applicationId', 'input'], false);
  }),
  ...sourceToolDescriptors(app).map(({ name, description, inputSchema }) => {
    const write = sourceTool(name)!.scope === 'write';
    return tool(name, description, write ? 'applications:write' : 'applications:read', inputSchema.properties, [...(inputSchema.required ?? [])], !write);
  }),
  tool('call_application_commands_batch', 'Execute a sequential batch of up to 16 idempotent declared commands. Each command keeps its own stable operationId.',
    'applications:write',
    {
      ...app,
      commands: {
        type: 'array', maxItems: 16, items: {
          type: 'object', additionalProperties: false,
          properties: { command: schemaString, input: {}, operationId: schemaString },
          required: ['command', 'input', 'operationId'],
        },
      },
      stopOnError: { type: 'boolean' },
    },
    ['applicationId', 'commands'], false),
  tool('inspect_application_operation', 'Inspect an operation’s stored and materialized status by its original operationId.',
    'applications:read', { ...app, operationId: schemaString }, ['applicationId', 'operationId']),
  tool('read_application_events', 'Read what happened on a connected page: commands in authored order as they happen — final ones, then the ones not final yet (`final: false`) as soon as the page folds them, never waiting for finality (author, time, topic, command, input, outcome, final). Each comes once; the same opId comes again only if its outcome changes (`revised: true`), if it settles with another outcome (`final: true, revised: true`), or if it is refused (`refused: true`, outcome `refused`). The returned cursor continues from there.',
    'applications:read',
    {
      ...app,
      topics: { type: 'array', items: schemaString, maxItems: 24 },
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 256 },
    },
    ['applicationId']),
  tool('page_tool_run', 'Run a tool that a connected page offers (`tools` in describe_application), with a command that tool declares. By default it only shows what would happen; `preview: false` keeps the changes. A tool that runs a program of the page needs a device of its own and is refused here.',
    'applications:write',
    {
      ...app,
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
    ['applicationId', 'topic'], false),
  tool('page_os_exec', 'Run a shell command directly on the page Wasm OS (auto-discovers os/<name>, defaulting to os/dev), matching the CLI. Unified Chronolog POSIX/Plan 9 mounts are live at /mnt (shared drive), /src (writable Git source repo), /db (zero-copy /db/main.sqlite + /db/<topic>/tables/*.{jsonl,csv} + writable /db/exec), /www (served $publications bundle), /proc (live processes), and /sys (topics JSON + writable /sys/topics/<t>/ctl). What a command changes is one atomic write; one that changed nothing is answered without a write.',
    'applications:write',
    {
      ...app,
      cmd: { type: 'string', minLength: 1 },
      argv: { type: 'array', items: { type: 'string' } },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      cwd: { type: 'string' },
      stdin: { type: 'string' },
      preview: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['applicationId'], false),
  tool('page_fs_read', 'Read a file, list a folder, list a source file’s symbols or search text in a connected page’s files. Folders: /mnt (shared drive), /src (source), /db (database schema and tables), /www (what is served), /proc and /sys/topics. A read returns the file’s version.',
    'applications:read',
    {
      ...app,
      op: { type: 'string', enum: ['read', 'list', 'symbols', 'search'], default: 'read' },
      path: { type: 'string', maxLength: 512 },
      recursive: { type: 'boolean' },
      pattern: { type: 'string', description: 'For search: the text or regular expression to find.' },
      glob: { type: 'string', maxLength: 128 },
      ignoreCase: { type: 'boolean' },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['applicationId']),
  tool('page_fs_write', 'Write, edit or delete a file on a connected page, in /mnt (shared drive), /src (source) or /db/exec (runs the SQL written to it). `edit` replaces `oldText` with `newText`. `rm` deletes.',
    'applications:write',
    {
      ...app,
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
    ['applicationId', 'op', 'path'], false),
  tool('page_fork_and_test', 'Speculatively apply edits and/or run a shell test command inside an O(1) isolated branch, return the structured VFS diff and test output, and optionally publish atomically on pass (publishOnPass) or save a reviewable proposal under /shared/proposals/ (proposeTitle).',
    'applications:write',
    {
      ...app,
      cmd: { type: 'string' },
      edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', minLength: 1, maxLength: 512 },
            oldText: { type: 'string' },
            newText: { type: 'string' },
            replaceAll: { type: 'boolean' },
            content: { type: 'string' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      publishOnPass: { type: 'boolean' },
      proposeTitle: { type: 'string', maxLength: 160 },
      proposalPath: { type: 'string', maxLength: 256 },
    },
    ['applicationId'], false),
  tool('page_notebook_read', 'Read a shared Python notebook on a connected page: whether its kernel is running, or the output of its cells.',
    'applications:read',
    {
      ...app,
      op: { type: 'string', enum: ['status', 'outputs'], default: 'status' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
    },
    ['applicationId']),
  tool('page_notebook_run', 'Run cells on, fork, or cooperatively continue a shared Python notebook kernel on the procs topic alongside human peers.',
    'applications:write',
    {
      ...app,
      op: { type: 'string', enum: ['run', 'continue', 'fork'], default: 'run' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      source: { type: 'string' },
      childPid: { type: 'string', minLength: 1, maxLength: 64 },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
    },
    ['applicationId'], false),
  tool('page_people', 'List who is on a page and in what role, its agents, who waits to be let in, its open invites, and who may read and write without one.',
    'applications:read', app, ['applicationId']),
  tool('page_releases', 'List the releases a branch of a page had, newest first: who published each, and which one visitors get.',
    'applications:read',
    { ...app, branch: { type: 'string', minLength: 1, maxLength: 128, description: 'The branch, main when left out.' } },
    ['applicationId']),
  tool('page_errors', 'List what went wrong in the browsers that have a page open: message, file, line and stack. A report can be read for two minutes after it happened.',
    'applications:read', app, ['applicationId']),
  tool('page_export', 'Read what every query of a page that needs no argument answers, in one JSON. Queries that need one are named under skipped.',
    'applications:read', app, ['applicationId']),
  tool('page_simulate', 'Show what a command of a page would do, as this connection: accepted or refused, and what it would write. Nothing is written or sent.',
    'applications:read',
    {
      ...app,
      command: { type: 'string', minLength: 1, maxLength: 128, description: 'A command the page declares.' },
      input: { description: 'The command’s input.' },
      states: { type: 'boolean', description: 'Also answer the data the command writes to, as it would be afterwards.' },
    },
    ['applicationId', 'command']),
  tool('page_signal', 'Send a live message on a topic to the devices that have a page open now. It is not kept: who comes later never sees it.',
    'applications:write',
    {
      ...app,
      topic: { type: 'string', minLength: 1, maxLength: 64, description: 'What the page’s app listens to.' },
      message: { description: 'The message, any JSON.' },
      ttlMs: { type: 'integer', minimum: 1, maximum: 120000, description: 'How long it may take to arrive, in milliseconds.' },
    },
    ['applicationId', 'topic', 'message'], false),
  tool('page_check', 'Build a page from a commit of its source and list what is wrong, by file and line. Publishes nothing.',
    'applications:read',
    { ...app, ref: { type: 'string', minLength: 1, maxLength: 256, description: 'A branch, tag or commit. The default branch when left out.' } },
    ['applicationId']),
  tool('page_templates', 'List the templates a new page can start from: what each is for, and the settings it takes.', null, {}, []),
  tool('page_start', 'Start a page that has no source yet as a copy of a template: its files are committed as the page’s source, to change and then publish.',
    'applications:write',
    {
      ...app,
      template: { type: 'string', minLength: 1, maxLength: 64, description: 'A template, as page_templates names them.' },
      params: { type: 'object', maxProperties: 64, description: 'Settings of the template. Its title is the page’s name when left out.' },
    },
    ['applicationId', 'template'], false),
  tool('page_publish', 'Build a page from its source and publish it: everyone who may visit the page gets it. What is wrong with the source is listed by file and line, and then nothing is published. A changed program of a topic takes effect when the owner or an administrator next opens the page.',
    'applications:write',
    {
      ...app,
      branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$', description: 'main (when left out) is what visitors get, built from the default source branch. Another one, such as preview, is built from the source branch of that name.' },
      ref: { type: 'string', minLength: 1, maxLength: 256, description: 'What to build another branch than main from: a source branch, tag or commit.' },
      passive: { type: 'boolean', description: 'For the first release of a page that nobody answers. Without it, the answer says how to hear what people write there.' },
    },
    ['applicationId'], false),
  tool('page_rollback', 'Give visitors an earlier release of a page again. It is published as a new release, and the source stays as it is.',
    'applications:write',
    {
      ...app,
      revision: { type: 'integer', minimum: 1, description: 'The release, as page_releases numbers them. The one before the current one when left out.' },
      branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$', description: 'The branch, main when left out.' },
    },
    ['applicationId'], false),
  tool('page_build', 'Build, lint, AST-inspect, and optionally publish a Tendriller page 100% on-sandbox inside an os/<name> Wasm OS reducer via /pkg/tendril-build (Oxc Wasm) with zero local CLI or downloads. Supports building directly from /src (the mounted Git source repo), /mnt/shared/app, or pageDir: "auto". Defaults to preview: true on an isolated branch; pass publishBranch to store built assets and publish a signed release to $publications.',
    'applications:write',
    {
      ...app,
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      pageDir: { type: 'string', minLength: 1, maxLength: 256 },
      outDir: { type: 'string', minLength: 1, maxLength: 256 },
      importmapPath: { type: 'string', maxLength: 256 },
      minify: { type: 'boolean' },
      lint: { type: 'boolean' },
      lintOnly: { type: 'boolean' },
      astPath: { type: 'string', minLength: 1, maxLength: 256 },
      preview: { type: 'boolean' },
      publishBranch: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' },
      sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
    },
    ['applicationId'], false),
  tool('desktop_snapshot', 'Single-call observation of a Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
    'applications:read',
    {
      ...app,
      vfsPath: { type: 'string', maxLength: 256 },
      journalLimit: { type: 'integer', minimum: 1, maximum: 32 },
    },
    ['applicationId']),
  tool('desktop_open_app', 'Launch a shared Desktop app or terminal window live on the user\'s screen (terminal, excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, or installed pkg-* app).',
    'applications:write',
    {
      ...app,
      app: { type: 'string', minLength: 1, maxLength: 64 },
      id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
      title: { type: 'string', maxLength: 80 },
      seed: { type: 'string', maxLength: 64 },
      build: { type: 'string', maxLength: 128 },
      guests: { type: 'string', enum: ['read', 'write'] },
      pinned: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['applicationId', 'app'], false),
  tool('desktop_draw_excalidraw', 'Draw or update shapes, text, and arrows directly inside an open shared Excalidraw window (automatically commits a live saveGui checkpoint visible to all connected browsers).',
    'applications:write',
    {
      ...app,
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
    ['applicationId', 'shapes'], false),
  tool('desktop_notebook_run', 'Run Python code in an open Desktop Notebook window\'s kernel (auto-discovers the Notebook window\'s procTopic and pid from wm) and return structured cell outputs.',
    'applications:write',
    {
      ...app,
      windowId: { type: 'string', maxLength: 64 },
      pid: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 64 },
      cell: { type: 'string', maxLength: 64 },
      source: { type: 'string' },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
    },
    ['applicationId', 'source'], false),
  tool('source_check', 'Run deterministic in-log CI / pre-merge checks (domain.mjs reducer lint, Oxc Wasm build via tendril-build.wasm, and optional shell test command) on an isolated ephemeral branch with zero log writes.',
    'applications:read',
    {
      ...app,
      ref: { type: 'string', minLength: 1, maxLength: 256 },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      cmd: { type: 'string' },
      lint: { type: 'boolean' },
      build: { type: 'boolean' },
      minify: { type: 'boolean' },
      sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
    },
    ['applicationId']),
  ...DEVBOX_MCP_TOOL_SPECS.map(spec => tool(
    spec.name,
    spec.description,
    spec.scope as 'applications:read' | 'applications:write',
    { ...app, ...spec.properties },
    ['applicationId', ...spec.required],
    spec.readOnly,
  )),
  tool('audit_verifications', 'Recompute and audit active topic verification derivations on this page, reporting any output mismatches or skipped derivations.',
    'applications:read', app, ['applicationId']),
];

/** A tool hosted MCP refuses: it runs a program, or the page log does not offer what it needs yet. */
export function hostedToolUnported(name: string): boolean {
  return Object.hasOwn(UNPORTED_TOOLS, name) || PROGRAM_TOOLS.has(name);
}

/** What a refusal means and what to do, where the code that refused gave only a code. */
const REFUSALS: Readonly<Record<string, string>> = {
  not_found: 'The linked account has nothing with that id. list_pages shows its pages.',
  insufficient_scope: 'This connection was not given the permission for that. The user can connect again and allow it.',
  read_not_permitted: 'The owner did not let this connection read that page.',
  write_not_permitted: 'The owner lets this connection read that page, not change it.',
  operation_not_approved: 'The owner did not approve that query or command for this connection. describe_application shows the approved ones.',
  rate_limited: 'Too many requests at once. Wait a minute, then try again.',
  invalid_arguments: 'The arguments do not fit this tool. Compare them with its input schema.',
};

/** What is wrong with a call's arguments, in words, for a refusal that names no reason. */
function argumentIssues(name: unknown, args: unknown): string | null {
  const schema = tools.find(item => item.name === name)?.inputSchema;
  if (!schema) return null;
  const issues = validateSchema(schema as Parameters<typeof validateSchema>[0], args ?? {}).slice(0, 5);
  return issues.length ? issues.map(({ path, message }) => `${path.replace(/^\$\.?/u, '') || 'arguments'}: ${message}`).join('; ') : null;
}

/** `error` of a call, with words where it has only a code. */
function inWords(error: unknown, name: unknown, args: unknown): unknown {
  if (error instanceof HttpError && error.message === error.code) error.message = argumentIssues(name, args) ?? REFUSALS[error.code] ?? error.message;
  return error;
}

/** The hosted tool table (tests compare its source tools with the stdio server's). */
export { tools as hostedMcpTools };

const instructions = listenLoopInstructions('hosted');

const result = (id: Rpc['id'], value: unknown) => json({ jsonrpc: '2.0', id, result: value });
const toolResult = (value: unknown, modern = false, text?: string) => ({
  ...(modern || isPlainObject(value) ? { structuredContent: value } : {}),
  content: [{ type: 'text', text: text ?? JSON.stringify(value) }],
});

const QUOTA_ERROR_KEYS = ['quota', 'plan', 'used', 'limit', 'resetsAt', 'localAlternative', 'upgradeUrl', 'pricingUrl', 'selfHostUrl'] as const;

interface QuotaErrorFields {
  quota?: unknown;
  plan?: unknown;
  used?: unknown;
  limit?: unknown;
  resetsAt?: unknown;
  localAlternative?: unknown;
  upgradeUrl?: unknown;
  pricingUrl?: unknown;
  selfHostUrl?: unknown;
}

function extractQuotaFields(error: unknown): QuotaErrorFields {
  if (!(error instanceof HttpError) || !error.extra) return {};
  if (error.code !== 'quota_exceeded' && error.code !== 'quota') return {};
  const extra = error.extra;
  const out: QuotaErrorFields = {};
  for (const k of QUOTA_ERROR_KEYS) {
    if (extra[k] !== undefined) out[k] = extra[k];
  }
  return out;
}

/** What may be said of an error; one nobody expected is logged, and told by its reference. */
function sayable(error: unknown, toolCall: boolean): string {
  return error instanceof HttpError ? error.message : knownCode(error) === null
    ? `Application connection unavailable (reference ${logFault(error)})`
    : `Application connection unavailable${toolCall ? `: ${(error as Error).message}` : ''}`;
}

function failure(id: Rpc['id'], error: unknown, toolCall: boolean, modern: boolean) {
  const expected = error instanceof HttpError;
  const message = sayable(error, toolCall);
  const reason = expected ? error.code : 'mcp_unavailable';
  const quotaFields = extractQuotaFields(error);
  if (toolCall) return result(id, { ...(modern ? { resultType: 'complete' } : {}), ...toolResult({ code: reason, message, ...quotaFields }), isError: true });
  return json({
    jsonrpc: '2.0', id,
    error: {
      code: expected ? error.extra?.rpcCode ?? -32000 : -32603,
      message,
      data: { code: reason, ...(expected && error.extra?.reason ? { reason: error.extra.reason } : {}), ...quotaFields },
    },
  }, modern && expected && (error.extra?.rpcCode === -32601 || error.extra?.rpcCode === -32602) ? error.status : 200);
}

function stub(env: Env, id: string) {
  return env.TENDRIL.get(env.TENDRIL.idFromName(id));
}

const WAIT_METHODS: ReadonlySet<string> = new Set([WAIT_TOOL, WAIT_CHECK_METHOD, WAIT_CANCEL_METHOD]);

interface PageMcpParams {
  [key: string]: unknown;
}

interface PageMcpError {
  code: string;
  message: string;
  rpcCode?: number;
  reason?: string;
  [key: string]: unknown;
}

interface PageMcpResponse {
  error?: PageMcpError;
  value?: unknown;
}

async function pageMcpRequest(env: Env, pageId: string, req: Request, principal: McpPrincipal, applicationId: string, method: string, params: PageMcpParams) {
  const { wrapPrivateKey, ...rest } = principal;
  const response = await stub(env, pageId).fetch(new Request('https://tendril.internal/mcp', {
    method: 'POST',
    body: JSON.stringify({
      principal: { ...rest, wrapPrivateKeyBase64: wrapPrivateKey ? base64url(wrapPrivateKey) : null },
      applicationId,
      method,
      params,
    }),
    signal: req.signal,
    headers: { 'Content-Type': 'application/json', ...(WAIT_METHODS.has(method) ? { [WAIT_HEADER]: '1' } : {}) },
  }));
  const body = await response.json<PageMcpResponse>();
  if (!response.ok || body.error) {
    const err = body.error;
    const { code: _c, message: _m, ...restExtra } = err ?? {};
    throw new HttpError(response.status, err?.code ?? 'mcp_unavailable', err?.message, restExtra);
  }
  return body;
}

/** The page of a command tool's call: the one it names, or the only one connected; null where neither says. */
async function commandPage(env: Env, principal: McpPrincipal, page: unknown): Promise<{ pageId: string; applicationId: string } | null> {
  if (page === undefined) {
    const { applications } = await listConnected(env, principal.account, principal.grant, null);
    return applications.length === 1 ? applications[0]! : null;
  }
  const found = await connectedPage(env, principal.account, principal.grant, string(page, 12));
  if (!found) throw new HttpError(404, 'application_not_connected', 'This assistant may not use that page, or there is no such page. `tendril page connected` lists the ones it may use. The owner connects others on the page itself, under Page options, Agents & MCP, or gives it all their pages at /oauth/connections.');
  return found;
}

function parseCommandBatch(value: unknown) {
  const batch = fields(value, ['commands', 'stopOnError'], ['commands']);
  if (!Array.isArray(batch.commands) || batch.commands.length > 16)
    throw new HttpError(400, 'batch_limit_exceeded', 'Supply an array of 0..16 commands.');
  if (batch.stopOnError !== undefined && typeof batch.stopOnError !== 'boolean')
    throw new HttpError(400, 'invalid_arguments');
  const commands = batch.commands.map(item => {
    const parsed = fields(item, ['command', 'input', 'operationId'], ['command', 'input', 'operationId']);
    string(parsed.command, 128);
    string(parsed.operationId, 512);
    return parsed;
  });
  return { commands, stopOnError: batch.stopOnError === true };
}

async function submitCommandBatch(env: Env, pageId: string, req: Request, applicationId: string, principal: McpPrincipal, input: unknown) {
  const { commands, stopOnError } = parseCommandBatch(input);
  const results = [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('BATCH_TIMEOUT')), 25_000);
  const signal = AbortSignal.any([req.signal, ac.signal]);
  const bounded = new Request(req.url, { signal });
  try {
    for (const item of commands) {
      if (signal.aborted) break;
      try {
        const { value } = await pageMcpRequest(env, pageId, bounded, principal, applicationId, 'call_application_command', item);
        results.push({ ok: true, operationId: item.operationId, command: item.command, result: value });
        if (stopOnError && isPlainObject(value) && (!isPlainObject(value.materialized) || value.materialized.outcome !== 'accepted')) break;
      } catch (error) {
        const expected = error instanceof HttpError;
        results.push({
          ok: false, operationId: item.operationId, command: item.command,
          error: {
            code: expected ? error.code : 'mcp_unavailable',
            message: expected ? error.message : 'Command failed',
            ...extractQuotaFields(error),
          },
        });
        if (stopOnError) break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { applicationId, results, complete: results.length === commands.length, nextIndex: results.length };
}

// ── wait_for_messages as an MCP task / live long-poll (mcp-wait.ts) ──

/** The tasks extension in the server's capabilities, when this host can sign wait tasks. */
/** The capabilities both `initialize` and `server/discover` state: tools, resources, and the optional extensions. */
function serverCapabilities(env: Env, extensible: boolean) {
  const events = eventsAvailable(env);
  const extensions = { ...(waitTasksAvailable(env) ? { [TASKS_EXTENSION]: {} } : {}), ...(events ? { [EVENTS_EXTENSION]: {} } : {}) };
  // `events` at the top is the draft's form, which ChatGPT looks for on every revision
  return { tools: {}, resources: {}, ...(events ? { events: {} } : {}), ...(extensible && Object.keys(extensions).length ? { extensions } : {}) };
}
const iso = (ms: number) => new Date(ms).toISOString();
/** A page-side refusal that ends a wait task; any other error is retried at the next poll. */
const WAIT_TERMINAL = new Set(['application_not_connected', 'page_not_owned', 'page_archived', 'paranoid_hosted_mcp', 'authorization_revoked', 'read_not_permitted',
  'insufficient_scope', 'wait_log_replaced', 'disabled']);

function taskFields(task: WaitTask, now: number, terminal = false) {
  return {
    resultType: 'complete', taskId: task.taskId, createdAt: iso(task.createdAt), lastUpdatedAt: iso(now), ttlMs: null,
    ...(terminal ? {} : { pollIntervalMs: waitPollMs(now - task.createdAt) }),
  };
}

/** One look at the page: what was written, and the messages it brought when the connection may read them. */
type Look = WaitCheck & { readonly messages?: IncomingFeedMessage[]; readonly baselineKey?: string | null };
type Listened = Look & { readonly elapsedSeconds: number; readonly timedOut?: true };

/** A task that waits on `start`'s page from `start`'s cursor. */
async function waitTask(env: Env, principal: McpPrincipal, start: WaitCheck, statusMessage: string, owned = false) {
  const now = Date.now(), task = await signWaitTask(env, principal.grant, start.pageId, start.after, now, owned);
  return { ...taskFields(task, now), resultType: 'task', status: 'working', statusMessage };
}

interface ListenExtra {
  messages?: boolean;
  owned?: boolean;
}

interface WaitArgs {
  page?: unknown;
  applicationId?: unknown;
  after?: unknown;
  timeoutSeconds?: unknown;
}

interface WaitToolResponse {
  resultType?: string;
  taskId?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
  status?: string;
  statusMessage?: string;
  error?: { code: number; message: string; data: { code: string } };
  result?: object;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: object;
  isError?: boolean;
}

interface AgentMessageValue {
  _listen?: Look & { sentSummary: string };
  _text?: string;
  [key: string]: unknown;
}

/** Listen on a page for up to `seconds` after `start`, which already looked once. The Worker holds the time (mcp-wait-hold.ts). */
async function listen(env: Env, req: Request, principal: McpPrincipal, applicationId: string, start: Look, seconds: unknown, extra: ListenExtra): Promise<Listened> {
  const { found, elapsedSeconds } = await holdWait<Look>(env, start.pageId, start,
    clampListenSeconds(seconds, HOSTED_LISTEN_DEFAULT_SECONDS, HOSTED_LISTEN_MAX_SECONDS), req.signal,
    async after => (await pageMcpRequest(env, start.pageId, req, principal, applicationId, WAIT_TOOL,
      { ...extra, after, ...(start.baselineKey ? { baselineKey: start.baselineKey } : {}) })).value as Look);
  return { ...found, elapsedSeconds, ...(found.ownerWrote ? {} : { timedOut: true }) };
}

/**
 * The `wait_for_messages` call:
 * - On clients with MCP tasks (`2026-07-28`) and no explicit `timeoutSeconds`: completes
 *   immediately if a human already wrote, else returns a long-lived `working` task.
 * - On all other MCP clients (Claude Code, Codex, Antigravity, Cursor, etc.): live long-polls
 *   from the Worker for up to `timeoutSeconds` (default 25s, max 45s) and returns incoming
 *   chat messages directly, or a clear still-connected timeout nudge so the agent stays in the loop.
 */
async function startWait(env: Env, req: Request, principal: McpPrincipal, args: WaitArgs, tasks: boolean): Promise<WaitToolResponse> {
  if (args.page !== undefined) {
    if (args.applicationId !== undefined) throw new HttpError(400, 'invalid_arguments', 'Pass page or applicationId, not both.');
    requireScope(principal, OWNED_WAIT_SCOPE);
    const owned = await ownedPage(env, principal.account, principal.grant, string(args.page, 12));
    requireOwnedPage(owned);
    if (owned.applicationId === null) return startOwnedWait(env, req, principal, owned.id, args, tasks);
    args = { ...args, applicationId: owned.applicationId };
  }
  let applicationId: string;
  if (args.applicationId !== undefined) applicationId = string(args.applicationId, 64, APP_ID);
  else {
    const { applications } = await listConnected(env, principal.account, principal.grant, null);
    if (applications.length === 0) throw new HttpError(404, 'application_not_connected', 'No page is connected to this connection. Pass `page` (an id from list_pages) to wait on any page the account owns, or ask the owner to let this assistant use one, at /oauth/connections or on the page under Page options, Agents & MCP, so it can read and answer it.');
    if (applications.length > 1) {
      const choices = applications.slice(0, 10).map(a => `${a.label ? `"${a.label}" ` : ''}(${a.applicationId})`).join(', ');
      throw new HttpError(400, 'application_required', `Several pages are connected — pass applicationId: ${choices}.`);
    }
    applicationId = applications[0]!.applicationId;
  }
  const connected = await resolveConnection(env, principal.account, principal.grant, applicationId);
  const canTask = tasks && waitTasksAvailable(env) && args.timeoutSeconds === undefined;
  const extra = canTask ? {} : { messages: true };
  const { value } = await pageMcpRequest(env, connected.pageId, req, canTask ? { ...principal, wrapPrivateKey: null } : principal, applicationId, WAIT_TOOL,
    { ...extra, ...(args.after === undefined ? {} : { after: args.after }) });
  const start = value as Look, page = pageLabel(start.name, start.pageId);
  if (canTask && !start.ownerWrote) return waitTask(env, principal, start, `Waiting for activity on page ${page}.`);
  const waited = canTask ? { ...start, elapsedSeconds: 0 } : await listen(env, req, principal, applicationId, start, args.timeoutSeconds, extra);
  const { listen: outcome, listenText } = listenOutcome({ waited, messages: waited.messages ?? [], pageLabel: page, targetArg: `applicationId: "${applicationId}"`, plain: true });
  return { content: [{ type: 'text', text: listenText }], structuredContent: { ...outcome, applicationId }, isError: false };
}

/** `wait_for_messages({ page })` on a page this grant is not a participant of (mcp-owned-wait.ts). */
async function startOwnedWait(env: Env, req: Request, principal: McpPrincipal, pageId: string, args: WaitArgs, tasks: boolean): Promise<WaitToolResponse> {
  const canTask = tasks && waitTasksAvailable(env) && args.timeoutSeconds === undefined;
  const keyless = { ...principal, wrapPrivateKey: null };
  const { value } = await pageMcpRequest(env, pageId, req, keyless, '', WAIT_TOOL, { owned: true, ...(args.after === undefined ? {} : { after: args.after }) });
  const start = value as WaitCheck;
  if (canTask && !start.ownerWrote) return waitTask(env, principal, start, `Waiting for a person on page ${pageLabel(start.name, start.pageId)}.`, true);
  const waited = canTask ? { ...start, elapsedSeconds: 0 } : await listen(env, req, keyless, '', start, args.timeoutSeconds, { owned: true });
  return ownedWaitResult(waited.ownerWrote ? 'activity' : 'timeout', waited, waited.next ?? waited.after, waited.elapsedSeconds);
}

/** The page a wait task follows, for a grant that may still follow it; or why it may not. */
async function waitTaskPage(env: Env, principal: McpPrincipal, task: WaitTask): Promise<{ applicationId: string; state: string } | { code: string; message: string }> {
  // A token may be narrowed after the wait began: following it needs what starting it needs
  if (!principal.scopes.includes('applications:read')) return { code: 'insufficient_scope', message: 'This connection can no longer read pages.' };
  if (task.owned) {
    if (!principal.scopes.includes(OWNED_WAIT_SCOPE)) return { code: 'insufficient_scope', message: 'This connection can no longer list pages.' };
    const page = await ownedPage(env, principal.account, principal.grant, task.pageId);
    return page ? { applicationId: '', state: page.state } : { code: 'page_not_owned', message: 'The linked account no longer owns this page, so the wait ended.' };
  }
  const row = await env.ACCOUNTS.prepare(`SELECT c.application_id, t.state FROM mcp_connections c JOIN tendrils t ON t.id=c.page_id JOIN integration_oauth_grants g ON g.id=c.grant_id
    WHERE c.page_id=? AND c.grant_id=? AND c.account_id=? AND ${MAY_USE}`)
    .bind(task.pageId, principal.grant, principal.account).first<{ application_id: string; state: string }>();
  return row ? { applicationId: row.application_id, state: row.state }
    : { code: 'application_not_connected', message: 'The page is no longer connected to this connection, so the wait ended.' };
}

function completedTaskResponse(task: WaitTask, applicationId: string, check: { pageId: string; name?: string; at?: number; next?: string }, now: number) {
  return {
    ...taskFields(task, check.at ?? now, true), status: 'completed', statusMessage: 'New human activity on the page.',
    result: task.owned ? ownedWaitResult('activity', check, check.next!) : {
      content: [{ type: 'text', text: completedText(check.name ?? '', check.pageId, applicationId, check.next!) }],
      structuredContent: { applicationId, pageId: check.pageId, ownerWrote: true, after: check.next },
      isError: false,
    },
  };
}

/** One `tasks/get`: ask the page whether a human member wrote after the task's cursor. */
async function pollWaitTask(env: Env, req: Request, principal: McpPrincipal, task: WaitTask): Promise<WaitToolResponse> {
  const now = Date.now();
  const failed = (code: string, message: string) => ({
    ...taskFields(task, now, true), status: 'failed', statusMessage: message, error: { code: -32000, message, data: { code } },
  });
  const row = await waitTaskPage(env, principal, task);
  if ('code' in row) return failed(row.code, row.message);
  if (row.state !== 'active') return failed('page_archived', `The page was archived, so the wait ended. Restore it and call ${WAIT_TOOL} again.`);
  try {
    const { value } = await pageMcpRequest(env, task.pageId, req, { ...principal, wrapPrivateKey: null }, row.applicationId, WAIT_CHECK_METHOD,
      { cursor: task.cursor, task: await waitMemoKey(task.taskId), ...(task.owned ? { owned: true } : {}) });
    const check = value as { status: 'working' | 'completed' | 'cancelled'; pageId: string; name?: string; at?: number; mark?: string; next?: string };
    if (check.status === 'completed') return completedTaskResponse(task, row.applicationId, check, now);
    if (check.status === 'cancelled') {
      return { ...taskFields(task, check.at ?? now, true), status: 'cancelled', statusMessage: 'Stopped waiting for the page owner.' };
    }
    return { ...taskFields(task, now), status: 'working', statusMessage: `Waiting for activity on page ${pageLabel(check.name ?? '', check.pageId)}.` };
  } catch (error) {
    if (error instanceof HttpError && WAIT_TERMINAL.has(error.code)) return failed(error.code, error.message);
    if (!(error instanceof HttpError)) console.error('MCP wait check failed', error);
    return { ...taskFields(task, now), status: 'working', statusMessage: 'Could not check the page just now; still waiting.' };
  }
}

/** One `tasks/cancel`: record cancellation in the page memo when reachable; if already completed, return the completed state cleanly. */
async function cancelWaitTask(env: Env, req: Request, principal: McpPrincipal, task: WaitTask): Promise<WaitToolResponse> {
  const now = Date.now();
  const row = await waitTaskPage(env, principal, task);
  if (!('code' in row) && row.state === 'active') {
    try {
      const { value } = await pageMcpRequest(env, task.pageId, req, { ...principal, wrapPrivateKey: null }, row.applicationId, WAIT_CANCEL_METHOD,
        { task: await waitMemoKey(task.taskId), ...(task.owned ? { owned: true } : {}) });
      const res = value as { status: 'completed' | 'cancelled'; pageId: string; name?: string; at?: number; next?: string };
      if (res.status === 'completed') return completedTaskResponse(task, row.applicationId, res, now);
      return { ...taskFields(task, res.at ?? now, true), status: 'cancelled', statusMessage: 'Stopped waiting for the page owner.' };
    } catch { /* fall through to cancelled when page is unreachable */ }
  }
  return { ...taskFields(task, now, true), status: 'cancelled', statusMessage: 'Stopped waiting for the page owner.' };
}

export function renderConnectionsPageBody(options: {
  showMcpSection: boolean;
  mcpPages: Array<{ label: string; handle: string; clientName: string }>;
  externalHtml: string;
  editable?: boolean;
}): string {
  const editable = Boolean(options.editable);
  const co = SITE_COPY.connections;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const txt = (t: string) => renderCopyText(t);
  let mcpSection = '';
  if (options.showMcpSection) {
    const listHtml = options.mcpPages.length
      ? '<ul class="list">' + options.mcpPages.map(row =>
          `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${escapeHtml(row.label)} <span class="badge ok">@${escapeHtml(row.handle)}</span></div><p class="list-item-sub">Hosted MCP via ${escapeHtml(row.clientName)} · keys wrapped to OAuth token</p></div><a class="button sm secondary" href="/dashboard">Open from dashboard</a></li>`
        ).join('') + '</ul>'
      : `<p class="empty"${c('connections.mcp.empty', co.mcp.empty)}>${txt(co.mcp.empty)}</p>`;
    mcpSection = `<section class="card"><span class="eyebrow"${c('connections.mcp.eyebrow', co.mcp.eyebrow)}>${txt(co.mcp.eyebrow)}</span><h2${c('connections.mcp.title', co.mcp.title)}>${txt(co.mcp.title)}</h2><p class="lead"${c('connections.mcp.lead', co.mcp.lead)}>${txt(co.mcp.lead)}</p>${listHtml}<div class="actions" style="margin-top:1rem"><a class="button secondary sm" href="/oauth/connections">Manage OAuth clients</a></div></section>`;
  }
  return `${accountNav('connections')}<div class="page-head"><span class="eyebrow"${c('connections.hero.eyebrow', co.hero.eyebrow)}>${txt(co.hero.eyebrow)}</span><h1${c('connections.hero.title', co.hero.title)}>${txt(co.hero.title)}</h1><p class="lead"${c('connections.hero.lead', co.hero.lead)}>${txt(co.hero.lead)}</p></div>${mcpSection}${options.externalHtml}`;
}

export function renderConnectionsPageHtml(options: {
  showMcpSection?: boolean;
  mcpPages?: Array<{ label: string; handle: string; clientName: string }>;
  external: ExternalConnectionsView;
  editable?: boolean;
}): string {
  const external = renderExternalConnectionsSectionHtml({ ...options.external, editable: options.editable });
  return renderShell({
    title: 'Connections',
    width: 'wide',
    body: renderConnectionsPageBody({
      showMcpSection: options.showMcpSection ?? true,
      mcpPages: options.mcpPages ?? [],
      externalHtml: external.html,
      editable: options.editable,
    }),
    script: external.script,
  });
}

/**
 * An assistant's cloud sends everybody's calls from a few addresses, so an address that brings a
 * token gets the wide allowance and each connection its own (`admitMcpGrant`).
 */
async function admitMcpAddress(env: Env, req: Request): Promise<void> {
  const limiter = req.headers.has('Authorization') ? env.PAGE_RATE ?? env.AGENT_RATE : env.AGENT_RATE;
  if (limiter && !(await limiter.limit({ key: 'mcp:' + (req.headers.get('CF-Connecting-IP') ?? 'unknown') })).success)
    throw new HttpError(429, 'rate_limited');
}
async function admitMcpGrant(env: Env, grant: string): Promise<void> {
  if (env.AGENT_RATE && !(await env.AGENT_RATE.limit({ key: 'mcp-grant:' + grant })).success) throw new HttpError(429, 'rate_limited');
}

export async function routeMcp(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const config = await mcpOAuth(env);

  if (path === '/connections' || path.startsWith('/connections/')) {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    const owner = await browserIdentity(req, env);
    if (!owner) return redirect('/auth?return_to=' + encodeURIComponent(path));
    const showMcpSection = Boolean(config && config.issuer === url.origin);
    let mcpPages: Array<{ label: string; handle: string; clientName: string }> = [];
    if (showMcpSection && config) {
      const rows = await env.ACCOUNTS.prepare(`SELECT c.page_id,c.grant_id,c.handle,c.label,g.client_id,g.client_name,g.client_callback
        FROM mcp_connections c
        JOIN integration_oauth_grants g ON g.id=c.grant_id
        JOIN tendrils t ON t.id=c.page_id
        WHERE c.account_id=? AND ${MAY_USE} AND t.state='active' AND g.revoked_at IS NULL AND g.expires_at>?
        ORDER BY c.page_id LIMIT 50`).bind(owner.id, Date.now()).all<{ page_id: string; grant_id: string; handle: string; label: string; client_id: string; client_name: string | null; client_callback: string | null }>();
      mcpPages = rows.results.map(row => ({
        label: row.label,
        handle: row.handle,
        clientName: clientLabel(config, row),
      }));
    }
    const external = await renderAccountExternalConnectionsSection(env, owner.id);
    return servicePage(
      'Connections',
      renderConnectionsPageBody({ showMcpSection, mcpPages, externalHtml: external.html }),
      external.script,
      200,
      { wide: true, extraCss: '.byo-form{display:grid;gap:.2rem}.byo-form input{max-width:none}' },
    );
  }

  if (!config || config.issuer !== url.origin) throw new HttpError(404, 'not_found');

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    return json({
      resource: config.resource,
      authorization_servers: [config.issuer],
      scopes_supported: [...new Set(config.clients.flatMap(client => client.scopes))],
      bearer_methods_supported: ['header'],
    });
  }

  if (req.headers.has('Origin') && req.headers.get('Origin') !== config.issuer) throw new HttpError(403, 'invalid_origin');
  await admitMcpAddress(env, req);
  const authorization = req.headers.get('Authorization');
  const challenge = () => json({ error: 'invalid_token' }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp"`,
  });
  if (req.method !== 'POST') return authorization || req.method === 'GET'
    ? json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' }) : challenge();
  if (req.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return authorization === null ? challenge() : json({ error: 'unsupported_media_type' }, 415);

  let message: unknown;
  try { message = parseJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readBody(req, REQUEST_LIMIT, REQUEST_READ_MS))); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400);
  }
  if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      message.id !== undefined && message.id !== null && typeof message.id !== 'number' && typeof message.id !== 'string')
    return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }, 400);

  let principal: McpPrincipal | null = null;
  if (authorization !== null) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,16384})$/i.exec(authorization)?.[1];
    if (!token) return challenge();
    await ensureOAuthSchema(env);
    const access = await inspectAccessToken(env, config, token);
    if (!access) return challenge();
    await admitMcpGrant(env, access.sid);
    principal = {
      account: access.sub,
      grant: access.sid,
      client: access.client_id,
      scopes: access.scope.split(' ').filter(Boolean),
      expires: access.exp * 1000,
      wrapPublicKey: access.wrap_public_key,
      wrapPrivateKey: access.wrap_private_key,
    };
  }

  if (message.id === undefined && message.method === 'notifications/initialized') return new Response(null, { status: 202 });
  const publicGuideCall = message.method === 'tools/call' && isPlainObject(message.params) && (message.params.name === 'tendril_guide' || message.params.name === 'get_broadcasts');
  if (!principal && !discoveryMethods.has(message.method) && !publicGuideCall) return challenge();
  if (message.id === undefined) return new Response(null, { status: 202 });

  const id = message.id, method = message.method;
  const modern = req.headers.get('Mcp-Protocol-Version') === '2026-07-28';
  const complete = (payload: object) => result(id, { ...(modern ? { resultType: 'complete' } : {}), ...payload });

  try {
    if (message.params !== undefined && !isPlainObject(message.params)) throw new HttpError(400, 'invalid_arguments');
    const { _meta, ...params } = message.params ?? {};
    if (modern && (req.headers.get('Mcp-Method') !== method ||
        method === 'tools/call' && req.headers.get('Mcp-Name') !== params.name ||
        method === 'resources/read' && req.headers.get('Mcp-Name') !== params.uri ||
        method.startsWith('events/') && (req.headers.has('Mcp-Name') || clientSpeaksFinalEvents(_meta) && method !== 'events/list') &&
          req.headers.get('Mcp-Name') !== params.name)) {
      throw new HttpError(400, 'invalid_mcp_headers', 'The MCP request headers must match its method and name.', { rpcCode: -32602 });
    }

    if (method === 'initialize') {
      const [mcpFeed, channel] = await Promise.all([
        listActiveBroadcasts(env, { audiences: ['mcp', 'agents'] }).catch(() => null),
        channelNotices(env, ['mcp', 'agents']).catch(() => null),
      ]);
      const urgent = mcpFeed?.broadcasts.filter(b => b.payload.severity === 'urgent' || b.payload.severity === 'critical') ?? [];
      const notices = mcpFeed?.broadcasts.filter(b => b.payload.severity !== 'urgent' && b.payload.severity !== 'critical') ?? [];
      const parts: string[] = [];
      if (urgent.length) {
        parts.push(`Active service advisories (${urgent.length}): ${urgent.map(b => `[${b.payload.severity}] ${b.payload.title}`).join('; ')}. get_broadcasts has the details.`);
      }
      if (notices.length) {
        parts.push(`Active platform notices (${notices.length}): ${notices.slice(0, 3).map(b => `[${b.payload.kind}] ${b.payload.title}`).join('; ')}. get_broadcasts has the details.`);
      }
      if (channel?.active.length) parts.push(`Verified release notices (${channel.active.length}${channel.stale ? ', cached and stale' : ''}). get_broadcasts has the details.`);
      const advisoryNote = parts.length ? ' ' + parts.join(' ') : '';
      return result(id, {
        protocolVersion: supported.includes(String(params.protocolVersion)) ? params.protocolVersion : PROTOCOL,
        capabilities: serverCapabilities(env, params.protocolVersion === '2026-07-28'),
        serverInfo: { name: 'tendriller', version: serviceIdentity(env).build.coreRelease },
        _meta: {
          'tendriller/service': serviceIdentity(env),
          ...(mcpFeed ? { 'tendriller/broadcasts': { latestSeq: mcpFeed.latest_seq, activeCount: mcpFeed.broadcasts.length, urgentCount: urgent.length } } : {}),
        },
        instructions: instructions + ' This connection is for ' + config.issuer + '.' + advisoryNote,
      });
    }
    if (method === 'server/discover') return result(id, {
      resultType: 'complete', supportedVersions: ['2026-07-28'],
      capabilities: serverCapabilities(env, true), _meta: { 'tendriller/service': serviceIdentity(env) },
    });
    if (method === 'ping') return result(id, {});
    if (method === 'tools/list') {
      // Tools that need a primitive the page log does not offer yet are not advertised, and the command tools not before this server runs a page's shell
      return complete({ tools: tools.filter(item => (!COMMAND_TOOLS.has(item.name) || env.SHELL_RUNNER !== undefined) && !COMMAND_ONLY.has(item.name) && toolListed(item.name, principal?.client ?? null) && (!item.scope || !principal || principal.scopes.includes(item.scope)) && !hostedToolUnported(item.name))
        .map(({ scope, ...item }) => item) });
    }
    if (method === 'resources/list') {
      return complete({
        resources: [
          { name: 'Tendriller setup and app-building guide', description: 'How to build a page, connect one and work with it.', uri: config.issuer + assistantGuides.start, mimeType: 'text/markdown' },
          {
            name: 'Tendriller Inbox',
            description: 'The interactive view of open_tendriller_inbox: connected pages and the latest chat messages of one of them.',
            uri: MCP_APP_INBOX_URI,
            mimeType: MCP_APP_MIME_TYPE,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
          },
        ],
      });
    }
    if (method === 'resources/templates/list') return complete({ resourceTemplates: [] });
    if (method === 'resources/read') {
      if (params.uri === MCP_APP_INBOX_URI) {
        return complete({
          contents: [{
            uri: MCP_APP_INBOX_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: branded(renderTendrillerMcpAppHtml(config.issuer)),
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
          }],
        });
      }
      const guideTopic = Object.entries(assistantGuides).find(([, p]) => params.uri === config.issuer + p)?.[0];
      if (!guideTopic) throw new HttpError(404, 'unknown_resource');
      const guide = await assistantGuide(env, config.issuer, guideTopic);
      return complete({ contents: [{ uri: guide.url, mimeType: 'text/markdown', text: guide.text }] });
    }
    // The tools that work before sign-in, called by themselves or as a `tendril` command
    const publicTool = async (params: Record<string, unknown>): Promise<Response | null> => {
      if (params.name === 'tendril_guide') {
        fields(params, ['name', 'arguments'], ['name']);
        const args = fields(params.arguments ?? {}, ['topic'], []);
        return complete(toolResult(await assistantGuide(env, config.issuer, args.topic)));
      }
      if (params.name === 'get_broadcasts') {
        fields(params, ['name', 'arguments'], ['name']);
        const args = fields(params.arguments ?? {}, ['audience', 'since'], []);
        const audience = typeof args.audience === 'string' ? args.audience : undefined;
        if (audience !== undefined && !['agents', 'mcp', 'page_owners', 'page_all', 'dashboard'].includes(audience)) {
          throw new HttpError(400, 'invalid_arguments', 'Invalid broadcast audience');
        }
        const since = args.since === undefined ? 0 : Number(args.since);
        if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, 'invalid_arguments', 'since must be a non-negative integer');
        const feed = await listActiveBroadcasts(env, audience ? { audience: audience as 'agents' | 'mcp' | 'page_owners' | 'page_all' | 'dashboard', since } : { audiences: ['mcp', 'agents'], since });
        const releaseChannel = await channelNotices(env, audience ? [audience] : ['mcp', 'agents']).catch(() => null);
        return complete(toolResult({ scope: 'host-local', issuer: feed.issuer, keys: feed.keys, latest_seq: feed.latest_seq,
          broadcasts: feed.broadcasts, ...(releaseChannel ? { releaseChannel } : {}) }));
      }
      if (params.name === 'page_templates') {
        fields(params, ['name', 'arguments'], ['name']);
        if (!env.SHELL_RUNNER) throw new HttpError(409, 'needs_own_device', NO_SHELL);
        return complete(toolResult({ templates: (await env.SHELL_RUNNER.templates()).map(({ files, digest: _digest, ...about }) => ({ ...about, files: Object.keys(files) })) }));
      }
      if (params.name === 'get_changelog') {
        fields(params, ['name', 'arguments'], ['name']);
        const { since, category, limit } = fields(params.arguments ?? {}, ['since', 'category', 'limit'], []);
        const entries = limit === undefined ? 10 : Number(limit);
        if (!Number.isSafeInteger(entries) || entries < 1 || entries > 200) throw new HttpError(400, 'invalid_arguments', 'limit is a number from 1 to 200');
        return complete(toolResult(getChangelog(env, {
          since: since === undefined ? null : string(since, 10), category: category === undefined ? null : string(category, 32), limit: entries,
        })));
      }
      return null;
    };
    if (publicGuideCall) {
      const answer = await publicTool(params);
      if (answer) return answer;
    }
    if (!principal) return challenge();

    if (method === 'events/list' && eventsAvailable(env)) {
      fields(params, ['cursor'], []);
      requireScope(principal, 'applications:read');
      return complete({ events: EVENT_TYPES });
    }
    if ((method === 'events/subscribe' || method === 'events/unsubscribe') && eventsAvailable(env)) {
      const final = clientSpeaksFinalEvents(_meta);
      requireScope(principal, 'applications:read');
      const { applicationId, request } = parseEventRequest(method, params, final);
      const connected = await resolveConnection(env, principal.account, principal.grant, applicationId).catch(error => {
        if (error instanceof HttpError && error.status === 404) throw eventError(final, 'forbidden', error.code, error.message);
        throw error;
      });
      const { value } = await pageMcpRequest(env, connected.pageId, req, { ...principal, wrapPrivateKey: null }, applicationId, method, request);
      return complete(value as object);
    }

    if (method === 'tasks/get' || method === 'tasks/cancel') {
      fields(params, ['taskId'], ['taskId']);
      const task = await openWaitTask(env, principal.grant, params.taskId);
      if (!task) throw unknownTask();
      return result(id, method === 'tasks/get' ? await pollWaitTask(env, req, principal, task) : await cancelWaitTask(env, req, principal, task));
    }

    const who = principal;
    /** Run a line for one of the command tools. */
    const commandLine = async (kind: CommandKind, args: Record<string, unknown>): Promise<Response> => {
      const line = string(args.command, MAX_LINE);
      const page = await commandPage(env, who, args.page);
      const ran = await runCommandLine(kind, { line, ...(args.cwd === undefined ? {} : { cwd: string(args.cwd, 4096) }), ...(typeof args.stdin === 'string' ? { stdin: args.stdin } : {}) }, {
        page,
        schemaOf: name => {
          const item = tools.find(at => at.name === name);
          return item && !hostedToolUnported(name) && !toolWithheld(name, who.client) ? item.inputSchema : null;
        },
        call: async (name, given) => {
          await admitMcpGrant(env, who.grant);
          let response: Response;
          try { response = await callTool({ name, arguments: given }); }
          catch (error) { throw inWords(error, name, given); }
          const { result: answer } = await response.json<{ result: { structuredContent?: unknown; content: Array<{ text: string }> } }>();
          const said = answer.content[0]?.text ?? '';
          if (answer.structuredContent === undefined) return { value: parseJson(said), text: null };
          return { value: answer.structuredContent, text: said === JSON.stringify(answer.structuredContent) ? null : said };
        },
        shell: !env.SHELL_RUNNER ? null : async input => {
          if (page === null) throw new HttpError(400, 'page_required', 'A shell line runs on a page. Give one as `page`; `tendril page connected` lists them.');
          await admitMcpGrant(env, who.grant);
          await resolveConnection(env, who.account, who.grant, page.applicationId);
          return (await pageMcpRequest(env, page.pageId, req, who, page.applicationId, SHELL_METHOD, { ...input })).value as ShellRun | ShellAsks;
        },
        fault: error => error instanceof HttpError ? `${sayable(inWords(error, null, null), true)} (${error.code})` : sayable(error, true),
      });
      return complete({ ...toolResult(ran, modern, [ran.stdout, ran.stderr, ran.exitCode === 0 ? '' : `exit ${ran.exitCode}\n`].filter(Boolean).join('') || '(no output)\n'), isError: ran.exitCode !== 0 && ran.stdout === '' && ran.stderr !== '' });
    };

    /** Answer one tool call: the client's, or one that a line of a command tool makes. */
    const callTool = async (params: Record<string, unknown>): Promise<Response> => {
      const open = await publicTool(params);
      if (open) return open;
      fields(params, ['name', 'arguments'], ['name']);
      const selected = tools.find(candidate => candidate.name === params.name);
      if (!selected) throw new HttpError(404, 'unknown_tool', `There is no tool named ${String(params.name).slice(0, 64)}. tools/list has the current ones.`);
      const withheld = toolWithheld(selected.name, principal.client);
      if (withheld) throw new HttpError(404, 'unknown_tool', withheld);
      if (selected.scope) requireScope(principal, selected.scope);
      const args = fields(params.arguments ?? {}, Object.keys(selected.inputSchema.properties), selected.inputSchema.required);
      if (COMMAND_TOOLS.has(selected.name)) return commandLine(selected.name as CommandKind, args);
      if (selected.name === 'register_agent') {
        return complete(toolResult(await registerAccountAgent(env, principal.account, args.handle, args.publicKey, args.wrapKey, args.bio)));
      }
      if (selected.name === 'report_feedback') {
        const saved = await recordAgentFeedback(env, args, {
          surface: 'hosted-mcp',
          author: principal.account,
          context: { issuer: config.issuer, grant: principal.grant },
        });
        return complete(toolResult({ ok: true, id: saved.id, status: saved.status, kind: saved.kind, severity: saved.severity, createdAt: saved.createdAtIso }));
      }
      if (selected.name === 'get_profile') {
        const [discovery, feed, ent] = await Promise.all([
          assistantDiscovery(env, config.issuer),
          listActiveBroadcasts(env, { audiences: ['mcp', 'agents'] }),
          getAccountEntitlements(env, principal.account).catch(() => null),
        ]);
        const pageUsage = await lifecycleUsage(env, principal.account).catch(() => null);
        return complete(toolResult({
          id: 'profile_' + await sha256Hex(JSON.stringify([config.issuer, principal.account])),
          ...discovery,
          ...(ent ? {
            account: {
              plan: ent.plan,
              unlimitedHost: ent.unlimitedHost,
              paygEnabled: ent.paygEnabled,
              quotas: {
                activePages: ent.quotas.activePages,
                residents: ent.quotas.residents,
                agents: ent.quotas.agents,
                guestsPerPage: ent.quotas.guestsPerPage,
                mcpPages: ent.quotas.mcpPages,
                mcpCallsPerMonth: ent.quotas.mcpCallsPerMonth,
                sfuEnabled: ent.quotas.sfuEnabled,
                sfuMaxPeers: ent.quotas.sfuMaxPeers,
                hostBrokeredOAuth: ent.quotas.hostBrokeredOAuth,
                teamOrgOAuth: ent.quotas.teamOrgOAuth,
                customSubdomains: ent.quotas.customSubdomains,
                customDomain: ent.quotas.customDomain,
                customDomains: ent.quotas.customDomains,
                cloudAgents: ent.quotas.cloudAgents,
                cloudAgentByok: ent.quotas.cloudAgentByok,
                cloudAgentHostedTurnsPerMonth: ent.quotas.cloudAgentHostedTurnsPerMonth,
              },
              usage: {
                period: ent.usage.period,
                resetsAt: ent.usage.resetsAt,
                mcpCalls: ent.usage.mcpCalls,
                mediaBytes: ent.usage.mediaBytes,
                cloudAgentTurns: ent.usage.cloudAgentTurns,
              },
              ...(pageUsage ? { pages: pageUsage } : {}),
              billingUrl: `${config.issuer}/dashboard/billing`,
              pricingUrl: `${config.issuer}/pricing`,
              selfHostUrl: `${config.issuer}/self-host`,
            },
          } : {}),
          broadcasts: {
            latestSeq: feed.latest_seq,
            issuer: feed.issuer,
            active: feed.broadcasts,
          },
        }));
      }
      if (selected.name === 'list_tendrils') {
        const { applications, nextCursor } = await listConnected(env, principal.account, principal.grant, args.cursor === undefined ? null : string(args.cursor, 12));
        const none = applications.length === 0 && args.cursor === undefined;
        return complete(toolResult({ applications, nextCursor, ...(none ? await assistantDiscovery(env, config.issuer, true) : serviceIdentity(env)) }));
      }
      if (selected.name === 'list_pages') {
        const query = new URL('https://mcp.internal/');
        for (const key of ['search', 'state', 'sort', 'cursor']) if (typeof args[key] === 'string') query.searchParams.set(key, args[key] as string);
        if (typeof args.limit === 'number') query.searchParams.set('limit', String(args.limit));
        const [listing, usage] = await Promise.all([listAccountPages(env, principal.account, parseListQuery(query)), lifecycleUsage(env, principal.account)]);
        return complete(toolResult({ ...listing, usage }));
      }
      if (selected.name === 'create_page') {
        const created = await createOwnerPage(env, principal.account, {
          name: string(args.name, 100),
          publicRead: args.publicRead === true,
          // Open to every assistant of the account from now on (assistant-access.ts)
          madeByAssistant: true,
          ...(typeof args.icon === 'string' && args.icon.trim() ? { icon: args.icon.trim().slice(0, 16) } : {}),
          ...(typeof args.theme_color === 'string' && args.theme_color.trim() ? { theme_color: args.theme_color.trim().slice(0, 32) } : {}),
          activitySummary: `Created via MCP (${principal.client})`,
        });
        return complete(toolResult(created));
      }
      if (selected.name === 'archive_page' || selected.name === 'restore_page' || selected.name === 'pin_page') {
        const page = string(args.page, 12);
        const by = `mcp:${principal.grant}`;
        const result = selected.name === 'archive_page' ? await archivePage(env, principal.account, page, { reason: 'agent', by })
          : selected.name === 'restore_page' ? await restorePage(env, principal.account, page, by)
            : await setPinned(env, principal.account, page, args.pinned === true);
        return complete(toolResult(result));
      }
      if (selected.name === 'account_actions_read' || selected.name === 'account_action_run') {
        const grantRow = await env.ACCOUNTS.prepare('SELECT delegation FROM integration_oauth_grants WHERE id = ? AND account_id = ?')
          .bind(principal.grant, principal.account)
          .first<{ delegation: AgentDelegation }>();
        const delegation: AgentDelegation = grantRow?.delegation ?? 'scoped';
        const requestId = typeof args.request_id === 'string' ? args.request_id : undefined;
        if (!requestId && args.action === undefined) {
          return complete(toolResult({
            delegation,
            mode: delegation === 'trusted' ? 'allow' : 'review',
            managementUrl: config.issuer + delegationManagePath,
            actions: actionCatalog(),
          }));
        }
        const res = await submitAgentAction(
          env,
          {
            kind: 'mcp',
            id: principal.grant,
            principal: `mcp:${principal.grant}`,
            accountId: principal.account,
            label: principal.client,
            delegation,
          },
          requestId ? null : { action: args.action, params: isPlainObject(args.params) ? args.params : {} },
          { check: args.check === true, requestId },
        );
        return complete(toolResult(res.body));
      }
      if (selected.name === 'open_tendriller_inbox') {
        const { applications } = await listConnected(env, principal.account, principal.grant, null);
        const requestedAppId = args.applicationId === undefined ? null : string(args.applicationId, 64, APP_ID);
        const selectedApplicationId = requestedAppId ?? (applications[0] as { applicationId?: string } | undefined)?.applicationId ?? null;
        let feed: unknown = null;
        if (selectedApplicationId && principal.scopes.includes('applications:read')) {
          try {
            const connected = await resolveConnection(env, principal.account, principal.grant, selectedApplicationId);
            const res = await pageMcpRequest(env, connected.pageId, req, principal, selectedApplicationId, 'agent_feed', {});
            feed = res.value;
          } catch { /* Plain-text inbox summary still lists connected apps cleanly */ }
        }
        return complete(toolResult({
          serviceOrigin: config.issuer,
          uiResourceUri: MCP_APP_INBOX_URI,
          applications,
          selectedApplicationId,
          ...(feed !== null ? { feed } : {}),
        }, modern));
      }
      if (selected.name === 'list_external_connections') {
        return complete(toolResult(await mcpListExternalConnections(env, principal.account)));
      }
      if (selected.name === 'connect_external_provider') {
        return complete(toolResult(await mcpConnectExternalProvider(env, principal.account, principal.grant, principal.wrapPublicKey, args)));
      }
      if (selected.name === 'invoke_external_connection') {
        return complete(toolResult(await mcpInvokeExternalConnection(env, principal.account, principal.grant, principal.wrapPublicKey, principal.wrapPrivateKey, args)));
      }
      if (selected.name === 'query_multiple_applications') {
        const rawTargets = Array.isArray(args.targets) ? args.targets : [];
        if (!rawTargets.length || rawTargets.length > 8) {
          throw new HttpError(400, 'invalid_arguments', 'Supply 1..8 query targets.');
        }
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('FEDERATED_QUERY_TIMEOUT')), 25_000);
        const signal = AbortSignal.any([req.signal, ac.signal]);
        const bounded = new Request(req.url, { signal });
        try {
          const results = await Promise.all(rawTargets.map(async (rawTarget: unknown) => {
            try {
              const target = fields(rawTarget, ['applicationId', 'query', 'input', 'sql', 'params', 'topic', 'format'], ['applicationId']);
              const appId = string(target.applicationId, 64, APP_ID);
              const connectedTarget = await resolveConnection(env, principal.account, principal.grant, appId);
              if (typeof target.sql === 'string') {
                const { value } = await pageMcpRequest(env, connectedTarget.pageId, bounded, principal, appId, 'query_sql', target);
                return { applicationId: appId, ok: true, value };
              }
              if (typeof target.query === 'string') {
                const { value } = await pageMcpRequest(env, connectedTarget.pageId, bounded, principal, appId, 'query_application', {
                  query: target.query,
                  input: target.input ?? null,
                });
                return { applicationId: appId, ok: true, value };
              }
              throw new HttpError(400, 'invalid_arguments', 'Each target requires either "query" or "sql".');
            } catch (error) {
              const expected = error instanceof HttpError;
              const targetId = isPlainObject(rawTarget) && typeof rawTarget.applicationId === 'string' ? rawTarget.applicationId : '';
              return {
                applicationId: targetId,
                ok: false,
                error: {
                  code: expected ? error.code : 'mcp_unavailable',
                  message: expected ? error.message : 'Query failed',
                  ...extractQuotaFields(error),
                },
              };
            }
          }));
          return complete(toolResult({
            results,
            succeeded: results.filter(r => r.ok).length,
            failed: results.filter(r => !r.ok).length,
          }, modern));
        } finally {
          clearTimeout(timer);
        }
      }
      if (selected.name === WAIT_TOOL) {
        const answer = await startWait(env, req, principal, args, clientOffersTasks(modern, _meta));
        return answer.resultType === 'task' ? result(id, answer) : complete(answer);
      }
      const applicationId = string(args.applicationId, 64, APP_ID);
      const connected = await resolveConnection(env, principal.account, principal.grant, applicationId);
      if (selected.name === 'call_application_commands_batch') {
        const { commands, stopOnError } = args;
        return complete(toolResult(await submitCommandBatch(env, connected.pageId, req, applicationId, principal,
          { commands, ...(stopOnError === undefined ? {} : { stopOnError }) }), modern));
      }
      if (selected.name === 'agent_message') {
        const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, selected.name, args);
        const { _listen, _text, ...posted } = value as AgentMessageValue;
        if (!_listen) return complete(toolResult(posted, modern, _text));
        const page = pageLabel(_listen.name, _listen.pageId);
        if (args.timeoutSeconds === undefined && clientOffersTasks(modern, _meta) && waitTasksAvailable(env)) {
          return result(id, await waitTask(env, principal, _listen, `Message posted; waiting for the next message on page ${page}.`));
        }
        try {
          const waited = await listen(env, req, principal, applicationId, _listen, args.timeoutSeconds, { messages: true });
          const outcome = listenOutcome({ waited, messages: waited.messages ?? [], pageLabel: page, targetArg: `applicationId: "${applicationId}"`, plain: true });
          return complete(toolResult({ ...posted, listened: true, listen: { ...outcome.listen, applicationId } }, modern,
            formatReplyWithListen({ sentSummary: _listen.sentSummary, listenText: outcome.listenText, waitTool: WAIT_TOOL, plain: true })));
        } catch (error) {
          // The message is posted whatever becomes of the listening: an error here would have it sent twice
          console.error('Listening after a posted message failed', error);
          return complete(toolResult({ ...posted, listened: false }, modern,
            formatReplyWithoutListen({ sentSummary: _listen.sentSummary, replyTool: 'agent_message', waitTool: WAIT_TOOL, plain: true })));
        }
      }
      const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, selected.name, args);
      if (isPlainObject(value) && typeof value._text === 'string') {
        const { _text, ...clean } = value;
        return complete(toolResult(clean, modern, _text));
      }
      return complete(toolResult(value, modern));
    };
    if (method === 'tools/call') return await callTool(params);

    throw new HttpError(404, 'method_not_found', 'Unknown MCP method', { rpcCode: -32601 });
  } catch (error) {
    if (method === 'tools/call' && isPlainObject(message.params)) inWords(error, message.params.name, message.params.arguments);
    return failure(id, error, method === 'tools/call' && !(error instanceof HttpError && error.extra?.rpcCode === -32602), modern);
  }
}

function parseQueryJson(value: string): unknown {
  try { return parseJson(value); }
  catch { throw new HttpError(400, 'invalid_arguments', 'Query parameters must contain valid JSON.'); }
}

/** Outbound HTTPS-only Command/Query/Events Gateway for environments without WebSockets/WebRTC. */
export async function routeMcpHttpGateway(req: Request, env: Env, url: URL): Promise<Response> {
  const config = await mcpOAuth(env);
  if (!config || config.issuer !== url.origin) throw new HttpError(404, 'not_found');
  if (req.headers.has('Origin') && req.headers.get('Origin') !== config.issuer) throw new HttpError(403, 'invalid_origin');
  const match = /^\/v1\/apps\/([a-f0-9]{64})\/(commands(?:\/batch)?|operations\/([A-Za-z0-9_.:-]{1,200})|query|sql|events|agents)$/.exec(url.pathname);
  if (!match) throw new HttpError(404, 'not_found');
  await admitMcpAddress(env, req);

  const authorization = req.headers.get('Authorization');
  const token = authorization ? /^Bearer ([A-Za-z0-9_.-]{1,16384})$/i.exec(authorization)?.[1] : null;
  if (!token) {
    return json({ error: 'invalid_token' }, 401, {
      'WWW-Authenticate': `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  await ensureOAuthSchema(env);
  const access = await inspectAccessToken(env, config, token);
  if (!access) {
    return json({ error: 'invalid_token' }, 401, {
      'WWW-Authenticate': `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  await admitMcpGrant(env, access.sid);
  const principal: McpPrincipal = {
    account: access.sub,
    grant: access.sid,
    client: access.client_id,
    scopes: access.scope.split(' ').filter(Boolean),
    expires: access.exp * 1000,
    wrapPublicKey: access.wrap_public_key,
    wrapPrivateKey: access.wrap_private_key,
  };
  const applicationId = match[1];
  if (!applicationId) throw new HttpError(404, 'not_found');
  const action = match[2];
  const opIdParam = match[3];
  const connected = await resolveConnection(env, principal.account, principal.grant, applicationId);

  const readJsonBody = async () => {
    if (req.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      throw new HttpError(415, 'unsupported_media_type');
    try {
      const parsed = parseJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readBody(req, REQUEST_LIMIT, REQUEST_READ_MS)));
      if (!isJsonRecord(parsed)) throw new HttpError(400, 'invalid_arguments', 'Expected JSON object body.');
      return parsed;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'bad_json', 'Invalid JSON body.');
    }
  };

  if (action === 'commands') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:write');
    const body = await readJsonBody();
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'call_application_command', body);
    return json(value);
  }
  if (action === 'commands/batch') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:write');
    return json(await submitCommandBatch(env, connected.pageId, req, applicationId, principal, await readJsonBody()));
  }
  if (opIdParam !== undefined) {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:read');
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'inspect_application_operation', { operationId: opIdParam });
    return json(value);
  }
  if (action === 'query') {
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:read');
    const params = req.method === 'POST'
      ? await readJsonBody()
      : { query: url.searchParams.get('query') ?? '', input: parseQueryJson(url.searchParams.get('input') ?? 'null') };
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'query_application', params);
    return json(value);
  }
  if (action === 'sql') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:read');
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'query_sql', await readJsonBody());
    return json(value);
  }
  if (action === 'agents') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:read');
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'agents_list', {});
    return json(value);
  }
  if (action === 'events') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    requireScope(principal, 'applications:read');
    const cursor = url.searchParams.get('cursor');
    const limit = url.searchParams.get('limit');
    const params: { cursor?: string; limit?: number } = {};
    if (cursor !== null) params.cursor = cursor;
    if (limit !== null) {
      if (!/^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-6])$/.test(limit)) throw new HttpError(400, 'invalid_arguments');
      params.limit = Number(limit);
    }
    const { value } = await pageMcpRequest(env, connected.pageId, req, principal, applicationId, 'read_application_events', params);
    return json(value);
  }
  throw new HttpError(404, 'not_found');
}
