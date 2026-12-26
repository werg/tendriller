// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's own calls and nothing that writes.
import { servePageWorker } from './page-worker.mjs';
import { ownedWorld, verifiedApp } from '../vendor/verified-app/worker.js';

/** @typedef {import('../vendor/verified-app/worker.js').Verified} Verified */
/** @typedef {import('../vendor/verified-app/worker.js').Members} Members */
/** @typedef {import('../vendor/verified-app/worker.js').Role} Role */

/** What the session's own ways of changing who is here answer, where it is not all as asked. @param {unknown} answer */
function done(answer) {
  const { proposed, unconfirmed = 0 } = /** @type {{ proposed?: unknown, unconfirmed?: number } | null | undefined} */ (answer) ?? {};
  if (proposed) return 'This waits until enough of those who approve such changes here have said yes to it.';
  return unconfirmed > 0 ? 'They have this role now. A device of theirs that came here by signing in alone still does no more than write, until somebody confirms that it is theirs.' : undefined;
}
/** @param {string} role @returns {Role} */
const roleIn = role => (role === 'owner' || role === 'admin' ? 'administrator' : role === 'reader' ? 'reader' : 'writer');

servePageWorker({ only: async (context, owner) => {
  const verified = /** @type {{ verified?: Verified }} */ (context.configuration).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  // The page's own lists and its own ways, as in the devices panel of other pages
  /** @type {Members} */
  const members = {
    people: () => /** @type {ReturnType<Members['people']>} */ (owner['admission.people']()),
    remove: async who => done(await /** @type {Members['remove']} */ (owner['admission.removePerson'])(who)),
    setRole: async (who, role) => done(await /** @type {Members['setRole']} */ (owner['admission.setRole'])(who, role)),
    invitations: () => context.app.invites().filter(i => !i.revoked && i.uses < i.maxUses && i.expiresAtMs > Date.now())
      .map(i => ({ id: i.inviteId, role: roleIn(i.role), uses: i.maxUses, used: i.uses, until: i.expiresAtMs })),
    // What joins with it stays in this Worker and the tab beside it. The log has only its number, its role and how often it can be used
    invite: async ({ role, uses, days }) => {
      const { inviteId, fragment, link } = await /** @type {(asked: object) => Promise<{ inviteId: string, fragment: string, link?: string }>} */ (/** @type {unknown} */ (owner['admission.invite']))(
        { role, expiresInMs: days * 86_400_000, binding: uses === 1 ? { kind: 'open' } : { kind: 'public', max: uses } });
      return { id: inviteId, link: link ?? new URL(`#${fragment}`, context.base).href };
    },
    withdraw: async id => { await /** @type {Members['withdraw']} */ (owner['admission.revokeInvite'])(id); },
  };
  const { currency } = verified;
  // The ledger's part is loaded only for a page that has money
  const world = currency !== undefined ? (await import('../vendor/verified-app/money.js')).moneyWorld({ ...verified, currency }, members) : verified.owner ? ownedWorld(verified, members) : undefined;
  return verifiedApp(context, verified, world);
} });
