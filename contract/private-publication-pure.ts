// Pure, zero-runtime-dependency private-release helpers shared by browser boot shells
// (`kit-private-shell.mjs`) and the full publication module (`contract/private-publication.ts`).
// Kept free of Chronolog kernel/session imports so encrypted boot shells stay slim.
import type { ContentRef } from './content-batch.ts';

export const RELEASES = 'tendriller.releases';

/** One file of a private release: `content` names its bytes (private content, or on a public page a public blob). */
export interface PrivateReleaseFile {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
  readonly content: ContentRef;
}

export interface PrivateRelease {
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly treeRoot: string;
  readonly timestampMs: number;
  readonly files: readonly PrivateReleaseFile[];
  readonly buildAttestation?: object;
}

/** A releases topic's state (`RELEASES_SOURCE`). */
export interface PrivateReleasesState {
  readonly branches: Readonly<Record<string, { readonly current: PrivateRelease; readonly revision: number }>>;
  /** The revision that a branch without a release had last. */
  readonly withdrawn?: Readonly<Record<string, number>>;
  readonly routes?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
}

export interface ReleaseCandidate {
  readonly group: string;
  readonly branch: string;
  readonly isDefaultGroup: boolean;
  readonly isDefaultBranch: boolean;
  readonly record: PrivateRelease;
  readonly routes: Readonly<Record<string, string>>;
}

/** Whether `topic` holds a domain's private releases. */
export const isReleasesTopic = (topic: unknown): boolean =>
  topic === RELEASES || (typeof topic === 'string' && topic.endsWith(`/${RELEASES}`));

/**
 * Pick the private release this participant sees, from every group's decrypted releases state
 * (`{ [group]: state }`):
 * 1. an explicit `#~<branch>` fragment;
 * 2. an encrypted route match (`account:<id>` -> `pk:<hex>` -> `invite:<id>` -> `link:<id>`,
 *    preferring non-default confidential groups before the default group);
 * 3. the non-default group with the newest release (members of a confidential group land on it): the
 *    default branch it was given, or that release;
 * 4. the default group's default branch.
 */
export function resolveEncryptedBranch({
  publicationsByGroup,
  selfPublicKey,
  selfAccountId,
  selfInviteId,
  selfInviteIds,
  selfLinkId,
  fragmentBranch,
}: {
  readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null;
  readonly selfPublicKey?: string | null;
  readonly selfAccountId?: string | null;
  readonly selfInviteId?: string | null;
  readonly selfInviteIds?: readonly string[] | null;
  readonly selfLinkId?: string | null;
  readonly fragmentBranch?: string | null;
}): (ReleaseCandidate & { readonly available: readonly { readonly group: string; readonly branch: string }[] }) | null {
  const candidates: ReleaseCandidate[] = [];
  const groupRoutes: { readonly group: string; readonly isDefaultGroup: boolean; readonly routes: Readonly<Record<string, string>> }[] = [];
  for (const [group, state] of Object.entries(publicationsByGroup ?? {})) {
    if (!state || typeof state !== 'object') continue;
    const branches = state.branches && typeof state.branches === 'object' ? state.branches : {};
    const routes = state.routes && typeof state.routes === 'object' ? state.routes : {};
    const defaultBranch = typeof state.defaultBranch === 'string' ? state.defaultBranch : 'main';
    groupRoutes.push({ group, isDefaultGroup: group === 'default', routes });
    for (const [name, entry] of Object.entries(branches)) {
      if (entry?.current && Array.isArray(entry.current.files)) {
        candidates.push({ group, branch: name, isDefaultGroup: group === 'default', isDefaultBranch: name === defaultBranch, record: entry.current, routes });
      }
    }
  }
  if (candidates.length === 0) return null;
  const available = candidates.map(c => ({ group: c.group, branch: c.branch }));
  if (fragmentBranch) {
    const exact = candidates.find(c => !c.isDefaultGroup && c.branch === fragmentBranch)
      ?? candidates.find(c => c.branch === fragmentBranch);
    if (exact) return { ...exact, available };
  }
  const routeKeys: string[] = [];
  if (selfAccountId) routeKeys.push(`account:${selfAccountId}`, `acct:${selfAccountId}`);
  if (selfPublicKey) routeKeys.push(`pid:${selfPublicKey}`, `pk:${selfPublicKey}`);
  const inviteIds = [...new Set([
    ...(Array.isArray(selfInviteIds) ? selfInviteIds : []),
    ...(selfInviteId ? [selfInviteId] : []),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))];
  for (const id of inviteIds) routeKeys.push(`invite:${id}`);
  if (selfLinkId) routeKeys.push(`link:${selfLinkId}`);

  const orderedGroups = [
    ...groupRoutes.filter(g => !g.isDefaultGroup),
    ...groupRoutes.filter(g => g.isDefaultGroup),
  ];
  for (const routeKey of routeKeys) {
    const sameGroup = candidates.find(c => !c.isDefaultGroup && c.routes[routeKey] === c.branch)
      ?? candidates.find(c => c.routes[routeKey] === c.branch);
    if (sameGroup) return { ...sameGroup, available };
    for (const g of orderedGroups) {
      const targetBranch = g.routes[routeKey];
      if (typeof targetBranch !== 'string') continue;
      const crossGroup = candidates.find(c => !c.isDefaultGroup && c.branch === targetBranch)
        ?? candidates.find(c => c.branch === targetBranch);
      if (crossGroup) return { ...crossGroup, available };
    }
  }
  const newest = candidates.filter(c => !c.isDefaultGroup).sort((a, b) => (b.record.timestampMs ?? 0) - (a.record.timestampMs ?? 0))[0];
  const given = newest && publicationsByGroup?.[newest.group]?.defaultBranch;
  const subgroup = candidates.find(c => c.group === newest?.group && c.branch === given) ?? newest;
  const def = candidates.find(c => c.isDefaultGroup && c.isDefaultBranch) ?? candidates[0];
  const chosen = subgroup ?? def;
  if (!chosen) return null;
  return { ...chosen, available };
}
