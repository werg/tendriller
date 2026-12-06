/** Derived host metadata: durable local intents, fenced remote writes, exact acknowledgments. */
import type {Tendril} from '../tendril';

export interface ControlMirrorValues { openReaders: boolean; privateLog: boolean; paranoid: boolean }
export interface ControlMirrorIntent extends ControlMirrorValues { revision: number }
const WANTED = 'control_mirror_wanted', CONFIRMED = 'control_mirror_confirmed';
const REVISION = 'control_mirror_revision', RETRY = 'control_mirror_retry_at';
const RETRY_MS = 30_000;

const sameValues = (a: ControlMirrorValues | null, b: ControlMirrorValues) => a !== null &&
  a.openReaders === b.openReaders && a.privateLog === b.privateLog && a.paranoid === b.paranoid;

/** Call inside the same transaction that stores the independently replayed control facts. */
export function recordControlMirror(t: Tendril, values: ControlMirrorValues): void {
  const current = t.db.get<ControlMirrorIntent | null>(WANTED, null) ?? t.db.get<ControlMirrorIntent | null>(CONFIRMED, null);
  if (sameValues(current, values)) return;
  const revision = t.db.get<number>(REVISION, 0) + 1;
  if (!Number.isSafeInteger(revision)) throw Error('Control mirror revision exhausted');
  t.db.set(REVISION, revision);
  t.db.set(WANTED, {...values, revision});
  // Register before the transaction returns; rollback must discard the alarm effect.
  t.scheduleAlarm();
}

/** Safe across duplicate delivery, A→B→A changes and old requests surviving a restart. */
export async function syncControlMirror(t: Tendril): Promise<void> {
  const intent = t.db.get<ControlMirrorIntent | null>(WANTED, null);
  if (!intent || !t.env.ACCOUNTS) return;
  try {
    await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET open_readers=?,private_log=?,paranoid=?,control_mirror_revision=?
      WHERE id=? AND control_mirror_revision < ?`)
      .bind(Number(intent.openReaders), Number(intent.privateLog), Number(intent.paranoid), intent.revision, t.tid, intent.revision).run();
    // Only this revision's acknowledgment can retire its durable intent.
    if (t.db.get<ControlMirrorIntent | null>(WANTED, null)?.revision !== intent.revision) return;
    t.transaction(() => {
      t.db.set(CONFIRMED, intent);
      t.db.del(WANTED);
      t.db.del(RETRY);
    });
  } catch (error) {
    // An obsolete failed delivery must not delay a newer intent or resurrect work.
    if (t.db.get<ControlMirrorIntent | null>(WANTED, null)?.revision !== intent.revision) return;
    console.error('Control metadata mirror update failed; retrying from the page alarm', error);
    t.db.set(RETRY, t.now() + RETRY_MS);
    t.scheduleAlarm();
  }
}

/** Fair alarm execution and eventual database availability drain the durable intent. */
export function controlMirrorDeadline(t: Tendril): number | null {
  return t.db.get<ControlMirrorIntent | null>(WANTED, null) ? t.db.get<number | null>(RETRY, null) ?? t.now() + RETRY_MS : null;
}
