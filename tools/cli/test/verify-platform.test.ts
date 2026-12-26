import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  PLATFORM_RELEASE_KEY,
  buildPlatformManifest,
  cspSha256,
  inlineScriptDigests,
} from '@tendriller/core/platform-manifest';
import { PLATFORM_INLINE_SCRIPTS, REMOVAL_GATE_CODE, RUNTIME_RETRY_CODE } from '@tendriller/core/platform-scripts';
import { verifyPlatformCommand } from '../lib/verify-platform.ts';
import { releaseChannelFixture } from './fixtures/release-channel.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

const COMMIT = '1'.repeat(40);
const RUNTIME_ID = '2'.repeat(64);
const SERVICE_ORIGIN = 'https://service.example';
const PAGE_ORIGIN = 'https://abcdefghijkl.pages.example';

function makePlatform() {
  const bodies = new Map([
    [`/_tendril/runtime/${RUNTIME_ID}/tendril.js`, 'console.log("tendril");\n'],
    [`/_tendril/runtime/${RUNTIME_ID}/wasm/quickjs-ng.wasm`, 'fake-qjs-wasm'],
    ['/_tendril/sdk/kit-verified-page.mjs', 'export const page = "verified";\n'],
    ['/_tendril/sdk/kit-verified-worker.mjs', 'export const worker = "verified";\n'],
    ['/_tendril/sw.js', 'self.addEventListener("fetch", () => {});\n'],
    ['/_tendril/receipt-verifier.wasm', 'fake-verifier-wasm'],
    ['/_tendril/receipt-verifier-metered.wasm', 'fake-verifier-wasm'],
    ['/verify/', '<!doctype html><title>Verify</title>\n'],
    ['/verify/verifier.mjs', 'export const verify = true;\n'],
  ]);
  const files = Object.fromEntries(
    [...bodies.entries()].map(([path, text]) => [
      path,
      {
        sha256: sha256(text),
        size: Buffer.byteLength(text),
        type: path.endsWith('.wasm') ? 'application/wasm' : path.endsWith('/') ? 'text/html; charset=utf-8' : 'text/javascript',
        ...(path.startsWith('/verify/') ? { origins: 'service' as const } : {}),
        ...(path === '/_tendril/sw.js' || path.startsWith('/_tendril/receipt-verifier') ? { origins: 'page' as const } : {}),
      },
    ]),
  );
  const built = buildPlatformManifest({
    version: '0.3.0-rc.17',
    contract: 3,
    sourceCommit: COMMIT,
    runtimeId: RUNTIME_ID,
    inlineScripts: inlineScriptDigests(PLATFORM_INLINE_SCRIPTS),
    aliases: { [`/_tendril/runtime/${RUNTIME_ID}/sdk/`]: '/_tendril/sdk/' },
    files,
  });
  return { built, bodies };
}

function makeVerifiedPageResponse(origin: string, runtimeId: string) {
  const cfg = `window.__TENDRIL__=${JSON.stringify({ id: 'abcdefghijkl', version: 1 })};`;
  const html =
    `<!doctype html><html lang="en"><head>` +
    `<script>${cfg}</script>` +
    `<script>${RUNTIME_RETRY_CODE}</script>` +
    `<script defer data-tendril-runtime src="/_tendril/runtime/${runtimeId}/tendril.js"></script>` +
    `<script>${REMOVAL_GATE_CODE}</script>` +
    `<meta charset="utf-8"><title>Verified</title></head>` +
    `<body><div id="app"></div><script type="module" src="/_tendril/sdk/kit-verified-page.mjs"></script></body></html>`;
  const csp = [
    `default-src 'none'`,
    `script-src ${origin}/_tendril/sdk/ ${origin}/_tendril/runtime/ 'wasm-unsafe-eval' ${cspSha256(cfg)} ${cspSha256(RUNTIME_RETRY_CODE)} ${cspSha256(REMOVAL_GATE_CODE)}`,
    `worker-src ${origin}/_tendril/sdk/ ${origin}/_tendril/runtime/ ${origin}/_tendril/sw.js`,
    `base-uri 'self'`,
    `frame-ancestors 'none'`,
  ].join('; ');
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp } });
}

test('tendril verify checks live service and verified page against the signed release log CAS and catches tampering', async t => {
  const { built, bodies } = makePlatform();
  const channel = await releaseChannelFixture();
  const treeRoot = await channel.publishContent(built.bytes);
  await channel.publish({
    [PLATFORM_RELEASE_KEY]: {
      version: built.manifest.version,
      commitSha: COMMIT,
      sha256: built.sha256,
      treeRoot,
      urls: [`https://github.com/werg/tendriller/releases/download/source-${COMMIT}/platform-manifest.json`],
      seq: 1,
      publishedAtMs: Date.now(),
      security: 'normal',
      revoked: false,
    },
  });

  const overrides = new Map<string, string>();
  let pageDocOverride: (() => Response) | null = null;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://releases.example') return channel.fetch(input, init);
    if (url.pathname === '/api/readiness' && url.origin === SERVICE_ORIGIN) {
      return Response.json({
        schemaVersion: 1,
        serviceOrigin: SERVICE_ORIGIN,
        build: { coreRelease: built.manifest.version, runtimeId: RUNTIME_ID, platformId: built.sha256, sourceCommit: COMMIT },
      });
    }
    if (url.pathname === '/_tendril/platform-manifest.json') {
      const body = overrides.get('/_tendril/platform-manifest.json') ?? built.text;
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.origin === PAGE_ORIGIN && url.pathname === '/') {
      return pageDocOverride ? pageDocOverride() : makeVerifiedPageResponse(PAGE_ORIGIN, RUNTIME_ID);
    }
    const served = overrides.get(url.pathname) ?? bodies.get(url.pathname);
    if (served !== undefined) return new Response(served, { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const flags = { 'channel-log-id': channel.source.logId, 'channel-url': channel.source.logUrl };
  const workspace = { paths: { agent: tempDir(t, 'verify-platform-state-') } };

  // Refuse to verify without a pinned release log or --manifest
  await assert.rejects(
    verifyPlatformCommand([SERVICE_ORIGIN], {}, { fetcher, env: {}, workspace }),
    (err: Error & { code?: string; exit?: number }) => err.code === 'release_channel_unconfigured' && err.exit === 64,
  );

  // Authentic service origin passes (manifest fetched directly from release log CAS!)
  const svcReport = await verifyPlatformCommand([SERVICE_ORIGIN], flags, { fetcher, env: {}, workspace });
  assert.equal(svcReport.ok, true);
  assert.ok(svcReport.remote);
  assert.equal(svcReport.remote.originKind, 'service');
  assert.equal(svcReport.remote.manifestSource, 'release-log-cas');
  assert.equal(svcReport.remote.mismatchedFiles.length, 0);
  assert.equal(svcReport.remote.missingFiles.length, 0);

  // Authentic verified page origin passes including HTML document & CSP check
  const pageReport = await verifyPlatformCommand([`${PAGE_ORIGIN}/`], { ...flags, 'require-verified-page': true }, { fetcher, env: {}, workspace });
  assert.equal(pageReport.ok, true);
  assert.ok(pageReport.remote?.document);
  assert.equal(pageReport.remote.originKind, 'page');
  assert.equal(pageReport.remote.document.verifiedPage, true);
  assert.equal(pageReport.remote.document.ok, true);

  // Tamper 1 byte of kit-verified-page.mjs: caught immediately!
  overrides.set('/_tendril/sdk/kit-verified-page.mjs', 'export const page = "evil!";\n');
  await assert.rejects(
    verifyPlatformCommand([`${PAGE_ORIGIN}/`], flags, { fetcher, env: {}, workspace }),
    (err: Error & { code?: string }) => err.code === 'PLATFORM_VERIFICATION_FAILED' && /kit-verified-page\.mjs/.test(err.message),
  );
  overrides.clear();

  // Tamper the verified page's HTML with an injected script: caught immediately!
  pageDocOverride = () => new Response(
    `<!doctype html><script>evil()</script><script type="module" src="/_tendril/sdk/kit-verified-page.mjs"></script>`,
    { status: 200, headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" } },
  );
  await assert.rejects(
    verifyPlatformCommand([`${PAGE_ORIGIN}/`], { ...flags, 'require-verified-page': true }, { fetcher, env: {}, workspace }),
    (err: Error & { code?: string }) => err.code === 'PLATFORM_VERIFICATION_FAILED',
  );
  pageDocOverride = null;

  // Compare a local reproducible build directory against the signed release log
  const buildDir = tempDir(t, 'verify-build-');
  const body = (path: string) => bodies.get(path) ?? '';
  await mkdir(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'wasm'), { recursive: true });
  await mkdir(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'sdk'), { recursive: true });
  await mkdir(join(buildDir, 'server/public/verify'), { recursive: true });
  await writeFile(join(buildDir, 'server/public/_tendril/platform-manifest.json'), built.text);
  await writeFile(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'tendril.js'), body(`/_tendril/runtime/${RUNTIME_ID}/tendril.js`));
  await writeFile(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'wasm/quickjs-ng.wasm'), body(`/_tendril/runtime/${RUNTIME_ID}/wasm/quickjs-ng.wasm`));
  await writeFile(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'sdk/kit-verified-page.mjs'), body('/_tendril/sdk/kit-verified-page.mjs'));
  await writeFile(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'sdk/kit-verified-worker.mjs'), body('/_tendril/sdk/kit-verified-worker.mjs'));
  await writeFile(join(buildDir, 'server/public/_tendril/sw.js'), body('/_tendril/sw.js'));
  await writeFile(join(buildDir, 'server/public/verify/index.html'), body('/verify/'));
  await writeFile(join(buildDir, 'server/public/verify/verifier.mjs'), body('/verify/verifier.mjs'));
  await writeFile(join(buildDir, 'server/public/verify/receipt-verifier.wasm'), body('/_tendril/receipt-verifier.wasm'));

  const buildReport = await verifyPlatformCommand([], { ...flags, 'compare-build': buildDir }, { fetcher, env: {}, workspace });
  assert.equal(buildReport.ok, true);
  assert.ok(buildReport.localBuild);
  assert.equal(buildReport.localBuild.ok, true);

  // Modify one local built file on disk: --compare-build catches it!
  await writeFile(join(buildDir, 'server/public/_tendril/runtime', RUNTIME_ID, 'sdk/kit-verified-page.mjs'), 'altered');
  await assert.rejects(
    verifyPlatformCommand([], { ...flags, 'compare-build': buildDir }, { fetcher, env: {}, workspace }),
    (err: Error & { code?: string }) => err.code === 'PLATFORM_VERIFICATION_FAILED' && /kit-verified-page\.mjs/.test(err.message),
  );
});
