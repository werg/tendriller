import { viewKey } from './view-key.ts';
import type { View } from './verdict.ts';
import { api } from './webext.ts';

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const item = (words: string): HTMLLIElement => Object.assign(document.createElement('li'), { textContent: words });
const copies = api.webRequest.filterResponseData === undefined;
$(copies ? 'about-copies' : 'about-bytes').hidden = false;

const [tab] = await api.tabs.query({ active: true, currentWindow: true });
const tabId = tab?.id;

async function show(): Promise<void> {
  const view = tabId === undefined ? undefined : (await api.storage.session.get(viewKey(tabId)))[viewKey(tabId)] as View | undefined;
  $('verdict').dataset.state = view?.state ?? 'none';
  $('title').textContent = view?.title ?? 'Nothing is checked here. This is not one of the hosts in the settings.';
  $('details').replaceChildren(...(view?.details ?? []).map(item));
  $('again').hidden = !view;
  $('facts').hidden = !view;
  if (!view) return;
  const { version, sourceCommit, cutTimeMs } = view.release;
  $('page').textContent = view.url.split(/[?#]/u, 1)[0] ?? '';
  $('files').textContent = String(view.matching);
  $('release').textContent = version ? `${version}, commit ${sourceCommit?.slice(0, 12)}` : 'none';
  $('cut').textContent = cutTimeMs ? new Date(cutTimeMs).toLocaleString() : '–';
}

/** Runs in the page's tab: what its service worker saved can't be checked, so it goes. */
const dropServiceWorker = async (): Promise<void> => {
  for (const registration of await navigator.serviceWorker?.getRegistrations() ?? []) {
    if (location.href.startsWith(registration.scope)) await registration.unregister();
  }
};

$('again').addEventListener('click', () => void (async () => {
  if (tabId === undefined) return;
  await api.scripting.executeScript({ target: { tabId }, func: dropServiceWorker }).catch(() => {});
  await api.tabs.reload(tabId, { bypassCache: true });
})());
$('settings').addEventListener('click', () => void api.runtime.openOptionsPage());
api.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && tabId !== undefined && Object.hasOwn(changes, viewKey(tabId))) void show();
});
await show();
