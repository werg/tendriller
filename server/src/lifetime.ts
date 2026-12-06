import { DAY } from './limits';
import { HttpError } from './http';
import { applicationPrepared } from './control/engine';
import { activeLimitError } from './page-lifecycle';
import { addActivity } from './activity';
import { accountActive } from './access';
import type { Tendril } from './tendril';

/**
 * A page's host lifetime. `ephemeral` is a tryout that the host deletes at its expiry,
 * archived or not; `ad_hoc` expires after inactivity; `resident` is retained until deleted.
 * Every lifetime change ends an ephemeral expiry. Changes between ad_hoc and resident are
 * durable intents (`lifetime_pending`); a page is created ephemeral and only leaves it.
 */
export type Lifetime = 'ephemeral' | 'ad_hoc' | 'resident';
type Settled = Exclude<Lifetime, 'ephemeral'>;
const PENDING = 'lifetime_pending';
/** The ephemeral page's deletion time (meta). */
export const EXPIRES = 'lifetime_expires_at';
export const EPHEMERAL_TTL = DAY;
const recovery = new WeakMap<Tendril, Promise<void>>();

/** A pending downgrade reserves the local commit boundary before account I/O. */
export function hasResidentStorage(t: Pick<Tendril, 'db'>): boolean {
  return !!t.db.get('owner_account', null) && t.db.get<Lifetime>('lifetime', 'ad_hoc') === 'resident'
    && t.db.get<Settled | null>(PENDING, null) !== 'ad_hoc';
}

export function lifetimeChangePending(t: Pick<Tendril, 'db'>): boolean {
  return t.db.get<Settled | null>(PENDING, null) !== null;
}

/** The deletion time of an ephemeral page (null for any other lifetime). */
export function ephemeralExpiry(t: Pick<Tendril, 'db'>): number | null {
  return t.db.get<Lifetime>('lifetime', 'ad_hoc') === 'ephemeral' ? t.db.get<number | null>(EXPIRES, null) : null;
}

function validate(t: Tendril, target: Settled): void {
  if (target === 'ad_hoc') {
    if (applicationPrepared(t))
      throw new HttpError(409, 'application_requires_resident', 'A prepared application keeps its signed authority and publication retained until explicitly deleted');
  } else if (!t.db.get('owner_account', null)) {
    throw new HttpError(403, 'account_required', 'Open the page as its owner before making it resident');
  }
}

/** Complete the same idempotent account update after a lost reply or process restart. */
export function recoverLifetimeChange(t: Tendril): Promise<void> {
  const running = recovery.get(t);
  if (running) return running;
  const target = t.db.get<Settled | null>(PENDING, null);
  if (target === null) return Promise.resolve();
  const work = (async () => {
    // Publish the single-flight promise before any fallible account operation.
    await Promise.resolve();
    try {
      await t.env.ACCOUNTS.prepare('UPDATE tendrils SET lifetime = ?, expires_at = NULL WHERE id = ?').bind(target, t.tid).run();
      t.transaction(() => {
        // Resident pages do not write per-request inactivity timestamps. Start
        // a full idle window when a downgrade finally commits, also on recovery.
        if (target === 'ad_hoc' && t.db.get<Lifetime>('lifetime', 'ad_hoc') === 'resident'
          && t.db.get<string | null>('owner_account', null))
          t.db.set('last_access', t.now());
        t.db.set('lifetime', target);
        t.db.del(EXPIRES);
        t.db.del(PENDING);
      });
    } catch (error) {
      if (String(error).includes('account_residents_full')) {
        // This database constraint is a definite rollback, so release its intent. A full
        // resident plan is a plan state, not a rate limit: 409 with the quota details.
        t.db.del(PENDING);
        throw await activeLimitError(t.env, t.db.get<string>('owner_account', ''), 'residents', 409);
      }
      // An unavailable/lost response cannot prove that the account write failed.
      // Keep the reservation until the same target has been reconciled.
      throw new HttpError(503, 'lifetime_pending', 'The durable lifetime change is waiting for account storage; retry the same lifetime');
    } finally {
      recovery.delete(t); t.scheduleAlarm();
    }
  })();
  recovery.set(t, work);
  return work;
}

export async function changeLifetime(t: Tendril, target: Settled): Promise<void> {
  const pending = t.db.get<Settled | null>(PENDING, null);
  if (pending !== null && pending !== target) await recoverLifetimeChange(t);
  t.transaction(() => {
    const current = t.db.get<Settled | null>(PENDING, null);
    if (current !== null && current !== target) throw new HttpError(409, 'lifetime_pending', 'Finish the pending lifetime change first');
    validate(t, target);
    t.db.set(PENDING, target);
    t.scheduleAlarm();
  });
  await recoverLifetimeChange(t);
}

/**
 * The lifecycle `keep` action: an ephemeral page becomes resident in place. It keeps the
 * active slot it already holds, so a full active-page plan never blocks it and nothing else
 * is archived; only the resident limit applies (409 `quota_exceeded`, quota `residents`).
 * Idempotent for a page that is not ephemeral. Refused for a held page or suspended owner.
 */
export async function keepLocal(t: Tendril, by: string): Promise<{ id: string; lifetime: Lifetime; kept: boolean }> {
  if (t.db.get<boolean>('disabled', false)) throw new HttpError(409, 'held', 'A held page cannot be kept');
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner) throw new HttpError(409, 'unclaimed', 'Only an owned page can be kept');
  if (!await accountActive(t, owner)) throw new HttpError(403, 'suspended', 'Account access is limited to notices and appeals');
  const pending = t.db.get<Settled | null>(PENDING, null);
  if (t.db.get<Lifetime>('lifetime', 'ad_hoc') !== 'ephemeral' && pending === null)
    return { id: t.tid, lifetime: t.db.get<Lifetime>('lifetime', 'ad_hoc'), kept: false };
  const expires = ephemeralExpiry(t);
  if (pending === null && expires !== null && expires <= t.now()) throw new HttpError(410, 'page_expired', 'This temporary page has expired');
  await changeLifetime(t, 'resident');
  addActivity(t, { kind: 'updated', summary: 'Kept a temporary page', by });
  return { id: t.tid, lifetime: 'resident', kept: true };
}
