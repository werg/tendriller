// The right of an assistant to publish the pages it may change (server/src/assistant-access.ts): on the page's log
// a grant on each branch that people are given, and none on the page itself. It publishes a branch and takes its
// release back with that, and lets nobody in or out.

const BRANCH = 'branch:';
/** The role that publishes. On a branch it reaches nothing beside that branch. */
export const PUBLISHING_ROLE = 'admin';

/** What this reads of the log's registers (Chronolog's `AuthorityRegisters`). */
interface Registers {
  readonly grants: ReadonlyMap<string, { readonly subject: string; readonly role: string; readonly target: string; readonly untilMs?: number | undefined }>;
  readonly releases: ReadonlyMap<string, unknown>;
  readonly routes: ReadonlyMap<string, string>;
  readonly branchPolicies: ReadonlyMap<string, { readonly kind?: string | undefined }>;
  readonly timeMs: number;
}

/** The branches people are given: the default one and all that have a release, but nobody's personal one. */
const publishedBranches = (regs: Registers): string[] => [...new Set(['main', regs.routes.get('default') ?? 'main', ...regs.releases.keys()])]
  .filter(branch => regs.branchPolicies.get(branch)?.kind !== 'personal').sort();

/** The targets on which `subject` may publish now, and those where it lacks the right. */
export function publishingRights(regs: Registers, subject: string): { readonly held: readonly string[]; readonly lacking: readonly string[] } {
  const held = [...regs.grants.values()].filter(g => g.subject === subject && g.role === PUBLISHING_ROLE && g.target.startsWith(BRANCH) && (g.untilMs === undefined || g.untilMs > regs.timeMs)).map(g => g.target);
  return { held, lacking: publishedBranches(regs).map(branch => BRANCH + branch).filter(target => !held.includes(target)) };
}

/** Whether a page gives this right by itself: not where several people confirm who administers it. */
export const givesPublishing = (regs: { readonly quorum: { readonly gated: readonly string[] } | null }): boolean => !regs.quorum?.gated.includes('anchor');
