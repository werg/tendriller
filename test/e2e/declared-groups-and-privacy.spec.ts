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
import { test, expect } from '@playwright/test';
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createAgentWorkspace } from './agent-workspace';
import {
  claim,
  localPageUrl,
  OTHER_OWNER,
  OTHER_TOKEN,
  OWNER,
  OWNER_TOKEN,
  SERVICE,
  signInFixture,
} from './local-helpers';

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
    await expect(ownerPage.locator('#session-status')).toContainText('Local encrypted database ready', { timeout: 90_000 });
    await expect(ownerPage.locator('#scope-visibility')).toContainText('Everyone on this page', { timeout: 30_000 });

    // Initialize shared database and add a shared memory.
    const initBtn = ownerPage.locator('#init-btn');
    await expect(initBtn).toBeVisible({ timeout: 30_000 });
    await expect(initBtn).toBeEnabled({ timeout: 30_000 });
    await initBtn.click();
    await expect(ownerPage.locator('#summary')).toContainText('0 shown of 0 memories', { timeout: 30_000 });

    await ownerPage.locator('#mem-title').fill('Architecture Handbook');
    await ownerPage.locator('#mem-body').fill('Shared engineering guidelines for every team member.');
    await ownerPage.locator('#mem-tags').fill('engineering, handbook');
    await ownerPage.locator('#mem-form button[type="submit"]').click();
    await expect(ownerPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 30_000 });

    // Switch to owner-only Personal tab (`agents: false` declared key group) -> wait for owner browser to materialize it.
    await ownerPage.locator('#scope-personal').click();
    await expect(ownerPage.locator('#scope-visibility')).toContainText('Only you', { timeout: 60_000 });
    await expect(initBtn).toBeVisible({ timeout: 30_000 });
    await expect(initBtn).toBeEnabled({ timeout: 30_000 });
    await initBtn.click();
    await expect(ownerPage.locator('#summary')).toContainText('0 shown of 0 memories', { timeout: 30_000 });

    const personalSecret = 'ULTRA_PRIVATE_DIARY_ENTRY_99182';
    await ownerPage.locator('#mem-id').fill('personal-1');
    await ownerPage.locator('#mem-title').fill('Private Reflections');
    await ownerPage.locator('#mem-body').fill(personalSecret);
    await ownerPage.locator('#mem-tags').fill('private');
    await ownerPage.locator('#mem-form button[type="submit"]').click();
    await expect(ownerPage.locator('#results')).toContainText(personalSecret, { timeout: 30_000 });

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
      data: { tendril: pageId, fragment },
    });
    expect(redeemRes.status(), await redeemRes.text()).toBe(200);
    const redeemed = await redeemRes.json() as { url: string };
    const sessionRes = await collabCtx.request.get(localPageUrl({ page_url: redeemed.url }), { maxRedirects: 0 });
    expect(sessionRes.status()).toBe(303);
    const collabPageUrl = localPageUrl({ page_url: sessionRes.headers().location }) + '#' + fragment;

    const collabPage = await collabCtx.newPage();
    await collabPage.goto(collabPageUrl);
    await expect(collabPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 90_000 });

    // Collaborator searches shared memories via FTS5 keyword search.
    await collabPage.locator('#search-mode').selectOption('keyword');
    await collabPage.locator('#search-q').fill('guidelines');
    await expect(collabPage.locator('#results')).toContainText('Architecture Handbook', { timeout: 15_000 });

    // Collaborator switches to Personal tab -> "Not shared with you", write controls disabled, ZERO secret text!
    await collabPage.locator('#scope-personal').click();
    await expect(collabPage.locator('#scope-visibility')).toContainText('Not shared with you', { timeout: 30_000 });
    await expect(collabPage.locator('#summary')).toContainText('owner’s devices only');
    await expect(collabPage.locator('#mem-form button[type="submit"]')).toBeDisabled();
    expect(await collabPage.locator('body').textContent()).not.toContain(personalSecret);
  } finally {
    await ownerCtx.close();
    await collabCtx.close();
    await ws.cleanup(pageIds);
  }
});

test('encrypted private publication (--publication encrypted): zero-leak public shell decrypts in RAM, authors and survives reload', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-encrypted-pub-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    const handle = `enc-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const secretTitle = 'Vault Notes';
    const secretBodyMarker = 'TOP_SECRET_ENCRYPTED_UI_MARKER_7741';
    const created = await ws.tendril('page', 'new', 'vault', '--template', 'notes', '--handle', 'vault-steward',
      '--param', `title=${secretTitle}`, '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    // Eject and embed a bespoke UI marker in index.html that MUST stay encrypted and never appear in the public shell.
    await ws.tendril('page', 'eject', 'vault');
    const { readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const vaultHtmlPath = join(ws.app, 'pages/vault/index.html');
    await writeFile(vaultHtmlPath, (await readFile(vaultHtmlPath, 'utf8')).replace('<h1>', `<p id="secret-marker">${secretBodyMarker}</p><h1>`));

    // Start agent first (encrypted publication requires an open Chronolog session to encrypt & retain private release).
    await signInFixture(ownerCtx, OWNER_TOKEN);
    await claim(ownerCtx, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'encrypted pub page can author', 90_000);

    const published = await ws.tendril('page', 'publish', 'vault', '--publication', 'encrypted', '--timeout', '120');
    expect(published.encrypted || published.privateRelease || published.treeRoot || published.version).toBeTruthy();

    // Raw HTTP GET of the served public HTML MUST be the generic private shell and MUST NOT contain bespoke UI markup or secrets!
    const rawRes = await ownerCtx.request.get(pageUrl);
    expect(rawRes.status()).toBe(200);
    const rawHtml = await rawRes.text();
    expect(rawHtml).toContain('Unlocking encrypted page');
    expect(rawHtml).toContain('./shell.mjs');
    expect(rawHtml).not.toContain(secretBodyMarker);
    expect(rawHtml).not.toContain('Save note');

    // Admitted owner browser decrypts the private release in RAM and renders the real bespoke Notes UI.
    const page = await ownerCtx.newPage();
    await page.goto(pageUrl);
    await expect(page.locator('#secret-marker')).toHaveText(secretBodyMarker, { timeout: 90_000 });
    await expect(page.getByLabel('New note')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });

    const noteText = 'Encrypted release note persisted across reload';
    await page.getByLabel('New note').fill(noteText);
    await page.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(page.locator('#notes')).toContainText(noteText, { timeout: 30_000 });

    // Reload and confirm decrypted UI + note both come back cleanly.
    await page.reload();
    await expect(page.locator('#notes')).toContainText(noteText, { timeout: 60_000 });
  } finally {
    await ownerCtx.close();
    await ws.cleanup(pageIds);
  }
});
