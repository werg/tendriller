// "Only I hold the key": an account's choice that the host keeps no key to its Home and its private
// pages (docs/design/HOME_KEYRING.md, "Only I hold the key"). `accounts.host_keys` is
//
// - `kept` (the default): the host may keep them (central-access.ts, home-recovery.ts);
// - `leaving`: it makes no new one, and Home is taking the existing ones away, page by page;
// - `none`: all of them are gone.
//
// Home does the work (session/log-home.mjs `hostKeys.leave`), since only a device can replace keys on
// a log. This side forgets what it holds, page by page. A page Home cannot open yet keeps its key
// until it can (central-access.ts `untilLinked`): a new device of the owner must always get in
// alone. A team's pages are the team's, not one account's: they keep their own switch. A page that
// comes back to a person, as when its team is deleted, follows that person's choice again.

import { HttpError, json, readJson } from './http';
import { homeInboxId } from '../../contract/keyring.ts';
import { keepsCentralAccess, leaveCentralAccess } from './central-access';
import { publishedInboxKey } from './home-tendrils';
import { HOME_RECOVERY_SLOT, type RecoveryBackup } from './home-recovery-storage';
import { HOME_SEAL_KEY, holdsPageKeys, logServiceHost, pageLogId, type HomeSeal, type HostKeyring } from './log-service';
import { deviceSubjectOf, principalOfSubject } from './log-authority';
import type { Env } from './env';
import type { Tendril } from './tendril';

export type HostKeys = 'kept' | 'leaving' | 'none';
/** The account's pages one request makes forget their keys. */
const PAGES_PER_REQUEST = 40;

export async function accountHostKeys(env: Env, accountId: string): Promise<HostKeys> {
  return await env.ACCOUNTS.prepare('SELECT host_keys FROM accounts WHERE id = ?').bind(accountId).first<HostKeys>('host_keys') ?? 'kept';
}

/** Whose page this is, as far as keys go. */
export interface PageOwner {
  /** The account the page is one person's of; null on a team's page and one nobody claimed. */
  readonly person: string | null;
  /** Whether the host may keep itself a key to this page: not when its owner's account said no. */
  readonly may: boolean;
  /** What this page links to its owner's Home with: Home's inbox key, if Home published one. Home itself has none: only what Home holds could open that link. */
  readonly homeInbox: string | null;
  /**
   * No inbox key yet, but the account chose a Home: it is still being set up, or about to publish
   * its key. A page that is open asks again, so that it links without a reload.
   */
  readonly homeComing: boolean;
}

/** Asked whenever the owner opens the page, so in one statement. */
export async function pageOwner(t: Tendril): Promise<PageOwner> {
  const row = await t.env.ACCOUNTS.prepare(`SELECT o.id, o.host_keys, o.access_mode,
      (SELECT h.inbox_key FROM home_tendrils h JOIN tendrils t ON t.id = h.tendril_id WHERE h.scope_kind = 'account' AND h.scope_id = ?2 AND h.tendril_id != ?1) AS inbox_key
    FROM (SELECT 1) LEFT JOIN (SELECT a.id, a.host_keys, a.access_mode FROM tendrils p JOIN accounts a ON a.id = p.owner_account WHERE p.id = ?1 AND p.owner_team_id IS NULL) o`,
  ).bind(t.tid, t.db.get<string | null>('owner_account', null)).first<{ id: string | null; host_keys: HostKeys | null; access_mode: string | null; inbox_key: string | null }>();
  const homeInbox = publishedInboxKey(row?.inbox_key);
  return { person: row?.id ?? null, may: (row?.host_keys ?? 'kept') === 'kept', homeInbox, homeComing: homeInbox === null && (row?.access_mode === 'setting-up' || row?.access_mode === 'unified') };
}

/** The same for opening a page, which waits for no answer: null when the accounts can't be asked now. */
export const knownPageOwner = (t: Tendril): Promise<PageOwner | null> => pageOwner(t).catch(error => {
  console.error('The page opens without knowing what its owner chose about keys; the next opening asks again', error);
  return null;
});

/**
 * Whether the owner's Home opens this page with nobody else online: the page's Home keyring is on
 * its log and holds every page key, and is sealed to Home's inbox key or to the one before it.
 * `kept`: the central access keyring the host still keeps, to ask as.
 */
export async function homeOpensPage(t: Tendril, kept: HostKeyring): Promise<boolean> {
  const logId = pageLogId(t), seal = t.db.get<HomeSeal | null>(HOME_SEAL_KEY, null);
  if (logId === null || seal === null) return false;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  const keyringId = principalOfSubject(deviceSubjectOf(seal.keyring));
  if (regs.revoked.has(keyringId) || regs.keyringScopes.get(keyringId) !== 'home' || !await holdsPageKeys(t, logId, kept, seal.keyring).catch(() => false)) return false;
  const keys = await t.env.ACCOUNTS.prepare(
    "SELECT h.inbox_key, h.earlier_inbox_key FROM tendrils p JOIN home_tendrils h ON h.scope_kind = 'account' AND h.scope_id = p.owner_account WHERE p.id = ?",
  ).bind(t.tid).first<{ inbox_key: string | null; earlier_inbox_key: string | null }>();
  for (const key of [keys?.inbox_key, keys?.earlier_inbox_key]) if (key && await homeInboxId(key) === seal.inbox) return true;
  return false;
}

/** The account lets the host keep its keys (again): it chose recovery by signing in. */
export async function allowHostKeys(env: Env, accountId: string): Promise<void> {
  await env.ACCOUNTS.prepare("UPDATE accounts SET host_keys = 'kept' WHERE id = ?").bind(accountId).run();
}

/** While leaving, until Home published its new inbox key: the one it replaces (empty when it never published one). */
export async function inboxKeyToRenew(env: Env, accountId: string): Promise<string | null> {
  const row = await env.ACCOUNTS.prepare(
    "SELECT h.earlier_inbox_key FROM home_tendrils h JOIN accounts a ON a.id = h.scope_id WHERE h.scope_kind = 'account' AND h.scope_id = ? AND h.inbox_key IS NULL AND a.host_keys = 'leaving'",
  ).bind(accountId).first<{ earlier_inbox_key: string | null }>();
  return row ? row.earlier_inbox_key ?? '' : null;
}

/** What of Home itself the host could open Home with: its central access key, or the account's copy of the recovery key. */
const keptOfHome = async (t: Tendril): Promise<boolean> => await keepsCentralAccess(t) || Boolean(t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null)?.hosted);

/** Ask the account's next pages (a team's are not one account's) which of them the host keeps a key to, or make them forget it. */
async function eachPage(t: Tendril, accountId: string, after: string, method: 'GET' | 'DELETE') {
  const { results } = await t.env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE owner_account = ? AND owner_team_id IS NULL AND id > ? ORDER BY id LIMIT ?')
    .bind(accountId, after, PAGES_PER_REQUEST).all<{ id: string }>();
  const pages = await Promise.all(results.filter(p => p.id !== t.tid).map(async ({ id }) => {
    const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id)).fetch(new Request('https://tendril.internal/account/host-key', { method, headers: { 'x-account-id': accountId } }));
    if (!res.ok) throw new HttpError(503, 'page_unavailable', 'One of your pages did not answer. Try again.');
    return { id, ...await res.json<{ logId: string | null; kept: boolean }>() };
  }));
  return { pages: pages.filter(p => p.logId !== null), next: results.length === PAGES_PER_REQUEST ? results.at(-1)!.id : null };
}

/**
 * `GET|POST account/host-keys` on the account's Home, for its owner's browser.
 * `GET`: the choice; with `?after=` (empty at first) also the next pages and whether the host keeps
 * a key to each: `{ state, pages, next }`.
 * `{ action: 'leave' }`: from now on the host makes no key for the account's pages. The key pair
 * pages seal their Home key to is forgotten too, so Home makes a new one: the host could read the old.
 * `{ action: 'forget', after? }`: the next pages forget theirs; answers `{ pages, next }`.
 * `{ action: 'finish' }`: every page was asked.
 */
export async function handleHostKeys(t: Tendril, req: Request, accountId: string): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  const state = await accountHostKeys(t.env, accountId);
  if (req.method === 'GET') {
    const after = new URL(req.url).searchParams.get('after');
    return json({ state, ...(after === null ? {} : await eachPage(t, accountId, after, 'GET')) }, 200, headers);
  }
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'GET or POST.');
  const body = await readJson<{ action?: unknown; after?: unknown }>(req, 1024);
  if (await keptOfHome(t)) throw new HttpError(409, 'home_keys_kept', 'Turn off central access for Home and recovery through your account first.');
  if (body.action === 'leave') {
    if (state !== 'leaving') {
      await t.env.ACCOUNTS.batch([
        t.env.ACCOUNTS.prepare("UPDATE accounts SET host_keys = 'leaving' WHERE id = ?").bind(accountId),
        t.env.ACCOUNTS.prepare("UPDATE home_tendrils SET earlier_inbox_key = inbox_key, inbox_key = NULL WHERE scope_kind = 'account' AND scope_id = ? AND tendril_id = ?").bind(accountId, t.tid),
      ]);
    }
    return json({ state: 'leaving' }, 200, headers);
  }
  if (state === 'kept') throw new HttpError(409, 'host_keys_kept', 'Choose first that no key is kept for you.');
  if (body.action === 'forget') return json(await eachPage(t, accountId, typeof body.after === 'string' ? body.after : '', 'DELETE'), 200, headers);
  if (body.action === 'finish') {
    await t.env.ACCOUNTS.prepare("UPDATE accounts SET host_keys = 'none' WHERE id = ? AND host_keys = 'leaving'").bind(accountId).run();
    return json({ state: 'none' }, 200, headers);
  }
  throw new HttpError(400, 'bad_request', "action is 'leave', 'forget' or 'finish'");
}

/** One page of the account, asked by its Home (`/account/host-key`): whether the host keeps a key to it; `DELETE` makes it forget. */
export async function pageHostKey(t: Tendril, req: Request): Promise<Response> {
  const logId = pageLogId(t);
  const kept = req.method === 'DELETE' && logId !== null ? await leaveCentralAccess(t) : await keepsCentralAccess(t);
  return json({ logId, kept });
}
