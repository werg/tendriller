# Host operations

Tendriller deploys one application-neutral Cloudflare Worker engine (`@tendriller/engine`) with a filtered Chronolog authority and publication participant and optional account-linked `/mcp` gateway. Application execution stays on enrolled peers.

For the backend-only operator API, complimentary Pro/Team access, and
aggregate service usage, see [service administration](ADMINISTRATION.md). Its
independent operator credentials are configured through the optional
`ADMIN_API_CREDENTIALS_JSON` Worker secret; ordinary admin sessions and broadcast
tokens do not authorize it. Keep the scheduled handler enabled for inventory
snapshots and 90-day analytics retention.

## Fresh storage baseline

Check the current Durable Object schema revision with `node scripts/storage-schema.mjs`: **revision 20** (consolidated page metadata; `log_store` for each page's persistent Chronolog `LogService` over DO SQLite; Chronolog public control ops `control_ops`/`control_cas`; `checkpoints`; the sync-v3 encrypted mailbox `mailbox_ops`/`mailbox_envelopes`/`mailbox_cas` with `log_id` retention on evicted tombstones; the history archive index `history_segments`/`history_control` and `mailbox_ops.segment`; host admission attestations, invite redemptions, device pairings, branch-aware publication versions `versions`/`branch_versions`, encrypted publication blobs, agent grants and hosted MCP participant tables). Table names and `meta` keys carry no version prefix. A mismatched existing schema is rejected before mutation, so provision a fresh Durable Object namespace.

This pre-release target uses fresh matching storage only — there are no legacy migration paths or compatibility readers:
1. Initialize fresh D1 `ACCOUNTS` using Wrangler `d1 migrations apply ACCOUNTS --remote --config <selected-config>` and all ordered migrations in `server/migrations/`: `0001_accounts.sql` through `0008_custom_subdomains.sql` establish accounts, agents, broadcasts, limits, billing, OAuth/groups, and domain routing; `0009_premium_grants.sql` adds complimentary grants, mandatory audit triggers, billing exemptions and effective quota guards; `0010_operational_analytics.sql` adds aggregate usage and inventory. The engine exports `@tendriller/engine/{accounts,agents,broadcasts,limits,billing,oauth-groups,custom-domains,custom-subdomains,premium-grants,analytics}-schema`. Verify `d1_migrations` records all ten; applying raw SQL alone leaves the journal empty and makes the next CI apply attempt duplicate table creation. This baseline does not convert legacy storage. An existing current-baseline D1 with migrations 0001–0008 can apply 0009–0010 normally; no reset or new Durable Object namespace is needed for these two additions.
   - Public deployments serving hosted MCP (QuickJS-NG + `sqlite-cas.wasm`) should run on **Cloudflare Workers Paid ($5/mo)** so invocations are not bounded by the Free plan’s 10 ms CPU cap.
   - Optional managed billing secrets (Polar.sh MoR): `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_SERVER` (`production` or `sandbox`), `POLAR_PRODUCTS_JSON`, `POLAR_METERS_JSON`.
   - Optional Cloudflare Realtime SFU & TURN secrets: `CF_REALTIME_APP_ID`, `CF_REALTIME_API_TOKEN`, `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`. Leave both unset on private/self-hosted hosts if unused; see [Self-hosting](SELF_HOSTING.md).
   - Optional Worker secrets for outbound OAuth & instant org offboarding: `OUTBOUND_OAUTH_CLIENTS_JSON` (JSON map of provider client credentials), `OAUTH_CONFIG_KEY` (envelope-encrypts BYO client secrets and HMAC webhook secrets at rest in D1; falls back to `HOST_ATTESTATION_KEY`), and `GITHUB_ORG_WEBHOOK_SECRET` (HMAC-SHA256 secret for `/api/webhooks/github-org`). Use `node scripts/setup-oauth.mjs` to validate and upload these secrets cleanly. See [outbound OAuth & org tie-ins](OAUTH_CONNECTIONS.md).
2. Provision fresh `Tendril`, `Admission` and `AgentHub` Durable Object namespaces (`TendrilS20`, `AdmissionS20`, `AgentHubS20` matching revision 20; `AgentHub` is one object per agent, holding its single control-traffic connection).
3. Missing or mismatched storage fails closed without mutating existing records.

`scripts/provision.mjs` plans and provisions fresh named Worker, D1, R2, and domain resources and writes a complete Wrangler config. Review resource names and page-domain isolation before deploying.

### Revision 20 cutover procedure (existing `s11` Workers)

Revision 20 adds the per-page `log_store` table for Chronolog's persistent `LogService` (`/_tendril/log/*`). It keeps the `tendriller-{staging,production}-s11` Worker scripts, public routes and `FILES` buckets while binding fresh D1 databases (`tendriller-staging-s20-accounts` and `tendriller-production-s20-accounts`) and fresh `TendrilS20`, `AdmissionS20`, and `AgentHubS20` Durable Object namespaces (migration tag `storage-20` in `server/wrangler.<env>.jsonc`). Earlier Cloudflare class declarations (`S13`–`S19`) remain exported and inert so deployment history stays valid. No existing records are converted:

1. Create fresh D1 databases: `npx wrangler d1 create tendriller-staging-s20-accounts` and `npx wrangler d1 create tendriller-production-s20-accounts`.
2. Update `server/wrangler.{staging,production}.jsonc` with the new `database_name` / `database_id`, DO bindings (`TendrilS20`, `AdmissionS20`, `AgentHubS20`), and migration `{ "tag": "storage-20", "new_sqlite_classes": ["TendrilS20", "AdmissionS20", "AgentHubS20"] }`.
3. Apply all D1 migrations to each new database: `npx wrangler d1 migrations apply ACCOUNTS --remote --config server/wrangler.<env>.jsonc`.
4. Set GitHub Actions repository variables `STAGING_STORAGE_SCHEMA=20` and `PRODUCTION_STORAGE_SCHEMA=20` (CI gates deploy until they match `node scripts/storage-schema.mjs`), deploy through `.github/workflows/service.yml`, verify `/api/readiness`, `/api/service`, and a page's `/_tendril/log/capabilities`.

## Recorded revision 19 deployment in the existing s11 Workers

Revision 19 stores a single ML-KEM-768 wrapping key per ML-DSA-65 identity. It keeps the `tendriller-{staging,production}-s11` Worker scripts, public routes and `FILES` buckets while binding fresh D1 databases (`tendriller-staging-s19-accounts` and `tendriller-production-s19-accounts`), fresh `TendrilS19`, `AdmissionS19`, and `AgentHubS19` Durable Object namespaces, rotated ML-DSA-65 `HOST_ATTESTATION_KEY` secrets, and RS256 (≥3072-bit) `OAUTH_SIGNING_JWK` secrets. Earlier Cloudflare class declarations remain inert so deployment history stays valid. No existing records are converted.

## Recorded revision 18 deployment in the existing s11 Workers

Revision 18 keeps the `tendriller-{staging,production}-s11` Worker scripts, their
secrets, public routes and `FILES` buckets (content-addressed runtime and opaque encrypted
publication files). It binds fresh storage: fresh D1 databases
`tendriller-staging-s18-accounts` and `tendriller-production-s18-accounts` and the Durable
Object classes `TendrilS18`, `AdmissionS18` and `AgentHubS18` (migration tag `storage-18` in
`server/wrangler.<env>.jsonc`). Earlier classes (`S13`–`S17`) stay exported so previously
applied Cloudflare migrations remain inert without dropping classes.

## Recorded revision 16 deployment in the existing s11 Workers

Revision 16 keeps the `tendriller-{staging,production}-s11` Worker scripts, their
secrets, public routes and `FILES` buckets (content-addressed runtime files). It
binds fresh storage: a fresh D1 database `tendriller-{staging,production}-s16-accounts`
and the Durable Object classes `TendrilS16`, `AdmissionS16` and `AgentHubS16` (migration tag
`storage-16` in `server/wrangler.<env>.jsonc`). Durable Object tables and `meta` keys have
unprefixed names (`control_ops`, `control_cas`, `checkpoints`, `mailbox_*`, ...). The engine
exports the same implementations under every earlier class name; those namespaces are not
bound, so their data is never read, converted or deleted. There is no in-place upgrade:
pages and agents registered under an earlier revision do not open, and owners create them again.

The recorded revision-16 provisioning procedure was:

1. `npx wrangler d1 create tendriller-<env>-s16-accounts`, then put the returned
   `database_name`/`database_id` in the `ACCOUNTS` binding of
   `server/wrangler.<env>.jsonc`.
2. Apply the D1 migrations to the fresh database and set the repository variable
   `<ENV>_STORAGE_SCHEMA` to `16` (the schema script's output at that revision).
3. Verify the host attestation key is configured (see the `HOST_ATTESTATION_KEY` section below).
4. Deploy through the normal workflow, verify readiness (including
   `attestation.available`) and the deployment checks, and only then reopen creation
   with the conditional update below.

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
- **Initial mode:** fresh deployments start in `creation_paused`. Verify sign-in, page claim, origin isolation, and signed publication before opening creation.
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

## Host attestation key (`HOST_ATTESTATION_KEY`)

The host signs **host attestations**, which are evidence that a signed-in account (or a granted agent) proved possession of a device or agent key for one page. Each attestation is a `chronolog/host-attestation/v2` payload bound to one log id and an expiry (`expiresAtMs`) and carries the attested mandatory ML-KEM-768 `wrapKey`; members reject an attestation for another log, an expired one, or one whose wrap key differs from the enrolling device's. The attestation key never signs descriptors or memberships. The host never sees epoch keys, with one exception: hosted MCP grants, whose wrap key the server itself generates (see [hosted MCP](MCP_AGENT_GUIDE.md)). Every page's genesis membership pins the attestation public key as `admission.hostKey`, and members admit attested devices automatically only under that pinned key.

The secret is JSON `{"publicKey":"<3904 hex ML-DSA-65 public key>","privateKey":"<64 hex private seed>"}` (the `@chronolog/authority` `exportSigningIdentity` format). If it is missing or invalid, browser `enroll`, agent `enroll-agent` and `initialize` fail with `503 attestation_unconfigured`, and `/api/readiness` reports `attestation.available: false`.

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

All three must show the same 3904-hex public key the generator printed. Page application metadata (`GET …/application`) shows it as `hostAttestationKey`.

**Rotation consequences.** Rotating the secret changes the published key immediately. Existing pages keep pinning the old key in their signed admission policy, so attestations signed by the new key do not verify for them. New browsers and agents on those pages cannot be auto-admitted (attested or invited) until an administrator member signs an admission-policy revision on **every page** that sets `admission.hostKey` to the new key. Already-admitted members, their data and their keys are unaffected. Explicit approvals verify attestations against the pinned key too, so the per-page change comes first: on an administrator device or the owner's agent, `admission.pinHostKey` (`session.extensions.call('admission.pinHostKey', [])`) signs the host's currently published key into the policy. Rotate only when the key is compromised, and plan the per-page policy updates. Local hosts generate their own key: `npm run dev` writes one into `server/.dev.vars` (gitignored), and `npm run dev:host` keeps one in its state directory. Delete it only together with the local page state that pins it.

## Traffic budgets and Free-tier operation

- **Rate limits:** authenticated page HTTP/API requests and host control WebSocket frames charge `PAGE_RATE` (3,000/min per page, namespace 107); claimed pages also charge `ACCOUNT_RATE` (6,000/min per owner, namespace 108); agent tokens are bounded at 300/min. Exceeding limits returns HTTP 429 (`page_rate_limited` / `account_rate_limited`) or WebSocket close 1013. Control syncs (a browser's `POST _tendril/sync/control` and the agent's `POST /api/agent/pages/:id/sync/control`) that these budgets refuse can still pass on the page's control lane (`CONTROL_LANE`).
- **Storage read budget:** request counts do not bound what a page object spends: SQLite rows read, the platform's metered unit (the free plan allows 5 million a day per account, shared by every page and both environments). Each page object charges the rows every request and participant socket message read, after the fact, to its principal (a verified agent, an account, a browser session-cookie digest, or an address) and to the page (`READ_BUDGET` in `server/src/traffic-budget.ts`: 200,000-row burst refilling 20 rows/s per principal; 1,000,000 refilling 100 rows/s per page; memory only, no storage cost). Client traffic (`agent`, `page`, `mcp`, `hub`, `claim`) from a principal or page in read debt is refused with HTTP 429 `read_budget_exhausted` and a `Retry-After` until refill repays it (WebSocket close 1013). A client stuck in a retry loop thus converges on the refill rate instead of the account's daily quota. Clients honour it: the sync scheduler never retries before a host `Retry-After`, keeps its failure count across reconnects (1 s doubling to 5 min), and parks failures no retry can cure (an agent kit older than the page's pinned runtime, `unsupported_reducer_runtime`) for 15 min doubling to 6 h. The page object itself keeps per-request reads independent of history: an idle converged sync round reads a handful of rows per request, and storing an op reads O(1) rows. Aggregates and id sets derived from a table are memoized by that table's write generation (`Db.generation`, `server/src/table-memo.ts`) and advanced by the store calls that change them, never revalidated with `COUNT(*)` scans (`server/test/sync-read-cost.public.test.ts`).
- **Page sign-in exchange:** the service's `/auth/page` sends the browser to the page origin's `_tendril/auth/session?code=…` with a 2-minute single-use code. The code is redeemed (deleted) first. A top-level navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) is then answered with the page document itself, built as the page base would be, plus the session cookie, instead of a 303 to the base: one round trip less on every first visit. Its first `<head>` script replaces the address with the clean base, and it is sent with `Cache-Control: no-store`, `Vary: Cookie` and `Referrer-Policy: no-referrer`. A spent code on a navigation (a reload before the address was replaced) gets a 303 to the base without a cookie, which signs in normally. Other requests keep the 303 with the cookie.
- **Pinned publication assets:** `GET _publications/<n>/<path>` (non-HTML files) is answered by the Worker after one page authorization per visit: the page object's `/claim/publication-files` check (the same sign-in, policy and asset-lane rules as `_tendril/assets`, charged once) returns the version's file map, which each Worker isolate keeps for 5 s per page, link key, Cookie header and version (at most 512 grants per isolate; concurrent requests share one check; refusals are not kept; `server/src/pinned-grants.ts`). A revoked session may read already-granted immutable files of the same version for up to 5 s. Versions with more than 4,000 files, or a request whose shared check was refused, fall back to the per-file check (`/claim/publication-file`). Bytes come from the immutable byte cache keyed by page and content hash (`Cache-Control: private, max-age=31536000, immutable`, `ETag` = the file's SHA-256). It charges neither `PAGE_RATE` nor `ACCOUNT_RATE`; each principal has its own asset allowance instead (`ASSET_LANE`: burst 600, 20/s; 6,000 page-wide), refused with 429 `asset_rate_limited`. Versions whose signed release a late revocation rolled back are withdrawn from their pinned URLs (404; within 5 s for a visit already granted). Pinned HTML still takes the full page path.
- **Encrypted mailbox quota:** each private page's host mailbox holds at most 64 MiB / 16,384 envelopes hot (1 MiB per item) (an uploader other than the owner at most half). When full it evicts its oldest envelopes as zero-byte tombstones (id kept, bytes gone) that sync lists as held, so full replicas never re-upload them; covered-envelope compaction moves eligible ciphertext into immutable history segments only when verified evidence attests the exact private state and coverage. Public-control evidence never compacts private application envelopes. New updates always reach the host; original history must remain available from archives or peers, and a snapshot alone cannot replace it ([history availability and retention](LOCAL_FIRST.md#what-the-host-keeps-once-its-mailbox-is-full)). Mailbox replies carry `mailboxTrimmed`; the page's agent shows `host_history_trimmed` in `tendril status`. Quota checks read the live usage once per store call, inside its transaction.
- **Control CAS quota:** the public CAS a page's control state references (reducer code, publication trees, TreeKEM nodes, and lockboxes) is retained per node up to 2 MiB, with a base of 4,096 nodes / 32 MiB. Large groups keep lockboxes in public CAS instead of inline `$keys` updates: `chronolog-lockbox-set/v1` holds a rotation whose boxes exceed 32 KiB, and `chronolog-lockbox-grant/v1` holds grants once the latest epoch has 64 holders. `controlCasQuota` in `server/src/control/engine.ts` derives additional bounded node/byte allowances from the accepted `$keys` state. The total never exceeds 16,384 nodes / 48 MiB because blind replay retains those nodes inside a 128 MB isolate. Full ML-DSA-65 identities and ML-KEM-768 encapsulations change per-recipient costs; measure the exact current composition before selecting group sizes or estimating retained rotations. Nodes over the quota are refused by hash (`quota`, reported in `casRejected`); an operation referencing refused nodes stays pending (`casWant`).
- **Control op bound:** one public control op is at most 256 KiB (`MAX_CONTROL_OP_BYTES` from `@chronolog/peer-session/kernel`). Sessions refuse to author a larger one (`CONTROL_OP_TOO_LARGE`) before storing it; the host refuses one alone (`size`) without failing the rest of the request.
- **Participation capacity:** one admission rule for every peer-host resource (`lease(t, principal, resource)` in `server/src/capacity.ts`; resources `sync`, `presence`, `listener`, `relay`, `rendezvous`). Each unit is charged to a budget key: the human account (its browsers and, for the owner, its agents), an unclaimed page's creating agent, or the page's anonymous visitors together (`public:<page>`). A participant budget holds `perBudget` (the former flat limit) plus `perDevice` for each of its devices the verified control state admits as a reader; unadmitted and fresh accounts stay at `perBudget`. `public:<page>` is an ordinary budget with `perDevice = 0` and its own pool (`publicPool`): anonymous visitors never take the participants' page pool, and their traffic never charges the owner's `ACCOUNT_RATE` (`chargesOwner`). The participants' page pool is `page + pagePerParticipant × participants online` (open discovery subscriptions), at most `pageMax`. Allowances (`ALLOWANCES`): discovery presence 256 per page, 8 + 1 per admitted device; invitation listeners 256 per page, 8 + 1 per admitted device (each listener still takes 8 pending and 32 invitations a minute); pending rendezvous 64 + 4 per participant online (at most 1,024), 32 + 4 per admitted device; relay sessions 16 + 4 per participant online (at most 512; a peer links at most 8 overlay neighbours, so N online need about 4N sessions, not N²), 8 + 8 per admitted device, and still the plan's concurrent relay leases; sync rounds in flight 64 + 2 per participant online (at most 512), 8 + 2 per admitted device, public pool 64. Socket-held units (presence, listeners, relay, rendezvous) are counted from hibernatable socket attachments, so they survive hibernation; sync rounds are leased in memory and released when the round ends. Refusals are 429 with `Retry-After` (2 s; sync 1 s); clients back off with jitter ([Many participants online](PEER_CONNECTIONS.md#many-participants-online)). The device count is read only once a budget is past its base.
- **Public mailbox shares:** on a public log the host's hot op mailbox (64 MiB / 16,384 ops, 1 MiB per op) gives a participant uploader at most half; anonymous `openWrite` authors share ONE pooled quarter, within which each signed author holds at most 1/64 (at least 64 ops / 256 KiB) (`MAILBOX_SHARES`). Anonymous writes are never refused for space and evict only inside the pool (oldest first, spilling to the history archive), so minting keys buys no more hot space and never evicts member ops. History closing governs which signed operations belong to the accepted history; it does not authorize deleting the original bodies needed for independent replay. The history archive retains original signed operations, including operations covered by a member-signed frontier. The pooled quotas bound hot storage, rather than promising a fixed total archive size. See [History closing on open-write pages](LOCAL_FIRST.md#history-closing-on-open-write-pages).
- **History archive:** hot public ops (public logs), evicted or checkpoint-covered envelopes (private logs) and control ops a served control bundle covers (private logs) move into immutable R2 segments (`t/<tid>/history/<sha256>`, at most 8 MiB each), listed in one manifest per page ([History archive](PROTOCOL.md#history-archive)); control ops are also packed into delivery segments of 64. Control CAS the verified control state no longer references (lockbox sets the key chain pruned) goes cold the same way, into `cas` segments (`history_cas` keeps their hashes): the hot control CAS quota counts only what stays hot, and replays from genesis load cold nodes back. A cold control replica loads the original control operations and required public CAS from both hot and archived storage. A saved local replay state is checked against those originals by the shared runtime; a served foreign control bundle is never an authority base. A live, independently computed replica can be reused while its retained-input token remains valid. The page object keeps only ids for archived facts. Eviction spills rows for the archive (up to 32 MiB waiting per table) and drops bytes only past that. History admission does not prune archived originals. Closing a frontier changes inclusion policy while the original signed bodies remain available for independent replay. A blocked author's segments are rewritten and the old objects deleted; the edge may serve an old segment for about 4 s more (2 s head cache plus a 2 s listing memo per isolate), a bounded window with no purge. If an authorized purge or storage loss removes originals required by a verifier, recovery must obtain those facts from peers; a snapshot cannot replace them. A failed archive or rewrite pass is retried from the page alarm 30 s later (`history_retry_at`); so is a failed revision-fenced D1 mirror of `open_readers`/`private_log`/`paranoid` (`control_mirror_wanted`), which gates edge serving of the head, segments and snapshot. Segment and snapshot responses are `max-age=60` and never `immutable`; the head is `max-age=2` and edge-cached by path. Pinned publication files are `immutable` only for releases a closed admission frontier finalized; others are `max-age=300`, so a rolled-back release stops serving within minutes.
- **Control history:** stored public control ops are the page's complete control history (cold boot, control snapshot coverage, notarization and sync id sets read it); the host never deletes them, because a host-chosen frontier would let it refuse late earlier ops that peers accept (assigning order). A page holds at most 65,536 control ops (`CONTROL_OP_LIMITS`; a non-administrator author 4,096, and the last 1,024 slots are kept for administrators).
- **Request and upload sizes:** a request body with a Content-Length is read into one exact buffer (`readBody`), so a large upload is held once. App snapshot bundles up to 32 MiB (a bundle costs about twice its size while its header is read); control snapshot bundles stay at 8 MiB because the 1-RTT bootstrap inlines them (raising them needs a bootstrap that references the bundle by hash). Code publications: 8 MiB of asset bytes per request, staged over several requests (`peers/publication` action `stage`; the contract's `publish` pages automatically) up to 256 MiB and 2,048 files per release (bounded by the release op's 256 KiB file list), within the account's storage. Hosted MCP requests up to 8 MiB (`REQUEST_LIMIT`). Sync-v3 requests up to 8 MiB. Genesis initialization up to 32 MiB (reducer packages as hex CAS nodes). Mirror CAS uploads share the control CAS ceiling (16,384 nodes / 48 MiB, the blind replay's in-memory bound).
- **Fuel tier:** every new page is `metered` by default: each reducer call, the page's own code and custom control modules included, runs under genesis `limits.maxFuel` (200,000 ticks), so a runaway call is rejected deterministically on every replica and on the blind host. `fuel: 'trusted'` is an explicit opt-in for members-only pages whose own code needs more ([Fuel tier](SECURITY_SCENARIOS.md#fuel-tier)). Hosted MCP: a run the Worker CPU limit ends leaves a durable marker; the next call on the same history fails with `hosted_cpu_budget` (never a diverged result) until the history changes or an hour passes.
- **Relay & hibernation:** relay data packets use explicit credit/byte bounds rather than HTTP request limits; idle relays do not renew authorization until traffic resumes (30s revalidation bound). Inbound page sockets use Durable Object hibernation with no idle keepalives or polling.
- **Free-tier sharing:** Cloudflare rate limits are approximate per-location counters, while daily Durable Object SQL row allowances are shared across namespaces in one account. See [Free-tier guide](FREE_TIER.md).
- **Timing headers:** OAuth callbacks and dashboard routes emit `Server-Timing` for state, provider, D1, and page-summary phases (page summaries have a 3s deadline).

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

Require exactly 1 changed row and re-read `/api/readiness`. To re-pause after a bounded qualification window, run the inverse conditional update (`WHERE id=1 AND mode='open'`). Automated qualification runners never mutate service mode.

## Headless staging validation and MCP qualification

- **Staging E2E (`npm run test:e2e:public`):** targets `https://staging.tendriller.dev`, requires open readiness and matching build identity, provisions a short-lived synthetic owner via `ACCOUNTS`, exercises claim, signed publication, and live invitations, and cleans up its own pages/account. Optional `E2E_CHRONOLOG_CONSUMER` and `E2E_CHRONOLOG_WASM` add native and browser SQL scenarios.
- **Full staging acceptance (`node scripts/run-staging-acceptance.mjs`):** checks readiness first, runs browser SQL opening checks and live scenarios (plus mobile WebKit/Chromium matrix when `E2E_MOBILE_MATRIX=1`).
- **Live MCP qualification (`npm run test:plugin:live`):** requires clean `build:artifacts` + `release:artifacts` matching the deployed build, runs real Codex MCP tool checks against an isolated synthetic app, and removes only its own fixture. If a fixture fails before saving its handle, retain the private directory and reconcile manually instead of bulk-deleting pages.
- **Storage reconciliation:** retained signed releases keep immutable R2 references; orphan cleanup must preserve them. Page/account deletion removes hosted resources while peer-retained Chronolog data follows application policy.
