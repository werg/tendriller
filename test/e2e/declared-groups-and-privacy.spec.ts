// End-to-end integration tests for privacy & cryptography user experiences:
// 1. Declared key groups (`agents: false`) on the shipped Knowledge template:
//    - Owner initializes & writes shared memories (`memory`, "Everyone on this page")
//      and owner-only personal memories (`personal`, "Only you", agents excluded).
//    - Collaborator (`other@example.test`) sees shared memories & searches via FTS5,
//      never holds the `personal` key ("Not shared with you", zero plaintext leak).
//    - Agent program never holds the `personal` group key either.
// 2. Private / encrypted publication (`--publication encrypted`):
//    - Raw public HTTP HTML/JS reveals ZERO app-specific UI strings/title.
//    - Admitted owner browser decrypts the private release in RAM (Worker + SW),
//      renders the full bespoke UI, writes encrypted notes, and persists across reload.
import { test as base, expect } from '@playwright/test';
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createAgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_PORT } from '../../scripts/e2e-network.mjs';
import { localCertificatePin } from '../../scripts/first-app-fixture.mjs';
import {
  claim,
  localPageUrl,
  OTHER_OWNER,
  OTHER_TOKEN,
  OWNER,
  OWNER_TOKEN,
  SERVICE,
  signInFixture,
  joinWithInvite,
} from './local-helpers';

// Service-worker script fetches need browser-level trust, beyond a context's
// ignoreHTTPSErrors. Trust only this fixture's current loopback certificate.
const test = base.extend({
  launchOptions: [async ({ launchOptions }, use) => {
    const certificatePin = await localCertificatePin(LOCAL_WORKER_PORT);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), `--ignore-certificate-errors-spki-list=${certificatePin}`] });
  }, { scope: 'worker' }],
});

test('knowledge template declared key groups (agents: false): owner personal memories stay hidden from collaborator and agent while shared memories converge', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-declared-groups-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const collabCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    const handle = `kb-${Date.now().toString(36).slice(-6)}`;
    await cp(resolve('test/fixtures/templates/knowledge'), join(ws.app, 'templates/knowledge'), { recursive: true });
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const created = await ws.tendril('page', 'new', 'kb', '--template', 'knowledge', '--handle', 'kb-steward',
      '--param', 'title=Team Knowledge Vault', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    expect(pageId).toMatch(/^[a-z0-9]{12}$/);
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    await ws.tendril('page', 'publish', 'kb');

    await signInFixture(ownerCtx, OWNER_TOKEN);
    await claim(ownerCtx, { page_url: pageUrl });

    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'knowledge page can author', 90_000);

    // Owner opens Knowledge page -> initializes shared memory AND materializes `personal` (`agents: false`) group.
    const ownerPage = await ownerCtx.newPage();
    await ownerPage.goto(pageUrl);
    await expect(ownerPage.locator('#scope-visibility')).toContainText('Everyone on this page', { timeout: 90_000 });
    await expect(ownerPage.locator('#new-memory')).toBeEnabled({ timeout: 30_000 });

    // Add a shared memory (auto-initializes shared FTS5 + vector tables on first save).
    await ownerPage.locator('#new-memory').click();
    await ownerPage.getByLabel('Title', { exact: true }).fill('Architecture Handbook');
    await ownerPage.getByLabel('Details', { exact: true }).fill('Shared engineering guidelines for every team member.');
    await ownerPage.getByRole('button', { name: 'Remember it', exact: true }).click();
    await expect(ownerPage.locator('#detail-text')).toContainText('Shared engineering guidelines', { timeout: 30_000 });
    await ownerPage.keyboard.press('Escape');
    await expect(ownerPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 30_000 });

    // Switch to owner-only Personal tab (`agents: false` declared key group) -> wait for owner browser to materialize it.
    await ownerPage.locator('label', { has: ownerPage.locator('input[name="kn-scope"][value="personal"]') }).click();
    await expect(ownerPage.locator('#scope-visibility')).toContainText('Only you', { timeout: 60_000 });
    await expect(ownerPage.locator('#new-memory')).toBeEnabled({ timeout: 30_000 });

    const personalSecret = 'ULTRA_PRIVATE_DIARY_ENTRY_99182';
    await ownerPage.locator('#new-memory').click();
    await ownerPage.getByLabel('Title', { exact: true }).fill('Private Reflections');
    await ownerPage.getByLabel('Details', { exact: true }).fill(personalSecret);
    await ownerPage.getByRole('button', { name: 'Remember it', exact: true }).click();
    await expect(ownerPage.locator('#detail-text')).toContainText(personalSecret, { timeout: 30_000 });
    await ownerPage.keyboard.press('Escape');
    await expect(ownerPage.locator('#results')).toContainText('Private Reflections', { timeout: 30_000 });

    // Verify the agent program NEVER holds the `personal` key group.
    await expect.poll(async () => {
      const status = await ws.tendril('--page', 'kb', 'groups', 'status');
      return status.find((group: { label: string }) => group.label === 'personal');
    }, { timeout: 30_000 }).toMatchObject({ exists: true, held: false });

    // Invite collaborator (`other@example.test`, role writer) and verify strict cryptographic isolation.
    const invite = await ws.tendril('page', 'invite', 'kb', '--email', OTHER_OWNER, '--role', 'writer');
    await signInFixture(collabCtx, OTHER_TOKEN);
    const fragment = new URL(invite.link).hash.slice(1);
    const redeemRes = await collabCtx.request.post(`${SERVICE}/api/invites/redeem`, {
      headers: { Origin: SERVICE, 'Content-Type': 'application/json' },
      data: { tendril: pageId, invite: invite.inviteId, fragment },
    });
    expect(redeemRes.status(), await redeemRes.text()).toBe(200);
    const redeemed = await redeemRes.json() as { url: string };
    const sessionRes = await collabCtx.request.get(localPageUrl({ page_url: redeemed.url }), { maxRedirects: 0 });
    expect(sessionRes.status()).toBe(303);
    const collabPageUrl = localPageUrl({ page_url: sessionRes.headers().location }) + '#' + fragment;

    const collabPage = await collabCtx.newPage();
    await collabPage.goto(collabPageUrl);
    await joinWithInvite(collabPage);
    await expect(collabPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 90_000 });

    // The automatic enrollment sheet must release the app once admission finishes.
    await expect(collabPage.locator('dialog[open] #devices')).toHaveCount(0, { timeout: 15_000 });

    // Collaborator searches shared memories via FTS5 keyword search.
    await collabPage.locator('label', { has: collabPage.locator('input[name="kn-mode"][value="keyword"]') }).click();
    await collabPage.getByLabel('Search memories', { exact: true }).fill('guidelines');
    await expect(collabPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 15_000 });

    // Collaborator switches to Personal tab -> "Not shared with you", write controls disabled, ZERO secret text!
    await collabPage.locator('label', { has: collabPage.locator('input[name="kn-scope"][value="personal"]') }).click();
    await expect(collabPage.locator('#scope-visibility')).toContainText('Not shared with you', { timeout: 30_000 });
    await expect(collabPage.locator('#results')).toContainText('Just-me memories stay on the owner’s devices', { timeout: 15_000 });
    await expect(collabPage.locator('#new-memory')).toBeDisabled();
    expect(await collabPage.locator('body').textContent()).not.toContain(personalSecret);
  } finally {
    await ownerCtx.close();
    await collabCtx.close();
    await ws.cleanup(pageIds);
  }
});

test('encrypted private publication (--publication encrypted): zero-leak public shell, multi-browser confidential #~branch switching, phone layout, reload, and post-removal key rotation', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-encrypted-pub-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const collabCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  try {
    const handle = `enc-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const secretTitle = 'Vault Notes';
    const secretBodyMarker = 'TOP_SECRET_ENCRYPTED_UI_MARKER_7741';
    const secretBranchMarker = 'CONFIDENTIAL_OPS_BRANCH_MARKER_4429';
    const created = await ws.tendril('page', 'new', 'vault', '--template', 'notes', '--handle', 'vault-steward',
      '--param', `title=${secretTitle}`, '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    // Eject and embed a bespoke UI marker in index.html that MUST stay encrypted and never appear in the public shell.
    await ws.tendril('page', 'eject', 'vault');
    const { readFile, writeFile } = await import('node:fs/promises');
    const vaultHtmlPath = join(ws.app, 'pages/vault/index.html');
    const baseHtml = await readFile(vaultHtmlPath, 'utf8');
    await writeFile(vaultHtmlPath, baseHtml.replace('<body>', `<body><p id="secret-marker">${secretBodyMarker}</p>`));

    // Start agent first (encrypted publication requires an open Chronolog session to encrypt & retain private release).
    await signInFixture(ownerCtx, OWNER_TOKEN);
    await claim(ownerCtx, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'encrypted pub page can author', 90_000);

    const published = await ws.tendril('page', 'publish', 'vault', '--publication', 'encrypted', '--timeout', '120');
    expect(published.encrypted || published.privateRelease || published.treeRoot || published.version).toBeTruthy();

    // Publish a second confidential encrypted branch (`secret-ops`) over the SAME Chronolog state.
    await writeFile(vaultHtmlPath, baseHtml.replace('<body>', `<body><p id="secret-marker">${secretBranchMarker}</p>`));
    const branchPub = await ws.tendril('source', 'publish', 'vault', '--branch', 'secret-ops', '--from-dir',
      '--publication', 'encrypted', '--message', 'Confidential ops branch', '--timeout', '120');
    expect(branchPub.encrypted || branchPub.privateRelease || branchPub.treeRoot || branchPub.version).toBeTruthy();

    // Raw HTTP GET of the served public HTML and page-log summary MUST be the generic private shell
    // and MUST NOT leak EITHER branch's UI markers or the confidential branch name `secret-ops`!
    const rawRes = await ownerCtx.request.get(pageUrl);
    expect(rawRes.status()).toBe(200);
    const rawHtml = await rawRes.text();
    expect(rawHtml).toContain('Unlocking encrypted page');
    expect(rawHtml).toContain('./shell.mjs');
    expect(rawHtml).not.toContain(secretBodyMarker);
    expect(rawHtml).not.toContain(secretBranchMarker);
    expect(rawHtml).not.toContain('secret-ops');
    expect(rawHtml).not.toContain('Save note');

    const logMetaRes = await ownerCtx.request.get(pageUrl.replace(/\/+$/, '') + '/_tendril/log/page');
    expect(logMetaRes.status()).toBe(200);
    const logMetaText = await logMetaRes.text();
    expect(logMetaText).not.toContain('secret-ops');
    expect(logMetaText).not.toContain(secretBodyMarker);
    expect(logMetaText).not.toContain(secretBranchMarker);

    // 1. Admitted desktop owner browser decrypts `main` in RAM, writes an encrypted note,
    //    switches locally to `#~secret-ops`, and survives a full reload on the confidential branch.
    const ownerPage = await ownerCtx.newPage();
    await ownerPage.goto(pageUrl);
    await expect(ownerPage.locator('#secret-marker')).toHaveText(secretBodyMarker, { timeout: 90_000 });
    await expect(ownerPage.getByLabel('New note')).toBeVisible({ timeout: 30_000 });
    await expect(ownerPage.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });

    const ownerNote = 'Encrypted release note shared across confidential branches';
    await ownerPage.getByLabel('New note').fill(ownerNote);
    await ownerPage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(ownerPage.locator('#notes')).toContainText(ownerNote, { timeout: 30_000 });

    // Switch locally to `#~secret-ops` (fragment never hits the server) over the SAME encrypted state!
    await ownerPage.goto(`${pageUrl}#~secret-ops`);
    await expect(ownerPage.locator('#secret-marker')).toHaveText(secretBranchMarker, { timeout: 60_000 });
    await expect(ownerPage.locator('#notes')).toContainText(ownerNote, { timeout: 60_000 });

    // Reload on `#~secret-ops` and confirm confidential branch UI + note both recover cleanly.
    await ownerPage.reload();
    await expect(ownerPage.locator('#secret-marker')).toHaveText(secretBranchMarker, { timeout: 60_000 });
    await expect(ownerPage.locator('#notes')).toContainText(ownerNote, { timeout: 60_000 });

    // 2. Invite a collaborator (`other@example.test`, role writer) in a real 390px phone browser.
    const invite = await ws.tendril('page', 'invite', 'vault', '--email', OTHER_OWNER, '--role', 'writer');
    await signInFixture(collabCtx, OTHER_TOKEN);
    const fragment = new URL(invite.link).hash.slice(1);
    const redeemRes = await collabCtx.request.post(`${SERVICE}/api/invites/redeem`, {
      headers: { Origin: SERVICE, 'Content-Type': 'application/json' },
      data: { tendril: pageId, invite: invite.inviteId, fragment },
    });
    expect(redeemRes.status(), await redeemRes.text()).toBe(200);
    const redeemed = await redeemRes.json() as { url: string };
    const sessionRes = await collabCtx.request.get(localPageUrl({ page_url: redeemed.url }), { maxRedirects: 0 });
    expect(sessionRes.status()).toBe(303);
    const collabPageUrl = localPageUrl({ page_url: sessionRes.headers().location }) + '#' + fragment;

    const collabPage = await collabCtx.newPage();
    await collabPage.goto(collabPageUrl);
    await joinWithInvite(collabPage);
    await expect(collabPage.locator('#secret-marker')).toHaveText(secretBodyMarker, { timeout: 90_000 });
    await expect(collabPage.locator('#notes')).toContainText(ownerNote, { timeout: 60_000 });
    await expect(collabPage.locator('dialog[open] #devices')).toHaveCount(0, { timeout: 15_000 });

    // Verify phone width (390px) decrypted UI has zero horizontal overflow.
    const phoneOverflow = await collabPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    expect(phoneOverflow).toBe(false);

    // Collaborator switches to confidential `#~secret-ops` branch and authors a reply that converges to Owner!
    const collabCleanUrl = new URL(collabPage.url());
    collabCleanUrl.hash = '~secret-ops';
    await collabPage.goto(collabCleanUrl.href);
    await expect(collabPage.locator('#secret-marker')).toHaveText(secretBranchMarker, { timeout: 60_000 });
    await expect(collabPage.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });

    const collabNote = 'Phone reply from confidential branch';
    await collabPage.getByLabel('New note').fill(collabNote);
    await collabPage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(collabPage.locator('#notes')).toContainText(collabNote, { timeout: 30_000 });
    await expect(ownerPage.locator('#notes')).toContainText(collabNote, { timeout: 60_000 });

    // 3. Owner revokes collaborator device (rotating the key epoch!) -> post-removal encrypted note never reaches collaborator.
    await ownerPage.evaluate(() => { location.hash = '#~secret-ops/system/devices'; });
    await expect(ownerPage.locator('dialog[open] #devices')).toBeVisible({ timeout: 30_000 });
    const collabKey = await collabPage.locator('#public-key').inputValue().catch(() => null);
    const removeBtn = collabKey
      ? ownerPage.locator(`.admission-members li[data-key="${collabKey}"] button[data-action="remove"]`)
      : ownerPage.locator('.admission-members li button[data-action="remove"]').last();
    await expect(removeBtn).toBeVisible({ timeout: 60_000 });
    await removeBtn.click();
    await ownerPage.locator('.admission-members [data-action="confirm-remove"]').click();
    await expect(removeBtn).toBeHidden({ timeout: 60_000 });
    await ownerPage.keyboard.press('Escape');

    const postRemovalSecret = 'POST_REMOVAL_ENCRYPTED_RELEASE_SECRET_5512';
    await ownerPage.getByLabel('New note').fill(postRemovalSecret);
    await ownerPage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(ownerPage.locator('#notes')).toContainText(postRemovalSecret, { timeout: 30_000 });

    await collabPage.waitForTimeout(3_000);
    expect(await collabPage.locator('body').textContent()).not.toContain(postRemovalSecret);
  } finally {
    await ownerCtx.close();
    await collabCtx.close();
    await ws.cleanup(pageIds);
  }
});
