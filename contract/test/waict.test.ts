import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { embeddedWasmDigests, hexToBase64, hexToBase64Url } from '../platform-hashes.ts';
import { buildPlatformManifest, platformDigest } from '../platform-manifest.ts';
import { buildWaictManifest, WAICT_MANIFEST_PATH, waictHeader, waictSettings } from '../waict.ts';

const RUNTIME_ID = 'b'.repeat(64);
const script = platformDigest('script'), wasm = platformDigest('wasm');
const { manifest: platform } = buildPlatformManifest({
  version: '1.2.3', contract: 3, sourceCommit: 'a'.repeat(40), runtimeId: RUNTIME_ID,
  aliases: { [`/_tendril/runtime/${RUNTIME_ID}/sdk/`]: '/_tendril/sdk/' },
  files: {
    '/_tendril/sdk/kit-page-worker.mjs': { sha256: script, size: 6, type: 'text/javascript' },
    '/_tendril/wasm/x.wasm': { sha256: wasm, size: 4, type: 'application/wasm' },
    '/_tendril/brand/logo.png': { sha256: platformDigest('logo'), size: 4, type: 'image/png' },
  },
});

test('the manifest speaks both dialects about the same scripts, and about nothing but code', () => {
  const { path, body } = buildWaictManifest(platform);
  // The whole body, as Firefox reads it, and its first line, as the draft does
  const whole = JSON.parse(body), first = JSON.parse(body.slice(0, body.indexOf('\n')));
  assert.deepEqual(whole, first);
  assert.deepEqual(body.split('\n').slice(1), ['', '']);
  const paths = ['/_tendril/sdk/kit-page-worker.mjs', `/_tendril/runtime/${RUNTIME_ID}/sdk/kit-page-worker.mjs`].sort();
  assert.deepEqual(Object.keys(whole.hashes).sort(), [...paths, '/_tendril/sdk/kit-page-worker.mjs?own'].sort());
  assert.deepEqual(Object.keys(whole.url_hashes), Object.keys(whole.hashes));
  for (const name of paths) {
    assert.equal(whole.hashes[name], createHash('sha256').update('script').digest('base64'));
    assert.equal(whole.url_hashes[name], createHash('sha256').update('script').digest('base64url'));
  }
  assert.deepEqual(whole.wasm_hashes, [hexToBase64Url(wasm)]);
  assert.match(path, WAICT_MANIFEST_PATH);
  assert.equal(path.slice(-22), createHash('sha256').update(body).digest('base64url').slice(0, 22));
});

test('the header only reports and is not remembered, unless a host says otherwise', () => {
  const { path } = buildWaictManifest(platform);
  assert.equal(waictHeader(path), `manifest="${path}", max-age=0, blocked-destinations=(script), mode=report, endpoints=(default), mode-script=report, mode-worker=report, mode-wasm=report`);
  const strict = waictHeader(path, waictSettings({ mode: 'enforce', maxAge: '60' }));
  assert.match(strict, /max-age=60,.* mode=enforce,.*mode-wasm=enforce$/u);
  assert.doesNotMatch(strict, /image|report/u);
  for (const wrong of [{ mode: 'off' }, { mode: '' }, { maxAge: '-1' }, { maxAge: '1.5' }, { maxAge: '' }]) assert.throws(() => waictSettings(wrong), /WAICT/u);
  assert.throws(() => waictHeader('/elsewhere"'), /Not the path/u);
});

test('a module in the text of a script is found by its own hash', () => {
  const module = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, 1, 7]);
  const digest = platformDigest(new Uint8Array(module));
  for (const text of [module.toString('base64'), module.toString('base64').replace(/=+$/u, '')]) assert.deepEqual(embeddedWasmDigests(`const a="${text}",b="${text}";`), [digest]);
  assert.deepEqual(embeddedWasmDigests('const a="AGFzbQ";'), []);
  const { body } = buildWaictManifest(platform, { embeddedWasm: [digest] });
  assert.deepEqual(JSON.parse(body).wasm_hashes, [hexToBase64Url(digest), hexToBase64Url(wasm)].sort());
  assert.equal(hexToBase64(digest).length, 44);
});
