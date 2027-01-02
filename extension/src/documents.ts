// What a document of a Tendriller host may run. A verified page is judged by the same function as in
// `tendril verify` (`verifyVerifiedDocument`); this adds what only somebody's browser gets to see.
import { APPROVAL_MODULE, APPROVAL_PATH, approvalPolicy } from '../../contract/approval-document.ts';
import { expectedPlatformFile, platformDigest, verifyVerifiedDocument } from '../../contract/platform-manifest.ts';
import type { PlatformManifest } from '../../contract/platform-manifest.ts';
import type { DocumentCheck } from './verdict.ts';

const PAGE_SCRIPT = '/_tendril/sdk/kit-verified-page.mjs';
const PAGE_WORKER = '/_tendril/sdk/kit-verified-worker.mjs';
const WINDOW_SCRIPT = `/_tendril/sdk/${APPROVAL_MODULE}`;
/** All that a verified page's document has after its head (`verifiedDocument` in server/src/verified-page.ts). */
export const VERIFIED_BODY = `<body style="margin:0"><div id="app" class="ui"></div><script type="module" src="${PAGE_SCRIPT}"></script></body></html>`;

/** Whether a document is, or says to be, the approval window. On a host of its own it is at `/` too. */
export const isApproval = (url: string, html: string): boolean => {
  const { pathname } = new URL(url);
  return pathname === APPROVAL_PATH || (pathname === '/' && html.includes(`<script type="module" src="${WINDOW_SCRIPT}"></script>`));
};

export const plain = (kind: DocumentCheck['kind']): DocumentCheck => ({ kind, problems: [], doubts: [], needs: [] });

/** The part of a path that belongs to one page: `/s/<key>/` where pages share an origin, as in `tendril verify`. */
export const pageBase = (pathname: string): string => /^\/s\/[a-z2-7]{26}\//u.exec(pathname)?.[0] ?? '/';

/** Whether a document says to be one that can be checked. For any other, no release is needed to answer. */
export const claimsPlatform = (url: string, html: string): boolean =>
  isApproval(url, html) || new URL(url).pathname.startsWith('/verify/') || html.includes(PAGE_SCRIPT);

export interface ServedDocument {
  readonly url: string;
  readonly html: string;
  /** All Content-Security-Policy headers, joined with commas as `Headers` does. */
  readonly csp: string | null;
  readonly contentType: string | null;
  readonly link?: string | null;
  /** Only the scripts are at hand, as they stand in the open page, and not the text around them. */
  readonly scriptsOnly?: boolean;
}

const scriptSources = (html: string, url: string): string[] =>
  [...html.matchAll(/<script\b[^>]*\ssrc\s*=\s*["']([^"']+)["']/giu)].map(([, src]) => new URL(src ?? '', url).pathname);

function verifiedPage(served: ServedDocument, manifest: PlatformManifest): DocumentCheck {
  const { origin, pathname } = new URL(served.url);
  const { html, csp } = served;
  const { problems, externalScripts } = verifyVerifiedDocument(html, csp, origin, pageBase(pathname), manifest);
  const doubts: string[] = [];
  if (!served.scriptsOnly) {
    // Its policy allows styles of its own, so text or styles around the app could cover or imitate it
    const at = html.search(/<\/head>/iu);
    const head = html.slice(0, at).replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, '');
    const tags = [...head.matchAll(/<(?!!doctype html>|\/title>)([^\s>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/giu)];
    const usual = tags.every(([, name = '', attributes = '']) => /^(?:html|head|title|base|meta|link)$/iu.test(name) && !/http-equiv|stylesheet|\sstyle\s*=/iu.test(attributes));
    if (at < 0 || !usual || html.slice(at + '</head>'.length) !== VERIFIED_BODY) doubts.push('The document has text or styles around the app that this extension does not know.');
    if (/stylesheet/iu.test(served.link ?? '')) doubts.push('The host adds a style sheet to the document.');
  }
  return { kind: 'verified-page', problems, doubts, needs: [...new Set([...externalScripts, PAGE_WORKER])] };
}

/** The approval window: its document is a signed file, and its policy the one that goes with it, on a host of its own or on the service's. */
function approval({ url, html, csp }: ServedDocument, manifest: PlatformManifest): DocumentCheck {
  const problems: string[] = [], doubts: string[] = [];
  if (platformDigest(html) !== expectedPlatformFile(manifest, APPROVAL_PATH)?.sha256) problems.push('The approval window is not the document that was signed.');
  const known = [approvalPolicy(), approvalPolicy(`${new URL(url).origin}/_tendril/sdk/`)];
  const scripts = (policy: string) => /(?:^|;)\s*script-src ([^;,]*)(?:;|$)/u.exec(policy)?.[1]?.trim();
  if (!csp || csp.includes(',') || !known.some(policy => scripts(policy) === scripts(csp))) problems.push('The policy of the approval window allows other scripts.');
  else if (!known.includes(csp)) doubts.push('The policy of the approval window is not as this extension knows it. The extension or the host may be of another release.');
  return { kind: 'approval-window', problems, doubts, needs: [WINDOW_SCRIPT] };
}

/** Judge a served document by the signed release. */
export function checkDocument(served: ServedDocument, manifest: PlatformManifest): DocumentCheck {
  const { pathname } = new URL(served.url);
  const listed = expectedPlatformFile(manifest, pathname);
  let check: DocumentCheck;
  if (isApproval(served.url, served.html)) {
    check = approval(served, manifest);
  } else if (listed) {
    check = {
      kind: 'platform-page', doubts: [], needs: scriptSources(served.html, served.url),
      problems: platformDigest(served.html) === listed.sha256 ? [] : [`${pathname} is not the document that was signed.`],
    };
  } else if (served.html.includes(PAGE_SCRIPT)) {
    check = verifiedPage(served, manifest);
  } else {
    return plain('ordinary');
  }
  // Read in another encoding, the same bytes would be another document
  if (/^text\/html\s*;\s*charset="?utf-8"?$/iu.test(served.contentType?.trim() ?? '')) return check;
  return { ...check, problems: [...check.problems, 'The document is not served as UTF-8 HTML.'] };
}
