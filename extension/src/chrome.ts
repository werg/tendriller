// Chrome: an extension can't read the code that a page ran, nor stop it by what it says. This looks at what
// can be seen, the policy that came with the document and the scripts that stand in it, and fetches a second
// copy of each platform file the page loaded. A host could serve the two differently, so the toolbar never
// says "verified" here (`judge`).
import { Background, header } from './background.ts';
import { checkDocument, claimsPlatform, isApproval, plain } from './documents.ts';
import type { ServedDocument } from './documents.ts';
import { compareFile, fileName, isCode, platformPath } from './files.ts';
import { api } from './webext.ts';
import type { RequestDetails } from './webext.ts';

const background = new Background('copy');
const { tabs } = background;
/** What came with the document that each tab is opening. */
const arriving = new Map<number, { requestId: string; url: string; csp: string | null; contentType: string | null }>();

const secondCopy = (url: string): Promise<Response> => fetch(url, { credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(30_000) });

/** Runs in the page's tab, apart from the page's own scripts. */
const readScripts = () => ({
  saved: Boolean(navigator.serviceWorker?.controller),
  html: [...document.querySelectorAll('script')].map(script => script.outerHTML).join(''),
});

async function checkOpened(tabId: number): Promise<void> {
  const arrival = arriving.get(tabId);
  arriving.delete(tabId);
  if (!arrival) return;
  const { requestId, url, csp, contentType } = arrival;
  try {
    const [found] = await api.scripting.executeScript({ target: { tabId }, func: readScripts });
    if (!found?.result || found.result.saved) { tabs.judged(tabId, requestId, plain('unseen')); return; }
    let served: ServedDocument = { url, html: found.result.html, csp, contentType, scriptsOnly: true };
    if (!claimsPlatform(url, served.html)) { tabs.judged(tabId, requestId, plain('ordinary')); return; }
    if (isApproval(url, served.html) || new URL(url).pathname.startsWith('/verify/')) {
      // These are the same for everybody, so a second copy can be compared whole
      const copy = await secondCopy(url);
      served = { url, html: await copy.text(), csp: copy.headers.get('content-security-policy'), contentType: copy.headers.get('content-type'), link: copy.headers.get('link') };
    }
    const compared = await background.release.compare(({ manifest }) => checkDocument(served, manifest), check => check.problems.length === 0);
    tabs.judged(tabId, requestId, compared?.result ?? { ...plain('verified-page'), doubts: ['There was no signed release to compare the document with.'] }, compared?.platformId);
  } catch {
    tabs.judged(tabId, requestId, plain('unseen'));
  }
}

async function checkLoaded({ tabId, url, type, responseHeaders }: RequestDetails): Promise<void> {
  const { pathname } = new URL(url);
  if (!platformPath(pathname) && !isCode(type, header(responseHeaders, 'content-type'))) return;
  const { kind } = await tabs.documentOf(tabId);
  const strict = kind !== 'ordinary' && kind !== 'unseen';
  if (!strict && !platformPath(pathname)) return;
  const bytes = await secondCopy(url).then(async copy => (copy.ok ? new Uint8Array(await copy.arrayBuffer()) : null)).catch(() => null);
  const compared = bytes && await background.release.compare(
    ({ manifest }) => ({ state: compareFile(manifest, pathname, bytes), name: fileName(manifest, pathname) }),
    ({ state }) => state === 'matches' || (state === 'unlisted' && !strict),
  );
  const state = compared?.result.state ?? 'unread';
  if (strict || state === 'matches' || state === 'differs') tabs.file(tabId, compared?.result.name ?? pathname, state, compared?.platformId);
}

const everything = { urls: ['<all_urls>'] };
api.webRequest.onBeforeRequest.addListener(({ tabId, requestId, url, type }) => {
  if (type === 'main_frame' && tabId >= 0) void background.run(() => {
    if (!background.ours(url)) return;
    background.refresh();
    tabs.begin(tabId, requestId, url);
  });
}, everything);
api.webRequest.onHeadersReceived.addListener(({ tabId, requestId, url, type, responseHeaders }) => {
  if (type === 'main_frame') void background.run(() => {
    if (background.ours(url)) arriving.set(tabId, { requestId, url, csp: header(responseHeaders, 'content-security-policy'), contentType: header(responseHeaders, 'content-type') });
  });
}, everything, ['responseHeaders']);
api.webNavigation.onDOMContentLoaded.addListener(({ tabId, frameId }) => {
  if (frameId === 0) void background.run(() => checkOpened(tabId));
});
api.webRequest.onCompleted.addListener(details => {
  const { tabId, type, method, statusCode } = details;
  if (tabId < 0 || type === 'main_frame' || type === 'sub_frame' || method !== 'GET' || statusCode !== 200) return;
  void background.run(() => (background.ours(details.url) ? checkLoaded(details) : undefined));
}, everything, ['responseHeaders']);
api.webRequest.onErrorOccurred.addListener(({ requestId, tabId, type }) => {
  if (type === 'main_frame') void background.run(() => tabs.abort(tabId, requestId));
}, everything);
api.tabs.onRemoved.addListener(tabId => { arriving.delete(tabId); });
