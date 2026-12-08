// Governance on a page log: roles by default, an optional M-of-N quorum.
//
// Without a quorum (the default) an owner's device changes the log's governance alone. With one
// (`app.setQuorum({ threshold, approvers })`), every change that needs the `admin` capability
// (owner and admin grants and removals, lifting approval, widening its scope, the owner grant, open
// roles, org group rules, group and branch policies, routes, seals) becomes a proposal the
// approvers endorse; it applies once `threshold` approver accounts endorsed it. `governed(app, change)`
// runs a change and turns a quorum's refusal into that proposal, so every caller (a page's devices
// view, Home acting on a page) works the same either way.
import { isQuorumRequired } from '@chronolog/peer-session';

const refused = (code, message) => Object.assign(Error(message), { code });

/** Run `change()`; on a log whose quorum must approve it, propose it instead. Returns `{ applied }` or `{ proposed: { proposalId, applied } }`. */
export async function governed(app, change) {
  try {
    return { applied: true, value: await change() };
  } catch (error) {
    if (!isQuorumRequired(error)) throw error;
    return { applied: false, proposed: await app.propose(error.assertions) };
  }
}

const roleWord = { owner: 'owner', admin: 'administrator', 'key-courier': 'key courier', writer: 'writer', reader: 'reader' };
const short = key => (typeof key === 'string' ? `${key.slice(0, 8)}…` : 'a device');

/** One plain sentence for a proposed assertion (the panel shows the exact assertions under Technical details). */
export function describeAssertion(a, { name = key => short(key) } = {}) {
  switch (a?.relation) {
    case 'admit': return `Let ${a.accountId ?? name(a.principalHex)} in as ${roleWord[a.role] ?? a.role}`;
    case 'revoke_device': return `Remove ${name(a.principalHex)}`;
    case 'account_role': return a.role === null ? `Take ${a.accountId}'s role away` : `Make ${a.accountId} ${roleWord[a.role] ?? a.role}`;
    case 'admission_mode': return a.mode === 'approval' ? 'Require approval for new devices' : 'Let signed-in devices join without approval';
    case 'approval_scope': return a.scope === 'every' ? 'Hold every account back for approval' : 'Let named accounts join without approval';
    case 'approve_join': return `Let ${name(a.principalHex)} in with the role its account is given`;
    case 'default_join_role': return a.role === null ? 'Give signed-in accounts the page does not name no role (they ask to join)' : `Give signed-in accounts the page does not name the ${roleWord[a.role] ?? a.role} role`;
    case 'owner_grant': return `Give the owner's new devices the ${roleWord[a.role] ?? a.role} role`;
    case 'open_roles': return a.roles?.length ? `Let anyone join as ${a.roles.map(r => roleWord[r] ?? r).join(' or ')}` : 'Let nobody join without an account or invite';
    case 'org_group_role': return a.role === null ? `Stop admitting ${a.group} by its group` : `Admit members of ${a.group} as ${roleWord[a.role] ?? a.role}`;
    case 'group_policy': return 'Change who holds a key group';
    case 'branch_policy': return `Change who reads branch ${a.branch}`;
    case 'route': return `Route ${a.key} to ${a.branch ?? 'the default branch'}`;
    case 'quorum': return a.quorum ? `Require ${a.quorum.threshold} approvals for access changes` : 'Let each owner device change access alone';
    case 'seal': return `Seal ${a.action ?? 'a setting'} for good`;
    case 'delegate': return a.maxRole === null ? `Stop following ${a.alias === 'home' ? "Home's" : `${a.alias}'s`} list of people` : `Let ${a.alias === 'home' ? "Home's" : `${a.alias}'s`} list give roles up to ${roleWord[a.maxRole] ?? a.maxRole}`;
    default: return `Change ${a?.relation ?? 'governance'}`;
  }
}

/** The quorum a settings form describes: `threshold` of the given approvers (default: the owners). */
export function quorumConfig({ threshold, roles = ['owner'], accounts = [] } = {}) {
  const n = Number(threshold);
  if (!Number.isSafeInteger(n) || n < 1) throw refused('QUORUM_THRESHOLD_INVALID', 'Choose how many approvals an access change needs (at least 1).');
  const approvers = {
    ...(roles.length ? { roles: [...new Set(roles)].sort() } : {}),
    ...(accounts.length ? { accounts: [...new Set(accounts)].sort() } : {}),
  };
  if (!approvers.roles && !approvers.accounts) throw refused('QUORUM_APPROVERS_REQUIRED', 'Choose who approves access changes.');
  return { threshold: n, approvers };
}

/** `governance.*`: the log's quorum, its proposals, and endorsing or withdrawing them. */
export function governanceExtensions(app) {
  const state = () => ({
    quorum: app.quorum ?? null,
    approvers: app.quorum ? [...app.quorumApprovers()] : [],
    /** This device's account approves under the quorum. */
    approver: Boolean(app.quorum) && app.quorumApprovers().some(id => id === `account:${app.identity.accountId}` || id === `pk:${app.publicKeyHex}`),
    canManage: app.can('admin'),
    proposals: app.proposals().map(p => ({
      proposalId: p.proposalId, endorsements: p.endorsements, threshold: app.quorum?.threshold ?? 1,
      proposer: p.proposer, mine: p.proposerKey === app.publicKeyHex, endorsed: p.endorsers.includes(app.publicKeyHex),
      proposedAtMs: p.proposedAtMs, expiresAtMs: p.expiresAtMs,
      summary: p.assertions.map(a => describeAssertion(a)), assertions: p.assertions,
    })),
  });
  return {
    methods: {
      'governance.state': async () => { await app.sync().catch(() => {}); return state(); },
      /** Require `threshold` approvals (`{ threshold, roles?, accounts? }`), or lift the quorum (`null`). */
      'governance.setQuorum': async input => {
        const result = await app.setQuorum(input === null ? null : quorumConfig(input));
        return { proposed: result ?? null, state: state() };
      },
      'governance.endorse': async proposalId => ({ result: await app.endorse(proposalId), state: state() }),
      'governance.withdraw': async proposalId => { await app.withdrawProposal(proposalId); return state(); },
    },
    access: { 'governance.state': 'read', 'governance.setQuorum': 'write', 'governance.endorse': 'write', 'governance.withdraw': 'write' },
  };
}
