# Release administration

## What the current code does

The service workflow builds a candidate from the exact sealed deployment manifest.
GitHub Releases distributes the bytes. A separate Chronolog log authorizes their
use. Before either host runs migrations or uploads runtime assets, the workflow
checks the target channel. A missing pin or missing approval stops deployment.
A GitHub upload therefore does not imply a deployed release.

This is a rollout procedure. A checkout, an npm publication, a GitHub tag, or a
passing fixture does not establish a production authority. The operators must
enroll devices and publish the channel first. The disposable setup in
`scripts/test/release-authority.test.mjs` exercises
both streams and the real verification client. Never reuse test identities.

| Surface | What authorizes a change |
| --- | --- |
| Host deployment | A fresh quorum cut for the exact manifest, kit, pinned Chronolog session archive and each CLI binary |
| Online binary or workspace upgrade | A locally pinned channel, the signed entry and the downloaded digest. The kit also checks its composition and source commit. |
| First install or explicit local kit | The operator selects a trusted bootstrap artifact. Provision an independently verified pin before online upgrades. |
| Chronolog npm packages | The Chronolog repository's npm publishing workflow. A package version alone cannot authorize a host deployment. |
| Page UI | A publish operation on that page log. Its encrypted branches retain their own membership rules. |
| Reducers | A rule authorized by the page owner and a running follower for the applicable package keys, or explicit local administration. |

This first channel covers distribution artifacts only. It does not publish
`std/*`, `pkg/*`, or application templates. Do not promise automatic page updates
until those entries, compatible migrations and a follower are running. A
workspace pin alone never changes a page log.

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
   staging and production environments. Use the same ID and an HTTPS URL
   ending in `/_tendril/log`. The workflow chooses the view by environment
   and checks the sealed manifest before the first deployment write. Distribute
   the pin independently to clients as described in [the CLI guide](tools/CLI.md).
   Keep the Worker's `OFFICIAL_RELEASE_CHANNEL_*` settings separate. Those
   settings select a feed for Home templates and advisories, including a
   required `template/home` tree and manifest hash. A distribution-only
   channel cannot serve that feed.
   Never acquire the initial pin from the same untrusted download it will verify.

## Maintainer console

Run the console from a trusted checkout on each maintainer device. Keep its
mode-0600 device JSON outside the checkout, build runner and synced folders.
It contains the independently pinned `logId`, HTTPS `logUrl`, complete
`genesis`, public roster under `policy`, private SQLite file path `store`,
and that device's own `signingSeed` and `wrapSeed` (32 bytes each as lowercase
hex). Never send this file to another signer. Keep the offline recovery key
separate. Use an independently verified copy of the exact manifest.

```sh
release() { node scripts/release-console.mjs ~/.release/device.json dist/manifest.json "$@"; }
release status staging
release stage staging
# Wait for independent builders to record their own results.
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
Builder and reviewer actions still use the APIs below.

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
   The setup seals the source binding. Every signer checks the pinned server,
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

The operator console currently administers service operations. It does not
enroll release signers. Organization Home can provide the approval UI once
its device enrollment is bound to the reviewed roster. Keep billing, system
administration and release signatures separate. Environment review adds a
deployment check and cannot substitute for the log quorum.

The signer library is for the initial authority sequence. Treat any roster
change or lost key as a stop condition until a reviewed quorum rotation,
recovery drill and client continuity check have completed. A log administrator
can change the reducer configuration today. The signer checks the local
roster and refuses drift. Requiring quorum for policy edits in the reducer
itself and supporting a reviewed rotation chain in this publisher remain
necessary before unattended administration. The deployment check uses a fresh
reader per job. Persist a monotonic verified cut across runners before relying
on it for cross-run rollback detection. Keep the existing deployment ancestry
and manifest checks enabled.

## Extending protected merges to other operations

[Protected merges](PROTECTED_MERGES.md) support a single owner and an independent
approval service. The distribution bootstrap still requires three maintainer
keys for quorum publishing. The wider action policy below remains a design. The existing [passkey unlock](PASSKEY_UNLOCK.md)
derives page keys and grants no per-action release approval.

Personal Home presents the project, proposed change, evidence and decision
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
