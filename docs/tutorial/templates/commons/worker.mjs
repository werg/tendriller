import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';

// The tab runs the commands it submits on the commons machine and signs their results; it takes
// everyone else's signed results (and runs any nobody signed). Linux runs only as those commands.
servePageWorker({ definition, imports, topics, derive: 'submitters' });
