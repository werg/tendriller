// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's own calls and nothing that writes.
import { servePageWorker } from './page-worker.ts';
import { verifiedApp } from '../vendor/verified-app/worker.js';
import type { Verified } from '../vendor/verified-app/worker.js';
import type { Members } from '../vendor/verified-app/money.js';

servePageWorker({ only: async (context, owner) => {
  const verified = (context.configuration as { verified?: Verified }).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  // The ledger's part is loaded only for a page that has money
  const world = verified.currency === undefined ? undefined : (await import('../vendor/verified-app/money.js')).moneyWorld({ ...verified, currency: verified.currency }, {
    // The page's own list and its own way, as in the devices panel of other pages
    removable: () => (owner['admission.removable'] as Members['removable'])(),
    remove: async (who: string) => { await (owner['admission.removePerson'] as Members['remove'])(who); },
  });
  return verifiedApp(context, verified, world);
} });
