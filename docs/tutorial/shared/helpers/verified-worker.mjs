// The Worker of every verified page (docs/VERIFIED_PAGES.md), started from the platform's own address.
// The page's log has the app, and took it only with its proof. The tab gets the app's three calls and nothing that writes.
import { verifiedApp } from '../vendor/verified-app/worker.js';

/** @typedef {import('../vendor/verified-app/worker.js').Verified} Verified */

// Load page-worker dynamically so esbuild does not split an extra shared chunk onto every non-verified page's cold boot.
const pageWorkerFile = import.meta.url.endsWith('/kit-verified-worker.mjs') ? './kit-page-worker.mjs' : './page-worker.mjs';
const { servePageWorker } = /** @type {typeof import('./page-worker.mjs')} */ (await import(/* @vite-ignore */ new URL(pageWorkerFile, import.meta.url).href));

servePageWorker({ only: ({ app, configuration }) => {
  const verified = /** @type {{ verified?: Verified }} */ (configuration).verified;
  if (!verified) throw Object.assign(Error('This page does not say which app it runs.'), { code: 'VERIFIED_APP_MISSING' });
  return verifiedApp({ app }, verified);
} });
