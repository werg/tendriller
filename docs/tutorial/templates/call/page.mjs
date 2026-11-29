import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from '../../shared/helpers/browser-profile.mjs';
import { mountCallRoom } from '../../shared/ui/call-room.mjs';
import { createNegotiationWatchdog } from '../../shared/media/negotiation.mjs';
import { mountDevices } from '../../shared/helpers/devices-view.mjs';
import { openPageStorage } from '../../shared/helpers/page-storage.mjs';
import { loadPublicConfiguration } from '../../shared/helpers/boot-fetch.mjs';
import { untilLocalOpen } from '../../shared/helpers/page-element.mjs';

const root = document.querySelector('#call-root') ?? document.body;
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });
// Recovers a renegotiation offer the other side never answered (no media on a connected link).
const negotiation = createNegotiationWatchdog();

let attachment, callUi, devices;

async function connect() {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration,
      createPeerConnection: negotiation.createPeerConnection,
    });
    const session = attachment.session;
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
  devices?.close();
  negotiation.close();
  void callUi?.dispose();
  void attachment?.detach().catch(() => {});
}
window.addEventListener('pagehide', shutdown);
// A removal wipe (or "Sign out and remove") replaces this document: leave the call first.
window.tendril?.local?.onClose?.(shutdown);
void connect();
