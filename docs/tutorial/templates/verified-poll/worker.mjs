import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, groups, imports, topics, observations } from './domain.mjs';

servePageWorker({ definition, imports, topics, groups, observations });
