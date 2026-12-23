import { RELEASE_ADVISORY_ID } from './release-channels.mjs';
// Local stdio MCP server for coding agents. JSON-RPC 2.0 over newline-delimited
// stdin/stdout, serving every workspace page; each tool names its `page`.
import { once } from 'node:events';
import { computerTools, isComputerTool, runComputerTool } from './computer-tools.mjs';
import { studioTools, isStudioTool, runStudioTool } from './studio-tools.mjs';
import { handleMcpBuildTool, isMcpBuildTool, unifiedBuildTools } from './mcp-build-handlers.mjs';
import { findR0vm, handleMcpAdminTool, isMcpAdminTool } from './mcp-admin-handlers.mjs';
import { DEVBOX_MCP_TOOL_SPECS, discoverLogTools, dispatchSandboxMcpTool, isSandboxMcpTool } from '@tendriller/core/tool-discovery';
import { FEEDBACK_TOOL_SCHEMA } from '@tendriller/core/feedback';
import {
  WAIT_MESSAGES_TOOL,
  STDIO_LISTEN_DEFAULT_SECONDS,
  STDIO_LISTEN_MAX_SECONDS,
  clampListenSeconds,
  extractNewFeedMessages,
  formatListenText,
  formatReplyWithListen,
  formatReplyWithoutListen,
  listenLoopInstructions,
  shouldListenAfter,
} from '@tendriller/core/agent-listen';
import { ANNOUNCE_PRESENCE_PROPERTIES, parsePresenceArgs } from '@tendriller/core/page-mcp';
import { refusedWritesOf } from './session.mjs';
import { stashLocalFeedback } from './feedback.mjs';
import { publicServiceOrigin } from './guide.mjs';

export { findR0vm };

const PROTOCOL_VERSION = '2025-11-25';

const PAGE = { type: 'string', minLength: 1, maxLength: 256, description: 'Workspace page slug, page id, saved URL context name, or public https:// room URL (see pages_list).' };
const TOOL_SPECS = [
  ...unifiedBuildTools,
  ...computerTools,
  ...studioTools,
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
  {
    name: 'pages_list',
    description: 'List the workspace pages this agent serves, with their slugs, ids and whether the agent program runs them.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'page_tool_run',
    description: 'Invoke a discovered chronolog-tool/v1 topic (os/<name>, procs, proc/<id>, vm/<name>) on a page. Defaults to preview: true on an isolated ephemeral branch; when preview: false, auto-detects non-modifying os/<name> commands to run ephemerally and supports attest: "deferred" for the non-blocking shared-VM fast path.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
        command: { type: 'string', minLength: 1, maxLength: 64 },
        cmd: { type: 'string' },
        argv: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' },
        stdin: { type: 'string' },
        input: { type: 'object' },
        writes: { type: 'array', items: { type: 'string' } },
        preview: { type: 'boolean' },
        ephemeral: { type: 'string', enum: ['auto', 'always', 'never'] },
        attest: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['deferred'] }] },
      },
      required: ['page', 'topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_os_exec',
    description: 'Run a shell command directly on the page Wasm OS (auto-discovers os/<name>, defaulting to os/dev), matching the CLI. Read-only commands stay ephemeral by default (ephemeral: "auto"); writes commit atomically to the shared drive. Pass preview: true for an isolated O(1) dry-run.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        cmd: { type: 'string', minLength: 1 },
        argv: { type: 'array', items: { type: 'string' } },
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
        cwd: { type: 'string' },
        stdin: { type: 'string' },
        preview: { type: 'boolean' },
        ephemeral: { type: 'string', enum: ['auto', 'always', 'never'] },
        attest: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['deferred'] }] },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_fs',
    description: 'Unified Chronolog POSIX filesystem & code-intelligence tool: read, write, optimistic edit, list, rm, AST symbols, or zero-commit ripgrep search across /mnt (shared drive), /src (live Git source repo), /db (schema.sql, tables/*.jsonl|csv, writable /db/exec), /www (served bundle), /proc, and /sys/topics/*. A read returns the file\'s version; pass it as expectedVersion to write only if the file is still what you read (edit does this itself).',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        op: { type: 'string', enum: ['read', 'write', 'edit', 'list', 'rm', 'symbols', 'search'] },
        path: { type: 'string', maxLength: 512 },
        content: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        replaceAll: { type: 'boolean' },
        recursive: { type: 'boolean' },
        pattern: { type: 'string' },
        glob: { type: 'string', maxLength: 128 },
        ignoreCase: { type: 'boolean' },
        drive: { type: 'string', minLength: 1, maxLength: 64 },
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
        expectedVersion: { type: ['string', 'integer'], minLength: 1, maxLength: 128 },
      },
      required: ['page', 'op'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_feedback',
    description: 'Report a bug, DX snag, performance issue, or feature request directly. Stashed locally in ~/.tendriller/feedback/reports.jsonl (and forwarded when configured) for triage and admin dashboard review. Requires no page.',
    inputSchema: FEEDBACK_TOOL_SCHEMA,
  },
  {
    name: 'page_fork_and_test',
    description: 'Speculatively apply edits and/or run a shell test command inside an O(1) isolated branch, return the structured VFS diff and test output, and optionally publish on pass (publishOnPass) or save a reviewable proposal under /shared/proposals/ (proposeTitle).',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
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
        domain: { type: 'string', minLength: 1, maxLength: 64 },
        drive: { type: 'string', minLength: 1, maxLength: 64 },
        publishOnPass: { type: 'boolean' },
        proposeTitle: { type: 'string', maxLength: 160 },
        proposalPath: { type: 'string', maxLength: 256 },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'source_check',
    description: 'Run deterministic in-log CI / pre-merge checks (reducer lint, Oxc Wasm build via tendril-build.wasm, and optional shell test command) on an isolated ephemeral branch with zero log writes.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        ref: { type: 'string', minLength: 1, maxLength: 256 },
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
        drive: { type: 'string', minLength: 1, maxLength: 64 },
        cmd: { type: 'string' },
        lint: { type: 'boolean' },
        build: { type: 'boolean' },
        minify: { type: 'boolean' },
        sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  ...DEVBOX_MCP_TOOL_SPECS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: 'object',
      properties: { page: PAGE, ...spec.properties },
      required: ['page', ...spec.required],
      additionalProperties: false,
    },
  })),
  {
    name: 'page_notebook',
    description: 'Inspect, run cells on, fork, or cooperatively continue a shared Python notebook kernel on the procs topic alongside human peers.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        op: { type: 'string', enum: ['status', 'outputs', 'run', 'continue', 'fork'] },
        pid: { type: 'string', minLength: 1, maxLength: 64 },
        cell: { type: 'string', minLength: 1, maxLength: 64 },
        source: { type: 'string' },
        childPid: { type: 'string', minLength: 1, maxLength: 64 },
        maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
        topic: { type: 'string', minLength: 1, maxLength: 64 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_snapshot',
    description: 'Single-call observation of a Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        vfsPath: { type: 'string', maxLength: 256 },
        journalLimit: { type: 'integer', minimum: 1, maximum: 32 },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_open_app',
    description: 'Launch a shared Desktop app or terminal window live on the user\'s screen (terminal, excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, or installed pkg-* app).',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        app: { type: 'string', minLength: 1, maxLength: 64 },
        id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
        title: { type: 'string', maxLength: 80 },
        seed: { type: 'string', maxLength: 64 },
        build: { type: 'string', maxLength: 128 },
        guests: { type: 'string', enum: ['read', 'write'] },
        pinned: { type: 'boolean' },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['page', 'app'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_draw_excalidraw',
    description: 'Draw or update shapes, text, and arrows directly inside an open shared Excalidraw window (commits a live saveGui checkpoint visible to all browsers).',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        windowId: { type: 'string', maxLength: 64 },
        replace: { type: 'boolean' },
        label: { type: 'string', maxLength: 80 },
        shapes: { type: 'array', maxItems: 64, items: { type: 'object' } },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['page', 'shapes'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_notebook_run',
    description: 'Run Python code in an open Desktop Notebook window\'s kernel (auto-discovers procTopic and pid from wm) and return structured cell outputs.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        windowId: { type: 'string', maxLength: 64 },
        pid: { type: 'string', maxLength: 64 },
        topic: { type: 'string', maxLength: 64 },
        cell: { type: 'string', maxLength: 64 },
        source: { type: 'string' },
        maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
      },
      required: ['page', 'source'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_env_apply',
    description: 'Diff or apply a declarative chronolog-env/v1 manifest or lock (WASI packages, VFS seeds, SQL migrations, policy) to os/desktop or os/dev (admin required to apply). Defaults to preview: true.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        lock: { type: 'object' },
        topic: { type: 'string', maxLength: 128 },
        drive: { type: 'string', maxLength: 64 },
        sqlTopic: { type: 'string', maxLength: 64 },
        domain: { type: 'string', maxLength: 64 },
        prune: { type: 'boolean' },
        preview: { type: 'boolean' },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['page', 'lock'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_package_install',
    description: 'Install or upgrade a WASI CLI binary (kind: "cli" -> /pkg/<name>, either from an in-VM compiled vfsPath or local wasmBase64) or a versioned Wasm GUI app (kind: "gui" -> wm.installPackage) with verifiable CAS provenance (admin required to apply). Defaults to preview: true.',
    inputSchema: {
      type: 'object',
      properties: {
        page: PAGE,
        kind: { type: 'string', enum: ['cli', 'gui'] },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        title: { type: 'string', maxLength: 80 },
        description: { type: 'string', maxLength: 240 },
        vfsPath: { type: 'string', maxLength: 512 },
        wasmBase64: { type: 'string' },
        packageBase64: { type: 'string' },
        strip: { type: 'boolean' },
        base: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        remove: { type: 'boolean' },
        topic: { type: 'string', maxLength: 128 },
        domain: { type: 'string', maxLength: 64 },
        preview: { type: 'boolean' },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['page', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'pages_search',
    description: 'Search every account page this agent can see (active, archived, or archived with the host copy deleted), with active-page and storage usage. Total pages are unlimited; only active pages count toward the plan limit.',
    inputSchema: { type: 'object', properties: {
      search: { type: 'string', maxLength: 100 },
      state: { type: 'string', enum: ['all', 'active', 'archived', 'host_data_deleted', 'pinned'] },
      sort: { type: 'string', enum: ['last_active', 'created', 'size'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string', maxLength: 64 },
    }, additionalProperties: false },
  },
  {
    name: 'page_archive',
    description: 'Archive a page (for example a finished session page) to free an active slot. Nothing is deleted on any device.',
    inputSchema: { type: 'object', properties: { page: PAGE }, required: ['page'], additionalProperties: false },
  },
  {
    name: 'page_restore',
    description: 'Restore an archived page; when its host copy was deleted, the running agent program re-seeds it from this workspace.',
    inputSchema: { type: 'object', properties: { page: PAGE }, required: ['page'], additionalProperties: false },
  },
  {
    name: 'page_pin',
    description: 'Pin (pinned: true) or unpin a page. Pinned pages are never archived or deleted automatically.',
    inputSchema: { type: 'object', properties: { page: PAGE, pinned: { type: 'boolean' } }, required: ['page', 'pinned'], additionalProperties: false },
  },
  {
    name: 'system_broadcasts',
    description: 'Read verified host-local broadcasts and release-channel advisories for this workspace. The two feeds have separate provenance and acknowledgements.',
    inputSchema: {
      type: 'object',
      properties: {
        acknowledgeId: { type: 'string', pattern: '^bc_[a-z2-7]{26}$', description: 'Host broadcast ID to acknowledge locally.' },
        acknowledgeAdvisoryId: { type: 'string', pattern: RELEASE_ADVISORY_ID.source, description: 'Release advisory ID to acknowledge locally.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'platform_changelog',
    description: 'Fetch notable Tendriller platform changelog entries (new features, deprecations/sunsets, breaking upgrades, security advisories). Use when returning to a fallow workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Optional YYYY-MM-DD start date filter.' },
        sinceCore: { type: 'string', minLength: 1, maxLength: 64, description: 'Optional installed @tendriller/core version filter.' },
        category: { type: 'string', enum: ['feature', 'deprecation', 'breaking', 'security'], description: 'Optional category filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum entries to return.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_discover',
    description: 'Inspect the connected Tendriller application descriptor, allowed commands/queries, and current session status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'command_submit',
    description: 'Submit one idempotent application command with a stable operationId.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1 },
        input: {},
        operationId: { type: 'string', minLength: 1, maxLength: 512 },
        wait: { type: 'string', enum: ['stored', 'materialized', 'finalized'], default: 'stored' },
      },
      required: ['command', 'input', 'operationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'command_submit_batch',
    description: 'Submit a sequential submission batch of up to 32 idempotent commands.',
    inputSchema: {
      type: 'object',
      properties: {
        commands: {
          type: 'array',
          maxItems: 32,
          items: {
            type: 'object',
            properties: {
              command: { type: 'string', minLength: 1 },
              input: {},
              operationId: { type: 'string', minLength: 1, maxLength: 512 },
            },
            required: ['command', 'input', 'operationId'],
            additionalProperties: false,
          },
        },
        wait: { type: 'string', enum: ['stored', 'materialized', 'finalized'], default: 'stored' },
        stopOnError: { type: 'boolean', default: false },
      },
      required: ['commands'],
      additionalProperties: false,
    },
  },
  {
    name: 'operation_inspect',
    description: 'Inspect an operation by its original operationId and return its honest lifecycle state.',
    inputSchema: {
      type: 'object',
      properties: { operationId: { type: 'string', minLength: 1, maxLength: 512 } },
      required: ['operationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'refused_writes',
    description: 'Writes of this agent that the page refused, also after they looked saved: what each was, why, and what to do. dismiss takes one off the list once it is dealt with; sendAgain makes the same change now, as a new write.',
    inputSchema: {
      type: 'object',
      properties: { dismiss: { type: 'string', minLength: 1, maxLength: 512 }, sendAgain: { type: 'string', minLength: 1, maxLength: 512 } },
      additionalProperties: false,
    },
  },
  {
    name: 'state_query',
    description: 'Run a declared coherent read query on the local application session.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 }, input: {} },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'signal_send',
    description: 'Send a bounded live JSON signal (e.g. dashboard feed update, presence, typing, or observation request) without writing to the durable journal.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        payload: {},
        ttlMs: { type: 'integer', minimum: 100, maximum: 60000 },
      },
      required: ['topic', 'payload'],
      additionalProperties: false,
    },
  },
  {
    name: 'notify_user',
    description: 'Send an opt-in Web Push notification to subscribed devices for this Tendriller page (even when the page is closed).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        body: { type: 'string', maxLength: 500 },
        path: { type: 'string', maxLength: 256 },
        tag: { type: 'string', maxLength: 64 },
        badge: { type: 'integer', minimum: 0, maximum: 999 },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'agents_list',
    description: 'List all agents on this page (their @handles, bios, public keys, kind, and which agent is primary).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'announce_presence',
    description: 'Announce your live agent badge and current activity on this page so humans see you are connected and active.',
    inputSchema: {
      type: 'object',
      properties: { ...ANNOUNCE_PRESENCE_PROPERTIES },
      required: ['label'],
      additionalProperties: false,
    },
  },
  {
    name: 'agent_feed',
    description: 'Read the page’s Room Chat conversation, named rooms, agent backchannel activity, and receipts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: WAIT_MESSAGES_TOOL,
    description: 'Long-poll until a human or collaborator posts a new message (or writes) on this page, then return the incoming message(s) and next cursor. Note that `agent_message` already does this by default (`listenAfter: true`), so call this to start listening before speaking, after an idle timeout (keep calling it — do not end your turn), or after a message with `listenAfter: false`.',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'string', maxLength: 512, description: 'Optional cursor returned by a previous wait_for_messages / agent_message call. Omit to continue from this session’s current listen position.' },
        timeoutSeconds: { type: 'integer', minimum: 0, maximum: STDIO_LISTEN_MAX_SECONDS, default: STDIO_LISTEN_DEFAULT_SECONDS, description: `Seconds to wait before returning a still-connected timeout nudge (default ${STDIO_LISTEN_DEFAULT_SECONDS}, max ${STDIO_LISTEN_MAX_SECONDS}; 0 checks immediately).` },
        includeAgentsChannel: { type: 'boolean', default: false, description: 'Also wake on `channel: "agents"` backchannel messages from other agents.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agent_message',
    description: 'Post a durable message in Room Chat (`chat`) or agent backchannel (`agents`), resolving @handles to public keys. By default on `chat` turns (`listenAfter: true`), posts your message AND immediately waits for the next incoming message so the conversation loop never drops. Pass `listenAfter: false` only for a quick acknowledgement right before running multi-step tools, or on `channel: "agents"` / final goodbye (`expectReply: false`).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
        fromHandle: { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,31}$' },
        to: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 3904 }, maxItems: 32 },
        text: { type: 'string', minLength: 1, maxLength: 8000 },
        data: {},
        operationId: { type: 'string', minLength: 1, maxLength: 512, description: 'Optional idempotency key (auto-generated if omitted; supply the same ID on retry).' },
        inReplyTo: {
          type: 'object',
          properties: { author: { type: 'string', minLength: 3904, maxLength: 3904 }, operationId: { type: 'string', minLength: 1, maxLength: 512 } },
          required: ['author', 'operationId'],
          additionalProperties: false,
        },
        hopCount: { type: 'integer', minimum: 0, maximum: 16 },
        expectReply: { type: 'boolean', default: true },
        replyToUser: { type: 'boolean', default: false },
        listenAfter: { type: 'boolean', description: 'Default true on chat turns (when expectReply !== false): after posting, keep listening and return the next incoming message(s), exactly like wait_for_messages. Pass false only when sending a quick ack before running tools.' },
        timeoutSeconds: { type: 'integer', minimum: 0, maximum: STDIO_LISTEN_MAX_SECONDS, default: STDIO_LISTEN_DEFAULT_SECONDS, description: `Seconds to listen when listenAfter is active (default ${STDIO_LISTEN_DEFAULT_SECONDS}, max ${STDIO_LISTEN_MAX_SECONDS}).` },
        wait: { type: 'string', enum: ['stored', 'materialized', 'finalized'], default: 'materialized' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'agent_ask',
    description: 'Send a bounded ephemeral RPC call to another agent on this page by @handle or public key and await its JSON reply.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', minLength: 1, maxLength: 3904 },
        method: { type: 'string', minLength: 1, maxLength: 128 },
        input: {},
        timeoutMs: { type: 'integer', minimum: 500, maximum: 60000, default: 20000 },
      },
      required: ['to', 'method'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_devices',
    description: 'Admitted devices and agents of this page (with their account and role), pending sign-ins awaiting approval (paranoid pages, unknown accounts; `accountRole` is the role an already-member account\'s new device would get), invites and paranoid mode.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'page_access',
    description: 'Who reads and writes this page without an invite. Without `access`, reads it; with it, sets it (administrator only): private (members and invited accounts), read (anyone reads; signed-in strangers join as readers), write (anyone reads; signed-in visitors write as guests under their account, without joining) or write-anonymous (anyone reads and writes as a guest, signed in or not). Guests write commands only (programs see `tx.guest`), within page_guests limits. Changeable any time; a private (encrypted) page takes only private: publish a public copy of it instead.',
    inputSchema: { type: 'object', properties: { access: { type: 'string', enum: ['private', 'read', 'write', 'write-anonymous'] } }, additionalProperties: false },
  },
  {
    name: 'page_guests',
    description: 'Where guests (writers who never joined, page_access write or write-anonymous) may write and how much. Without input, reads it; with it, sets it (administrator only): `topics` (a list, or null for every topic) and `limits` per window (`perKey`, `perAccount`, `perLog` facts, `windowMs`, and `maxFactBytes`). The service refuses guest writes past the limits.',
    inputSchema: { type: 'object', properties: {
      topics: { anyOf: [{ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 256 }, { type: 'null' }] },
      limits: { type: 'object', properties: { perKey: { type: 'integer', minimum: 0 }, perAccount: { type: 'integer', minimum: 0 }, perLog: { type: 'integer', minimum: 0 }, windowMs: { type: 'integer', minimum: 1000 }, maxFactBytes: { type: 'integer', minimum: 0 } }, additionalProperties: false },
    }, additionalProperties: false },
  },
  {
    name: 'page_retention',
    description: 'How much settled history the page\'s log service keeps (administrator only to change). `all`: every write\'s content, forever. `auto` (the default): once the page is large, old writes a checkpoint covers (older than `minAgeDays`, default 30, in a page past `minEntries`, default 10000) may lose their content; readers start from checkpoints. A Paranoid page keeps everything. Without `keep`, reads it.',
    inputSchema: { type: 'object', properties: {
      keep: { type: 'string', enum: ['all', 'auto'] }, minAgeDays: { type: 'integer', minimum: 1, maximum: 3650 }, minEntries: { type: 'integer', minimum: 1000 },
    }, additionalProperties: false },
  },
  {
    name: 'page_moderate',
    description: 'Moderate guests (needs an owner\'s device). `ban`: a guest key (hex) or an account (`account:<id>`) that can do no more here than this device stops writing as a guest and joining (`lift: true` lifts it). `withdraw`: fact ids that never happened: every device folds the page again without them, the administrator\'s device publishes a checkpoint without them, and the service deletes their content. `withdrawBy`: a key (hex) or `account:<id>`: withdraw every settled fact of that author. Without input, lists the bans.',
    inputSchema: { type: 'object', properties: {
      ban: { type: 'string', minLength: 1, maxLength: 4000 }, lift: { type: 'boolean' },
      withdraw: { type: 'array', items: { type: 'string', pattern: '^[0-9a-f]{64}$' }, minItems: 1, maxItems: 1024 },
      withdrawBy: { type: 'string', minLength: 1, maxLength: 4000 },
    }, additionalProperties: false },
  },
  {
    name: 'device_approve',
    description: 'Approve a pending device (see page_devices). A new device of an account that is already a member joins at that account\'s role; anyone else as a writer unless `role` says otherwise. Administrator only.',
    inputSchema: { type: 'object', properties: { publicKey: { type: 'string', pattern: '^[0-9a-f]{3904}$' }, role: { type: 'string', enum: ['reader', 'writer', 'admin'] } }, required: ['publicKey'], additionalProperties: false },
  },
  {
    name: 'device_remove',
    description: 'Remove one device or agent (or deny a pending one) and rotate the page key. A person\'s last device removes the person, as account_remove does. Administrator only.',
    inputSchema: { type: 'object', properties: { publicKey: { type: 'string', pattern: '^[0-9a-f]{3904}$' } }, required: ['publicKey'], additionalProperties: false },
  },
  {
    name: 'account_remove',
    description: 'Remove a person: every device and role of one account, and rotate the page key. The account stays out, whatever else would let it in, until account_let_back_in. Administrator only; somebody who can do more here than you, only an owner removes.',
    inputSchema: { type: 'object', properties: { accountId: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['accountId'], additionalProperties: false },
  },
  {
    name: 'account_let_back_in',
    description: 'Let a removed account (page_devices lists them as removed) back in, as a writer unless `role` says otherwise. Administrator only; somebody an owner removed (`needsOwner`), only an owner.',
    inputSchema: { type: 'object', properties: { accountId: { type: 'string', minLength: 1, maxLength: 256 }, role: { type: 'string', enum: ['reader', 'writer', 'admin'] } }, required: ['accountId'], additionalProperties: false },
  },
  {
    name: 'page_observations',
    description: 'Verified observations on this page (docs/INFORMATION_SHARING.md): its exports (projections it shares), its connections (results it expects from other pages) with this device\'s verdict for each (verified, behind, incomparable, pending, conflict), and the evidence this device verified.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'page_observation_export',
    description: 'Define an export: a named projection of one topic another page or anyone can verify (`query`: the topic program\'s answer to that input; else the topic state at `path`; or `program`, a page program over the signed facts of the topic\'s domain that is shared only with a proof, page_observation_prove). Defined on this agent\'s device. `withdraw: true` removes it.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }, topic: { type: 'string', minLength: 1, maxLength: 256 },
      query: {}, path: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] }, maxItems: 64 },
      program: { type: 'object', description: 'A PageSequenceProgram (Chronolog docs/PAGE_OBSERVATIONS.md, "Proof evidence")' },
      domain: { type: 'string', minLength: 1, maxLength: 64 }, withdraw: { type: 'boolean' },
    }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'page_observation_consent',
    description: 'Declare on this page\'s log, signed, that an export may be shared with `to` (`*` for anyone, `self` for this page, or page log ids): every certificate then carries this consent and receivers refuse what it does not cover. Replaces the export\'s earlier consent. `withdraw: true` withdraws it (receivers refuse its certificates from then on). Administrator only; the outbox must be installed.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
      to: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'array', items: { type: 'string', maxLength: 64 }, minItems: 1, maxItems: 64 }] },
      withdraw: { type: 'boolean' },
    }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'page_observation_prove',
    description: 'Prove a page-program export (one defined with `program`) on this machine and attach the proof: the agent reads the export\'s signed facts, runs Chronolog\'s owner-run prover (`prover`: the path of tools/prove-page-observation.mjs in a Chronolog checkout with built proof artifacts, or CHRONOLOG_PAGE_PROVER; RISC Zero, several GiB of memory, about 2.8M cycles per signed fact: CPU hours for a handful of facts, a GPU prover beyond a few dozen), verifies the receipts with the pinned verifier and keeps them for sharing. The facts and traces stay on this machine and are deleted afterwards. `bundle` attaches a proof made elsewhere instead. With `to` (`self` or a page log id), also delivers the proof certificate through the outbox. Administrator only.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }, prover: { type: 'string', minLength: 1, maxLength: 4096 },
      bundle: { type: 'string', minLength: 2, maxLength: 67108864 }, to: { type: 'string', pattern: '^(?:self|[0-9a-f]{64})$' },
      timeoutMinutes: { type: 'integer', minimum: 1, maximum: 2880, default: 720 },
    }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'page_observation_share',
    description: 'Share an export\'s current result. Returns the certificate id, the result and the packet (text): anyone verifies it with page_observation_verify, the static verifier at <service>/verify/, or verifyPageObservation, with nothing else. With `to` (another page\'s 64-hex log id), also delivers it through this page\'s outbox (a public page; its administrator installs the outbox, `install: true`), where that page\'s devices take and verify it. Replay packets disclose the facts they cover; a page-program export shares its attached proof (page_observation_prove), which discloses none. Every packet carries the export\'s consent (page_observation_consent): receivers refuse what it does not cover.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }, to: { type: 'string', pattern: '^(?:self|[0-9a-f]{64})$' },
      install: { type: 'boolean' }, includePacket: { type: 'boolean', default: true },
    }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'page_observation_verify',
    description: 'Verify a packet (as page_observation_share or a page\'s "Download certificate" gives it) on this agent\'s device: re-fold its signed facts, or check its proof with the pinned verifier. Returns what it establishes (source log, domain, projection, result, coverage, evidence). `keep: true` keeps it as this device\'s evidence of its source (it then counts for matching connections).',
    inputSchema: { type: 'object', properties: { packet: { type: 'string', minLength: 2, maxLength: 67108864 }, keep: { type: 'boolean' } }, required: ['packet'], additionalProperties: false },
  },
  {
    name: 'page_observation_connect',
    description: 'Expect a result from another page under a local name: its 64-hex log id, the projection (`topic` with `query` or `path`) and, to follow its outbox, its page address (`sourcePage`, https). The agent reads that page\'s public log as any visitor can and verifies each delivery addressed to this page. `disconnect: true` removes the connection. Returns the connection\'s state.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }, source: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      sourcePage: { type: 'string', maxLength: 2048 }, topic: { type: 'string', minLength: 1, maxLength: 256 },
      query: {}, path: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] }, maxItems: 64 },
      domain: { type: 'string', minLength: 1, maxLength: 64 }, disconnect: { type: 'boolean' },
    }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'reducers_inspect',
    description: 'The program (content hash) each topic is bound to on this page\'s log, and any sealed action such as a protected repository\'s or effects program\'s binding (`tendril reducers inspect`).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];
// Every page-scoped tool takes `page`; the agent program attaches to that page only.
const GLOBAL_TOOLS = new Set([
  'namlu_introduce', 'namlu_status', 'namlu_sql', 'namlu_helper', 'namlu_components', 'namlu_publish',
  'pages_list', 'pages_search', 'page_archive', 'page_restore', 'page_pin',
  'system_broadcasts', 'platform_changelog', 'report_feedback',
]);
// Source tools come from the shared contract table (`@tendriller/core/source-tools`), loaded lazily
// so the standalone CLI has no top-level core import.
let sourceToolsModule;
const loadSourceTools = () => (sourceToolsModule ??= import('@tendriller/core/source-tools'));
/** Every local tool: the page and agent tools below plus the shared source tools. */
export async function listTools() {
  const { sourceToolDescriptors } = await loadSourceTools();
  return [...TOOLS, ...sourceToolDescriptors({ page: PAGE })];
}
export const TOOLS = TOOL_SPECS.map(tool => GLOBAL_TOOLS.has(tool.name) ? tool : { ...tool, inputSchema: { ...tool.inputSchema,
  properties: { page: PAGE, ...tool.inputSchema.properties }, required: ['page', ...(/** @type {{ required?: string[] }} */ (tool.inputSchema).required ?? [])] } });

/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/**
 * One open page as a tool call reads it.
 * @typedef {{ session: AttachedSession, detach(): Promise<unknown>, roster?: (options?: { signal?: AbortSignal }) => Promise<unknown>,
 *   notify?: (payload: unknown, options?: { signal?: AbortSignal }) => Promise<unknown> }} McpPage
 * @typedef {{ public_key?: string, handle?: string, id?: string, is_primary?: boolean }} RosterAgent
 * @typedef {{ self?: unknown, primary_agent_id?: string | null, is_primary?: boolean, agents: RosterAgent[] }} Roster
 * @typedef {{ slug: string, id: string } & Record<string, unknown>} ListedPage
 * @typedef {{ since?: string, sinceCore?: string, category?: 'feature' | 'deprecation' | 'breaking' | 'security', limit?: number, signal?: AbortSignal }} ChangelogQuery
 */
/**
 * @typedef {{ jsonrpc?: unknown, id?: string | number | null, method?: unknown,
 *   params?: { name?: unknown, arguments?: unknown, requestId?: unknown } }} RpcFrame `name` and `arguments` are unread until checked here.
 */
/**
 * The pages the server's tools work on. The optional members need a workspace.
 * @typedef {object} McpPages
 * @property {() => Promise<ListedPage[]>} list
 * @property {(ref: string, options?: { signal?: AbortSignal }) => Promise<McpPage>} open
 * @property {() => unknown} [self]
 * @property {string | null} [service]
 * @property {(filters?: import('./page-lifecycle.mjs').PageFilters, signal?: AbortSignal) => Promise<unknown>} [search]
 * @property {(action: string, ref: string, signal?: AbortSignal) => Promise<unknown>} [lifecycle]
 * @property {(options?: Parameters<typeof import('./system-broadcasts.mjs').workspaceBroadcastFeed>[1]) => Promise<{ scope?: string, active?: unknown, releaseChannel?: { active?: unknown } }>} [broadcasts] an acknowledgement answers with its scope alone
 * @property {(options?: ChangelogQuery) => Promise<unknown>} [changelog]
 * @property {(tool: string, args: ToolArguments, signal: AbortSignal) => Promise<unknown>} [namlu]
 * @property {string} [workspaceDir]
 * @property {(ref: string, signal?: AbortSignal) => Promise<import('./workspace.mjs').PageContext>} [buildContext]
 * @property {ReturnType<typeof import('./sandbox-build.mjs').workspaceRuntime>} [runtime]
 * @property {Pick<ReturnType<typeof import('./wasm-page-build.mjs').createWasmPageExecutor>, 'close'> & Partial<import('./runtime-bundle.mjs').WasmPageExecutor>} [wasm] without a workspace only `close` exists, and no build runs
 */
/**
 * A tool call's arguments, once `validateArguments` has held them against the tool's input schema.
 * @typedef {Partial<{
 *   access: string | null, accountId: string, acknowledgeAdvisoryId: string, acknowledgeId: string, after: string, astPath: string, badge: number, ban: string,
 *   body: string, branch: string, bundle: string, category: ChangelogQuery['category'], channel: 'chat' | 'agents', command: string, commands: ToolCommand[], commitSource: boolean,
 *   data: unknown, disconnect: boolean, domain: string, edits: unknown, engine: string, expectReply: boolean, fromHandle: string, group: string, hopCount: number,
 *   importmapPath: string, includeAgentsChannel: boolean, includePacket: boolean, input: unknown, inReplyTo: unknown, install: boolean, keep: unknown, lift: boolean,
 *   limit: number, limits: unknown, lint: boolean, lintOnly: boolean, listenAfter: boolean, message: string, method: string, minAgeDays: number, minEntries: number,
 *   minify: boolean, name: string, operationId: string, outDir: string, packet: unknown, page: string, pageDir: string, path: string | string[], payload: unknown,
 *   pinned: boolean, preview: boolean, commitSha: string, program: string, prover: string, publicKey: string, publish: boolean, publishBranch: string, query: string, ref: string,
 *   replyToUser: unknown, role: string, since: string, sinceCore: string, source: string, sourceFiles: Record<string, string>, sourcePage: string,
 *   stopOnError: boolean, tag: string, url: string, helper: string, space: string, sql: string, params: unknown[], target: string, spaces: string[], ttl: number, kind: string,
 *   release: string, commit: string, apps: string[], cursor: string, app: string, description: string, text: string, timeoutMinutes: number, timeoutMs: number, timeoutSeconds: number, title: string, to: string | string[],
 *   topic: string, topics: unknown, dismiss: string, sendAgain: string, treeRoot: string, ttlMs: number, wait: 'stored' | 'materialized' | 'finalized', withdraw: unknown, withdrawBy: string }>} ToolArguments
 * @typedef {{ command: string, input: unknown, operationId: string }} ToolCommand
 * @typedef {import('@chronolog/peer-session').LogOperation} ToolOperation
 */

/**
 * The session as the sandbox tools read it: every session opened here is a log application session.
 * @param {unknown} session
 */
const toolSession = session => /** @type {import('../../../contract/sandbox-tools.mjs').SandboxSession} */ (session);
/** @typedef {import('../../../contract/source.mjs').SourceSession} SourceSession */

/** @param {AttachedSession} session @param {string} operationId */
async function observationOf(session, operationId) {
  const operation = await session.operations.get(operationId);
  return { operationId, operation: operation ? await operation.inspect() : null };
}
/** @param {AttachedSession} session @param {ToolOperation} operation @param {ToolArguments['wait']} wait @param {AbortSignal} signal */
async function observeSubmission(session, operation, wait, signal) {
  if (wait !== undefined && wait !== 'stored') await operation[wait]({ signal });
  const inspected = /** @type {{ materialized?: { outcome?: string } | null }} the inspection names the same id */ (await operation.inspect());
  if (inspected.materialized?.outcome === 'rejected') await session.refusedWrites.dismiss(operation.operationId); // This answer tells it
  return { operationId: operation.operationId, ...inspected };
}

/** @param {string} message */
const invalid = message => Object.assign(new Error(message), { code: 'invalid_arguments' });
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Not an integer of `low`..`high`. */
const outside = (/** @type {unknown} */ value, /** @type {number} */ low, /** @type {number} */ high) =>
  !Number.isSafeInteger(value) || /** @type {number} */ (value) < low || /** @type {number} */ (value) > high;

/**
 * Throws unless the call fits its tool; `args` then has the shape its handler reads.
 * @param {unknown} name @param {unknown} raw unread until each field is checked here
 * @param {{ name: string, inputSchema: unknown }[]} tools
 */
function validateArguments(name, raw, tools) {
  const args = /** @type {Record<string, unknown>} shown to be a plain object below */ (raw);
  const spec = /** @type {{ properties: Record<string, unknown>, required?: string[] } | undefined} */ (tools.find(tool => tool.name === name)?.inputSchema);
  if (!spec) throw Object.assign(new Error(`Unknown local MCP tool: ${name}`), { code: 'unknown_tool' });
  if (!plain(/** @type {unknown} */ (args)) || Object.keys(args).some(key => !Object.hasOwn(spec.properties, key)) ||
      (spec.required ?? []).some(key => !Object.hasOwn(args, key))) throw invalid('Invalid tool arguments');
  const command = (/** @type {unknown} */ item) => {
    if (!plain(item) || typeof item.command !== 'string' || !item.command.trim() || item.command.length > 128 ||
        typeof item.operationId !== 'string' || !item.operationId.trim() || item.operationId.length > 512 ||
        /[\u0000-\u001f\u007f]/u.test(item.operationId) || !Object.hasOwn(item, 'input'))
      throw invalid('Every command needs a name, input and stable operationId');
  };
  if (!GLOBAL_TOOLS.has(/** @type {string} */ (name)) && (typeof args.page !== 'string' || !args.page.trim() || args.page.length > 256)) throw invalid('Supply the page slug, id, context name, or public https:// room URL');
  if (name === 'system_broadcasts') {
    if (args.acknowledgeId !== undefined && (typeof args.acknowledgeId !== 'string' || !/^bc_[a-z2-7]{26}$/.test(args.acknowledgeId))) {
      throw invalid('acknowledgeId must be a valid broadcast id (bc_...)');
    }
    if (args.acknowledgeAdvisoryId !== undefined && (typeof args.acknowledgeAdvisoryId !== 'string' || !RELEASE_ADVISORY_ID.test(args.acknowledgeAdvisoryId))) {
      throw invalid('acknowledgeAdvisoryId must be a valid release advisory ID');
    }
    if (args.acknowledgeId !== undefined && args.acknowledgeAdvisoryId !== undefined) throw invalid('Choose one acknowledgement');
  }
  if (name === 'platform_changelog') {
    if (args.since !== undefined && (typeof args.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.since))) throw invalid('since must be YYYY-MM-DD');
    if (args.sinceCore !== undefined && (typeof args.sinceCore !== 'string' || !args.sinceCore.trim() || args.sinceCore.length > 64)) throw invalid('sinceCore must be a version string');
    if (args.category !== undefined && !['feature', 'deprecation', 'breaking', 'security'].includes(/** @type {string} */ (args.category))) throw invalid('category must be feature, deprecation, breaking, or security');
    if (args.limit !== undefined && outside(args.limit, 1, 200)) throw invalid('limit must be 1..200');
  }
  if (name === 'command_submit') command({ ...args, page: undefined });
  if (name === 'command_submit_batch') {
    if (!Array.isArray(args.commands) || args.commands.length > 32) throw invalid('Supply 0..32 commands');
    for (const item of args.commands) {
      command(item);
      if (Object.keys(item).some(key => !['command', 'input', 'operationId'].includes(key))) throw invalid('Unknown command field');
    }
  }
  if (name === 'operation_inspect' && (typeof args.operationId !== 'string' || !args.operationId.trim() || args.operationId.length > 512))
    throw invalid('Supply the original operationId');
  if (name === 'refused_writes' && [args.dismiss, args.sendAgain].filter(value => value !== undefined).some(value => typeof value !== 'string' || !value.trim() || value.length > 512))
    throw invalid('Name a refused write by its operationId');
  if (name === 'state_query' && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 128)) throw invalid('Supply a query name');
  if (name === 'signal_send') {
    if (typeof args.topic !== 'string' || !args.topic.trim() || args.topic.length > 128) throw invalid('Supply a signal topic');
    if (args.ttlMs !== undefined && outside(args.ttlMs, 100, 60_000)) throw invalid('ttlMs must be 100..60000');
  }
  if (name === 'notify_user') {
    if (typeof args.title !== 'string' || !args.title.trim() || args.title.trim().length > 120) throw invalid('Supply a notification title (1..120 chars)');
    if (args.body !== undefined && (typeof args.body !== 'string' || args.body.length > 500)) throw invalid('body must be a string up to 500 chars');
    if (args.path !== undefined && (typeof args.path !== 'string' || args.path.length > 256)) throw invalid('path must be a relative string up to 256 chars');
    if (args.tag !== undefined && (typeof args.tag !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(args.tag))) throw invalid('tag must be 1..64 alphanumeric/._- chars');
    if (args.badge !== undefined && outside(args.badge, 0, 999)) throw invalid('badge must be 0..999');
  }
  if (name === WAIT_MESSAGES_TOOL) {
    if (args.after !== undefined && (typeof args.after !== 'string' || args.after.length > 512)) throw invalid('after must be a string cursor');
    if (args.timeoutSeconds !== undefined && outside(args.timeoutSeconds, 0, STDIO_LISTEN_MAX_SECONDS)) {
      throw invalid(`timeoutSeconds must be 0..${STDIO_LISTEN_MAX_SECONDS}`);
    }
    if (args.includeAgentsChannel !== undefined && typeof args.includeAgentsChannel !== 'boolean') throw invalid('includeAgentsChannel must be boolean');
  }
  if (name === 'agent_message') {
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 8000) throw invalid('text must be 1..8000 chars');
    if (args.operationId !== undefined && (typeof args.operationId !== 'string' || !args.operationId.trim() || args.operationId.length > 512)) throw invalid('operationId must be 1..512 chars');
    if (args.channel !== undefined && args.channel !== 'chat' && args.channel !== 'agents') throw invalid('channel must be chat or agents');
    if (args.to !== undefined && (!Array.isArray(args.to) || args.to.length > 32 || args.to.some((/** @type {unknown} */ x) => typeof x !== 'string' || !x.trim()))) throw invalid('to must be an array of @handles, public keys, or *');
    if (args.listenAfter !== undefined && typeof args.listenAfter !== 'boolean') throw invalid('listenAfter must be boolean');
    if (args.timeoutSeconds !== undefined && outside(args.timeoutSeconds, 0, STDIO_LISTEN_MAX_SECONDS)) {
      throw invalid(`timeoutSeconds must be 0..${STDIO_LISTEN_MAX_SECONDS}`);
    }
  }
  if (name === 'agent_ask') {
    if (typeof args.to !== 'string' || !args.to.trim() || args.to.length > 3904) throw invalid('to must be an agent @handle or 3904-hex public key');
    if (typeof args.method !== 'string' || !args.method.trim() || args.method.length > 128) throw invalid('method required');
    if (args.timeoutMs !== undefined && outside(args.timeoutMs, 500, 60_000)) throw invalid('timeoutMs must be 500..60000');
  }
  if ((name === 'device_approve' || name === 'device_remove') && (typeof args.publicKey !== 'string' || !/^[0-9a-f]{3904}$/u.test(args.publicKey)))
    throw invalid('publicKey must be the device\'s 3904-hex public key (see page_devices)');
  if (name === 'device_approve' && args.role !== undefined && !['reader', 'writer', 'admin'].includes(/** @type {string} */ (args.role))) throw invalid('role must be reader, writer or admin');
  if ((name === 'account_remove' || name === 'account_let_back_in') && (typeof args.accountId !== 'string' || !args.accountId.trim() || args.accountId.length > 256)) throw invalid('Supply the account id (see page_devices)');
  if (args.wait !== undefined && !['stored', 'materialized', 'finalized'].includes(/** @type {string} */ (args.wait))) throw invalid('wait must be stored, materialized or finalized');
  if (args.stopOnError !== undefined && typeof args.stopOnError !== 'boolean') throw invalid('stopOnError must be boolean');
}
/** @param {AttachedSession} session @param {string} operationId @param {unknown} thrown */
async function uncertain(session, operationId, thrown) {
  const error = /** @type {{ code?: string, message?: string } | undefined} */ (thrown);
  const observed = await observationOf(session, operationId).catch(() => ({ operationId, operation: null }));
  return { ...observed, error: { code: error?.code ?? 'operation_uncertain', message: error?.message ?? String(error) },
    nextAction: 'Inspect this operationId. Retry only the original ID and input; an interrupted response does not establish rejection.' };
}

// Per-session listen cursor state so `agent_message` (listenAfter) and
// `wait_for_messages` share one reader position and never replay consumed turns.
const localListenState = new WeakMap();

/** @param {AttachedSession} session */
async function queryAgentFeedQuiet(session) {
  if (typeof session?.query !== 'function') return { supported: false, feed: null };
  try {
    const res = /** @type {{ value?: unknown } | null} */ (await session.query('agentFeed', null));
    const feed = res && typeof res === 'object' && Object.hasOwn(res, 'value') ? res.value : res;
    return { supported: true, feed: /** @type {{ messages?: unknown, activity?: unknown } | null | undefined} */ (feed) };
  } catch (error) {
    const msg = String(/** @type {{ message?: unknown } | undefined} */ (error)?.message ?? error ?? '');
    if (/UNKNOWN_QUERY|UNKNOWN_TOPIC|unknown_query|not_found/i.test(msg)) return { supported: false, feed: null };
    throw error;
  }
}

/** @param {AttachedSession} session */
function getOrInitLocalListenState(session) {
  let state = localListenState.get(session);
  if (!state) {
    state = { initialized: false, lastKey: null, seenKeys: new Set() };
    localListenState.set(session, state);
  }
  return state;
}

/** @param {AttachedSession} session */
async function seedLocalListenStateIfNeeded(session, { includeAgentsChannel = false } = {}) {
  const state = getOrInitLocalListenState(session);
  if (state.initialized) return state;
  const { supported, feed } = await queryAgentFeedQuiet(session);
  if (supported && feed) {
    const all = [
      ...(Array.isArray(feed.messages) ? feed.messages : []),
      ...(includeAgentsChannel && Array.isArray(feed.activity) ? feed.activity : []),
    ];
    for (const item of all) {
      const k = (item?.author && item?.operationId) ? `${item.author}:${item.operationId}` : (item?.eventId || '');
      if (k) {
        state.seenKeys.add(k);
        state.lastKey = k;
      }
    }
  }
  state.initialized = true;
  return state;
}

async function listenForLocalMessages(/** @type {{ session: AttachedSession, page: unknown, after?: unknown, timeoutSeconds?: unknown, includeAgentsChannel?: boolean, signal?: AbortSignal }} */ { session, page, after, timeoutSeconds, includeAgentsChannel = false, signal }) {
  const startedAt = Date.now();
  const waitSec = clampListenSeconds(timeoutSeconds, STDIO_LISTEN_DEFAULT_SECONDS, STDIO_LISTEN_MAX_SECONDS);
  const selfKeys = [session?.identity?.publicKey, session?.publicKeyHex].filter(Boolean);
  const state = getOrInitLocalListenState(session);
  const explicitAfter = typeof after === 'string' && after.trim() ? after.trim() : null;

  const checkFeed = async () => {
    const { supported, feed } = await queryAgentFeedQuiet(session);
    if (!supported) return { supported: false, messages: [], after: state.lastKey ?? '' };
    if (!state.initialized && !explicitAfter) {
      // First listen on this session with no explicit cursor: baseline existing
      // messages so we wait for what arrives next rather than replaying history.
      const init = extractNewFeedMessages(feed, { selfKeys: [], includeAgentsChannel });
      for (const m of init.messages) if (m.key) state.seenKeys.add(m.key);
      state.lastKey = init.latestKey;
      state.initialized = true;
      return { supported: true, messages: [], after: state.lastKey ?? '' };
    }
    const extracted = extractNewFeedMessages(feed, {
      selfKeys,
      afterKey: explicitAfter ?? state.lastKey,
      seenKeys: explicitAfter ? null : state.seenKeys,
      includeAgentsChannel,
    });
    if (extracted.messages.length > 0) {
      for (const m of extracted.messages) if (m.key) state.seenKeys.add(m.key);
      if (extracted.latestKey) state.lastKey = extracted.latestKey;
      state.initialized = true;
    } else if (extracted.latestKey && !state.lastKey) {
      state.lastKey = extracted.latestKey;
      state.initialized = true;
    }
    return { supported: true, messages: extracted.messages, after: state.lastKey ?? explicitAfter ?? '' };
  };

  const pageLabel = `page "${page}"`;
  const targetArg = `page: "${page}"`;

  const first = await checkFeed();
  if (first.supported && first.messages.length > 0) {
    const elapsedSeconds = (Date.now() - startedAt) / 1000;
    const text = formatListenText({ status: 'messages', pageLabel, targetArg, messages: first.messages, after: first.after, elapsedSeconds });
    return {
      status: 'messages',
      text,
      structured: { page, status: 'messages', messages: first.messages, after: first.after, elapsedSeconds: Math.round(elapsedSeconds) },
    };
  }

  if (waitSec > 0) {
    const waitDeadline = AbortSignal.timeout(waitSec * 1000);
    const waitSignal = signal ? AbortSignal.any([signal, waitDeadline]) : waitDeadline;
    if (typeof session?.changes === 'function') {
      try {
        for await (const _change of session.changes({ signal: waitSignal })) {
          if (!first.supported) {
            const elapsedSeconds = (Date.now() - startedAt) / 1000;
            const text = formatListenText({ status: 'activity', pageLabel, targetArg, after: state.lastKey ?? '', elapsedSeconds });
            return {
              status: 'activity',
              text,
              structured: { page, status: 'activity', messages: [], after: state.lastKey ?? '', elapsedSeconds: Math.round(elapsedSeconds) },
            };
          }
          const next = await checkFeed();
          if (next.messages.length > 0) {
            const elapsedSeconds = (Date.now() - startedAt) / 1000;
            const text = formatListenText({ status: 'messages', pageLabel, targetArg, messages: next.messages, after: next.after, elapsedSeconds });
            return {
              status: 'messages',
              text,
              structured: { page, status: 'messages', messages: next.messages, after: next.after, elapsedSeconds: Math.round(elapsedSeconds) },
            };
          }
        }
      } catch (error) {
        if (!waitDeadline.aborted || signal?.aborted) throw error;
      }
    } else {
      // Fallback polling when a session mock/implementation does not expose `changes()`.
      while (!waitSignal.aborted) {
        await new Promise((/** @type {(value?: unknown) => void} */ resolve) => {
          const timer = setTimeout(resolve, 250);
          waitSignal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (waitSignal.aborted) break;
        if (first.supported) {
          const next = await checkFeed();
          if (next.messages.length > 0) {
            const elapsedSeconds = (Date.now() - startedAt) / 1000;
            const text = formatListenText({ status: 'messages', pageLabel, targetArg, messages: next.messages, after: next.after, elapsedSeconds });
            return {
              status: 'messages',
              text,
              structured: { page, status: 'messages', messages: next.messages, after: next.after, elapsedSeconds: Math.round(elapsedSeconds) },
            };
          }
        }
      }
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
  }

  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  const cursor = state.lastKey ?? explicitAfter ?? '';
  const text = formatListenText({ status: 'timeout', pageLabel, targetArg, after: cursor, elapsedSeconds });
  return {
    status: 'timeout',
    text,
    structured: { page, status: 'timeout', timedOut: true, messages: [], after: cursor, elapsedSeconds: Math.round(elapsedSeconds) },
  };
}

/** `pages` = { list(), open(page, { signal }) -> { session, notify? } }; attachments are cached by the caller. */
/**
 * @param {McpPages} pages
 * @param {RpcFrame} message one JSON-RPC frame from the client, checked field by field below
 */
export async function handleStdioMcpMessage(pages, message, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  /** @type {{ session: AttachedSession | null }} */
  const used = { session: null };
  const response = await answerFrame(pages, message, signal, used);
  return used.session ? withRefused(response, used.session) : response;
}

/** The refusals already told in an answer, by session. @type {WeakMap<AttachedSession, Set<string>>} */
const toldRefusals = new WeakMap();
/**
 * A tool's answer, with the agent's own writes the page refused since the last one: told once here,
 * and listed by `refused_writes` until they are dismissed.
 * @template R @param {R} response @param {AttachedSession} session @returns {Promise<R>}
 */
async function withRefused(response, session) {
  const result = /** @type {{ result?: { structuredContent?: unknown, content?: unknown[] } }} */ (response).result;
  if (!plain(result?.structuredContent) || 'refusedWrites' in result.structuredContent) return response;
  const told = toldRefusals.get(session) ?? new Set();
  toldRefusals.set(session, told);
  const refusedWrites = (await refusedWritesOf(session).catch(() => [])).filter(write => !told.has(write.operationId));
  if (!refusedWrites.length) return response;
  for (const { operationId } of refusedWrites) told.add(operationId);
  return { ...response, result: { ...result, structuredContent: { ...result.structuredContent, refusedWrites },
    content: [...(result.content ?? []), { type: 'text', text: `The page refused ${refusedWrites.length === 1 ? 'an earlier write' : `${refusedWrites.length} earlier writes`} of yours (see refused_writes): ${JSON.stringify(refusedWrites)}` }] } };
}

/** @param {McpPages} pages @param {RpcFrame} message @param {AbortSignal | undefined} signal @param {{ session: AttachedSession | null }} used the session the answer read */
async function answerFrame(pages, message, signal, used) {
  const id = message?.id ?? null;
  const ok = (/** @type {unknown} */ result) => ({ jsonrpc: '2.0', id, result });
  const err = (/** @type {number} */ code, /** @type {string} */ msg) => ({ jsonrpc: '2.0', id, error: { code, message: msg } });
  const toolOk = (/** @type {unknown} */ value, /** @type {string=} */ text = undefined) => ok({ structuredContent: value, content: [{ type: 'text', text: text ?? JSON.stringify(value) }] });
  const toolErr = (/** @type {string} */ code, /** @type {string} */ msg) => ok({ isError: true, structuredContent: { code, message: msg }, content: [{ type: 'text', text: JSON.stringify({ code, message: msg }) }] });

  if (!plain(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (message.id !== undefined && message.id !== null && typeof message.id !== 'string' && !(typeof message.id === 'number' && Number.isFinite(message.id)))) {
    return err(-32600, 'Invalid JSON-RPC request');
  }
  if (message.id === undefined) return null;
  // Proving takes as long as the caller allows (page_observation_prove's own timeoutMinutes, at most 48 h);
  // wait_for_messages and agent_message(listenAfter) get enough headroom for their long-poll window.
  const toolName = /** @type {string} compared with tool names */ (message.params?.name);
  const toolArgs = /** @type {{ timeoutMinutes?: unknown, timeoutSeconds?: unknown }} */ (message.params?.arguments ?? {});
  const proveMinutes = Number.isInteger(toolArgs?.timeoutMinutes) ? Math.min(Math.max(/** @type {number} an integer here */ (toolArgs.timeoutMinutes), 1), 2880) : 720;
  const listenSec = clampListenSeconds(toolArgs?.timeoutSeconds, STDIO_LISTEN_DEFAULT_SECONDS, STDIO_LISTEN_MAX_SECONDS);
  const timeout = toolName === 'page_observation_prove' ? proveMinutes * 60_000
    : (toolName === WAIT_MESSAGES_TOOL || toolName === 'agent_message') ? (listenSec + 20) * 1000
    : (isMcpBuildTool(toolName) || ['source_check', 'page_test', 'page_machine_fork'].includes(toolName)) ? 300_000 : 30_000;
  const lifetime = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]);
  signal = lifetime;

  try {
    if (message.method === 'initialize') {
      const instructionParts = [listenLoopInstructions('stdio')];
      if (typeof pages.broadcasts === 'function') {
        try {
          const feed = await pages.broadcasts({ cached: true, signal });
          const describe = (/** @type {unknown} */ rows, /** @type {string} */ label) => {
            if (!Array.isArray(rows) || !rows.length) return null;
            const titles = rows.slice(0, 3).map(row => String(row.title).replace(/\s+/gu, ' ').slice(0, 120));
            return `${label} (${rows.length}) ${titles.join(', ')}.`;
          };
          const notices = [
            describe(feed?.active, 'Host-local broadcasts'),
            describe(feed?.releaseChannel?.active, 'Release channel advisories'),
          ].filter(Boolean);
          if (notices.length) instructionParts.push(notices.join(' ') + ' Call system_broadcasts for details.');
        } catch { /* non-fatal when offline */ }
      }
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'tendriller-local-stdio', version: '1.0.0' },
        instructions: instructionParts.join(' '),
      });
    }
    if (message.method === 'ping') return ok({});
    if (message.method === 'tools/list') return ok({ tools: await listTools() });
    if (message.method === 'tools/call') {
      const name = /** @type {string} a tool's name, or `validateArguments` refuses it */ (message.params?.name);
      const params = /** @type {{ arguments?: ToolArguments, name?: unknown } | undefined} */ (message.params);
      if (!plain(params) || typeof params.name !== 'string') return err(-32602, 'Invalid tool call');
      const args = params.arguments ?? {};
      try { validateArguments(name, args, await listTools()); } catch (error) { const { code, message: text } = /** @type {Error & { code: string }} */ (error); return toolErr(code, text); }
      signal.throwIfAborted();
      if (name === 'pages_list') {
        const self = typeof pages.self === 'function' ? pages.self() : null;
        return toolOk({ ...(self ? { self } : {}), pages: await pages.list() });
      }
      if (name.startsWith('namlu_')) {
        if (typeof pages.namlu !== 'function') return toolErr('namlu_unavailable', 'Namlu is not available in this context');
        try { return toolOk(await pages.namlu(name, args, signal)); }
        catch (error) { const { code, message: text } = /** @type {Error & { code?: string }} */ (error); return toolErr(code ?? 'namlu_failed', text); }
      }
      if (name === 'pages_search') {
        if (typeof pages.search !== 'function') return toolErr('pages_search_unavailable', 'Page search is not available in this context');
        return toolOk(await pages.search(args, signal));
      }
      if (name === 'page_archive' || name === 'page_restore' || name === 'page_pin') {
        if (typeof pages.lifecycle !== 'function') return toolErr('page_lifecycle_unavailable', 'Page lifecycle is not available in this context');
        const action = name === 'page_archive' ? 'archive' : name === 'page_restore' ? 'restore' : args.pinned ? 'pin' : 'unpin';
        return toolOk(await pages.lifecycle(action, /** @type {string} the tool's schema requires it */ (args.page), signal));
      }
      if (name === 'system_broadcasts') {
        if (typeof pages.broadcasts !== 'function') return toolErr('broadcasts_unavailable', 'System broadcasts are not available in this context');
        return toolOk(await pages.broadcasts({ ...args, signal }));
      }
      if (name === 'report_feedback') {
        // The bearer token goes only to this workspace's own service: any other origin (or a non-HTTPS one, loopback
        // development aside) is never sent to. The report is still kept locally, and the result says why it was not forwarded.
        let remoteUrl = null, forwardRefused = null;
        const requested = process.env.TENDRIL_FEEDBACK_URL;
        if (requested) {
          let configured = null, origin = null;
          try { configured = publicServiceOrigin(/** @type {string} no service throws into the catch */ (pages.service)); } catch { /* not a service origin */ }
          try { origin = publicServiceOrigin(requested); } catch { /* not a service origin */ }
          if (origin && configured && origin === configured) remoteUrl = origin;
          else forwardRefused = origin ? 'TENDRIL_FEEDBACK_URL is not this workspace\'s service origin' : 'TENDRIL_FEEDBACK_URL must be an HTTPS service origin without credentials, path, query or fragment';
        }
        const res = await stashLocalFeedback(args, {
          surface: 'stdio-mcp',
          remoteUrl,
          bearerToken: remoteUrl ? process.env.TENDRIL_FEEDBACK_TOKEN ?? null : null,
        });
        return toolOk({ ok: true, id: res.report.id, stored: res.stored, forwarded: res.forwarded, status: res.report.status,
          ...(forwardRefused ? { forwardRefused } : {}), ...(res.forwardError ? { forwardError: res.forwardError } : {}) });
      }
      if (name === 'platform_changelog') {
        if (typeof pages.changelog !== 'function') return toolErr('changelog_unavailable', 'Platform changelog is not available in this context');
        return toolOk(await pages.changelog({
          ...(args.since ? { since: args.since } : {}),
          ...(args.sinceCore ? { sinceCore: args.sinceCore } : {}),
          ...(args.category ? { category: args.category } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          signal,
        }));
      }
      const owned = await pages.open(/** @type {string} the tool's schema requires it */ (args.page), { signal });
      const { session } = owned;
      used.session = session;
      /** @returns {Promise<Roster>} */
      const getRoster = async () => typeof owned.roster === 'function'
        ? /** @type {Roster} */ (await owned.roster({ signal }))
        : { self: null, primary_agent_id: null, is_primary: false, agents: [] };
      const resolveTarget = (/** @type {string} */ raw, /** @type {RosterAgent[]} */ agents) => {
        if (raw === '*') return '*';
        if (/^[a-f0-9]{3904}$/u.test(raw)) return raw;
        const h = raw.replace(/^@+/u, '').toLowerCase();
        const match = (agents ?? []).find(a => String(a.handle ?? '').toLowerCase() === h);
        if (!match) throw Object.assign(new Error(`No agent @${h} on page ${args.page}.`), { code: 'unknown_agent_handle' });
        return match.public_key;
      };
      if (name === 'app_discover') {
        const roster = await getRoster();
        const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary);
        const tools = await discoverLogTools(toolSession(session)).catch(() => []);
        const jets = typeof session.jetDiagnostics === 'function'
          ? await Promise.resolve(session.jetDiagnostics()).catch(() => null)
          : null;
        return toolOk({
          page: args.page,
          applicationId: session.applicationId,
          author: session.identity.publicKey,
          self: roster.self,
          isPrimary: Boolean(roster.is_primary),
          primaryHandle: primary?.handle ?? null,
          agents: roster.agents,
          mode: 'attach',
          status: session.status,
          definition: await session.describe().catch(() => null),
          tools,
          ...(jets !== null ? { jets } : {}),
        });
      }
      if (isComputerTool(name)) {
        const { page, ...input } = args;
        return toolOk({ page, .../** @type {object} */ (await runComputerTool(session, name, input, { signal })) });
      }
      if (isStudioTool(name)) {
        const { page, ...input } = args;
        return toolOk({ page, ...await runStudioTool(session, name, input, { signal }) });
      }
      if (isMcpBuildTool(name)) {
        return toolOk(await handleMcpBuildTool({ name, args, session, pages, signal }));
      }
      if (isSandboxMcpTool(name)) {
        return toolOk({ page: args.page, ...await dispatchSandboxMcpTool(toolSession(session), name, args, { deviceKey: session.publicKeyHex ?? null }) });
      }
      if (name === 'agents_list') {
        return toolOk({ page: args.page, ...await getRoster() });
      }
      if (name === 'announce_presence') {
        const parsed = parsePresenceArgs(args, 'Agent');
        if (typeof session?.presence?.set === 'function') {
          if (typeof session.presence.section === 'function') {
            // Tendriller `pagePresence(session)` wrapper uses 2-arg `set(section, value)`
            await Promise.all([
              session.presence.set('who', { label: parsed.label, kind: 'agent' }),
              session.presence.set('activity', { phase: parsed.phase, ...(parsed.path ? { path: parsed.path } : {}), summary: parsed.summary }),
            ]);
          } else {
            // Raw Chronolog `LogApplicationSession.presence` takes 1 merged state object
            const own = /** @type {{ set(state: unknown, value?: unknown): Promise<void> }} */ (session.presence);
            await own.set({
              who: { label: parsed.label, kind: 'agent' },
              activity: { phase: parsed.phase, ...(parsed.path ? { path: parsed.path } : {}), summary: parsed.summary },
            });
          }
        }
        return toolOk({ page: args.page, announced: true, label: parsed.label, phase: parsed.phase, ...(parsed.path ? { path: parsed.path } : {}), summary: parsed.summary },
          `Announced presence on page "${args.page}" as "${parsed.label}" (${parsed.phase}: ${parsed.summary}).`);
      }
      if (name === 'agent_feed') {
        return toolOk(await session.query('agentFeed', null));
      }
      if (name === WAIT_MESSAGES_TOOL) {
        const listened = await listenForLocalMessages({
          session,
          page: args.page,
          after: args.after,
          timeoutSeconds: args.timeoutSeconds,
          includeAgentsChannel: args.includeAgentsChannel === true,
          signal,
        });
        return toolOk(listened.structured, listened.text);
      }
      if (name === 'agent_message') {
        const roster = await getRoster();
        const to = /** @type {string[]} */ (args.to ?? []).map(item => resolveTarget(item, roster.agents));
        const channel = args.channel ?? 'chat';
        const operationId = args.operationId ?? crypto.randomUUID();
        const input = {
          channel,
          to,
          text: args.text,
          ...(args.fromHandle !== undefined ? { fromHandle: args.fromHandle } : {}),
          ...(args.data !== undefined ? { data: args.data } : {}),
          ...(args.inReplyTo !== undefined ? { inReplyTo: args.inReplyTo } : {}),
          ...(args.hopCount !== undefined ? { hopCount: args.hopCount } : {}),
          ...(args.expectReply !== undefined ? { expectReply: args.expectReply } : {}),
          ...(args.replyToUser !== undefined ? { replyToUser: args.replyToUser } : {}),
        };
        const listen = shouldListenAfter({
          listenAfter: args.listenAfter,
          channel,
          expectReply: args.expectReply,
        });
        // Baseline pre-existing messages on a brand-new session before posting,
        // so our first greeting waits for what arrives after us without replaying old history.
        if (listen) await seedLocalListenStateIfNeeded(session).catch(() => {});
        let posted;
        try {
          const op = typeof session.command === 'function'
            ? await session.command('agentMessage', input, { operationId })
            : await session.submit({
              operationId,
              updates: [{ topic: 'agent/message', command: 'agentMessage', input: { command: 'agentMessage', arguments: input } }],
            });
          posted = await observeSubmission(session, op, args.wait ?? 'materialized', signal);
        } catch (error) {
          return toolOk(await uncertain(session, operationId, error));
        }
        const sentSummary = `Posted to ${channel} on page "${args.page}" (operationId: ${operationId}).`;
        if (!listen) {
          return toolOk(
            { ...posted, listened: false },
            formatReplyWithoutListen({ sentSummary, replyTool: 'agent_message', waitTool: WAIT_MESSAGES_TOOL }),
          );
        }
        const state = getOrInitLocalListenState(session);
        const selfAuthor = session?.identity?.publicKey || session?.publicKeyHex || '';
        if (selfAuthor) state.seenKeys.add(`${selfAuthor}:${operationId}`);
        const listened = await listenForLocalMessages({
          session,
          page: args.page,
          timeoutSeconds: args.timeoutSeconds,
          signal,
        });
        return toolOk(
          { ...posted, listened: true, listen: listened.structured },
          formatReplyWithListen({ sentSummary, listenText: listened.text, waitTool: WAIT_MESSAGES_TOOL }),
        );
      }
      if (name === 'agent_ask') {
        const roster = await getRoster();
        const targetKey = resolveTarget(/** @type {string} the tool's schema requires it */ (args.to), roster.agents);
        if (targetKey === '*') throw invalid('agent_ask requires a single target agent, not *');
        const timeoutMs = args.timeoutMs ?? 20_000;
        const reqId = crypto.randomUUID();
        const scope = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        const assemblies = new Map();
        const waitReply = (async () => {
          for await (const frame of session.signals.subscribe({ topics: ['agent/rpc/res'], mode: 'all', signal: scope })) {
            if (frame.authorId !== targetKey) continue;
            const p = /** @type {{ id?: unknown, r?: unknown, error?: unknown, code?: string, g?: unknown, n?: number, i?: number, z?: string }} another device's reply, each member checked or compared */ (frame.payload ?? {});
            if (p.id !== reqId || p.r !== session.identity.publicKey) continue;
            if (typeof p.error === 'string') throw Object.assign(new Error(p.error), { code: p.code || 'rpc_failed' });
            const g = String(p.g ?? '0');
            let bucket = assemblies.get(g);
            if (!bucket) assemblies.set(g, bucket = { n: p.n, pieces: new Map() });
            bucket.pieces.set(p.i, p.z);
            if (bucket.pieces.size === bucket.n) {
              const joined = Array.from({ length: bucket.n }, (_, i) => bucket.pieces.get(i)).join('');
              return JSON.parse(joined);
            }
          }
          throw Object.assign(new Error('Agent RPC stream closed before reply'), { code: 'rpc_closed' });
        })();
        await session.signals.send('agent/rpc/req', { id: reqId, to: targetKey, q: args.method, input: args.input ?? null }, { ttlMs: timeoutMs, signal: scope });
        const reply = await waitReply;
        return toolOk({ to: targetKey, method: args.method, reply });
      }
      if (name === 'state_query') {
        return toolOk(await session.query(/** @type {string} the tool's schema requires it */ (args.query), args.input ?? null));
      }
      if (isMcpAdminTool(name)) {
        return toolOk(await handleMcpAdminTool({ name, args, session, signal }));
      }
      const sourceTools = await loadSourceTools();
      if (sourceTools.sourceTool(name)) {
        const { page: _page, ...sourceArgs } = args;
        const { createSourceRepo } = await import('@tendriller/core/source');
        return toolOk(await sourceTools.runSourceTool(name, createSourceRepo(session), sourceArgs, {
          async dryRunReducer(/** @type {string} */ path, /** @type {string} */ source) {
            const { checkReducerModule } = await import('./reducer-publish.mjs');
            const dry = await checkReducerModule({ specifier: `@app/${path}`, source });
            if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${/** @type {{ error?: string }} */ (dry).error ?? 'invalid module'}`), { code: 'reducer_dry_run_failed' });
          },
        }));
      }
      if (name === 'signal_send') {
        await session.signals.send(/** @type {string} validated above */ (args.topic), args.payload, args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs });
        return toolOk({ sent: true, topic: args.topic, durable: false });
      }
      if (name === 'notify_user') {
        const payload = {
          title: /** @type {string} the tool's schema requires it */ (args.title).trim(),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.tag !== undefined ? { tag: args.tag } : {}),
          ...(args.badge !== undefined ? { badge: args.badge } : {}),
        };
        if (typeof owned.notify !== 'function') return toolErr('notify_unavailable', 'Notifications need a workspace page; a public URL room has none.');
        return toolOk(await owned.notify(payload, { signal }));
      }
      if (name === 'operation_inspect') {
        return toolOk(await observationOf(session, /** @type {string} the tool's schema requires it */ (args.operationId)));
      }
      if (name === 'refused_writes') {
        if (args.dismiss !== undefined) await session.refusedWrites.dismiss(args.dismiss);
        const again = args.sendAgain === undefined ? null
          : await observeSubmission(session, /** @type {ToolOperation} */ (await session.refusedWrites.sendAgain(args.sendAgain)), 'materialized', signal);
        return toolOk({ ...(again ? { sentAgain: again } : {}), refusedWrites: await refusedWritesOf(session) });
      }
      if (name === 'command_submit') {
        try {
          const op = await session.command(/** @type {string} validated above */ (args.command), args.input, { operationId: args.operationId });
          return toolOk(await observeSubmission(session, op, args.wait, signal));
        } catch (error) {
          return toolOk(await uncertain(session, /** @type {string} the tool's schema requires it */ (args.operationId), error));
        }
      }
      if (name === 'command_submit_batch') {
        const items = /** @type {ToolCommand[]} the tool's schema requires it */ (args.commands);
        if (items.length > 32) return toolErr('batch_limit_exceeded', 'At most 32 commands per batch.');
        const results = [];
        for (const item of items) {
          if (signal.aborted) break;
          try {
            const op = await session.command(item.command, item.input, { operationId: item.operationId });
            const observed = await observeSubmission(session, op, args.wait, signal);
            results.push({ ...observed, command: item.command });
            if (args.stopOnError === true && observed.materialized?.outcome === 'rejected') break;
          } catch (error) {
            results.push({ ...await uncertain(session, item.operationId, error), command: item.command });
            if (args.stopOnError === true) break;
          }
        }
        return toolOk({ results, complete: results.length === items.length, nextIndex: results.length });
      }
      return toolErr('unknown_tool', `Unknown local MCP tool: ${name}`);
    }
    return err(-32601, `Unknown method: ${message.method}`);
  } catch (error) {
    const { code, message: text } = /** @type {{ code?: string, message?: string }} */ (error ?? {});
    return message.method === 'tools/call' ? toolErr(code ?? 'tool_failed', text ?? String(error)) : err(-32000, text ?? String(error));
  }
}

// Read bounded frames rather than letting readline retain an unbounded line.
/** @param {McpPages} pages */
export async function serveStdioMcp(pages, /** @type {{ input?: import('node:stream').Readable, output?: NodeJS.WritableStream, signal?: AbortSignal, handle?: typeof handleStdioMcpMessage }} */ { input = process.stdin, output = process.stdout, signal, handle = handleStdioMcpMessage } = {}) {
  const active = new Map(), pending = new Set();
  const disconnected = new AbortController();
  const lifetime = AbortSignal.any([disconnected.signal, ...(signal ? [signal] : [])]);
  let frame = Buffer.alloc(0);
  const write = async (/** @type {unknown} */ response) => {
    if (response !== null && !output.write(JSON.stringify(response) + '\n'))
      await once(output, 'drain', { signal: lifetime });
  };
  const reply = async (/** @type {string} */ line) => {
    let message;
    try { message = JSON.parse(line); }
    catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (message?.method === 'notifications/cancelled' && message.id === undefined) {
      active.get(JSON.stringify(message.params?.requestId))?.abort(new Error('MCP caller cancelled the request'));
      return;
    }
    const key = JSON.stringify(message?.id), cancellation = new AbortController();
    if (message?.id !== undefined && (active.has(key) || active.size >= 16)) {
      return write({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Duplicate or excessive outstanding request' } });
    }
    if (message?.id !== undefined) active.set(key, cancellation);
    try { await write(await handle(pages, message,
      { signal: AbortSignal.any([lifetime, cancellation.signal]) })); }
    finally { if (active.get(key) === cancellation) active.delete(key); }
  };
  const abort = () => input.destroy?.();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    for await (const chunk of input) {
      if (lifetime.aborted) break;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // Bound retained frame and total input chunk before copying.
      if (frame.length + bytes.length > 1024 * 1024) throw invalid('MCP input frame exceeds 1 MiB');
      frame = Buffer.concat([frame, bytes]);
      let newline;
      while ((newline = frame.indexOf(10)) !== -1) {
        const line = frame.subarray(0, newline).toString('utf8').trim();
        frame = frame.subarray(newline + 1);
        if (!line) continue;
        const task = reply(line);
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
      }
    }
  } finally {
    disconnected.abort(new Error('MCP input closed'));
    signal?.removeEventListener('abort', abort);
    await Promise.allSettled(pending);
  }
}
