/**
 * Owner pages API (issue #168): the dashboard's paginated, searchable page index and
 * lifecycle actions. The agent API (`/api/agent/pages`) and MCP share the same list
 * contract: `{ pages, next_cursor, total, usage }`.
 */
import type { Env } from "../env";
import { HttpError, isPlainObject, json, readBody, toErrorResponse } from "../http";
import { publicBase } from "../urls";
import { serviceSession } from "./auth";
import { requireWritesOpen } from "../service-state";
import { viewerPreferences } from "../paranoid";
import { cleanupPageCustomDomain } from "../custom-domains";
import { bulkLifecycle, lifecycleUsage, listAccountPages, listSharedPages, parseListQuery, runQuotaCheck } from "../page-lifecycle";

/** Delete a page entirely from the host (its devices keep their data). */
export async function removeOwnedPage(env: Env, accountId: string, id: string): Promise<void> {
  const owned = await env.ACCOUNTS.prepare("SELECT 1 FROM tendrils WHERE id = ? AND owner_account = ?").bind(id, accountId).first();
  if (!owned) throw new HttpError(404, "not_found", "No such page");
  await cleanupPageCustomDomain(env, id);
  const response = await env.TENDRIL.get(env.TENDRIL.idFromName(id)).fetch(new Request("https://tendril.internal/account/delete", {
    method: "POST", headers: { "x-account-id": accountId },
  }));
  await response.body?.cancel();
  if (!response.ok) throw new HttpError(502, "unavailable", "The page could not be deleted. Try again.");
}

export async function setAutoDeleteArchived(env: Env, accountId: string, enabled: boolean): Promise<void> {
  await env.ACCOUNTS.prepare("UPDATE accounts SET auto_delete_archived = ? WHERE id = ?").bind(enabled ? 1 : 0, accountId).run();
}

/** The account default for new pages: paranoid mode (owner-only; docs/design/PARANOID_MODE.md). */
export async function setDefaultParanoid(env: Env, accountId: string, enabled: boolean): Promise<void> {
  await env.ACCOUNTS.prepare("UPDATE accounts SET default_paranoid = ? WHERE id = ?").bind(enabled ? 1 : 0, accountId).run();
  viewerPreferences.delete(accountId);
}

function sameOrigin(req: Request, env: Env): void {
  if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) throw new HttpError(403, "bad_origin", "Invalid dashboard origin");
}

async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get("Content-Type") ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "Expected JSON");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await readBody(req, 16 * 1024)) || "{}"); }
  catch { throw new HttpError(400, "bad_json", "Request body is not valid JSON"); }
  if (!isPlainObject(body)) throw new HttpError(400, "bad_request");
  return body;
}

/** `/api/account/pages*` and `/api/account/settings` for a signed-in owner. Null for other paths. */
export async function routeAccountPagesApi(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/api/account/pages" && path !== "/api/account/pages/bulk" && path !== "/api/account/settings") return null;
  try {
    const session = await serviceSession(req, env);
    if (!session) throw new HttpError(401, "unauthenticated", "Sign in to the dashboard first");
    if (session.suspendedAt) throw new HttpError(403, "suspended", "Account access is limited to notices and appeals");
    const headers = { "Cache-Control": "private, no-store" };
    if (path === "/api/account/pages" && (req.method === "GET" || req.method === "HEAD")) {
      const [listing, usage, shared] = await Promise.all([
        listAccountPages(env, session.accountId, parseListQuery(url)),
        lifecycleUsage(env, session.accountId),
        listSharedPages(env, session.accountId),
      ]);
      return json({ ...listing, shared, usage }, 200, headers);
    }
    if (path === "/api/account/pages/bulk" && req.method === "POST") {
      sameOrigin(req, env);
      await requireWritesOpen(env);
      const body = await jsonBody(req);
      const action = typeof body.action === "string" ? body.action : "";
      const results = await bulkLifecycle(env, session.accountId, action, body.ids, `owner:${session.accountId}`,
        id => removeOwnedPage(env, session.accountId, id));
      return json({ action, results, usage: await lifecycleUsage(env, session.accountId) }, 200, headers);
    }
    if (path === "/api/account/settings" && (req.method === "PATCH" || req.method === "POST")) {
      sameOrigin(req, env);
      await requireWritesOpen(env);
      const body = await jsonBody(req);
      const autoDelete = body.autoDeleteArchived, paranoid = body.defaultParanoid;
      if ((autoDelete !== undefined && typeof autoDelete !== "boolean") || (paranoid !== undefined && typeof paranoid !== "boolean") || (autoDelete === undefined && paranoid === undefined)) {
        throw new HttpError(400, "bad_request", "Expected { autoDeleteArchived?: boolean, defaultParanoid?: boolean }");
      }
      if (typeof paranoid === "boolean") await setDefaultParanoid(env, session.accountId, paranoid);
      if (typeof autoDelete === "boolean") {
        await setAutoDeleteArchived(env, session.accountId, autoDelete);
        if (autoDelete) await runQuotaCheck(env, session.accountId);
      }
      return json({ usage: await lifecycleUsage(env, session.accountId) }, 200, headers);
    }
    throw new HttpError(405, "method_not_allowed");
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * Dashboard HTML forms (work without JavaScript): `/dashboard/pages/bulk` and
 * `/dashboard/settings`. Both redirect back to the same list view.
 */
export async function dashboardPagesForm(req: Request, env: Env, url: URL, accountId: string): Promise<Response | null> {
  if (req.method !== "POST" || (url.pathname !== "/dashboard/pages/bulk" && url.pathname !== "/dashboard/settings")) return null;
  try {
    sameOrigin(req, env);
    await requireWritesOpen(env);
    const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 32 * 1024)));
    const back = new URLSearchParams();
    for (const key of ["q", "state", "sort"]) { const value = form.get(key); if (value) back.set(key, value); }
    if (url.pathname === "/dashboard/settings" && form.get("setting") === "paranoid") {
      await setDefaultParanoid(env, accountId, form.get("default_paranoid") === "1");
      back.set("settings_saved", "1");
    } else if (url.pathname === "/dashboard/settings") {
      const enabled = form.get("auto_delete_archived") === "1";
      await setAutoDeleteArchived(env, accountId, enabled);
      if (enabled) await runQuotaCheck(env, accountId);
      back.set("settings_saved", "1");
    } else {
      const action = form.get("action") ?? "";
      if (action === "delete" && form.get("confirm") !== "delete") throw new HttpError(400, "confirmation_required", "Confirm deleting the selected pages");
      const results = await bulkLifecycle(env, accountId, action, form.getAll("ids"), `owner:${accountId}`, id => removeOwnedPage(env, accountId, id));
      back.set("bulk", action);
      back.set("ok", String(results.filter(r => r.ok).length));
      const failed = results.filter(r => !r.ok);
      if (failed.length) { back.set("failed", String(failed.length)); back.set("why", failed[0].error?.message.slice(0, 200) ?? ""); }
    }
    return new Response(null, { status: 303, headers: { Location: `/dashboard?${back}#pages`, "Cache-Control": "no-store" } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
