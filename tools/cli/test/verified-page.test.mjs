// What tendril.json may say of a verified page (docs/VERIFIED_PAGES.md).
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { verifiedOf } from '../lib/verified-page.mjs';

const app = { module: 'Board', topic: 'tasks', releases: 'app' };
const theme = { light: {}, dark: {}, fontStack: 'system', baseFontPx: 16, radiusPx: 8 };

test('a verified page names its app and at most a currency and a theme', async t => {
  const folder = tempDir(t, 'verified-page-');
  assert.equal(verifiedOf({}, folder), null);
  assert.deepEqual(verifiedOf({ verified: app }, folder), app);
  assert.deepEqual(verifiedOf({ verified: { ...app, theme } }, folder), { ...app, theme });
  assert.deepEqual(verifiedOf({ verified: { ...app, currency: 'club points' } }, folder), { ...app, currency: 'club points' });
  // It stands in the words of every payment
  for (const currency of ['', ' points', 'points to Bea (directory)', 'po\u200bints', 'p'.repeat(33), 5]) assert.throws(() => verifiedOf({ verified: { ...app, currency } }, folder), { code: 'verified_invalid' }, String(currency));
  assert.throws(() => verifiedOf({ verified: { ...app, ledger: true } }, folder), /but not "ledger"/u);
  assert.throws(() => verifiedOf({ verified: { module: 'Pay', releases: 'app' } }, folder), { code: 'verified_invalid' });
  assert.throws(() => verifiedOf({ verified: { ...app, topic: 'app' } }, folder), { code: 'verified_invalid' });
  await writeFile(join(folder, 'page.mjs'), '');
  assert.throws(() => verifiedOf({ verified: app }, folder), { code: 'verified_code' });
});
