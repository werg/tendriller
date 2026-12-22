// Every app document the Desktop opens carries the bridge it was packed with (chronolog-os
// scripts/desktop-apps/bridge.mjs). A bundle packed before the bridge labelled documents never
// names its frame for screen readers (the bridge's `label` message becomes the frame's aria-label,
// app-frame.mjs), has no main landmark and cannot announce: DESKTOP_A11Y found Fifteen that way a
// week after the bridge changed, because nothing else compares the packed bridge with the current one.
// This reads the packed document itself; desktop-bundle-sources.test.mjs compares every bundle with the
// hash of all its sources, which is what would have caught it without knowing which feature to look for.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { catalog, puzzleGames } from '../../docs/tutorial/templates/desktop/gui-catalog.mjs';

const folders = ['desktop', 'desktop-assets'].map(name => new URL(`../../docs/tutorial/templates/${name}/`, import.meta.url));

/** What a packed bridge must contain to label its document (bridge.mjs label() and announce()). */
/** @type {readonly [string, RegExp][]} */
const LABELLING = Object.freeze([
  ['sends its title for the frame\'s aria-label', /send\(\{\s*type:\s*'label'/u],
  ['gives a lone container the main landmark', /setAttribute\(\s*'role',\s*'main'\s*\)/u],
  ['speaks through announce()', /function announce\(/u],
]);

/** The labelling a packed document lacks; null when it embeds no bridge at all. */
function missingLabelling(document) {
  if (!document.includes('function installDesktopBridge')) return null;
  return LABELLING.filter(([, pattern]) => !pattern.test(document)).map(([what]) => what);
}

async function packedDocument(id) {
  for (const folder of folders) {
    const text = await readFile(new URL(`${id}.json`, folder), 'utf8').catch(() => null);
    if (text === null) continue;
    const { digest, data } = JSON.parse(text);
    if (typeof data !== 'string') return null;
    const bytes = gunzipSync(Buffer.from(data, 'base64'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, `${id}.json matches its own digest`);
    return bytes.toString('utf8');
  }
  return null;
}

test('missingLabelling tells a bridge that labels documents from one packed before it did', () => {
  const current = `<script>(function installDesktopBridge() {
    if (lone) lone.setAttribute('role', 'main')
    function announce(text) {}
    send({ type: 'label', title })
  })()</script>`;
  assert.deepEqual(missingLabelling(current), []);
  assert.deepEqual(missingLabelling(current.replace("send({ type: 'label', title })", '')), [LABELLING[0][0]]);
  // The bridge as Fifteen was packed with it: it saves and restores, and says nothing of its title
  const before = `<script>(function installDesktopBridge() { const send = m => port.postMessage(m); send({ type: 'ready' }) })()</script>`;
  assert.equal(missingLabelling(before).length, LABELLING.length);
  assert.equal(missingLabelling('<html>no bridge here</html>'), null);
});

test('every packed Desktop app document carries the bridge that labels it', async () => {
  const checked = [];
  const stale = [];
  for (const app of catalog) {
    const document = await packedDocument(app.id);
    const missing = document === null ? null : missingLabelling(document);
    if (missing === null) continue;
    checked.push(app.id);
    if (missing.length) stale.push(`${app.id}.json does not: ${missing.join('; ')}`);
  }
  // A walk that found nothing to check is no evidence
  for (const id of ['chess', 'excalidraw', 'nethack', 'notebook', ...puzzleGames.map(game => game.id)])
    assert.ok(checked.includes(id), `${id} is a packed document with the bridge`);
  assert.deepEqual(stale, [], 'These bundles were packed before the bridge labelled documents. ' +
    'Rebuild them from chronolog-os: cd ../chronolog-os && npm run desktop-apps:build -- fifteen puzzles nethack ' +
    '--tendriller ../tendriller (it also rewrites desktop-assets.mjs). desktop-bundle-sources.test.mjs checks every input, not just this one.');
});
