// What the page host reads from its page log's authority (docs/AUTHORITY_MODEL.md in Chronolog):
// grants of roles on targets, judged by Chronolog's evaluator. The host mirrors a few answers
// (open roles, organization group rules, member accounts) into its own tables for routing.
import {
  ANYONE,
  PAGE,
  grantKey,
  membersOf,
  pageRoleOf,
  deviceSubjectOf,
  type AuthorityRegisters,
} from '@chronolog/peer-session';
import type { DomainLogGenesis } from '@chronolog/peer-session/log-service';

// The rest of the host takes Chronolog's grant vocabulary from here: the dev line exports it only
// from the package root, and this module is the host's one reader of page authority.
export { PAGE, SIGNED_IN, guestContentStanding, isJoined, type AuthorityRegisters } from '@chronolog/peer-session';

type Grants = Pick<AuthorityRegisters, 'grants' | 'timeMs'>;

/** Whether a grant still holds at the registers' authority time. */
const current = (untilMs: number | undefined, timeMs: number) => untilMs === undefined || untilMs > timeMs;

/** The roles `subject` holds on the page itself by its own grants (`@anyone`, `org:<group>`, a device's `pid:`). */
export function pageGrantsTo(regs: Grants, subject: string): string[] {
  const roles: string[] = [];
  for (const g of regs.grants.values()) if (g.subject === subject && g.target === PAGE && current(g.untilMs, regs.timeMs)) roles.push(g.role);
  return roles.sort();
}

/** The roles the page is open to anyone as: its grants to `@anyone` on the page. */
export function openRolesOf(regs: Grants): string[] {
  return pageGrantsTo(regs, ANYONE);
}

// The standard roles that read, and that write (docs/AUTHORITY_MODEL.md in Chronolog)
const READING_ROLES = new Set(['owner', 'admin', 'courier', 'writer', 'reader']);
const WRITING_ROLES = new Set(['owner', 'admin', 'writer']);
/** Whether anyone reads the page, given `@anyone`'s roles (grants are a union: a writer reads too). */
export const openReads = (openRoles: readonly string[]): boolean => openRoles.some(r => READING_ROLES.has(r));
/** Whether anyone writes on the page, given `@anyone`'s roles. */
export const openWrites = (openRoles: readonly string[]): boolean => openRoles.some(r => WRITING_ROLES.has(r));

/** The organization group rules: the role each attested group (`org:<kind>:<id>`) holds on the page. */
export function orgGroupGrantsOf(regs: Grants): Map<string, string> {
  const out = new Map<string, string>();
  for (const g of regs.grants.values()) {
    if (!g.subject.startsWith('org:') || g.target !== PAGE || !current(g.untilMs, regs.timeMs)) continue;
    const group = g.subject.slice('org:'.length);
    // A group granted two roles shows the stronger: the standard ones come from owner down
    const prior = out.get(group);
    out.set(group, prior === undefined ? g.role : strongestRole([prior, g.role])!);
  }
  return out;
}

const ROLE_ORDER = ['owner', 'admin', 'courier', 'writer', 'reader'];

/** The strongest of `roles` (the standard ones from owner down, then defined ones by name), or null. */
export function strongestRole(roles: readonly string[]): string | null {
  const rank = (r: string) => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? ROLE_ORDER.length : i; };
  return [...roles].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
}

/** The page owner's accounts (`grp:owners`, session/log-grants.mjs): its grant on the page is the owner grant. */
export const OWNERS_GROUP = 'grp:owners';

/** The owner grant: the role `grp:owners` holds on the page, else `owner` (the creator account's genesis grant). */
export function ownerGrantOf(regs: Grants): string {
  return strongestRole(pageGrantsTo(regs, OWNERS_GROUP)) ?? 'owner';
}

/** The role an account holds on the page: its own grants, and the owner grant when it is one of `grp:owners`. */
export function accountPageRole(regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'groupMembers'>, accountId: string): string | null {
  const subject = `acct:${accountId}`;
  const roles = pageGrantsTo(regs, subject);
  for (const m of regs.groupMembers.values()) {
    if (m.group === OWNERS_GROUP && m.member === subject && current(m.untilMs, regs.timeMs)) roles.push(...pageGrantsTo(regs, OWNERS_GROUP));
  }
  return strongestRole(roles);
}

/** Whether device `principalHex` holds `role` on the page by a grant to its own key. */
export function holdsPageGrant(regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'revoked'>, principalHex: string, role: string): boolean {
  if (regs.revoked.has(principalHex)) return false;
  const g = regs.grants.get(grantKey(deviceSubjectOf(principalHex), role, PAGE));
  return g !== undefined && current(g.untilMs, regs.timeMs);
}

/** The account a device signed in as on the page (an attested join, or an admission bound to it). */
export function accountOfDevice(regs: Pick<AuthorityRegisters, 'accounts' | 'settledJoins'>, principalHex: string): string | undefined {
  return regs.accounts.get(principalHex) ?? regs.settledJoins.get(principalHex);
}

/** A keyring's scope (`recovery`, `central`, `invite:<id>`), or undefined for an ordinary device. */
export function keyringScopeOf(regs: Pick<AuthorityRegisters, 'keyringScopes'>, principalHex: string): string | undefined {
  return regs.keyringScopes.get(principalHex);
}

export interface PageMember {
  readonly publicKey: string;
  /** The page role it holds, for display (`pageRoleOf`). */
  readonly role: string;
  readonly accountId: string | null;
  readonly keyringScope: string | null;
}

/** The page's members (joined and holding `read` on the page), each with its role for display. */
export function pageMembers(genesis: DomainLogGenesis, regs: AuthorityRegisters): PageMember[] {
  const out: PageMember[] = [];
  for (const publicKey of membersOf(genesis, regs)) {
    const role = pageRoleOf(genesis, regs, publicKey);
    if (role === null) continue;
    out.push({ publicKey, role, accountId: accountOfDevice(regs, publicKey) ?? null, keyringScope: keyringScopeOf(regs, publicKey) ?? null });
  }
  return out;
}

/** Whether a page role administers the page (the host's `isAdministrator`: owners and administrators). */
export const administers = (role: string | null | undefined): boolean => role === 'owner' || role === 'admin';

const genesisCache = new Map<string, DomainLogGenesis>();
/** A log's genesis if this isolate read it already (`cachedGenesis`), for synchronous callers. */
export function knownGenesis(logId: string): DomainLogGenesis | undefined {
  return genesisCache.get(logId);
}

/** A log's genesis, kept once read: a genesis never changes. */
export async function cachedGenesis(service: { genesisOf(logId: string): Promise<DomainLogGenesis> }, logId: string): Promise<DomainLogGenesis> {
  const kept = genesisCache.get(logId);
  if (kept !== undefined) return kept;
  const genesis = await service.genesisOf(logId);
  if (genesisCache.size >= 256) genesisCache.delete(genesisCache.keys().next().value!);
  genesisCache.set(logId, genesis);
  return genesis;
}
