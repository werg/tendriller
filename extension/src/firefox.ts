// Firefox: every response that carries code is held back until its bytes, as the page would get them, are
// found to be the signed ones. What doesn't match never reaches the page.
import { Background, header } from './background.ts';
import { checkDocument, claimsPlatform, pageBase, plain } from './documents.ts';
import { compareFile, fileName, isCode, platformPath } from './files.ts';
import { gather, pass } from './gather.ts';
import type { DocumentCheck } from './verdict.ts';
import { api } from './webext.ts';
import type { Blocking, RequestDetails, StreamFilter } from './webext.ts';

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const STRICT: readonly DocumentCheck['kind'][] = ['verified-page', 'approval-window', 'platform-page'];
const BLOCKED = new TextEncoder().encode('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Blocked</title></head><body><h1>Blocked</h1>' +
  '<p>This host served a page that does not run the code of the signed Tendriller release. Nothing of it was run. The Tendriller code check in the toolbar says what was wrong.</p></body></html>');

const background = new Background('bytes');
const { tabs } = background;
/** Requests whose response is held. A revalidated one is announced twice. */
const held = new Set<string>();

async function holdDocument(details: RequestDetails, filter: StreamFilter): Promise<void> {
  const { tabId, requestId, url, type, responseHeaders } = details;
  const main = type === 'main_frame';
  const got = await gather(filter, MAX_DOCUMENT_BYTES);
  if (!got) { if (main) tabs.judged(tabId, requestId, plain('unseen')); return; }
  let html: string | null = null;
  try { if (got.whole) html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(got.bytes); } catch { /* no document of the platform */ }
  let document = plain('ordinary');
  let platformId: string | undefined;
  if (html !== null && claimsPlatform(url, html)) {
    const served = {
      url, html, csp: header(responseHeaders, 'content-security-policy'), contentType: header(responseHeaders, 'content-type'), link: header(responseHeaders, 'link'),
    };
    const compared = await background.release.compare(({ manifest }) => checkDocument(served, manifest), check => check.problems.length === 0);
    if (compared) ({ result: document, platformId } = compared);
    else document = { ...plain('verified-page'), doubts: ['There was no signed release to compare the document with.'] };
  }
  const blocked = document.problems.length > 0;
  if (main) tabs.judged(tabId, requestId, document, platformId);
  else if (blocked) tabs.file(tabId, new URL(url).pathname, 'differs', platformId);
  pass(filter, blocked ? { bytes: BLOCKED, whole: true } : got);
}

async function holdFile(details: RequestDetails, filter: StreamFilter): Promise<void> {
  const { origin, pathname } = new URL(details.url);
  const got = await gather(filter, MAX_FILE_BYTES);
  const document = details.tabId >= 0 ? await tabs.documentOf(details.tabId) : plain('ordinary');
  const strict = STRICT.includes(document.kind);
  const compared = got && await background.release.compare(
    ({ manifest }) => ({ state: compareFile(manifest, pathname, got.bytes), name: fileName(manifest, pathname) }),
    ({ state }) => state === 'matches' || (state === 'unlisted' && !strict),
  );
  const state = compared?.result.state ?? 'unread';
  if (strict || state === 'matches' || state === 'differs') {
    for (const tabId of details.tabId >= 0 ? [details.tabId] : tabs.at(origin)) tabs.file(tabId, compared?.result.name ?? pathname, state, compared?.platformId);
  }
  if (!got) return;
  if (state === 'differs' || (state === 'unlisted' && strict)) filter.close();
  else pass(filter, got);
}

/**
 * A verified page's service worker would answer later loads from its own storage, where nothing can be
 * read on the way. So it isn't installed while this extension checks the page.
 */
function isServiceWorkerOfVerified(url: URL): boolean {
  const base = pageBase(url.pathname);
  return url.pathname === `${base}_tendril/sw.js` && tabs.at(url.origin).some(tabId => {
    const page = tabs.get(tabId);
    return page?.document.kind === 'verified-page' && pageBase(new URL(page.url).pathname) === base;
  });
}

function received(details: RequestDetails): Blocking {
  const { requestId, tabId, type, statusCode = 0, method } = details;
  if (!background.ours(details.url) || held.has(requestId) || (statusCode >= 300 && statusCode < 400)) return {};
  const url = new URL(details.url);
  const contentType = header(details.responseHeaders, 'content-type');
  const main = type === 'main_frame';
  let hold: typeof holdFile;
  if (main || type === 'sub_frame') {
    if (statusCode === 204 || statusCode === 205) { tabs.abort(tabId, requestId); return {}; }
    if (!/^text\/html\b/iu.test(contentType?.trim() ?? '')) {
      if (main) tabs.judged(tabId, requestId, plain('ordinary'));
      return {};
    }
    hold = holdDocument;
  } else {
    // A script or a Worker doesn't run from an answer that failed
    if (method !== 'GET' || statusCode < 200 || statusCode > 299) return {};
    if (isServiceWorkerOfVerified(url)) return { cancel: true };
    const elsewhere = !platformPath(url.pathname);
    if (elsewhere && (tabId < 0 || !isCode(type, contentType) || tabs.known(tabId)?.kind === 'ordinary')) return {};
    hold = holdFile;
  }
  let filter: StreamFilter;
  try { filter = api.webRequest.filterResponseData!(requestId); } catch { return { cancel: true }; }
  held.add(requestId);
  hold(details, filter).catch(() => {
    // Whatever went wrong here, nothing unchecked goes on to the page
    if (main) tabs.judged(tabId, requestId, { ...plain('ordinary'), doubts: ['The check itself failed.'] });
    else if (tabId >= 0) tabs.file(tabId, url.pathname, 'unread');
    try { filter.close(); } catch { /* it has ended */ }
  });
  return {};
}

const everything = { urls: ['<all_urls>'] };
api.webRequest.onBeforeRequest.addListener(({ tabId, requestId, url, type }) => {
  if (type === 'main_frame' && tabId >= 0) void background.run(() => {
    if (!background.ours(url)) return;
    background.refresh();
    tabs.begin(tabId, requestId, url);
  });
}, everything);
api.webRequest.onHeadersReceived.addListener(details => background.run(() => received(details)), everything, ['blocking', 'responseHeaders']);
api.webRequest.onCompleted.addListener(({ requestId }) => { held.delete(requestId); }, everything);
api.webRequest.onErrorOccurred.addListener(({ requestId, tabId, type }) => {
  held.delete(requestId);
  if (type === 'main_frame') void background.run(() => tabs.abort(tabId, requestId));
}, everything);
