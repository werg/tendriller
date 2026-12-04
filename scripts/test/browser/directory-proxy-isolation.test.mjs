// Browser security regression: directory-proxied `_publications/*` bytes on the main service origin
// (`https://tendriller.dev/@<team>/<path>/_publications/...`) must NEVER execute tenant HTML/JS
// same-origin with `tendriller.dev`, load via `<script src>`, or send `__Host-tendriller` cookies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';

const HARDENED_BYTE_HEADERS = {
  'content-type': 'application/octet-stream',
  'content-disposition': 'attachment',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'cross-origin',
  'access-control-allow-origin': '*',
  'referrer-policy': 'no-referrer',
};

const TENANT_XSS_HTML = `<!doctype html><html><body>
<script>
window.__tenant_origin = location.origin;
fetch('/api/review-probe').catch(() => {});
</script>
</body></html>`;

const TENANT_XSS_JS = `window.__tenant_script_ran = true; fetch('/api/review-probe').catch(() => {});`;

test('directory-proxied _publications/* bytes never execute scripts or send __Host-tendriller cookies in Chromium', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    await context.addCookies([{
      name: '__Host-tendriller',
      value: 'synthetic-review-cookie',
      url: 'https://tendriller.dev',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    }]);

    let serviceCookieSent = false;
    await context.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (u.pathname === '/@review/demo/_publications/1/index.html') {
        return route.fulfill({ status: 200, headers: HARDENED_BYTE_HEADERS, body: TENANT_XSS_HTML });
      }
      if (u.pathname === '/@review/demo/_publications/1/index-inline-check.html') {
        // Defense-in-depth: even without Content-Disposition: attachment, CSP sandbox + nosniff must block execution!
        const { 'content-disposition': _, ...withoutAttachment } = HARDENED_BYTE_HEADERS;
        return route.fulfill({ status: 200, headers: { ...withoutAttachment, 'content-type': 'text/html; charset=utf-8' }, body: TENANT_XSS_HTML });
      }
      if (u.pathname === '/@review/demo/_publications/1/evil.js') {
        return route.fulfill({ status: 200, headers: HARDENED_BYTE_HEADERS, body: TENANT_XSS_JS });
      }
      if (u.pathname === '/host-probe') {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body><script src="/@review/demo/_publications/1/evil.js"></script></body></html>',
        });
      }
      if (u.pathname === '/api/review-probe') {
        serviceCookieSent = (route.request().headers().cookie ?? '').includes('synthetic-review-cookie');
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"synthetic":true}' });
      }
      return route.abort();
    });

    // 1. Direct navigation to `/@review/demo/_publications/1/index.html` triggers a download, never rendering HTML!
    const page1 = await context.newPage();
    const downloadPromise = page1.waitForEvent('download', { timeout: 5_000 });
    await page1.goto('https://tendriller.dev/@review/demo/_publications/1/index.html').catch(() => {});
    const download = await downloadPromise;
    assert.ok(download, 'direct navigation to proxied _publications/* must download as attachment, not render');
    assert.equal(serviceCookieSent, false);
    await page1.close();

    // 2. Defense-in-depth: even if rendered as text/html without attachment, CSP sandbox isolates to null origin & blocks script!
    const page2 = await context.newPage();
    await page2.goto('https://tendriller.dev/@review/demo/_publications/1/index-inline-check.html', { waitUntil: 'domcontentloaded' });
    const inlineResult = await page2.evaluate(() => ({ origin: window.origin, ran: Boolean(window.__tenant_origin) }));
    assert.equal(inlineResult.origin, 'null', 'sandbox CSP must force opaque null origin');
    assert.equal(inlineResult.ran, false, 'script-src none must block inline tenant script');
    assert.equal(serviceCookieSent, false);
    await page2.close();

    // 3. Loading proxied `.js` via `<script src>` is blocked by `application/octet-stream` + `X-Content-Type-Options: nosniff`!
    const page3 = await context.newPage();
    await page3.goto('https://tendriller.dev/host-probe', { waitUntil: 'load' });
    const scriptRan = await page3.evaluate(() => Boolean(window.__tenant_script_ran));
    assert.equal(scriptRan, false, 'nosniff + application/octet-stream must block <script src> execution');
    assert.equal(serviceCookieSent, false, '__Host-tendriller cookie must never be sent by tenant code');
    await page3.close();
  } finally {
    await browser.close();
  }
});
