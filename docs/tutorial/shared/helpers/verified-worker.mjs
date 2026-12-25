// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's three calls and nothing that writes.
import { servePageWorker } from './page-worker.mjs';
import { verifiedApp } from '../vendor/verified-app/worker.js';

/** @typedef {import('../vendor/verified-app/worker.js').Verified} Verified */

servePageWorker({ only: ({ app, configuration }) => {
  const verified = /** @type {{ verified?: Verified }} */ (configuration).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  return verifiedApp({ app }, verified);
} });
