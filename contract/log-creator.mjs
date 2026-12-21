// Who creates a page's log: the device's keys, and the account it signs in as. A log identity is
// keys alone; the creator's account is the genesis's `creatorAccountId`, which owns the page with
// the creator's key (so the account's other devices join as owners).
import { createLogIdentity } from '@chronolog/peer-session/log-service';

// Chronolog 0.2.8 reads the creator's account off the creator (`creator.accountId`) and refuses
// a `creatorAccountId` option; later Chronolog takes only the option. Delete this probe and the
// first branch below once the pinned Chronolog takes `creatorAccountId`.
let readsCreatorAccount;
const legacyCreator = () => (readsCreatorAccount ??= 'accountId' in createLogIdentity({ accountId: 'probe' }));

/** `createLog` options naming `creator` and, when it signs in as one, its account `accountId`. */
export function creatorOptions(creator, accountId) {
  if (!accountId) return { creator };
  if (legacyCreator()) return { creator: { ...creator, accountId } };
  return { creator, creatorAccountId: accountId };
}
