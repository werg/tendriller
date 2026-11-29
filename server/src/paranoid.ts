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
import { HttpError, json } from './http';
import { admissionPolicy, isParanoid, snapshotTrust, type ControlState, type VerifiedControlOp } from './control-state';
import { readControlState } from './control-replay';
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
  // Only host-attested pages know which devices are the owner's (multisig signers decide alone).
  if (!isParanoid(state) || !admissionPolicy(state)) return out;
  for (const op of ops) {
    if (endsParanoid(op.kernelInput.core.updates) && !isOwnerDevice(t, state, op.author)) out.add(op.opId);
  }
  return out;
}

/** The account's default for new pages (`accounts.default_paranoid`); false for no account. */
export async function accountRequiresParanoid(t: Tendril, accountId: string | null): Promise<boolean> {
  if (!accountId || !t.env.ACCOUNTS) return false;
  const row = await t.env.ACCOUNTS.prepare('SELECT default_paranoid FROM accounts WHERE id = ?').bind(accountId).first<{ default_paranoid: number }>();
  return row?.default_paranoid === 1;
}

export const PARANOID_REQUIRED_HINT = 'This account requires paranoid mode for new pages. Create the page with tendril page new (it applies the account default) or pass --paranoid, or turn the default off in the dashboard settings.';

/** Refuse a page whose genesis is not paranoid under an account that requires it. */
export async function requireParanoidFor(t: Tendril, accountId: string | null, state: ControlState): Promise<void> {
  if (!isParanoid(state) && await accountRequiresParanoid(t, accountId)) throw new HttpError(400, 'paranoid_required', PARANOID_REQUIRED_HINT);
}

/**
 * What a page that is not paranoid trades for speed, from the host replica (the in-page notice
 * names them): admin or verify snapshots, automatic admission of signed-in devices or agents,
 * passkey keyrings, hosted MCP, unmetered page code.
 */
export function paranoidTrades(t: Tendril, state: ControlState): string[] {
  if (isParanoid(state)) return [];
  const out: string[] = [];
  const trust = snapshotTrust(state);
  if (trust === 'administrators') out.push('admin-snapshots');
  else if (trust === 'verify') out.push('verify-snapshots');
  const policy = admissionPolicy(state);
  if (policy?.hostKey && (policy.accounts?.length ?? 0) > 0) out.push('auto-admits-devices');
  if (policy?.hostKey) out.push('agent-auto-admit');
  if (state.control.roster.members.some(m => m.subject === 'keyring')) out.push('keyrings');
  if (t.db.one('SELECT 1 AS x FROM mcp_connections LIMIT 1')) out.push('hosted-mcp');
  const unmetered = (state.control.topics.$reducers as { unmetered?: unknown } | null | undefined)?.unmetered;
  if (Array.isArray(unmetered) && unmetered.length > 0) out.push('unmetered-code');
  return out;
}

/**
 * `GET _tendril/viewer`: for the signed-in viewer only, whether their account prefers paranoid
 * pages and what this page trades. Read from the viewer's own page session; never logged or
 * stored, and never shown to the page owner or other members.
 */
export async function viewerParanoia(t: Tendril, accountId: string | null): Promise<Response> {
  const state = await readControlState(t);
  const owner = t.db.get<string | null>('owner_account', null);
  const paranoid = state ? isParanoid(state) : false;
  return json({
    paranoidPreference: await accountRequiresParanoid(t, accountId),
    owner: accountId !== null && accountId === owner,
    paranoid,
    trades: state ? paranoidTrades(t, state) : [],
  }, 200, { 'Cache-Control': 'private, no-store' });
}
