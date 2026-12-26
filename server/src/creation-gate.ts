import { TENDRIL_ID_RE } from "./ids";
import type { Env } from "./env";
import { errorResponse, json } from "./http";

/**
 * Service-wide anonymous creation accounting, in D1: an hourly cap and a cap on unclaimed pages.
 * Unrelated to Chronolog's on-log `$admission`.
 */
const gateBusy = () => errorResponse(503, 'busy', 'Anonymous creation is temporarily full');
const invalidCap = () => errorResponse(503, 'unavailable', 'Admission limits are not configured');

export async function reserveAnonymousCreation(env: Env, id: string): Promise<Response> {
  if (!TENDRIL_ID_RE.test(id)) return errorResponse(400,'bad_request','Invalid tendril id');
  const hour = Number(env.PUBLIC_CREATIONS_PER_HOUR ?? 100), live = Number(env.PUBLIC_UNCLAIMED_CAP ?? 1000);
  if (![hour, live].every(cap => Number.isSafeInteger(cap) && cap >= 1)) return invalidCap();
  const db = env.ACCOUNTS, now = Date.now();
  // The check and insert share a statement; a concurrent reservation cannot take the last slot twice.
  const [, , result] = await db.batch([
    db.prepare('DELETE FROM anonymous_creations WHERE released = 1 AND ts < ?').bind(now - 2 * 86_400_000),
    db.prepare(`INSERT OR IGNORE INTO anonymous_creations(id, ts) SELECT ?, ? WHERE
      (SELECT COUNT(*) FROM anonymous_creations WHERE ts > ?) < ? AND
      (SELECT COUNT(*) FROM anonymous_creations WHERE released = 0) < ?`).bind(id, now, now - 3_600_000, hour, live),
    db.prepare('SELECT id FROM anonymous_creations WHERE id = ?').bind(id),
  ]);
  return result?.results.length ? json({ ok: true }) : gateBusy();
}

export async function releaseAnonymousCreation(env: Env, id: string): Promise<Response> {
  if (!TENDRIL_ID_RE.test(id)) return errorResponse(400,'bad_request','Invalid tendril id');
  await env.ACCOUNTS.prepare('UPDATE anonymous_creations SET released = 1 WHERE id = ? AND released = 0').bind(id).run();
  return json({ ok: true });
}

export async function reopenAnonymousCreation(env: Env, id: string): Promise<Response> {
  if (!TENDRIL_ID_RE.test(id)) return errorResponse(400,'bad_request','Invalid tendril id');
  const live = Number(env.PUBLIC_UNCLAIMED_CAP ?? 1000);
  if (!Number.isSafeInteger(live) || live < 1) return invalidCap();
  const db = env.ACCOUNTS;
  const [, status] = await db.batch<{ released: number }>([
    db.prepare(`UPDATE anonymous_creations SET released = 0 WHERE id = ? AND released = 1 AND
      (SELECT COUNT(*) FROM anonymous_creations WHERE released = 0) < ?`).bind(id, live),
    db.prepare('SELECT released FROM anonymous_creations WHERE id = ?').bind(id),
  ]);
  const row = status?.results[0];
  return !row ? errorResponse(404, 'not_found', 'Creation record is missing') : row.released ? gateBusy() : json({ ok: true });
}

export async function cancelAnonymousCreation(env: Env, id: string): Promise<Response> {
  if (!TENDRIL_ID_RE.test(id)) return errorResponse(400,'bad_request','Invalid tendril id');
  await env.ACCOUNTS.prepare('DELETE FROM anonymous_creations WHERE id = ? AND released = 0').bind(id).run();
  return json({ ok: true });
}

export async function statusAnonymousCreation(env: Env, id: string): Promise<Response> {
  if (!TENDRIL_ID_RE.test(id)) return errorResponse(400,'bad_request','Invalid tendril id');
  const row = await env.ACCOUNTS.prepare('SELECT released FROM anonymous_creations WHERE id = ?').bind(id).first<{ released: number }>();
  return json({ state: !row ? 'absent' : row.released ? 'released' : 'reserved' });
}
