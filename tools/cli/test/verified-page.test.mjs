// What tendril.json may say of a verified page (docs/VERIFIED_PAGES.md).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifiedOf } from '../lib/verified-page.mjs';

const app = { module: 'Board', topic: 'tasks', releases: 'app' };
const theme = { light: {}, dark: {}, fontStack: 'system', baseFontPx: 16, radiusPx: 8 };

test('a verified page names its app and at most a theme', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'verified-page-'));
  try {
    assert.equal(verifiedOf({}, folder), null);
    assert.deepEqual(verifiedOf({ verified: app }, folder), app);
    assert.deepEqual(verifiedOf({ verified: { ...app, theme } }, folder), { ...app, theme });
    // Such a page has no ledger to run on. It would be published and never open
    assert.throws(() => verifiedOf({ verified: { ...app, ledger: true } }, folder), /but not "ledger"/u);
    assert.throws(() => verifiedOf({ verified: { module: 'Pay', releases: 'app' } }, folder), { code: 'verified_invalid' });
    assert.throws(() => verifiedOf({ verified: { ...app, topic: 'app' } }, folder), { code: 'verified_invalid' });
    await writeFile(join(folder, 'page.mjs'), '');
    assert.throws(() => verifiedOf({ verified: app }, folder), { code: 'verified_code' });
  } finally { await rm(folder, { recursive: true, force: true }); }
});
