import assert from 'node:assert/strict';

/** Return to the app through its real modal and route close interaction. */
export async function closeAppSheet(page, { timeoutMs = 15000 } = {}) {
  if (await page.locator('dialog.ds-sheet[open]').count()) {
    const sheetUrl = page.url();
    await page.keyboard.press('Escape');
    await page.waitForFunction(url => !document.querySelector('dialog.ds-sheet[open]') && location.href !== url, sheetUrl, { timeout: timeoutMs });
  }
}

/** Exercise a real card, modal and Escape under the published asset base. */
export async function measureDetailNavigation(page, { selector = '#notes a.ds-item', timeoutMs = 15000 } = {}) {
  await closeAppSheet(page, { timeoutMs });
  const before = await page.evaluate(() => ({ url: location.href, origin: performance.timeOrigin, draft: document.querySelector('#note')?.value }));
  let documentRequests = 0;
  const requested = request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentRequests++; };
  page.on('request', requested);
  try {
    const started = Date.now();
    await page.locator(selector).first().click({ timeout: timeoutMs });
    await page.locator('dialog.ds-sheet[open]').waitFor({ timeout: timeoutMs });
    const openMs = Date.now() - started;
    assert.equal(await page.evaluate(() => performance.timeOrigin), before.origin, 'Opening a detail must preserve the document');
    const closing = Date.now();
    await page.keyboard.press('Escape');
    await page.waitForFunction(url => !document.querySelector('dialog.ds-sheet[open]') && location.href === url, before.url, { timeout: timeoutMs });
    const after = await page.evaluate(() => ({ origin: performance.timeOrigin, draft: document.querySelector('#note')?.value }));
    assert.equal(after.origin, before.origin, 'Closing a detail must preserve the document');
    assert.equal(after.draft, before.draft, 'Detail navigation must preserve the composer draft');
    assert.equal(documentRequests, 0, 'Detail navigation must not fetch another document');
    return { openMs, closeMs: Date.now() - closing, documentRequests };
  } finally { page.off('request', requested); }
}
