// Declared key groups on a page log (`tendril.json` "groups"), as pure data: a declaration by
// label and who it is for, and the grants on its key group.
//
//   "groups": {
//     "journal": { "members": ["owner"], "agents": false },
//     "stats":   { "members": ["owner", "account:acct_bob"] }
//   }
//
// A group is the topic of its label with everything below it (`journal`, `journal/drafts`): the
// log's genesis seals that for the group's own key group (`settings.journal.readers`), and grants
// on the key group (`keys:<group>`, where a rule lets nothing from the page in) say who holds it. Names
// of topics and the grants are public metadata on the log; contents are not. The log's creator
// governs it, so it reads and keys every group.

import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import { onlyItsReaders } from './page-rules.ts';

/** A grant on a key group. */
export interface KeyGroupGrant {
  readonly subject: string;
  readonly role: string;
}

/** Who holds a group's keys; null: every member that reads the page. */
export type KeyGroupPolicy = readonly KeyGroupGrant[] | null;

/** A declared key group, checked. */
export interface GroupDeclaration {
  label: string;
  /** Selectors (`normalizeSelector`), sorted. */
  members: string[];
  /** Set when the group keeps agents out. */
  agents?: false;
}

export const groupFailure = (code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { code, ...extra });
const LABEL = /^[a-z][a-z0-9-]{0,63}$/u;
const SELECTOR = /^(?:owner|agents|home-recovery|role:(?:admin|writer|reader)|account:[A-Za-z0-9._:@+-]{1,128}|pk:[0-9a-f]{64})$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
export const SIGNING = /^[0-9a-f]{3904}$/u;
const ROLE_ALIASES: Readonly<Record<string, string>> = Object.freeze({ admin: 'role:admin', writer: 'role:writer', reader: 'role:reader', administrator: 'role:admin' });

/**
 * One member selector: `owner`, `agents`, `role:admin|writer|reader` (or `admin`...),
 * `account:<id>`, `pk:<principal id>` (or a bare one; `keyFingerprint` of the device key).
 */
export function normalizeSelector(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (SIGNING.test(raw.replace(/^pk:/u, ''))) throw groupFailure('group_member_whole_key', 'Name a device by its principal id, pk:<64 hex> (keyFingerprint of the key), not by the whole key.');
  const selector = FINGERPRINT.test(raw) ? `pk:${raw}` : ROLE_ALIASES[raw] ?? raw.replace(/^role:administrator$/u, 'role:admin');
  if (!SELECTOR.test(selector)) throw groupFailure('group_member_invalid', `Group member "${raw}" is not owner, agents, role:admin|writer|reader, account:<id> or pk:<principal id>.`);
  return selector;
}

/**
 * A group declaration as written in `tendril.json` (`groups.<label>`): members, and whether
 * agents are included (default true: agents see what their person sees). A page log's key groups
 * take no envelope policy, so a `policy` is refused rather than accepted and ignored.
 */
export function normalizeGroupDeclaration(label: string, declaration: unknown): GroupDeclaration {
  const raw = declaration as Partial<Record<'members' | 'topics' | 'agents' | 'policy', unknown>> | null | undefined;
  if (!LABEL.test(label ?? '') || label === 'authority' || label === 'votes') throw groupFailure('group_label_invalid', `Group label "${label}" must be the name of a topic, in lowercase letters, digits and dashes.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw groupFailure('group_declaration_invalid', `groups.${label} must be an object with members.`);
  if (!Array.isArray(raw.members) || raw.members.length === 0) throw groupFailure('group_declaration_invalid', `groups.${label}.members lists who reads it (owner, account:<id>, role:reader, ...).`);
  if (raw.topics !== undefined) throw groupFailure('group_declaration_invalid', `groups.${label}.topics: a group holds the topic ${label} and everything below it (${label}/notes). Name its topics so.`);
  if (raw.agents !== undefined && typeof raw.agents !== 'boolean') throw groupFailure('group_declaration_invalid', `groups.${label}.agents is true or false.`);
  if (raw.policy !== undefined) throw groupFailure('group_declaration_invalid', `groups.${label}.policy is not supported: a page log's key groups take no envelope policy (padding, hidden authors, rotation rules).`);
  return {
    label,
    members: [...new Set(raw.members.map(normalizeSelector))].sort(),
    ...(raw.agents === false ? { agents: false } : {}),
  };
}

// The owner's accounts (`grp:owners`, whatever the owner grant), and the passkey keyrings and
// Home's keyring that unlock the owner's own devices: they read what the owner reads. The host's
// central access keyring delivers the group's keys too (`courier`).
const OWNER_KEYRINGS = Object.freeze([['grp:owners', 'reader'], ['keyring:account', 'reader'], ['keyring:page', 'reader'], ['keyring:home', 'reader'], ['keyring:central', 'courier']] as const);

/**
 * The target of a key group's authority: who reads it (`read` on `keys:<group>`).
 */
export const keysTarget = (group: string): string => `keys:${group}`;

/**
 * Who holds a declared group's keys, as the grants on its key group (Chronolog's authority model:
 * a rule at `keys <group>` (`onlyHere`) lets only grants there, and governing the page,
 * give `read`). `null`: no cut, so every member that reads the page reads the group.
 * - `owner`: the page's owners read it as governors, and its owner accounts (`grp:owners`) whatever
 *   the owner grant; their passkey keyrings, Home's keyring and the central access keyring are
 *   granted it (`keyring:<scope>`);
 * - `home-recovery`: the recovery keyrings (`keyring:recovery`);
 * - `agents`: the page's agents (`grp:agents`, which the page's administrators keep in step with
 *   the host's agents and hosted connections, session/log-page.ts `syncAgentRoles`);
 * - `role:reader`: every member, so no cut;
 * - `role:writer`, `role:admin`: the subjects `pageGrants` names with that role or a stronger one
 *   (the page's own grants when the policy is written: `@signed-in`'s, an account's);
 * - `account:<id>`: that account (`acct:<id>`); `pk:<principal id>`: that device (`pid:<id>`).
 * `agents: false` grants no agent subject (an agent that governs the page still reads it).
 * Returns the grants sorted, each `{ subject, role }`.
 */
export function logGroupPolicy(
  decl: GroupDeclaration,
  { pageGrants = [] }: { readonly pageGrants?: readonly { readonly subject: string; readonly role: string; readonly target: string }[] } = {},
): KeyGroupPolicy {
  if (decl.members.includes('role:reader')) return null;
  const grants = new Map<string, string>();
  const add = (subject: string, role: string): void => { if (!grants.has(subject) || role === 'courier') grants.set(subject, role); };
  for (const selector of decl.members) {
    if (selector === 'owner') for (const [subject, role] of OWNER_KEYRINGS) add(subject, role);
    else if (selector === 'home-recovery') add('keyring:recovery', 'reader');
    else if (selector === 'agents') { if (decl.agents !== false) add('grp:agents', 'reader'); }
    else if (selector === 'role:writer' || selector === 'role:admin') {
      const strong = selector === 'role:admin' ? ['owner', 'admin'] : ['owner', 'admin', 'writer'];
      for (const g of pageGrants) if (g.target === 'page' && strong.includes(g.role) && !(decl.agents === false && /^acct:(?:agent|mcp):/u.test(g.subject))) add(g.subject, 'reader');
    }
    else if (selector.startsWith('account:')) add(`acct:${selector.slice('account:'.length)}`, 'reader');
    else if (selector.startsWith('pk:')) add(`pid:${selector.slice(3)}`, 'reader');
  }
  return [...grants].map(([subject, role]) => ({ subject, role })).sort((x, y) => (x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0));
}

/**
 * The authority assertions that write `policy` (`logGroupPolicy`) for key group `group` on a new log.
 */
export function groupPolicyAssertions(group: string, policy: KeyGroupPolicy): AuthorityAssertion[] {
  if (policy === null) return [];
  const target = keysTarget(group);
  return [onlyItsReaders(group), ...policy.map(g => ({ relation: 'grant' as const, subject: g.subject, role: g.role, target }))];
}

/**
 * Every declared group of a manifest (`{ [label]: declaration }`), validated.
 */
export function declaredGroups(manifest: { readonly groups?: unknown } | null | undefined): Record<string, GroupDeclaration> {
  const raw = manifest?.groups ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw groupFailure('group_declaration_invalid', '"groups" maps labels to { members }.');
  return Object.fromEntries(Object.entries(raw).map(([label, decl]) => [label, normalizeGroupDeclaration(label, decl)]));
}
