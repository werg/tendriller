/**
 * Which published branch a page serves to whom, from the page log's authority registers
 * (`logBranchState` in `log-service.ts`): each released branch with its `branch_policy`, the
 * participant routes, the `default` route's branch, and the log's members and administrators.
 * Every decision is Chronolog's one branch read rule (`evaluateBranchRead`,
 * `resolveBranchForPrincipal`); this file only says who the requesting principal is.
 */
import {
  evaluateBranchRead, resolveBranchForPrincipal,
  type BranchAdmission, type BranchPolicyLike, type BranchReadPrincipal,
} from '@chronolog/peer-session/kernel';
import { currentPrincipal, type Principal } from './access';
import type { Tendril } from './tendril';

/** The default branch of a page whose log names none, and of a page with no log yet. */
export const DEFAULT_BRANCH = 'main';

/** Branches, routes and the default branch, as branch policy reads them. */
export interface BranchView {
  readonly defaultBranch: string;
  readonly branches: Readonly<Record<string, { readonly policy?: BranchPolicyLike }>>;
  readonly routes: Readonly<Record<string, string>>;
}

/** A page log's branches as branch policy reads them (`logBranchState`). */
export interface LogBranchState {
  readonly kind: 'log';
  readonly pub: BranchView;
  readonly admission: BranchAdmission;
  /** The device keys an account holds on the log. */
  accountKeys(accountId: string): string[];
}

/** A page log's branches, routes and default branch. */
export const branchesOf = (state: LogBranchState): BranchView => state.pub;

/** The branch served at the plain URL: the log's `default` route (`main` when it names none or the page has no log). */
export const defaultBranchOf = (state: LogBranchState | null): string => state ? state.pub.defaultBranch : DEFAULT_BRANCH;

/** The log invites an account came through: the invites its approved guest links were made for. */
function accountInviteIds(t: Tendril, accountId: string): string[] {
  const out: string[] = [];
  for (const { link_id } of t.db.all<{ link_id: string }>('SELECT link_id FROM guest_accounts WHERE account_id = ? AND approved = 1 ORDER BY created_at DESC LIMIT 32', accountId)) {
    const invite = t.db.get<string | null>(`link_invite:${link_id}`, null);
    if (invite && !out.includes(invite)) out.push(invite);
  }
  return out;
}

function branchPrincipalOf(t: Tendril, current: Principal, state: LogBranchState | null): BranchReadPrincipal {
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  const accountId = current.kind === 'page' ? current.accountId : null;
  const keys = state && accountId ? state.accountKeys(accountId) : [];
  const linkId = current.kind === 'page' ? current.linkId : null;
  const inviteIds: string[] = [];
  const linkInvite = linkId ? t.db.get<string | null>(`link_invite:${linkId}`, null) : null;
  if (linkInvite) inviteIds.push(linkInvite);
  if (accountId) for (const invite of accountInviteIds(t, accountId)) if (!inviteIds.includes(invite)) inviteIds.push(invite);
  const isOwner = Boolean(current.kind === 'page' && accountId && accountId === ownerAccount);
  const isAnonymous = Boolean(current.kind === 'page' && current.openPublic === true && accountId === null);
  return { accountId, keys, linkId, inviteIds, isOwner, isAnonymous };
}

/**
 * The default branch still serves the host's bootstrap release before the log releases any branch
 * (a page whose first deploy came before its log): every admitted principal reads it.
 */
function bootstrapDefaultBranch(t: Tendril, pub: BranchView, branch: string): boolean {
  return !Object.hasOwn(pub.branches, branch)
    && branch === pub.defaultBranch
    && t.db.get<number>('current', 0) > 0;
}

/** Whether `principal` (or an anonymous visitor when `principal === null`) may read/load published branch `branch`. */
export function canReadBranch(
  t: Tendril,
  state: LogBranchState | null,
  principal: Principal | null,
  branch: string,
): { allowed: boolean; hidden: boolean } {
  const current = principal ? currentPrincipal(t, principal) : null;
  if (principal && !current) return { allowed: false, hidden: false };
  if (!state) return { allowed: true, hidden: false };
  const pub = state.pub;
  if (bootstrapDefaultBranch(t, pub, branch)) return { allowed: true, hidden: false };
  const bp: BranchReadPrincipal = current ? branchPrincipalOf(t, current, state) : { isAnonymous: true };
  return evaluateBranchRead(pub, branch, bp, state.admission);
}

export type BranchDeliveryDecision =
  | { readonly allowed: true; readonly branch: string; readonly defaultBranch: string; readonly personalized: boolean }
  | { readonly allowed: false; readonly branch: string | null; readonly defaultBranch: string; readonly hidden: boolean; readonly status: 403 | 404; readonly code: 'not_found' | 'branch_forbidden'; readonly message: string };

function evaluateBranchDeliveryForPrincipal(
  t: Tendril,
  state: LogBranchState | null,
  bp: BranchReadPrincipal,
  requestedBranch?: string | null,
): BranchDeliveryDecision {
  const defBranch = defaultBranchOf(state);
  const deny = (branch: string | null, hidden: boolean): BranchDeliveryDecision => ({
    allowed: false,
    branch,
    defaultBranch: defBranch,
    hidden,
    status: hidden ? 404 : 403,
    code: hidden ? 'not_found' : 'branch_forbidden',
    message: hidden ? 'Not found' : 'You do not have access to this branch',
  });
  if (!state) {
    const branch = requestedBranch || defBranch;
    return { allowed: true, branch, defaultBranch: defBranch, personalized: branch !== defBranch };
  }
  const pub = state.pub;
  const readAllowed = (branch: string): { allowed: boolean; hidden: boolean } =>
    bootstrapDefaultBranch(t, pub, branch) ? { allowed: true, hidden: false } : evaluateBranchRead(pub, branch, bp, state.admission);
  if (requestedBranch) {
    const access = readAllowed(requestedBranch);
    if (!access.allowed) return deny(requestedBranch, access.hidden);
    return { allowed: true, branch: requestedBranch, defaultBranch: defBranch, personalized: requestedBranch !== defBranch };
  }
  const availableBranches = new Set(t.db.all<{ branch: string }>('SELECT branch FROM branch_versions').map(r => r.branch));
  const resolved = resolveBranchForPrincipal(pub, bp, state.admission, availableBranches);
  if (resolved.branch === null) {
    const defAccess = readAllowed(resolved.defaultBranch);
    return deny(null, defAccess.hidden);
  }
  if (Object.hasOwn(pub.branches, resolved.branch)) {
    const access = readAllowed(resolved.branch);
    if (!access.allowed) return deny(resolved.branch, access.hidden);
  }
  return { allowed: true, branch: resolved.branch, defaultBranch: resolved.defaultBranch, personalized: resolved.personalized };
}

/**
 * Single branch-delivery authorization decision shared by root navigation, explicit `/~<branch>/`,
 * pinned versions, `_tendril/info`, `_tendril/publication-ready`, and fork/copy source reads.
 */
export function resolveBranchDelivery(
  t: Tendril,
  state: LogBranchState | null,
  principal: Principal | null,
  requestedBranch?: string | null,
): BranchDeliveryDecision {
  const current = principal ? currentPrincipal(t, principal) : null;
  if (principal && !current) {
    const defBranch = defaultBranchOf(state);
    return { allowed: false, branch: requestedBranch ?? null, defaultBranch: defBranch, hidden: false, status: 403, code: 'branch_forbidden', message: 'You do not have access to this branch' };
  }
  const bp: BranchReadPrincipal = current ? branchPrincipalOf(t, current, state) : { isAnonymous: true };
  return evaluateBranchDeliveryForPrincipal(t, state, bp, requestedBranch);
}

/** Branch-delivery decision for an authenticated account RPC (such as `/remix-source`). */
export function resolveBranchDeliveryForAccount(
  t: Tendril,
  state: LogBranchState | null,
  accountId: string,
  requestedBranch?: string | null,
): BranchDeliveryDecision {
  const isOwner = Boolean(accountId && accountId === t.db.get<string | null>('owner_account', null));
  const keys = state && accountId ? state.accountKeys(accountId) : [];
  const inviteIds = accountId ? accountInviteIds(t, accountId) : [];
  return evaluateBranchDeliveryForPrincipal(t, state, { accountId, keys, linkId: null, inviteIds, isOwner, isAnonymous: false }, requestedBranch);
}

/** The branch an anonymous visitor (no account, no link) reads, as the page's root routes them. */
export function resolveBranchDeliveryForAnonymous(t: Tendril, state: LogBranchState | null, requestedBranch?: string | null): BranchDeliveryDecision {
  return evaluateBranchDeliveryForPrincipal(t, state, { accountId: null, keys: [], linkId: null, inviteIds: [], isOwner: false, isAnonymous: true }, requestedBranch);
}

/**
 * Whether a principal's devices administer the page log: a signed-in account's devices, or a
 * granted agent's (`agent:<id>`), holding the log's owner or admin role.
 */
export function isLogAdministrator(t: Tendril, state: LogBranchState | null, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  if (!state || !current) return false;
  const accountId = current.kind === 'agent' ? `agent:${current.agentId}` : current.accountId;
  return accountId ? state.accountKeys(accountId).some(key => state.admission.isAdministrator(key)) : false;
}
