# Host operations

Tendriller deploys one application-neutral Cloudflare Worker engine (`@tendriller/engine`) that hosts each page's Chronolog log service (`LogService`, `/_tendril/log/*`) and an optional account-linked `/mcp` gateway. Application execution stays on the participants' devices.

For the backend-only operator API, complimentary Pro/Team access, and
aggregate service usage, see [service administration](ADMINISTRATION.md). Its
independent operator credentials are configured through the optional
`ADMIN_API_CREDENTIALS_JSON` Worker secret; ordinary admin sessions and broadcast
tokens do not authorize it. Keep the scheduled handler enabled for inventory
snapshots and 90-day analytics retention.

## Storage upgrades

An upgrade keeps every page, account and file, on Cloudflare and on a self-hosted machine alike. A deployment
keeps its Worker name, Durable Object classes, accounts database and file bucket for good; a release changes what is
inside them.

| What | Where it lives | How a release changes it |
| --- | --- | --- |
| A page's own database | Durable Object class `TendrilS23` | Steps in `server/src/storage-migrations.ts`, taken in one transaction when the page next opens |
| Accounts, agents, teams, billing | the accounts database (`ACCOUNTS`) | SQL files in `server/migrations/`, applied in order before the new code runs |
| Page logs, releases, files | the file bucket (`FILES`) | Chronolog's own formats, which stay readable |
| An agent's live connections | Durable Object class `AgentHubS23` | Rebuilt when the agent reconnects |

`node scripts/storage-schema.mjs` prints the page database revision of this checkout. The class names end in 23 because
they were once named for the revision. They never change again: stored pages belong to the class name.

### Change a page's database

1. Add a step to the end of `STORAGE_MIGRATIONS` with the next `revision`, and set `STORAGE_SCHEMA_REVISION` to it.
   Leave `SCHEMA` alone: it is the baseline every page started from, and a fresh page takes the same steps as an old one.
2. Put schema changes in `sql` and row changes in `backfill`. Keep a backfill small, since it runs while the page opens.
   Do larger work later, in the page's alarm.
3. Set `readableFrom` to the oldest revision whose release still works afterwards. Prefer steps that only add (a new
   table, or a column whose default is right for rows an older release writes): then you can roll the release back, and
   two versions can run side by side during a rollout. A release refuses storage that a newer one made unreadable to
   it, and changes nothing.

A step that fails rolls back completely, and the page stays at the revision it had. Never edit, reorder or remove a step
that any deployment has run.

### Change the accounts database

Add the next numbered file to `server/migrations/` and record its SHA-256 in `scripts/compat/account-migrations.json`.
The release that is still running uses the database while the new one is deployed, so a migration adds. Take a table or
column away only after the deployed release has stopped using it, and say so under `dropped` in the same file.

### What checks it

- `scripts/test/storage-upgrade.test.mjs` builds the page and accounts databases with the code production runs, fills every
  table, upgrades them with this checkout and compares every row.
- It reads the deployed commit from `scripts/compat/production.json`. Update `deployed` there after each production
  deploy. There is no setting that skips it or starts a deployment empty.

### Before and after an upgrade

Take a backup first when a step is not readable from the release you run now. On Cloudflare, D1
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) restores the accounts database to an earlier
minute. Afterwards check `/api/readiness`, `/api/service` and one existing page.

A page that reports `storage_schema_mismatch` holds storage this release cannot open. Its data was not changed: deploy
the release the message names.

## Provision a new host

`scripts/provision.mjs` plans and provisions the Worker, D1, R2 and domain resources of a new host and writes a complete
Wrangler config. Review resource names and page-domain isolation before deploying. Apply the account migrations with
`npx wrangler d1 migrations apply ACCOUNTS --remote --config <selected-config>`, not as raw SQL: Wrangler keeps the
journal that later upgrades continue from.

- Public deployments serving hosted MCP (QuickJS-NG + `sqlite-cas.wasm`) should run on **Cloudflare Workers Paid ($5/mo)** so invocations are not bounded by the Free plan’s 10 ms CPU cap.
- Optional managed billing secrets (Polar.sh MoR): `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_SERVER` (`production` or `sandbox`), `POLAR_PRODUCTS_JSON`, `POLAR_METERS_JSON`.
- Optional Cloudflare Realtime secrets: TURN (`CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`), served to every direct link by `peers/ice`, and the call SFU (`CF_REALTIME_APP_ID`, `CF_REALTIME_API_TOKEN`), which call rooms move to once a call outgrows its direct mesh. TURN is metered from Cloudflare's TURN analytics by the cron (`billing/turn-usage.ts`), which needs `CLOUDFLARE_ACCOUNT_ID` and `CF_ANALYTICS_API_TOKEN` (an API token with Account Analytics read). Without them, `peers/ice` hands out TURN only to owners whose media allowance is unlimited and answers everyone else STUN only (`turnUnavailable.reason: "turn_unmetered"`). See [How media is metered](PRICING.md#how-media-is-metered). Leave them unset on private/self-hosted hosts if unused: without SFU credentials, calls stay a direct mesh and participants past the video cap join audio-only. See [Self-hosting](SELF_HOSTING.md) and [WebRTC media](WEBRTC_MEDIA.md).
- Optional `MCP_EVENT_CALLBACK_ORIGINS` (HTTPS origins, space or comma separated) turns on MCP Events: a connected assistant can subscribe to page messages and is woken by a webhook ([design](design/MCP_EVENTS.md)). ChatGPT receives them at `https://connectors.api.openai.com`, as others report it (OpenAI does not document the origin). A subscription from another origin is refused and logged as `MCP event callback origin refused <origin>`, so add the origin you recognize. Unset, events are not offered.
- Optional Worker secrets for outbound OAuth & instant org offboarding: `OUTBOUND_OAUTH_CLIENTS_JSON` (JSON map of provider client credentials), `OAUTH_CONFIG_KEY` (envelope-encrypts BYO client secrets and HMAC webhook secrets at rest in D1; falls back to `HOST_ATTESTATION_KEY`), and `GITHUB_ORG_WEBHOOK_SECRET` (HMAC-SHA256 secret for `/api/webhooks/github-org`). Use `node scripts/setup-oauth.mjs` to validate and upload these secrets cleanly. See [outbound OAuth & org tie-ins](OAUTH_CONNECTIONS.md).

## Configuration and secrets

- **Origin isolation:** keep `PUBLIC_BASE` (service origin) strictly separate from page hostnames (`*.pages.example`). Configure wildcard page routes/certificates so every page gets its own browser origin and storage boundary.
- **Secrets:** store `HOST_ATTESTATION_KEY` (see above), OAuth provider secrets, `OAUTH_SIGNING_JWK` (which also wraps hosted MCP grant keys inside access and refresh tokens), optional `BROADCAST_SIGNING_KEY` / `BROADCAST_PUBLIC_KEYS`, and anti-abuse secrets in the platform secret store. Never embed secrets in logs, source, or published assets.
- **Optional OAuth & `/mcp`:** disabled when `OAUTH_CONFIG_JSON` is absent. Configure exact `resource` (`<PUBLIC_BASE>/mcp`), registered clients, and `OAUTH_SIGNING_JWK`. There is no event-callback or webhook configuration. See [OAuth setup](INTEGRATION_OAUTH.md) and [hosted MCP participant](CLOUDFLARE_ASSISTANT.md).
- **Initial mode:** fresh deployments start in `creation_paused`, a deliberate safety default. Verify sign-in, page claim, origin isolation, and signed publication before opening creation. The deploy workflow opens a fresh accounts database itself, once its checks pass (`scripts/open-creation.mjs`): staging before its acceptance, which verifies these and needs creation open, and production only after staging's acceptance and MCP qualification of the same build. It opens only a fresh database (paused, no account, no recorded service-mode change) and records an `audit_log` row (actor `deploy`), so a pause made since, by the budget webhook or an operator, is never undone by a deploy, and `read_only` is never touched.
- **Agent ledger integrity:** `agents`, `agent_grants` and `agent_join_codes` hold only SHA-256 hashes of agent tokens and join codes, public keys and per-page grants. Never delete grant rows by hand to clear a limit; revoke the agent or remove the grant through the dashboard so page objects close its sockets. Restore a verified backup if storage is inconsistent.

System broadcasts use ML-DSA-65 with Chronolog's fixed signing context and the
`tendriller.broadcast.v1` payload domain. `node scripts/broadcast.mjs keygen`
creates a signing record for `BROADCAST_SIGNING_KEY`: `{kid, alg: "ML-DSA-65",
publicKey, seed}`. `publicKey` is 3,904 lowercase hex characters; `seed` is 64
lowercase hex characters and is secret. `BROADCAST_PUBLIC_KEYS` contains only
public records `{kid, alg, publicKey}`. If no signing record is configured, the
host generates and retains one in D1. Public discovery and page boot data expose
only public records; notice signatures contain 3,309 bytes encoded as base64url.
The contract rejects other signature schemes and mismatched public/private keys.

## Re-sealing plaintext OAuth config secrets

Some D1 rows may hold a secret in plaintext. A Worker that had neither `OAUTH_CONFIG_KEY` nor `HOST_ATTESTATION_KEY` stored these secrets as given:

- custom-provider client secrets (`oauth_custom_providers.client_secret`);
- webhook HMAC secrets (`outbound_connections.webhook_secret_hash` after `hmac:`).

The current Worker never stores them that way. Without either key, it refuses to save such a secret (`config_key_missing`, 503). It also refuses to use a plaintext row it finds (`config_secret_unsealed`, 500). So before deploying this Worker over a database an older Worker wrote, run the one-time re-seal. It uses the Worker's own sealing code (`server/src/oauth-outbound/reseal.ts`) over the D1 HTTP API.

`scripts/reseal-oauth-secrets.mjs` reads `CLOUDFLARE_API_TOKEN` (D1 edit permission) from the environment, and the account from the config's `vars.CLOUDFLARE_ACCOUNT_ID`. The key file holds the Worker's sealing key: `OAUTH_CONFIG_KEY` if `npx wrangler secret list --config server/wrangler.<env>.jsonc` shows it, otherwise `HOST_ATTESTATION_KEY`. Copy the exact value from your secret store into a new 0600 file outside the checkout. One trailing newline is ignored. Run on staging first, then production; `<env>` is `staging` or `production`:

```sh
node scripts/reseal-oauth-secrets.mjs count  --config server/wrangler.<env>.jsonc       # plaintext rows per column
node scripts/reseal-oauth-secrets.mjs reseal --config server/wrangler.<env>.jsonc \
  --key-file ~/private/<env>-oauth-config-key --journal ~/private/<env>-reseal-1.jsonl
node scripts/reseal-oauth-secrets.mjs verify --config server/wrangler.<env>.jsonc       # exits 1 while any plaintext row remains
```

- **The key is checked first.** `reseal` opens a secret the Worker already sealed and stops (`SEALING_KEY_MISMATCH`) if the key is not the Worker's. When no row is sealed yet, there is nothing to check against. Then it asks for `--allow-unchecked-key`, which you pass only after confirming which secret the Worker uses.
- **What is written.** Each row is sealed with the row's own context, opened again to confirm it reads back, and written only if it still holds the value that was read.
- **Report.** The run prints a JSON report:
  - `before`: plaintext rows per column at the start;
  - `sealed`: rows this run wrote;
  - `changed`: rows another writer changed meanwhile;
  - `after` and `remaining`: what is still plaintext.

  It exits 0 only when `remaining` is 0.
- **Journal.** The journal names each sealed row by table and id, never a secret. Keep it until the deploy is verified.
- **Stopped midway.** A run that stops midway (network error, interrupt) leaves every row either as it was or sealed. The deployed older Worker reads both. Run `reseal` again with a new `--journal` path; rows already sealed are skipped.

Deploy the new Worker only after `verify` exits 0. A plaintext row written between `verify` and the deploy would be refused: deploy right after `verify`, and run `verify` again after the deploy.

**Rollback.** To undo a re-seal before the new Worker is deployed, restore from each journal of the runs to undo, newest first:

```sh
node scripts/reseal-oauth-secrets.mjs restore --config server/wrangler.<env>.jsonc --key-file ~/private/<env>-oauth-config-key --journal ~/private/<env>-reseal-1.jsonl
```

This opens each journaled row with the same key and writes back the plaintext it held. It only touches rows still holding the sealed value. The older Worker serves both forms, so rollback is never needed for a run that stopped midway. If the new Worker is already deployed, roll the Worker back first, since it refuses restored plaintext. Delete the key file and journals once the deploy is verified.

## Host attestation key (`HOST_ATTESTATION_KEY`)

`HOST_ATTESTATION_KEY` is the host's deployment-wide ML-DSA-65 signing key. It signs the organization-group departure records the host keeps (`org_departures`), and Home setup requires it. Device join attestations are not signed with it: each page's own service key (`issuerPublicKeyHex` in `GET _tendril/log/page`, derived from `NOTARY_SECRET` and the page ID) signs a short-lived join attestation (`issueJoinAttestation`) that is evidence that a signed-in account (or a granted agent) proved possession of a device key for one page. A page log names that service key as a trusted issuer in its genesis when it is created, the attestation is bound to one log id and an expiry (`expiresAtMs`) and carries the account's verified organization groups, and the log's own rules decide the role, so an attestation is never a membership grant. The host never sees epoch keys, with two exceptions: hosted MCP grants, whose wrap key the server itself generates (see [hosted MCP](MCP_AGENT_GUIDE.md)), and central access, the host's `keyring:central` key courier (on by default for non-paranoid pages, never on Paranoid pages).

The secret is JSON `{"publicKey":"<3904 hex ML-DSA-65 public key>","privateKey":"<64 hex private seed>"}` (the `@chronolog/peer-session/signing` `exportSigningIdentity` format). If it is missing or invalid, Home setup and organization-group departures fail with `503 attestation_unconfigured`, and `/api/readiness` reports `attestation.available: false`. Page device joins use the derived page key rather than the deployment signing identity.

Set it once per environment, before opening creation:

```sh
# Generate and install in one step. The generator writes the secret JSON to stdout (piped straight
# into Wrangler, never to disk or logs) and prints the public key to stderr. Record that public key.
node scripts/attestation-key.mjs | npx wrangler secret put HOST_ATTESTATION_KEY --config server/wrangler.staging.jsonc
node scripts/attestation-key.mjs | npx wrangler secret put HOST_ATTESTATION_KEY --config server/wrangler.production.jsonc
```

Staging and production are separate Wrangler configs (`server/wrangler.staging.jsonc` → Worker `tendriller-staging-s11`, `server/wrangler.production.jsonc` → `tendriller-production-s11`), not `--env` sections of one file. Use `--config` with the matching file, or `--name <worker>` for generated `server/*.deploy.jsonc` configs. Each environment gets its own independent key.

Verify after the next deployment, or immediately, because secrets apply without a redeploy:

```sh
curl -s https://staging.tendriller.dev/.well-known/tendriller.json | jq -r .attestationKey
curl -s https://staging.tendriller.dev/api/service | jq -r .attestationKey
curl -s https://staging.tendriller.dev/api/readiness | jq .attestation   # {"available": true, "key": "<hex>", ...}
```

All three must show the same 3904-hex public key the generator printed.

**Rotation consequences.** Rotating the secret changes the published key immediately. Page genesis pins the derived per-page service key, as the trusted sign-in issuer and, on a page with host finality, as the anchor signer (`anchorKeyHex`). If `NOTARY_SECRET` is unset, `HOST_ATTESTATION_KEY` is also that derivation secret: changing it would break sign-in joins and host anchoring on existing pages. Preserve the exact existing derivation secret across deploys and restores. With a separate, unchanged `NOTARY_SECRET`, rotating the host attestation key does not change page keys. Local hosts generate their own key: `npm run dev` writes one into `server/.dev.vars` (gitignored), and `npm run dev:host` keeps one in its state directory.

## Traffic budgets and Free-tier operation

- **Rate limits:** authenticated page HTTP/API requests and participant WebSocket frames (discovery, invitations, relay) charge `PAGE_RATE` (3,000/min per page, namespace 107); claimed pages also charge `ACCOUNT_RATE` (6,000/min per owner, namespace 108); agent tokens are bounded at 300/min. Exceeding limits returns HTTP 429 (`page_rate_limited` / `account_rate_limited`) or WebSocket close 1013. Device-signed log calls (`pullAfter`, `submitEntries`, …) charge only the page budget, never the owner account's.
- **Short-term DO budgets:** the page object charges SQL rows to per-principal and page-wide token buckets. `READ_BUDGET` allows bursts of 1,000,000 / 2,000,000 rows, refilling at 1,000 / 2,000 rows per second; `WRITE_BUDGET` allows 250,000 / 500,000, refilling at 2 / 4 rows per second. A publication of 2,048 files reads about 27,000 rows and writes about 18,000, so only a client that runs away meets them. Respect 429 `read_budget_exhausted` or `write_budget_exhausted` and its `Retry-After`.
- **Daily DO quotas:** D1 batches three counters per owner account and UTC day: page-object requests, SQL rows read and SQL rows written. Allowances come from the owner’s plan, across all their pages. Optional deployment-wide ceilings are `DO_GLOBAL_DAILY_REQUESTS`, `DO_GLOBAL_DAILY_ROWS_READ` and `DO_GLOBAL_DAILY_ROWS_WRITTEN`. Leave each unset for no global ceiling on that metric. A pre-DO check refuses exhausted accounts or deployments with 429 `do_daily_quota_exceeded` and `Retry-After` until UTC midnight. Counters are flushed in batches and decisions cached briefly; these are not exact transactional spending caps.
- **Page sign-in exchange:** the service's `/auth/page` sends the browser to the page origin's `_tendril/auth/session?code=…` with a 2-minute single-use code. The code is redeemed (deleted) first. A top-level navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) is then answered with the page document itself, built as the page base would be, plus the session cookie, instead of a 303 to the base: one round trip less on every first visit. Its first `<head>` script replaces the address with the clean base, and it is sent with `Cache-Control: no-store`, `Vary: Cookie` and `Referrer-Policy: no-referrer`. A spent code on a navigation (a reload before the address was replaced) gets a 303 to the base without a cookie, which signs in normally. Other requests keep the 303 with the cookie.
- **Pinned publication assets:** `GET _publications/<n>/<path>` (non-HTML files) is answered by the Worker after one page authorization per visit: the page object's `/claim/publication-files` check (the same sign-in, policy and asset-lane rules as `_tendril/assets`, charged once) returns the version's file map, which each Worker isolate keeps for 5 s per page, link key, Cookie header and version (at most 512 grants per isolate; concurrent requests share one check; refusals are not kept; `server/src/pinned-grants.ts`). A revoked session may read already-granted immutable files of the same version for up to 5 s. Versions with more than 4,000 files, or a request whose shared check was refused, fall back to the per-file check (`/claim/publication-file`). Bytes come from the immutable byte cache keyed by page and content hash (`Cache-Control: private, max-age=31536000, immutable`, `ETag` = the file's SHA-256). It charges neither `PAGE_RATE` nor `ACCOUNT_RATE`; each principal has its own asset allowance instead (`ASSET_LANE`: burst 600, 20/s; 6,000 page-wide), refused with 429 `asset_rate_limited`. A release the page log withdraws stops being served (the host drops its version; a visit already granted may still read the files for up to 5 s). Pinned HTML still takes the full page path.
- **Page log storage:** the Worker runs Chronolog's `LogService` on a per-page R2 manifest. Both the log (`t/<id>/log-store/`) and content-addressed storage (large CAS bodies under `t/<id>/log-cas/`) live in `FILES`. A conditional manifest write commits the signed facts, anchor statements, authority, indexes and content references together. The manifest addresses a leaf by an immutable pack ID and an offset. Keep each pack until its final reference is gone and the reader grace period has elapsed. This format requires a freshly provisioned store. Set `NOTARY_SECRET` (or `HOST_ATTESTATION_KEY`) before opening a page: it derives each page's service key, which signs sign-in attestations and, with host finality, the page log's anchor statements (never receipts). Back it up: changing it changes the per-page keys pinned by existing genesis records. Only loopback development may use the built-in fallback.
- **Page log load:** ordinary RPCs read and write R2 without obtaining a page DO. The page DO retains owner/control routes and the signal relay: its hibernating signal sockets, the only signal channel (a session sends its frames on its socket and hears others' there; there is no signal request route). The relay checks frames and listeners against a copy of the log's head in DO memory, read from R2 once per wake (at most every 8 minutes, and again when the authority mark is not the one it loaded under: the Worker commits a new `authority_mark` with each authority change and names it in the notice it pushes, and the relay reads it for each socket and frame), so a relayed frame costs no log transaction. A D1 listener lease (`signal_listeners_until`, held 12 hours and renewed while sockets are open) routes post-commit notices there; the first notice nobody hears ends it. `pullAfter` cursors are opaque store positions that page responses and order nothing; facts sort by `(authorTime, factId)`, and anchor statements, not the host, decide the final prefix ([time and finality](TIME_AND_FINALITY.md)). A response does not prove it is complete. The host refuses a fact dated more than 60 s ahead of its clock with `FACT_FROM_FUTURE` and `retryAtMs`.
- **Log request bound:** a `_tendril/log/<method>` request body is at most 4 MiB (`LOG_SERVICE_MAX_BODY_BYTES`), so a session splits larger content across calls (`putContent`).
- **Budget keys:** traffic is charged to a budget key (`participantIdentity(...).budget`): the human account (its browsers and, for the owner, its agents), an unclaimed page's creating agent, or the page's anonymous visitors together (`public:<page>`). Anonymous visitors' traffic never charges the owner's `ACCOUNT_RATE` (`chargesOwner` in `server/src/capacity.ts`). The host keeps no peer resources (presence, listeners, relay or rendezvous) to lease.
- **Open-write pages:** anonymous writes on an open page are bounded by the page's request budgets and the log storage limit above, and a write the log's rules refuse is refused with the log's own error. Closing history is not on the page log yet. See [History closing on open-write pages](LOCAL_FIRST.md#history-closing-on-open-write-pages).
- **History archive:** removed. There is no separate history-segment manifest or snapshot endpoint for page logs ([History archive](PROTOCOL.md#history-archive)); `history_segments`/`history_cas` and the R2 objects of pages that predate the page log are never read.
- **Log history:** signed facts remain in R2; checkpoint-driven retention may prune old bodies a checkpoint covers. See [retention and replay](VERIFIED_CHECKPOINTS.md#how-much-history-the-service-keeps).
- **Request and upload sizes:** a request body with a Content-Length is read into one exact buffer (`readBody`), so a large upload is held once. Log service requests (`_tendril/log/<method>`) up to 4 MiB (`LOG_SERVICE_MAX_BODY_BYTES`). Code releases: files up to 8 MiB each, up to 256 MiB and 2,048 files per release (`RESOURCE_LIMITS` in `contract/limits.mjs`), within the account's storage; the files go to `log/assets` before the signed `release` fact. Hosted MCP requests up to 8 MiB (`REQUEST_LIMIT`). There are no app snapshot bundles, control snapshot bundles, sync-v3 requests or genesis-initialization uploads any more.
- **Fuel tier:** the page log has no fuel tier setting, so nothing meters a page's own reducer code by default ([Fuel tier](SECURITY_SCENARIOS.md#fuel-tier)). Hosted MCP: a run the Worker CPU limit ends leaves a durable marker; the next call on the same history fails with `hosted_cpu_budget` (never a diverged result) until the history changes or an hour passes.
- **Relay & hibernation:** relay data packets use explicit credit/byte bounds rather than HTTP request limits; idle relays do not renew authorization until traffic resumes (30s revalidation bound). Inbound page sockets use Durable Object hibernation with no idle keepalives or polling.
- **Free-tier sharing:** Cloudflare rate limits are approximate per-location counters, while daily Durable Object SQL row allowances are shared across namespaces in one account. See [Free-tier guide](FREE_TIER.md).
- **Timing headers:** metered page-object HTTP responses include `Server-Timing: do-ops;desc="r=<rowsRead>,w=<rowsWritten>"`. These are per-request row deltas, not milliseconds or daily totals. OAuth callbacks and dashboard routes emit `Server-Timing` for state, provider, D1, and page-summary phases (page summaries have a 3s deadline).

## Validation and deployment

Run `npm run check:release` against a clean commit checkpoint and verify `dist/provenance.json` and `dist/manifest.json` hashes before staging or production deployment. Deployment restores the exact sealed deployment archive (`--no-bundle`); it never rebuilds bytes on the fly.

- Verify host outages separately from peer availability: initialized devices keep authoring and materializing locally, and direct peer sessions continue working while the host is unreachable.
- Verify host restart preserves signed authority, publication head, historical immutable code, and idempotent retries. Code rollback is always a new signed publication.

## Isolated branch previews

`scripts/branch-preview.mjs plan --branch <branch>` computes an isolated Worker/D1/R2 plan for one passing branch head. The free-tier preview slot holds one branch at a time and deletes previous preview resources before deploying another. Previews start in `creation_paused` with scheduled reconciliation disabled.

## Service readiness and operational modes

Check anonymous readiness before onboarding or qualification runs:

```sh
TENDRILLER_ORIGIN=https://staging.tendriller.dev
curl --fail-with-body --show-error --silent "$TENDRILLER_ORIGIN/api/readiness"
```

Verify `serviceOrigin`, `build`, `mode`, `creation.available`, and `writes.available`:

| Mode | Creation | Existing writes | Operator action |
| --- | --- | --- | --- |
| `open` | Allowed (subject to quotas) | Allowed | Proceed; creation still rechecks live state. |
| `creation_paused` | Blocked | Allowed | Inspect why it was paused before reopening. |
| `read_only` | Blocked | Blocked | Resolve the incident before changing mode. |
| `unavailable` / 404 / 503 | Blocked | Unverified | Inspect deployment, D1 schema, and quotas; never switch origins. |

Inspect current staging mode without mutating:

```sh
node node_modules/wrangler/bin/wrangler.js d1 execute ACCOUNTS --remote \
  --config server/wrangler.staging.jsonc --json \
  --command 'SELECT id, mode FROM service_state WHERE id=1'
```

Conditionally reopen from `creation_paused` (never overriding `read_only`):

```sh
node node_modules/wrangler/bin/wrangler.js d1 execute ACCOUNTS --remote \
  --config server/wrangler.staging.jsonc --json \
  --command "UPDATE service_state SET mode='open' WHERE id=1 AND mode='creation_paused'"
```

Require exactly 1 changed row and re-read `/api/readiness`. To re-pause after a bounded qualification window, run the inverse conditional update (`WHERE id=1 AND mode='open'`). Automated qualification runners never mutate service mode; the deploy opens only a fresh accounts database (`scripts/open-creation.mjs`, see Initial mode).

## Headless staging validation and MCP qualification

- **Staging E2E (`npm run test:e2e:public`):** targets `https://staging.tendriller.dev`, requires open readiness and matching build identity, provisions a short-lived synthetic owner via `ACCOUNTS`, exercises claim, signed publication, and live invitations, and cleans up its own pages/account. Optional `E2E_CHRONOLOG_CONSUMER` and `E2E_CHRONOLOG_WASM` add native and browser SQL scenarios.
- **Full staging acceptance (`node scripts/run-staging-acceptance.mjs`):** checks readiness first, runs browser SQL opening checks and live scenarios (plus mobile WebKit/Chromium matrix when `E2E_MOBILE_MATRIX=1`).
- **Live MCP qualification (`npm run test:plugin:live`):** requires clean `build:artifacts` + `release:artifacts` matching the deployed build, runs real Codex MCP tool checks against an isolated synthetic app, and removes only its own fixture. If a fixture fails before saving its handle, retain the private directory and reconcile manually instead of bulk-deleting pages. `npm run test:plugin:local` runs the same qualifier against a local Worker built from the checkout (see `plugin/REVIEW.md`); run it before pushing a change to the product or the qualifier.
- **Storage reconciliation:** retained signed releases keep immutable R2 references; orphan cleanup must preserve them. Page/account deletion removes hosted resources while peer-retained Chronolog data follows application policy.
