# Upstream templates, agent-free fast-forward upgrades, and cross-log awareness

Status: implemented (`session/upstream.mjs`, `tools/cli/lib/upstream-merge.mjs`,
`server/src/upstream-hints.ts`, `docs/tutorial/shared/helpers/upstream-upgrade.mjs`). The maintained
guide is the contrib cookbook `upstream-templates-and-cross-log-updates`; this records the design.

## Idea

Every template is itself a Tendril. Official templates are public (`--access read`) pages whose
source is `chronolog/source` and whose releases are built and signed by the Tendriller team, with
GitHub as a SHA mirror. Team and personal pages fork from an upstream (official template, org
template, page) and record it in their `tendril.json`.

1. A page that has not diverged upgrades in place in the browser, with no agent and no bundler, by
   reusing the files an independently pinned upstream release names.
2. A diverged fork (local commits exist) hands off to an agent or the CLI for a real three-way Git
   merge, published to a preview branch (`P~upgrade-upstream/`) so the human inspects the merged UI
   over live state before landing it on `main`.
3. How a page learns that another log moved is untrusted transport. What it then believes comes
   only from verification.

## On-log upstream tracking

A page records an `upstream` object in its `tendril.json` (read with `repo.upstream()`, set with
`tendril source upstream <slug> --set URL`): `url`,
`logId` (the upstream log's id, obtained independently), `branch`, `baseCommitSha`,
`baseReleaseRev`, `baseTreeRoot`, `policy` and optional pins (`manifestHash`, `releaseChannel`).

`policy` is `prompt` (show the banner and wait for a click), `manual` (check only when asked),
`auto-ff` or `auto` (apply a verified fast-forward without asking, for trusted official templates).

`inspectUpstream` classifies the page:

| Status | Meaning |
| --- | --- |
| `none` | No upstream recorded. |
| `up-to-date` | The release revision or tree already matches. |
| `fast-forward` | No local commits beyond the base: only this status offers the in-browser upgrade. |
| `diverged` | Local commits exist. Needs a merge by an agent or the CLI (`UPSTREAM_DIVERGED`). |
| `blocked` | The pin is missing (`artifact_pin_required`) or the host does not serve the signed release yet (`release_not_served`). |

An upstream is never accepted without an independent pin: the log id, the release channel
(`releaseChannel: { logId, logUrl }`) or the exact manifest hash. A manifest older than the recorded
base revision is refused (`UPSTREAM_DOWNGRADE_REFUSED`), and every manifest file names its SHA-256
(`UPSTREAM_MANIFEST_INVALID`, `UPSTREAM_FILE_HASH_MISMATCH`).

A Home takes its release log's id from its service when it is made. A Home that has none, because its
service had no release log yet, asks the service at each check (`GET /api/release-channel`). The panel then
says which log the Home will follow, and the update its owner accepts writes the id into the Home in the
same signed release. A Home that has an id never asks. While the service names none, nothing is offered.

## Agent-free fast-forward

1. Fetch the upstream's signed release and verify it against the pin.
2. A home-bundle release carries the app's files only. The page binds its programs on its own log,
   so a fast-forward replaces released files and never migrates topics. A change to a reducer is a
   reviewed migration with its own dry run.
3. Public UI: copy the verified `chronolog-tree/v1` and file blobs by content hash into the child
   page's publication, with no rebundling. Private UI: a private release cannot reuse ciphertext
   hashes (a different key group), but needs no agent: the owning browser Worker re-encrypts the
   verified plaintext build files under the child's key group (epoch keys never leave the Worker).
4. Fast-forward the `source` ref, update `upstream` (`baseCommitSha`, `baseReleaseRev`,
   `baseTreeRoot`) and publish the release. Restore private releases through the same encrypted
   publication path.

A diverged fork gets `tendril source merge-upstream <slug> [--preview-branch upgrade-upstream]
[--publish-preview] [--dry-run]` (three-way merge through `git-remote-tendril`, a reducer dry run,
a preview branch). `tendril source propagate <slug>` audits downstream pages that track a template.
Multi-hop propagation (official, org, team page) is a chain of one-hop upstream links.

## Cross-log awareness

A watcher (`session/upstream.mjs`) runs in one of three modes. `hint-driven` lets a host hint wake
an immediate verification pass, `poll` checks on an interval, and `manual` checks when asked. A
hint is only a wake-up: it names a revision or digest, and a hint for a revision already verified
wakes nothing.

| Mode | How updates are discovered | Trust in the host |
| --- | --- | --- |
| Standard page | The owner registers a public upstream watch (`POST _tendril/upstream/watch`). The host supplies hints (`GET _tendril/upstream/hints`, `_tendril/upstream/watches`) and discovery pushes. | None for truth; the host can only delay or omit a wake-up. |
| Paranoid page | The host refuses watch registration (`403 paranoid_mode_no_host_watches`), lists no watches and emits no hints. The browser Worker or `tendril agent run` polls the upstream directly. | None. |
| Private to private | A member browser or Home bridges both logs with observations, syncing the encrypted commits directly. | None. |

## Invariants

1. A forged hint (`latestRev: 999`, a spoofed `treeRoot`) cannot trigger an install: verification
   binds the pinned log or manifest, the exact branch, revision, tree and files.
2. No silent downgrade or origin swap: `inspectUpstream` rejects a response whose log id differs or
   whose revision is older than the base.
3. A paranoid page sends the host no upstream traffic.
4. The default policy shows the changelog and signer; only an explicit administrator action
   applies the upgrade.
5. Re-encryption for a private release happens inside the owning browser Worker.
