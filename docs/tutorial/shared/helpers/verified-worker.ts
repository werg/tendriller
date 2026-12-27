// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's own calls and nothing that writes.
import { servePageWorker } from './page-worker.ts';
import { ownedWorld, verifiedApp } from '../vendor/verified-app/worker.js';
import type { Members, Role, Verified } from '../vendor/verified-app/worker.js';

/** What the session's own ways of changing who is here answer, where it is not all as asked. */
function done(answer: unknown): string | undefined {
  const { proposed, unconfirmed = 0 } = (answer as { proposed?: unknown; unconfirmed?: number } | null | undefined) ?? {};
  if (proposed) return 'This waits until enough of those who approve such changes here have said yes to it.';
  return unconfirmed > 0
    ? 'They have this role now. A device of theirs that came here by signing in alone still does no more than write, until somebody confirms that it is theirs.'
    : undefined;
}

const roleIn = (role: string): Role => (role === 'owner' || role === 'admin' ? 'administrator' : role === 'reader' ? 'reader' : 'writer');

servePageWorker({ only: async (context, owner) => {
  const verified = (context.configuration as { verified?: Verified & { currency?: string } }).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  // The page's own lists and its own ways, as in the devices panel of other pages
  const members: Members = {
    people: () => (owner['admission.people'] as Members['people'])(),
    remove: async (who) => done(await (owner['admission.removePerson'] as (who: string) => Promise<unknown>)(who)),
    setRole: async (who, role) => done(await (owner['admission.setRole'] as (who: string, role: Role) => Promise<unknown>)(who, role)),
    invitations: () => context.app.invites().filter(i => !i.revoked && i.uses < i.maxUses && i.expiresAtMs > Date.now())
      .map(i => ({ id: i.inviteId, role: roleIn(i.role), uses: i.maxUses, used: i.uses, until: i.expiresAtMs })),
    // What joins with it stays in this Worker and the tab beside it. The log has only its number, its role and how often it can be used
    invite: async ({ role, uses, days }) => {
      const inviteFn = owner['admission.invite'] as (asked: object) => Promise<{ inviteId: string; fragment: string; link?: string }>;
      const { inviteId, fragment, link } = await inviteFn({
        role,
        expiresInMs: days * 86_400_000,
        binding: uses === 1 ? { kind: 'open' } : { kind: 'public', max: uses },
      });
      return { id: inviteId, link: link ?? new URL(`#${fragment}`, context.base).href };
    },
    withdraw: async (id) => { await (owner['admission.revokeInvite'] as Members['withdraw'])(id); },
  };
  const { currency } = verified;
  // The ledger's part is loaded only for a page that has money
  const world = currency !== undefined
    ? (await import('../vendor/verified-app/money.js')).moneyWorld({ ...verified, currency }, members)
    : verified.owner ? ownedWorld(verified, members) : undefined;
  return verifiedApp(context, verified, world);
} });
