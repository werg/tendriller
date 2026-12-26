// What tendril.json may say of a verified page (docs/VERIFIED_PAGES.md).
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { instanceSource, loadTemplate } from '../lib/template-registry.mjs';
import { handInVerifiedApp, releaseVerifiedApp, verifiedOf } from '../lib/verified-page.mjs';

const app = { module: 'Board', topic: 'tasks', releases: 'app' };
const theme = { light: {}, dark: {}, fontStack: 'system', baseFontPx: 16, radiusPx: 8 };

test('a verified page names its app, and at most a currency or its owner\'s acts, and a theme', async t => {
  const folder = tempDir(t, 'verified-page-');
  assert.equal(verifiedOf({}, folder), null);
  assert.deepEqual(verifiedOf({ verified: app }, folder), app);
  assert.deepEqual(verifiedOf({ verified: { ...app, theme } }, folder), { ...app, theme });
  assert.deepEqual(verifiedOf({ verified: { ...app, currency: 'club points' } }, folder), { ...app, currency: 'club points' });
  assert.deepEqual(verifiedOf({ verified: { ...app, owner: true } }, folder), { ...app, owner: true });
  for (const more of [{ owner: false }, { owner: 'ada' }, { owner: true, currency: 'points' }]) assert.throws(() => verifiedOf({ verified: { ...app, ...more } }, folder), { code: 'verified_invalid' }, JSON.stringify(more));
  // It stands in the words of every payment
  assert.deepEqual(verifiedOf({ verified: { ...app, currency: '{{currency}}' } }, folder, { currency: 'gold' }), { ...app, currency: 'gold' });
  assert.throws(() => verifiedOf({ verified: { ...app, currency: '{{currency}}' } }, folder, { currency: 'gold (ours)' }), { code: 'verified_invalid' });
  for (const currency of ['', ' points', 'points to Bea (directory)', 'po\u200bints', 'p'.repeat(33), 5]) assert.throws(() => verifiedOf({ verified: { ...app, currency } }, folder), { code: 'verified_invalid' }, String(currency));
  assert.throws(() => verifiedOf({ verified: { ...app, ledger: true } }, folder), /but not "ledger"/u);
  assert.throws(() => verifiedOf({ verified: { module: 'Pay', releases: 'app' } }, folder), { code: 'verified_invalid' });
  assert.throws(() => verifiedOf({ verified: { ...app, topic: 'app' } }, folder), { code: 'verified_invalid' });
  await writeFile(join(folder, 'page.mjs'), '');
  assert.throws(() => verifiedOf({ verified: app }, folder), { code: 'verified_code' });
});

test('a page of the template has its money under the name it was made with, from the first setup on', async t => {
  const folder = tempDir(t, 'verified-page-'), template = await loadTemplate(folder, 'verified-money');
  const { manifest, directory, params } = await instanceSource(template, /** @type {any} */ ({ template: 'verified-money', params: { title: 'Club', currency: 'gold' } }), join(folder, 'dist'));
  assert.equal(verifiedOf(manifest, directory, params)?.currency, 'gold');
});

test('whoever may not release hands a version in, with what it is held to, and once', async t => {
  const folder = tempDir(t, 'verified-page-'), ref = (/** @type {string} */ c) => `cas:sha256-${c.repeat(64)}`;
  await mkdir(join(folder, 'verified'));
  for (const name of ['rules.mjs', 'spec.json', 'app.release']) await writeFile(join(folder, 'verified', name), name);
  /** @type {any} */
  let state = { release: ref('0') };
  let refuses = /** @type {string | null} */ (null);
  const said = /** @type {any[]} */ ([]), stored = /** @type {Record<string, string>} */ ({ 'app.release': 'a', 'spec.json': 'b' });
  const session = /** @type {any} */ ({
    query: async () => state,
    content: { put: async (/** @type {Uint8Array} */ bytes, /** @type {{ visibility: string }} */ { visibility }) => ({ visibility, hash: stored[new TextDecoder().decode(bytes)].repeat(64) }) },
    submit: async (/** @type {any} */ it) => { said.push(it); return { materialized: async () => (refuses ? { outcome: 'rejected', rejectionCode: refuses } : { outcome: 'accepted' }) }; },
    extensions: { call: async (/** @type {string} */ name) => { said.push(name); } },
  });
  const kit = /** @type {any} */ ({ tellVerified: async () => ({ bind: {}, release: { topic: 'app', command: 'release', input: { release: ref('a') } }, handIn: { topic: 'app', command: 'handIn', input: { handIn: ref('a'), spec: ref('b') } } }) });
  const numbers = { number: 'a'.repeat(64), words: 'b'.repeat(64) };
  assert.deepEqual(await handInVerifiedApp(session, folder, app, kit), { handedIn: true, ...numbers });
  assert.equal(said.length, 1);
  assert.deepEqual(said[0].updates, [{ topic: 'app', command: 'handIn', input: { handIn: ref('a'), spec: ref('b') } }]);
  assert.deepEqual(said[0].content, [numbers.number, numbers.words]);
  state = { release: ref('0'), waits: { release: ref('a'), spec: ref('b') } };
  assert.deepEqual(await handInVerifiedApp(session, folder, app, kit), { handedIn: false, ...numbers });
  assert.equal(said.length, 1);
  // And what the log says against a release is said with its reason
  refuses = 'app:not_proved: missing:Board.keeps';
  await assert.rejects(releaseVerifiedApp(session, folder, app, kit), { code: 'release_refused', message: /its proof doesn't hold .*missing:Board\.keeps/u });
  assert.equal(said[1], 'log.bind');
});
