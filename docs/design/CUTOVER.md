# Cutover: Tendriller onto the log service

Status of the redesign's single cut (REDESIGN.md section 13). The service tier exists: each page
Durable Object and `server/node-service.mjs` host Chronolog's `LogService`, and `LogSession` boots,
syncs, verifies and hands over logs. Nothing a user runs uses it yet. The browser, native owners,
agents, hosted MCP and the page host still run the previous stack: `createApplicationSession`
(operations, `$control` topics folded by the materializer kernel), sync-v3 and the mailbox, host
control replay, snapshots and the history archive.

The cut replaces that stack whole. There is no period where both serve users; until the cut the
new path is built and tested beside the old one, then the old one is deleted in the same change
that switches.

## What carries over unchanged

Reducers and their runtime (QuickJS ES modules, packages, WASM, `chronolog:sqlite` over
SQLite-CAS, the standard library), signals, content and CAS, and the application API Tendriller
code and apps call (`topic`, `query`, `submit`, `command`, `onChange`, `status`, `content`,
`signals`, `groups`, `admission`, forks, simulate, ...).

## What changes

| Previous | Cut |
| --- | --- |
| operations, `publicOps`, encrypted envelopes | signed facts in domains, sequenced by the page's log service |
| `$reducers` bindings, `$seals` | on-log `bind` registers and `seal` facts in the authority |
| `$admission`, `$authority`, keyrings, recovery | Datalog grants, invites, caveats, attest/self-admission, pre-sealed boxes |
| `$keys` | group epochs and lockboxes on the authority domain |
| `$publications` releases, routes, read rules | `release` and `route` registers; `servable` and read rules |
| sync-v3, mailbox, host-sync coverage | `pullAfter`, `submitEntries`, Negentropy |
| host control replay, control and app snapshots | none: the service holds signed facts; checkpoints are derivations |
| history archive segments | log store pages and CAS, checkpoint ladder |

## Milestones

Each lands green and committed; the exit test names what proves it.

1. **Real programs in the fold.** The domain fold is asynchronous and runs pinned reducer modules
   through the existing reducer host (QuickJS, WASM, SQLite-CAS execution state). Bindings are
   on-log (`bind` assertions, `can(P, bind, topic)`, seals); a session loads programs by hash
   from CAS. Exit: a SQL reducer app on `LogSession`, bound on-log, converges across peers and
   survives reload.
2. **Control plane in Datalog.** Grants, invites, scopes and caveats; guardians and recovery;
   keyrings as pre-sealed boxes; signal rules; releases, routes, `servable` and read rules;
   retention; path seals; fork notices; builder claims. Exit: each preset's acceptance tests.
3. **Application session over the log.** `createApplicationSession` keeps the API Tendriller
   uses, implemented over `LogSession`; every method is kept, translated or removed (removals
   listed here). Exit: the application-session suites, ported, green on Node and browser.
4. **Page host on the log service.** The page object serves its log, CAS mirror and releases
   from log registers; control engine, mailbox, sync-v3, snapshots and history archive are
   deleted; hosted MCP runs the new session. Exit: server suites rewritten and green.
5. **Owners, CLI, hub, kit, templates.** Browser Worker, native owner, agents and `tendril` on
   the new session. Exit: e2e specs in a real browser at desktop and phone widths, peer
   convergence, offline authoring, reload, deep links.
6. **The cut.** Contrib cookbooks and templates; release qualification (`check:release`,
   performance gates, chaos); one change across chronolog, tendriller and tendriller-contrib;
   fresh storage revision; staging deploy on approval.

## Progress

- 2026-12-07: service tier, persistent hosting, handover, batched statements, verified paging,
  clock-skew recovery, incremental folds (Chronolog `6fd432b`).
- 2026-12-07, milestone 1 (Chronolog `619183c`, `94accd2`): the fold is asynchronous and runs pinned
  modules through the reducer sandbox (QuickJS, `chronolog:sqlite`, standard library) with the
  existing reducer contract; `bind`/`seal` authority assertions; each session folds the authority
  domain itself (can, seals, bindings and `ctx.can` grants at each command's linked height); the
  service stores and serves public content (`putContent`/`getContent`); `LogSession.open` restores
  durable device state, and queued writes are never dropped. Exit test `log-modules.test.ts`: a
  `chronolog/sql` app bound on-log converges across devices, survives reloads and offline writes.
  Still open in milestone 1: private-label modules (sealed content) and SQL on encrypted domains.
- 2026-12-07, milestone 3 core (Chronolog `c0f7d6d`): `LogApplicationSession` over `LogSession`:
  `topic`, `query`, `submit`/`command` (one atomic fact per submission), `materialized` (local) and
  `finalized` (settled), `onChange`, `status`/`onStatus`, roles from the folded authority, and a
  background sync loop. Exit test `log-application.test.ts`.
- 2026-12-07 (Chronolog `b59c310`): members and keys: on-log `wrap_key`, `members()`,
  `admitMember`, `removeMember` with rotation of every key group, key delivery by online
  admitters, members fetching their own lockboxes. Tested end to end on an encrypted domain.
- 2026-12-07 (Chronolog `2b37fe4`): content over the log service (`ApplicationContent` on the
  session's store; put publishes nodes, ciphertext for private content; get fetches closures).

## Next, in order

1. Milestone 3 surface still to port onto `LogApplicationSession`: signals, declared groups
   (subset-private labels), invitations and attested/open self-admission from the application
   session, persisting unpublished content roots, `definition` binding (`bindApplicationSession`), forks/simulate/forkSql (`LogSession.fork`),
   publications. List each old member as kept, translated or removed here.
2. Milestone 2: releases/routes/read rules, guardians and recovery, scopes and caveats, retention,
   path seals, fork notices, builder claims as Datalog relations with preset rules.
3. Milestone 4 then 5: page DO serves its log/content/releases from `LogService` only; Tendriller's
   browser Worker, native owner, agents and CLI open `LogApplicationSession`.
