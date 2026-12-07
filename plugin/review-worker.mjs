// Browser-owned application Worker for the signed review page: the starter's page Worker, which
// opens the page's log session over this profile's IndexedDB store. Identity, keys and storage
// stay in this profile.
import { servePageWorker } from './support/page-worker.mjs';
import { definition, imports, topics } from './review-domain.mjs';

servePageWorker({ definition, imports, topics });
