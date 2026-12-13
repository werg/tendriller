import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics, observations } from './domain.mjs';

servePageWorker({ definition, imports, topics, observations });
