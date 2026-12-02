import { startPageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition } from './domain.mjs';

startPageWorker({ definition });
