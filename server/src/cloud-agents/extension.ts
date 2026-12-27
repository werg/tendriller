/**
 * `@earendil-works/pi-durable` Tendriller extension for account-owned Cloud Agents.
 *
 * Exposes the full Chronolog + Tendriller surface across every tendril attached
 * to the agent: Chronolog OS terminal/filesystem/tests/notebooks/packages,
 * Desktop inspection & automation, SQL queries, Git source repos, application
 * commands/queries, Room Chat, cross-tendril listing, page creation, and
 * external OAuth connections.
 */
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { HttpError } from "../http";
import { createOwnerPage } from "../owner-pages";
import { mcpListExternalConnections } from "../oauth-outbound/routes";
import {
  DEFAULT_CLOUD_AGENT_CAPABILITIES,
  type CloudAgentCapabilities,
} from "./types";

export interface CloudAgentAttachmentTarget {
  readonly pageId: string;
  readonly pageName: string;
  readonly capabilities: CloudAgentCapabilities;
}

export interface CloudAgentToolContext {
  readonly env: Env;
  readonly agentId: string;
  readonly accountId: string | null;
  readonly handle: string;
  readonly bio: string;
  readonly publicKey: string;
  readonly signingSeedHex: string;
  readonly wrapSeedHex: string;
  readonly ephemeralGuest?: boolean;
  readonly watchdogMs: number;
  readonly activePageId: string;
  readonly room: string;
  readonly attachments: readonly CloudAgentAttachmentTarget[];
}

const MAX_TOOL_TEXT_BYTES = 32_768;

function formatToolOutput(value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (raw.length <= MAX_TOOL_TEXT_BYTES) return raw;
  return `${raw.slice(0, MAX_TOOL_TEXT_BYTES)}\n... [truncated ${raw.length - MAX_TOOL_TEXT_BYTES} chars]`;
}

function okText(value: unknown) {
  return {
    output: [{ type: "text" as const, text: formatToolOutput(value) }],
    isError: false,
  };
}

function errText(message: string) {
  return {
    output: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function resolveTarget(
  ctx: CloudAgentToolContext,
  requestedPageId: unknown,
): CloudAgentAttachmentTarget {
  const pageId = typeof requestedPageId === "string" && requestedPageId.trim()
    ? requestedPageId.trim()
    : ctx.activePageId;
  const hit = ctx.attachments.find(a => a.pageId === pageId);
  if (!hit) {
    throw new HttpError(
      403,
      "tendril_not_attached",
      `Tendril "${pageId}" is not attached to @${ctx.handle}. Call list_attached_tendrils to see available tendrils.`,
    );
  }
  return hit;
}

/** Invoke a page tool directly inside the target Tendril Durable Object (`/cloud-agent/tool`). */
export async function invokeTendrilCloudTool(
  ctx: CloudAgentToolContext,
  pageId: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const target = resolveTarget(ctx, pageId);
  const stub = ctx.env.TENDRIL.get(ctx.env.TENDRIL.idFromName(target.pageId));
  const response = await stub.fetch(new Request("https://tendril.internal/cloud-agent/tool", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      agentId: ctx.agentId,
      handle: ctx.handle,
      bio: ctx.bio,
      publicKey: ctx.publicKey,
      signingSeedHex: ctx.signingSeedHex,
      wrapSeedHex: ctx.wrapSeedHex,
      ephemeralGuest: ctx.ephemeralGuest === true,
      watchdogMs: ctx.watchdogMs,
      capabilities: target.capabilities,
      method,
      params,
    }),
  }));
  const body = await response.json<{ value?: unknown; error?: { code?: string; message?: string } }>().catch(() => null);
  if (!response.ok || body?.error) {
    throw new HttpError(
      response.status || 500,
      body?.error?.code ?? "tendril_tool_failed",
      body?.error?.message ?? `Tool ${method} failed with status ${response.status}.`,
    );
  }
  return body?.value ?? null;
}

const pageIdProp = {
  pageId: {
    type: "string",
    description: "Target 12-character tendril page ID. Defaults to the current active tendril.",
  },
} as const;

/**
 * Create a `pi-durable` extension binding all Tendriller & Chronolog OS tools
 * for the current Cloud Agent turn.
 */
export function createTendrillerExtension(ctx: CloudAgentToolContext): Extension {
  const runPageTool = async (
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const { pageId, ...rest } = args;
    try {
      const target = resolveTarget(ctx, pageId);
      const value = await invokeTendrilCloudTool(ctx, target.pageId, method, rest, signal);
      return okText(value);
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  };

  const canCreatePages = Boolean(ctx.accountId) && ctx.attachments.some(a => a.capabilities.createPages);

  const pageTool = (
    name: string,
    description: string,
    method: string,
    properties: Record<string, unknown>,
    required: readonly string[] = [],
    replay: "safe" | "unsafe" = "safe",
  ) =>
    defineTool({
      name,
      description,
      replay,
      parameters: {
        type: "object",
        properties: { ...pageIdProp, ...properties },
        required: [...required],
      },
      async execute(args, _api, context) {
        return runPageTool(method, (args && typeof args === "object" ? args : {}) as Record<string, unknown>, context.abortSignal);
      },
    });

  const tools = [
    defineTool({
      name: "list_attached_tendrils",
      description: "List every Tendriller page attached to this Cloud Agent, with its pageId, name, and enabled capabilities.",
      replay: "safe",
      parameters: { type: "object", properties: {} },
      async execute() {
        return okText({
          activePageId: ctx.activePageId,
          room: ctx.room,
          tendrils: ctx.attachments,
        });
      },
    }),

    pageTool(
      "describe_application",
      "Inspect a tendril's Chronolog topics, SQL tables/schemas, registered queries, commands, tools, and membership.",
      "describe_application",
      {},
      [],
      "safe",
    ),
    pageTool(
      "agents_list",
      "List the agents currently connected or attached to a tendril.",
      "agents_list",
      {},
      [],
      "safe",
    ),
    pageTool(
      "agent_feed",
      "Read recent Room Chat and agent backchannel messages on a tendril.",
      "agent_feed",
      {},
      [],
      "safe",
    ),
    pageTool(
      "agent_message",
      "Post a message to a tendril's Room Chat ('chat') or agent backchannel ('agents').",
      "agent_message",
      {
        text: { type: "string", description: "Message text (Markdown supported)." },
        channel: { type: "string", enum: ["chat", "agents"], description: "Target channel (default 'chat')." },
        to: { type: "array", items: { type: "string" }, description: "Optional recipient handles or keys." },
      },
      ["text"],
      "unsafe",
    ),
    pageTool(
      "query_application",
      "Run a named read-only application query defined by the tendril.",
      "query_application",
      {
        query: { type: "string", description: "Query name from describe_application." },
        input: { description: "Optional query input JSON." },
      },
      ["query"],
      "safe",
    ),
    pageTool(
      "query_sql",
      "Run a read-only SQL query (SELECT / WITH / EXPLAIN / PRAGMA) against a tendril's SQLite-CAS Chronolog database.",
      "query_sql",
      {
        sql: { type: "string", description: "Read-only SQL query string." },
        params: { type: "array", description: "Optional positional SQL parameters." },
        topic: { type: "string", description: "Optional SQL topic name when the page has multiple." },
      },
      ["sql"],
      "safe",
    ),
    pageTool(
      "call_application_command",
      "Execute a named write command on a tendril's Chronolog application.",
      "call_application_command",
      {
        command: { type: "string", description: "Command name from describe_application." },
        input: { description: "Command arguments JSON." },
        operationId: { type: "string", description: "Optional idempotency operationId." },
      },
      ["command"],
      "unsafe",
    ),
    pageTool(
      "read_application_events",
      "Read recent authored Chronolog command events on a tendril.",
      "read_application_events",
      {
        topics: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 256 },
        cursor: { type: "string" },
      },
      [],
      "safe",
    ),

    // ── Chronolog OS: terminal, filesystem, tests, notebooks, packages ──
    pageTool(
      "page_os_exec",
      "Run a shell command inside the tendril's Chronolog OS Wasm Linux sandbox (e.g. ls, cat, node, python, git, builds, scripts).",
      "page_os_exec",
      {
        command: { type: "string", description: "Shell command to execute inside Chronolog OS." },
        cwd: { type: "string", description: "Working directory (e.g. '/src' or '/shared')." },
        preview: { type: "boolean", description: "When true, simulate in an isolated fork without committing writes." },
        timeoutMs: { type: "integer", minimum: 100, maximum: 60000 },
      },
      ["command"],
      "unsafe",
    ),
    pageTool(
      "page_fs_read",
      "Read files, list directories, glob paths, or grep text inside the tendril's Chronolog OS filesystem (/src, /shared, etc.).",
      "page_fs_read",
      {
        op: { type: "string", enum: ["read", "list", "glob", "grep", "stat"], description: "Filesystem read operation (default 'read')." },
        path: { type: "string", description: "File or directory path." },
        pattern: { type: "string", description: "Glob or grep pattern." },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
      },
      [],
      "safe",
    ),
    pageTool(
      "page_fs_write",
      "Write, edit, delete, or create directories on the tendril's Chronolog OS filesystem.",
      "page_fs_write",
      {
        op: { type: "string", enum: ["write", "edit", "delete", "mkdir"], description: "Filesystem write operation (default 'write')." },
        path: { type: "string", description: "Target path." },
        text: { type: "string", description: "Full file content for op='write'." },
        oldText: { type: "string", description: "Exact target text for op='edit'." },
        newText: { type: "string", description: "Replacement text for op='edit'." },
        preview: { type: "boolean" },
      },
      ["path"],
      "unsafe",
    ),
    pageTool(
      "page_fork_and_test",
      "Speculatively fork the tendril's Chronolog OS, apply file edits, run shell commands/tests, and return the result without touching main state unless committed.",
      "page_fork_and_test",
      {
        edits: { type: "array", items: { type: "object" }, description: "File edits to apply on the speculative fork." },
        command: { type: "string", description: "Test or build shell command to run in the fork." },
        cwd: { type: "string" },
      },
      [],
      "safe",
    ),
    pageTool(
      "page_test",
      "Run deterministic in-log tests and typechecks (JS, typecheck, Python, or C) inside an isolated branch.",
      "page_test",
      {
        kind: { type: "string", enum: ["auto", "js", "typecheck", "python", "c"] },
        pageDir: { type: "string" },
        preview: { type: "boolean" },
      },
      [],
      "safe",
    ),
    pageTool(
      "page_notebook_read",
      "Read cells and outputs from a tendril's Chronolog notebook.",
      "page_notebook_read",
      {
        path: { type: "string" },
      },
      [],
      "safe",
    ),
    pageTool(
      "page_notebook",
      "Create, edit, or execute cells in a tendril's Chronolog notebook.",
      "page_notebook",
      {
        op: { type: "string", enum: ["read", "run", "add", "edit", "delete"] },
        path: { type: "string" },
        cellId: { type: "string" },
        code: { type: "string" },
        language: { type: "string" },
      },
      ["op"],
      "unsafe",
    ),
    pageTool(
      "page_env_read",
      "List or search Nixpkgs / Wasm packages installed in the tendril's Chronolog OS environment.",
      "page_env_read",
      {
        search: { type: "string", description: "Search term for available packages; omit to list installed." },
      },
      [],
      "safe",
    ),
    pageTool(
      "page_env_write",
      "Install or remove packages in the tendril's Chronolog OS environment (e.g. add: ['nixpkgs:jq']).",
      "page_env_write",
      {
        add: { type: "array", items: { type: "string" } },
        remove: { type: "array", items: { type: "string" } },
        preview: { type: "boolean" },
      },
      [],
      "unsafe",
    ),
    pageTool(
      "page_tool_run",
      "Run a custom tool topic registered on the tendril.",
      "page_tool_run",
      {
        topic: { type: "string" },
        command: { type: "string" },
        input: {},
      },
      ["topic"],
      "unsafe",
    ),

    // ── Desktop ──
    pageTool(
      "desktop_snapshot",
      "Inspect open windows, layout, and state on a tendril's Desktop.",
      "desktop_snapshot",
      {},
      [],
      "safe",
    ),
    pageTool(
      "desktop_open_app",
      "Open an application window on a tendril's Desktop.",
      "desktop_open_app",
      {
        app: { type: "string", description: "App name (e.g. terminal, files, editor, excalidraw, notebook)." },
        title: { type: "string" },
        props: { type: "object" },
      },
      ["app"],
      "unsafe",
    ),
    pageTool(
      "desktop_draw_excalidraw",
      "Add or update diagram elements on a tendril's shared Excalidraw canvas.",
      "desktop_draw_excalidraw",
      {
        elements: { type: "array", items: { type: "object" } },
        replace: { type: "boolean" },
      },
      ["elements"],
      "unsafe",
    ),
    pageTool(
      "desktop_notebook_run",
      "Execute code inside a Desktop notebook window and return its output.",
      "desktop_notebook_run",
      {
        code: { type: "string" },
        language: { type: "string" },
      },
      ["code"],
      "unsafe",
    ),

    // ── Self-hosted Git source repository ──
    pageTool("source_refs", "List Git branches and tags in a tendril's self-hosted source repo.", "source_refs", {}, [], "safe"),
    pageTool(
      "source_tree",
      "List files in a tendril's self-hosted Git source repository.",
      "source_tree",
      { ref: { type: "string", description: "Branch, tag, or commit SHA (default main)." }, path: { type: "string" } },
      [],
      "safe",
    ),
    pageTool(
      "source_read",
      "Read a file from a tendril's self-hosted Git source repository.",
      "source_read",
      { path: { type: "string" }, ref: { type: "string" } },
      ["path"],
      "safe",
    ),
    pageTool(
      "source_log",
      "Read commit history from a tendril's self-hosted Git source repository.",
      "source_log",
      { ref: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } },
      [],
      "safe",
    ),
    pageTool(
      "source_diff",
      "Compare two refs or commits in a tendril's self-hosted Git source repository.",
      "source_diff",
      { base: { type: "string" }, head: { type: "string" } },
      ["base", "head"],
      "safe",
    ),
    pageTool(
      "source_commit",
      "Commit file changes to a branch in a tendril's self-hosted Git source repository.",
      "source_commit",
      {
        branch: { type: "string", description: "Target branch (e.g. 'main' or a feature branch)." },
        message: { type: "string", description: "Commit message." },
        files: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" },
              delete: { type: "boolean" },
            },
            required: ["path"],
          },
        },
        dryRunReducerPath: { type: "string" },
      },
      ["branch", "message", "files"],
      "unsafe",
    ),
    pageTool("source_check", "Validate and typecheck a tendril's self-hosted source repository.", "source_check", { ref: { type: "string" } }, [], "safe"),
    pageTool("source_branches", "List published branch views and participant routing on a tendril.", "source_branches", {}, [], "safe"),
    pageTool("source_publication", "Inspect the current published release metadata for a tendril branch.", "source_publication", { branch: { type: "string" } }, [], "safe"),
  ];

  if (canCreatePages && ctx.accountId) {
    const accountId = ctx.accountId;
    tools.push(defineTool({
      name: "create_page",
      description: "Create a new Tendriller page owned by the account and optionally attach this Cloud Agent to it.",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name for the new tendril." },
          publicRead: { type: "boolean", description: "Allow public read access when true." },
          attachSelf: { type: "boolean", description: "Attach this Cloud Agent to the newly created tendril (default true)." },
        },
        required: ["name"],
      },
      async execute(args) {
        try {
          const rec = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
          const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 100) : "";
          if (!name) return errText("name is required.");
          const created = await createOwnerPage(ctx.env, accountId, {
            name,
            publicRead: rec.publicRead === true,
            activitySummary: `Created by Cloud Agent @${ctx.handle}`,
          });
          if (rec.attachSelf !== false && ctx.env.ACCOUNTS) {
            const now = Date.now();
            await ctx.env.ACCOUNTS.prepare(
              `INSERT OR IGNORE INTO cloud_agent_attachments (agent_id, page_id, account_id, capabilities_json, trigger_policy, auto_reply, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'members', 1, ?, ?)`,
            ).bind(
              ctx.agentId,
              created.id,
              accountId,
              JSON.stringify(DEFAULT_CLOUD_AGENT_CAPABILITIES),
              now,
              now,
            ).run();
          }
          return okText(created);
        } catch (err) {
          return errText(err instanceof Error ? err.message : String(err));
        }
      },
    }));
  }

  if (ctx.accountId) {
    const accountId = ctx.accountId;
    tools.push(defineTool({
      name: "list_external_connections",
      description: "List third-party OAuth connections (GitHub, Google, Slack, etc.) linked to this account.",
      replay: "safe",
      parameters: { type: "object", properties: {} },
      async execute() {
        try {
          return okText(await mcpListExternalConnections(ctx.env, accountId));
        } catch (err) {
          return errText(err instanceof Error ? err.message : String(err));
        }
      },
    }));
  }

  const workspaceSection = section("tendriller_workspace", () => {
    const lines = [
      `You are @${ctx.handle}, a durable Tendriller Cloud Agent powered by Chronolog and pi-durable.`,
      ctx.bio ? `Role: ${ctx.bio}` : "",
      `Active tendril: ${ctx.activePageId} (room: ${ctx.room}).`,
      "",
      "Attached tendrils:",
      ...ctx.attachments.map(a => {
        const caps = Object.entries(a.capabilities)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(", ");
        return `- ${a.pageId} ("${a.pageName}")${a.pageId === ctx.activePageId ? " [active]" : ""} — capabilities: ${caps || "none"}`;
      }),
      "",
      "Guidelines:",
      "- Use describe_application, query_sql, page_fs_read, page_os_exec, source_tree, and desktop_snapshot to inspect real state before guessing.",
      "- You can work across ANY attached tendril by passing its pageId parameter.",
      "- Prefer page_fork_and_test or preview: true before mutating production files or code.",
      "- Be concise, accurate, and cite exact files, SQL rows, or command results you observed.",
    ].filter(Boolean);
    return lines.join("\n");
  });

  return defineExtension({
    name: "tendriller",
    tools,
    sections: [workspaceSection],
  });
}
