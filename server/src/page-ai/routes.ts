/**
 * Account REST API for configuring per-tendril stateless Page AI Compute (`/api/account/page-ai/*`).
 */
import { serviceSession } from "../accounts/auth";
import { getAccountEntitlements } from "../billing/entitlements";
import type { Env } from "../env";
import { HttpError, isPlainObject, json, readJson } from "../http";
import { TENDRIL_ID_RE } from "../ids";
import { publicBase } from "../urls";
import {
  deletePageAiConfig,
  getAccountPageAiConfig,
  listAccountPageAiConfigs,
  upsertPageAiConfig,
} from "./service";
import { DEFAULT_PAGE_AI_MODELS, PAGE_AI_CURATED_MODELS } from "./types";

function sameOrigin(req: Request, env: Env): void {
  const origin = req.headers.get("Origin");
  if (!origin || origin !== publicBase(env)) {
    throw new HttpError(403, "bad_origin", "Request must originate from this service.");
  }
}

async function requireAccount(req: Request, env: Env, mutating: boolean): Promise<{ accountId: string }> {
  if (mutating) sameOrigin(req, env);
  const session = await serviceSession(req, env, true, !mutating);
  if (!session) throw new HttpError(401, "auth_required", "Sign in to manage Page AI Compute.");
  return { accountId: session.accountId };
}

/** Route `/api/account/page-ai` and `/api/account/page-ai/:pageId`. */
export async function routeAccountPageAi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const mutating = req.method !== "GET" && req.method !== "HEAD";
  const { accountId } = await requireAccount(req, env, mutating);

  if (path === "/api/account/page-ai") {
    if (req.method !== "GET") throw new HttpError(405, "method_not_allowed");
    const [configs, ent] = await Promise.all([
      listAccountPageAiConfigs(env, accountId),
      getAccountEntitlements(env, accountId),
    ]);
    return json({
      configs,
      defaults: DEFAULT_PAGE_AI_MODELS,
      models: PAGE_AI_CURATED_MODELS,
      plan: ent.plan,
      byokAllowed: ent.quotas.cloudAgentByok,
      hostedUnitsPerMonth: ent.quotas.cloudAgentHostedTurnsPerMonth,
      hostedUnitsUsed: ent.usage.cloudAgentTurns,
    });
  }

  const match = path.match(/^\/api\/account\/page-ai\/([a-z2-7]{12})$/);
  if (match && TENDRIL_ID_RE.test(match[1]!)) {
    const pageId = match[1]!;
    if (req.method === "GET") {
      const config = await getAccountPageAiConfig(env, accountId, pageId);
      return json({ config });
    }
    if (req.method === "PUT" || req.method === "POST") {
      const body = await readJson(req, 16 * 1024);
      if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
      const config = await upsertPageAiConfig(env, accountId, pageId, {
        enabled: body.enabled,
        provider: body.provider,
        models: body.models,
        chatModel: body.chatModel ?? body.default_chat_model,
        decideModel: body.decideModel ?? body.default_decide_model,
        imageModel: body.imageModel ?? body.default_image_model,
        embedModel: body.embedModel ?? body.default_embed_model,
        audioModel: body.audioModel ?? body.default_audio_model,
        tasks: body.tasks,
        callerPolicy: body.callerPolicy ?? body.caller_policy,
        dailyUnitCap: body.dailyUnitCap ?? body.daily_unit_cap,
        allowModelOverride: body.allowModelOverride ?? body.allow_model_override,
      });
      return json({ config });
    }
    if (req.method === "DELETE") {
      const deleted = await deletePageAiConfig(env, accountId, pageId);
      if (!deleted) throw new HttpError(404, "not_found", "Page AI Compute is not configured for this tendril.");
      return json({ ok: true, deleted: pageId });
    }
    throw new HttpError(405, "method_not_allowed");
  }

  throw new HttpError(404, "not_found");
}
