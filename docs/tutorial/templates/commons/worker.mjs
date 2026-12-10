import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';

// A tab runs no machine: it takes the runs the commons agent (an administrator) attested
servePageWorker({ definition, imports, topics, derive: 'administrators' });
