import { APPROVAL_DOCUMENT, APPROVAL_PATH } from '../../contract/approval-document.ts';
import { buildPlatformManifest, cspSha256, inlineScriptDigests, platformDigest } from '../../contract/platform-manifest.ts';
import { PLATFORM_INLINE_SCRIPTS, REMOVAL_GATE_CODE, RUNTIME_RETRY_CODE } from '../../contract/platform-scripts.ts';
import { VERIFIED_BODY } from '../src/documents.ts';

export const RUNTIME_ID = 'b'.repeat(64);
export const PAGE = 'https://abcdefghijkl.tendriller.site';
export const SERVICE = 'https://tendriller.dev';
export const RUNTIME = `/_tendril/runtime/${RUNTIME_ID}/tendril.js`;
export const PAGE_SCRIPT = '/_tendril/sdk/kit-verified-page.mjs';
export const PAGE_WORKER = '/_tendril/sdk/kit-verified-worker.mjs';
export const WINDOW_SCRIPT = '/_tendril/sdk/kit-approval-window.mjs';

export const BODIES: Readonly<Record<string, string>> = {
  [RUNTIME]: 'console.log("tendril");\n',
  [PAGE_SCRIPT]: 'export const page = 1;\n',
  [PAGE_WORKER]: 'export const worker = 1;\n',
  [WINDOW_SCRIPT]: 'export const approve = 1;\n',
  [APPROVAL_PATH]: APPROVAL_DOCUMENT,
  '/_tendril/sw.js': 'self.addEventListener("fetch", () => {});\n',
  '/verify/': '<!doctype html><title>Verify</title><script type="module" src="verifier.mjs"></script>\n',
  '/verify/verifier.mjs': 'export const verify = 1;\n',
};

export const platform = (bodies = BODIES, version = '0.3.0') => buildPlatformManifest({
  version, contract: 3, sourceCommit: 'a'.repeat(40), runtimeId: RUNTIME_ID,
  inlineScripts: inlineScriptDigests(PLATFORM_INLINE_SCRIPTS),
  aliases: { [`/_tendril/runtime/${RUNTIME_ID}/sdk/`]: '/_tendril/sdk/' },
  files: Object.fromEntries(Object.entries(bodies).map(([path, text]) => [path, {
    sha256: platformDigest(text), size: new TextEncoder().encode(text).byteLength, type: text.startsWith('<!doctype html>') ? 'text/html; charset=utf-8' : 'text/javascript',
  }])),
});

/** A verified page as the host serves it, with more in its head or other scripts if a test asks. */
export function verifiedPage({ head = '', first = '', body = VERIFIED_BODY, base = '/' } = {}) {
  const config = `window.__TENDRIL__=${JSON.stringify({ id: 'abcdefghijkl', base })};`;
  const scripts = [...(first ? [first] : []), config, RUNTIME_RETRY_CODE, REMOVAL_GATE_CODE];
  const html = `<!doctype html><html lang="en"><head>${first ? `<script>${first}</script>` : ''}<base href="${base}">` +
    `<link rel="manifest" href="${base}_tendril/manifest.webmanifest" crossorigin="use-credentials"><script>${config}</script><script>${RUNTIME_RETRY_CODE}</script>` +
    `<script defer data-tendril-runtime src="${RUNTIME}"></script><script>${REMOVAL_GATE_CODE}</script>${head}<meta charset="utf-8"><title>A page</title></head>${body}`;
  const csp = [`default-src 'none'`,
    `script-src ${first ? `${cspSha256(first)} ` : ''}${PAGE}/_tendril/sdk/ ${PAGE}/_tendril/runtime/ 'wasm-unsafe-eval' ${scripts.slice(first ? 1 : 0).map(cspSha256).join(' ')}`,
    `worker-src ${PAGE}/_tendril/sdk/ ${PAGE}/_tendril/runtime/ ${PAGE}${base}_tendril/sw.js`, `base-uri 'self'`, `frame-ancestors 'none'`].join('; ');
  return { url: `${PAGE}${base}`, html, csp, contentType: 'text/html; charset=utf-8' };
}
