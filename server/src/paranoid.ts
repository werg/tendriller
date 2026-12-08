/**
 * Paranoid mode on the host (docs/design/PARANOID_MODE.md). The page's mode is its log's
 * `admission_mode` (`approval`: a signed-in device's attestation only asks to join); every rule
 * about who may set or lift it runs in Chronolog. This module holds the host-side rules that read it.
 */
import { HttpError } from './http';
import { pageLogRegisters } from './log-service';
import type { Tendril } from './tendril';
import { TtlCache } from './isolate-cache';

/** The account's default for new pages (`accounts.default_paranoid`); false for no account. */
export async function accountRequiresParanoid(t: Tendril, accountId: string | null): Promise<boolean> {
  if (!accountId || !t.env.ACCOUNTS) return false;
  const row = await t.env.ACCOUNTS.prepare('SELECT default_paranoid FROM accounts WHERE id = ?').bind(accountId).first<{ default_paranoid: number }>();
  return row?.default_paranoid === 1;
}

export const PARANOID_REQUIRED_HINT = 'This account requires paranoid mode for new pages. Create the page with tendril page new (it applies the account default) or pass --paranoid, or turn the default off in the dashboard settings.';

/** Refuse a page whose log is not paranoid under an account that requires it. */
export async function requireParanoidFor(t: Tendril, accountId: string | null, paranoid: boolean): Promise<void> {
  if (!paranoid && await accountRequiresParanoid(t, accountId)) throw new HttpError(400, 'paranoid_required', PARANOID_REQUIRED_HINT);
}

/**
 * What a page that is not paranoid trades for speed, from the page log (the in-page notice names
 * them): automatic admission of signed-in devices, passkey and Home keyrings, hosted MCP.
 */
async function paranoidTrades(t: Tendril): Promise<string[] | null> {
  const regs = await pageLogRegisters(t);
  if (regs === null || regs.admissionMode === 'approval') return null;
  const out = ['auto-admits-devices'];
  const accounts = [...regs.accounts.values(), ...regs.settledJoins.values()];
  if (accounts.some(account => account.startsWith('keyring:'))) out.push('keyrings');
  if (t.db.one('SELECT 1 AS x FROM mcp_connections LIMIT 1')) out.push('hosted-mcp');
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
 * and this page's log is not paranoid, otherwise null. The preference lives only in D1 and this
 * isolate's memory; it never goes on any log and is never shown to the page owner or other members.
 * The caller serves a document carrying it with `no-store` (files.ts).
 */
export async function viewerParanoiaNotice(t: Tendril, accountId: string | null): Promise<{ notice: string[] } | null> {
  if (!accountId || !t.env.ACCOUNTS) return null;
  if (!await viewerPreferences.get(accountId, () => accountRequiresParanoid(t, accountId), t.env.ACCOUNTS)) return null;
  const trades = await paranoidTrades(t);
  return trades === null ? null : { notice: trades };
}
