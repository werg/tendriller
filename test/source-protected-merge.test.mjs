// End-to-end verification of Tendriller's unified protected-merge source flow (`setApproval` +
// Chronolog approval window):
//   1. `repo.protectMain({ origin })` sets a Chronolog `setApproval` rule guarding `topic:source`.
//   2. Direct pushes to `main` are refused (`source:approval_required`), while proposal branches stay writable.
//   3. `repo.mergeReview('review')` returns `{ base, baseRevision, head, treeHash }`.
//   4. `testApprovalWindow({ origin, object: what => repo.approvalObject(what, review) })` runs
//      Chronolog's real `readMerge` parser over commits, raw Git trees, and blobs served by
//      `repo.approvalObject`, verifying every SHA-1 and diffing changed files before signing.
//   5. `repo.mergeMain(review, { approved })` advances `main`, and replaying or using a stale
//      `baseRevision` is rejected (`source:review_changed`).
//   6. `repo.unprotectMain({ approved })` removes the rule only with passkey approval.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LogApplicationSession,
  LogService,
  MemoryBytesStore,
  createBuiltinRuntime,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { testApprovalWindow } from '@chronolog/peer-session/testing';
import { createSourceRepo, gitObjectSha } from '../contract/source.mjs';
import { sourceExtensions } from '../session/log-source.mjs';

test('protected source merges use Chronolog setApproval + approval window with verified Git objects', { timeout: 60_000 }, async t => {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const origin = 'https://home.example.test';
  const setupWin = testApprovalWindow({ origin, passkey: 1 });
  const passkeyKey = await setupWin.key(owner.id);
  const genesis = await createLog(host, {
    creator: owner,
    signers: { proofs: { [passkeyKey.id]: 'passkey' } },
    domains: [{ domain: 'app', isDefaultDomain: true, topics: ['source'] }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    builtins: createBuiltinRuntime(),
    syncIntervalMs: 0,
  });
  t.after(() => app.close().catch(() => {}));
  await app.sync();

  const srcExt = sourceExtensions(app);
  const session = /** @type {import('../contract/source-types.mjs').SourceSession} */ ({
    publicKeyHex: app.publicKeyHex,
    content: app.content,
    query: (topic, input) => app.query(topic, input),
    submit: params => app.submit(params),
    approval: () => app.approval(),
    setApproval: (rule, options) => app.setApproval(rule, options),
    approvalObject: what => app.approvalObject(what),
    extensions: {
      call: async (name, args = []) => {
        const fn = /** @type {Record<string, (...a: unknown[]) => unknown>} */ (srcExt.methods)[name];
        if (!fn) throw new Error(`unexpected owner call: ${name}`);
        return fn(...args);
      },
    },
  });

  const repo = createSourceRepo(session);
  await repo.init();
  assert.equal((await repo.approval()).guarded, false);

  // Seed initial commit on main before enabling protection
  const baseCommit = await repo.commit({
    ref: 'refs/heads/main',
    files: { 'README.md': 'hello v1\n', 'src/index.mjs': 'export const v = 1;\n' },
    message: 'Initial commit',
  });
  assert.ok(baseCommit.commitSha);

  // Protect main via Chronolog setApproval
  const rule = await repo.protectMain({ origin });
  assert.deepEqual(rule, { origin, on: ['topic:source'] });
  assert.equal((await repo.approval()).guarded, true);
  assert.equal((await repo.repositoryInfo()).guarded, true);

  // Direct commit to main without approval is rejected
  await assert.rejects(
    repo.commit({
      ref: 'refs/heads/main',
      patch: { 'src/index.mjs': 'export const v = 999;\n' },
      message: 'Unapproved direct push',
    }),
    /source:approval_required/u,
  );

  // Proposal branch stays writable by normal writers
  const proposal = await repo.commit({
    ref: 'refs/heads/review',
    expectedOldSha: null,
    files: { 'README.md': 'hello v2\n', 'src/index.mjs': 'export const v = 2;\n', 'src/new.mjs': 'export const added = true;\n' },
    message: 'Upgrade to v2',
  });
  // Branch review-ff off main, then commit v2 on top of it
  await repo.push({ ref: 'refs/heads/review-ff', newSha: baseCommit.commitSha, expectedOldSha: null });
  const ffProposal = await repo.commit({
    ref: 'refs/heads/review-ff',
    patch: { 'README.md': 'hello v2\n', 'src/index.mjs': 'export const v = 2;\n', 'src/new.mjs': 'export const added = true;\n' },
    message: 'Fast-forward upgrade to v2',
  });
  assert.ok(proposal.commitSha && ffProposal.commitSha);

  // Non-fast-forward branch is refused at mergeReview
  await assert.rejects(repo.mergeReview('review'), { code: 'source_review_not_fast_forward' });

  // Fast-forward review succeeds and exposes exact Git objects for the approval window
  const review = await repo.mergeReview('review-ff');
  assert.equal(review.topic, 'source');
  assert.equal(review.ref, 'refs/heads/main');
  assert.equal(review.base, baseCommit.commitSha);
  assert.ok(review.baseRevision);
  assert.equal(review.head, ffProposal.commitSha);

  const headBytes = await repo.approvalObject({ git: 'commit', sha: review.head }, review);
  assert.ok(headBytes);
  assert.equal(gitObjectSha('commit', headBytes), review.head);

  // Run Chronolog's real approval window (`readMerge`) over repo.approvalObject!
  const win = testApprovalWindow({
    origin,
    passkey: 1,
    object: what => repo.approvalObject(what, review),
  });
  const merged = await repo.mergeMain(review, { approved: win.approver });
  assert.equal(merged.outcome, 'updated');
  assert.equal(await repo.resolve('main'), review.head);

  // Verify the approval window actually inspected and showed the changed files!
  assert.equal(win.shown.length, 1);
  const shownWrite = win.shown[0].writes[0];
  assert.equal(shownWrite.title, 'Merge into main?');
  const shownNames = (shownWrite.changes ?? []).map(c => `${c.how}:${c.name}`).sort();
  assert.deepEqual(shownNames, ['added:src/new.mjs', 'changed:README.md', 'changed:src/index.mjs']);

  // Reusing the stale review (old baseRevision) fails with source:review_changed
  const staleWin = testApprovalWindow({
    origin,
    passkey: 1,
    object: what => repo.approvalObject(what, review),
  });
  await assert.rejects(repo.mergeMain(review, { approved: staleWin.approver }), /source:review_changed/u);

  // Removing protection requires passkey approval
  await assert.rejects(repo.unprotectMain(), { code: 'APPROVAL_REQUIRED' });
  const unprotectWin = testApprovalWindow({
    origin,
    passkey: 1,
    object: what => repo.approvalObject(what),
  });
  assert.equal(await repo.unprotectMain({ approved: unprotectWin.approver }), null);
  assert.equal((await repo.approval()).guarded, false);
});
