// The browsers an account signs in with: one random id per browser and account, kept in a cookie, so
// signing in again keeps it and another account gets another. A page's object notes it with the
// sign-ins it hands out and the device keys it attests (device-browsers.ts); the account's person
// alone reads it, to end one browser's sign-ins and find what it holds on their pages.
import type { Env } from '../env';
import { sha256Hex } from '../ids';
import { usesPlainHttpLoopback } from './local-auth';
import { randomToken } from './oauth-support';

const DAY = 86_400_000;
const SESSION_DAYS = 30;
/** Longer than an account sign-in and a page sign-in made on its last day: nothing names the browser after that. */
const KEPT_DAYS = 90;
const COOKIE_SECONDS = 400 * 86_400;

const cookieName = (env: Env) => (usesPlainHttpLoopback(env) ? 'tendriller_browser' : '__Host-tendriller-browser');
const readBrowserCookie = (req: Request, env: Env): string | null =>
  new RegExp(`(?:^|;\\s*)${cookieName(env)}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get('Cookie') ?? '')?.[1] ?? null;
const browserIdOf = async (token: string, accountId: string) => (await sha256Hex(`${token}/${accountId}`)).slice(0, 32);

/** Sign `accountId` in on this browser: stores the session and returns the browser's cookie, to set beside the session's. */
export async function openAccountSession(req: Request, env: Env, accountId: string, session: string): Promise<string> {
  const now = Date.now(), db = env.ACCOUNTS;
  let token = readBrowserCookie(req, env) ?? randomToken(), id = await browserIdOf(token, accountId);
  const ended = await db.prepare('SELECT 1 FROM account_browsers WHERE account_id=? AND browser_id=? AND ended_at IS NOT NULL').bind(accountId, id).first();
  // Its person ended this browser's sign-ins: signing in again starts over
  if (ended) { token = randomToken(); id = await browserIdOf(token, accountId); }
  await db.batch([
    db.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at, browser_id) VALUES (?, ?, ?, ?, ?)')
      .bind(await sha256Hex(session), accountId, now, now + SESSION_DAYS * DAY, id),
    db.prepare('INSERT INTO account_browsers (account_id, browser_id, seen_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET seen_at = excluded.seen_at').bind(accountId, id, now),
    db.prepare('DELETE FROM account_browsers WHERE account_id=? AND seen_at<?').bind(accountId, now - KEPT_DAYS * DAY),
  ]);
  return `${cookieName(env)}=${token}; Path=/; ${usesPlainHttpLoopback(env) ? '' : 'Secure; '}HttpOnly; SameSite=Lax; Max-Age=${COOKIE_SECONDS}`;
}

/**
 * End the account's sign-ins on one browser, or (`browser` null: nobody noted which it is) on every
 * browser but `keep`. Pages read this with the account at each request (access.ts `pagePolicy`), so
 * page sign-ins made there end at once too, on other people's pages as well.
 */
export async function endBrowserSignIns(env: Env, accountId: string, browser: string | null, keep: string | null): Promise<void> {
  const db = env.ACCOUNTS, now = Date.now();
  const which = browser === null ? 'browser_id IS NOT ?' : 'browser_id = ?', value = browser ?? keep;
  await db.batch([
    // An id not on the list yet (a page's note outlived it) ends as well
    ...(browser === null ? [] : [db.prepare('INSERT INTO account_browsers (account_id, browser_id, seen_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').bind(accountId, browser, now)]),
    db.prepare(`UPDATE account_browsers SET ended_at=?, seen_at=? WHERE account_id=? AND ${which} AND ended_at IS NULL`).bind(now, now, accountId, value),
    db.prepare(`DELETE FROM sessions WHERE account_id=? AND ${which}`).bind(accountId, value),
    db.prepare(`DELETE FROM page_codes WHERE account_id=? AND ${which}`).bind(accountId, value),
  ]);
}

/**
 * SQL that is true when a page sign-in's browser was ended: `account` and `browser` name the bound
 * parameters. A page sign-in from before browsers had ids counts as ended once any was.
 */
export const browserEndedSql = (account: string, browser: string) =>
  `(${browser} IS NOT NULL AND EXISTS(SELECT 1 FROM account_browsers b WHERE b.account_id=${account} AND b.ended_at IS NOT NULL AND (b.browser_id=${browser} OR ${browser}='')))`;
