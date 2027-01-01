/**
 * `@earendil-works/pi-durable` Tendriller extension for account-owned Cloud Agents.
 *
 * Exposes the full Chronolog + Tendriller surface across every tendril attached
 * to the agent: Chronolog OS files, notebooks and packages,
 * Desktop inspection & automation, SQL queries, Git source repos, application
 * commands/queries, Room Chat, cross-tendril listing, page creation, and
 * external OAuth connections.
 */
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { PUBLIC_SANDBOX_TOOLS } from "../../../contract/page-tools.ts";
import { DEVBOX_MCP_TOOL_SPECS } from "../../../contract/sandbox-mcp.ts";
import { sourceTool, sourceToolDescriptors } from "../../../contract/source-tools.ts";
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
  /** Somebody other than the agent's owner asks: the tools of the owner's account are not offered. */
  readonly forVisitor: boolean;
}

interface SharedTool {
  readonly name: string;
  readonly description: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
  readonly readOnly: boolean;
}

/** The source tools offered to a Cloud Agent; the others change what the page serves or builds on. */
const SOURCE_TOOLS: ReadonlySet<string> = new Set([
  "source_refs", "source_tree", "source_read", "source_log", "source_diff", "source_commit", "source_branches", "source_publication",
]);

/** The tools every agent of a server has. */
const SHARED_TOOLS: readonly SharedTool[] = [
  ...PUBLIC_SANDBOX_TOOLS.map(({ name, description, properties, required, access }) => ({ name, description, properties, required, readOnly: access === "read" })),
  ...DEVBOX_MCP_TOOL_SPECS.filter(({ name }) => name === "page_env_read" || name === "page_env_write"),
  ...sourceToolDescriptors({}).filter(({ name }) => SOURCE_TOOLS.has(name)).map(({ name, description, inputSchema }) =>
    ({ name, description, properties: inputSchema.properties, required: inputSchema.required ?? [], readOnly: sourceTool(name)?.scope !== "write" })),
];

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
 * for the current Cloud Agent turn. `name` tells it from the extensions of the agent's other conversations.
 */
export function createTendrillerExtension(ctx: CloudAgentToolContext, name = "tendriller"): Extension {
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

  const ownAccount = ctx.forVisitor ? null : ctx.accountId;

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

    // The page's files, notebooks, packages and Desktop, and its source: named and described once
    // for every agent that comes through a server (contract/page-tools.ts, contract/source-tools.ts)
    ...SHARED_TOOLS.map(tool => pageTool(tool.name, tool.description, tool.name, tool.properties, tool.required, tool.readOnly ? "safe" : "unsafe")),
    pageTool(
      "page_tool_run",
      "Run a custom tool topic registered on the tendril. Simulates by default; pass preview: false to write.",
      "page_tool_run",
      {
        topic: { type: "string" },
        command: { type: "string" },
        input: {},
        preview: { type: "boolean", default: true },
      },
      ["topic"],
      "unsafe",
    ),
  ];

  if (ownAccount && ctx.attachments.some(a => a.capabilities.createPages)) {
    const accountId = ownAccount;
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

  if (ownAccount) {
    const accountId = ownAccount;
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
      "- Use describe_application, query_sql, page_fs_read, source_tree, and desktop_snapshot to inspect real state before guessing.",
      "- You can work across ANY attached tendril by passing its pageId parameter.",
      "- You cannot run a page's programs (shell, Python, builds): say so, and ask someone on the page to run them.",
      "- Be concise, accurate, and cite exact files, SQL rows, or command results you observed.",
    ].filter(Boolean);
    return lines.join("\n");
  });

  return defineExtension({
    name,
    tools,
    sections: [workspaceSection],
  });
}
