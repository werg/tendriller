# Push a branch and approve it with a passkey

A page can host several Git repositories in one Chronolog log (`source` and
optional `repo.<name>` topics). Each repository can be protected by Chronolog's
unified passkey approval rule (`app.setApproval`), verified directly by every
device with no separate approval server or service-signed receipt.

## Set up a repository

On the machine with the registered workspace, replace `my-home` with its slug:

```sh
tendril source init my-home --repo repo.admin
tendril source status my-home --repo repo.admin
git remote add review tendril://my-home/repo.admin
```

Omit `--repo` to address the page's default `source` topic. Additional
repositories use `repo.<name>` where `<name>` begins with a lowercase letter and
contains up to 48 lowercase letters, digits or hyphens.

## Protect the default branch

Open **Home → Repositories**, choose the repository, and click **Protect main
with passkey**. This writes a Chronolog `setApproval` authority rule guarding
`topic:<topic>` from Home's origin:

- Every push to the default branch (`main`), default-branch change, program
  rebind, or change/removal of the approval rule requires a passkey signature
  produced in the independent approval window (`/passkey/approve`).
- Optionally enable **two keys (`need: 2`)** to require both the passkey in the
  approval window and a confirmed signing device (or a second passkey on another
  host).
- Other branches (`refs/heads/review`, feature branches, etc.) remain writable
  by normal writers.
- Optionally **Seal repository program** to permanently freeze the `bind`
  program on that topic.

If you lose your passkey, replace it through Chronolog's signer recovery
(`changeSigners` with your recovery code or devices), then re-apply
`setApproval` to admit the replacement passkey.

## Daily merge workflow

```sh
git push review HEAD:refs/heads/review
tendril source refs my-home --repo repo.admin
```

1. In **Home → Repositories**, pick the proposal branch and click **Review
   changes** (`repo.mergeReview(branch)`).
2. Click **Approve & merge with passkey**. Home opens `/passkey/approve` via
   `openApproval` (`@chronolog/peer-session/approval`) and serves the Git
   commits, trees, and file blobs via `repo.approvalObject(what, review)`.
3. The approval window independently verifies every commit, directory, and file
   against its Git SHA-1, computes and displays the full diff, and signs the
   exact `push` command (`ref`, `newSha`, `expectedOldSha`, `expectedRevision`,
   `cas: true`) with your passkey.
4. `repo.mergeMain(review, { approved })` submits the approved entry. Because
   the entry binds `expectedRevision` (the `opId` that set the current tip), a
   stale approval from before `main` moved is rejected (`source:review_changed`).

## Programmatic API

`createSourceRepo(session, { topic })` exposes:

- `repositories()` and `repositoryInfo()` (including `approval` and `guarded`)
- `approval()` → `{ rule, guarded }`
- `protectMain({ origin, need?, approved? })` and `unprotectMain({ approved? })`
- `sealProgram()`
- `mergeReview(branch)` → `{ topic, defaultBranch, ref, from, base, baseRevision, head, treeHash }`
- `approvalObject(what, review?)` for `openApproval({ url, object })`
- `mergeMain(review, { approved?, operationId? })`

Approving a merge updates the source branch only; publishing a release is a
separate step (see [release settings](RELEASE_ADMINISTRATION.md)).
