# Push a branch and approve it in Home

A page can host several Git repositories in one Chronolog log. Each is a
source topic with independent refs and approval policy. Repositories in the
same domain share that domain's visibility and membership. Use separate
logs for private Home data and public releases.

## Set up a repository

On the machine with the registered workspace, replace `my-home` with its slug.

```sh
tendril source init my-home --repo repo.admin
tendril source status my-home --repo repo.admin
git remote add review tendril://my-home/repo.admin
```

Omit the suffix to address the page's original `source` topic. Additional
repositories use `repo.NAME` where NAME begins with a lowercase letter and
contains up to 48 lowercase letters, digits or hyphens. An administrator
can bind a new repository in the default domain. A page may instead declare
the topic in a specific domain when creating the log.

## Enroll an approval service

Run this separate Node 24 service on a trusted host. Keep its private
configuration outside the checkout, page bundle, agent workspace and CI.
Choose a dedicated HTTPS origin and forward it to the loopback listener,
preserving the Host header. Use a localhost origin only for local testing.
Restrict access to the service and rate-limit requests at the proxy.

```sh
node server/approval-service.mjs ~/.tendril-approval.json --init
node server/approval-service.mjs ~/.tendril-approval.json --public-key
```

Keep the generated seed private. Verify the public key independently before
pinning it. Edit the mode-0600 configuration to set `origin` (approval site),
`pageOrigin` (the exact page origin), `logId` (shown in Home → Repositories)
and `topics` (e.g. `["repo.admin"]`). Use origins without trailing slashes.
The listener uses port 8791 unless the configuration specifies `port`.

```sh
node server/approval-service.mjs ~/.tendril-approval.json
```

Open the approval origin directly. Create a passkey on your device. Verify the
server key and copy the returned public `credential` object into the private
configuration under `credential`. Restart the service. Until that operator step,
the service can issue registration options only. It never trusts a credential
just because someone registered it. Each instance serves one log and one
credential. A service operator can replace the credential. Treat that access
as control of the server factor.

In Home → Repositories choose the repository and paste the verified server
public key. Enabling dual control pins the current device as the merging
author. Protect the repository before giving agents access. Use **Seal
repository program** to prevent administrators replacing the reducer. This
permanently blocks updates to that binding. Without the seal, administrators
can replace it. Back up the independent service and owner device first.
There is no in-place owner or server-key recovery workflow yet. Loss of
either key can leave main frozen. Use a disposable repository for trials.

## Daily workflow

```sh
git push review HEAD:refs/heads/review
tendril source refs my-home --repo repo.admin
```

Select the branch in Home → Repositories, enter the trusted approval origin,
and review the paths and hashes. Inspect the full Git diff before confirming.
Check the independent window's origin, log, repository, source commit and
current target. Confirm with the passkey. The owner device submits the signed
merge. A changed head, expired approval or divergent branch requires another
review. Integrate changes from main on the proposal branch first. The UI
reports local acceptance. Wait for finality before publishing a dependent build.

The popup receives branch names, public commitments, revision identifiers
and hashes of the author and server keys. It does not need file contents or
page keys. The service verifies user presence and verification, challenge,
origin, relying party and pinned credential. Each challenge expires in two
minutes and is consumed on the first attempt. The reducer verifies the
ML-DSA-65 receipt, the author's existing rights, the exact refs and a five
minute effective-time window. This is a service attestation. Replicas trust
the service for the passkey check.

## Other clients and release logs

`createSourceRepo(session, { topic })` exposes `repositories()`, `repositoryInfo()`,
`protectMain({ mode, server })`, `sealProgram(server)`, `mainApproval()`,
`mergeReview(branch)` and `mergeMain(review, receipt)`. Mode `dual` requires
the enrolling device. Mode `server` allows any authorized writer with the
service receipt. Ordinary repositories use their existing permissions.

Home's panel manages repositories in the connected page log. A different
release log needs its own connected client with the enrolling identity.
Its `source` topic contains Git objects. The sibling `builders`, `packages`
and `releases` topics record the evidence and channel state. A source
approval does not deploy binaries or publish a page. Follow
[release administration](RELEASE_ADMINISTRATION.md) to review those artifacts.
