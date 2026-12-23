// Pages that approve each device and ask several approvers for access changes (a quorum,
// session/log-governance.mjs): there a new device of an approver is let in by a proposal. What a
// waiting device and the approvers are told about it, and whose recovery codes the page knows.
import { accountRoleOf, registersOf } from './log-grants.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {ReturnType<LogApplicationSession['keyrings']>[number]} KeyringMember */
/** @typedef {import('./log-admission.mjs').ApprovalNeeded} ApprovalNeeded */

/** The scope a recovery code's keyring is admitted under (`keyring:recovery`). */
export const RECOVERY_SCOPE = 'recovery';

/** The person behind a key: its account (a waiting device's: the one it signed in as), or for a keyring the account of who enrolled it. @param {LogApplicationSession} app @param {string} key */
function personOf(app, key) {
  const regs = registersOf(app);
  return regs?.accounts.get(key) ?? regs?.keyringOwners.get(key)?.accountId ?? regs?.joinRequests.get(key)?.accountId ?? null;
}

/**
 * Who has to confirm a waiting device (this one by default), or null where an administrator alone lets it in.
 * @param {LogApplicationSession} app
 * @param {string} [publicKey]
 * @returns {ApprovalNeeded | null}
 */
export function approvalNeeded(app, publicKey = app.publicKeyHex) {
  const needed = app.approvalByProposal(publicKey);
  if (needed === null) return null;
  const endorsers = app.proposals().find(p => p.proposalId === needed.proposalId)?.endorsers ?? [];
  const confirmed = (/** @type {string | null} */ account) => account !== null && endorsers.some(key => personOf(app, key) === account);
  return {
    proposalId: needed.proposalId, missing: needed.missing, threshold: needed.threshold,
    own: confirmed(needed.accountId) ? 'confirmed' : app.quorumApprovers().includes(`account:${needed.accountId}`) ? 'device' : null,
    code: app.keyrings({ scope: RECOVERY_SCOPE, accountId: needed.accountId }).length > 0,
    confirmed: confirmed(personOf(app, app.publicKeyHex)),
  };
}

/**
 * Two approvers who confirm a device in the same moment each open a proposal. So once one's own
 * confirmation did not let it in, confirm the others open for it too: whoever came last sees both,
 * and takes back the one that is not needed any more. Answers whether the device is in.
 * @param {LogApplicationSession} app
 * @param {string} publicKey The waiting device's.
 * @param {string} voter The key that confirms: this device's, or a recovery code's keyring's.
 * @param {(assertion: { relation: 'endorse' | 'withdraw_proposal', proposalId: string }) => Promise<unknown>} submit Signs with it.
 */
export async function confirmOthers(app, publicKey, voter, submit) {
  const waits = () => registersOf(app)?.joinRequests.has(publicKey) === true;
  const open = () => app.proposals().filter(p => p.assertions.some(a => a.relation === 'approve_join' && a.principalHex === publicKey));
  const person = personOf(app, voter), confirmed = (/** @type {{ readonly endorsers: readonly string[] }} */ p) => p.endorsers.some(key => key === voter || (person !== null && personOf(app, key) === person));
  await app.sync();
  const mine = open().filter(confirmed);
  for (const { proposalId } of open().filter(p => !confirmed(p))) {
    if (!waits()) break;
    await submit({ relation: 'endorse', proposalId }).catch(() => {}); // Decided or lapsed since
    await app.sync();
  }
  if (waits()) return false;
  for (const { proposalId } of mine) if (app.proposals().some(p => p.proposalId === proposalId)) await submit({ relation: 'withdraw_proposal', proposalId }).catch(() => {});
  return true;
}

/**
 * Whether a recovery code (its keyring's key) lets a waiting device of this account in: its own
 * person's, or where the page can name nobody for the code, that of an account with a role here.
 * @param {LogApplicationSession} app @param {string} keyring @param {string | null | undefined} accountId
 */
export function codeLetsIn(app, keyring, accountId) {
  const regs = registersOf(app), made = regs?.keyringOwners.get(keyring);
  const person = made?.accountId ?? (made && regs?.accounts.get(made.principalHex));
  return person ? person === accountId : accountRoleOf(regs, accountId) !== null;
}

/** Whether a recovery code can let this waiting device in. Nobody else is told that there is one. @param {LogApplicationSession} app */
export function codeForWaiting(app) {
  const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === app.publicKeyHex);
  return request !== undefined && app.keyrings({ scope: RECOVERY_SCOPE }).some(k => codeLetsIn(app, k.principalHex, request.accountId));
}

/** Whether this device approves access changes under the page's quorum. @param {LogApplicationSession} app */
export function approves(app) {
  if (!app.quorum) return false;
  const account = registersOf(app)?.accounts.get(app.publicKeyHex), approvers = app.quorumApprovers();
  return (account !== undefined && approvers.includes(`account:${account}`)) || approvers.includes(`pk:${app.publicKeyHex}`);
}

/**
 * This person's recovery codes on the page, oldest first: those made on a device of theirs, and
 * those the page can name no person for.
 * @param {LogApplicationSession} app
 * @returns {KeyringMember[]}
 */
export function ownRecoveryCodes(app) {
  const mine = personOf(app, app.publicKeyHex);
  return app.keyrings({ scope: RECOVERY_SCOPE }).filter(k => k.keyringOwner?.accountId === undefined || k.keyringOwner.accountId === mine)
    .sort((a, b) => (a.keyringOwner?.atMs ?? 0) - (b.keyringOwner?.atMs ?? 0));
}

/**
 * Who made a keyring, when, and on which device: the device's label while it is in, null once it is
 * not (what it made stays valid until somebody takes it back).
 * @param {LogApplicationSession} app
 * @param {Pick<KeyringMember, 'keyringOwner'>} keyring
 * @param {(publicKey: string) => string | null} labelOf
 */
export function keyringOrigin(app, { keyringOwner }, labelOf) {
  if (!keyringOwner) return null;
  // The page names no account for one made on a device that is in by its sign-in only: the device's own then
  const accountId = keyringOwner.accountId ?? registersOf(app)?.accounts.get(keyringOwner.principalHex) ?? null;
  return { accountId, mine: accountId !== null && accountId === personOf(app, app.publicKeyHex), publicKey: keyringOwner.principalHex,
    device: app.isMember(keyringOwner.principalHex) ? labelOf(keyringOwner.principalHex) : null, deviceGone: !app.isMember(keyringOwner.principalHex), atMs: keyringOwner.atMs };
}
