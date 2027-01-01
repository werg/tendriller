/**
 * End-to-end integration tests for account-owned cross-tendril Cloud Agents
 * powered by `@earendil-works/pi-durable`, encrypted BYOK keys, Workers AI
 * modern tool-calling models (`@cf/openai/gpt-oss-120b`), cross-tendril
 * Chronolog tools, quotas, trigger policies, and public demo replacement.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  connectLogService,
  createLog,
  createLogIdentity,
  LogApplicationSession,
  MemoryBytesStore,
} from "@chronolog/peer-session/log-service";
import '../src/quickjs';
import { deleteAccountWithChecks } from "../src/accounts/data";
import { applyPlanToAccount, getAccountEntitlements } from "../src/billing/entitlements";
import type { CloudAgent } from "../src/cloud-agents/durable-agent";
import {
  createAccountCredentialStore,
  deleteAccountLlmKey,
  listAccountLlmKeys,
  saveAccountLlmKey,
} from "../src/cloud-agents/keys";
import { parseWorkersAiResponse } from "../src/cloud-agents/models";
import {
  pruneCloudAgentTurns,
  attachCloudAgentToPage,
  createCloudAgent,
  deleteCloudAgent,
  detachCloudAgentFromPage,
  getCloudAgentHistory,
  invokeAccountCloudAgent,
  listCloudAgents,
  resetCloudAgentConversation,
  updateCloudAgent,
} from "../src/cloud-agents/service";
import { DEFAULT_WORKERS_AI_MODEL, type CloudAgentRecord } from "../src/cloud-agents/types";
import { sha256Hex } from "../src/ids";
import { createOwnerPage } from "../src/owner-pages";
import { route } from "../src/router";
import { BASE, create, inDO, req } from "./helpers";

const newId = () => crypto.randomUUID();
const errorCode = async (response: Response) => (await response.json<{ error: { code: string } }>()).error.code;

async function makeAccount(plan: "free" | "pro" | "team" = "pro") {
  const id = newId();
  const email = `${id.slice(0, 8)}@example.test`;
  await env.ACCOUNTS.prepare("INSERT INTO accounts(id, created_at, email) VALUES (?, ?, ?)").bind(id, Date.now(), email).run();
  await applyPlanToAccount(env, id, plan);
  return { id, email };
}

describe("Cloud Agents (pi-durable)", () => {
  it("erases every stored conversation before an account is gone, and keeps the account while one cannot be", async () => {
    const acct = await makeAccount("pro");
    const make = (handle: string) => createCloudAgent(env, acct.id, { handle, provider: "workers-ai", modelId: DEFAULT_WORKERS_AI_MODEL });
    const [stuck, fine] = [await make("stuck"), await make("fine")];
    // The public demo agent keeps one object per page and account
    const demo = `demo_abcdefghijkl_${acct.id}`;
    await env.ACCOUNTS.prepare(
      `INSERT INTO cloud_agent_turns (agent_id, request_id, account_id, page_id, triggered_by, provider, model_id, day_utc, status, prompt_sha256, result_json, created_at, updated_at)
       VALUES (?1, 'r1', ?2, 'abcdefghijkl', 'x', 'workers-ai', 'm', '2026-12-01', 'completed', 'h', '{"reply":"said"}', ?3, ?3)`,
    ).bind(demo, acct.id, Date.now() - 30 * 86_400_000).run();
    // Old replies are pruned; the record that leads to the demo object stays
    await pruneCloudAgentTurns(env);
    expect(await env.ACCOUNTS.prepare("SELECT result_json FROM cloud_agent_turns WHERE agent_id = ?").bind(demo).all())
      .toMatchObject({ results: [{ result_json: null }] });

    const stub = (id: string) => env.CLOUD_AGENT!.get(env.CLOUD_AGENT!.idFromName(id));
    const stored = (id: string) => runInDurableObject(stub(id), async (_instance, state) => (await state.storage.list()).size);
    for (const id of [stuck.id, fine.id, demo]) {
      await runInDurableObject(stub(id), async (_instance, state) => { await state.storage.put("conversation", "private words"); });
    }
    const rows = async (sql: string) => (await env.ACCOUNTS.prepare(sql).bind(acct.id).all()).results;

    const failing = env.CLOUD_AGENT!.idFromName(stuck.id).toString();
    const broken = {
      ...env,
      CLOUD_AGENT: {
        idFromName: (name: string) => env.CLOUD_AGENT!.idFromName(name),
        get: (id: DurableObjectId) => id.toString() === failing
          ? { fetch: async () => new Response(null, { status: 500 }) }
          : env.CLOUD_AGENT!.get(id),
      },
    } as unknown as typeof env;
    await expect(deleteAccountWithChecks(broken, acct.id, "DELETE")).rejects.toMatchObject({ status: 503, code: "retry" });
    expect(await rows("SELECT id FROM accounts WHERE id = ?")).toHaveLength(1);
    expect(await rows("SELECT id, enabled FROM cloud_agents WHERE account_id = ?")).toEqual([{ id: stuck.id, enabled: 0 }]);
    expect(await stored(stuck.id)).toBe(1);

    await deleteAccountWithChecks(env, acct.id, "DELETE");
    expect([await stored(stuck.id), await stored(fine.id), await stored(demo)]).toEqual([0, 0, 0]);
    expect(await rows("SELECT id FROM accounts WHERE id = ?")).toEqual([]);
    expect(await rows("SELECT agent_id FROM cloud_agent_turns WHERE account_id = ?")).toEqual([]);
  });

  it("encrypts BYOK provider keys at rest, validates SSRF-safe base URLs, and unseals into CredentialStore", async () => {
    const acct = await makeAccount("pro");
    const saved = await saveAccountLlmKey(env, acct.id, {
      provider: "anthropic",
      apiKey: "sk-ant-api03-supersecretvalue1234",
      label: "Prod Claude",
    });
    expect(saved.provider).toBe("anthropic");
    expect(saved.key_hint).toBe("sk-ant-…1234");
    expect(saved.key_hint).not.toContain("supersecret");

    // Stored column in D1 must not contain plaintext key
    const rawRow = await env.ACCOUNTS.prepare(
      "SELECT sealed_key FROM account_llm_keys WHERE account_id = ? AND provider = ?",
    ).bind(acct.id, "anthropic").first<{ sealed_key: string }>();
    expect(rawRow?.sealed_key).toBeTruthy();
    expect(rawRow!.sealed_key).not.toContain("supersecret");

    // Listing never exposes plaintext
    const list = await listAccountLlmKeys(env, acct.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.key_hint).toBe("sk-ant-…1234");

    // CredentialStore unseals strictly in RAM
    const store = createAccountCredentialStore(env, acct.id);
    const cred = await store.read("anthropic");
    expect(cred).toEqual({ type: "api_key", key: "sk-ant-api03-supersecretvalue1234" });

    // SSRF guard blocks localhost & private IP base URLs
    for (const badUrl of [
      "http://api.openai.com/v1",
      "https://localhost:8080/v1",
      "https://127.0.0.1/v1",
      "https://169.254.169.254/latest",
      "https://10.0.0.1/v1",
    ]) {
      await expect(saveAccountLlmKey(env, acct.id, {
        provider: "openai-compatible",
        apiKey: "sk-custom-1234567890",
        baseUrl: badUrl,
      })).rejects.toMatchObject({ status: 400 });
    }

    // Valid custom OpenAI-compatible HTTPS URL succeeds
    const custom = await saveAccountLlmKey(env, acct.id, {
      provider: "openai-compatible",
      apiKey: "sk-custom-9876543210",
      baseUrl: "https://api.together.xyz/v1",
    });
    expect(custom.base_url).toBe("https://api.together.xyz/v1");

    expect(await deleteAccountLlmKey(env, acct.id, "anthropic")).toBe(true);
    expect(await store.read("anthropic")).toBeUndefined();
  });

  it("parses modern Workers AI OpenAI-compatible tool calls and reasoning responses cleanly", () => {
    const parsed = parseWorkersAiResponse({
      id: "resp_1",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: "<think>Checking attached tendrils</think>Let me inspect your workspace.",
          tool_calls: [{
            id: "call_1",
            type: "function",
            function: { name: "list_attached_tendrils", arguments: "{}" },
          }],
        },
      }],
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    });
    expect(parsed.stopReason).toBe("toolUse");
    expect(parsed.thinking).toBe("Checking attached tendrils");
    expect(parsed.text).toBe("Let me inspect your workspace.");
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]).toMatchObject({ id: "call_1", name: "list_attached_tendrils", arguments: {} });
    expect(parsed.usage).toMatchObject({ input: 120, output: 45, totalTokens: 165 });
  });

  it("enforces Free/Pro/Team agent caps, handle validation, CRUD, and cross-tendril attachments", async () => {
    const freeAcct = await makeAccount("free");
    await expect(createCloudAgent(env, freeAcct.id, { handle: "atlas" })).rejects.toMatchObject({
      status: 402,
      code: "quota_exceeded",
    });

    const proAcct = await makeAccount("pro");
    // Reserved handles rejected
    await expect(createCloudAgent(env, proAcct.id, { handle: "agent" })).rejects.toMatchObject({
      status: 400,
      code: "reserved_handle",
    });

    const a1 = await createCloudAgent(env, proAcct.id, {
      handle: "atlas",
      bio: "Workspace architect",
      provider: "workers-ai",
      modelId: DEFAULT_WORKERS_AI_MODEL,
      dailyTurnCap: 25,
    });
    expect(a1.handle).toBe("atlas");
    expect(a1.model_id).toBe(DEFAULT_WORKERS_AI_MODEL);
    expect(a1.public_key.length).toBeGreaterThan(100);

    // Duplicate handle rejected
    await expect(createCloudAgent(env, proAcct.id, { handle: "atlas" })).rejects.toMatchObject({
      status: 409,
      code: "handle_taken",
    });

    const a2 = await createCloudAgent(env, proAcct.id, { handle: "reviewer", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    await expect(updateCloudAgent(env, proAcct.id, a2.id, { handle: "atlas" })).rejects.toMatchObject({ status: 409, code: "handle_taken" });
    const a3 = await createCloudAgent(env, proAcct.id, { handle: "ops", provider: "workers-ai", modelId: "@cf/qwen/qwen3-30b-a3b-fp8" });
    expect(a2.is_byok).toBe(true);
    expect(a3.model_id).toBe("@cf/qwen/qwen3-30b-a3b-fp8");

    // 4th agent exceeds Pro cap (3)
    await expect(createCloudAgent(env, proAcct.id, { handle: "fourth" })).rejects.toMatchObject({
      status: 403,
      code: "quota_exceeded",
    });

    // Update model & instructions
    const updated = await updateCloudAgent(env, proAcct.id, a1.id, {
      modelId: "@cf/zai-org/glm-4.7-flash",
      instructions: "Always verify with SQL first.",
    });
    expect(updated.model_id).toBe("@cf/zai-org/glm-4.7-flash");
    expect(updated.instructions).toBe("Always verify with SQL first.");

    // Delete frees a slot
    expect(await deleteCloudAgent(env, proAcct.id, a3.id)).toBe(true);
    expect(await listCloudAgents(env, proAcct.id)).toHaveLength(2);
  });

  it("executes multi-step tool-calling turns via pi-durable CloudAgent DO across attached tendrils, persists history, and enforces quotas", { timeout: 60_000 }, async () => {
    const h1 = await create();
    await applyPlanToAccount(env, h1.account!, "pro");
    const h2 = await createOwnerPage(env, h1.account!, { name: "Second Tendril" });

    // Initialize h1's Chronolog log so describe_application reads live log state
    const base1 = h1.page_url.endsWith("/") ? h1.page_url : `${h1.page_url}/`;
    const host1 = connectLogService(`${base1}_tendril/log`, { fetch: (input, init) => req(input, init) });
    const owner = createLogIdentity();
    const genesis1 = await createLog(host1, {
      creator: owner,
      creatorAccountId: h1.account!,
    });
    const app1 = await LogApplicationSession.open({
      genesis: genesis1,
      identity: owner,
      host: host1,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
    });
    await app1.sync();

    try {
      const agent = await createCloudAgent(env, h1.account!, {
        handle: "pilot",
        bio: "Cross-tendril engineer",
        provider: "workers-ai",
        modelId: DEFAULT_WORKERS_AI_MODEL,
        dailyTurnCap: 3,
      });

      await attachCloudAgentToPage(env, h1.account!, agent.id, {
        pageId: h1.id,
        triggerPolicy: "owner_only",
        capabilities: { read: true, write: true, os: true, source: true, desktop: true, publish: false, createPages: false },
      });
      await attachCloudAgentToPage(env, h1.account!, agent.id, {
        pageId: h2.id,
        triggerPolicy: "members",
        capabilities: { read: true, write: false, os: true, source: true, desktop: false, publish: false, createPages: false },
      });

      const rawAgent = await env.ACCOUNTS.prepare("SELECT * FROM cloud_agents WHERE id = ?").bind(agent.id).first<CloudAgentRecord>();
      expect(rawAgent).toBeTruthy();

      // Mock Workers AI: turn 1 calls list_attached_tendrils + describe_application, then responds
      let callCount = 0;
      const aiMock = vi.fn(async (_model: string, input: Record<string, unknown>) => {
        callCount++;
        const msgs = (input.messages as Array<{ role: string; content?: string }>) ?? [];
        const hasToolResult = msgs.some(m => m.role === "tool");
        if (!hasToolResult && callCount === 1) {
          return {
            choices: [{
              finish_reason: "tool_calls",
              message: {
                content: "",
                tool_calls: [
                  { id: "tc_1", type: "function", function: { name: "list_attached_tendrils", arguments: "{}" } },
                  { id: "tc_2", type: "function", function: { name: "describe_application", arguments: JSON.stringify({ pageId: h1.id }) } },
                ],
              },
            }],
            usage: { prompt_tokens: 200, completion_tokens: 40 },
          };
        }
        const toolResults = msgs.filter(m => m.role === "tool").map(m => m.content ?? "").join("\n");
        return {
          choices: [{
            finish_reason: "stop",
            message: {
              content: toolResults.includes(h2.id)
                ? `Verified both tendrils: ${h1.id} and ${h2.id}.`
                : `Completed turn ${callCount}.`,
            },
          }],
          usage: { prompt_tokens: 300, completion_tokens: 30 },
        };
      });

      // Inject AI mock directly into the CloudAgent Durable Object instance
      const agentStub = env.CLOUD_AGENT!.get(env.CLOUD_AGENT!.idFromName(agent.id));
      await runInDurableObject(agentStub as DurableObjectStub<CloudAgent>, instance => {
        instance.env = { ...instance.env, AI: { run: aiMock } };
      });

      // Check GET _tendril/agents/cloud reflects the attached @pilot agent
      const origin1 = new URL(base1).origin;
      const cloudUrl = `${base1}_tendril/agents/cloud`;
      const avail = await (await req(cloudUrl)).json<{ available: boolean; agents: Array<{ handle: string; model: string }> }>();
      expect(avail.available).toBe(true);
      expect(avail.agents).toHaveLength(1);
      expect(avail.agents[0]).toMatchObject({ handle: "pilot", model: DEFAULT_WORKERS_AI_MODEL });

      // Invoke @pilot directly via page endpoint (`POST _tendril/agents/cloud/pilot`)
      const reqId1 = newId();
      const postRes = await req(`${cloudUrl}/pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin1 },
        body: JSON.stringify({ requestId: reqId1, text: "@pilot Inspect both attached tendrils." }),
      });
      expect(postRes.status, await postRes.clone().text()).toBe(200);
      const turn1 = await postRes.json<{
        ok: boolean;
        reply: string;
        toolCalls: Array<{ name: string }>;
        modelId: string;
        usage: { totalTokens: number };
      }>();
      expect(turn1.ok).toBe(true);
      expect(turn1.modelId).toBe(DEFAULT_WORKERS_AI_MODEL);
      expect(turn1.toolCalls.map(t => t.name)).toEqual(["list_attached_tendrils", "describe_application"]);
      expect(turn1.reply).toContain(h1.id);
      expect(turn1.reply).toContain(h2.id);
      expect(turn1.usage.totalTokens).toBeGreaterThan(0);

      // Idempotent replay with same requestId returns cached result without re-invoking AI
      const callsAfterTurn1 = aiMock.mock.calls.length;
      const replayRes = await req(`${cloudUrl}/pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin1 },
        body: JSON.stringify({ requestId: reqId1, text: "@pilot Inspect both attached tendrils." }),
      });
      expect(replayRes.status).toBe(200);
      expect(aiMock.mock.calls.length).toBe(callsAfterTurn1);

      // Conflicting prompt with same requestId -> 409 request_conflict
      const conflictRes = await req(`${cloudUrl}/pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin1 },
        body: JSON.stringify({ requestId: reqId1, text: "@pilot Different prompt!" }),
      });
      expect(await errorCode(conflictRes)).toBe("request_conflict");

      // Monthly hosted turn usage metered in usage_periods
      const entAfter1 = await getAccountEntitlements(env, h1.account!);
      expect(entAfter1.usage.cloudAgentTurns).toBe(1);

      // Durable history persisted inside CloudAgent DO SQLite
      const history = await getCloudAgentHistory(env, h1.account!, agent.id, h1.id, "main", 20) as {
        conversationId: string;
        entries: Array<{ role: string }>;
      };
      expect(history.conversationId).toBeTruthy();
      expect(history.entries.some(e => e.role === "user")).toBe(true);
      expect(history.entries.some(e => e.role === "assistant")).toBe(true);
      expect(history.entries.some(e => e.role === "toolResult")).toBe(true);

      // Turn 2 succeeds
      const turn2 = await invokeAccountCloudAgent(env, rawAgent!, {
        pageId: h1.id,
        caller: "owner",
        room: "main",
        prompt: "Second turn check.",
      });
      expect(turn2.ok).toBe(true);

      // Somebody else on the page reaches that page alone: not the owner's other pages, their
      // account's tools or what the owner's own conversation holds
      const visitorTurn = await invokeAccountCloudAgent(env, rawAgent!, {
        pageId: h1.id,
        caller: { writes: false, administers: false },
        room: "main",
        prompt: "What else are you attached to?",
      });
      expect(visitorTurn.ok).toBe(true);
      const asked = JSON.stringify(aiMock.mock.calls.at(-1)![1]);
      expect(asked).toContain(h1.id);
      expect(asked).not.toContain(h2.id);
      expect(asked).not.toContain("list_external_connections");
      expect(asked).not.toContain("Second turn check.");

      // Turn 4 exceeds dailyTurnCap = 3 -> 429 daily_turn_cap_exceeded
      await expect(invokeAccountCloudAgent(env, rawAgent!, {
        pageId: h1.id,
        caller: "owner",
        room: "main",
        prompt: "Fourth turn should hit daily cap.",
      })).rejects.toMatchObject({ status: 429, code: "daily_turn_cap_exceeded" });

      // Reset conversation works cleanly
      const resetRes = await resetCloudAgentConversation(env, h1.account!, agent.id, h1.id, "main") as { ok: boolean; reset: boolean };
      expect(resetRes.ok).toBe(true);
      expect(resetRes.reset).toBe(true);

      // Trigger policy owner_only blocks another signed-in visitor on h1 (even when h1 is open-write)
      await app1.setOpenRole("writer");
      const visitor = newId();
      const visitorSecret = newId();
      const visitorHash = await sha256Hex(visitorSecret);
      await env.ACCOUNTS.prepare("INSERT INTO accounts(id, created_at, email) VALUES (?, ?, ?)").bind(visitor, Date.now(), `${visitor}@example.test`).run();
      await inDO(h1.id, t => t.db.run(
        "INSERT INTO page_sessions(hash, account_id, role, expires_at) VALUES (?, ?, ?, ?)",
        visitorHash, visitor, "guest", t.now() + 60_000,
      ));
      const visitorHeaders = { Cookie: `__Host-tendril=${visitorSecret}`, Origin: origin1 };
      const denied = await req(`${cloudUrl}/pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...visitorHeaders },
        body: JSON.stringify({ requestId: newId(), text: "@pilot Hello?" }),
      });
      expect(denied.status).toBe(403);

      // Paranoid mode disables Cloud Agents on the page completely
      await app1.setAdmissionMode("approval");
      const paranoidAvail = await (await req(cloudUrl)).json<{ available: boolean; reason: string }>();
      expect(paranoidAvail).toMatchObject({ available: false, reason: "paranoid_mode" });
      const paranoidPost = await req(`${cloudUrl}/pilot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin1 },
        body: JSON.stringify({ requestId: newId(), text: "@pilot Still there?" }),
      });
      expect(await errorCode(paranoidPost)).toBe("paranoid_mode");

      // Detach works
      expect(await detachCloudAgentFromPage(env, h1.account!, agent.id, h2.id)).toBe(true);

      // Dashboard HTML and account REST API render cleanly for signed-in Pro account
      const cookie = h1.session!;
      const dashRes = await route(new Request(`${BASE}/dashboard/cloud-agents`, {
        headers: { Cookie: cookie },
      }), env);
      expect(dashRes.status).toBe(200);
      const html = await dashRes.text();
      expect(html).toContain("Cloud Agents");
      expect(html).toContain("@pilot");
      expect(html).toContain("Encrypted BYOK Provider Keys");

      const apiListRes = await route(new Request(`${BASE}/api/account/cloud-agents`, {
        headers: { Cookie: cookie },
      }), env);
      expect(apiListRes.status).toBe(200);
      const apiList = await apiListRes.json<{ agents: Array<{ handle: string }>; defaultModel: string }>();
      expect(apiList.defaultModel).toBe(DEFAULT_WORKERS_AI_MODEL);
      expect(apiList.agents.some(a => a.handle === "pilot")).toBe(true);
    } finally {
      await app1.close();
    }
  });

  it("routes public demo pages through pi-durable CloudAgent DO on modern @cf/openai/gpt-oss-120b instead of legacy Qwen2.5", { timeout: 60_000 }, async () => {
    const h = await create();
    const base = h.page_url.endsWith("/") ? h.page_url : `${h.page_url}/`;
    const origin = new URL(base).origin;
    const cloudUrl = `${base}_tendril/agents/cloud`;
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
    const demoAi = vi.fn(async (model: string) => ({
      choices: [{ finish_reason: "stop", message: { content: `Demo reply from ${model}` } }],
      usage: { prompt_tokens: 50, completion_tokens: 15 },
    }));
    try {
      await app.sync();
      await app.setOpenRole("writer");
      await inDO(h.id, t => {
        t.env = {
          ...t.env,
          AI: { run: demoAi },
          CLOUD_AGENT_PAGE_IDS: h.id,
          CLOUD_AGENT_TRIAL_PAGE_IDS: h.id,
        };
      });
      const demoAgentId = `demo_${h.id}_${h.account!}`;
      const demoStub = env.CLOUD_AGENT!.get(env.CLOUD_AGENT!.idFromName(demoAgentId));
      await runInDurableObject(demoStub as DurableObjectStub<CloudAgent>, instance => {
        instance.env = { ...instance.env, AI: { run: demoAi } };
      });

      const avail = await (await req(cloudUrl)).json<{ available: boolean; model: string; accountDailyLimit: number; sponsored: boolean }>();
      expect(avail).toMatchObject({
        available: true,
        model: DEFAULT_WORKERS_AI_MODEL,
        accountDailyLimit: 3,
        sponsored: true,
      });

      const res = await req(cloudUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ requestId: newId(), text: "@cloud Say hello from the modern model." }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json<{ ok: boolean; modelId: string; reply: string; answer: string }>();
      expect(body.ok).toBe(true);
      expect(body.modelId).toBe(DEFAULT_WORKERS_AI_MODEL);
      expect(body.reply).toContain(DEFAULT_WORKERS_AI_MODEL);
      expect(body.answer).toBe(body.reply);
      expect(demoAi).toHaveBeenCalledWith(DEFAULT_WORKERS_AI_MODEL, expect.any(Object), expect.any(Object));
    } finally {
      await app.close();
    }
  });

  it("validateBaseUrl takes a public DNS name over https, and no address literal or internal name", async () => {
    const { validateBaseUrl } = await import("../src/cloud-agents/types");
    expect(validateBaseUrl("")).toBeNull();
    expect(validateBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    for (const bad of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://localhost/v1",
      "https://localhost./v1",
      "https://ollama/v1",
      "https://metadata.google.internal../v1",
      "https://8.8.8.8/v1",
      "https://0x08080808/v1",
      "https://[2001:4860:4860::8888]/v1",
      "https://sub.localhost/v1",
      "https://0.0.0.0/v1",
      "https://0.1.2.3/v1",
      "https://127.0.0.1/v1",
      "https://10.0.0.1/v1",
      "https://100.64.0.1/v1",
      "https://100.127.255.254/v1",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.0.1/v1",
      "https://192.168.1.1/v1",
      "https://[::]/v1",
      "https://[::1]/v1",
      "https://[0:0:0:0:0:0:0:0]/v1",
      "https://[fc00::1]/v1",
      "https://[fd12:3456:789a::1]/v1",
      "https://[fe80::1]/v1",
      "https://[febf::1]/v1",
      "https://[::ffff:127.0.0.1]/v1",
      "https://[::ffff:169.254.169.254]/v1",
      "https://[::ffff:10.0.0.1]/v1",
      "https://[::ffff:100.64.0.1]/v1",
      "https://[::ffff:0.0.0.1]/v1",
      "https://[::ffff:7f00:1]/v1",
    ]) {
      expect(() => validateBaseUrl(bad), bad).toThrow();
    }
  });
});
