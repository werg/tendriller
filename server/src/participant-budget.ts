import { readControlState } from './control-replay';
import { isReader } from './control-state';
import { listHubSubscribers } from './hub-streams';
import type { Tendril } from './tendril';

/**
 * Participation capacity that scales with the page instead of flat per-account caps.
 *
 * Every peer-host resource (discovery presence, invitation listeners, pending rendezvous, relay
 * sessions, waiting sync requests) is charged to a budget key (`participantIdentity(...).budget`:
 * the human account, an unclaimed page's creating agent, or `public:<page>` for the page's
 * anonymous visitors). A budget may hold `base` units plus `perDevice` for each device of that
 * budget the page's verified control state admits as a reader. An account with 30 admitted
 * devices on a page can keep all 30 online; an unadmitted account, an anonymous visitor or a
 * freshly minted account stays at `base`, which is the old flat limit. Page-wide caps grow with
 * the participants online (`onlineParticipants`) up to a fixed maximum, and per-device grants
 * follow link fan-out (a peer links at most 8 neighbours, `session/overlay.mjs`), so relay and
 * rendezvous cost grows with N online, not N².
 *
 * The device count is read only when a budget already holds at least `base` units, so ordinary
 * requests pay nothing for it.
 */

/** Device keys whose admission counts toward `budget`, at most this many (bounds the scan). */
const MAX_COUNTED_DEVICES = 1024;
const hexOfBase64Url = (value: string): string | null => {
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return binary.length === 32 ? Array.from(binary, char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('') : null;
  } catch { return null; }
};

/** The budget's devices that the current control state admits as readers. */
export async function admittedDevices(t: Tendril, budget: string): Promise<number> {
  const state = await readControlState(t).catch(() => null);
  if (!state) return 0;
  const keys: string[] = [];
  const owner = t.db.get<string | null>('owner_account', null);
  if (budget.startsWith('account:')) {
    const accountId = budget.slice('account:'.length);
    for (const row of t.db.all<{ public_key: string }>('SELECT public_key FROM member_accounts WHERE account_id = ? LIMIT ?', accountId, MAX_COUNTED_DEVICES))
      keys.push(row.public_key);
    // The owner account's budget also carries its agents (`participantIdentity`).
    if (accountId === owner) for (const row of t.db.all<{ public_key: string }>('SELECT public_key FROM agent_grants LIMIT ?', MAX_COUNTED_DEVICES)) {
      const hex = hexOfBase64Url(row.public_key);
      if (hex) keys.push(hex);
    }
  } else if (budget.startsWith('agent:')) {
    const row = t.db.one<{ public_key: string }>('SELECT public_key FROM agent_grants WHERE agent_id = ?', budget.slice('agent:'.length));
    const hex = row ? hexOfBase64Url(row.public_key) : null;
    if (hex) keys.push(hex);
  }
  // `public:<page>` (anonymous visitors) has no attributable devices: it stays at its base.
  return new Set(keys.filter(key => isReader(state, key))).size;
}

/** Whether `budget`, already holding `used` units, may take one more: `base + perDevice × admitted devices`. */
export async function budgetAllows(t: Tendril, budget: string, used: number, base: number, perDevice: number): Promise<boolean> {
  if (used < base) return true;
  if (perDevice <= 0) return false;
  return used < base + perDevice * await admittedDevices(t, budget);
}

/** Participants online on this page: open discovery subscriptions (sockets and hub streams). */
export function onlineParticipants(t: Tendril): number {
  let count = 0;
  for (const ws of t.ctx.getWebSockets('peer-discovery')) if (ws.readyState === WebSocket.READY_STATE_OPEN) count++;
  return count + listHubSubscribers(t, 'peer-discovery').length;
}

/** A page-wide cap: `base + perParticipant × participants online`, at most `max`. */
export function pageAllowance(t: Tendril, base: number, perParticipant: number, max: number): number {
  return Math.min(max, Math.max(base, base + perParticipant * onlineParticipants(t)));
}

/** Seconds a participant refused for capacity waits (`Retry-After`). */
export const PARTICIPANT_RETRY_AFTER_SECONDS = 2;
/** The `Retry-After` header a capacity refusal carries. */
export const participantRetryHeaders = (): HeadersInit => ({ 'Retry-After': String(PARTICIPANT_RETRY_AFTER_SECONDS) });
