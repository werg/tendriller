import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';

// The tab runs the commands it submits on the commons machine and signs their results; it takes
// everyone else's signed results (and runs any nobody signed). Linux runs only as those commands.
// No builtin prefetch: a visitor who only reads the wall and the homes needs neither SQLite (the
// source topic's program, loaded when someone runs a command) nor a machine image.
servePageWorker({ definition, imports, topics, derive: 'submitters', prefetch: false });
