// The approval window (`GET /passkey/approve` on the service origin): where somebody's passkey signs what a page
// asks of it, such as a payment on a verified page (docs/VERIFIED_PAGES.md). The page opens it in a click and gets
// a signature, never the key. What it shows is read from the bytes that are signed, by code that this host
// signs with its release like every platform file (`tendril verify`).
//
// It is on the origin of the passkey broker, so one passkey does for both, and no page's code ever runs there.
// The document holds no data and makes no requests.
const SCRIPT = "/_tendril/sdk/kit-approval-window.mjs";
const STYLE = `:root{color-scheme:light dark}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
main{box-sizing:border-box;max-width:42rem;margin:0 auto;padding:1.5rem}h1,h2{font-size:1.4rem;line-height:1.25;margin:.75rem 0 1rem;overflow-wrap:anywhere}
dt{font-weight:600;opacity:.75;font-size:.875rem}dd{margin:0 0 .75rem;overflow-wrap:anywhere}blockquote{margin:.25rem 0 1rem;padding-left:.75rem;border-left:3px solid GrayText}
button{min-height:44px;margin:.75rem .5rem 0 0;padding:.5em 1.1em;border:1px solid GrayText;border-radius:.5em;background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}
button:first-of-type{background:#2f5ec4;border-color:#2f5ec4;color:#fff}button:disabled{opacity:.6;cursor:progress}button:focus-visible{outline:3px solid #f0a020;outline-offset:2px}`;

/** Serve the window's document. It works only by itself, opened by the page that asks. */
export function approvalWindow(req: Request): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>Approve</title><link rel="icon" href="data:,"><style nonce="${nonce}">${STYLE}</style></head>` +
    `<body><main></main><script type="module" src="${SCRIPT}"></script></body></html>`;
  // No Cross-Origin-Opener-Policy: the window and the page that opened it have to reach each other
  return new Response(req.method === "HEAD" ? null : html, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy": `default-src 'none'; script-src ${new URL(req.url).origin}/_tendril/sdk/ 'wasm-unsafe-eval'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  } });
}
