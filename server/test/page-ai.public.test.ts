/**
 * End-to-end tests for stateless per-tendril Page AI Compute (`/_tendril/ai/*`),
 * cost-safe unit economics (`<= $0.008` Workers AI COGS per billed unit),
 * Workers AI + BYOK routing, caller policies, daily circuit breakers, Paranoid
 * refusal, Account REST API, and `@tendriller/kit/helpers/ai`.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectLogService,
  createLog,
  createLogIdentity,
  LogApplicationSession,
  MemoryBytesStore,
} from "@chronolog/peer-session/log-service";
import '../src/quickjs';
import { applyPlanToAccount, getAccountEntitlements } from "../src/billing/entitlements";
import { saveAccountLlmKey } from "../src/cloud-agents/keys";
import { sha256Hex } from "../src/ids";
import {
  computeHostedAiUnits,
  estimateWorkersAiCostUsd,
  MAX_COGS_USD_PER_UNIT,
} from "../src/page-ai/pricing";
import { deletePageAiConfig, upsertPageAiConfig } from "../src/page-ai/service";
import { submitAgentAction } from "../src/agent-actions";
import { reconcileBillingAndUsage } from "../src/billing/usage-sync";
import { route } from "../src/router";
import { createPageAi } from "../../docs/tutorial/shared/helpers/ai.ts";
import { BASE, create, inDO, req } from "./helpers";

afterEach(() => { vi.restoreAllMocks(); });

const errorCode = async (response: Response) => (await response.json<{ error: { code: string } }>()).error.code;

describe("Page AI Compute (/_tendril/ai/*)", () => {
  it("guarantees profitable unit economics (<= $0.008 Workers AI COGS per unit; 0 units for BYOK)", () => {
    const scenarios = [
      { provider: "workers-ai" as const, modelId: "@cf/openai/gpt-oss-120b", task: "chat" as const, inputTokens: 4_000, outputTokens: 1_000 },
      { provider: "workers-ai" as const, modelId: "@cf/openai/gpt-oss-120b", task: "chat" as const, inputTokens: 80_000, outputTokens: 4_000 },
      { provider: "workers-ai" as const, modelId: "@cf/qwen/qwen3-30b-a3b-fp8", task: "chat" as const, inputTokens: 32_000, outputTokens: 2_000 },
      { provider: "workers-ai" as const, modelId: "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b", task: "chat" as const, inputTokens: 16_000, outputTokens: 4_000 },
      { provider: "workers-ai" as const, modelId: "@cf/baai/bge-m3", task: "embed" as const, inputTokens: 16_000 },
      { provider: "workers-ai" as const, modelId: "@cf/openai/whisper-large-v3-turbo", task: "audio" as const, audioBytes: 4 * 1024 * 1024 },
      { provider: "workers-ai" as const, modelId: "@cf/unknown/expensive-model", task: "chat" as const, inputTokens: 50_000, outputTokens: 4_000 },
    ];

    for (const s of scenarios) {
      const usd = estimateWorkersAiCostUsd(s);
      const units = computeHostedAiUnits(s);
      expect(units).toBeGreaterThanOrEqual(1);
      // Worst-case Cloudflare COGS per billed unit NEVER exceeds $0.008:
      // Pro (500 units) max AI COGS <= $4.00; Team (2,500 units) max AI COGS <= $20.00.
      expect(usd / units).toBeLessThanOrEqual(MAX_COGS_USD_PER_UNIT + 1e-9);
    }

    // Normal 4k/1k gpt-oss-120b call = 1 unit; giant 80k/4k call scales up proportionally (4 units)
    expect(computeHostedAiUnits(scenarios[0]!)).toBe(1);
    expect(computeHostedAiUnits(scenarios[1]!)).toBe(4);

    // BYOK always charges 0 hosted units
    expect(computeHostedAiUnits({
      provider: "anthropic",
      modelId: "claude-opus-4-7",
      task: "chat",
      inputTokens: 100_000,
      outputTokens: 8_000,
    })).toBe(0);
  });

  it("gates enabling to Pro/Team, runs Workers AI chat/decide/embed/audio via kit helper, enforces daily caps & Paranoid, and supports 0-unit BYOK", { timeout: 60_000 }, async () => {
    const h = await create();
    const base = h.page_url.endsWith("/") ? h.page_url : `${h.page_url}/`;
    const origin = new URL(base).origin;

    // Initialize Chronolog log so open role / Paranoid checks work cleanly
    const host = connectLogService(`${base}_tendril/log`, { fetch: (input, init) => req(input, init) });
    const owner = createLogIdentity();
    const genesis = await createLog(host, {
      creator: owner,
      creatorAccountId: h.account!,
    });
    const app = await LogApplicationSession.open({
      genesis,
      identity: owner,
      host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
    });
    await app.sync();
    await app.setOpenRole("writer");

    const aiMock = vi.fn(async (model: string, input: Record<string, unknown>) => {
      if (model.includes("bge")) {
        const texts = (input.text as string[]) ?? [];
        return { data: texts.map(() => [0.1, 0.2, 0.3, 0.4]) };
      }
      if (model.includes("whisper")) {
        return { text: "Buy oat milk and apples.", transcription_info: { language: "en" } };
      }
      // Decision or JSON chat
      const msgs = (input.messages as Array<{ role: string; content: string }>) ?? [];
      const joined = msgs.map(m => m.content).join("\n");
      if (joined.includes("deterministic decision")) {
        return {
          choices: [{
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                priority: { choice: "urgent", confidence: 0.94, reason: "Outage mentioned." },
                needsReply: { value: true, confidence: 0.9, reason: "Customer asked a question." },
                quality: { score: 8.5, confidence: 0.88, reason: "Clear report." },
              }),
            },
          }],
          usage: { prompt_tokens: 180, completion_tokens: 60 },
        };
      }
      if (joined.includes("BAD_JSON_TEST")) {
        return { choices: [{ finish_reason: "stop", message: { content: "no JSON here" } }], usage: { prompt_tokens: 20, completion_tokens: 5 } };
      }
      if (joined.includes("BIG_CONTEXT_TEST")) {
        return {
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ ok: true, summary: "Large doc analyzed" }) } }],
          usage: { prompt_tokens: 64_000, completion_tokens: 4_000 },
        };
      }
      return {
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ items: ["milk", "eggs"] }) } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      };
    });

    await inDO(h.id, t => {
      t.env = { ...t.env, AI: { run: aiMock } };
    });

    try {
      // Disabled by default
      const kit = createPageAi({
        base,
        fetch: (input, init) => {
          const { credentials: _credentials, ...rest } = init ?? {};
          return req(String(input), {
            ...rest,
            headers: { ...(rest.headers as Record<string, string> | undefined), Origin: origin },
          });
        },
      });
      expect(await kit.status()).toMatchObject({ available: false, reason: "disabled" });

      // Free plan cannot enable Page AI Compute
      await expect(upsertPageAiConfig(env, h.account!, h.id, { enabled: true })).rejects.toMatchObject({
        status: 402,
        code: "quota_exceeded",
      });

      // Upgrade to Pro and enable via Account REST API (`/api/account/page-ai/:pageId`)
      await applyPlanToAccount(env, h.account!, "pro");
      const putRes = await route(new Request(`${BASE}/api/account/page-ai/${h.id}`, {
        method: "PUT",
        headers: {
          Cookie: h.session!,
          Origin: BASE,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          provider: "workers-ai",
          callerPolicy: "owner_only",
          dailyUnitCap: 9,
          tasks: { chat: true, decide: true, embed: true, audio: true },
        }),
      }), env);
      expect(putRes.status, await putRes.clone().text()).toBe(200);

      // Status reports available & capabilities
      const status = await kit.status();
      expect(status).toMatchObject({
        available: true,
        provider: "workers-ai",
        callerPolicy: "owner_only",
        dailyUnitCap: 9,
        remainingToday: 9,
      });

      // 1. Structured JSON chat (1 unit)
      const jsonOut = await kit.json({ prompt: "Extract groceries: milk and eggs" });
      expect(jsonOut).toMatchObject({ ok: true, task: "chat", unitsCharged: 1, json: { items: ["milk", "eggs"] } });

      // 1b. Live SSE streaming (`chatStream`) via Workers AI
      const streamedEvents: Array<Record<string, unknown>> = [];
      const streamFinal = await kit.chatStream(
        { prompt: "Stream groceries: milk and eggs" },
        ev => streamedEvents.push(ev),
      );
      expect(streamFinal).toMatchObject({ ok: true, task: "chat", unitsCharged: 1 });
      expect(streamedEvents.some(e => e.type === "start")).toBe(true);
      expect(streamedEvents.some(e => e.type === "delta")).toBe(true);
      expect(streamedEvents.some(e => e.type === "done")).toBe(true);

      // Roster (`GET _tendril/agents`) surfaces `page_ai` & `cloud_agents` cleanly
      const rosterRes = await req(`${base}_tendril/agents`);
      expect(rosterRes.status).toBe(200);
      const roster = await rosterRes.json<{ page_ai: { enabled: boolean; provider: string }; cloud_agents: unknown[]; cloud_agents_dashboard: string }>();
      expect(roster.page_ai).toMatchObject({ enabled: true, provider: "workers-ai" });
      expect(Array.isArray(roster.cloud_agents)).toBe(true);
      expect(roster.cloud_agents_dashboard).toContain("/dashboard/cloud-agents");

      // 2. Multi-question decision model (1 unit)
      const decideOut = await kit.decide({
        input: "Production API is returning 500s — can someone look now?",
        questions: {
          priority: { type: "choice", instructions: "Pick urgency", options: ["low", "normal", "urgent"] },
          needsReply: { type: "bool", instructions: "Does the author expect a reply?" },
          quality: { type: "score", instructions: "Rate report clarity 0-10", min: 0, max: 10 },
        },
      });
      expect(decideOut.ok).toBe(true);
      expect(decideOut.unitsCharged).toBe(1);
      expect(decideOut.answers).toMatchObject({
        priority: { type: "choice", choice: "urgent" },
        needsReply: { type: "bool", value: true },
        quality: { type: "score", score: 8.5 },
      });

      // 3. Embeddings for sqlite-vec (1 unit)
      const embOut = await kit.embed(["chronolog", "tendriller"]);
      expect(embOut).toMatchObject({ ok: true, dimensions: 4, unitsCharged: 1 });
      expect(embOut.embeddings).toHaveLength(2);

      // 4. Audio transcription (1 unit)
      const audioOut = await kit.transcribe(new Uint8Array([1, 2, 3, 4, 5]), { mimeType: "audio/webm" });
      expect(audioOut).toMatchObject({ ok: true, text: "Buy oat milk and apples.", language: "en", unitsCharged: 1 });

      // 5. Large 64k-input / 4k-output call scales proportionally (4 units -> protects margin!)
      const bigOut = await kit.json({ prompt: "BIG_CONTEXT_TEST" });
      expect(bigOut.unitsCharged).toBe(4);

      // Total billed so far = 1 (json) + 1 (stream) + 1 (decide) + 1 (embed) + 1 (audio) + 4 (big) = 9 units
      const entAfter = await getAccountEntitlements(env, h.account!);
      expect(entAfter.usage.cloudAgentTurns).toBe(9);

      // Daily cap (9/9) is now reached -> next call is blocked with 429!
      await expect(kit.embed(["over daily cap"])).rejects.toMatchObject({
        status: 429,
        code: "page_ai_daily_cap_exceeded",
      });

      // Caller policy `owner_only` blocks another signed-in visitor
      const visitor = crypto.randomUUID();
      const visitorSecret = crypto.randomUUID();
      const visitorHash = await sha256Hex(visitorSecret);
      await env.ACCOUNTS.prepare("INSERT INTO accounts(id, created_at, email) VALUES (?, ?, ?)").bind(visitor, Date.now(), `${visitor}@example.test`).run();
      await inDO(h.id, t => t.db.run(
        "INSERT INTO page_sessions(hash, account_id, role, expires_at) VALUES (?, ?, ?, ?)",
        visitorHash, visitor, "guest", t.now() + 60_000,
      ));
      const denied = await req(`${base}_tendril/ai/chat`, {
        method: "POST",
        headers: { Cookie: `__Host-tendril=${visitorSecret}`, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hello" }),
      });
      expect(await errorCode(denied)).toBe("caller_not_permitted");

      // A change keeps what it does not name, and a model that ran is paid for though its answer is not JSON
      expect(await upsertPageAiConfig(env, h.account!, h.id, { dailyUnitCap: 20, callerPolicy: "members", allowModelOverride: false }))
        .toMatchObject({ daily_unit_cap: 20, caller_policy: "members", allow_model_override: false });
      expect(await upsertPageAiConfig(env, h.account!, h.id, { callerPolicy: "owner_only" }))
        .toMatchObject({ daily_unit_cap: 20, caller_policy: "owner_only", allow_model_override: false });
      await expect(kit.json({ prompt: "BAD_JSON_TEST" })).rejects.toMatchObject({ code: "invalid_json_output" });
      expect((await getAccountEntitlements(env, h.account!)).usage.cloudAgentTurns).toBe(10);
      expect(await kit.status()).toMatchObject({ unitsUsedToday: 10 });

      // BYOK mode (`openai-compatible`): runs against owner's encrypted key with 0 hosted units charged!
      await saveAccountLlmKey(env, h.account!, {
        provider: "openai-compatible",
        apiKey: "sk-byok-test-secret-key-9999",
        baseUrl: "https://llm.example.test/v1",
      });
      await upsertPageAiConfig(env, h.account!, h.id, {
        enabled: true,
        provider: "openai-compatible",
        chatModel: "custom-frontier-model",
        embedModel: "custom-embed-model",
        callerPolicy: "owner_only",
        dailyUnitCap: 50,
      });
      // The page's own key is what its owner chose: a caller may not move the cost to hosted units
      const moved = await req(`${base}_tendril/ai/chat`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hello", provider: "workers-ai" }),
      });
      expect(await errorCode(moved)).toBe("model_override_disabled");

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/embeddings")) {
          return new Response(JSON.stringify({ data: [{ embedding: [0.9, 0.8, 0.7] }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected BYOK fetch URL: ${u}`);
      });

      const beforeByokUsage = (await getAccountEntitlements(env, h.account!)).usage.cloudAgentTurns;
      const byokEmbed = await kit.embed(["hello byok"]);
      expect(byokEmbed).toMatchObject({ ok: true, provider: "openai-compatible", isByok: true, unitsCharged: 0, dimensions: 3 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // Confirm 0 hosted units were billed for BYOK calls!
      expect((await getAccountEntitlements(env, h.account!)).usage.cloudAgentTurns).toBe(beforeByokUsage);

      // Delegatable `account_action` (`page.ai.configure`) executes for trusted agents & returns reviewUrl for scoped
      const actionRes = await submitAgentAction(
        env,
        { kind: "agent", id: h.agent.id, principal: `agent:${h.agent.id}`, accountId: h.account!, label: h.agent.handle, delegation: "trusted" },
        { action: "page.ai.configure", params: { pageId: h.id, enabled: true, provider: "workers-ai", callerPolicy: "members", dailyUnitCap: 75 } },
      );
      expect(actionRes.body).toMatchObject({ state: "completed", result: { pageId: h.id, config: { caller_policy: "members", daily_unit_cap: 75 } } });

      // Dashboard renders Page AI Compute section + Billing dashboard renders Hosted AI compute meter
      const dashRes = await route(new Request(`${BASE}/dashboard/cloud-agents`, {
        headers: { Cookie: h.session! },
      }), env);
      expect(dashRes.status).toBe(200);
      expect(await dashRes.text()).toContain("Page AI Compute API");

      const billingRes = await route(new Request(`${BASE}/dashboard/billing`, {
        headers: { Cookie: h.session! },
      }), env);
      expect(billingRes.status).toBe(200);
      expect(await billingRes.text()).toContain("Hosted AI compute units");

      // Polar PAYG overage sync emits `cloud_ai_units` chunk when over 500 Pro allowance
      const polarEvents: unknown[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/v1/events/ingest")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { events?: unknown[] };
          polarEvents.push(...(parsed.events ?? []));
          return new Response(JSON.stringify({ inserted: parsed.events?.length ?? 0 }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      });
      await env.ACCOUNTS.prepare("UPDATE accounts SET payg_enabled = 1, payg_spend_cap_cents = 5000 WHERE id = ?").bind(h.account!).run();
      await env.ACCOUNTS.prepare("UPDATE usage_periods SET cloud_agent_turns = 560 WHERE account_id = ?").bind(h.account!).run();
      const syncOut = await reconcileBillingAndUsage({ ...env, POLAR_ACCESS_TOKEN: "polar_test_tok" });
      expect(syncOut.flushedEvents).toBeGreaterThanOrEqual(1);
      // 60 units over: one event for each full chunk of 25, named by the total it brings the month to
      expect(polarEvents.filter(e => (e as { name?: string }).name === "cloud_ai_units").map(e => {
        const event = e as { external_id: string; metadata: { units: number } };
        return [event.metadata.units, event.external_id.split(":").at(-1)];
      })).toEqual([[25, "25"], [25, "50"]]);

      // Paranoid mode immediately disables Page AI Compute
      await app.setAdmissionMode("approval");
      expect(await kit.status()).toMatchObject({ available: false, reason: "paranoid_mode" });
      const paranoidPost = await req(`${base}_tendril/ai/chat`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "blocked" }),
      });
      expect(await errorCode(paranoidPost)).toBe("paranoid_mode");

      // Offline graceful degradation in kit helper
      const offlineKit = createPageAi({
        base,
        fetch: async () => { throw new Error("network down"); },
      });
      expect(await offlineKit.status()).toEqual({ available: false, reason: "offline" });

      expect(await deletePageAiConfig(env, h.account!, h.id)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
