import sqliteCasWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { centralAccessRoute, homeExtensions, homeGuardianRoutes, homeInboxRoute, homePageRoutes, homeRecoveryBackup, rosterDelegationSource } from '@tendriller/core/log-home';
import { definition, groups, imports, topics } from './domain.mjs';

servePageWorker({ definition, imports, topics, groups, sqliteWasmUrl: sqliteCasWasmUrl,
  extensions: ({ app, identity, base }) => homeExtensions(app, { identity, backup: homeRecoveryBackup(base), inbox: homeInboxRoute(base),
    // The account's pages, managed as each page's Home keyring, and Home's own central access
    pages: homePageRoutes(base), central: centralAccessRoute(new URL('_tendril/log/central-access', base).href),
    // An organization's Home: the team's roster log, which its pages follow along with Home's list
    roster: rosterDelegationSource(base),
    // Trusted contacts: Home's own guardians, and the Homes this account helps recover
    guardians: homeGuardianRoutes(base) }) });
