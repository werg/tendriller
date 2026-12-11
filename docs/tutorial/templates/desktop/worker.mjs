import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';

servePageWorker({ definition, imports, topics, derive: 'submitters', localSandbox: true });
