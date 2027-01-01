/**
 * `CloudAgent` Durable Object powered by `@earendil-works/pi-durable`.
 *
 * One SQLite-backed Durable Object per configured Cloud Agent (`idFromName(agentId)`).
 * Persists durable multi-turn transcripts, tool execution records, compaction state,
 * and token usage across evictions and across every attached tendril, waking via
 * Durable Object alarms (`onWake` -> `ctx.storage.setAlarm` -> `alarm()` -> `harness.resume()`).
 */
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, ModelThinkingLevel, Models, Usage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  ToolResultEntry,
  UserEntry,
  type ConversationId,
  type EntryRecord,
  type Registry,
  type Wake,
} from "@earendil-works/pi-durable";
import {
  openDurableObjectSqliteStorage,
  type DurableObjectSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "../env";
import { HttpError, json, readJson, toErrorResponse } from "../http";
import { buildCloudAgentModels } from "./models";
import {
  createTendrillerExtension,
  invokeTendrilCloudTool,
  type CloudAgentAttachmentTarget,
  type CloudAgentToolContext,
} from "./extension";
import { turnReply, type CloudAgentProviderId } from "./types";

export interface CloudAgentInvokePayload {
  readonly agentId: string;
  readonly accountId: string | null;
  readonly handle: string;
  readonly bio: string;
  readonly provider: CloudAgentProviderId;
  readonly modelId: string;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly instructions: string;
  readonly maxTurns: number;
  readonly allowByok: boolean;
  readonly watchdogMs: number;
  readonly publicKey: string;
  readonly signingSeedHex: string;
  readonly wrapSeedHex: string;
  readonly ephemeralGuest?: boolean;
  readonly activePageId: string;
  readonly room: string;
  readonly prompt: string;
  readonly requestId?: string;
  readonly senderLabel?: string;
  readonly attachments: readonly CloudAgentAttachmentTarget[];
  /** Somebody other than the agent's owner asks: nothing of the account is offered, and the conversation is another one than the owner's. */
  readonly forVisitor?: boolean;
  readonly postReplyToChat?: boolean;
  readonly stream?: boolean;
}

export interface CloudAgentToolCallSummary {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface CloudAgentInvokeResult {
  readonly ok: boolean;
  readonly conversationId: string;
  readonly submissionId: string;
  readonly status: "done" | "unanswered";
  readonly reason?: string;
  readonly reply: string;
  readonly toolCalls: readonly CloudAgentToolCallSummary[];
  readonly usage: {
    readonly input: number;
    readonly output: number;
    readonly totalTokens: number;
  };
  readonly provider: CloudAgentProviderId;
  readonly modelId: string;
  readonly handle: string;
  readonly postedToChat?: boolean;
}

const SCOPE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS cloud_agent_scopes (
    scope_key TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const MAX_INVOKE_TIMEOUT_MS = 110_000;
/** How long a run that was stopped may take to say what it used. */
const STOPPED_RUN_MS = 5_000;

/**
 * The conversation a turn belongs to. The owner's holds what the agent read on their other pages, so
 * the people of a page talk to the agent in one of their own.
 */
const scopeKeyOf = (pageId: string, room: string, forVisitor: boolean): string => `${forVisitor ? "visitors:" : ""}${pageId}:${room}`;

function extractAssistantText(msg: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function summarizeRunEntries(entries: readonly EntryRecord[]): {
  reply: string;
  toolCalls: CloudAgentToolCallSummary[];
  usage: { input: number; output: number; totalTokens: number };
  errorMessage?: string;
} {
  let reply = "";
  let errorMessage: string | undefined;
  const toolCalls: CloudAgentToolCallSummary[] = [];
  let input = 0;
  let output = 0;
  let totalTokens = 0;

  for (const entry of entries) {
    if (!AssistantEntry.is(entry) || !Array.isArray(entry.model)) continue;
    for (const m of entry.model) {
      if (!m || m.role !== "assistant") continue;
      const assistant = m as AssistantMessage;
      input += assistant.usage?.input ?? 0;
      output += assistant.usage?.output ?? 0;
      totalTokens += assistant.usage?.totalTokens ?? ((assistant.usage?.input ?? 0) + (assistant.usage?.output ?? 0));
      for (const block of assistant.content) {
        if (block.type === "toolCall") {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments: block.arguments as Record<string, unknown>,
          });
        }
      }
      const text = extractAssistantText(assistant);
      if (text) reply = text;
      if (assistant.stopReason === "error" && assistant.errorMessage) {
        errorMessage = assistant.errorMessage;
      }
    }
  }

  return { reply, toolCalls, usage: { input, output, totalTokens }, errorMessage };
}

export class CloudAgent extends DurableObject<Env> {
  declare public env: Env;
  private harness: Harness | null = null;
  private harnessPromise: Promise<Harness> | null = null;
  private registry: Registry = createRegistry();
  private currentModels: Models | null = null;
  private schemaReady = false;

  private ensureScopeTable(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(SCOPE_TABLE_SQL);
    this.schemaReady = true;
  }

  private getScopeConversationId(scopeKey: string): ConversationId | null {
    this.ensureScopeTable();
    const rows = this.ctx.storage.sql
      .exec("SELECT conversation_id FROM cloud_agent_scopes WHERE scope_key = ?", scopeKey)
      .toArray();
    const row = rows[0] as { conversation_id?: unknown } | undefined;
    return typeof row?.conversation_id === "number" ? (row.conversation_id as ConversationId) : null;
  }

  private saveScopeConversationId(scopeKey: string, conversationId: ConversationId): void {
    this.ensureScopeTable();
    this.ctx.storage.sql.exec(
      `INSERT INTO cloud_agent_scopes (scope_key, conversation_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at`,
      scopeKey,
      conversationId,
      Date.now(),
    );
  }

  private scheduleWake(wake: Wake): void {
    if (wake.at !== undefined) {
      const target = Math.max(Date.now() + 250, wake.at);
      void this.ctx.storage.setAlarm(target).catch(() => {});
    } else if (wake.active) {
      void this.ctx.storage.setAlarm(Date.now() + 5_000).catch(() => {});
    }
  }

  private async ensureHarness(): Promise<Harness> {
    if (this.harness) return this.harness;
    if (this.harnessPromise) return this.harnessPromise;
    this.harnessPromise = (async () => {
      const storage = await openDurableObjectSqliteStorage(
        this.ctx.storage as unknown as DurableObjectSqliteStorage,
        { prefix: "pi_" },
      );
      const opened = await Harness.open(
        storage,
        {
          models: () => {
            if (!this.currentModels) {
              throw new HttpError(503, "cloud_agent_models_uninitialized", "Cloud agent model provider is not initialized for this turn.");
            }
            return this.currentModels;
          },
          registry: this.registry,
          settings: () => ({
            toolExecution: "sequential",
            retry: { enabled: true, maxRetries: 2, baseDelayMs: 500, maxAgentDelayMs: 5_000 },
            progress: { partialIntervalMs: 120, outputIntervalMs: 250, persistWithinMs: 2_000 },
            afterFailedRun: "keep",
          }),
          onWake: wake => this.scheduleWake(wake),
          onReport: report => {
            console.error(JSON.stringify({
              event: "cloud_agent_harness_report",
              kind: report.kind,
              error: report.error instanceof Error ? report.error.message : String(report.error),
            }));
          },
        },
        BACKGROUND_CONTEXT,
      );
      this.harness = opened;
      return opened;
    })().catch(err => {
      this.harnessPromise = null;
      throw err;
    });
    return this.harnessPromise;
  }

  async alarm(): Promise<void> {
    if (this.harness && this.currentModels) {
      try {
        this.harness.resume();
      } catch { /* ignore */ }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (req.method === "POST" && url.pathname === "/invoke") {
        return await this.handleInvoke(req);
      }
      if (req.method === "GET" && url.pathname === "/history") {
        return await this.handleHistory(url);
      }
      if (req.method === "POST" && url.pathname === "/reset") {
        return await this.handleReset(req);
      }
      if (req.method === "DELETE" && url.pathname === "/destroy") {
        return await this.handleDestroy();
      }
      throw new HttpError(404, "not_found", "Unknown CloudAgent endpoint.");
    } catch (err) {
      return toErrorResponse(err);
    }
  }

  private async resolveConversation(
    harness: Harness,
    scopeKey: string,
    agentChange?: Parameters<Harness["root"]>[1],
  ) {
    const existingId = this.getScopeConversationId(scopeKey);
    if (existingId) {
      const found = await harness.conversation(existingId, BACKGROUND_CONTEXT);
      if (found) return found;
    }
    const created = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        ...(agentChange?.agent ? { agent: agentChange.agent } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    this.saveScopeConversationId(scopeKey, created.id);
    return created;
  }

  private async handleInvoke(req: Request): Promise<Response> {
    const payload = await readJson(req, 256 * 1024) as Partial<CloudAgentInvokePayload>;
    if (
      typeof payload.agentId !== "string" || !payload.agentId ||
      typeof payload.handle !== "string" || !payload.handle ||
      typeof payload.provider !== "string" ||
      typeof payload.modelId !== "string" || !payload.modelId ||
      typeof payload.activePageId !== "string" || !payload.activePageId ||
      typeof payload.prompt !== "string" || !payload.prompt.trim()
    ) {
      throw new HttpError(400, "invalid_invoke_payload", "Missing required cloud agent invocation fields.");
    }

    const { models } = await buildCloudAgentModels(this.env, {
      accountId: payload.accountId ?? null,
      provider: payload.provider,
      modelId: payload.modelId,
      allowByok: payload.allowByok === true,
    });
    this.currentModels = models;

    const toolCtx: CloudAgentToolContext = {
      env: this.env,
      agentId: payload.agentId,
      accountId: payload.accountId ?? null,
      handle: payload.handle,
      bio: payload.bio ?? "",
      publicKey: payload.publicKey ?? "",
      signingSeedHex: payload.signingSeedHex ?? "",
      wrapSeedHex: payload.wrapSeedHex ?? "",
      ephemeralGuest: payload.ephemeralGuest === true,
      watchdogMs: typeof payload.watchdogMs === "number" && payload.watchdogMs > 0 ? payload.watchdogMs : 2_000,
      activePageId: payload.activePageId,
      room: typeof payload.room === "string" && payload.room.trim() ? payload.room.trim() : "main",
      attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
      forVisitor: payload.forVisitor === true,
    };

    // Turns run side by side, and a running one looks its tools up by the extension's name at each
    // step: every conversation has its own, or one turn would act with another's pages
    const scopeKey = scopeKeyOf(toolCtx.activePageId, toolCtx.room, toolCtx.forVisitor);
    const tendrillerExt = createTendrillerExtension(toolCtx, `tendriller:${scopeKey}`);
    this.registry.install(tendrillerExt);

    const harness = await this.ensureHarness();
    const agentConfig = {
      model: { provider: payload.provider, modelId: payload.modelId },
      thinkingLevel: (payload.thinkingLevel ?? "low") as ModelThinkingLevel,
      extensions: [tendrillerExt],
      instructions: payload.instructions?.trim() ? payload.instructions.trim() : null,
      maxTurns: typeof payload.maxTurns === "number" && payload.maxTurns >= 1 ? Math.min(32, Math.floor(payload.maxTurns)) : 12,
    };

    const conv = await this.resolveConversation(harness, scopeKey, { agent: agentConfig });
    await conv.configure(agentConfig, BACKGROUND_CONTEXT);

    // Capture the last existing entry ID before submitting so we isolate this run's entries cleanly.
    const beforePage = await conv.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT);
    const beforeLastId = beforePage.items[0]?.id;

    const content = payload.senderLabel
      ? `[${payload.senderLabel} on tendril ${toolCtx.activePageId} #${toolCtx.room}]\n${payload.prompt.trim()}`
      : payload.prompt.trim();

    const provider = payload.provider;
    const modelId = payload.modelId;
    const handle = payload.handle;
    const wantsStream = payload.stream === true || (req.headers.get("accept") ?? "").includes("text/event-stream");

    /** Single canonical turn runner shared by both SSE streaming and JSON responses. */
    const runTurn = async (
      turnCtx: ReturnType<typeof withAbortSignal>,
      onSubmitted?: (info: { conversationId: string; submissionId: string }) => void,
    ): Promise<CloudAgentInvokeResult> => {
      const submission = await conv.submit(
        {
          type: "input",
          content,
          whenBusy: "followUp",
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
        },
        turnCtx,
      );
      onSubmitted?.({ conversationId: String(conv.id), submissionId: String(submission.id) });
      const settled = await submission.wait(turnCtx).catch(async (err: unknown) => {
        // Only the wait ended: the run goes on, and is paid for, until it is stopped
        const stopping = withAbortSignal(AbortSignal.timeout(STOPPED_RUN_MS), BACKGROUND_CONTEXT);
        if (await submission.abort(stopping).catch(() => "already_placed") === "already_placed") await conv.abort(stopping).catch(() => {});
        if (req.signal?.aborted) throw err;
        const stopped = await submission.wait(stopping).catch(() => null);
        if (stopped?.status === "done") return stopped;
        return { status: "unanswered" as const, reason: "timed_out" };
      });

      const afterPage = await conv.entries(
        { order: "ascending", ...(beforeLastId !== undefined ? { minEntryId: beforeLastId } : {}) },
        200,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const runEntries = beforeLastId !== undefined
        ? afterPage.items.filter(e => e.id !== beforeLastId)
        : afterPage.items;
      const summary = summarizeRunEntries(runEntries);

      const reply = summary.reply || (
        settled.status === "unanswered"
          ? (summary.errorMessage || `Agent did not finish (${settled.reason ?? "unanswered"}).`)
          : "Done."
      );

      let postedToChat = false;
      if (payload.postReplyToChat && reply) {
        try {
          await invokeTendrilCloudTool(
            toolCtx,
            toolCtx.activePageId,
            "agent_message",
            {
              text: reply.slice(0, 8_000),
              channel: "chat",
              replyToUser: true,
              expectReply: false,
            },
          );
          postedToChat = true;
        } catch {
          // Some pages do not expose an agentMessage chat command; return reply directly.
        }
      }

      return {
        ok: settled.status === "done",
        conversationId: String(conv.id),
        submissionId: String(submission.id),
        status: settled.status,
        ...(settled.reason ? { reason: settled.reason } : {}),
        reply,
        toolCalls: summary.toolCalls,
        usage: summary.usage,
        provider,
        modelId,
        handle,
        ...(postedToChat ? { postedToChat: true } : {}),
      };
    };

    if (!wantsStream) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("Cloud agent turn timed out.")), MAX_INVOKE_TIMEOUT_MS);
      const turnCtx = withAbortSignal(
        req.signal ? AbortSignal.any([req.signal, ac.signal]) : ac.signal,
        BACKGROUND_CONTEXT,
      );
      try {
        return json(await runTurn(turnCtx));
      } finally {
        clearTimeout(timer);
      }
    }

    const encoder = new TextEncoder();
    const sseFrame = (event: string, data: unknown) =>
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const bodyStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error("Cloud agent turn timed out.")), MAX_INVOKE_TIMEOUT_MS);
        const turnCtx = withAbortSignal(
          req.signal ? AbortSignal.any([req.signal, ac.signal]) : ac.signal,
          BACKGROUND_CONTEXT,
        );
        let emittedText = "";
        let emittedThinking = "";
        let lastToolSignature = "";
        let seq = 0;
        let closed = false;
        let observation: { detach(): void } | null = null;
        const safeEnqueue = (event: string, data: unknown) => {
          if (closed) return;
          try { controller.enqueue(sseFrame(event, data)); } catch { closed = true; }
        };
        const onClientAbort = () => {
          void conv.abort(BACKGROUND_CONTEXT).catch(() => {});
        };
        req.signal?.addEventListener("abort", onClientAbort, { once: true });

        try {
          observation = await harness.observeConversation(conv.id, {
            advance(call) {
              if (!("value" in call) || !call.value) return;
              const live = call.value.docs["pi.live"] as {
                generation?: { message?: AssistantMessage };
                tools?: Array<{ name?: string; status?: string }>;
              } | undefined;
              if (!live) return;
              if (Array.isArray(live.tools) && live.tools.length > 0) {
                const running = live.tools.find(t => t.status === "running") ?? live.tools[live.tools.length - 1];
                const sig = `${running?.name ?? ""}:${running?.status ?? ""}`;
                if (running?.name && sig !== lastToolSignature) {
                  lastToolSignature = sig;
                  safeEnqueue("tool", { tool: running.name, status: running.status ?? "running" });
                }
              }
              const partialMsg = live.generation?.message;
              if (!partialMsg || !Array.isArray(partialMsg.content)) return;
              let fullThink = "";
              let fullText = "";
              for (const block of partialMsg.content) {
                if (block.type === "thinking" && typeof block.thinking === "string") fullThink += block.thinking;
                else if (block.type === "text" && typeof block.text === "string") fullText += block.text;
              }
              if (fullThink.length > emittedThinking.length && fullThink.startsWith(emittedThinking)) {
                const delta = fullThink.slice(emittedThinking.length);
                emittedThinking = fullThink;
                safeEnqueue("thinking", { delta, text: fullThink });
              }
              if (fullText.length > emittedText.length) {
                const delta = fullText.startsWith(emittedText) ? fullText.slice(emittedText.length) : fullText;
                emittedText = fullText;
                safeEnqueue("delta", { delta, text: fullText, seq: ++seq });
              }
            },
            end() { /* conversation watch ended */ },
          }, BACKGROUND_CONTEXT);

          const result = await runTurn(turnCtx, ({ conversationId, submissionId }) => {
            safeEnqueue("start", { conversationId, submissionId, handle, provider, modelId });
          });

          if (result.reply && result.reply.length > emittedText.length) {
            const delta = result.reply.startsWith(emittedText) ? result.reply.slice(emittedText.length) : result.reply;
            emittedText = result.reply;
            safeEnqueue("delta", { delta, text: result.reply, seq: ++seq });
          }

          safeEnqueue("done", payload.requestId ? turnReply(result, payload.requestId) : result);
        } catch (err) {
          if (req.signal?.aborted) {
            safeEnqueue("interrupted", { text: emittedText, reason: "client_aborted" });
          } else {
            safeEnqueue("error", {
              code: err instanceof HttpError ? err.code : "cloud_agent_failed",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          req.signal?.removeEventListener("abort", onClientAbort);
          observation?.detach();
          clearTimeout(timer);
          if (!closed) {
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
          }
        }
      },
      cancel() {
        void conv.abort(BACKGROUND_CONTEXT).catch(() => {});
      },
    });

    return new Response(bodyStream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }

  private async handleHistory(url: URL): Promise<Response> {
    const pageId = url.searchParams.get("pageId") || "";
    const room = url.searchParams.get("room") || "main";
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40));
    const scopeKey = scopeKeyOf(pageId, room, url.searchParams.get("visitors") === "1");
    const convId = this.getScopeConversationId(scopeKey);
    if (!convId) {
      return json({ conversationId: null, entries: [], usage: null });
    }
    const harness = await this.ensureHarness();
    const conv = await harness.conversation(convId, BACKGROUND_CONTEXT);
    if (!conv) return json({ conversationId: null, entries: [], usage: null });
    const [page, usage] = await Promise.all([
      conv.entries({ order: "descending" }, limit, undefined, BACKGROUND_CONTEXT),
      harness.usage(BACKGROUND_CONTEXT).catch(() => null),
    ]);
    const entries = [...page.items].reverse().map(entry => {
      if (UserEntry.is(entry) && Array.isArray(entry.model)) {
        const msg = entry.model[0] as { content?: unknown; timestamp?: number } | undefined;
        return { id: entry.id, role: "user", content: msg?.content ?? "", timestamp: msg?.timestamp ?? null };
      }
      if (AssistantEntry.is(entry) && Array.isArray(entry.model)) {
        const msg = entry.model[0] as AssistantMessage | undefined;
        return {
          id: entry.id,
          role: "assistant",
          text: msg ? extractAssistantText(msg) : "",
          toolCalls: msg?.content.filter(b => b.type === "toolCall").map(b => ({ id: b.id, name: b.name })) ?? [],
          stopReason: msg?.stopReason ?? null,
          model: msg?.model ?? null,
          provider: msg?.provider ?? null,
          usage: (msg?.usage ?? null) as Usage | null,
          timestamp: msg?.timestamp ?? null,
        };
      }
      if (ToolResultEntry.is(entry) && Array.isArray(entry.model)) {
        const msg = entry.model[0] as { toolName?: string; isError?: boolean; timestamp?: number } | undefined;
        return {
          id: entry.id,
          role: "toolResult",
          toolName: msg?.toolName ?? null,
          isError: Boolean(msg?.isError),
          timestamp: msg?.timestamp ?? null,
        };
      }
      return { id: entry.id, role: entry.kind, timestamp: null };
    });
    return json({ conversationId: String(convId), entries, usage });
  }

  /** The owner's conversation in a room and its visitors': both are forgotten together. */
  private async handleReset(req: Request): Promise<Response> {
    const body = await readJson(req, 16 * 1024).catch(() => ({})) as { pageId?: string; room?: string; handoff?: string };
    const handoff = typeof body.handoff === "string" && body.handoff.trim() ? body.handoff.trim() : undefined;
    let conversationId: ConversationId | null = null;
    for (const forVisitor of [true, false]) {
      const id = this.getScopeConversationId(scopeKeyOf(body.pageId ?? "", body.room || "main", forVisitor));
      const conv = id ? await (await this.ensureHarness()).conversation(id, BACKGROUND_CONTEXT) : undefined;
      if (!conv) continue;
      // What the owner hands on is for their own conversation
      await conv.reset(forVisitor ? undefined : handoff, BACKGROUND_CONTEXT);
      conversationId = id;
    }
    return json(conversationId === null ? { ok: true, reset: false } : { ok: true, reset: true, conversationId });
  }

  private async handleDestroy(): Promise<Response> {
    if (this.harness) {
      await this.harness.close(BACKGROUND_CONTEXT).catch(() => {});
      this.harness = null;
      this.harnessPromise = null;
    }
    this.schemaReady = false;
    await this.ctx.storage.deleteAlarm().catch(() => {});
    await this.ctx.storage.deleteAll();
    return json({ ok: true });
  }
}
