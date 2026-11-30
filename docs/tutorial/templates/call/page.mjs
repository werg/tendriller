import { mountPageBranches } from '@tendriller/kit/helpers/branches-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { mountCallRoom } from '@tendriller/kit/ui/call-room';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';

const root = document.querySelector('#call-root') ?? document.body;
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });

let attachment, callUi, devices, pageBranches;

async function connect() {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration,
    });
    const session = attachment.session;
    pageBranches = mountPageBranches({ root: document.querySelector('#branches'), session, configuration });
    window.tendril.application.install(createApplicationBackend(session));
    window.tendril.signals.install(session.signals);
    window.tendril.transport.install(session);
    // Who may join the call is the page's admission: invite, approve and remove devices here.
    const devicesRoot = document.querySelector('#devices');
    if (devicesRoot) devices = mountDevices({ root: devicesRoot, session, pageUrl: configuration.page_url, storage, configuration });

    callUi = await mountCallRoom({
      runtime: window.tendril,
      session,
      attachment,
      peers: window.tendril.host.peers,
      container: root,
      title: 'Tendriller Call Room',
      transcription: 'model',
      persistTranscript: false,
      agentAudio: 'ask',
      stage: true,
    });
    window.tendril.ready();
  } catch (error) {
    root.textContent = `Could not open local call session: ${error.message}`;
  }
}

let shutDown = false;
function shutdown() {
  if (shutDown) return;
  shutDown = true;
  pageBranches?.close();
  devices?.close();
  void callUi?.dispose();
  void attachment?.detach().catch(() => {});
}
window.addEventListener('pagehide', shutdown);
// A removal wipe (or "Sign out and remove") replaces this document: leave the call first.
window.tendril?.local?.onClose?.(shutdown);
void connect();
