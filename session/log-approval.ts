// Pages that approve each device and ask several approvers for access changes (a quorum,
// session/log-governance.ts): there a new device of an approver is let in by a proposal. What a
// waiting device and the approvers are told about it, and whose recovery codes the page knows.
import { bytesToHex, principalOfSubject } from '@chronolog/peer-session';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion, LogPrincipalIdentity } from '@chronolog/peer-session/log-service';
import { accountRoleOf, outranks, quorumOf, registersOf } from './log-grants.ts';
import { approvalRole } from './log-home-delegation.ts';
import { accountSubject } from './log-primitives.ts';
import type { LogApplicationSession } from './log-primitives.ts';
import type { ApprovalNeeded } from './log-admission.ts';

export type KeyringMember = ReturnType<LogApplicationSession['keyrings']>[number];
export type LogProposal = ReturnType<LogApplicationSession['proposals']>[number];
export type JoinRequest = ReturnType<LogApplicationSession['joinRequests']>[number];

const refused = (code: string, message: string) => Object.assign(Error(message), { code });

/** The scope a recovery code's keyring is admitted under (`keyring:recovery`). */
export const RECOVERY_SCOPE = 'recovery';

/** The person behind a key: its account (a waiting device's: the one it signed in as), or for a keyring the account of who enrolled it. */
function personOf(app: LogApplicationSession, key: string): string | null {
  const regs = registersOf(app), id = principalOfSubject(deviceSubjectOf(key));
  return regs?.accounts.get(id) ?? regs?.keyringOwners.get(id)?.accountId ?? regs?.joinRequests.get(id)?.accountId ?? null;
}

/** Whether `key` stands behind a request: it, or another key of its person, confirmed it. */
function confirmedBy(app: LogApplicationSession, request: LogProposal, key: string): boolean {
  const person = personOf(app, key);
  return Object.values(request.voices ?? {}).some(v => v.says === 'yes' && v.by.some(other => other === key || (person !== null && personOf(app, other) === person)));
}

/**
 * Whether a key may ask the approvers to let in a device of this account: it can do all the account
 * can. A request is judged by who opened it, however many confirm: one that an administrator opened
 * for an owner's device never lets it in.
 */
function mayAsk(app: LogApplicationSession, key: string, accountId: string): boolean {
  const regs = registersOf(app);
  return regs !== null && !outranks(app.genesis, regs, accountSubject(accountId), deviceSubjectOf(key), Date.now());
}

/** What lets a waiting device in as it asked: with its account's role, or the one its request names. */
function approvalOf(app: LogApplicationSession, request: JoinRequest): { readonly relation: 'approve_join'; readonly principalHex: string; readonly role?: string } {
  const role = approvalRole(app, request);
  return { relation: 'approve_join', principalHex: request.principalHex, ...(role === 'inherit' ? {} : { role }) };
}

/** How many agreed to a proposal; where several rules ask, in the one that lacks most. */
export const agreedTo = (proposal: LogProposal): number => proposal.ballots.length === 0 ? 0 : Math.min(...proposal.ballots.map(ballot => ballot.yes));

/**
 * The open requests to let a waiting device in, most confirmed first: those that ask for just that,
 * as it asked, by somebody who may (`mayAsk`). Whoever confirms the device agrees to nothing else.
 */
function openRequests(app: LogApplicationSession, request: JoinRequest): LogProposal[] {
  const { principalHex, role } = approvalOf(app, request);
  return app.proposals().filter(({ assertions: [a, ...more], proposer }) => more.length === 0 && a?.relation === 'approve_join' && a.principalHex === principalHex
    && (a.role === undefined || a.role === role) && request.accountId !== undefined && mayAsk(app, proposer, request.accountId)).sort((a, b) => agreedTo(b) - agreedTo(a));
}

const requestOf = (app: LogApplicationSession, publicKey: string) => (app.joinRequests?.() ?? []).find(r => r.principalHex === publicKey);

/**
 * Who has to confirm a waiting device (this one by default), or null where an administrator alone lets it in.
 */
export async function approvalNeeded(app: LogApplicationSession, publicKey: string = app.id): Promise<ApprovalNeeded | null> {
  const keyId = principalOfSubject(deviceSubjectOf(publicKey));
  const needed = app.approvalByProposal(keyId), request = requestOf(app, keyId);
  if (needed === null || request === undefined) {
    const standingApproval = keyId === app.id ? app.status?.standing?.approval ?? null : null;
    if (!standingApproval) return null;
    return {
      proposalId: standingApproval.proposalId,
      missing: standingApproval.missing ?? 0,
      threshold: standingApproval.threshold ?? 0,
      own: (standingApproval.endorsements ?? 0) > 0 ? 'confirmed' : 'device',
      code: true,
      confirmed: false,
      ownerFirst: false,
    };
  }
  const people = await approversOf(app), open = openRequests(app, request), { accountId, threshold } = needed;
  return {
    proposalId: open[0]?.proposalId ?? null, missing: Math.max(0, (threshold ?? 0) - (open[0] ? agreedTo(open[0]) : 0)), threshold: threshold ?? 0,
    own: open.some(p => Object.values(p.voices ?? {}).some(v => v.says === 'yes' && v.by.some(key => personOf(app, key) === accountId))) ? 'confirmed' : people.includes(`acct:${accountId}`) ? 'device' : null,
    code: accountId !== null && app.keyrings({ scope: RECOVERY_SCOPE, accountId }).length > 0,
    confirmed: open.length > 0 && open.every(p => confirmedBy(app, p, app.id)),
    ownerFirst: open.length === 0 && keyId !== app.id && accountId !== null && !mayAsk(app, app.id, accountId),
  };
}

/** How a person confirms: with this device (`thisDevice`) or a recovery code (`withKeyring`). Each rejects when the page refuses. */
export interface Approver {
  readonly key: string;
  endorse(proposalId: string): Promise<unknown>;
  propose(assertion: AuthorityAssertion): Promise<unknown>;
  withdraw(proposalId: string): Promise<unknown>;
}

export const thisDevice = (app: LogApplicationSession): Approver => ({ key: app.id, endorse: id => app.voice(id, 'yes'), propose: assertion => app.propose([assertion]), withdraw: id => app.withdrawProposal(id) });

function withKeyring(app: LogApplicationSession, keyring: LogPrincipalIdentity): Approver {
  const submit = async (assertion: AuthorityAssertion): Promise<void> => {
    const answer = await app.session.submitAuthorityAs(keyring, [assertion]);
    if (answer.ok === false) throw Object.assign(Error(`${answer.code}: ${'reason' in answer ? String(answer.reason) : ''}`), { code: answer.code });
  };
  return { key: keyring.id, endorse: proposalId => submit({ relation: 'voice', proposalId, says: 'yes' }), withdraw: proposalId => submit({ relation: 'withdraw_proposal', proposalId }),
    propose: assertion => submit({ relation: 'propose', nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), expiresAtMs: app.session.nowMs() + REQUEST_LASTS_MS, assertions: [assertion] }) };
}
const REQUEST_LASTS_MS = 7 * 86_400_000;

/**
 * Confirm a waiting device where only the approvers together let it in (`approvalNeeded`): every open
 * request for it, or a new one. Approvers who confirm at the same time each open one, so what came
 * in meanwhile is confirmed too: whoever came last completes it. Answers whether the device is in
 * (false: others have to confirm still); rejects when this confirmation did not reach the page.
 */
export async function confirmDevice(app: LogApplicationSession, publicKey: string, approver: Approver): Promise<boolean> {
  /** Requests answered here already: one that was decided or lapsed meanwhile is not tried again. */
  const answered = new Set<string>();
  let failed: unknown = null;
  let asked = false, current = false;
  const send = async (vote: () => Promise<unknown>): Promise<void> => {
    try { await vote(); failed = null; } catch (error) { failed = error; }
    await app.sync();
    current = true;
  };
  while (!app.isMember(publicKey)) {
    const request = requestOf(app, publicKey);
    if (request?.accountId === undefined) throw refused('APPROVAL_REQUEST_GONE', 'This device does not ask to come in any more: somebody declined it, or it was reset.');
    const open = openRequests(app, request), next = open.find(p => !answered.has(p.proposalId) && !confirmedBy(app, p, approver.key));
    if (next) {
      answered.add(next.proposalId);
      await send(() => approver.endorse(next.proposalId));
    } else if (failed !== null && (asked || open.some(p => answered.has(p.proposalId)))) throw failed;
    else if (open.some(p => confirmedBy(app, p, approver.key))) {
      if (current) return false;
      await app.sync();
      current = true;
    } else if (mayAsk(app, approver.key, request.accountId)) {
      if (asked) throw refused('APPROVAL_REQUEST_GONE', 'Your confirmation was taken back meanwhile. Confirm the device again if it should come in.');
      asked = true;
      await send(() => approver.propose(approvalOf(app, request)));
    } else if (current) throw refused('APPROVAL_OWNER_FIRST', 'An owner has to confirm this device first, on a device of theirs or with a recovery code. Then you can confirm it here.');
    else { await app.sync(); current = true; }
  }
  // One's own request that another one overtook has nothing left to do; if this fails it lapses by itself
  for (const { proposalId, assertions, proposer } of app.proposals()) {
    const [a, ...more] = assertions;
    if (more.length === 0 && a?.relation === 'approve_join' && a.principalHex === publicKey && proposer === approver.key) await approver.withdraw(proposalId).catch(() => {});
  }
  return true;
}

/**
 * Confirm this waiting device with a recovery code: its keyring lets it in alone, or is its person's
 * confirmation where only the approvers together do. Answers whether the device is in.
 */
export async function confirmWithCode(app: LogApplicationSession, keyring: LogPrincipalIdentity): Promise<boolean> {
  if (app.approvalByProposal() === null) {
    const { applied } = await app.approveJoinWith(keyring);
    if (applied || requestOf(app, app.id) === undefined) return applied;
  }
  return confirmDevice(app, app.id, withKeyring(app, keyring));
}

/**
 * Whether a recovery code (its keyring's key) lets a waiting device of this account in: its own
 * person's, or where the page can name nobody for the code, that of an account with a role here.
 */
export function codeLetsIn(app: LogApplicationSession, keyring: string, accountId: string | null | undefined): boolean {
  const regs = registersOf(app), made = regs?.keyringOwners.get(principalOfSubject(deviceSubjectOf(keyring)));
  const person = made?.accountId ?? (made && regs?.accounts.get(made.principalHex));
  return person ? person === accountId : accountRoleOf(regs, accountId) !== null;
}

/** Whether a recovery code can let this waiting device in. Nobody else is told that there is one. */
export function codeForWaiting(app: LogApplicationSession): boolean {
  const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === app.id);
  if (request !== undefined) return app.keyrings({ scope: RECOVERY_SCOPE }).some(k => codeLetsIn(app, k.principalHex, request.accountId));
  return app.status?.standing?.waits === true;
}

/** Who approves access changes under the page's quorum (`acct:<id>`, or `pid:<id>` for a device of nobody the page knows); nobody where one person changes access alone. */
export async function approversOf(app: LogApplicationSession): Promise<readonly string[]> {
  const quorum = quorumOf(app);
  if (!quorum) return [];
  const { rules } = await app.whoDecides(quorum.may.includes('govern') ? 'govern' : 'anchor');
  return rules.find(({ id }) => id === quorum.rule)?.ways.flatMap(way => way.way === 'agree' ? way.people : []) ?? [];
}

/** Whether this device approves access changes under the page's quorum. */
export async function approves(app: LogApplicationSession): Promise<boolean> {
  const approvers = await approversOf(app);
  const account = registersOf(app)?.accounts.get(app.id);
  return (account !== undefined && approvers.includes(`acct:${account}`)) || approvers.includes(`pid:${app.id}`);
}

/**
 * This person's recovery codes on the page, oldest first: those made on a device of theirs, and
 * those the page can name no person for.
 */
export function ownRecoveryCodes(app: LogApplicationSession): KeyringMember[] {
  const mine = personOf(app, app.id);
  return app.keyrings({ scope: RECOVERY_SCOPE }).filter(k => k.keyringOwner?.accountId === undefined || k.keyringOwner.accountId === mine)
    .sort((a, b) => (a.keyringOwner?.atMs ?? 0) - (b.keyringOwner?.atMs ?? 0));
}

/**
 * Who made a keyring, when, and on which device: the device's label while it is in, null once it is
 * not (what it made stays valid until somebody takes it back).
 */
export function keyringOrigin(
  app: LogApplicationSession,
  { keyringOwner }: Pick<KeyringMember, 'keyringOwner'>,
  labelOf: (publicKey: string) => string | null,
) {
  if (!keyringOwner) return null;
  // The page names no account for one made on a device that is in by its sign-in only: the device's own then
  const accountId = keyringOwner.accountId ?? registersOf(app)?.accounts.get(keyringOwner.principalHex) ?? null;
  return { accountId, mine: accountId !== null && accountId === personOf(app, app.id), publicKey: keyringOwner.principalHex,
    device: app.isMember(keyringOwner.principalHex) ? labelOf(keyringOwner.principalHex) : null, deviceGone: !app.isMember(keyringOwner.principalHex), atMs: keyringOwner.atMs };
}
