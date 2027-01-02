// What the rules of a page's log come to (Chronolog's AUTHORITY_MODEL.md §2.7), as a page asks them:
// who waits before they come in, whether several people agree to a change of access, and whether a
// key group is private to those who were given it there. Reads registers only, so the Worker, the
// page's owner and the command line share it without loading anything.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** A rule as the log has it. */
export type RuleRow = ReturnType<LogApplicationSession['rules']>[number];

/** What this reads of the log's registers (Chronolog's `AuthorityRegisters`). */
export interface RuleRegisters {
  readonly rules: ReadonlyMap<string, RuleRow>;
  readonly ruleAt: ReadonlyMap<string, readonly string[]>;
}
type Way = RuleRow['ways'][number];
type Agreement = Extract<Way, { readonly agree: unknown }>['agree'];

/** The rules that stand at a place itself. */
export const rulesAt = (regs: RuleRegisters, at: string): RuleRow[] =>
  (regs.ruleAt.get(at) ?? []).flatMap(id => regs.rules.get(id) ?? []);

/**
 * Who waits for somebody to let them in, though the page's host vouches for their sign-in: whoever the
 * page doesn't name, `every` one (Paranoid), or nobody (null). Chronolog's `approvesNewcomers`.
 */
export function approvesNewcomers(regs: RuleRegisters | null | undefined): 'unnamed' | 'every' | null {
  const rules = regs ? rulesAt(regs, '/').filter(rule => rule.to === undefined && rule.may.includes('enter')) : [];
  return rules.length === 0 ? null : rules.every(rule => rule.ways.includes('named')) ? 'unnamed' : 'every';
}

/** What a change of access on the page takes, where several people agree to it. */
export interface PageQuorum {
  /** The rule that says so. */
  readonly rule: string;
  /** What it holds back: words, as `govern`, and acts. */
  readonly may: readonly string[];
  /** How many have to agree; null where the rule names a part or the log's signers. */
  readonly need: number | null;
  /** Who counts: people, groups, or whoever holds a word (`has:govern`). */
  readonly of: readonly string[];
  /** Each person may put a new keyring in the place of their own without the others. */
  readonly renewOwnKeyrings: boolean;
}

/** What holds back making or unmaking who owns or administers the page. */
const HELD = ['govern', 'anchor', '*'] as const;
const agreement = (way: Way): Agreement | null => (typeof way === 'object' && way.agree.together !== true ? way.agree : null);

/**
 * The page's quorum: its rule at `/` by which several people agree to who owns and administers it. Null:
 * whoever governs does it alone.
 */
export function pageQuorum(regs: RuleRegisters | null | undefined): PageQuorum | null {
  if (!regs) return null;
  const top = rulesAt(regs, '/').filter(rule => rule.to === undefined);
  const rule = ['govern', 'anchor', '*'].flatMap(word => top.filter(r => r.may.includes(word) && r.ways.some(agreement)))[0];
  const agree = rule?.ways.map(agreement).find(a => a !== null);
  if (!rule || !agree) return null;
  return {
    rule: rule.id, may: rule.may, of: agree.of,
    need: typeof agree.need === 'number' ? agree.need : null,
    renewOwnKeyrings: !top.some(r => r.may.includes('renew')),
  };
}

/** Whether something other than one person's word stands between an administrator and who owns or administers the page. */
export const accessHeldBack = (regs: RuleRegisters): boolean =>
  rulesAt(regs, '/').some(rule => rule.to === undefined && HELD.some(word => rule.may.includes(word)));

/** The rule by which a key group is private to those who were given it there (Chronolog's `onlyHere`), or null: what holds on the page reaches it. */
export const groupCut = (regs: RuleRegisters | null | undefined, target: string): RuleRow | null =>
  (regs ? rulesAt(regs, target.replace(/^keys:/u, 'keys ')) : [])
    .find(rule => rule.to === undefined && rule.may.includes('*') && !rule.ways.some(way => way === 'named' || typeof way === 'object')) ?? null;

/** What makes a key group private to those who are given it there, and to whoever governs the page (Chronolog's `onlyHere`). */
export const onlyItsReaders = (group: string) => ({ relation: 'rule' as const, at: `keys ${group}`, may: ['*'], ways: ['here' as const, 'above' as const] });

/** Whether several people agree to who administers the page, and not only to who owns it. */
export const administratorsAgreed = (regs: RuleRegisters | null | undefined): boolean =>
  (regs ? rulesAt(regs, '/') : []).some(rule => rule.to === undefined && (rule.may.includes('anchor') || rule.may.includes('*')) && rule.ways.some(agreement));

/** An approval that what stands at a place takes before it changes (Chronolog's `askFirst`). */
export interface PageApproval {
  /** The page that may ask for it. */
  readonly origin: string;
  /** The passkey in the approval window and a second key. */
  readonly need?: 2;
  /** Whose approval counts, by their keys: only on a log that a group has, others go by the owner's passkeys. */
  readonly by?: readonly string[];
}

/** The approval that `held` at `at` takes by the rules that stand there, or null. */
export function approvalAt(regs: (RuleRegisters & { readonly signers: { readonly need: number | null } }) | null | undefined, at: string, held = 'bind'): PageApproval | null {
  const rules = (regs ? rulesAt(regs, at) : []).filter(rule => rule.to === undefined && rule.may.includes(held))
    .map(rule => rule.ways.flatMap(way => (typeof way === 'object' && way.agree.together === true ? [way.agree] : []))).filter(asked => asked.length > 0);
  const window = rules.flat().find(asked => asked.from !== undefined);
  if (!window?.from) return null;
  return {
    origin: window.from,
    ...(rules.length > 1 ? { need: 2 as const } : {}),
    ...(regs?.signers.need != null ? { by: window.of.map(who => who.replace(/^pid:/u, '')) } : {}),
  };
}
