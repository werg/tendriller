# Upstream templates, agent-free fast-forward upgrades, and cross-log awareness

Status: implemented (`session/upstream.ts`, `server/src/upstream-hints.ts`,
`docs/tutorial/shared/helpers/upstream-upgrade.ts`). Multi-page source composition and three-way
merges use `tendril source upstreams` (`contract/source-upstreams.ts`); this records the
release-tracking and cross-log wake-up design.

## Idea

Every template is itself a Tendril. Official templates are public (`--access read`) pages whose
source is `chronolog/source` and whose releases are built and signed by the Tendriller team, with
GitHub as a SHA mirror. Team and personal pages fork from an upstream (official template, org
template, page) and record it in their `tendril.json`.

1. A page that has not diverged upgrades in place in the browser, with no agent and no bundler, by
   reusing the files an independently pinned upstream release names.
2. A diverged fork (local commits exist) hands off to an agent or the CLI for a three-way merge
   (`tendril source upstreams <slug> update`), published to a preview branch (`P~upgrade-upstream/`) so the
   human inspects the merged UI over live state before landing it on `main`.
3. How a page learns that another log moved is untrusted transport. What it then believes comes
   only from verification.

## On-log upstream tracking

A page that takes an upstream's source lists it in its `tendril.json` (`"upstream": [ … ]`,
`contract/source-layers.ts`). `inspectUpstream` asks the page's owner whether a listed upstream has a newer
version and never offers a fast-forward for one: the page builds its own files over it.

A page that takes an upstream's releases, built and signed, names it in its published configuration
(`params.upstream`): `url`, `logId` (the upstream log's id, obtained independently), `branch`, `baseCommitSha`,
`baseReleaseRev`, `baseTreeRoot`, `policy` and optional pins (`manifestHash`, `releaseChannel`). An older
`tendril.json` holds the same object in `upstream` (`templateUpstream`); its first source update lists the template.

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

A Home takes its release log's id from its service when it is made. While a Home has no pin,
nothing is offered automatically (`artifact_pin_required`).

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

A diverged fork uses `tendril source upstreams <slug> update` (`contract/source-upstreams.ts`) for three-way
source merges, whether it lists its upstreams or still holds a copy of one template.

## Cross-log awareness

A watcher (`session/upstream.ts`) runs in one of three modes. `hint-driven` lets a host hint wake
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
