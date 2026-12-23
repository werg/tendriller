/**
 * Devices whose person ended them (device-browsers.ts), at the door: the host refuses what they sign
 * until the page's log has removed them. It bridges the time that takes; the log decides for good, and
 * a device it removed reads on as the log lets it, which is how it learns that.
 */
import type { AuthorityRegisters } from './log-authority';

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const REFUSED = { ok: false as const, code: 'PRINCIPAL_SUSPENDED' as const, reason: 'PRINCIPAL_SUSPENDED: this device was removed by its person' };

/** Every key that signed something in a call's arguments: a fact's author, an upload's or a proof's signer. */
function signersOf(args: readonly unknown[]): string[] {
  const out: string[] = [];
  const look = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== 'object' || value instanceof Uint8Array || depth > 3) return;
    if (Array.isArray(value)) { for (const item of value) look(item, depth + 1); return; }
    for (const [name, inner] of Object.entries(value)) {
      if ((name === 'author' || name === 'signer' || name === 'principal') && inner instanceof Uint8Array) out.push(hexOf(inner));
      else if (name !== 'body') look(inner, depth + 1);
    }
  };
  look(args, 0);
  return out;
}

/** The answer to a call a held device signed, or null for any other call. Reads throw, as Chronolog's service does for a suspended account. */
export function refuseHeldDevice(held: readonly string[] | undefined, regs: Pick<AuthorityRegisters, 'revoked'>, method: string, args: readonly unknown[]): { value: unknown } | null {
  if (!held?.length || !signersOf(args).some(key => held.includes(key) && !regs.revoked.has(key))) return null;
  if (method === 'submitEntry' || method === 'submitAuthorityFact' || method === 'selfAdmit') return { value: REFUSED };
  if (method === 'submitEntries') return { value: (args[1] as { items?: readonly unknown[] }).items?.map(() => REFUSED) ?? [] };
  throw Error(REFUSED.reason);
}
