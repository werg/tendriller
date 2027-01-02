// The Firefox check against a browser made of plain objects: what reaches the page, and what the toolbar says.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RequestDetails } from '../src/webext.ts';
import { BODIES, PAGE, PAGE_SCRIPT, PAGE_WORKER, RUNTIME, platform, verifiedPage } from './fixture.ts';

type Listener = (...args: never[]) => unknown;
const event = () => {
  const listeners: Listener[] = [];
  return { addListener: (listener: Listener) => { listeners.push(listener); }, fire: (...args: unknown[]) => listeners.map(listener => listener(...args as never[])) };
};
const area = (items: Record<string, unknown> = {}) => ({
  get: async (key: string) => (Object.hasOwn(items, key) ? { [key]: items[key] } : {}),
  set: async (more: Record<string, unknown>) => { Object.assign(items, more); },
  remove: async (key: string) => { delete items[key]; },
});
const { text, sha256 } = platform();
const logId = 'c'.repeat(64);
const badges = new Map<number, string>();
const filters = new Map<string, { ondata: ((e: { data: ArrayBuffer }) => void) | null; onstop: (() => void) | null; out: string; closed: Promise<void> }>();
const webRequest = {
  onBeforeRequest: event(), onHeadersReceived: event(), onCompleted: event(), onErrorOccurred: event(),
  handlerBehaviorChanged: async () => {},
  filterResponseData(requestId: string) {
    let end = () => {};
    const filter = {
      ondata: null, onstop: null, onerror: null, error: '', out: '', closed: new Promise<void>(resolve => { end = resolve; }),
      write(data: Uint8Array) { filter.out += new TextDecoder().decode(data); },
      suspend() {}, close() { end(); }, disconnect() { end(); },
    };
    filters.set(requestId, filter);
    return filter;
  },
};
const webNavigation = { onCommitted: event(), onDOMContentLoaded: event() };
Object.assign(globalThis, { browser: {
  webRequest, webNavigation,
  tabs: { onRemoved: event(), query: async () => [], reload: async () => {} },
  storage: {
    local: area({
      settings: { release: { logId, logUrl: 'https://log.example/_tendril/log' }, hosts: ['https://*.tendriller.site/*'] },
      release: { pin: `${logId} channel/production`, text, sha256, cutTimeMs: 1, readAt: Date.now() },
    }),
    session: area(), onChanged: event(),
  },
  alarms: { create() {}, onAlarm: event() },
  browserAction: { setBadgeText: async (d: { tabId: number; text: string }) => { badges.set(d.tabId, d.text); }, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  runtime: { getURL: (path: string) => path },
} });
await import('../src/firefox.ts');

let count = 0;
/** Serve one response through the extension. Gives what the page gets, or null if the request was cancelled. */
async function serve(details: { tabId: number; type: string; url: string }, body: string, headers: Record<string, string> = {}): Promise<string | null> {
  const requestId = String(++count);
  const request: RequestDetails = { requestId, method: 'GET', frameId: 0, ...details };
  webRequest.onBeforeRequest.fire(request);
  const [answer] = webRequest.onHeadersReceived.fire({ ...request, statusCode: 200, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });
  if ((await answer as { cancel?: boolean }).cancel) return null;
  const filter = filters.get(requestId);
  if (!filter) return body;
  filter.ondata?.({ data: new TextEncoder().encode(body).buffer as ArrayBuffer });
  filter.onstop?.();
  await filter.closed;
  webRequest.onCompleted.fire({ ...request, statusCode: 200 });
  return filter.out;
}
async function open(tabId: number, page = verifiedPage()): Promise<string | null> {
  const got = await serve({ tabId, type: 'main_frame', url: page.url }, page.html, { 'Content-Type': page.contentType, 'Content-Security-Policy': page.csp });
  webNavigation.onCommitted.fire({ tabId, frameId: 0, url: page.url });
  return got;
}
const script = (tabId: number, path: string, body = BODIES[path] ?? '') => serve({ tabId, type: 'script', url: PAGE + path }, body, { 'Content-Type': 'text/javascript' });
const badge = async (tabId: number) => { await new Promise(resolve => setTimeout(resolve, 120)); return badges.get(tabId); };

test('a page is verified once all it needs was seen, and not before', async () => {
  const page = verifiedPage();
  assert.equal(await open(1), page.html);
  assert.equal(await badge(1), '…');
  for (const path of [RUNTIME, PAGE_SCRIPT]) assert.equal(await script(1, path), BODIES[path]);
  assert.equal(await badge(1), '…');
  assert.equal(await script(1, PAGE_WORKER), BODIES[PAGE_WORKER]);
  assert.equal(await badge(1), '✓');
  // Its service worker would answer the next loads unseen
  assert.equal(await script(-1, '/_tendril/sw.js'), null);
  // The same page again, from wherever: nothing of it was read
  webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: page.url });
  assert.equal(await badge(1), '?');
});

test('code that was not signed never reaches the page', async () => {
  await open(2);
  assert.equal(await script(2, PAGE_SCRIPT, 'evil()'), '');
  assert.equal(await badge(2), '!');
  await open(3);
  assert.equal(await script(3, '/evil.js', 'evil()'), '');
  assert.equal(await badge(3), '!');
  const got = await open(4, verifiedPage({ first: 'evil()' }));
  assert.ok(got?.includes('Blocked') && !got.includes('evil'));
  assert.equal(await badge(4), '!');
});

test('a page of its own author opens and is not called verified; platform files in it are still compared', async () => {
  const page = { ...verifiedPage(), html: '<!doctype html><script src="/app.js"></script>' };
  assert.equal(await open(5, page), page.html);
  assert.equal(await script(5, '/app.js', 'app()'), 'app()');
  assert.equal(await badge(5), '?');
  assert.equal(await script(5, RUNTIME, 'evil()'), '');
  assert.equal(await badge(5), '!');
});
