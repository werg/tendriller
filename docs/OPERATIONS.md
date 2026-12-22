# Host operations

Tendriller deploys one application-neutral Cloudflare Worker engine (`@tendriller/engine`) that hosts each page's Chronolog log service (`LogService`, `/_tendril/log/*`) and an optional account-linked `/mcp` gateway. Application execution stays on the participants' devices.

For the backend-only operator API, complimentary Pro/Team access, and
aggregate service usage, see [service administration](ADMINISTRATION.md). Its
independent operator credentials are configured through the optional
`ADMIN_API_CREDENTIALS_JSON` Worker secret; ordinary admin sessions and broadcast
tokens do not authorize it. Keep the scheduled handler enabled for inventory
snapshots and 90-day analytics retention.

## Fresh storage baseline

Check the current Durable Object schema revision with `node scripts/storage-schema.mjs`: **revision 23** (a fresh start on Chronolog's development line and its grant authority, with no page or account carried over from revision 21; revision 22 never deployed; consolidated page metadata; the reserved, unused `log_store` table; branch-aware release versions `versions`/`branch_versions` with their stored files; agent grants and hosted MCP participant tables). Table names and `meta` keys carry no version prefix. Any schema change bumps the revision, and a release with a new revision deploys to a fresh Durable Object namespace. Storage of any other revision is rejected before mutation: it is never read, converted or upgraded.

This pre-release target uses fresh matching storage only — there are no legacy migration paths or compatibility readers:
1. Initialize fresh D1 `ACCOUNTS` using Wrangler `d1 migrations apply ACCOUNTS --remote --config <selected-config>` and all ordered migrations in `server/migrations/`: `0001_accounts.sql` through `0008_custom_subdomains.sql` establish accounts, agents, broadcasts, limits, billing, OAuth/groups, and domain routing; `0009_premium_grants.sql` adds complimentary grants, mandatory audit triggers, billing exemptions and effective quota guards; `0010_operational_analytics.sql` adds aggregate usage and inventory. Apply every subsequent migration through `0034_relay_authority_mark.sql` in order. Verify all entries in `d1_migrations`; applying raw SQL alone leaves the journal empty.
   - `0031_do_quotas_and_d1_offload.sql` adds the D1 `anonymous_creations` gate, `account_daily_do_usage` and cached page summary columns. It seeds creation pressure from existing pages; anonymous allocations no longer call the `Admission` DO. Keep the revision-21 class export and binding.
   - `0032_stateless_notary_log.sql` adds `tendrils.signal_listeners_until`, the live room lease. Neither D1 migration changes the DO schema revision. Both SQL files ship in the engine's `migrations/` directory and as `@tendriller/engine/do-quotas-and-d1-offload-schema` and `@tendriller/engine/stateless-notary-log-schema`.
   - `0034_relay_authority_mark.sql` adds `tendrils.authority_mark`, the page log's authority version as the Worker last committed it. The router sends it with each relay call to the page object, which reloads its memory copy of the log's head when it changed. It does not change the DO schema revision and ships as `@tendriller/engine/relay-authority-mark-schema`.
   - `0033_turn_metering.sql` adds `turn_credentials` (every TURN credential the host issued, by its random Cloudflare `customIdentifier`, against the account that owned the page) and `turn_usage_reconciled` (the TURN analytics watermark). It does not change the DO schema revision and ships as `@tendriller/engine/turn-metering-schema`.
   - Public deployments serving hosted MCP (QuickJS-NG + `sqlite-cas.wasm`) should run on **Cloudflare Workers Paid ($5/mo)** so invocations are not bounded by the Free plan’s 10 ms CPU cap.
   - Optional managed billing secrets (Polar.sh MoR): `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_SERVER` (`production` or `sandbox`), `POLAR_PRODUCTS_JSON`, `POLAR_METERS_JSON`.
   - Optional Cloudflare Realtime secrets: TURN (`CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`), served to every direct link by `peers/ice`, and the call SFU (`CF_REALTIME_APP_ID`, `CF_REALTIME_API_TOKEN`), which call rooms move to once a call outgrows its direct mesh. TURN is metered from Cloudflare's TURN analytics by the cron (`billing/turn-usage.ts`), which needs `CLOUDFLARE_ACCOUNT_ID` and `CF_ANALYTICS_API_TOKEN` (an API token with Account Analytics read). Without them, `peers/ice` hands out TURN only to owners whose media allowance is unlimited and answers everyone else STUN only (`turnUnavailable.reason: "turn_unmetered"`). See [How media is metered](PRICING.md#how-media-is-metered). Leave them unset on private/self-hosted hosts if unused: without SFU credentials, calls stay a direct mesh and participants past the video cap join audio-only. See [Self-hosting](SELF_HOSTING.md) and [WebRTC media](WEBRTC_MEDIA.md).
   - Optional Worker secrets for outbound OAuth & instant org offboarding: `OUTBOUND_OAUTH_CLIENTS_JSON` (JSON map of provider client credentials), `OAUTH_CONFIG_KEY` (envelope-encrypts BYO client secrets and HMAC webhook secrets at rest in D1; falls back to `HOST_ATTESTATION_KEY`), and `GITHUB_ORG_WEBHOOK_SECRET` (HMAC-SHA256 secret for `/api/webhooks/github-org`). Use `node scripts/setup-oauth.mjs` to validate and upload these secrets cleanly. See [outbound OAuth & org tie-ins](OAUTH_CONNECTIONS.md).
2. Provision fresh `Tendril` and `AgentHub` Durable Object namespaces (`TendrilS23`, `AgentHubS23` matching revision 23; `AgentHub` is one object per agent, holding its single control-traffic connection).
3. Missing or mismatched storage fails closed without mutating existing records.

`scripts/provision.mjs` plans and provisions fresh named Worker, D1, R2, and domain resources and writes a complete Wrangler config. Review resource names and page-domain isolation before deploying.

The service-wide creation gate counts anonymous creations in D1 (`anonymous_creations`). Its former `Admission` Durable Object class is gone: revision 23 creates no `AdmissionS23`, and `AdmissionS21` is retired with the other revision 21 classes (exported as `RetiredStorage` until `storage-23-drop-old` deletes it with its stored rows, which held only creation counts that D1 already replaces).

### Storage revision cutover procedure (existing `s11` Workers)

A new revision keeps the `tendriller-{staging,production}-s11` Worker scripts, public routes and `FILES` buckets while binding a fresh D1 accounts database and fresh Durable Object classes named for the revision (`TendrilS<rev>`, `AgentHubS<rev>`; revision 23: migration tag `storage-23`, databases `tendriller-{staging,production}-s22-accounts`, created for revision 22, which never deployed, and unused until revision 23). The previous revision's classes stay alive until the new revision is live, then a later release deletes them (step 5). Existing records are not converted, and no page or account moves to the new revision: its owners create them again. Revision 23 is cut over this way, by owner decision, with seven production pages and two accounts:

1. Create fresh D1 databases: `npx wrangler d1 create tendriller-staging-s<rev>-accounts` and `npx wrangler d1 create tendriller-production-s<rev>-accounts`.
2. Update `server/wrangler.{staging,production}.jsonc` with the new `database_name` / `database_id`, the DO bindings (`TendrilS<rev>`, `AgentHubS<rev>`), and the migration `{ "tag": "storage-<rev>", "new_sqlite_classes": ["TendrilS<rev>", "AgentHubS<rev>"] }`. Export the same two classes under the new names from `server/src/index.ts`, and export each previous revision class as the unbound, inert `RetiredStorage` (Cloudflare deletes no class the live version binds, error 10061, and refuses a version that keeps a migrated class alive without exporting it; step 5 deletes them in the next deploy). Declare the new classes in the engine package's types (`contract/engine.d.mts`); the local dev host (`scripts/dev-host.mjs`) and branch previews (`scripts/branch-preview.mjs`, from the staging config) bind them by the revision. Local development (`server/wrangler.jsonc`), the public test fixture (`server/wrangler.public-test.jsonc`) and freshly provisioned Workers (`scripts/provision.mjs`) have no deployed objects to keep: move them to the new names at once, with the single migration `storage-<rev>`, so every config binds the classes the Worker exports.
3. Set GitHub Actions repository variables `STAGING_STORAGE_SCHEMA` and `PRODUCTION_STORAGE_SCHEMA` to `<rev>` (CI gates deploy until they match `node scripts/storage-schema.mjs`). The deploy job applies all D1 migrations to the new database (`npx wrangler d1 migrations apply ACCOUNTS --remote --config server/wrangler.<env>.jsonc`).
4. Deploy through `.github/workflows/service.yml`, then verify `/api/readiness`, `/api/service`, and a page's `/_tendril/log/capabilities`.
   Record the deployed commit and its Chronolog pin as `deployed` in `scripts/compat/production.json`. A later deploy that keeps the storage revision must open the pages that commit writes: `scripts/test/production-log-compat.test.mjs` makes a page log with that commit's Chronolog tarball and opens it with the new code. A deploy that starts a new revision instead records the owner decision under `freshStarts`.
5. Once the new revision is live and verified on both Workers, delete the previous revision in a later release. Cloudflare rejects a deploy that drops a migrated class without a `deleted_classes` migration, and that migration permanently deletes every Durable Object of those classes with its stored data. Add `{ "tag": "storage-<rev>-drop-old", "deleted_classes": [...] }` after the `storage-<rev>` step in both configs, listing every `Tendril`, `Admission` and `AgentHub` class that an applied migration created and a `deleted_classes` migration has not yet removed (compare each file's migrations list; staging and production can differ). Remove the matching `export` lines from `server/src/index.ts`: Cloudflare also rejects a `deleted_classes` migration for a class the Worker still exports, so `server/src/index.ts` exports only the current revision's classes. A migration step no deployment has applied (check `resources.script.migration_tag` in `npx wrangler versions view <version-id> --name tendriller-<env>-s11 --json`) is deleted from the config rather than created and deleted in one deploy; never list a class that no applied migration created. `scripts/test/deploy-config.test.mjs` pins, for all four Wrangler configs and the provisioned one, that every bound class is created and not deleted, and that the classes the migrations keep alive are exactly the classes `server/src/index.ts` exports. After the deploy, delete the previous revision's accounts databases (`npx wrangler d1 list`, then `npx wrangler d1 delete tendriller-{staging,production}-s<old>-accounts -y`; never the current revision's database or one that does not belong to Tendriller).

## Required s10 → fresh s11 cutover precondition

Changing the configured Worker name to `tendriller-staging-s11` or
`tendriller-production-s11` does **not** transfer existing public routes.
Wrangler rejects a wildcard route assigned to another Worker. Noninteractive
custom-domain replacement does not resolve that wildcard conflict. Keep normal
deployment held until a qualified engine has been uploaded to the selected new
Worker and the existing route owners have been reassigned and verified.

This cutover retains the service origins, not the old application/account data.
Use fresh s11 D1, `Tendril`/`Admission` namespaces and R2 bindings. There is no
migration, export/conversion, compatibility reader, or old-namespace attachment.
A namespace bootstrap must not invoke the older engine or initialize schema10
objects: inspect the new namespace object inventories before deployment. Leave
the fresh service in `creation_paused` while preparing it. Reuse privately held
provider registrations/signing secrets as appropriate for the same origins, but
validate OAuth configuration against the current strict schema and create new
review/test accounts in the fresh D1. Never log agent tokens, join codes or other credentials.

### Hold automatic deployment before merging/publishing

Read and retain previous values, then set these **repository Actions variables**
(they are deployment gates, separate from the D1 service mode):

| Variable | During cutover preparation |
| --- | --- |
| `STAGING_READY` | `false` |
| `PRODUCTION_READY` | `false` |
| `STAGING_STORAGE_SCHEMA` | `11` |
| `PRODUCTION_STORAGE_SCHEMA` | `11` |

For each READY variable, use the repository variable API and verify readback:

```sh
gh api repos/werg/tendriller/actions/variables/STAGING_READY
gh api --method PATCH repos/werg/tendriller/actions/variables/STAGING_READY \
  -f name=STAGING_READY -f value=false
```

Repeat for `PRODUCTION_READY`; inspect staging/production environment variables
for overrides as well. Do not change the schema gates to bypass qualification.
The hold allows immutable main publication while preventing a conflicting
canonical deploy. A passing PR graph is not the published main graph. Keep
both READY values false until qualified-publication GO and the environment's
preparation below; never race an external route change against automatic deploy.

### Upload qualified bytes before replacing any binding

Perform staging first. Keep production's READY gate false and its routes on s10
until remote staging acceptance and MCP qualification pass for the selected
source and manifest.

1. Verify the exact final main source, public source-tagged manifest/hash,
   complete artifact hashes and restored sealed deployment graph as described in
   [release composition](RELEASE_COMPOSITION.md). Run the existing public-release
   and deployment-artifact checks with the artifact job's exact expectations.
   Deployments consume those bytes with `--no-bundle`; do not rebuild or relabel
   a PR/candidate graph as main. Abort if current main differs from the
   qualified source.
2. Check fresh D1's baseline journal and namespace inventories. Publish the
   verified immutable runtime/resources to that environment's new FILES bucket
   using `scripts/publish-runtime.mjs` and its selected canonical config.
3. Derive a temporary route-free config **outside the clean source checkout**
   from that final canonical config. Retain its exact s11 DO/D1/R2 bindings,
   secrets and other runtime settings. Use absolute paths to the verified engine
   and restored static assets, `routes: []`, `workers_dev: false`,
   `preview_urls: false`, and `triggers: { crons: [] }`. Upload the actual engine
   with Wrangler `deploy --no-bundle --durable-objects-code-update-mode immediate`
   and the qualified `SERVICE_SOURCE_COMMIT`/`SERVICE_COMPOSITION_ID` values.
   This upload must have no public routing targets.
4. Record the successful deployment/version and verify the uploaded current main
   module's bytes against the sealed engine SHA-256, plus its source/composition
   settings and target s11 bindings. A temporary 503 namespace bootstrap is
   **never** an eligible route target. Merely creating the Worker is insufficient.
5. Refresh the existing routes/custom-domain inventory. Require each exact
   pattern to belong to the expected old-s10 Worker (or the already-verified new
   s11 Worker for an idempotent retry); an unknown owner is a stop condition.
   After qualified upload, conditionally open only the selected fresh D1 as
   described below and verify its mode. Do not overwrite `read_only` or mutate
   old D1.
6. Replace each existing route by its ID using the Cloudflare
   [route replacement API](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/update/):
   `PUT /zones/{zone_id}/workers/routes/{route_id}` with the unchanged `pattern`
   and the selected new `script`. Read back ID, pattern, owner and fail-open
   setting. For production's service domain, the generic account-domain attachment
   API can return HTTP 409 while the old Worker owns the hostname. After the
   wildcard route points at the verified new Worker, use Wrangler's custom-domain
   replacement from the exact restored graph and canonical production config,
   keeping crons empty in the temporary config. Noninteractive Wrangler overrides
   the existing origin through its domain changeset/records operation; inventory
   and restrict the targets to `tendriller.dev` first. Pass the same source and
   composition variables with `--no-bundle`, then verify domain ownership and
   the current module bytes again. No domain deletion is needed.
   **Do not delete/unassign routes first**, move the domain to the bootstrap,
   or alter unrelated/shared bindings.

| Environment | Existing binding | Required new owner |
| --- | --- | --- |
| Staging | `staging.tendriller.dev/*` | `tendriller-staging-s11` |
| Staging | `*--p-9a9a9a9a9a9a.tendriller.dev/*` | `tendriller-staging-s11` |
| Production | `*.tendriller.site/*` | `tendriller-production-s11` |
| Production | custom domain `tendriller.dev` | `tendriller-production-s11` |

Each binding replacement points directly at the uploaded qualified engine.
Cloudflare has no atomic transaction spanning all four bindings; record partial
progress and observe propagation. If a step fails, stop further changes and
reconcile the exact observed owners against the same graph. Do not create an
unassigned-route/placeholder interval or claim an unsuccessful CI run passed.

### Restore gates and run normal same-source qualification

After staging's uploaded engine and route ownership are verified, restore
`STAGING_READY=true` (its recorded normal value), keeping
`PRODUCTION_READY=false`. Dispatch `.github/workflows/service.yml`:

```sh
gh api repos/werg/tendriller/commits/main --jq .sha
# Require that full SHA to equal the qualified, published source before dispatch.
gh api --method POST repos/werg/tendriller/actions/workflows/service.yml/dispatches \
  -f ref=main
```

The workflow has no dispatch inputs and its deployment condition requires
`refs/heads/main`; dispatching a bare SHA does not satisfy that gate. Verify
the new run's `head_sha` and exact manifest/artifact identities rather than
assuming it selected the intended source. A newer main needs its own qualified
publication. Normal deployment must restore the sealed graph without rebuilding
its bytes and find all selected routes already owned by s11.

Require staging smoke, remote staging acceptance and MCP qualification green.
Only then repeat qualified upload/verified takeover for production and restore
`PRODUCTION_READY=true`. When the completed same-source run already has all
release, publication and staging gates green, rerun its production job by its
actual job ID (`POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun`). Verify
that this creates a real production deployment with the original manifest and
successful predecessors; a skipped job is not success. If the job cannot be
rerun, dispatch the normal workflow again on unchanged main. Its own staging
acceptance and MCP gates still precede production. Verify production readiness
source/runtime/composition, creation availability and the post-deployment MCP
qualification; a READY flag alone proves none of them. All restored artifact
bytes must match the immutable public graph; stop on any mismatch.

For each environment, once its verified new engine owns all its public bindings
and smoke checks pass, retire that environment's **old-s10** cron before normal
deployment installs the new cron. This ordering frees the old slot when the
account is at its free-plan cron limit; do not remove a still-active production
schedule while preparing staging. Remove only the retired Worker's triggers with the
[schedules API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/schedules/methods/update/)
(`PUT /accounts/{account_id}/workers/scripts/{old_script}/schedules`, body `[]`)
and verify its old schedule is empty. After both cutovers, verify no public routes, custom domains,
workers.dev or preview endpoints remain attached to those exact retired Workers.
Only remove known obsolete bindings still owned by them; never detach s11 or
unknown shared resources. Old stored resources may remain inert; this requires
no data export, namespace transfer, resource deletion or local process restart.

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
- **Short-term DO budgets:** the page object charges SQL rows to per-principal and page-wide token buckets. `READ_BUDGET` allows bursts of 50,000 / 250,000 rows, refilling at 10 / 40 rows per second; `WRITE_BUDGET` allows 2,000 / 10,000, refilling at 5 / 20 rows per second. Respect 429 `read_budget_exhausted` or `write_budget_exhausted` and its `Retry-After`.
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
