// Home's new keyring for a page where several approve changes (session/log-governance.ts).
//
// There a new owner keyring is for the approvers to give (Chronolog's AUTHORITY_MODEL.md §2.8), while a
// person takes back their own at once. So the old keyring goes first: whoever knows its secret can do
// nothing with it from then on. The new one is proposed, and Home manages the page again once it is
// approved. A keyring proposes nothing, so Home makes a device of the owner for it (`homeProposer`),
// which the old keyring confirms. It stays until the new keyring is on the log, since its yes is the
// owner's, and Home manages the page through it meanwhile.
//
// Where the page lets each person replace their own keyring, nothing is proposed: the proposer puts the
// new one in the old one's place in one entry. This also finishes such a replacement that was cut off
// (session/log-home-keyring.ts `renewHomeKeyring`).
//
// Home's private directory keeps the new keyring's secret from before anything is done with it
// (`ProposedKeyring`); the proposer's key derives from the same secret. Each step is safe to do again.
import { bytesToHex, deviceSubjectOf, hexToBytes, principalOfSubject } from '@chronolog/peer-session';
import { deriveLogPrincipal } from '@chronolog/peer-session/log-service';
import type { LogApplicationSession, LogPrincipalIdentity } from './log-primitives.ts';
import { HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, homeInboxId } from '../contract/keyring.ts';
import { governed } from './log-governance.ts';
import { isQuorumRequired } from './log-primitives.ts';
import { registersOf, submitAssertions } from './log-grants.ts';
import { homeKeyringIdentity, homeKeyrings, sealHomeKeyring } from './log-home-keyring.ts';
import type { HomeSealRoute } from './log-home-keyring.ts';
import { confirmMemberKeys } from './log-member-keys.ts';

/** A keyring Home put to a page's approvers, as Home's private directory keeps it. */
export interface ProposedKeyring {
  /** Its secret (hex). */
  readonly secret: string;
  /** The id of the inbox key Home had when it made it. */
  readonly inbox: string;
  /** The secrets of those it takes the place of (hex): their proposers have yet to leave the page. */
  readonly before: readonly string[];
  /** Whether it was put to the approvers. */
  readonly asked: boolean;
}

export interface RelinkOptions<T> {
  readonly logId: string;
  /** The person's account. */
  readonly account: string;
  /** Home's present inbox key (hex); null: it can still be known to the removed device, so nothing new is made. */
  readonly inboxKey: string | null;
  /** Secrets of the Home keyrings Home has for the page: one that is on the log confirms the proposer. */
  readonly sponsors: readonly Uint8Array[];
  readonly kept: () => ProposedKeyring | undefined;
  readonly keep: (entry: ProposedKeyring | null) => Promise<void>;
  /** The page's log as `identity`, which closing wipes. */
  readonly open: (identity: LogPrincipalIdentity) => Promise<{ readonly page: LogApplicationSession; close(): Promise<void> }>;
  /** The host's word that the key `deviceHex` is signed in as the person. */
  readonly attest: (deviceHex: string) => Promise<unknown>;
  readonly seal: HomeSealRoute;
  /** A person asked for this: one the approvers turned down is put to them again. */
  readonly again: boolean;
  /** Home acting on the page, as the proposer. */
  readonly act: (page: LogApplicationSession) => Promise<T>;
  /** The new keyring is on the log. */
  readonly adopt: (secret: string) => Promise<void>;
}

const INFO = 'tendriller/home-proposer/v1';
const refused = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });

/** The key of the device by which Home proposes the keyring of `secret` on the log `logId`. */
export function homeProposer(secret: string, logId: string): LogPrincipalIdentity {
  const bytes = hexToBytes(secret);
  try { return deriveLogPrincipal(bytes, INFO, { salt: hexToBytes(logId) }); } finally { bytes.fill(0); }
}

async function keyringOf(secret: string, logId: string): Promise<LogPrincipalIdentity> {
  const bytes = hexToBytes(secret);
  try { return await homeKeyringIdentity(bytes, logId); } finally { bytes.fill(0); }
}

const wipe = (identity: LogPrincipalIdentity): void => {
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
};

/** Whether this device is on the log with its person's rights, not by a sign-in alone. */
const confirmed = (page: LogApplicationSession): boolean =>
  page.members().some(m => m.principalHex === page.id && (m.capabilities as readonly string[]).includes('confirmed'));

/** Whom a pending proposal would let in as a Home keyring. */
const proposedKeyrings = (assertions: readonly { readonly relation: string }[]): string[] =>
  (assertions as readonly { relation: string; principalHex?: string; keyringScope?: string }[])
    .flatMap(a => (a.relation === 'admit' && a.keyringScope === HOME_KEYRING_SCOPE && a.principalHex ? [a.principalHex] : []));

/**
 * Take back every Home keyring of the page but the new one, act on the page as the owner's device, and
 * put the new one to the approvers unless it is put to them already. `waits`: the new one is not on the
 * log; `declined`: nothing waits there either, the approvers turned it down or its time ran out.
 */
export async function relinkByApproval<T>(options: RelinkOptions<T>): Promise<{ readonly value: T; readonly waits: boolean; readonly declined?: boolean }> {
  const { logId, account, inboxKey, kept, keep, open, seal, act, adopt } = options;
  const inbox = inboxKey && await homeInboxId(inboxKey);
  let entry = kept();
  /** A new keyring in the place of the one kept, which stays named until its proposer has left the page. */
  const fresh = async (made: string): Promise<ProposedKeyring> => {
    const next = { secret: bytesToHex(crypto.getRandomValues(new Uint8Array(32))), inbox: made, before: entry ? [entry.secret, ...entry.before] : [], asked: false };
    await keep(next);
    return next;
  };
  // A removed device may have read the one kept, if Home has other keys since
  if (!entry || (inbox && entry.inbox !== inbox)) {
    if (!inbox) throw refused('HOME_REMOVAL_FIRST', 'The device leaves Home first.');
    entry = await fresh(inbox);
  }
  /** Each derived only when its turn comes, so that none is left unwiped. */
  const sponsors = (at: ProposedKeyring): (() => LogPrincipalIdentity | Promise<LogPrincipalIdentity>)[] => [
    () => keyringOf(at.secret, logId),
    ...options.sponsors.map(secret => () => homeKeyringIdentity(secret, logId)),
    ...at.before.map(secret => () => homeProposer(secret, logId)),
  ];

  /** The proposer's session, on the log and confirmed. */
  async function proposer(at: ProposedKeyring): Promise<Awaited<ReturnType<typeof open>>> {
    const mine = () => open(homeProposer(at.secret, logId));
    let opened = await mine().catch(() => null);
    let failed: unknown = null;
    try {
      if (opened) await opened.page.sync();
      if (opened && confirmed(opened.page)) return opened;
      for (const identity of sponsors(at)) {
        const sponsor = await open(await identity()).catch(error => { failed = error; return null; });
        if (!sponsor) continue;
        try {
          await sponsor.page.sync();
          if (!sponsor.page.isMember()) continue;
          // A private page shows its log to members only: the sponsor's reading serves the first look
          opened ??= await mine();
          await opened.page.sync().catch(() => {});
          if (registersOf(opened.page)?.revoked.has(opened.page.id)) return opened;
          if (!opened.page.isMember()) {
            await opened.page.join({ accountId: account, attestation: await options.attest(opened.page.publicKeyHex) as never });
          }
          await sponsor.page.sync();
          await sponsor.page.confirmDevice(opened.page.id);
          await confirmMemberKeys(sponsor.page, sponsor.page.publicKeyHex);
          await opened.page.sync();
          if (confirmed(opened.page)) return opened;
        } catch (error) { failed = error; } finally { await sponsor.close(); }
      }
    } catch (error) { await opened?.close(); throw error; }
    await opened?.close();
    // A private page refuses a key it does not know even the reading
    if (failed && !/UNAUTHORIZED/u.test(String((failed as { code?: unknown }).code ?? (failed as Error).message))) throw failed;
    throw refused('HOME_PAGE_UNLINKED', 'Home’s keyring is gone from this page.');
  }

  let opened = await proposer(entry);
  // Somebody took that device off the page: the next one is another
  if (registersOf(opened.page)?.revoked.has(opened.page.id)) {
    await opened.close();
    entry = await fresh(entry.inbox);
    opened = await proposer(entry);
  }
  const { page, close } = opened;
  const next = await keyringOf(entry.secret, logId);
  try {
    const old = homeKeyrings(page).find(m => m.principalHex !== next.id && m.keyringOwner?.accountId === account);
    // (without Home's present inbox key the new one is no secret to the removed device: nothing comes in)
    if (old && inboxKey && page.quorum?.renewOwnKeyrings === true && !homeKeyrings(page).some(m => m.principalHex === next.id)) {
      // Refused, the old one still goes at once below, and the new one is put to the approvers
      await page.enrollKeyring(next, { scope: HOME_KEYRING_SCOPE, role: HOME_KEYRING_ROLE, hostHeld: false, insteadOf: old.principalHex, keep: true })
        .catch(error => { if (!isQuorumRequired(error)) throw error; });
    }
    for (const keyring of homeKeyrings(page)) if (keyring.principalHex !== next.id) await page.revokeKeyring(keyring.principalHex);
    const earlier: string[] = [];
    for (const secret of entry.before) {
      const key = homeProposer(secret, logId);
      earlier.push(principalOfSubject(deviceSubjectOf(key.publicKeyHex)));
      wipe(key);
    }
    for (const id of earlier) if (page.members().some(m => m.principalHex === id)) await page.removeDevice(id);
    for (const proposal of page.proposals()) {
      const lets = proposedKeyrings(proposal.assertions);
      if (lets.length && !lets.includes(next.id)) await page.withdrawProposal(proposal.proposalId);
    }
    const value = await act(page);

    const onLog = () => homeKeyrings(page).some(m => m.principalHex === next.id);
    if (inboxKey) {
      const stored = await seal() ?? null;
      if (stored?.keyring !== next.publicKeyHex || stored.inbox !== inbox) {
        const secret = hexToBytes(entry.secret);
        try {
          const box = await sealHomeKeyring(inboxKey, secret, logId, next.publicKeyHex);
          await seal({ keyring: next.publicKeyHex, inbox: inbox!, box, replaces: stored?.keyring ?? null });
        } finally { secret.fill(0); }
      }
    }
    const pending = () => page.proposals().some(p => proposedKeyrings(p.assertions).includes(next.id));
    if (inboxKey && !onLog() && !pending() && (options.again || !entry.asked)) {
      await governed(page, () => page.enrollKeyring(next, { scope: HOME_KEYRING_SCOPE, role: HOME_KEYRING_ROLE, hostHeld: false }));
      entry = { ...entry, asked: true };
      await keep(entry);
    }
    // Put to them in a run that ended before it could say so
    if (!entry.asked && pending()) {
      entry = { ...entry, asked: true };
      await keep(entry);
    }
    // This session goes with its keys: the proposer must find those it made for the page
    await confirmMemberKeys(page, page.publicKeyHex);
    if (!onLog()) return { value, waits: true, declined: entry.asked && !pending() };
    await adopt(entry.secret);
    await keep(null);
    await submitAssertions(page, [{ relation: 'revoke_device', principalHex: page.id }]);
    return { value, waits: false };
  } finally {
    wipe(next);
    await close();
  }
}
