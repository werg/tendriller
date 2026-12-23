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
/** The account a fact acts for: the sign-in it carries (a join, a guest's credential), else its author's. */
function actsFor(regs: AuthorityRegisters, fact: Fact | null | undefined): (string | undefined)[] {
  const stated = (fact?.parts ?? []).filter(p => p.kind === 'assertion' && (p.relation === 'join' || p.relation === 'credential')).map(p => p.tuple?.[0]);
  const author = fact?.author instanceof Uint8Array ? accountOfDevice(regs, hexOf(fact.author)) : undefined;
  return [author, ...stated.filter((a): a is string => typeof a === 'string')];
}

const REFUSED = { ok: false as const, code: 'PRINCIPAL_SUSPENDED' as const, reason: 'PRINCIPAL_SUSPENDED: an administrator removed this account from the page' };
type Upload = { readonly signer?: unknown; readonly body?: { readonly credential?: { readonly accountId?: unknown } | null } };
type Item = { readonly publicFact?: Fact };

/**
 * One call against the log: which accounts the service refuses for it (`accounts`, asked by its
 * author's key), and `admit`, which runs the call without what names a removed account by a sign-in
 * the log has not seen yet.
 */
export function removalOf(regs: AuthorityRegisters, method: string, args: readonly unknown[], reader: Uint8Array | null) {
  const accounts = removedAccountsOf(regs);
  // A removed device reads as the log lets it, which is how it learns that it was removed
  const refused = (account: string) => accounts.has(account) && !(reader !== null && regs.revoked.has(hexOf(reader)));
  const names = (fact: Fact | null | undefined) => actsFor(regs, fact).some(a => a !== undefined && accounts.has(a));
  const signsIn = (upload: Upload | undefined) => typeof upload?.body?.credential?.accountId === 'string' && accounts.has(upload.body.credential.accountId);
  async function admit(call: (args: readonly unknown[]) => Promise<unknown>): Promise<unknown> {
    if (accounts.size === 0) return call(args);
    const input = args[1] as { joinFact?: Fact; publicFact?: Fact; items?: readonly Item[]; content?: Upload } | undefined;
    if (method === 'selfAdmit' && names(input?.joinFact)) return { ok: false, reason: REFUSED.reason };
    if (method === 'submitAuthorityFact' && names(input as Fact)) return REFUSED;
    if (method === 'submitEntry' && names(input?.publicFact)) return REFUSED;
    if (method === 'putContent' && signsIn(args[0] as Upload)) throw Error(REFUSED.reason);
    if (method === 'submitEntries' && Array.isArray(input?.items)) {
      if (signsIn(input.content)) return input.items.map(() => REFUSED);
      const kept = input.items.filter(item => !names(item.publicFact));
      if (kept.length < input.items.length) {
        const results = kept.length ? [...await call([args[0], { ...input, items: kept }, ...args.slice(2)]) as readonly unknown[]] : [];
        return input.items.map(item => (names(item.publicFact) ? REFUSED : results.shift()));
      }
    }
    return call(args);
  }
  return { refused, admit };
}
