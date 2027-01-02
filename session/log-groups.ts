// Declared key groups of an open page log: a group's policy as the log holds it, and changing it.
// The declarations and the grants they come to are `contract/page-groups.ts`.
import { groupFailure, keysTarget, SIGNING } from '../contract/page-groups.ts';
import type { KeyGroupGrant, KeyGroupPolicy } from '../contract/page-groups.ts';
import { groupCut, onlyItsReaders } from '../contract/page-rules.ts';
import type { AuthorityRegisters, LogApplicationSession } from './log-primitives.ts';

export {
  declaredGroups,
  groupPolicyAssertions,
  keysTarget,
  logGroupPolicy,
  normalizeGroupDeclaration,
  normalizeSelector,
} from '../contract/page-groups.ts';
export type { GroupDeclaration, KeyGroupGrant, KeyGroupPolicy } from '../contract/page-groups.ts';

/**
 * A device key's principal id, as a `pk:` selector names the device: Chronolog's `pid:` subject of
 * the key (SHA-256 over its bytes with the principal domain tag, 64 hex; a whole ML-DSA-65 key is
 * 3,904 hex).
 */
export async function keyFingerprint(publicKeyHex: unknown): Promise<string> {
  if (typeof publicKeyHex !== 'string' || !SIGNING.test(publicKeyHex)) throw groupFailure('group_member_invalid', 'A device key is 3,904 lowercase hex.');
  const { deviceSubjectOf } = await import('../contract/chronolog-keys.ts');
  return deviceSubjectOf(publicKeyHex).slice('pid:'.length);
}

/**
 * Key group `group`'s policy as the log holds it (`registers`: the authority registers), `logGroupPolicy`'s form.
 */
export function groupPolicyOf(registers: AuthorityRegisters | null | undefined, group: string): KeyGroupPolicy {
  const target = keysTarget(group);
  if (!registers || !groupCut(registers, target)) return null;
  return [...registers.grants.values()].filter(g => g.target === target && (g.untilMs === undefined || g.untilMs > registers.timeMs))
    .map(g => ({ subject: g.subject, role: g.role })).sort((x, y) => (x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0));
}

/**
 * Move key group `group`'s policy on the log to `policy` (`logGroupPolicy`'s form, or null: every
 * member reads it): grants first, then the rule that lets nobody else in, so the group never stands without its readers.
 * A narrower policy rotates the group's key (Chronolog rotates on a grant that narrows a reader set).
 */
export async function setGroupPolicy(app: LogApplicationSession, group: string, policy: KeyGroupPolicy): Promise<void> {
  const registers = app.session.authority?.latest().registers;
  const current = groupPolicyOf(registers, group) ?? [];
  const target = keysTarget(group);
  const key = (g: KeyGroupGrant): string => `${g.subject} ${g.role}`;
  const wanted = new Set((policy ?? []).map(key));
  for (const g of policy ?? []) if (!current.some(c => key(c) === key(g))) await app.grant({ subject: g.subject, role: g.role, target });
  for (const g of current) if (!wanted.has(key(g))) await app.revokeGrant({ subject: g.subject, role: g.role, target });
  const cut = groupCut(registers, target);
  if (policy !== null && cut === null) await app.rule(onlyItsReaders(group));
  else if (policy === null && cut !== null) await app.endRule(cut.id);
}
