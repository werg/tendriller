import type { Env } from "../env";

/**
 * The name a person appears under on pages (docs/MEMBERSHIP.md "Names"). An account keeps the name
 * it confirmed last, anywhere (`accounts.display_name`); before it confirms one, its sign-in
 * profile's name (`identities.profile_name`) pre-fills the name line, else its provider handle
 * (never an email address). Which name, if any, a page shows is that page's choice
 * (log-service.ts `PageNameChoice`): the account's, one for that page only, or none (anonymous).
 */

/** The longest name, in UTF-16 code units (Chronolog's `MAX_DISPLAY_NAME`). */
export const MAX_NAME = 64;

/** A name a person may use: 1 to 64 characters, not only spaces, no control characters (Chronolog's `validDisplayName`). */
export function validName(name: unknown): name is string {
  // eslint-disable-next-line no-control-regex
  return typeof name === "string" && name.length > 0 && name.length <= MAX_NAME && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);
}

export interface AccountName {
  /** The name the person confirmed last; null: none yet. */
  readonly confirmed: string | null;
  /** What the name line offers: the confirmed name, else the profile's name, else the provider handle. */
  readonly suggested: string | null;
}

/** The account's confirmed name and what the name line pre-fills. */
export async function accountName(env: Env, accountId: string): Promise<AccountName> {
  if (!env.ACCOUNTS) return { confirmed: null, suggested: null };
  const row = await env.ACCOUNTS.prepare("SELECT display_name FROM accounts WHERE id = ?").bind(accountId)
    .first<{ display_name: string | null }>().catch(() => null);
  const confirmed = validName(row?.display_name) ? row!.display_name : null;
  if (confirmed !== null) return { confirmed, suggested: confirmed };
  const ids = await env.ACCOUNTS.prepare("SELECT provider, login, profile_name FROM identities WHERE account_id = ? ORDER BY created_at")
    .bind(accountId).all<{ provider: string; login: string; profile_name: string | null }>().catch(() => ({ results: [] }));
  const profile = ids.results.find(r => validName(r.profile_name))?.profile_name ?? null;
  // A provider handle (GitHub's login), never an email address
  const handle = ids.results.find(r => r.provider === "github" && validName(r.login) && !r.login.includes("@"))?.login ?? null;
  return { confirmed: null, suggested: profile ?? handle };
}

/** Confirm the account's name (null forgets it): the name its devices carry into pages. */
export async function setAccountName(env: Env, accountId: string, name: string | null): Promise<void> {
  if (!env.ACCOUNTS) return;
  if (name !== null && !validName(name)) throw Object.assign(new Error("PAGE_NAME_INVALID"), { code: "PAGE_NAME_INVALID" });
  await env.ACCOUNTS.prepare("UPDATE accounts SET display_name = ? WHERE id = ?").bind(name === null ? null : name.trim(), accountId).run();
}
