import { accountName, setAccountName, validName } from './accounts/names';
import { HttpError, json, readJson } from './http';
import type { Tendril } from './tendril';

/**
 * Which name a person shows on this page (docs/MEMBERSHIP.md "Names"), kept by the page per
 * account: `account`, the account's confirmed name (it follows later changes); `page`, a name for
 * this page only; `anonymous`, none (others see a short alias of the device key). Absent: the
 * person has not chosen on this page yet, so its first connect shows the name line, and a join
 * carries the account's name (or the pre-filled one) until they change it.
 */
export type PageNameChoice =
  | { readonly choice: 'account' }
  | { readonly choice: 'page'; readonly name: string }
  | { readonly choice: 'anonymous' };

/** What a page's name line and joins need: the account's name, what it pre-fills, and this page's choice. */
export interface PageNameInfo {
  readonly confirmed: string | null;
  readonly suggested: string | null;
  readonly choice: PageNameChoice | null;
}

const choiceKey = (accountId: string) => `name_choice:${accountId}`;

function readChoice(t: Tendril, accountId: string): PageNameChoice | null {
  const raw = t.db.get<PageNameChoice | null>(choiceKey(accountId), null);
  if (raw?.choice === 'account' || raw?.choice === 'anonymous') return { choice: raw.choice };
  if (raw?.choice === 'page' && validName(raw.name)) return { choice: 'page', name: raw.name };
  return null;
}

/** The account's name and this page's choice for it. */
export async function pageNameInfo(t: Tendril, accountId: string): Promise<PageNameInfo> {
  return { ...(await accountName(t.env, accountId)), choice: readChoice(t, accountId) };
}

/** An agent's name is its handle on the page: it never chooses, and it is never anonymous. */
export function agentNameInfo(t: Tendril, agentId: string): PageNameInfo {
  const handle = t.db.all<{ handle: string | null }>('SELECT handle FROM agent_grants WHERE agent_id = ?', agentId)[0]?.handle ?? null;
  const name = validName(handle) ? handle : null;
  return { confirmed: name, suggested: name, choice: { choice: 'account' } };
}

/**
 * `POST _tendril/log/name` `{ choice: 'account' | 'page' | 'anonymous', name? }`, for the signed-in
 * account. `account` with a name confirms it as the account's name everywhere; without one it
 * keeps what the line showed (the pre-filled name becomes the confirmed one). `page` keeps `name`
 * for this page only. `anonymous` shows no name here. Answers the new `PageNameInfo`; the device
 * then puts the name on the page log (session/log-names.mjs).
 */
export async function handlePageName(t: Tendril, req: Request, accountId: string): Promise<Response> {
  if (req.method === 'GET') return json(await pageNameInfo(t, accountId), 200, { 'Cache-Control': 'no-store' });
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson<{ choice?: unknown; name?: unknown }>(req, 4096);
  const name = typeof body.name === 'string' ? body.name.trim() : undefined;
  if (name !== undefined && !validName(name)) throw new HttpError(400, 'bad_request', 'PAGE_NAME_INVALID: a name is 1 to 64 characters, with no control characters');
  if (body.choice === 'account') {
    const current = await accountName(t.env, accountId);
    const confirmed = name ?? current.confirmed ?? current.suggested;
    if (confirmed === null) throw new HttpError(400, 'bad_request', 'PAGE_NAME_MISSING: give a name, or stay anonymous');
    if (confirmed !== current.confirmed) await setAccountName(t.env, accountId, confirmed);
    t.db.set(choiceKey(accountId), { choice: 'account' });
  } else if (body.choice === 'page') {
    if (name === undefined) throw new HttpError(400, 'bad_request', 'PAGE_NAME_MISSING: give the name for this page');
    t.db.set(choiceKey(accountId), { choice: 'page', name });
  } else if (body.choice === 'anonymous') {
    t.db.set(choiceKey(accountId), { choice: 'anonymous' });
  } else {
    throw new HttpError(400, 'bad_request', "choice must be 'account', 'page' or 'anonymous'");
  }
  return json(await pageNameInfo(t, accountId));
}
