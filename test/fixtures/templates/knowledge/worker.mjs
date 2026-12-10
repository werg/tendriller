import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, groups, imports, topics } from './domain.mjs';

servePageWorker({ definition, imports, topics, groups });
