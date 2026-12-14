import type { Tendril } from './tendril';
import { HttpError } from './http';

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
