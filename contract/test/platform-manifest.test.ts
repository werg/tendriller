import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPlatformManifest,
  comparePlatformManifests,
  cspSha256,
  expectedPlatformFile,
  inlineScriptDigests,
  parsePlatformManifest,
  platformDigest,
  platformPathsForOrigin,
  verifyVerifiedDocument,
} from '../platform-manifest.ts';
import { PLATFORM_INLINE_SCRIPTS, REMOVAL_GATE_CODE, RUNTIME_RETRY_CODE } from '../platform-scripts.ts';

const COMMIT = 'a'.repeat(40);
const RUNTIME_ID = 'b'.repeat(64);
const ORIGIN = 'https://abcdefghijkl.tendriller.site';

function sampleManifest(overrides: Partial<Parameters<typeof buildPlatformManifest>[0]> = {}) {
  return buildPlatformManifest({
    version: '0.3.0-rc.17',
    contract: 3,
    sourceCommit: COMMIT,
    runtimeId: RUNTIME_ID,
    inlineScripts: inlineScriptDigests(PLATFORM_INLINE_SCRIPTS),
    aliases: { [`/_tendril/runtime/${RUNTIME_ID}/sdk/`]: '/_tendril/sdk/' },
    files: {
      [`/_tendril/runtime/${RUNTIME_ID}/tendril.js`]: { sha256: platformDigest('tendril'), size: 7, type: 'text/javascript' },
      '/_tendril/sdk/kit-verified-page.mjs': { sha256: platformDigest('verified-page'), size: 13, type: 'text/javascript' },
      '/_tendril/sw.js': { sha256: platformDigest('sw'), size: 2, type: 'text/javascript', origins: 'page' },
      '/verify/': { sha256: platformDigest('<html>verify</html>'), size: 19, type: 'text/html; charset=utf-8', origins: 'service' },
    },
    optionalResources: {
      [`/_tendril/assets/${platformDigest('voice')}/cactus.js`]: { sha256: platformDigest('voice'), size: 5, type: 'text/javascript', origins: 'page' },
    },
    ...overrides,
  });
}

test('buildPlatformManifest serializes canonically and changes hash on any platform file edit', () => {
  const first = sampleManifest();
  const parsed = parsePlatformManifest(first.bytes, { expectedSha256: first.sha256 });
  assert.equal(parsed.sha256, first.sha256);
  assert.deepEqual(parsed.manifest, first.manifest);

  // Changing kit-verified-page.mjs changes platformId even with the exact same runtimeId
  const changed = sampleManifest({
    files: {
      ...first.manifest.files,
      '/_tendril/sdk/kit-verified-page.mjs': { sha256: platformDigest('verified-page-v2'), size: 16, type: 'text/javascript' },
    },
  });
  assert.equal(changed.manifest.runtimeId, first.manifest.runtimeId);
  assert.notEqual(changed.sha256, first.sha256);

  const diff = comparePlatformManifests(first.manifest, changed.manifest);
  assert.equal(diff.ok, false);
  assert.match(diff.differences[0] ?? '', /changed file: \/_tendril\/sdk\/kit-verified-page\.mjs/);

  assert.throws(() => parsePlatformManifest(first.bytes, { expectedSha256: '0'.repeat(64) }), /SHA-256 mismatch/);
  assert.throws(() => parsePlatformManifest(JSON.stringify(first.manifest, null, 2)), /canonically/);
});

test('expectedPlatformFile resolves exact paths, sdk aliases, keyed page bases and optional resources', () => {
  const { manifest } = sampleManifest();
  assert.equal(expectedPlatformFile(manifest, '/_tendril/sdk/kit-verified-page.mjs')?.sha256, platformDigest('verified-page'));
  assert.equal(
    expectedPlatformFile(manifest, `/_tendril/runtime/${RUNTIME_ID}/sdk/kit-verified-page.mjs`)?.canonicalPath,
    '/_tendril/sdk/kit-verified-page.mjs',
  );
  assert.equal(
    expectedPlatformFile(manifest, `/s/${'a'.repeat(26)}/_tendril/sw.js`, { pageBase: `/s/${'a'.repeat(26)}/` })?.sha256,
    platformDigest('sw'),
  );
  assert.equal(expectedPlatformFile(manifest, `/_tendril/assets/${platformDigest('voice')}/cactus.js`)?.optional, true);
  assert.equal(expectedPlatformFile(manifest, '/_tendril/sdk/../secret.js'), null);

  const servicePaths = platformPathsForOrigin(manifest, 'service').map(p => p.requestPath);
  assert.ok(servicePaths.includes('/verify/'));
  assert.ok(!servicePaths.includes('/_tendril/sw.js'));
  const pagePaths = platformPathsForOrigin(manifest, 'page', { pageBase: `/s/${'a'.repeat(26)}/` }).map(p => p.requestPath);
  assert.ok(pagePaths.includes(`/s/${'a'.repeat(26)}/_tendril/sw.js`));
  assert.ok(!pagePaths.includes('/verify/'));
});

test('verifyVerifiedDocument accepts an authentic verified page and rejects injected code or loosened CSP', () => {
  const { manifest } = sampleManifest();
  const cfgScript = `window.__TENDRIL__=${JSON.stringify({ id: 'abcdefghijkl', version: 1 })};`;
  const html =
    `<!doctype html><html lang="en"><head>` +
    `<script>${cfgScript}</script>` +
    `<script>${RUNTIME_RETRY_CODE}</script>` +
    `<script defer data-tendril-runtime src="/_tendril/runtime/${RUNTIME_ID}/tendril.js"></script>` +
    `<script>${REMOVAL_GATE_CODE}</script>` +
    `<meta charset="utf-8"><title>Board</title></head>` +
    `<body><div id="app"></div><script type="module" src="/_tendril/sdk/kit-verified-page.mjs"></script></body></html>`;
  const csp = [
    `default-src 'none'`,
    `script-src ${ORIGIN}/_tendril/sdk/ ${ORIGIN}/_tendril/runtime/ 'wasm-unsafe-eval' ${cspSha256(cfgScript)} ${cspSha256(RUNTIME_RETRY_CODE)} ${cspSha256(REMOVAL_GATE_CODE)}`,
    `worker-src ${ORIGIN}/_tendril/sdk/ ${ORIGIN}/_tendril/runtime/ ${ORIGIN}/_tendril/sw.js`,
    `base-uri 'self'`,
    `frame-ancestors 'none'`,
  ].join('; ');

  const ok = verifyVerifiedDocument(html, csp, ORIGIN, '/', manifest);
  assert.equal(ok.ok, true, ok.problems.join('\n'));
  assert.equal(ok.verifiedPage, true);

  // The visit that signs in has one more script, first of all, and only that one
  const visit = (code: string) => verifyVerifiedDocument(html.replace('<head>', () => `<head><script>${code}</script>`), csp.replace('script-src ', () => `script-src ${cspSha256(code)} `), ORIGIN, '/', manifest);
  const clean = (address: string) => `history.replaceState(history.state,"",${address}+location.hash)`;
  const signIn = visit(clean('"/?a=$&"'));
  assert.deepEqual([signIn.problems, signIn.inlineScripts[0]], [[], 'sign-in']);
  for (const code of [clean('"//evil.example/"'), clean('"/"+evil()+"/"'), clean('"/"') + ';evil()']) assert.equal(visit(code).ok, false);
  const late = clean('"/"');
  assert.equal(verifyVerifiedDocument(html.replace('</body>', `<script>${late}</script></body>`), csp.replace('script-src ', `script-src ${cspSha256(late)} `), ORIGIN, '/', manifest).ok, false);

  // Tampered inline script (e.g. a dishonest host trying to inject code into window.__TENDRIL__)
  const injectedCfg = `window.__TENDRIL__={};evil();`;
  const evilHtml = html.replace(cfgScript, injectedCfg);
  const evilCsp = csp.replace(cspSha256(cfgScript), cspSha256(injectedCfg));
  const bad1 = verifyVerifiedDocument(evilHtml, evilCsp, ORIGIN, '/', manifest);
  assert.equal(bad1.ok, false);
  assert.ok(bad1.problems.some(p => /not pure JSON/i.test(p)));

  // Extra unrecognized inline script
  const extraCode = `alert(1)`;
  const bad2 = verifyVerifiedDocument(html.replace('</body>', `<script>${extraCode}</script></body>`), csp.replace('script-src ', `script-src ${cspSha256(extraCode)} `), ORIGIN, '/', manifest);
  assert.equal(bad2.ok, false);
  assert.ok(bad2.problems.some(p => /Unrecognized inline script/i.test(p)));

  // Unexpected external script
  const bad3 = verifyVerifiedDocument(html.replace('</body>', `<script src="/evil.js"></script></body>`), csp, ORIGIN, '/', manifest);
  assert.equal(bad3.ok, false);
  assert.ok(bad3.problems.some(p => /Unexpected external script/i.test(p)));

  // Inline event handler
  const bad4 = verifyVerifiedDocument(html.replace('<div id="app">', '<div id="app" onclick="evil()">'), csp, ORIGIN, '/', manifest);
  assert.equal(bad4.ok, false);
  assert.ok(bad4.problems.some(p => /Inline event handler/i.test(p)));

  // Loosened CSP
  const bad5 = verifyVerifiedDocument(html, csp.replace("script-src ", "script-src 'unsafe-inline' "), ORIGIN, '/', manifest);
  assert.equal(bad5.ok, false);
  assert.ok(bad5.problems.some(p => /CSP script-src/i.test(p)));
});
