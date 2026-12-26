import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { mountCallRoom } from '@tendriller/kit/ui/call-room';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { adoptDesign, mountAppShell, mountSheet, emptyState, el, icon } from '@tendriller/kit/ui/design';

// A video call over the page's own state: the lobby, the call, captions, shared notes and the live shared views
// (facets/*.ts) all live in the call room. Who may join is the page's admission, under ⋯ → Devices & access.
adoptDesign(document);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });

document.getElementById('boot')?.remove();
const shell = mountAppShell(document.body, {
  icon: '🎥', title: document.title || 'Call room', subtitle: 'Talk, see captions, take notes together',
  menu: [
    { section: 'This call' },
    { label: 'Devices & access', hint: 'Invite people, approve devices', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions & forks', hint: 'Try a different layout on a copy', icon: 'branch', run: () => system.open('forks') },
  ],
});
const root = el('main', { id: 'call-root' });
shell.main.append(root);

const SYSTEM: Record<string, [string, string, string]> = {
  devices: ['Devices & access', 'Everyone admitted to this page can join the call.', '#devices'],
  forks: ['Versions & forks', 'Try changes on a copy, then bring them back.', '#forks'],
};
let autoOpenedDevices = false;
const system = mountSheet({
  onClose(id) { if (id === 'devices') autoOpenedDevices = false; },
  path: '/system', title: id => SYSTEM[id]?.[0] ?? 'Not found',
  render(id, body, sheet) {
    const node = SYSTEM[id] ? document.querySelector(SYSTEM[id][2]) : null;
    if (!node) { body.append(emptyState({ icon: 'search', title: 'Nothing here', body: 'This link points to a part of the call that doesn’t exist.' })); return; }
    sheet.setSubtitle(SYSTEM[id][1]);
    body.append(node);
    return () => document.getElementById('parking')?.append(node);
  },
});

let attachment: Awaited<ReturnType<typeof openBrowserOwner>> | undefined;
let callUi: Awaited<ReturnType<typeof mountCallRoom>> | undefined;
let devices: ReturnType<typeof mountDevices> | undefined;
let pageForks: ReturnType<typeof mountPageForks> | undefined;

async function connect(): Promise<void> {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration,
    });
    const session = attachment.session;
    shell.bindSession?.(session);
    pageForks = mountPageForks({ root: document.querySelector('#forks') as HTMLElement, session, configuration: configuration as Parameters<typeof mountPageForks>[0]['configuration'] });
    window.tendril.application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0]);
    window.tendril.signals.install(session.signals as unknown as Parameters<typeof window.tendril.signals.install>[0]);
    window.tendril.transport.install(session);
    // Who may join the call is the page's admission: invite, approve and remove devices here.
    devices = mountDevices({ root: document.querySelector('#devices') as HTMLElement, session, pageUrl: configuration.page_url, storage, configuration, onAttention: () => { if (!document.querySelector('dialog[open] #devices')) { autoOpenedDevices = true; system.open('devices'); } },
    onAttentionEnd: () => { if (autoOpenedDevices && document.querySelector('dialog[open] #devices')) { autoOpenedDevices = false; system.close(); } } });

    callUi = await mountCallRoom({
      runtime: window.tendril,
      session,
      attachment: attachment as unknown as NonNullable<Parameters<typeof mountCallRoom>[0]>['attachment'],
      container: root,
      title: document.title || 'Call room',
      transcription: 'model',
      persistTranscript: false,
      agentAudio: 'ask',
      stage: true,
    });
    window.tendril.ready();
  } catch (error) {
    root.replaceChildren(el('div.banner', { role: 'alert' }, icon('alert'),
      el('p', `Couldn’t open the call: ${(error as Error).message}. Nothing is lost; this is usually a hiccup.`),
      el('button.ds-btn.sm', { type: 'button', onclick: () => location.reload() }, icon('refresh'), 'Try again')));
  }
}

let shutDown = false;
function shutdown(): void {
  if (shutDown) return;
  shutDown = true;
  pageForks?.close();
  devices?.close();
  void callUi?.dispose();
  void attachment?.detach().catch(() => {});
}
window.addEventListener('pagehide', shutdown);
// A removal wipe (or "Sign out and remove") replaces this document: leave the call first.
window.tendril?.local?.onClose?.(shutdown);
void connect();
