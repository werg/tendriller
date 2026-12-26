// Signed browser page: it opens its own retained identity/keys/storage and never requires the native participant.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView, createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from './support/browser-profile.mjs';
import { mountDevices } from './support/devices-view.mjs';
import { enableHostedMcp } from './support/hosted-mcp.mjs';
import { deriveChecklist, type ReviewItem } from './review-domain.ts';

/** An element review-index.html holds. */
const $ = (selector: string): HTMLElement => document.querySelector(selector) as HTMLElement;
const errorText = (error: unknown): string => (error as { message?: string } | null | undefined)?.message ?? String(error);

const response = await fetch(new URL('./configuration.json', import.meta.url), { mode: 'no-cors', credentials: 'include' }); // As index.html preloads it: loaded once
if (!response.ok) throw Error('Public application configuration is unavailable');
const configuration = await response.json() as { applicationId: string; page_url: string };
const profileId = browserProfileId(configuration.applicationId);

let storage: Storage;
let viewId: string;
try {
  storage = localStorage;
  viewId = sessionStorage.getItem(`${profileId}:view`) || crypto.randomUUID();
  sessionStorage.setItem(`${profileId}:view`, viewId);
} catch {
  const map = new Map<string, string>();
  storage = {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
    clear: () => map.clear(),
  };
  viewId = crypto.randomUUID();
}

let attachment: Awaited<ReturnType<typeof openBrowserOwner>> | undefined;
let live: { close(): void; refresh(): Promise<unknown> } | undefined;
let devices: { close(): void } | undefined;
let hostedMcp: { close(): void } | undefined;
let canAuthor = false;
let items: ReviewItem[] = [];
const nodes = new Map<string, { li: HTMLElement; label: HTMLElement; button: HTMLButtonElement }>();

function render(): void {
  for (const item of items) {
    let node = nodes.get(item.id);
    if (!node) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Mark complete';
      button.addEventListener('click', () => {
        button.disabled = true;
        // One stable ID per click: a retry is the same operation, never a second item event.
        attachment?.session.command('completeItem', { id: item.id }, { operationId: crypto.randomUUID() }).catch(error => {
          $('#view-error').hidden = false;
          $('#view-error').textContent = errorText(error);
          render();
        });
      });
      li.append(label, button);
      node = { li, label, button };
      nodes.set(item.id, node);
      $('#items').append(li);
    }
    const text = `${item.complete ? '✓ Complete' : 'Incomplete'} · ${item.label}`;
    if (node.label.textContent !== text) node.label.textContent = text;
    node.button.disabled = item.complete || !canAuthor;
  }
}

async function connect(): Promise<void> {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      context: { viewId },
      timeoutMs: 30_000,
    });
    const { session } = attachment;
    session.onStatus(status => {
      canAuthor = status.canAuthor;
      const node = $('#connection-status');
      node.dataset.ready = status.canAuthor ? 'author' : '';
      node.textContent = `${status.canAuthor ? 'Local signing and storage ready' : 'This browser is not admitted yet (see Devices and access)'} · ${status.connectedPeers} connected peers. Peer availability never gates saving.`;
      render();
    });
    // The Worker serves this page's definition, so `describe()` always names it, and a page session always has `changes`
    window.tendril.application.install(
      createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0],
    );
    devices = mountDevices({ root: $('#devices'), session, pageUrl: configuration.page_url, storage });
    // Page options → An agent offers explicit owner opt-in for each linked OAuth client; nothing connects automatically.
    hostedMcp = enableHostedMcp({ runtime: window.tendril, session, label: 'Review checklist', signal: undefined });
    const view = createLiveView(session, deriveChecklist, {
      onError: error => {
        $('#view-error').hidden = false;
        $('#view-error').textContent = `View not current: ${errorText(error)}. The last snapshot is retained.`;
      },
    });
    live = view;
    view.subscribe(snapshot => { items = snapshot.value; $('#view-error').hidden = true; render(); });
    try { await view.ready({ timeoutMs: 30_000 }); } catch { /* The error callback reports it; local authoring stays independent. */ }
    window.tendril.ready();
  } catch (error) {
    $('#connection-status').textContent = `Local session could not open: ${errorText(error)}. Retain this browser profile.`;
  }
}

window.addEventListener('pagehide', event => {
  if (event.persisted) void attachment?.suspend().catch(() => {});
  else { live?.close(); devices?.close(); hostedMcp?.close(); void attachment?.detach().catch(() => {}); }
});
window.addEventListener('pageshow', event => {
  if (event.persisted) void attachment?.resume().then(() => live?.refresh()).catch(() => {});
});
void connect();
