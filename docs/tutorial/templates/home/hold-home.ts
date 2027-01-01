// What the pop-ups of Home share ("Connect to Home", "Open with Home", "Sign in with Home"):
// Home itself open on this device before they answer a page.
import type { AdmissionState } from '@tendriller/core/log-admission';
import { observeAdmission, waitingApprovalWords } from '@tendriller/kit/connection';
import type { HomeSession, OpenHome } from './home-session.ts';

export function errorMessageOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const msg = (error as { message?: unknown }).message;
  return typeof msg === 'string' ? msg : undefined;
}

/** Home's admission on this device once it is known (the first state past opening). */
function admission(session: HomeSession): Promise<AdmissionState> {
  return new Promise((resolve, reject) => {
    let stop: (() => void) | undefined;
    stop = observeAdmission(session, state => {
      if (!state?.phase) return;
      queueMicrotask(() => stop?.());
      resolve(state);
    }, reject);
  });
}

/**
 * Open Home itself on this device if it is new here: with the account's recovery copy at once,
 * else with the owner's passkey or recovery code. Returns when this device holds Home's keys.
 */
export async function holdHome(
  session: HomeSession,
  configuration: OpenHome['configuration'],
  status: HTMLElement,
): Promise<void> {
  let state = await admission(session);
  if (state.phase === 'waiting-approval') {
    const { title, detail } = waitingApprovalWords(state.approval);
    throw Error(`${title}. ${detail}`);
  }
  if (state.phase === 'admitted' && !state.waitingForKeys) return;
  status.textContent = 'Opening your Home on this device…';
  try {
    // Fast path for hosted Home recovery: skip both `GET /recovery-backup` and dynamically loading
    // `kit-home-recovery.mjs` (passkey/code dialog UI). Falls back to the full dialog whenever
    // hosted backup is absent or unavailable.
    await session.extensions?.call('homeRecovery.openHosted', [true]);
    state = (await session.extensions?.call('admission.state', [])) as AdmissionState;
    if (!state.waitingForKeys) return;
  } catch { /* Fall through to the full Home recovery dialog. */ }
  const { openHomeRecoveryDialog } = await import('@tendriller/kit/helpers/home-recovery');
  const opened = await openHomeRecoveryDialog({ mode: 'inbox', configuration, session, logId: state.logId });
  if (opened === false) throw Error('Open your Home on this device to continue.');
  state = (await session.extensions?.call('admission.state', [])) as AdmissionState;
  if (state.waitingForKeys) throw Error('Home is still opening on this device. Try again in a moment.');
}
