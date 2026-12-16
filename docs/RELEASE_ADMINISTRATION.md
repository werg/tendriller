# Release administration

## Architecture review and proposed replacement

**Status on 2026-12-16.** The current setup below is a prototype. Do not use
it to enroll the production team for automated server approval. The agreed
policy is owner control through Team Home, server-managed recovery and automatic
execution after the required checks pass on protected main for each repository.
The replacement described here is a design, not a deployed capability.

### Where the current design breaks

* **First publication.** On a fresh disposable log the CI permissions verified
  but the first stage failed with `Release must match approved main`.
  `scripts/release-authority.mjs` protects a second Git main in dual mode
  and checks that it matches GitHub. Nothing in enrollment imports that
  history or merges the candidate. `scripts/test/helpers/release-fixture.mjs`
  manually creates the proposal and signs a merge before the paired test.
  Chronolog's source reducer also requires the commit and its parents.
  Switching the mode to server alone cannot solve this.
* **Authority.** The standalone service trusts a configured team string and
  pairing link. It never consults Tendriller team membership. The GitHub
  setup checks a branch flag but does not check the required results for a
  specific build. Its optional branch rule restricts updates, not test results.
  In delegated mode one key records the build, passes the audit and votes.
  The production job holds both the host and package keys. These are one trust
  decision, even if the UI shows several successful checks.
* **Availability.** A verified OS set failed the same verification after
  moving the test clock forward 31 days. The default freshness limit in
  `contract/release-channel.mjs` is 30 days. No scheduled refresh was found.
  An idle dependency can therefore block an unrelated deployment.
* **Partial publication.** `scripts/owner-ci.mjs` catches every failure of
  package verification and attempts promotion. A network failure or invalid
  proof does not establish that promotion is needed. Production entries can
  be signed before registry verification and host deployment complete.
  `scripts/paired-release.mjs` rediscovers the intended combination from the
  current staging site and retries by matching error text.
* **Drift.** The Chronolog and OS workflows check out different commits of
  Tendriller for their verifiers. The Chronolog workflow at 7ffff8ca uses the
  older two-log check. The host checks three. Repository names, package lists,
  environment permissions and rollout order are spread over several scripts.

### What should own each decision

| Component | Responsibility |
| --- | --- |
| Team Home | Let a signed-in team owner connect the repositories once, review the policy, pause publication and see the last successful and pending releases. Authorize changes with the actual team ID and current owner role. |
| Tendriller | Host the three Chronolog histories through the existing log infrastructure. Keep the histories separate from private Home data. Verify CI evidence, manage signing and recovery, and resume interrupted work. |
| Chronolog | Enforce the versioned policy, immutable approvals, revocations and transitions. Verify signed release records independently of the server UI. |
| CI | Build, test, submit evidence for the exact artifacts, publish the approved bytes and report the observed result. Give each job short-lived access limited to its repository and action. |

For a hosted GitHub project use one source of truth for Git. Introduce a
Chronolog release rule for an externally verified commit. Bind the team ID,
repository ID, protected ref, commit, approved workflow identity, check results,
build digest and policy revision. Enforce this rule inside Chronolog wherever
release refs and entries are accepted. Preserve the existing native Git rules
for repositories actually hosted in Chronolog. Never fabricate a source tree
or silently skip the main check.

Use one immutable release plan for the exact host build, Chronolog package set
and OS catalog tested together. Record its ID in each participating history.
The plan advances through qualification, staging acceptance, authorization,
verified distribution and observed deployment. Each step records its own
outcome. Use the plan ID and step as the retry identity. Check the original
plan and current policy before any retry. Revocation, mismatched evidence or
a superseding release stops it. If publication succeeded but deployment failed,
retry deployment with the same bytes. Only claim live after readiness agrees.
Do not promise an atomic update across GitHub, npm and the host.

A host-only plan reuses verified dependencies and writes no package approval.
A Chronolog change qualifies against a matching host before npm publication.
An OS change publishes a new independently versioned set. A host selects it
explicitly. Existing page images stay bound until their own upgrade.
Renew proof of the current non-revoked state before expiry without changing
package versions or reauthorizing a build.

### Cutover and acceptance

1. Reproduce the empty first release and idle-channel cases in automated
   tests. Test changed commits, missing checks, stale or revoked approvals,
   a lost response after each external write, and a newer overlapping plan.
2. Build the hosted path in staging with disposable repositories. Require
   a full first publication without fixture-created commits, a host-only
   update, a coupled package update and an independent OS update.
3. Exercise key rotation, owner removal and service restoration from a
   separately stored backup. Server-managed recovery shares the server trust
   boundary. It cannot independently recover from full operator compromise.
   Keep the last working verifier and service build restorable. Use an
   explicitly reviewed initial rollout to install and pin the first authority.
   The new service cannot approve its own first installation.
4. Retire the separate team server, loopback enrollment wizard, pairing
   links, manual secret distribution and cross-repository polling from the
   hosted path. Keep independent signing available only for teams that
   deliberately select it. Share one versioned verifier with all three
   workflows and exercise upgrades against the previous signed state.

## What the current code does

The service workflow builds a candidate from the exact sealed deployment manifest.
GitHub Releases distributes the bytes. Tendriller, Chronolog and Chronolog OS each authorize their own releases. Before either host runs migrations or uploads runtime assets, the workflow
checks the target host and package streams plus the approved OS catalog. A missing pin or missing approval stops deployment.
A GitHub upload therefore does not imply a deployed release.

This is a rollout procedure. A checkout, an npm publication, a GitHub tag, or a
passing fixture does not establish a production authority. The operators must
enroll devices and publish the channel first. The disposable setup in
`scripts/test/release-authority.test.mjs` exercises
both streams and the real verification client. Never reuse test identities.

| Surface | What authorizes a change |
| --- | --- |
| Host deployment | Matching quorum cuts for the host and Chronolog packages, plus registry verification before production |
| Online binary or workspace upgrade | A locally pinned channel, the signed entry and the downloaded digest. The kit also checks its composition and source commit. |
| First install or explicit local kit | The operator selects a trusted bootstrap artifact. Provision an independently verified pin before online upgrades. |
| OS packages | An independently approved catalog binds all four package versions and integrity hashes. Both host environments require the catalog on OS production. |
| Chronolog npm packages | Chronolog CI checks the live staging composition and both logs against all 11 archives before npm publication. |
| Page UI | A publish operation on that page log. Its encrypted branches retain their own membership rules. |
| Reducers | A rule authorized by the page owner and a running follower for the applicable package keys, or explicit local administration. |

The same cut publishes `template/home` with the Home tree and manifest hash.
Templates provide source, parameters and customization. Releases authorize
an exact build for each environment. Other templates, `std/*` and `pkg/*`
still need their own entries. A workspace pin alone never changes a page log.
Verify the follower and migration policy before promising automatic updates.

## Set up releases in Team Home

**Prototype only.** This procedure uses a separate host and owner device.
See the [architecture review](#architecture-review-and-proposed-replacement) before proceeding.

Use this for the Tendriller, Chronolog and Chronolog OS repositories under
one GitHub account. The guided flow creates three separate Chronolog logs,
uses one owner passkey for source approvals, saves the private files and
configures four GitHub environments. It never publishes a first release.
Read [the CI trust model](#owner-controlled-ci) before granting signing rights.

### Start the team service once

Run Node 24 with the trusted Tendriller checkout and its installed dependencies
on an independent host. Give the service a dedicated HTTPS origin. Forward it
to loopback port 8794 preserving the Host and Authorization headers and the
request path. Disable caching, restrict management access and rate-limit
requests at the proxy. Use a private, persistent data directory outside the
checkout. The last argument is the exact origin of the team page.

```sh
node server/team-release-service.mjs /private/team-data tendriller \
  https://approval.example.org https://team.example.org
```

On initial interactive startup the service prints a private setup link. Transfer
it to the owner directly. Anyone with this link before registration could claim
the passkey. Never put it in Home, CI, tickets or a repository. Save it privately
until setup succeeds. Back up the entire service directory, including SQLite
state, using a consistent snapshot. Keep the service online after setup.
On restart use the same arguments and directory. Once sealed, the service
rejects new logs and changes to the three registered IDs.

### Complete setup on the owner device

1. Sign in with GitHub CLI using an administrator account for all three
   repositories. Mount an encrypted removable drive that supports private
   Unix permissions. From a trusted checkout run the following command using
   a new directory on that drive.

   ```sh
   node scripts/team-setup.mjs /media/owner-drive/releases
   ```

2. Open **Team Home → Releases → Set up releases → Open owner setup**.
   For a first installation or an older Home, open
   `http://127.0.0.1:8793/` directly. Enter the terminal pairing code and
   the private service link only in that local window. Check the GitHub
   account, team handle, Home and approval origins against independent records.
   The team handle alone conveys no rights.
3. Create the passkey on the separate approval origin. Return to setup and
   confirm the recovery location. Setup stores owner files, a recovery key
   and delegated CI identities on the drive. It reopens each log as a fresh
   runner and checks the owner, source protection and release policy.
4. Review the three IDs and the GitHub destinations. The optional protection
   checkbox permits an owner-only update rule on previously unprotected
   main branches and restricts unrestricted release environments to main.
   Existing protected branches still require owner review of their actual
   rules. Check who can modify main, workflows and environment settings.
   Setup refuses conflicting pins, unknown signing secrets and incompatible
   policies. GitHub changes are sequential and can partially succeed.
5. Confirm the recovery copy and authorize GitHub. Stop the local tool and
   disconnect the recovery drive. Keep a second private backup. Keep the
   recovery key offline during routine use. Never give GitHub the folder.
   Continue with source approval and publication in step 5 of
   [Owner-controlled CI](#owner-controlled-ci).

If GitHub setup stops, use the same drive, private link and GitHub identity
to resume. The tool reuses completed logs. If a product directory has no
`public.json`, inspect its enrollment before retrying. Do not delete the
directory to start over. For an existing installation with a separate offline
key or approval service, use the manual instructions below.

## Choose the release policy

Use three distinct logs under the same team, one per repository. Each has
`channel/staging` and `channel/production`. Personal Home setup does not create
these logs. Keep separate device configurations and stores. For each of the
prefixes `TENDRIL`, `CHRONOLOG` and `OS`, set the verified public variables
`<PREFIX>_RELEASE_CHANNEL_LOG_ID` and `<PREFIX>_RELEASE_CHANNEL_URL` in both
Tendriller environments and Chronolog's release environment. The OS release
environment only needs its own two public variables. Choose the signing
policy at enrollment.

## Independent Chronolog OS releases

Publish the OS set first. The OS workflow uses a pinned Tendriller verifier
and its own executor. It uses no Tendriller or Chronolog npm signing keys.
It signs a catalog containing the OS source commit and the name, version and
SHA-512 integrity of each package. The catalog key is derived from the ordered
package pins. A later OS publication retains previous keys. Revoking a key
prevents further host deployments using that set.

The OS job verifies published archives and the npm installation before
promotion. Tendriller checks the signed production catalog against its
lockfile-derived inventory at staging and production. The staging receipt
covers the OS log ID, source and catalog digest. It stays valid if an unrelated
set is added. A host deployment never advances the OS channel. Page image
updates and the optional Core preset registry remain separate.

## Owner-controlled CI

Use this option to let protected jobs stage, review, approve and sign releases.
The owner controls source approval and enrollment. Once the source is approved,
no owner process needs to stay online. CI is trusted to sign artifacts. A stolen
executor can sign releases for its log. Staging and production use the same
executor for that log. The Tendriller production job holding both host and Chronolog npm executors is a common point of trust. Use the independent
maintainer option below if that tradeoff is unacceptable.

1. Provision a durable HTTPS Chronolog log service supporting delegated exports
   and protected source refs. Keep it independent of the host being upgraded.
   Obtain the public keys of the [approval service and offline recovery device](PROTECTED_MERGES.md).
   Use distinct identities. Keep the recovery key offline.
2. On the owner device create a JSON file for each product with fields
   `product` (`tendriller`, `chronolog` or `chronolog-os`), `logUrl` (ending in `/_tendril/log`),
   `mergeServer` and `mergeRecovery`. Run each enrollment once, outside CI,
   with Node 24 and a fresh directory outside the checkout.

   ```sh
   node scripts/owner-release.mjs enroll chronolog-os.json "$PRIVATE/chronolog-os"
   node scripts/owner-release.mjs enroll tendriller.json "$PRIVATE/tendriller"
   node scripts/owner-release.mjs enroll chronolog.json "$PRIVATE/chronolog"
   ```

3. Back up the entire private directories securely. Only `public.json` is public.
   Verify each log ID and URL independently before recording the variables
   above. Keep `owner.json`, `owner.sqlite` and `enrollment.json` off CI.
   An interrupted enrollment may have created a log. Inspect it before retrying.
4. Restrict changes to main, the workflows and environment settings. Allow
   deployments from protected main only. Set `RELEASE_MODE=owner-ci` and the
   verified variables in the environments listed above. Install the respective
   `executor.b64` files as environment secrets using the following scope.

   | Repository | Environment | Secrets |
   | --- | --- | --- |
   | chronolog-os | release | `OS_RELEASE_EXECUTOR` |
   | chronolog | release | `CHRONOLOG_RELEASE_EXECUTOR` |
   | tendriller | staging | `TENDRIL_RELEASE_EXECUTOR` |
   | tendriller | production | `TENDRIL_RELEASE_EXECUTOR`, `CHRONOLOG_RELEASE_EXECUTOR` |

5. Merge the exact source commits into their respective protected Chronolog
   main branches before running the release jobs on GitHub main. A push to
   GitHub alone does not approve the source. For a package change, use a fresh
   npm version and pin those exact release archives in Tendriller. Chronolog
   stages the eleven archives. Tendriller stages the host, tests the combination
   and promotes the same pair. The npm job verifies both approvals against the
   live staging service. Production verifies the registry bytes before deployment.
   If a job exhausts its wait, retry the same run with the same inputs.
6. For a host-only update leave the package streams unchanged. No npm publish
   is needed. The host manifest also records OS archive names, individual versions,
   npm integrity hashes, image roots and build hashes. Restoration compares them
   with the lockfile and deployed runtime. Existing pages retain their bound images.

To replace a delegated executor, revoke the compromised identity, stop its
jobs, and enroll a new authority with independently distributed pins. This
mode has no in-place signing key rotation. Switching a variable cannot
convert a multi-maintainer log into a delegated log.

## Independent maintainer workflow

For the host and Chronolog npm logs, leave `RELEASE_MODE` unset. The independent OS workflow uses owner-delegated CI. CI verifies the public proofs. The enrolled
maintainers, builders and reviewers below supply the signed decisions.

1. Choose a new npm version. Build from the approved Chronolog main in a clean
   checkout with empty output directories. Use the same tool versions as the
   Linux release job. Run the following in Chronolog, with `T` pointing at
   the trusted Tendriller checkout. Keep review files outside both repositories.

   ```sh
   node tools/package-pack.mjs --release --output artifacts/pack
   node tools/package-standalone.mjs --all --release --output artifacts/standalone
   node tools/package-peer-session.mjs --release --output artifacts/peer-session
   node "$T/scripts/chronolog-npm.mjs" artifacts "$(git rev-parse HEAD)" > "$REVIEW/chronolog.json"
   ```

2. Use that manifest with the Chronolog device configuration in the console
   below. Stage, attest and publish staging. Each enrolled builder runs
   `node "$T/scripts/release-console.mjs" "$DEVICE" "$REVIEW/chronolog.json" attest staging`
   in its own Chronolog checkout after an independent build. The command checks
   every archive before writing claims to the server. An ordinary hosted runner
   has no signer rights. Never copy device keys into the workflow.
3. In Tendriller run `npm run bump:chronolog -- --from-local ../chronolog --release --prune`
   against that exact source. Review the pin update. Approve the Tendriller
   source and stage its sealed manifest with the other log. The host job checks
   the source and both archive hashes against the Chronolog cut. It records a
   digest of both log IDs, the host manifest and all eleven package entries.
4. Test staging, record reviews and promote each candidate on its own log.
   Resume the Chronolog release approval job on the original CI run. It reads
   the live staging identity, checks the corresponding immutable host manifest
   and verifies the same pair on both streams. Only then can npm publication run.
5. Resume Tendriller production on the original run. Its staging digest must
   match and npm must serve every approved archive byte for byte. A changed
   pair needs a new staging run. This is ordered publication, not an atomic
   transaction across npm and the host. If interrupted after npm publication,
   keep the same approved artifacts and retry the failed job.

For a host-only update retain the same Chronolog package set on both streams.
To upgrade the verifier, review and update the pinned Tendriller commit in
Chronolog's release workflow. The candidate cannot choose its own verifier.

## Establish the trust root

1. Use a dedicated, durable Chronolog service with the signed export and range
   proof APIs. Keep publication available independently of a Tendriller upgrade.
   The reader URL must support the log RPC routes without cookies. Restrict
   administrative writes to authorized identities. Back up the log and verify
   recovery before relying on it.
2. Enroll at least three maintainer device public keys, two builder public keys
   and one staging reviewer public key. Add the separate approval service's
   public key as `mergeServer` and the distinct [offline recovery](PROTECTED_MERGES.md)
   public key as `mergeRecovery`. Collect only public keys in a roster
   with arrays named `maintainers`, `builders` and `reviewers`. Verify each key
   with its owner on a separate authenticated path. The current policy uses a
   strict majority of maintainers, at least two matching builders and all
   designated staging reviewers. A maintainer can also be the creator.
   Assign the builders to independent build environments. Keys generated
   by one CI job do not establish separation of control.
3. On the creator device, call `bootstrapAuthority(host, creator, policy, store)`
   from `scripts/release-authority.mjs` once. Use a
   durable device store. The creator must be a maintainer. Record the genesis,
   roster, log ID and RPC URL. If interrupted, inspect the partially initialized
   log before making a second root. Each signer opens its own
   `LogApplicationSession` with that genesis and its own identity and store,
   then constructs `new ReleaseChannelClient(session)` from `@chronolog/pack`.
   No signing seed belongs in repository variables, the host or the collector.
4. Verify the genesis signer set and threshold independently on every signer.
   Protect changes to the deployment workflow and pins. Set
   `TENDRIL_RELEASE_CHANNEL_LOG_ID` and `TENDRIL_RELEASE_CHANNEL_URL` in the
   staging and production environments. Use the same ID for each log across environments and an HTTPS URL
   ending in `/_tendril/log`. The workflow chooses the view by environment
   and checks the sealed manifest before the first deployment write. Distribute
   the pin independently to clients as described in [the CLI guide](tools/CLI.md).
   The deploy script derives the Worker's `OFFICIAL_RELEASE_CHANNEL_*` settings
   from the same pin and environment. The steward uses the channel when set.
   Never acquire the initial pin from the same untrusted download it will verify.

## Maintainer console

Run the console from a trusted checkout on each maintainer device. Keep its
mode-0600 device JSON outside the checkout, build runner and synced folders.
It contains the independently pinned `logId`, HTTPS `logUrl`, complete
`genesis`, public roster under `policy`, private SQLite file path `store`,
and that device's own `signingSeed` and `wrapSeed` (32 and 64 bytes respectively as lowercase
hex). Never send this file to another signer. Keep the offline recovery key
separate. Use an independently verified copy of the exact manifest.

```sh
release() { node scripts/release-console.mjs ~/.release/device.json dist/manifest.json "$@"; }
release status staging
release stage staging
# On each enrolled builder, independently build and seal the same commit.
# Use the builder's own checkout and device file for this command.
release attest staging
# Back on a maintainer device
release status staging
release prepare staging staging.json
# On each maintainer's device, use the same draft and a different vote file.
release sign staging staging.json alice.json
release publish staging staging.json alice.json bob.json
# After testing staging and recording the review, each maintainer votes.
release approve production
release status production
release prepare production production.json
release sign production production.json alice-prod.json
release publish production production.json alice-prod.json bob-prod.json
```

Status shows the exact source commit, candidate ID, hashes, matching builder
counts per artifact, staging reviews and promotion votes. Promotion votes
and signatures on a channel export are separate. Review each terminal prompt.
Drafts expire after five minutes. Use fresh filenames for a retry. Publishing
checks the result through the deployment reader. If that check fails after
submission, verify the live channel before issuing another publication.
The console does not build, review staging on your behalf or deploy a host.

The unattended builder command verifies the local sealed deployment, its
source tree, artifacts and staged hashes before recording any claims. Run
it only on outputs produced by that builder. Downloading and restoring
someone else’s archive cannot establish independent reproduction.

### Open Releases from Team Home

Add `teamSlug` (for example `tendriller`) and `teamHomeOrigin` (the exact
HTTPS origin of the team page, without a path or trailing slash) to the
private device file. Optionally add `targets.staging` and `targets.production`
as HTTPS origins. The dashboard compares each host's reported commit with
the candidate. Check the actual deployment and staging tests separately.

Run `release serve` on that device. In Team Home open Releases and connect.
Check the new window is at `http://127.0.0.1:8792` before entering the code
printed by the terminal. Keep the code in the local window. Only a public
status report goes back to Home. Review the commit, hashes, builder counts
and outstanding votes in the local window before acting. Enrolled reviewers
can record a staging verdict there. Exchange only public drafts and detached
votes between devices. Stop the console when finished.


### Recover the release log's source repository

Pause publication. On another enrolled maintainer device keep the current
pinned policy and put only the desired `mergeServer` and fresh `mergeRecovery`
public keys in `replacements.json`. Use the offline review and signing steps
in [Protected merges](PROTECTED_MERGES.md#recover-a-device-or-approval-service)
between these two commands.

```sh
node scripts/release-console.mjs ~/.release/device.json replacements.json request source recovery.json
node scripts/release-console.mjs ~/.release/device.json replacements.json recover source signature.txt
```

After finality independently verify the replacement device, service and
offline key. Update both public pins on each signing device. The old policy
will block publication. Discard old drafts. This rotates source control only.
A compromised maintainer still requires quorum recovery as described below.

## Approve one source commit

1. Push the exact commit to a proposal branch of the release log's `source`
   topic and approve its merge into `main` using [protected merges](PROTECTED_MERGES.md).
   The setup seals both source and release bindings. Every signer checks the pinned server,
   the enrolling maintainer and the current main commit before signing. The service
   workflow produces a `channel-candidate` review artifact. Recompute it with
   `node scripts/release-channel.mjs plan dist/manifest.json`. This step only
   prepares entries. A generated manifest contains the commit it describes,
   so committing that generated file back into the same commit is circular.
2. Stage `releaseEntries(bytes)` with `client.stage('channel/staging', entries)`,
   where `bytes` is the exact manifest file. Read `candidateId` with
   `client.candidateStatus(commitSha)`. Each builder independently reproduces
   the artifacts, hashes its own bytes and calls `client.recordBuild` with
   `commitSha`, `candidateId`, `key` and `artifactHash` for every entry.
   Copying manifest hashes is only appropriate in a fixture.
3. Each maintainer uses a locally reviewed object containing `policy`, `logId`,
   `candidateId` and `bytes`. Call `prepareCut(client, review, 'staging', Date.now())`.
   Send that same draft to the other maintainers. Each calls
   `signReviewedCut(client, review, draft, signer)` locally. Exchange the detached
   signatures, retaining the exact signature bytes. The publisher calls
   `publishReviewedCut(host, client, review, draft, signatures, publisher)`.
   A signer reconstructs the complete ordered view locally. Mixed candidates,
   unexpected entries, changed policies, altered drafts and stale signing times
   stop signing. Collect a new draft after five minutes.
4. Verify with `node scripts/release-channel.mjs staging`. Resume the staging
   deployment of those exact bytes. After the staging checks, each reviewer
   records `client.recordAudit({ commitSha, candidateId, verdict, traceRef })`
   against the actual result. A failed review blocks promotion. Each approving
   maintainer submits `client.approve({ commitSha, candidateId })`.
5. Repeat the detached signing procedure with `production`, verify with
   `node scripts/release-channel.mjs production`, then resume the production
   job for the same graph. Preserve the verified source, cut time and view
   root with the deployment record. A changed candidate needs fresh evidence.

## Operational limits and recovery

To replace a maintainer, first recover source control if the departing
maintainer owns protected main. In the local Releases window admit the
verified replacement public key as an administrator. Prepare the replacement
draft and have the outgoing quorum independently review and endorse that
same draft. Collect the votes, apply the rotation and distribute the new
public policy. Each signer checks the chain from the pinned genesis. Keep
the device store and its rotation journal together across restarts.

Roster size and threshold stay fixed. Repeat staging, build evidence and
approvals after a rotation. Rotation changes release signing rights only.
Review log membership and finality keys separately, including removal of
the former administrator. Losing the outgoing quorum blocks rotation.
A fresh deployment reader checks each job. Cross-run rollback detection
still requires durable verified cuts. Keep deployment ancestry checks enabled.

## Extending protected merges to other operations

[Protected merges](PROTECTED_MERGES.md) support a single owner and an independent
approval service. The distribution bootstrap still requires three maintainer
keys for quorum publishing. The wider action policy below remains a design. The existing [passkey unlock](PASSKEY_UNLOCK.md)
derives page keys and grants no per-action release approval.

Team Home presents the project, proposed change, evidence and decision
history. Keep the public release authority in its own log so consumers can
verify it without access to Home. An owner can opt a Tendril into the same
policy for specific actions such as publishing a branch, adding an administrator
or changing the policy. Ordinary edits continue offline.

1. An enrolled owner device reviews and signs a canonical action including
   the log ID, operation, target, payload digest, policy revision, expected
   predecessor and unique request ID. For deployment include the environment,
   source commit and exact manifest digest. Use a trusted confirmation surface
   independent of the server being upgraded.
2. Tendriller requests fresh WebAuthn user verification for that specific
   request. Bind the challenge to the signed action and a fresh server nonce.
   Check the enrolled credential, origin, relying party, challenge, signature
   and user verification. Account sign-in or keyring unlock alone is insufficient.
3. A separately managed approval service signs a receipt for that same action
   after successful verification. Its key is pinned in the log policy. It
   needs no access to private page keys. Use opaque commitments for private
   payloads and keep raw authentication data out of public release records.
4. Chronolog verifies both signatures, current authority, predecessor and
   request uniqueness before applying the action. Consume approval atomically
   in the ordered authority domain. Bound validity using a verified settlement
   reference so replay never consults a local clock. Apply the same rule to
   peer, agent and direct submissions and to policy changes.

The approval service attests that user verification occurred. Replicas trust
that assertion. Two signatures alone do not prove two authentication factors.
A service compromise must leave the independent owner signature mandatory.
Require an explicitly enrolled recovery path with a tested offline backup
before enabling this policy. Ordinary account recovery must never reset release
authority. If the approval service goes offline, protected operations wait.

Test rejection for missing proofs, changed targets, repeated approvals,
revoked keys, stale policies and single-party policy edits. Exercise recovery,
server outage, cold replay and checkpoint reopen before enabling production.
