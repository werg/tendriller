import sqliteCasWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { homeExtensions, homeInboxRoute, homeRecoveryBackup } from '@tendriller/core/log-home';
import { definition, groups, imports, topics } from './domain.mjs';

servePageWorker({ definition, imports, topics, groups, sqliteWasmUrl: sqliteCasWasmUrl,
  extensions: ({ app, identity, base }) => homeExtensions(app, { identity, backup: homeRecoveryBackup(base), inbox: homeInboxRoute(base) }) });
