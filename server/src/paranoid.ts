/**
 * Paranoid mode on the host (docs/design/PARANOID_MODE.md). The page's mode is public
 * `$admission` state the blind host replays (`isParanoid`); this module holds the host-side
 * rules that read it.
 *
 * Downgrade rule: every replica's std `$admission` reducer accepts an op that ends paranoid mode
 * (`setMode` away from it, `setSnapshotTrust` to anything but `none`, and `pinHostKey`/
 * `addAccount`/`removeAccount` while it is on) only from an administrator whose recorded host
 * attestation re-verifies with subject `device` and an account in `accounts`; anyone else gets
 * `paranoid_downgrade_forbidden`. The host keeps its own, narrower check as defence in depth, so
 * such an op is never even stored or relayed: the author must be an administrator whose
 * host-attested account (`member_accounts`) is the owner account itself, and neither an agent
 * (roster `subject`, a local agent grant or a hosted MCP key) nor a passkey keyring. It no longer
 * has to stop gossip: a replica that receives the op from a peer rejects it too.
 */
import { agentKeyHex } from './admissions';
import { HttpError } from './http';
import { admissionPolicy, isParanoid, snapshotTrust, type ControlState, type VerifiedControlOp } from './control-state';
import { readControlState } from './control-replay';
import type { Tendril } from './tendril';
import { TtlCache } from './isolate-cache';

/** The std policy mode value for paranoid mode. */
export const PARANOID_ON_LOG = 'paranoid';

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
 * Per-isolate copy of each account's preference for the document path (60 s window; the
 * dashboard setter forgets its account at once in its own isolate). Creation and claim checks
 * read D1 directly (`accountRequiresParanoid`).
 */
export const viewerPreferences = new TtlCache<boolean>(60_000, 60_000, 4096);

/**
 * The paranoid notice injected into the signed-in viewer's own page document
 * (`__TENDRIL__.paranoia`): `{ notice: trades }` when the viewer's account prefers paranoid pages
 * and this page is not paranoid, otherwise null. The preference lives only in D1 and this isolate's
 * memory; it never goes on any log and is never shown to the page owner or other members. The
 * caller serves a document carrying it with `no-store` (files.ts).
 */
export async function viewerParanoiaNotice(t: Tendril, accountId: string | null): Promise<{ notice: string[] } | null> {
  if (!accountId || !t.env.ACCOUNTS) return null;
  if (!await viewerPreferences.get(accountId, () => accountRequiresParanoid(t, accountId), t.env.ACCOUNTS)) return null;
  const state = await readControlState(t);
  if (!state || isParanoid(state)) return null;
  return { notice: paranoidTrades(t, state) };
}
