# Release administration

## What the owner controls

The owner of a Team Home linked to the GitHub owner of the three werg
repositories can enable automated releases, pause new decisions, revoke a
release or rotate signing keys. Use the Releases panel in **Team Home**.
Personal Home, the page repository merge panel and the CLI upgrade command
cannot configure this policy.

Tendriller operates the signing keys and the recovery copy. This trusts the
server operator and the protected GitHub workflows. Each Chronolog history
uses one server signer. Independent readers can verify the signed public
records, but the signature alone cannot establish that the operator faithfully
checked GitHub. Protect changes to the workflows and server as release authority
changes. A compromised server can control recovery too.

## First installation

### Install channels outside the release jobs

Use the [agent review flow](AGENT_DELEGATION.md) on an installed service.
From a Tendriller checkout with its tools installed and GitHub environment
administration available, use the same production workspace throughout.

```sh
node scripts/install-release-channels.ts --workspace "$WORKSPACE" --team tendriller-team --check
node scripts/install-release-channels.ts --workspace "$WORKSPACE" --team tendriller-team
```

Give the returned review link to the owner. After approval, use the ID
from that request to finish setup. The owner never needs to copy log IDs
between services.

```sh
node scripts/install-release-channels.ts --workspace "$WORKSPACE" --team tendriller-team --request "$REQUEST_ID"
```

The installer verifies the active policy and all three public log IDs.
It checks every environment the logs concern before creating missing variables:
staging's logs go to Tendriller's `staging`, production's to its `production` and to
the `release` environments of Chronolog and Chronolog OS. If
interrupted, rerun with the same ID. A changed pin requires an explicit
owner decision. Keep this command outside CI. Release jobs only consume
the installed settings and cannot authorize their own installation.

### Host requirements and manual administration

1. Install a separately reviewed host build containing the team release routes
   and the matching Team Home bundle. Keep the prior build available for
   recovery. A fresh installation cannot authorize its own installation.
2. Protect main in werg/tendriller, werg/chronolog and werg/chronolog-os.
   Limit the GitHub environments below to main. Check that the release jobs
   in [the policy](https://github.com/werg/tendriller/blob/main/contract/release-plan.ts) match the workflows.
3. Sign in with the repository owner's GitHub account, open the team's Home
   and select **Enable automated releases**. Review the three public log IDs
   under **GitHub configuration and key management**. Retain a trusted copy.
4. Save the identical public JSON as the GitHub Actions environment variable
   `RELEASE_CHANNELS` in Tendriller's `production` environment and both package
   repositories' `release` environments. Staging has release logs of its own, of a
   team on `staging.tendriller.dev`, in Tendriller's `staging` environment: a
   service only follows logs it serves itself. The server verifies
   each job's short-lived GitHub identity, current protected main, workflow,
   required job results, operation, policy revision and exact manifest.
   The regular npm and host deployment permissions are still required.
5. For empty histories, first publish the OS set from its main workflow.
   Run the Chronolog release and matching Tendriller build together. The
   host must pin that exact Chronolog source and archive hashes and the
   authorized OS set. An older pinned source cannot be substituted with a
   newly built package from a different commit. Update the host pins first
   if they differ. Check the Team Home panel for **Live** after readiness.

## What changes on a release

| Project | Decision |
| --- | --- |
| Chronolog OS | Stage the canonical four-package catalog. Confirm npm and GitHub archives before approving the set. Earlier sets remain available. Upgrading a page image is a separate operation. |
| Chronolog | Stage all eleven package hashes. Wait for the matching host to pass staging acceptance. Publish the approved archives and report successful registry checks. |
| Tendriller | Bind the host manifest, Home tree, canonical platform file manifest (`shell/tendriller-platform/files`, covering `/_tendril/sdk/*`, `/_tendril/runtime/<id>/*`, `/_tendril/sw.js`, `/verify/*`, optional resources, and fixed inline scripts), Chronolog archives, OS catalog, public identities and policy revision into one plan. Verify the registry bytes before production. Report live only after deployment checks and the running build identity agree. |

The three logs expose signed staging and production views over the public
read-only endpoint at `<base>/_tendril/log`. The host also records decisions
under `channel/decision-<sequence>`. Host decisions appear in all three logs. GitHub
remains the source repository. A daily alarm renews aging views without
changing publication dates. A host-only upgrade reuses the authorized packages.

## Interrupted releases and recovery

* Rerun a failed job with the same artifacts. Jobs wait for changes to the
  release history for up to two hours. Check the counterpart workflow if a
  package or host is waiting. A superseded commit, changed bytes or a changed
  policy requires a fresh staging run. After an interrupted publication,
  existing npm archives must match byte for byte.
* Pausing stops new decisions. Revocation blocks future use of the selected
  release. Neither action removes distributed files or rolls back a running
  host. Review a replacement build and stage it with the current policy.
* Rotate signing keys in Team Home. Existing public IDs remain valid through
  signed rotation certificates. The one exception is a log that the host cannot
  make final: rotating replaces it with a new one that holds its current entries,
  so its public ID changes, and `RELEASE_CHANNELS` and every pin of it must be
  updated by hand. Policy changes require owner acceptance.
  Update both package workflow verifier commits together when changing the
  shared client. Keep the deployed verifier and the client policy in sync.
* The team authority stores an encrypted snapshot in the server's FILES
  bucket. Preserve that bucket, the Durable Object namespace, the team ID
  and the server notary key. If the authority is empty and a backup exists,
  select **Restore and pause**. Verify the public IDs and versions against
  the saved configuration and published artifacts before resuming.
  Restoration cannot overwrite an active authority. If the wrapping key
  or backup is lost, stop and establish new trusted identities explicitly.
