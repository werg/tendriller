// End-to-end integration tests for offline resilience, mobile UX, published branch views,
// and member device removal with automatic key rotation:
// 1. Offline authoring + multi-tab & mobile-width (390x844) convergence without horizontal overflow.
// 2. Published Branch View (`P~supervisor/` over the same Chronolog state), restricted hidden
//    branch returning 404 to unauthorized visitors, and member device removal rotating the key
//    so post-removal encrypted writes never reach the removed device.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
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

test('offline authoring, multi-tab convergence, and mobile 390px viewport layout work cleanly end to end', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-offline-mobile-');
  const pageIds: string[] = [];
  const desktopCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const mobileCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  try {
    const handle = `off-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const created = await ws.tendril('page', 'new', 'field', '--template', 'notes', '--handle', 'field-notes-bot',
      '--param', 'title=Field Notes', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    await ws.tendril('page', 'publish', 'field');

    await signInFixture(desktopCtx, OWNER_TOKEN);
    await signInFixture(mobileCtx, OWNER_TOKEN);
    await claim(desktopCtx, { page_url: pageUrl });
    await claim(mobileCtx, { page_url: pageUrl });

    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'field notes page can author', 90_000);

    const desktopPage = await desktopCtx.newPage();
    const mobilePage = await mobileCtx.newPage();
    await desktopPage.goto(pageUrl);
    await mobilePage.goto(pageUrl);
    await expect(desktopPage.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });
    await expect(mobilePage.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });

    // Verify phone width (390px) renders cleanly with no horizontal overflow.
    const mobileOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    expect(mobileOverflow).toBe(false);

    // Go completely offline in the Desktop browser and author a note locally!
    await desktopCtx.setOffline(true);
    const offlineNote = 'Authored completely offline on desktop';
    await desktopPage.getByLabel('New note').fill(offlineNote);
    await desktopPage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(desktopPage.locator('#notes')).toContainText(offlineNote, { timeout: 30_000 });

    // Meanwhile Mobile (still online) authors a concurrent note.
    const mobileNote = 'Concurrent note authored on 390px phone';
    await mobilePage.getByLabel('New note').fill(mobileNote);
    await mobilePage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(mobilePage.locator('#notes')).toContainText(mobileNote, { timeout: 30_000 });

    // Bring Desktop back online -> both browsers and the running agent converge on BOTH notes!
    await desktopCtx.setOffline(false);
    await expect(desktopPage.locator('#notes')).toContainText(mobileNote, { timeout: 60_000 });
    await expect(mobilePage.locator('#notes')).toContainText(offlineNote, { timeout: 60_000 });

    await expect.poll(async () => {
      const queried = await ws.tendril('query', 'notes', '--page', 'field');
      return JSON.stringify(queried);
    }, { timeout: 60_000, intervals: [1000, 2000] }).toContain(offlineNote);

    // Reload Desktop and confirm both notes persist locally across full page reload.
    await desktopPage.reload();
    await expect(desktopPage.locator('#notes')).toContainText(offlineNote, { timeout: 60_000 });
    await expect(desktopPage.locator('#notes')).toContainText(mobileNote, { timeout: 60_000 });
  } finally {
    await desktopCtx.close();
    await mobileCtx.close();
    await ws.cleanup(pageIds);
  }
});

// Source publication and published branch views are not on the page log yet (docs/design/CUTOVER.md)
test.fixme('published branch view (P~supervisor/), restricted hidden branch 404, and member device removal rotates key', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-branch-remove-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const collabCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    const handle = `br-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const created = await ws.tendril('page', 'new', 'ops', '--template', 'notes', '--handle', 'ops-board-bot',
      '--param', 'title=Ops Board', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    await ws.tendril('page', 'publish', 'ops');

    await signInFixture(ownerCtx, OWNER_TOKEN);
    await claim(ownerCtx, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'ops page can author', 90_000);

    // Seed a note before creating the supervisor branch view.
    await ws.tendril('command', 'putNote', JSON.stringify({ noteId: 'pre-1', text: 'Shared operational note' }),
      '--operation', 'ops-seed-1', '--page', 'ops', '--wait', 'materialized');

    // Eject and publish a distinct `supervisor` branch UI over the SAME Chronolog state, then lock it hidden.
    await ws.tendril('page', 'eject', 'ops');
    const htmlPath = join(ws.app, 'pages/ops/index.html');
    const originalHtml = await readFile(htmlPath, 'utf8');
    await writeFile(htmlPath, originalHtml.replace('<body>', '<body><p id="branch-banner">SUPERVISOR_VIEW_ACTIVE</p>'));
    await ws.tendril('source', 'publish', 'ops', '--branch', 'supervisor', '--from-dir', '--publication', 'public', '--message', 'Supervisor view', '--timeout', '105');
    await ws.tendril('source', 'branch-policy', 'ops', 'supervisor', '--read', 'restricted', '--hidden');

    // Owner opens `P/~supervisor/` and sees BOTH the supervisor UI marker AND the same Chronolog note!
    const supervisorUrl = pageUrl.replace(/\/+$/, '') + '/~supervisor/';
    const ownerSupPage = await ownerCtx.newPage();
    await ownerSupPage.goto(supervisorUrl);
    await expect(ownerSupPage.locator('#branch-banner')).toHaveText('SUPERVISOR_VIEW_ACTIVE', { timeout: 60_000 });
    await expect(ownerSupPage.locator('#notes')).toContainText('Shared operational note', { timeout: 60_000 });

    // Invite collaborator (`other@example.test`) on default `main` branch.
    const invite = await ws.tendril('page', 'invite', 'ops', '--email', OTHER_OWNER, '--role', 'writer');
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

    // Collaborator opens `main` and converges on the shared note.
    const collabPage = await collabCtx.newPage();
    await collabPage.goto(collabPageUrl);
    await expect(collabPage.locator('#notes')).toContainText('Shared operational note', { timeout: 90_000 });

    // Collaborator requesting the restricted + hidden `~supervisor/` branch gets 404!
    const collabSupUrl = new URL(collabPageUrl);
    collabSupUrl.hash = '';
    const hiddenRes = await collabCtx.request.get(collabSupUrl.href.replace(/\/+$/, '') + '/~supervisor/');
    expect(hiddenRes.status()).toBe(404);

    // Owner opens Devices & access on `ops`, removes the collaborator's device (rotating the key epoch!).
    const ownerPage = await ownerCtx.newPage();
    await ownerPage.goto(pageUrl);
    await expect(ownerPage.locator('#notes')).toContainText('Shared operational note', { timeout: 60_000 });
    // Devices & access lives in a sheet (⋯ → Devices & access, `#/system/devices`).
    await ownerPage.evaluate(() => { location.hash = '#/system/devices'; });
    await expect(ownerPage.locator('dialog[open] #devices')).toBeVisible({ timeout: 30_000 });
    const collabKey = await collabPage.evaluate(async () => {
      const backend = (window as any).tendril?.application?.backend;
      return backend?.devicePublicKey ?? backend?.identity?.publicKey ?? null;
    });
    const removeBtn = collabKey
      ? ownerPage.locator(`.admission-members li[data-key="${collabKey}"] button[data-action="remove"]`)
      : ownerPage.locator('.admission-members li button[data-action="remove"]').last();
    await expect(removeBtn).toBeVisible({ timeout: 60_000 });
    await removeBtn.click();
    // Removing asks in place first.
    await ownerPage.locator('.admission-members [data-action="confirm-remove"]').click();
    await expect(removeBtn).toBeHidden({ timeout: 60_000 });

    await ownerPage.keyboard.press('Escape');
    // Owner writes a post-removal secret note: owner sees it, removed collaborator NEVER decrypts it!
    const postRemovalSecret = 'POST_REMOVAL_ROTATED_SECRET_8821';
    await ownerPage.getByLabel('New note').fill(postRemovalSecret);
    await ownerPage.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(ownerPage.locator('#notes')).toContainText(postRemovalSecret, { timeout: 30_000 });

    // Wait briefly and verify the removed collaborator cannot see the post-removal note.
    await collabPage.waitForTimeout(3_000);
    expect(await collabPage.locator('body').textContent()).not.toContain(postRemovalSecret);
  } finally {
    await ownerCtx.close();
    await collabCtx.close();
    await ws.cleanup(pageIds);
  }
});
