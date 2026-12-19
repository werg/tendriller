import { RELEASE_ADVISORY_ID } from './release-channels.mjs';
// Local stdio MCP server for coding agents. JSON-RPC 2.0 over newline-delimited
// stdin/stdout, serving every workspace page; each tool names its `page`.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { buildTools, runBuildTool } from './sandbox-build.mjs';
import { computerTools, isComputerTool, runComputerTool } from './computer-tools.mjs';
import { studioTools, isStudioTool, runStudioTool } from './studio-tools.mjs';
import { desktopDrawExcalidraw, desktopNotebookRun, desktopOpenApp, desktopSnapshot, discoverLogTools, execOsSandbox, forkAndTestSandbox, invokeLogTool, notebookSandboxOp, pageEnvApply, pageFsOp, pagePackageInstall } from '@tendriller/core/tool-discovery';
import { FEEDBACK_TOOL_SCHEMA } from '@tendriller/core/feedback';
import { stashLocalFeedback } from './feedback.mjs';

const PROTOCOL_VERSION = '2025-11-25';

const PAGE = { type: 'string', minLength: 1, maxLength: 64, description: 'Workspace page slug or page id (see pages_list).' };
const unifiedBuildTools = buildTools.map(tool => tool.name !== 'page_build' ? tool : {
  name: 'page_build',
  description: 'Build, lint, or AST-inspect a Tendriller page either from a public Git source commit (ref/engine for page_preview) or directly on-sandbox inside an os/<name> Wasm OS reducer via /pkg/tendril-build (Oxc Wasm). Defaults to preview: true; never publishes.',
  inputSchema: {
    type: 'object',
    properties: {
      ...tool.inputSchema.properties,
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
      pageDir: { type: 'string', minLength: 1, maxLength: 256 },
      outDir: { type: 'string', minLength: 1, maxLength: 256 },
      importmapPath: { type: 'string', maxLength: 256 },
      minify: { type: 'boolean' },
      lint: { type: 'boolean' },
      lintOnly: { type: 'boolean' },
      astPath: { type: 'string', minLength: 1, maxLength: 256 },
      preview: { type: 'boolean' },
      sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
    },
    additionalProperties: false,
  },
});
const TOOL_SPECS = [
  ...unifiedBuildTools,
  ...computerTools,
  ...studioTools,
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
    description: 'Unified Chronolog POSIX filesystem & code-intelligence tool: read, write, optimistic edit, list, rm, AST symbols, or zero-commit ripgrep search across /mnt (shared drive), /src (live Git source repo), /db (schema.sql, tables/*.jsonl|csv, writable /db/exec), /www (served bundle), /proc, and /sys/topics/*.',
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
        wait: { type: 'string', enum: ['stored', 'materialized', 'retained', 'finalized'], default: 'stored' },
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
        wait: { type: 'string', enum: ['stored', 'materialized', 'retained', 'finalized'], default: 'stored' },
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
    name: 'agent_message',
    description: 'Post a durable multi-agent message on this page (chat or agents backchannel), resolving @handles to public keys.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
        to: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 3904 }, maxItems: 32 },
        text: { type: 'string', minLength: 1, maxLength: 8000 },
        data: {},
        operationId: { type: 'string', minLength: 1, maxLength: 512 },
        inReplyTo: {
          type: 'object',
          properties: { author: { type: 'string', minLength: 3904, maxLength: 3904 }, operationId: { type: 'string', minLength: 1, maxLength: 512 } },
          required: ['author', 'operationId'],
          additionalProperties: false,
        },
        hopCount: { type: 'integer', minimum: 0, maximum: 16 },
        expectReply: { type: 'boolean', default: true },
        replyToUser: { type: 'boolean', default: false },
        wait: { type: 'string', enum: ['stored', 'materialized', 'retained', 'finalized'], default: 'materialized' },
      },
      required: ['text', 'operationId'],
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
    description: 'Moderate guests (administrator only). `ban`: a guest key (hex) or an account (`account:<id>`) stops writing as a guest and joining (`lift: true` lifts it). `withdraw`: fact ids that never happened: every device folds the page again without them, the administrator\'s device publishes a checkpoint without them, and the service deletes their content. `withdrawBy`: a key (hex) or `account:<id>`: withdraw every settled fact of that author. Without input, lists the bans.',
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
    description: 'Remove one device or agent (or deny a pending one) and rotate the page key. Administrator only.',
    inputSchema: { type: 'object', properties: { publicKey: { type: 'string', pattern: '^[0-9a-f]{3904}$' } }, required: ['publicKey'], additionalProperties: false },
  },
  {
    name: 'account_remove',
    description: 'Remove every device of one account (its role ends; a new device of it is no longer admitted automatically) and rotate the page key. Administrator only.',
    inputSchema: { type: 'object', properties: { accountId: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['accountId'], additionalProperties: false },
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
    name: 'seals_inspect',
    description: 'The actions sealed on this page\'s log and the program (content hash) each topic is bound to.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];
// Every page-scoped tool takes `page`; the agent program attaches to that page only.
const GLOBAL_TOOLS = new Set([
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
  properties: { page: PAGE, ...tool.inputSchema.properties }, required: ['page', ...(tool.inputSchema.required ?? [])] } });

async function observationOf(session, operationId) {
  const operation = await session.operations.get(operationId);
  return { operationId, operation: operation ? await operation.inspect() : null };
}
async function observeSubmission(operation, wait, signal) {
  if (wait !== undefined && wait !== 'stored') await operation[wait]({ signal });
  return { operationId: operation.operationId, ...await operation.inspect() };
}

const invalid = message => Object.assign(new Error(message), { code: 'invalid_arguments' });

/**
 * Run Chronolog's owner-run prover on a page-program export's witnesses (its decrypted signed
 * facts) in a private temporary directory, and return the bundle (JSON text). The prover's output
 * goes to stderr: stdout is this server's protocol channel.
 */
/**
 * RISC Zero's prover server (`r0vm`, pinned by Chronolog's tools/install-proof-toolchain.sh), which
 * the page provers start: RISC0_SERVER_PATH, else `r0vm` on PATH, else cargo's bin folder.
 */
export function findR0vm(env = process.env, home = homedir()) {
  if (env.RISC0_SERVER_PATH) return existsSync(env.RISC0_SERVER_PATH) ? env.RISC0_SERVER_PATH : null;
  const candidates = [...String(env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, 'r0vm')), join(env.CARGO_HOME ?? join(home, '.cargo'), 'bin', 'r0vm')];
  return candidates.find(path => existsSync(path)) ?? null;
}

async function provePageExport(session, args) {
  const prover = args.prover ?? process.env.CHRONOLOG_PAGE_PROVER;
  if (!prover) throw invalid('Proving runs Chronolog\'s tools/prove-page-observation.mjs: pass `prover` (its path in a Chronolog checkout with built proof artifacts) or set CHRONOLOG_PAGE_PROVER, or pass a `bundle` proven elsewhere.');
  const r0vm = findR0vm();
  if (!r0vm) throw Object.assign(new Error('Proving needs RISC Zero\'s r0vm (3.1.0): install it with Chronolog\'s tools/install-proof-toolchain.sh, then set RISC0_SERVER_PATH or put r0vm on PATH.'), { code: 'page_prover_unavailable' });
  const witnesses = await session.extensions.call('observations.witnesses', [args.name]);
  const dir = await mkdtemp(join(tmpdir(), 'tendril-prove-'));
  try {
    const input = join(dir, 'witnesses.json'), output = join(dir, 'bundle.json');
    await writeFile(input, JSON.stringify(witnesses), { mode: 0o600 });
    const child = spawn(process.execPath, [prover, input, output, join(dir, 'work')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, RISC0_SERVER_PATH: r0vm } });
    let tail = '';
    const keep = chunk => { process.stderr.write(chunk); tail = (tail + chunk).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGTERM'), (args.timeoutMinutes ?? 720) * 60_000);
    const [code] = await once(child, 'close').finally(() => clearTimeout(timer));
    // The prover's own error (its first `Error:` line), not only the stack under it
    const lines = tail.trim().split('\n'), cause = lines.find(line => /^\s*Error\b/u.test(line));
    if (code !== 0) throw Object.assign(new Error(`The prover failed (exit ${code}): ${[cause, ...lines.slice(-2)].filter(Boolean).join(' ')}`), { code: 'page_proof_failed' });
    return await readFile(output, 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validateArguments(name, args, tools) {
  const spec = tools.find(tool => tool.name === name)?.inputSchema;
  if (!spec) throw Object.assign(new Error(`Unknown local MCP tool: ${name}`), { code: 'unknown_tool' });
  if (!plain(args) || Object.keys(args).some(key => !Object.hasOwn(spec.properties, key)) ||
      (spec.required ?? []).some(key => !Object.hasOwn(args, key))) throw invalid('Invalid tool arguments');
  const command = item => {
    if (!plain(item) || typeof item.command !== 'string' || !item.command.trim() || item.command.length > 128 ||
        typeof item.operationId !== 'string' || !item.operationId.trim() || item.operationId.length > 512 ||
        /[\u0000-\u001f\u007f]/u.test(item.operationId) || !Object.hasOwn(item, 'input'))
      throw invalid('Every command needs a name, input and stable operationId');
  };
  if (!GLOBAL_TOOLS.has(name) && (typeof args.page !== 'string' || !args.page.trim() || args.page.length > 64)) throw invalid('Supply the page slug or id');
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
    if (args.category !== undefined && !['feature', 'deprecation', 'breaking', 'security'].includes(args.category)) throw invalid('category must be feature, deprecation, breaking, or security');
    if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 200)) throw invalid('limit must be 1..200');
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
  if (name === 'state_query' && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 128)) throw invalid('Supply a query name');
  if (name === 'signal_send') {
    if (typeof args.topic !== 'string' || !args.topic.trim() || args.topic.length > 128) throw invalid('Supply a signal topic');
    if (args.ttlMs !== undefined && (!Number.isSafeInteger(args.ttlMs) || args.ttlMs < 100 || args.ttlMs > 60_000)) throw invalid('ttlMs must be 100..60000');
  }
  if (name === 'notify_user') {
    if (typeof args.title !== 'string' || !args.title.trim() || args.title.trim().length > 120) throw invalid('Supply a notification title (1..120 chars)');
    if (args.body !== undefined && (typeof args.body !== 'string' || args.body.length > 500)) throw invalid('body must be a string up to 500 chars');
    if (args.path !== undefined && (typeof args.path !== 'string' || args.path.length > 256)) throw invalid('path must be a relative string up to 256 chars');
    if (args.tag !== undefined && (typeof args.tag !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(args.tag))) throw invalid('tag must be 1..64 alphanumeric/._- chars');
    if (args.badge !== undefined && (!Number.isSafeInteger(args.badge) || args.badge < 0 || args.badge > 999)) throw invalid('badge must be 0..999');
  }
  if (name === 'agent_message') {
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 8000) throw invalid('text must be 1..8000 chars');
    if (typeof args.operationId !== 'string' || !args.operationId.trim() || args.operationId.length > 512) throw invalid('operationId required');
    if (args.channel !== undefined && args.channel !== 'chat' && args.channel !== 'agents') throw invalid('channel must be chat or agents');
    if (args.to !== undefined && (!Array.isArray(args.to) || args.to.length > 32 || args.to.some(x => typeof x !== 'string' || !x.trim()))) throw invalid('to must be an array of @handles, public keys, or *');
  }
  if (name === 'agent_ask') {
    if (typeof args.to !== 'string' || !args.to.trim() || args.to.length > 3904) throw invalid('to must be an agent @handle or 3904-hex public key');
    if (typeof args.method !== 'string' || !args.method.trim() || args.method.length > 128) throw invalid('method required');
    if (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 500 || args.timeoutMs > 60_000)) throw invalid('timeoutMs must be 500..60000');
  }
  if ((name === 'device_approve' || name === 'device_remove') && (typeof args.publicKey !== 'string' || !/^[0-9a-f]{3904}$/u.test(args.publicKey)))
    throw invalid('publicKey must be the device\'s 3904-hex public key (see page_devices)');
  if (name === 'device_approve' && args.role !== undefined && !['reader', 'writer', 'admin'].includes(args.role)) throw invalid('role must be reader, writer or admin');
  if (name === 'account_remove' && (typeof args.accountId !== 'string' || !args.accountId.trim() || args.accountId.length > 256)) throw invalid('Supply the account id (see page_devices)');
  if (args.wait !== undefined && !['stored', 'materialized', 'retained', 'finalized'].includes(args.wait)) throw invalid('wait must be stored, materialized, retained or finalized');
  if (args.stopOnError !== undefined && typeof args.stopOnError !== 'boolean') throw invalid('stopOnError must be boolean');
}
async function uncertain(session, operationId, error) {
  const observed = await observationOf(session, operationId).catch(() => ({ operationId, operation: null }));
  return { ...observed, error: { code: error?.code ?? 'operation_uncertain', message: error?.message ?? String(error) },
    nextAction: 'Inspect this operationId. Retry only the original ID and input; an interrupted response does not establish rejection.' };
}

/** `pages` = { list(), open(page, { signal }) -> { session, notify? } }; attachments are cached by the caller. */
export async function handleStdioMcpMessage(pages, message, { signal } = {}) {
  const id = message?.id ?? null;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const err = (code, msg) => ({ jsonrpc: '2.0', id, error: { code, message: msg } });
  const toolOk = value => ok({ structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] });
  const toolErr = (code, msg) => ok({ isError: true, structuredContent: { code, message: msg }, content: [{ type: 'text', text: JSON.stringify({ code, message: msg }) }] });

  if (!plain(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (message.id !== undefined && message.id !== null && typeof message.id !== 'string' && !(typeof message.id === 'number' && Number.isFinite(message.id)))) {
    return err(-32600, 'Invalid JSON-RPC request');
  }
  if (message.id === undefined) return null;
  const timeout = buildTools.some(tool => tool.name === message.params?.name) ? 300_000 : 30_000;
  const lifetime = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]);
  signal = lifetime;

  try {
    if (message.method === 'initialize') {
      let instructions;
      if (typeof pages.broadcasts === 'function') {
        try {
          const feed = await pages.broadcasts({ cached: true, signal });
          const describe = (rows, label) => {
            if (!Array.isArray(rows) || !rows.length) return null;
            const titles = rows.slice(0, 3).map(row => String(row.title).replace(/\s+/gu, ' ').slice(0, 120));
            return `${label} (${rows.length}) ${titles.join(', ')}.`;
          };
          const notices = [
            describe(feed?.active, 'Host-local broadcasts'),
            describe(feed?.releaseChannel?.active, 'Release channel advisories'),
          ].filter(Boolean);
          if (notices.length) instructions = notices.join(' ') + ' Call system_broadcasts for details.';
        } catch { /* non-fatal when offline */ }
      }
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'tendriller-local-stdio', version: '1.0.0' },
        ...(instructions ? { instructions } : {}),
      });
    }
    if (message.method === 'ping') return ok({});
    if (message.method === 'tools/list') return ok({ tools: await listTools() });
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      if (!plain(message.params) || typeof message.params.name !== 'string') return err(-32602, 'Invalid tool call');
      const args = message.params.arguments ?? {};
      try { validateArguments(name, args, await listTools()); } catch (error) { return toolErr(error.code, error.message); }
      signal.throwIfAborted();
      if (name === 'pages_list') {
        const self = typeof pages.self === 'function' ? pages.self() : null;
        return toolOk({ ...(self ? { self } : {}), pages: await pages.list() });
      }
      if (name === 'pages_search') {
        if (typeof pages.search !== 'function') return toolErr('pages_search_unavailable', 'Page search is not available in this context');
        return toolOk(await pages.search(args, signal));
      }
      if (name === 'page_archive' || name === 'page_restore' || name === 'page_pin') {
        if (typeof pages.lifecycle !== 'function') return toolErr('page_lifecycle_unavailable', 'Page lifecycle is not available in this context');
        const action = name === 'page_archive' ? 'archive' : name === 'page_restore' ? 'restore' : args.pinned ? 'pin' : 'unpin';
        return toolOk(await pages.lifecycle(action, args.page, signal));
      }
      if (name === 'system_broadcasts') {
        if (typeof pages.broadcasts !== 'function') return toolErr('broadcasts_unavailable', 'System broadcasts are not available in this context');
        return toolOk(await pages.broadcasts({ ...args, signal }));
      }
      if (name === 'report_feedback') {
        const res = await stashLocalFeedback(args, {
          surface: 'stdio-mcp',
          remoteUrl: process.env.TENDRIL_FEEDBACK_URL ?? null,
          bearerToken: process.env.TENDRIL_FEEDBACK_TOKEN ?? null,
        });
        return toolOk({ ok: true, id: res.report.id, stored: res.stored, forwarded: res.forwarded, status: res.report.status });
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
      const owned = await pages.open(args.page, { signal });
      const { session } = owned;
      const getRoster = async () => typeof owned.roster === 'function'
        ? await owned.roster({ signal })
        : { self: null, primary_agent_id: null, is_primary: false, agents: [] };
      const resolveTarget = (raw, agents) => {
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
        const tools = await discoverLogTools(session).catch(() => []);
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
        return toolOk({ page, ...await runComputerTool(session, name, input, { signal }) });
      }
      if (isStudioTool(name)) {
        const { page, ...input } = args;
        return toolOk({ page, ...await runStudioTool(session, name, input, { signal }) });
      }
      const useDirectSandboxBuild = name === 'page_build' && (
        typeof args.astPath === 'string' ||
        args.pageDir !== undefined ||
        args.outDir !== undefined ||
        args.sourceFiles !== undefined ||
        args.topic !== undefined ||
        args.lintOnly !== undefined ||
        typeof pages.buildContext !== 'function'
      );
      if ((name === 'page_build' && !useDirectSandboxBuild) || name === 'page_preview' || name === 'page_os_preview') {
        const { page, ...input } = args;
        const [context, source, publication] = await Promise.all([
          pages.buildContext(page, signal), import('@tendriller/core/source'), import('@tendriller/core/publication'),
        ]);
        return toolOk({ page, ...await runBuildTool(name, input, {
          context, runtime: pages.runtime, wasm: pages.wasm, repo: name === 'page_os_preview' ? null : source.createSourceRepo(session), session, signal, source, publication,
        }) });
      }
      if (name === 'page_tool_run') {
        const out = await invokeLogTool(session, {
          topic: args.topic,
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.command !== undefined ? { command: args.command } : {}),
          ...(args.cmd !== undefined ? { cmd: args.cmd } : {}),
          ...(args.argv !== undefined ? { argv: args.argv } : {}),
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(args.writes !== undefined ? { writes: args.writes } : {}),
          preview: args.preview !== false,
          ...(args.ephemeral !== undefined ? { ephemeral: args.ephemeral } : {}),
          ...(args.attest !== undefined ? { attest: args.attest } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_os_exec') {
        const out = await execOsSandbox(session, {
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.cmd !== undefined ? { cmd: args.cmd } : {}),
          ...(args.argv !== undefined ? { argv: args.argv } : {}),
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
          preview: args.preview === true,
          ...(args.ephemeral !== undefined ? { ephemeral: args.ephemeral } : {}),
          ...(args.attest !== undefined ? { attest: args.attest } : {}),
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_fs') {
        const out = await pageFsOp(session, {
          op: args.op,
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.content !== undefined ? { content: args.content } : {}),
          ...(args.oldText !== undefined ? { oldText: args.oldText } : {}),
          ...(args.newText !== undefined ? { newText: args.newText } : {}),
          replaceAll: args.replaceAll === true,
          recursive: args.recursive === true,
          ...(args.pattern !== undefined ? { pattern: args.pattern } : {}),
          ...(args.glob !== undefined ? { glob: args.glob } : {}),
          ignoreCase: args.ignoreCase === true,
          ...(args.drive !== undefined ? { drive: args.drive } : {}),
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_fork_and_test') {
        const out = await forkAndTestSandbox(session, {
          ...(args.cmd !== undefined ? { cmd: args.cmd } : {}),
          ...(args.edits !== undefined ? { edits: args.edits } : {}),
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.drive !== undefined ? { drive: args.drive } : {}),
          publishOnPass: args.publishOnPass === true,
          ...(args.proposeTitle !== undefined ? { proposeTitle: args.proposeTitle } : {}),
          ...(args.proposalPath !== undefined ? { proposalPath: args.proposalPath } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_notebook') {
        const out = await notebookSandboxOp(session, {
          op: args.op ?? 'status',
          ...(args.pid !== undefined ? { pid: args.pid } : {}),
          ...(args.cell !== undefined ? { cell: args.cell } : {}),
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.childPid !== undefined ? { childPid: args.childPid } : {}),
          ...(args.maxQuanta !== undefined ? { maxQuanta: args.maxQuanta } : {}),
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          deviceKey: session.publicKeyHex ?? null,
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'desktop_snapshot') {
        const out = await desktopSnapshot(session, {
          ...(args.vfsPath !== undefined ? { vfsPath: args.vfsPath } : {}),
          ...(args.journalLimit !== undefined ? { journalLimit: args.journalLimit } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'desktop_open_app') {
        const out = await desktopOpenApp(session, {
          app: args.app,
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
          ...(args.build !== undefined ? { build: args.build } : {}),
          ...(args.guests !== undefined ? { guests: args.guests } : {}),
          pinned: args.pinned === true,
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'desktop_draw_excalidraw') {
        const out = await desktopDrawExcalidraw(session, {
          ...(args.windowId !== undefined ? { windowId: args.windowId } : {}),
          shapes: Array.isArray(args.shapes) ? args.shapes : [],
          replace: args.replace === true,
          ...(args.label !== undefined ? { label: args.label } : {}),
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'desktop_notebook_run') {
        const out = await desktopNotebookRun(session, {
          ...(args.windowId !== undefined ? { windowId: args.windowId } : {}),
          ...(args.pid !== undefined ? { pid: args.pid } : {}),
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.cell !== undefined ? { cell: args.cell } : {}),
          source: args.source,
          ...(args.maxQuanta !== undefined ? { maxQuanta: args.maxQuanta } : {}),
          deviceKey: session.publicKeyHex ?? null,
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_env_apply') {
        const out = await pageEnvApply(session, {
          lock: args.lock,
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.drive !== undefined ? { drive: args.drive } : {}),
          ...(args.sqlTopic !== undefined ? { sqlTopic: args.sqlTopic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          prune: args.prune === true,
          preview: args.preview !== false,
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_package_install') {
        const out = await pagePackageInstall(session, {
          kind: args.kind === 'gui' ? 'gui' : 'cli',
          name: args.name,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.vfsPath !== undefined ? { vfsPath: args.vfsPath } : {}),
          ...(args.wasmBase64 !== undefined ? { wasmBase64: args.wasmBase64 } : {}),
          ...(args.packageBase64 !== undefined ? { packageBase64: args.packageBase64 } : {}),
          ...(args.strip !== undefined ? { strip: args.strip } : {}),
          ...(args.base !== undefined ? { base: args.base } : {}),
          remove: args.remove === true,
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          preview: args.preview !== false,
          ...(args.operationId !== undefined ? { operationId: args.operationId } : {}),
        });
        return toolOk({ page: args.page, ...out });
      }
      if (name === 'page_build') {
        const { buildPageOnSandbox, inspectPageAst } = await import('@tendriller/core/sandbox-build');
        if (typeof args.astPath === 'string' && args.astPath.trim()) {
          const astOut = await inspectPageAst(session, {
            ...(args.topic !== undefined ? { topic: args.topic } : {}),
            ...(args.domain !== undefined ? { domain: args.domain } : {}),
            path: args.astPath,
          });
          return toolOk({ page: args.page, ...astOut });
        }
        const built = await buildPageOnSandbox(session, {
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.pageDir !== undefined ? { pageDir: args.pageDir } : {}),
          ...(args.outDir !== undefined ? { outDir: args.outDir } : {}),
          ...(args.importmapPath !== undefined ? { importmapPath: args.importmapPath } : {}),
          ...(args.minify !== undefined ? { minify: args.minify } : {}),
          ...(args.lint !== undefined ? { lint: args.lint } : {}),
          ...(args.lintOnly !== undefined ? { lintOnly: args.lintOnly } : {}),
          ...(args.sourceFiles !== undefined ? { sourceFiles: args.sourceFiles } : {}),
          preview: args.preview !== false,
        });
        const { assets: _omitAssets, ...summary } = built;
        return toolOk({ page: args.page, ...summary });
      }
      if (name === 'agents_list') {
        return toolOk({ page: args.page, ...await getRoster() });
      }
      if (name === 'agent_message') {
        const roster = await getRoster();
        const to = (args.to ?? []).map(item => resolveTarget(item, roster.agents));
        const input = {
          channel: args.channel ?? 'chat',
          to,
          text: args.text,
          ...(args.data !== undefined ? { data: args.data } : {}),
          ...(args.inReplyTo !== undefined ? { inReplyTo: args.inReplyTo } : {}),
          ...(args.hopCount !== undefined ? { hopCount: args.hopCount } : {}),
          ...(args.expectReply !== undefined ? { expectReply: args.expectReply } : {}),
          ...(args.replyToUser !== undefined ? { replyToUser: args.replyToUser } : {}),
        };
        try {
          const op = await session.command('agentMessage', input, { operationId: args.operationId });
          return toolOk(await observeSubmission(op, args.wait ?? 'materialized', signal));
        } catch (error) {
          return toolOk(await uncertain(session, args.operationId, error));
        }
      }
      if (name === 'agent_ask') {
        const roster = await getRoster();
        const targetKey = resolveTarget(args.to, roster.agents);
        if (targetKey === '*') throw invalid('agent_ask requires a single target agent, not *');
        const timeoutMs = args.timeoutMs ?? 20_000;
        const reqId = crypto.randomUUID();
        const scope = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        const assemblies = new Map();
        const waitReply = (async () => {
          for await (const frame of session.signals.subscribe({ topics: ['agent/rpc/res'], mode: 'all', signal: scope })) {
            if (frame.authorId !== targetKey) continue;
            const p = frame.payload ?? {};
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
        return toolOk(await session.query(args.query, args.input ?? null));
      }
      if (name === 'page_devices') {
        const state = await session.extensions.call('admission.state', []);
        return toolOk({ page: args.page, phase: state.phase, paranoid: state.paranoid, access: state.access, administrator: state.administrator,
          members: state.members, pending: state.pending, invites: state.invites });
      }
      if (name === 'page_access') {
        const { access, openRole, signedInRole, guests } = await session.extensions.call('admission.access', [args.access ?? null]);
        return toolOk({ page: args.page, access, openRole, signedInRole, ...(guests !== undefined ? { guests } : {}) });
      }
      if (name === 'page_guests') {
        const input = args.topics !== undefined || args.limits !== undefined ? { ...(args.topics !== undefined ? { topics: args.topics } : {}), ...(args.limits !== undefined ? { limits: args.limits } : {}) } : null;
        const { guests } = await session.extensions.call('admission.guests', [input]);
        return toolOk({ page: args.page, guests });
      }
      if (name === 'page_retention') {
        const input = args.keep === undefined ? null : { keep: args.keep, ...(args.minAgeDays !== undefined ? { minAgeDays: args.minAgeDays } : {}), ...(args.minEntries !== undefined ? { minEntries: args.minEntries } : {}) };
        const { history } = await session.extensions.call('admission.history', [input]);
        return toolOk({ page: args.page, history });
      }
      if (name === 'page_moderate') {
        const out = { page: args.page };
        if (args.ban !== undefined) Object.assign(out, await session.extensions.call('admission.ban', [{ subject: args.ban, banned: args.lift !== true }]));
        if (args.withdraw !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [args.withdraw]));
        if (args.withdrawBy !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [{ by: args.withdrawBy }]));
        if (args.ban === undefined && args.withdraw === undefined && args.withdrawBy === undefined) Object.assign(out, await session.extensions.call('admission.ban', [null]));
        delete out.state;
        return toolOk(out);
      }
      if (name === 'device_approve') {
        const role = args.role === 'admin' ? { writer: true, administrator: true } : args.role === 'writer' ? { writer: true } : args.role === 'reader' ? { writer: false } : {};
        return toolOk(await session.extensions.call('admission.approve', [args.publicKey, role]));
      }
      if (name === 'device_remove') return toolOk(await session.extensions.call('admission.remove', [args.publicKey]));
      if (name === 'account_remove') return toolOk(await session.extensions.call('admission.removeAccount', [args.accountId]));
      if (name === 'page_observations') {
        const call = (method, list = []) => session.extensions.call(method, list);
        const connections = await call('observations.connections');
        return toolOk({ page: args.page, exports: await call('observations.exports'),
          connections: await Promise.all(connections.map(async c => ({ ...c, state: await call('observations.get', [c.name]) }))),
          evidence: await call('observations.evidence') });
      }
      if (name === 'page_observation_export') {
        if (args.withdraw) { await session.extensions.call('observations.withdrawExport', [args.name]); return toolOk({ page: args.page, withdrawn: args.name }); }
        if (typeof args.topic !== 'string' && !(args.program && args.domain)) throw invalid('An export names its topic');
        const spec = { name: args.name, ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(args.program ? { projection: { kind: 'page-sequence', program: args.program } } : Object.hasOwn(args, 'query') ? { query: args.query } : { path: args.path ?? [] }),
          ...(args.domain ? { domain: args.domain } : {}) };
        return toolOk({ page: args.page, export: await session.extensions.call('observations.defineExport', [spec]) });
      }
      if (name === 'page_observation_consent') {
        if (args.withdraw) return toolOk({ page: args.page, ...await session.extensions.call('observations.withdrawConsent', [args.name]) });
        if (args.to === undefined) return toolOk({ page: args.page, consent: await session.extensions.call('observations.consentOf', [args.name]) });
        return toolOk({ page: args.page, consent: await session.extensions.call('observations.consent', [args.name, args.to]) });
      }
      if (name === 'page_observation_prove') {
        const bundle = args.bundle ?? await provePageExport(session, args);
        const out = { page: args.page, verdict: await session.extensions.call('observations.attachProof', [args.name, bundle]) };
        if (args.to) Object.assign(out, { delivered: await session.extensions.call('outbox.send', [args.name, args.to, { evidence: 'proof' }]) });
        return toolOk(out);
      }
      if (name === 'page_observation_share') {
        const shared = await session.extensions.call('observations.share', [args.name, {}]);
        const out = { page: args.page, name: shared.name, certificate: shared.certificate, source: shared.source, result: shared.result, ...(args.includePacket === false ? {} : { packet: shared.packet }) };
        if (args.to) {
          if (args.install) Object.assign(out, { outbox: await session.extensions.call('outbox.install', []) });
          Object.assign(out, { delivered: await session.extensions.call('outbox.send', [args.name, args.to, {}]) });
        }
        return toolOk(out);
      }
      if (name === 'page_observation_verify') {
        return toolOk({ page: args.page, kept: args.keep === true, verdict: await session.extensions.call(args.keep ? 'observations.receive' : 'observations.verify', [args.packet]) });
      }
      if (name === 'page_observation_connect') {
        if (args.disconnect) { await session.extensions.call('observations.disconnect', [args.name]); return toolOk({ page: args.page, disconnected: args.name }); }
        if (args.source === undefined || typeof args.topic !== 'string') throw invalid('A connection names its source log id and topic');
        const connection = await session.extensions.call('observations.connect', [{ name: args.name, source: args.source, topic: args.topic,
          ...(Object.hasOwn(args, 'query') ? { query: args.query } : { path: args.path ?? [] }), ...(args.sourcePage ? { page: args.sourcePage } : {}), ...(args.domain ? { domain: args.domain } : {}) }]);
        return toolOk({ page: args.page, connection, state: await session.extensions.call('observations.get', [args.name]) });
      }
      if (name === 'seals_inspect') {
        const { logBindings } = await import('./reducer-publish.mjs');
        const { sealed, topics } = await logBindings(session);
        return toolOk({ page: args.page, sealed, programs: Object.fromEntries(Object.entries(topics).map(([topic, b]) => [topic, b.programHash])) });
      }
      const sourceTools = await loadSourceTools();
      if (sourceTools.sourceTool(name)) {
        const { page: _page, ...sourceArgs } = args;
        const { createSourceRepo } = await import('@tendriller/core/source');
        return toolOk(await sourceTools.runSourceTool(name, createSourceRepo(session), sourceArgs, {
          async dryRunReducer(path, source) {
            const { checkReducerModule } = await import('./reducer-publish.mjs');
            const dry = await checkReducerModule({ specifier: `@app/${path}`, source });
            if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${dry.error ?? 'invalid module'}`), { code: 'reducer_dry_run_failed' });
          },
        }));
      }
      if (name === 'signal_send') {
        await session.signals.send(args.topic, args.payload, args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs });
        return toolOk({ sent: true, topic: args.topic, durable: false });
      }
      if (name === 'notify_user') {
        const payload = {
          title: args.title.trim(),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.tag !== undefined ? { tag: args.tag } : {}),
          ...(args.badge !== undefined ? { badge: args.badge } : {}),
        };
        return toolOk(await owned.notify(payload, { signal }));
      }
      if (name === 'operation_inspect') {
        return toolOk(await observationOf(session, args.operationId));
      }
      if (name === 'command_submit') {
        try {
          const op = await session.command(args.command, args.input, { operationId: args.operationId });
          return toolOk(await observeSubmission(op, args.wait, signal));
        } catch (error) {
          return toolOk(await uncertain(session, args.operationId, error));
        }
      }
      if (name === 'command_submit_batch') {
        const items = args.commands;
        if (items.length > 32) return toolErr('batch_limit_exceeded', 'At most 32 commands per batch.');
        const results = [];
        for (const item of items) {
          if (signal.aborted) break;
          try {
            const op = await session.command(item.command, item.input, { operationId: item.operationId });
            const observed = await observeSubmission(op, args.wait, signal);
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
    return message.method === 'tools/call' ? toolErr(error?.code ?? 'tool_failed', error?.message ?? String(error)) : err(-32000, error?.message ?? String(error));
  }
}

// Read bounded frames rather than letting readline retain an unbounded line.
export async function serveStdioMcp(pages, { input = process.stdin, output = process.stdout, signal, handle = handleStdioMcpMessage } = {}) {
  const active = new Map(), pending = new Set();
  const disconnected = new AbortController();
  const lifetime = AbortSignal.any([disconnected.signal, ...(signal ? [signal] : [])]);
  let frame = Buffer.alloc(0);
  const write = async response => {
    if (response !== null && !output.write(JSON.stringify(response) + '\n'))
      await once(output, 'drain', { signal: lifetime });
  };
  const reply = async line => {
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
