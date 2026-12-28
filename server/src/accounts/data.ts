import type { Env } from "../env";
import { deleteAccountCloudAgents } from "../cloud-agents/service";
import { serviceSession } from "./auth";
import { sessionCookieHeader } from "./local-auth";
import { errorResponse, HttpError, readBody } from "../http";
import { publicBase } from "../urls";
import { storedFileObject } from "../shared-files";
import { announceTeamRoster, bumpTeamRoster } from "../team-roster";

type FileRow = { hash: string; size: number };
type TendrilExport = { id: string; stored_files: FileRow[]; [key: string]: unknown };

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}

function stub(env: Env, id: string): DurableObjectStub { return env.TENDRIL.get(env.TENDRIL.idFromName(id)); }
function accountRequest(account: string, path: string, method = "GET"): Request {
  return new Request(`https://tendril.internal/account/${path}`, { method, headers: { "x-account-id": account } });
}

export async function deleteAccountWithChecks(env: Env, account: string, confirm: string): Promise<void> {
  if (confirm !== "DELETE") throw new HttpError(400, "bad_request", "Type DELETE to confirm.");
  const activeSub = await env.ACCOUNTS.prepare(
    "SELECT status, cancel_at_period_end FROM subscriptions WHERE account_id = ? AND status IN ('active', 'trialing', 'past_due') AND COALESCE(cancel_at_period_end, 0) = 0",
  ).bind(account).first<{ status: string; cancel_at_period_end: number }>().catch(() => null);
  if (activeSub) {
    throw new HttpError(409, "active_subscription", "Cancel your active subscription in Billing before deleting your account so you are not billed again.");
  }
  // Bus-factor protection: never silently destroy a Team when a personal account is deleted.
  const now = Date.now();
  const managedTeams = await env.ACCOUNTS.prepare(
    `SELECT t.id, t.slug, t.name
     FROM teams t
     JOIN team_members tm ON tm.team_id = t.id
     WHERE tm.account_id = ? AND tm.role IN ('owner', 'admin') AND (tm.expires_at IS NULL OR tm.expires_at > ?)`,
  ).bind(account, now).all<{ id: string; slug: string; name: string }>().catch(() => ({ results: [] }));
  const handoffs: Array<{ teamId: string; successor: string }> = [];
  for (const team of managedTeams.results ?? []) {
    const otherAdmin = await env.ACCOUNTS.prepare(
      `SELECT account_id FROM team_members
       WHERE team_id = ? AND account_id != ? AND role IN ('owner', 'admin') AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, joined_at ASC LIMIT 1`,
    ).bind(team.id, account, now).first<{ account_id: string }>();
    if (!otherAdmin) {
      throw new HttpError(
        409,
        "sole_team_admin",
        `You are the only admin of team @${team.slug} (${team.name}). Promote another teammate to admin or delete the team before deleting your personal account.`,
      );
    }
    handoffs.push({ teamId: team.id, successor: otherAdmin.account_id });
  }
  // Hand off created_by_account and team-owned pages' owner_account to a surviving team admin
  // so deleting this personal account NEVER cascades onto the team or wipes team pages.
  for (const { teamId, successor } of handoffs) {
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare("UPDATE team_members SET role='owner', expires_at=NULL WHERE team_id=? AND account_id=? AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id=? AND account_id!=? AND role='owner' AND expires_at IS NULL)")
        .bind(teamId, successor, teamId, account),
      env.ACCOUNTS.prepare("UPDATE teams SET created_by_account = ?, updated_at = ? WHERE id = ? AND created_by_account = ?")
        .bind(successor, now, teamId, account),
      env.ACCOUNTS.prepare("UPDATE tendrils SET owner_account = ? WHERE owner_team_id = ? AND owner_account = ?")
        .bind(successor, teamId, account),
    ]);
  }
  // Also hand off any team created by this account where they are no longer an admin.
  const createdTeams = await env.ACCOUNTS.prepare(
    "SELECT id FROM teams WHERE created_by_account = ?",
  ).bind(account).all<{ id: string }>().catch(() => ({ results: [] }));
  for (const team of createdTeams.results ?? []) {
    const successor = await env.ACCOUNTS.prepare(
      `SELECT account_id FROM team_members
       WHERE team_id = ? AND account_id != ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, joined_at ASC LIMIT 1`,
    ).bind(team.id, account, now).first<{ account_id: string }>();
    if (successor) {
      await env.ACCOUNTS.batch([
        env.ACCOUNTS.prepare("UPDATE teams SET created_by_account = ?, updated_at = ? WHERE id = ?").bind(successor.account_id, now, team.id),
        env.ACCOUNTS.prepare("UPDATE tendrils SET owner_account = ? WHERE owner_team_id = ? AND owner_account = ?").bind(successor.account_id, team.id, account),
      ]);
    }
  }

  await env.ACCOUNTS.prepare("UPDATE accounts SET deleting_at = COALESCE(deleting_at, ?) WHERE id = ?")
    .bind(now, account).run();
  // Their storage is outside D1, where the account row's cascade cannot reach it
  await deleteAccountCloudAgents(env, account);
  // Delete ONLY personal tendrils; team-owned pages survive independently!
  const rows = await env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE owner_account = ? AND owner_team_id IS NULL").bind(account).all<{ id: string }>();
  const results = await Promise.allSettled(rows.results.map(async row => {
    const response = await stub(env, row.id).fetch(accountRequest(account, "delete", "POST"));
    if (!response.ok) throw new Error(`Deletion failed for ${row.id}`);
  }));
  if (results.some(result => result.status === "rejected")) {
    throw new HttpError(503, "retry", "Some tendrils could not be deleted. Retry account deletion.");
  }
  // The account's teams (its memberships go with it): their rosters change in the same batch
  const rosterTeams = await env.ACCOUNTS.prepare(
    "SELECT DISTINCT t.id, t.home_tendril_id AS home FROM teams t JOIN team_members tm ON tm.team_id = t.id WHERE tm.account_id = ?",
  ).bind(account).all<{ id: string; home: string | null }>().catch(() => ({ results: [] as { id: string; home: string | null }[] }));
  await env.ACCOUNTS.batch([
    ...(rosterTeams.results ?? []).map(team => bumpTeamRoster(env, team.id)),
    env.ACCOUNTS.prepare('DELETE FROM page_session_revocations WHERE account_id=?').bind(account),
    // Demo turns hold replies, under no foreign key
    env.ACCOUNTS.prepare('DELETE FROM cloud_agent_turns WHERE account_id=?').bind(account),
    env.ACCOUNTS.prepare("DELETE FROM accounts WHERE id = ?").bind(account),
  ]);
  await Promise.all((rosterTeams.results ?? []).map(team => announceTeamRoster(env, team)));
}

export async function accountData(req: Request, env: Env, url: URL): Promise<Response> {
  const isDelete = url.pathname === "/dashboard/delete" && req.method === "POST";
  const session = await serviceSession(req, env, false, isDelete);
  if (!session) return errorResponse(401, "unauthorized", "Sign in first");
  const account = session.accountId;
  if (url.pathname === "/dashboard/export" && req.method === "GET") {
    const rows = await env.ACCOUNTS.prepare("SELECT id, created_at, lifetime, state FROM tendrils WHERE owner_account = ? ORDER BY created_at")
      .bind(account).all<{ id: string; created_at: number; lifetime: string; state: string }>();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const put = (value: string) => controller.enqueue(encoder.encode(value));
        try {
          put(`{"account":{"id":${JSON.stringify(account)},"email":${JSON.stringify(session.email)}},"tendrils":[`);
          let first = true;
          for (const row of rows.results) {
            const response = await stub(env, row.id).fetch(accountRequest(account, "export"));
            if (!response.ok) throw new Error(`Could not export tendril ${row.id}`);
            const data = await response.json() as TendrilExport;
            const { stored_files, ...meta } = data;
            if (!first) put(",");
            first = false;
            put(`${JSON.stringify({ ...row, ...meta }).slice(0, -1)},"files":[`);
            let firstFile = true;
            for (const file of stored_files) {
              const object = await storedFileObject(env, row.id, file.hash);
              if (!object) throw new Error(`Missing file ${file.hash}`);
              const bytes = new Uint8Array(await object.arrayBuffer());
              const content = base64(bytes);
              if (!firstFile) put(",");
              firstFile = false;
              put(JSON.stringify({ hash: file.hash, size: file.size, base64: content }));
            }
            put("]}");
          }
          put("]}");
          controller.close();
        } catch (error) { controller.error(error); }
      },
    });
    return new Response(stream, { headers: { "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": "attachment; filename=tendriller-export.json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.pathname === "/dashboard/delete" && req.method === "POST") {
    if (req.headers.get("Origin") !== new URL(publicBase(env)).origin) return errorResponse(403, "bad_origin");
    const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 4096)));
    try {
      await deleteAccountWithChecks(env, account, form.get("confirm") ?? "");
    } catch (err) {
      if (err instanceof HttpError) return errorResponse(err.status, err.code, err.message);
      throw err;
    }
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": sessionCookieHeader("", 0, env) } });
  }
  return errorResponse(404, "not_found");
}
