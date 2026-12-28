// Governance on a page log: roles by default, an optional M-of-N quorum.
//
// Without a quorum (the default) an owner's device changes the log's governance alone. With one
// (`setPageQuorum`: `threshold` approvals of the owners, administrators or named accounts), every
// change that needs `govern` (owners, lifting approval, widening its scope, the owner grant, group
// and branch policies, routes, seals) and every change to who holds the administrator role becomes a
// proposal the approvers endorse; it applies once `threshold` approver accounts endorsed it. Readers
// and writers, also by organization rules and open roles, are let in by one administrator: a quorum
// gates capabilities, and that needs only `admit`. `governed(app, change)`
// runs a change and turns a quorum's refusal into that proposal, so every caller (a page's devices
// view, Home acting on a page) works the same either way. A page may let each person replace their
// own key, like for like, without the others (`renewOwnKeyrings`; Chronolog's AUTHORITY_MODEL.md §2.8).
import { isQuorumRequired } from './log-primitives.ts';
import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';
import { registersOf } from './log-grants.ts';
import { approves } from './log-approval.ts';
import { deviceSubjectOf } from '@chronolog/peer-session';
import { REMOVED_GROUP } from '../contract/removed-group.ts';
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion as PeerAuthorityAssertion } from '@chronolog/peer-session';

export type LogProposalResult = Awaited<ReturnType<LogApplicationSession['propose']>>;
export type GatedQuorum = NonNullable<LogApplicationSession['quorum']>;
/** How the reader names a device's key. */
export interface DescribeOptions {
  name?: (key: string) => string;
}
/** What the quorum settings form gives (`quorumConfig`). */
export interface QuorumInput {
  threshold?: number | string;
  roles?: readonly string[];
  accounts?: readonly string[];
  /** Each person replaces their own key, like for like, without the other approvers. */
  renewOwnKeyrings?: boolean;
}

const refused = (code: string, message: string) => Object.assign(Error(message), { code });

/**
 * Run `change()`; on a log whose quorum must approve it, propose it instead. Returns `{ applied }` or `{ proposed: { proposalId, applied } }`.
 */
export async function governed<T>(
  app: LogApplicationSession,
  change: () => T | Promise<T>,
): Promise<{ applied: true; value: T } | { applied: false; proposed: LogProposalResult }> {
  try {
    return { applied: true, value: await change() };
  } catch (error) {
    if (!isQuorumRequired(error)) throw error;
    return { applied: false, proposed: await app.propose(error.assertions) };
  }
}

const roleWord: Readonly<Record<string, string>> = { owner: 'owner', admin: 'administrator', courier: 'key courier', writer: 'writer', reader: 'reader' };
const short = (key: unknown): string => (typeof key === 'string' ? `${key.slice(0, 8)}…` : 'a device');

/**
 * Plain sentences for a proposal's assertions: a role moved from one to another (a grant and the
 * revokes `setGrant` pairs with it) reads as one change.
 */
export function describeAssertions(assertions: readonly AuthorityAssertion[], options?: DescribeOptions): string[] {
  const granted = new Set(assertions.flatMap(a => (a?.relation === 'grant' ? [`${a.subject} ${a.target}`] : [])));
  // A keyring let in with its role and wrap key reads as one change too
  const keyrings = new Map(assertions.flatMap(a => (a?.relation === 'admit' && a.keyringScope === 'home' ? [[a.principalHex, assertions.find(g => g.relation === 'grant' && g.subject === deviceSubjectOf(a.principalHex))] as const] : [])));
  return assertions.filter(a => !(a?.relation === 'revoke_grant' && granted.has(`${a.subject} ${a.target}`))
    && !(a?.relation === 'member_wrap_key' && keyrings.has(a.principalHex))
    && !(a?.relation === 'grant' && [...keyrings.values()].includes(a)))
    .map(a => {
      const grant = a?.relation === 'admit' && a.keyringScope === 'home' ? keyrings.get(a.principalHex) : undefined;
      return grant?.relation === 'grant' ? `Let a new Home key manage this page as ${roleWord[grant.role] ?? grant.role}` : describeAssertion(a, options);
    });
}

/**
 * One plain sentence for a proposed assertion (the panel shows the exact assertions under Technical details).
 */
export function describeAssertion(a: AuthorityAssertion, { name = key => short(key) }: DescribeOptions = {}): string {
  const role = (r: string): string => roleWord[r] ?? r;
  const subject = (x: string): string => (x === '@anyone' ? 'anyone' : x === '@signed-in' ? 'signed-in accounts the page names no other way'
    : x?.startsWith('acct:') ? x.slice(5) : x?.startsWith('keyring:') ? `the ${x.slice(8)} keyrings` : x?.startsWith('org:') ? `members of ${x.slice(4)}`
      : x?.startsWith('grp:') ? `group ${x.slice(4)}` : x?.startsWith('pid:') ? `device ${x.slice(4, 12)}…` : x);
  const where = (t: string): string => (t === 'page' ? '' : t?.startsWith('keys:') ? ' on a key group' : t === 'topic:/' ? '' : t?.startsWith('topic:') ? ` on ${t.slice(6)}` : ` on ${t}`);
  switch (a?.relation) {
    case 'admit': return `Let ${a.accountId ?? (a.keyringScope ? `a ${a.keyringScope} keyring` : name(a.principalHex))} in`;
    case 'revoke_device': return `Remove ${name(a.principalHex)}`;
    case 'grant': if (a.subject === 'grp:owners' && a.target === 'page') return `Give the owner's new devices the ${role(a.role)} role`;
      return a.target?.startsWith('keys:') ? 'Change who holds a key group' : `Make ${subject(a.subject)} ${role(a.role)}${where(a.target)}`;
    case 'revoke_grant': return a.target?.startsWith('keys:') ? 'Change who holds a key group' : `Take ${role(a.role)}${where(a.target)} from ${subject(a.subject)}`;
    case 'target_policy': return a.target?.startsWith('keys:') ? 'Change who holds a key group' : `Change what ${a.target} inherits`;
    case 'default_role': return a.role === null ? 'Approve waiting devices with no role of their own' : `Approve waiting devices as ${role(a.role)}`;
    case 'settings': return a.limits?.guests !== undefined ? 'Change how much guests may write' : a.readers !== undefined ? `Change who reads ${a.topic === '/' ? 'the page' : a.topic}` : `Change the settings of ${a.topic === '/' ? 'the page' : a.topic}`;
    case 'role': return a.caps === null ? `Delete the role ${a.name}` : `Define the role ${a.name}`;
    case 'group_member': if (a.group === REMOVED_GROUP) return a.remove ? `Let ${subject(a.member)} back in` : `Keep ${subject(a.member)} out until an administrator lets them back in`;
      return a.remove ? `Take ${subject(a.member)} out of group ${a.group}` : `Add ${subject(a.member)} to group ${a.group}`;
    case 'admission_mode': return a.mode === 'approval' ? 'Require approval for new devices' : 'Let signed-in devices join without approval';
    case 'approval_scope': return a.scope === 'every' ? 'Hold every account back for approval' : 'Let named accounts join without approval';
    case 'approve_join': return `Let ${name(a.principalHex)} in${a.role ? ` as ${role(a.role)}` : ' with the role its account is given'}`;
    case 'branch_policy': return `Change who reads branch ${a.branch}`;
    case 'withdraw': return 'Take back a command this page stopped at';
    case 'route': return `Route ${a.key} to ${a.branch ?? 'the default branch'}`;
    case 'quorum': return a.quorum ? `Require ${Array.isArray(a.quorum.need) ? `${a.quorum.need[0]}/${a.quorum.need[1]}` : a.quorum.need} approvals for access changes${a.quorum.renewOwnKeyrings ? ', and let each person replace their own key without the others' : ''}` : 'Let each owner device change access alone';
    // (group_member on grp:approvers: who approves under a quorum chosen by account, above)
    case 'seal': return `Seal ${a.action ?? 'a setting'} for good`;
    case 'source': {
      const whose = a.name === 'home' ? "Home's" : `${a.name}'s`;
      return a.rule === null ? `Stop following ${whose} log` : `Follow ${whose} log`;
    }
    default: return `Change ${a?.relation ?? 'governance'}`;
  }
}

/**
 * What waits for the approvers: `govern`, and giving or taking any role that holds `anchor`, which
 * the administrator and owner roles do and no other. (No change needs `anchor` itself, so nothing
 * else waits.)
 */
const GATED = Object.freeze(['anchor', 'govern']);

/** The group of accounts a quorum chosen by name counts (`grp:approvers`). */
export const APPROVERS_GROUP = 'grp:approvers';
// Who approves, by role: the page's owners (`govern`), or its administrators too (`admit`)
const HOLDERS_OF_ROLE = { owner: 'holders:govern', admin: 'holders:admit' };

/**
 * The quorum a settings form describes: `threshold` approvals of the owners (`roles`, the default),
 * of the administrators (`roles: ['admin']`), or of the named `accounts` (the members of
 * `grp:approvers`). `GATED` changes wait for it. Returns `{ quorum, members }`:
 * `members`, the accounts `grp:approvers` must hold (null: the quorum counts by role).
 */
export function quorumConfig({ threshold, roles = ['owner'], accounts = [], renewOwnKeyrings = false }: QuorumInput = {}): { quorum: GatedQuorum; members: string[] | null } {
  const n = Number(threshold);
  if (!Number.isSafeInteger(n) || n < 1) throw refused('QUORUM_THRESHOLD_INVALID', 'Choose how many approvals an access change needs (at least 1).');
  const named = [...new Set(accounts)].sort();
  if (named.length > 0 && roles.length > 0) throw refused('QUORUM_APPROVERS_ONE_KIND', 'Choose approvers by role or by account, not both.');
  const renewing = renewOwnKeyrings === true ? { renewOwnKeyrings: true as const } : {};
  if (named.length > 0) return { quorum: { gated: GATED, need: n, approvers: APPROVERS_GROUP, ...renewing }, members: named };
  const byRole = roles.includes('admin') ? HOLDERS_OF_ROLE.admin : roles.includes('owner') ? HOLDERS_OF_ROLE.owner : null;
  if (byRole === null) throw refused('QUORUM_APPROVERS_REQUIRED', 'Choose who approves access changes.');
  return { quorum: { gated: GATED, need: n, approvers: byRole, ...renewing }, members: null };
}

/** Why a quorum more people would have to confirm than there are was refused, in words; any other error as it is. */
const tooFewApprovers = (error: unknown, needed: number) => ((error as { code?: unknown } | null)?.code !== 'AUTHORITY_QUORUM_LOCKOUT' ? error
  : refused('AUTHORITY_QUORUM_LOCKOUT', `${needed} people would have to confirm each change, and fewer approve here now. A person counts once, with all their devices and recovery codes. Make somebody else an administrator first; once a device of theirs is in, set this again.`));

/**
 * Put the page under `input`'s quorum (`quorumConfig`), or lift it (`null`): `grp:approvers` is
 * brought in step with the named accounts in the same fact. Under a quorum the change is proposed
 * (resolves the proposal); otherwise an owner's device applies it (resolves null).
 */
export async function setPageQuorum(app: LogApplicationSession, input: QuorumInput | null): Promise<LogProposalResult | null> {
  const assertions: AuthorityAssertion[] = [];
  let quorum: GatedQuorum | null = null;
  if (input !== null) {
    const config = quorumConfig(input);
    quorum = config.quorum;
    if (config.members !== null) {
      const regs = app.session.authority?.latest().registers;
      const held = new Set([...(regs?.groupMembers?.values() ?? [])].filter(m => m.group === APPROVERS_GROUP).map(m => m.member));
      const want = new Set(config.members.map(id => `acct:${id}`));
      for (const member of [...want].sort()) if (!held.has(member)) assertions.push({ relation: 'group_member', group: APPROVERS_GROUP, member });
      for (const member of [...held].sort()) if (!want.has(member)) assertions.push({ relation: 'group_member', group: APPROVERS_GROUP, member, remove: true });
    }
  }
  assertions.push({ relation: 'quorum', quorum });
  const needed = typeof quorum?.need === 'number' ? quorum.need : 0;
  if (app.quorum) return app.propose(assertions).catch(error => { throw tooFewApprovers(error, needed); });
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw tooFewApprovers(refused(res.code ?? 'QUORUM_REFUSED', `The quorum was refused: ${res.code}`), needed);
  return null;
}

/**
 * `governance.*`: the log's quorum, its proposals, and endorsing or withdrawing them.
 */
export function governanceExtensions(app: LogApplicationSession) {
  // The quorum as `governance.setQuorum` takes it
  const settings = () => {
    const quorum = app.quorum;
    if (!quorum) return null;
    const threshold = typeof quorum.need === 'number' ? quorum.need : 1;
    const renewing = quorum.renewOwnKeyrings ? { renewOwnKeyrings: true } : {};
    if (quorum.approvers === APPROVERS_GROUP) {
      const members = [...(registersOf(app)?.groupMembers.values() ?? [])].filter(m => m.group === APPROVERS_GROUP && m.member.startsWith('acct:'));
      return { threshold, roles: [], accounts: members.map(m => m.member.slice('acct:'.length)).sort(), ...renewing };
    }
    return { threshold, roles: [quorum.approvers === HOLDERS_OF_ROLE.admin ? 'admin' : 'owner'], accounts: [], ...renewing };
  };
  const state = () => ({
    quorum: app.quorum ?? null,
    settings: settings(),
    /** Whether changes to who is an administrator wait for the approvers too. */
    coversAdministrators: GATED.every(cap => app.quorum?.gated.includes(cap)),
    approvers: app.quorum ? [...app.quorumApprovers()] : [],
    /** This device's account (or this device) approves under the quorum. */
    approver: approves(app),
    canManage: app.can('admin'),
    proposals: app.proposals().map(p => ({
      proposalId: p.proposalId, endorsements: p.endorsements, threshold: typeof app.quorum?.need === 'number' ? app.quorum.need : 1,
      proposer: p.proposer, mine: p.proposerKey === app.id,
      endorsed: Object.values(p.voices ?? {}).some(v => v.says === 'yes' && v.by.includes(app.id)),
      proposedAtMs: p.proposedAtMs, expiresAtMs: p.expiresAtMs,
      summary: describeAssertions(p.assertions), assertions: p.assertions as readonly PeerAuthorityAssertion[],
    })),
  });
  return {
    methods: {
      'governance.state': async () => { await app.sync().catch(() => {}); return state(); },
      /** Require `threshold` approvals (`{ threshold, roles?, accounts? }`), or lift the quorum (`null`). */
      'governance.setQuorum': async (input: QuorumInput | null) => {
        const result = await setPageQuorum(app, input);
        return { proposed: result ?? null, state: state() };
      },
      'governance.endorse': async (proposalId: string) => ({ result: await app.endorse(proposalId), state: state() }),
      'governance.withdraw': async (proposalId: string) => { await app.withdrawProposal(proposalId); return state(); },
    },
    access: { 'governance.state': 'read', 'governance.setQuorum': 'write', 'governance.endorse': 'write', 'governance.withdraw': 'write' } satisfies OwnerAccess,
  };
}
