import type { Tendril } from './tendril';
import { HttpError } from './http';
import type { Env } from './env';
import { revokeSponsoredAgentGrants } from './agent-grants';

interface Revocation { id: number; token: string; owner_account: string | null }

/** Capture dependency identity, not its value: ownership can change A→B→A while I/O waits. */
export function pageOwnershipFence(t: Tendril): () => boolean {
  return t.db.fenceMeta('owner_account');
}

export function synchronizePageOwner(t: Tendril, owner: string | null): void {
  if (t.db.get('owner_account',null) === owner) return;
  t.transaction(() => {
    t.db.set('owner_account', owner);
    t.db.run("DELETE FROM page_sessions WHERE role = 'owner' AND (? IS NULL OR account_id != ?)", owner, owner);
    t.db.run('DELETE FROM device_browsers WHERE ? IS NULL OR account_id != ?', owner, owner);
  });
}

/**
 * Local withdrawal precedes its acknowledgment. A later withdrawal has a new token. With
 * `acknowledge: false` the caller deletes the row once this returns (a Team change acknowledges
 * every page's withdrawal in one statement); a row it leaves is applied again on the next access,
 * as a no-op, and acknowledged then.
 */
export async function applyPageSessionRevocation(t: Tendril, account: string, pending: Revocation, acknowledge = true): Promise<boolean> {
  const key = `page-session-revocation:${account}`;
  const applied = t.transaction(() => {
    if (pending.id <= t.db.get<number>(key,0)) return false;
    t.db.run("DELETE FROM guest_accounts WHERE account_id = ? AND link_id = '__org__'", account);
    t.db.run('DELETE FROM page_sessions WHERE account_id = ?', account);
    // The directory may have handed physical ownership to a surviving Team owner.
    synchronizePageOwner(t, pending.owner_account);
    t.db.set(key,pending.id);
    return true;
  });
  // The agents the member added itself leave with it
  if (applied) await revokeSponsoredAgentGrants(t, [account], 'team');
  if (acknowledge) {
    await t.env.ACCOUNTS.prepare('DELETE FROM page_session_revocations WHERE page_id=? AND account_id=? AND token=?')
      .bind(t.tid, account, pending.token).run();
  }
  return applied;
}

/** A delayed delivery must not revoke sessions issued after a completed withdrawal. */
export async function reconcilePageSessionRevocation(t: Tendril, account: string, expectedToken?: string, acknowledge = true): Promise<boolean> {
  const ownershipUnchanged = pageOwnershipFence(t);
  const pending = await t.env.ACCOUNTS.prepare(`SELECT r.id,r.token,t.owner_account FROM tendrils t
    LEFT JOIN page_session_revocations r ON r.page_id=t.id AND r.account_id=? WHERE t.id=?`)
    .bind(account,t.tid).first<{id:number|null;token:string|null;owner_account:string|null}>();
  if (!pending || (expectedToken !== undefined && expectedToken !== pending.token)) return false;
  if (!ownershipUnchanged()) {
    throw new HttpError(409,'page_ownership_changed','Page ownership changed. Reopen the page to continue.');
  }
  if (!pending.token || pending.id === null) { synchronizePageOwner(t, pending.owner_account); return false; }
  await applyPageSessionRevocation(t, account, {...pending,id:pending.id,token:pending.token}, acknowledge);
  return true;
}

/** A pending withdrawal as one read for a whole Team change found it (`pendingRevocations`), pushed to its page. */
export interface PushedRevocation { readonly account: string; readonly id: number; readonly token: string }

/**
 * The pending withdrawals of `pairs` (page, account) under `tokens`, in one read: what a Team change
 * pushes to its pages. A pair whose row is gone (applied and acknowledged, or the account or page
 * deleted) or replaced by a later withdrawal is not listed.
 */
export async function pendingRevocations(env: Env, pairs: readonly (readonly [pageId: string, account: string, token: string])[]): Promise<Map<string, PushedRevocation[]>> {
  const out = new Map<string, PushedRevocation[]>();
  if (!pairs.length) return out;
  const { results } = await env.ACCOUNTS.prepare(`SELECT page_id, account_id, id, token FROM page_session_revocations
    WHERE (page_id, account_id, token) IN (SELECT w.value->>0, w.value->>1, w.value->>2 FROM json_each(?) w)`)
    .bind(JSON.stringify(pairs)).all<{ page_id: string; account_id: string; id: number; token: string }>();
  for (const r of results ?? []) {
    const list = out.get(r.page_id) ?? [];
    list.push({ account: r.account_id, id: r.id, token: r.token });
    out.set(r.page_id, list);
  }
  return out;
}

/**
 * On a page: apply withdrawals a Team change pushed, read for it by `pendingRevocations` (so a
 * duplicate or delayed one is a no-op: ids only grow). The page's owner is left to the reads that
 * grant ownership (`pagePolicy`, `reconcilePageSessionRevocation`), which synchronize it from the
 * directory. Answers the accounts whose withdrawal is in effect here, for the caller to acknowledge.
 */
export async function applyPushedRevocations(t: Tendril, pushed: unknown): Promise<string[]> {
  if (!Array.isArray(pushed)) return [];
  const done: string[] = [];
  for (const r of pushed as Partial<PushedRevocation>[]) {
    if (typeof r?.account !== 'string' || typeof r.token !== 'string' || !Number.isSafeInteger(r.id)) continue;
    const owner = t.db.get<string | null>('owner_account', null);
    try {
      await applyPageSessionRevocation(t, r.account, { id: r.id!, token: r.token, owner_account: owner }, false);
      done.push(r.account);
    } catch (error) { console.error('Pushed session withdrawal failed', error); }
  }
  return done;
}

/** Acknowledge applied withdrawals (page, account, token) in one statement; a later withdrawal of a pair has another token and stays. */
export async function acknowledgeRevocations(env: Env, applied: readonly (readonly [pageId: string, account: string, token: string])[]): Promise<void> {
  if (!applied.length) return;
  await env.ACCOUNTS.prepare(`DELETE FROM page_session_revocations
    WHERE (page_id, account_id, token) IN (SELECT w.value->>0, w.value->>1, w.value->>2 FROM json_each(?) w)`)
    .bind(JSON.stringify(applied)).run();
}
