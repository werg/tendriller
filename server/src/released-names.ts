/**
 * Addresses that were given up: page names, custom domains and the IDs of deleted pages. A browser
 * keeps what a page stored under its address (files for up to a year, databases without limit), so
 * for a year an address goes back only to the account or the page that had it last.
 *
 * The database writes the rows itself, in the statement that gives a name up (migration 0050). They
 * are read here only, when somebody chooses a name.
 */
import type { Env } from "./env";

/** As long as a browser may keep a published file (`max-age` in files.ts). */
export const NAME_HOLD_MS = 365 * 86_400_000;

/**
 * Whether `name` is kept for somebody else. Ask after finding the name unbound: a release between
 * the two reads is then seen by this one.
 */
export async function heldForAnother(env: Env, name: string, accountId: string | null, pageId: string | null): Promise<boolean> {
  return await env.ACCOUNTS.prepare(
    "SELECT 1 FROM released_names WHERE name = ? AND released_at > ? AND (account_id IS NULL OR account_id IS NOT ?) AND page_id IS NOT ?",
  ).bind(name, Date.now() - NAME_HOLD_MS, accountId, pageId).first() !== null;
}
