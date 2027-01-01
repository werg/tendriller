// The document of a verified page (docs/VERIFIED_PAGES.md), and what may run at its address. Its author
// publishes no code for the browser: the document, the script in it and the Worker are the platform's, and
// the app comes from the page's log, which took it only with its proof. So whatever writes to the log from
// such a page is that app.
import { brandImgSrc } from "./brand";
import { escapeHtml } from "./escape";

/** A publication that has this file is a verified page's. */
export const VERIFIED_FILE = "tendriller-verified.json";
const DATA = /\.(?:json|png|jpe?g|webp|gif|avif|woff2)$/iu;

/** Why these files can't be a verified page's publication, or null. Nothing in it may be a document or a script of its own. */
export function notVerifiable(paths: Iterable<string>, entry: string): string | null {
  for (const path of paths) if (path !== entry && !DATA.test(path)) return `A verified page has no code or documents of its own, but this publication has ${path}`;
  return null;
}

export const verifiedDocument = (title: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
  `<link rel="preload" href="./configuration.json" as="fetch" crossorigin="use-credentials"></head>` +
  `<body style="margin:0"><div id="app" class="ui"></div><script type="module" src="/_tendril/sdk/kit-verified-page.mjs"></script></body></html>`;

const digestOf = async (code: string): Promise<string> =>
  `'sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)))))}'`;

/** The policy of a document into which the router writes one more script of the platform's. A policy that names no scripts stays as it is. */
export const alsoAllowing = async (policy: string, code: string): Promise<string> =>
  /script-src https?:/u.test(policy) ? policy.replace("script-src ", `script-src ${await digestOf(code)} `) : policy;

/**
 * For the document as it is served: scripts and Workers are the platform's files at this origin and the ones
 * written into the document, each by its digest. A file that somebody could upload is at another path.
 */
export async function verifiedPolicy(html: string, origin: string, base: string): Promise<string> {
  const inline = await Promise.all([...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(([, code]) => digestOf(code ?? "")));
  const platform = `${origin}/_tendril/sdk/ ${origin}/_tendril/runtime/`;
  return [`default-src 'none'`, `script-src ${platform} 'wasm-unsafe-eval' ${inline.join(" ")}`, `worker-src ${platform} ${origin}${base}_tendril/sw.js`,
    `connect-src 'self'`, `img-src 'self' data: blob:${brandImgSrc()}`, `style-src 'self' 'unsafe-inline'`, `font-src 'self' data:`, `manifest-src 'self'`,
    `form-action 'self'`, `base-uri 'self'`, `frame-ancestors 'none'`].join("; ");
}

/** For any other document at the address of a verified page, such as an earlier version of it: it runs apart, and reaches neither the page nor what the device keeps for it. */
export const APART = "sandbox allow-scripts allow-forms allow-popups";
