/**
 * Whom an administrator removed from the page, and what the host refuses them: everything, from the
 * moment the removal is on the page's log, whatever sign-in or device key they bring, until an
 * administrator lets them back in.
 *
 * The log says it with the group `grp:removed` (session/log-removal.mjs, the only writer). This module
 * is the only reader on the host. From Chronolog 0.4 on a ban does this, and both go.
 */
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

type Fact = { readonly author?: unknown; readonly parts?: readonly { readonly kind?: unknown; readonly relation?: unknown; readonly tuple?: readonly unknown[] }[] };
/** The accounts whose sign-in a fact carries: a join's, a guest's credential's. */
const statedBy = (fact: Fact | null | undefined): string[] => (fact?.parts ?? [])
  .filter(p => p.kind === 'assertion' && (p.relation === 'join' || p.relation === 'credential')).map(p => p.tuple?.[0]).filter((a): a is string => typeof a === 'string');

const REFUSED = { ok: false as const, code: 'PRINCIPAL_SUSPENDED' as const, reason: 'PRINCIPAL_SUSPENDED: an administrator removed this account from the page' };
const NO_SIGN_IN = { ...REFUSED, reason: 'PRINCIPAL_SUSPENDED: what let this account in has ended' };
type Upload = { readonly signer?: unknown; readonly body?: { readonly credential?: { readonly accountId?: unknown } | null } };
type Item = { readonly publicFact?: Fact };

/**
 * One call against the log: which accounts the service refuses for it (`accounts`, asked by its
 * author's key), and `admit`, which runs the call without what names a removed account by a sign-in
 * the log has not seen yet. `noSignIn` says whether the host refuses an account such a sign-in for a
 * reason of its own (a membership that ended, an agent the page no longer grants).
 */
export function removalOf(regs: AuthorityRegisters, method: string, args: readonly unknown[], reader: Uint8Array | null, noSignIn: (account: string) => boolean = () => false) {
  const accounts = removedAccountsOf(regs);
  // A removed device reads as the log lets it, which is how it learns that it was removed
  const refused = (account: string) => accounts.has(account) && !(reader !== null && regs.revoked.has(hexOf(reader)));
  const authored = (fact: Fact | null | undefined) => (fact?.author instanceof Uint8Array ? accountOfDevice(regs, hexOf(fact.author)) : undefined);
  /** What `fact` is refused with, or null. */
  const names = (fact: Fact | null | undefined) => {
    const stated = statedBy(fact);
    return [authored(fact), ...stated].some(a => a !== undefined && accounts.has(a)) ? REFUSED : stated.some(noSignIn) ? NO_SIGN_IN : null;
  };
  const signsIn = (upload: Upload | undefined) => {
    const account = upload?.body?.credential?.accountId;
    return typeof account !== 'string' ? null : accounts.has(account) ? REFUSED : noSignIn(account) ? NO_SIGN_IN : null;
  };
  async function admit(call: (args: readonly unknown[]) => Promise<unknown>): Promise<unknown> {
    const input = args[1] as { joinFact?: Fact; publicFact?: Fact; items?: readonly Item[]; content?: Upload } | undefined;
    const refusal = method === 'selfAdmit' ? names(input?.joinFact) : method === 'submitAuthorityFact' ? names(input as Fact)
      : method === 'submitEntry' ? names(input?.publicFact) : method === 'putContent' ? signsIn(args[0] as Upload) : null;
    if (refusal && method === 'putContent') throw Error(refusal.reason);
    if (refusal) return method === 'selfAdmit' ? { ok: false, reason: refusal.reason } : refusal;
    if (method === 'submitEntries' && Array.isArray(input?.items)) {
      const upload = signsIn(input.content);
      if (upload) return input.items.map(() => upload);
      const kept = input.items.filter(item => !names(item.publicFact));
      if (kept.length < input.items.length) {
        const results = kept.length ? [...await call([args[0], { ...input, items: kept }, ...args.slice(2)]) as readonly unknown[]] : [];
        return input.items.map(item => names(item.publicFact) ?? results.shift());
      }
    }
    return call(args);
  }
  return { refused, admit };
}
