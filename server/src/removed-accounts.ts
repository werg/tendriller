/**
 * Whom an administrator removed from the page, and what the host refuses them: everything, from the
 * moment the removal is on the page's log, whatever sign-in or device key they bring, until an
 * administrator lets them back in.
 *
 * The log says it with the group `grp:removed` (session/log-removal.mjs, the only writer). This module
 * is the only reader on the host. From Chronolog 0.4 on a ban does this, and both go.
 */
import { decodeEntry, deviceSubjectOf, principalOfSubject, readEntry } from '@chronolog/peer-session';
import { REMOVED_GROUP } from '../../contract/removed-group.mjs';
import { accountOfDevice, accountPageRole, holdsPageGrant, type AuthorityRegisters } from './log-authority';

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/**
 * The accounts kept out. Removing somebody takes the roles that name them in the same fact, so an
 * account that still holds one was not removed, nor is an owner's.
 */
export function removedAccountsOf(regs: AuthorityRegisters): Set<string> {
  const out = new Set<string>();
  for (const { group, member } of regs.groupMembers.values()) {
    if (group !== REMOVED_GROUP || !member.startsWith('acct:')) continue;
    const accountId = member.slice('acct:'.length);
    const owns = () => [...regs.accounts].some(([key, account]) => account === accountId && holdsPageGrant(regs, key, 'owner'));
    if (accountPageRole(regs, accountId) === null && !owns()) out.add(accountId);
  }
  return out;
}

const REFUSED = { ok: false as const, code: 'PRINCIPAL_SUSPENDED' as const, reason: 'PRINCIPAL_SUSPENDED: an administrator removed this account from the page' };
const NO_SIGN_IN = { ...REFUSED, reason: 'PRINCIPAL_SUSPENDED: what let this account in has ended' };
type Upload = { readonly signer?: unknown; readonly body?: { readonly credential?: { readonly accountId?: unknown } | null } };
type EntryItem = { readonly entry?: unknown };

function inspectEntry(raw: unknown): { readonly by: string; readonly stated: readonly string[] } | null {
  if (!(raw instanceof Uint8Array)) return null;
  try {
    const parsed = readEntry(decodeEntry(raw));
    const stated = parsed.says
      .filter(s => s.relation === 'join' || s.relation === 'credential')
      .map(s => {
        const v = s.value as { accountId?: unknown } | readonly unknown[] | null | undefined;
        return Array.isArray(v) ? v[0] : (v as { accountId?: unknown } | null | undefined)?.accountId;
      })
      .filter((a): a is string => typeof a === 'string');
    return { by: parsed.by, stated };
  } catch {
    return null;
  }
}

/**
 * One call against the log: which accounts the service refuses for it (`accounts`, asked by its
 * author's key), and `admit`, which runs the call without what names a removed account by a sign-in
 * the log has not seen yet. `noSignIn` says whether the host refuses an account such a sign-in for a
 * reason of its own (a membership that ended, an agent the page no longer grants).
 */
export function removalOf(regs: AuthorityRegisters, method: string, args: readonly unknown[], reader: Uint8Array | null, noSignIn: (account: string) => boolean = () => false) {
  const accounts = removedAccountsOf(regs);
  // A removed device reads as the log lets it, which is how it learns that it was removed
  const readerId = reader !== null ? principalOfSubject(deviceSubjectOf(hexOf(reader))) : null;
  const refused = (account: string) => accounts.has(account) && !(readerId !== null && regs.revoked.has(readerId));
  /** What an encoded entry is refused with, or null. */
  const names = (raw: unknown) => {
    const info = inspectEntry(raw);
    if (!info) return null;
    const authorAccount = accountOfDevice(regs, info.by);
    return [authorAccount, ...info.stated].some(a => a !== undefined && accounts.has(a)) ? REFUSED : info.stated.some(noSignIn) ? NO_SIGN_IN : null;
  };
  const signsIn = (upload: Upload | undefined) => {
    const account = upload?.body?.credential?.accountId;
    return typeof account !== 'string' ? null : accounts.has(account) ? REFUSED : noSignIn(account) ? NO_SIGN_IN : null;
  };
  async function admit(call: (args: readonly unknown[]) => Promise<unknown>): Promise<unknown> {
    const input = args[1] as { entry?: unknown; items?: readonly EntryItem[]; entries?: readonly EntryItem[]; content?: Upload } | undefined;
    const refusal = method === 'selfAdmit' ? names(input?.entry) : method === 'putContent' ? signsIn(args[0] as Upload) : null;
    if (refusal && method === 'putContent') throw Error(refusal.reason);
    if (refusal) return method === 'selfAdmit' ? { ok: false, code: refusal.code, reason: refusal.reason } : refusal;
    if (method === 'submitEntries' && Array.isArray(input?.items)) {
      const upload = signsIn(input.content);
      if (upload) return input.items.map(() => upload);
      const kept = input.items.filter(item => !names(item.entry));
      if (kept.length < input.items.length) {
        const results = kept.length ? [...await call([args[0], { ...input, items: kept }, ...args.slice(2)]) as readonly unknown[]] : [];
        return input.items.map(item => names(item.entry) ?? results.shift());
      }
    }
    if (method === 'submitTogether' && Array.isArray(input?.entries)) {
      const upload = signsIn(input.content);
      if (upload) return { ok: false, index: 0, code: upload.code, reason: upload.reason };
      const badIdx = input.entries.findIndex(item => names(item.entry) !== null);
      if (badIdx >= 0) {
        const bad = names(input.entries[badIdx]!.entry)!;
        return { ok: false, index: badIdx, code: bad.code, reason: bad.reason };
      }
    }
    return call(args);
  }
  return { refused, admit };
}
