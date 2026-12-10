import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';
import { liveExtensions } from './live.mjs';

// The tab runs the commands it submits on the commons machine and signs their results; it takes
// everyone else's signed results (and runs any nobody signed). A live machine runs here too, for
// this tab only (`live.mjs`).
servePageWorker({ definition, imports, topics, derive: 'submitters', extensions: liveExtensions });
