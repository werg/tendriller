import sqliteCasWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { definition, imports, topics, homeGovernance, agentGrant } from './domain.mjs';

servePageWorker({ definition, imports, topics, homeGovernance, agentGrant, sqliteWasmUrl: sqliteCasWasmUrl });
