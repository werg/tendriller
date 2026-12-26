import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { testApprovalWindow, testPasskey } from '@chronolog/peer-session/testing';
import { createSourceRepo } from '../../../contract/source.ts';
import { sourceExtensions } from '../../../session/log-source.ts';
import { LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';

test('Chronolog 0.4.1 passkey approval guards main merges by verified Git objects and rejects unapproved or stale writes', async t => {
  const origin = 'https://home.example';
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const passkey = createLogIdentity({ signingSeed: await testPasskey(1).derive(['approve', owner.id]) });
  const genesis = await createLog(host, {
    creator: owner,
    signers: { proofs: { [passkey.id]: 'passkey' } },
    domains: [{ domain: 'app', isDefaultDomain: true, topics: ['source'] }],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => app.close());
  await app.sync();
  const { methods } = sourceExtensions(app);
  const repo = createSourceRepo({
    identity: { publicKey: owner.publicKeyHex },
    content: app.content,
    query: app.query.bind(app),
    submit: app.submit.bind(app),
    extensions: {
      call: async (name: string, args: unknown[]) => {
        if (!Object.hasOwn(methods, name)) throw Error(`unknown source method: ${name}`);
        const fn = (methods as unknown as Record<string, (...a: unknown[]) => unknown>)[name];
        return fn(...args);
      },
    },
  }, { topic: 'source' });

  await repo.init();
  const proposed = await repo.commit({ ref: 'review', files: { 'README.md': 'Proposed text' }, message: 'Propose' });
  const head = proposed.sha;
  assert.equal(await repo.resolve('main'), null);

  await app.setApproval({ origin, on: ['topic:source'] });

  // Unapproved merge into main is refused by chronolog/source
  const unapproved = await (await app.submit({
    updates: [{ topic: 'source', command: 'push', input: { action: 'push', ref: 'refs/heads/main', newSha: head, expectedOldSha: null, expectedRevision: null, cas: true } }],
  })).materialized();
  assert.equal(unapproved.outcome, 'rejected');
  assert.match(String(unapproved.rejectionCode ?? ''), /source:approval_required/u);
  assert.equal(await repo.resolve('main'), null);

  // Collect verified Git objects for the approval window to inspect
  assert.ok(head);
  const gitObjects = new Map<string, Uint8Array>();
  await repo.exportGit({
    tips: [head],
    write: async (_type: string, sha: string, raw: Uint8Array) => { if (sha) gitObjects.set(sha, raw); },
  });
  const object = async (what: { git: string; sha: string } | Parameters<typeof app.approvalObject>[0]) =>
    ('git' in what ? gitObjects.get(what.sha) ?? null : app.approvalObject(what));

  // Wrong asking origin is refused
  const wrongOrigin = testApprovalWindow({ origin: 'https://other.example', object, passkey: 1 });
  const badOrigin = await (await app.submit({
    updates: [{ topic: 'source', command: 'push', input: { action: 'push', ref: 'refs/heads/main', newSha: head, expectedOldSha: null, expectedRevision: null, cas: true } }],
    approved: wrongOrigin.approver,
  })).materialized();
  assert.equal(badOrigin.outcome, 'rejected');
  assert.match(String(badOrigin.rejectionCode ?? ''), /source:approval_required/u);
  assert.equal(await repo.resolve('main'), null);

  // Separate approval window inspects the verified Git commit/tree/blob and signs the merge
  const win = testApprovalWindow({ origin, object, passkey: 1 });
  const accepted = await (await app.submit({
    updates: [{ topic: 'source', command: 'push', input: { action: 'push', ref: 'refs/heads/main', newSha: head, expectedOldSha: null, expectedRevision: null, cas: true } }],
    approved: win.approver,
  })).materialized();
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(await repo.resolve('main'), head);
  assert.equal(win.shown.at(-1)?.yes, 'Merge into main');
  const readme = win.shown.at(-1)?.writes?.[0]?.changes?.find(c => c.name === 'README.md');
  assert.ok(readme);
  const opened = await readme.open();
  assert.ok(opened.after);
  assert.equal(new TextDecoder().decode(opened.after), 'Proposed text');

  // Replaying with stale expectedRevision (null instead of current tip op_id) is refused
  const second = await repo.commit({ ref: 'review', files: { 'README.md': 'Updated text' }, message: 'Follow-up' });
  assert.ok(second.sha);
  await repo.exportGit({
    tips: [second.sha],
    write: async (_type: string, sha: string, raw: Uint8Array) => { if (sha) gitObjects.set(sha, raw); },
  });
  const stale = await (await app.submit({
    updates: [{ topic: 'source', command: 'push', input: { action: 'push', ref: 'refs/heads/main', newSha: second.sha, expectedOldSha: head, expectedRevision: '0'.repeat(64), cas: true } }],
    approved: win.approver,
  })).materialized();
  assert.equal(stale.outcome, 'rejected');
  assert.match(String(stale.rejectionCode ?? ''), /source:review_changed/u);
  assert.equal(await repo.resolve('main'), head);
});

test('Team Home enables, pauses and rotates hosted releases using only the team endpoint', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const source = stripTypeScriptTypes(await readFile(new URL('../../../docs/tutorial/templates/home/release-report.ts', import.meta.url), 'utf8'));
  const actions: string[] = [];
  let state: { base?: string; pins?: Record<string, unknown>; enabled: boolean; revision?: number } = { enabled: false };
  await page.route('https://home.example/**', async route => {
    const req = route.request();
    if (req.url() === 'https://home.example/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    assert.equal(req.url(), 'https://home.example/_tendril/team/releases');
    if (req.method() === 'POST') {
      const { action, revision } = req.postDataJSON() as { action: string; revision?: number };
      assert.equal(revision, state.revision);
      actions.push(action);
      state = { base: 'https://tendriller.dev/team/releases/aaaaaaaaaaaa', pins: {}, enabled: action === 'enable', revision: (revision || 0) + 1 };
    }
    await route.fulfill({ json: state });
  });
  page.on('dialog', d => d.accept());
  await page.goto('https://home.example/');
  await page.addScriptTag({ type: 'module', content: source + "\nmountTeamReleases(document.querySelector('main'),'team','/_tendril/team/releases');" });
  await page.getByText('Enable automated releases', { exact: true }).click();
  await page.getByText('Pause releases', { exact: true }).click();
  await page.getByText('Releases paused', { exact: true }).waitFor();
  await page.locator('summary').click();
  await page.getByText('Rotate signing keys', { exact: true }).click();
  await page.locator('details:not([open])').waitFor({ state: 'attached' });
  assert.deepEqual(actions, ['enable', 'pause', 'rotate']);
});
