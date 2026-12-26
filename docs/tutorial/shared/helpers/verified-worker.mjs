// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's own calls and nothing that writes.
import { servePageWorker } from './page-worker.mjs';
import { verifiedApp } from '../vendor/verified-app/worker.js';

/** @typedef {import('../vendor/verified-app/worker.js').Verified} Verified */

servePageWorker({ only: async context => {
  const verified = /** @type {{ verified?: Verified }} */ (context.configuration).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  // The ledger's part is loaded only for a page that has money
  const world = verified.currency === undefined ? undefined : (await import('../vendor/verified-app/money.js')).moneyWorld({ ...verified, currency: verified.currency });
  return verifiedApp(context, verified, world);
} });
