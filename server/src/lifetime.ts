import { DAY } from './limits';
import { HttpError } from './http';
import { pageLogId } from './log-service';
import { activeLimitError } from './page-lifecycle';
import type { Tendril } from './tendril';

/**
 * A page's host lifetime. Only a page without an owner expires: one an agent prepared and nobody has
 * claimed, or that its owner released, goes after a day, and an `ephemeral` one (a shared room a
 * visitor opened without an account) at its stated time. An account's page, `ad_hoc` or `resident`,
 * is kept until its owner deletes it. Changes between the two are durable intents (`lifetime_pending`).
 */
export type Lifetime = 'ephemeral' | 'ad_hoc' | 'resident';
type Settled = Exclude<Lifetime, 'ephemeral'>;
const PENDING = 'lifetime_pending';
/** The ephemeral room's deletion time (meta). */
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

/** The deletion time of an ephemeral room (null for any other page, and once an account owns it). */
export function ephemeralExpiry(t: Pick<Tendril, 'db'>): number | null {
  return t.db.get<string | null>('owner_account', null) === null && t.db.get<Lifetime>('lifetime', 'ad_hoc') === 'ephemeral'
    ? t.db.get<number | null>(EXPIRES, null) : null;
}

function validate(t: Tendril, target: Settled): void {
  if (target === 'ad_hoc') {
    if (pageLogId(t) !== null)
      throw new HttpError(409, 'application_requires_resident', 'A page with a log keeps its signed authority and releases retained until explicitly deleted');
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
        // Resident pages do not write per-request timestamps: an ad hoc one starts with the downgrade's.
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
