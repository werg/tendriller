// The document of the approval window (server/src/approval-window.ts) as fixed bytes, the same on every host and
// in every response, so that the signed platform inventory lists it and a browser can check it by its hash.
import { cspSha256 } from './platform-manifest.ts';

export const APPROVAL_PATH = '/passkey/approve';
/** The module it loads, below `/_tendril/sdk/`. */
export const APPROVAL_MODULE = 'kit-approval-window.mjs';

const STYLE = `:root{color-scheme:light dark}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
main{box-sizing:border-box;max-width:42rem;margin:0 auto;padding:1.5rem}h1,h2{font-size:1.4rem;line-height:1.25;margin:.75rem 0 1rem;overflow-wrap:anywhere}
dt{font-weight:600;opacity:.75;font-size:.875rem}dd{margin:0 0 .75rem;overflow-wrap:anywhere}blockquote{margin:.25rem 0 1rem;padding-left:.75rem;border-left:3px solid GrayText}
button{min-height:44px;margin:.75rem .5rem 0 0;padding:.5em 1.1em;border:1px solid GrayText;border-radius:.5em;background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}
button:first-of-type{background:#2f5ec4;border-color:#2f5ec4;color:#fff}button:disabled{opacity:.6;cursor:progress}button:focus-visible{outline:3px solid #f0a020;outline-offset:2px}`;

export const APPROVAL_DOCUMENT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="robots" content="noindex"><title>Approve</title><link rel="icon" href="data:,"><style>${STYLE}</style></head>` +
  `<body><main></main><script type="module" src="/_tendril/sdk/${APPROVAL_MODULE}"></script></body></html>`;

/**
 * Its policy. `scripts` is where its modules come from: on a host of its own `'self'`, since such a host serves
 * nothing but listed files; on the service's origin the SDK's folder alone.
 */
export const approvalPolicy = (scripts = "'self'"): string =>
  `default-src 'none'; script-src ${scripts} 'wasm-unsafe-eval'; worker-src 'none'; style-src ${cspSha256(STYLE)}; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** Its other headers. No Cross-Origin-Opener-Policy: the window and the page that opened it have to reach each other. */
export const APPROVAL_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'X-Robots-Tag': 'noindex, nofollow',
};
