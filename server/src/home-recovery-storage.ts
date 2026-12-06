import { isParanoid, isReader, type ControlState } from './control/state';
import type { Tendril } from './tendril';

export const HOME_RECOVERY_SLOT = 'home_recovery_backup';
export interface RecoveryBackup { enrollment: string; hosted?: string; passkey?: string }
interface NativeRecoveryState {
  available?: boolean;
  recovery?: { enrollment: string; key: string } | null;
  retiredDevices?: Record<string, true>;
}

export function homeRecoveryAuthority(state: ControlState | null) {
  return state?.control.authority as NativeRecoveryState | null | undefined;
}

export function activeBackupEnrollment(state: ControlState | null, nowMs: number) {
  const authority = homeRecoveryAuthority(state);
  return state && !isParanoid(state) && authority?.available && authority.recovery &&
    isReader(state, authority.recovery.key, nowMs) ? authority.recovery : null;
}

/** Delete superseded account and passkey copies in the transaction changing the signed policy. */
export function pruneHomeRecoveryBackup(t: Tendril, state: ControlState) {
  const saved = t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null);
  if (!saved) return;
  const authority = homeRecoveryAuthority(state);
  if (isParanoid(state) || (authority?.available && saved.enrollment !== authority.recovery?.enrollment)) {
    t.db.del(HOME_RECOVERY_SLOT);
  }
}
