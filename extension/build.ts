#!/usr/bin/env node
// Builds the extension into `extension/dist/firefox` and `extension/dist/chrome`.
// TENDRIL_RELEASE_CHANNEL_LOG_ID and TENDRIL_RELEASE_CHANNEL_URL, as the CLI reads them, become the built-in pin.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build, type Plugin } from 'esbuild';
import { normalizeReleaseChannelSource } from '../contract/release-channel.ts';
import { assertNoCompiler, noContinuationCompiler } from '../scripts/lib/no-compiler.ts';
import { DEFAULT_HOSTS } from './src/settings.ts';

const root = resolve(import.meta.dirname, '..');
const here = import.meta.dirname;
const { TENDRIL_RELEASE_CHANNEL_LOG_ID: logId, TENDRIL_RELEASE_CHANNEL_URL: logUrl } = process.env;
if (Boolean(logId) !== Boolean(logUrl)) throw Error('Set both TENDRIL_RELEASE_CHANNEL_LOG_ID and TENDRIL_RELEASE_CHANNEL_URL, or neither.');
const release = logId ? normalizeReleaseChannelSource({ logId, logUrl }) : null;
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
/** `0.3.0-rc.17` is `0.3.0.17` to browsers, which take numbers only. */
const numbers = version.replace(/-[a-z]+\.?/u, '.').replace(/\.$/u, '');

const common = {
  name: 'Tendriller code check',
  description: 'Checks the code that Tendriller hosts serve against the signed release log, and says so in the toolbar.',
  version: numbers,
  icons: { 64: 'icon-64.png', 192: 'icon-192.png' },
};
const button = { default_icon: 'icon-64.png', default_title: 'Tendriller code check', default_popup: 'popup.html' };
const permissions = ['webRequest', 'webNavigation', 'scripting', 'storage', 'alarms'];
const optional = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'];
const policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'";
const logHost = release ? [`${new URL(release.logUrl).protocol}//${new URL(release.logUrl).hostname}/*`] : [];
const hosts = [...new Set([...DEFAULT_HOSTS, ...logHost])];

const manifests = {
  // Version 2 has a background page that never sleeps: what was held back in it is never let go unchecked
  firefox: {
    manifest_version: 2, ...common, browser_action: button,
    permissions: [...permissions, 'webRequestBlocking', ...hosts], optional_permissions: optional,
    background: { page: 'background.html' }, options_ui: { page: 'options.html', open_in_tab: true }, content_security_policy: policy,
    browser_specific_settings: { gecko: { id: 'code-check@tendriller.dev', strict_min_version: '128.0', data_collection_permissions: { required: ['none'] } } },
  },
  chrome: {
    manifest_version: 3, ...common, version_name: version, action: button, minimum_chrome_version: '120',
    permissions, host_permissions: hosts, optional_host_permissions: optional,
    background: { service_worker: 'background.js', type: 'module' }, options_ui: { page: 'options.html', open_in_tab: true },
    content_security_policy: { extension_pages: policy },
  },
} as const;

/** Chronolog's entries name Node modules that no browser reaches. */
const noNode: Plugin = {
  name: 'no-node',
  setup(builder) {
    builder.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, namespace: 'no-node' }));
    builder.onLoad({ filter: /.*/, namespace: 'no-node' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
  },
};

for (const [browser, manifest] of Object.entries(manifests)) {
  const out = join(here, 'dist', browser);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: { background: join(here, `src/${browser}.ts`), popup: join(here, 'src/popup.ts'), options: join(here, 'src/options.ts') },
    outdir: out,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: browser === 'firefox' ? 'firefox128' : 'chrome120',
    // Chrome's service worker may not import anything later, so there it is one file
    splitting: browser === 'firefox',
    chunkNames: 'chunks/[name]-[hash]',
    minifySyntax: true,
    minifyWhitespace: true,
    define: { __RELEASE_LOG__: JSON.stringify(release) },
    plugins: [noNode, noContinuationCompiler],
    logLevel: 'warning',
  });
  assertNoCompiler([out], root);
  for (const page of ['popup.html', 'options.html', 'style.css', ...(browser === 'firefox' ? ['background.html'] : [])]) copyFileSync(join(here, 'pages', page), join(out, page));
  for (const size of [64, 192]) copyFileSync(join(root, `docs/assets/tendriller-icon-${size}.png`), join(out, `icon-${size}.png`));
  copyFileSync(join(root, 'node_modules/@chronolog/peer-session/wasm/quickjs.wasm'), join(out, 'quickjs.wasm'));
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}
console.log(`Built extension/dist/firefox and extension/dist/chrome${release ? '' : ', with no release log pinned'}.`);
