// The right of an assistant to publish the pages it may change (server/src/assistant-access.ts), as a device that
// governs a page gives it on the page's log. On the page it stays a writer: it lets nobody in or out, and is no
// administrator to the page's own programs. What it gets besides:
// - `PUBLISH`, a capability that the log declares, which the program of private releases asks for (private-publication.ts);
// - on each branch that people are given, the role that publishes it and takes its release back.
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';

const PAGE = 'page', BRANCH = 'branch:';
export const PUBLISH = 'tendriller.publish';
/** The page-wide role, which has `PUBLISH` and nothing else. */
const PUBLISHER = 'publisher';
/** The role on a branch. It reaches nothing beside that branch. */
const ON_BRANCH = 'admin';

/** What this reads of the log's registers (Chronolog's `AuthorityRegisters`). */
interface Registers {
  readonly grants: ReadonlyMap<string, { readonly subject: string; readonly role: string; readonly target: string; readonly untilMs?: number | undefined }>;
  readonly capabilities: ReadonlyMap<string, unknown>;
  readonly roleDefs: ReadonlyMap<string, { readonly caps: readonly string[] }>;
  readonly releases: ReadonlyMap<string, unknown>;
  readonly routes: ReadonlyMap<string, string>;
  readonly branchPolicies: ReadonlyMap<string, { readonly kind?: string | undefined }>;
  readonly timeMs: number;
}
interface Right { readonly role: string; readonly target: string }

/** The branches people are given: the default one, `preview` (`P~preview/`) and all that have a release, but nobody's personal one. */
const publishedBranches = (regs: Registers): string[] => [...new Set(['main', 'preview', regs.routes.get('default') ?? 'main', ...regs.releases.keys()])]
  .filter(branch => regs.branchPolicies.get(branch)?.kind !== 'personal').sort();

const publishes = ({ role, target }: Right): boolean => target === PAGE ? role === PUBLISHER : role === ON_BRANCH && target.startsWith(BRANCH);

/** What `subject` holds now of the right to publish, and what it lacks of it. */
export function publishingRights(regs: Registers, subject: string): { readonly held: readonly Right[]; readonly lacking: readonly Right[] } {
  const held = [...regs.grants.values()].filter(g => g.subject === subject && publishes(g) && (g.untilMs === undefined || g.untilMs > regs.timeMs)).map(({ role, target }) => ({ role, target }));
  const all: Right[] = [{ role: PUBLISHER, target: PAGE }, ...publishedBranches(regs).map(branch => ({ role: ON_BRANCH, target: BRANCH + branch }))];
  return { held, lacking: all.filter(({ target }) => !held.some(right => right.target === target)) };
}

/**
 * What a page's log says once before anybody can hold `PUBLISH`; empty where it said so. Owners and
 * administrators get it too: they publish anyway, and whoever confirms a device has to have all that it gets.
 */
export const publishingRole = (regs: Registers): AuthorityAssertion[] => [
  ...(regs.capabilities.has(PUBLISH) ? [] : [{ relation: 'capability' as const, name: PUBLISH, label: 'Publish the page', defaultRoles: ['owner', 'admin'] }]),
  ...(regs.roleDefs.has(PUBLISHER) ? [] : [{ relation: 'role' as const, name: PUBLISHER, label: 'Publishes the page', caps: [PUBLISH] }]),
];

/**
 * Whether a page gives this right by itself: not where several people confirm who owns or administers it, and
 * not where the page has a role of its own by that name, which could let an assistant do anything.
 */
export function givesPublishing(regs: { readonly quorum: { readonly gated: readonly string[] } | null; readonly roleDefs: Registers['roleDefs'] }): boolean {
  if (regs.quorum?.gated.some(cap => cap === 'govern' || cap === 'anchor')) return false;
  const caps = regs.roleDefs.get(PUBLISHER)?.caps;
  return caps === undefined || (caps.length === 1 && caps[0] === PUBLISH);
}
