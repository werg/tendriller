/**
 * Paranoid mode on the host (docs/design/PARANOID_MODE.md). The page's mode is public
 * `$admission` state the blind host replays (`isParanoid`); this module holds the host-side
 * rules that read it.
 *
 * Downgrade rule: an op that ends paranoid mode (`setMode` away from it, or `setSnapshotTrust`
 * to anything but `none` while it is on) is stored and relayed only when its author is one of the
 * page owner's own devices: a member whose host-attested account (`member_accounts`) is the owner
 * account, that is not an agent (roster `subject`, a local agent grant or a hosted MCP key) and
 * not a passkey keyring. The std `$admission` reducer cannot express this yet (it keeps no
 * attested account on members); until it does, the host refuses the op and never relays it.
 */
import { agentKeyHex } from './admissions';
import { isParanoid, type ControlState, type VerifiedControlOp } from './control-state';
import type { Tendril } from './tendril';

/** The std policy value that means paranoid on the log. */
export const PARANOID_ON_LOG = 'strict';

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** True when one of the op's updates moves `$admission` out of paranoid mode. */
export function endsParanoid(updates: readonly { readonly topic: string; readonly input: unknown }[]): boolean {
  return updates.some(update => {
    if (update.topic !== '$admission') return false;
    const input = object(update.input);
    if (input?.action === 'setMode') return input.mode !== PARANOID_ON_LOG;
    if (input?.action === 'setSnapshotTrust') return input.mode !== 'none';
    return false;
  });
}

/** Whether `publicKey` is an admitted non-agent device of the page owner's own account. */
export function isOwnerDevice(t: Tendril, state: ControlState, publicKey: string): boolean {
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner) return false;
  const member = state.control.roster.members.find(m => m.publicKey === publicKey);
  if (!member || member.subject === 'agent' || member.subject === 'keyring') return false;
  if (!state.control.roster.administrators.includes(publicKey)) return false;
  const account = t.db.one<{ account_id: string }>('SELECT account_id FROM member_accounts WHERE public_key = ?', publicKey)?.account_id;
  if (account !== owner) return false;
  for (const row of t.db.all<{ public_key: string }>('SELECT public_key FROM agent_grants')) {
    try { if (agentKeyHex(row.public_key) === publicKey) return false; } catch {}
  }
  return !t.db.one('SELECT 1 AS x FROM mcp_connections WHERE public_key = ?', publicKey);
}

/** The new control ops the downgrade rule refuses under `state`. */
export function forbiddenDowngrades(t: Tendril, state: ControlState, ops: readonly VerifiedControlOp[]): Set<string> {
  const out = new Set<string>();
  if (!isParanoid(state)) return out;
  for (const op of ops) {
    if (endsParanoid(op.kernelInput.core.updates) && !isOwnerDevice(t, state, op.author)) out.add(op.opId);
  }
  return out;
}
