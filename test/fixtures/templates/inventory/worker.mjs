import sqliteCasWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics } from './domain.mjs';

servePageWorker({ definition, imports, topics, sqliteWasmUrl: sqliteCasWasmUrl });
