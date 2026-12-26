import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

interface TestAccessRecord {
  url: string;
  origin: string;
  accountId: string;
}

const recordPath = process.argv[2];
if (!recordPath) throw new Error('Usage: node scripts/test-test-access.ts <record.json>');
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as TestAccessRecord;
const secret = new URL(record.url).hash.slice(1);
const secretToken = new URLSearchParams(secret).get('token');
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.goto(record.url);
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('button', { name: 'Open test account' }).click();
  await page.waitForURL(record.origin + '/dashboard');
  const me = await context.request.get(record.origin + '/auth/me');
  assert.equal(((await me.json()) as { accountId?: string }).accountId, record.accountId);
  assert.ok(requests.every(url => !url.includes(secret) && (!secretToken || !url.includes(secretToken))));
  const cookie = (await context.cookies()).find(cookie => cookie.name === '__Host-tendriller');
  assert.ok(cookie && cookie.secure && cookie.httpOnly && cookie.sameSite === 'Lax');
  const logout = await context.request.post(record.origin + '/auth/logout', { headers: { Origin: record.origin } });
  assert.ok(logout.ok());
  assert.equal((await context.request.get(record.origin + '/auth/me')).status(), 401);
  console.log('Live test link verified through Chromium: fragment cleared, token excluded from request URLs, account session and logout work.');
} finally {
  await browser.close();
}
