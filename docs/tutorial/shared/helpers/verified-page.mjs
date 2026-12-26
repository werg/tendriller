// The tab of every verified page (docs/VERIFIED_PAGES.md): the only module script that its document has.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from './browser-profile.mjs';
import { loadPublicConfiguration } from './boot-fetch.mjs';

const place = /** @type {HTMLElement} */ (document.getElementById('app'));
try {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', document.baseURI) });
  // Pluggable pinned Library Pack ("mui", "radix-tailwind", or "safe-mode"). The app and its proof are identical across packs.
  const verified = /** @type {{ pack?: import('../vendor/verified-app/tab.js').PackId; components?: string } | undefined} */ (configuration.verified);
  const pack = verified?.pack;
  const { session } = await openBrowserOwner({ configuration, applicationId: configuration.applicationId, profileId: browserProfileId(configuration.applicationId),
    workerUrl: new URL('./kit-verified-worker.mjs', new URL('/_tendril/sdk/', location.origin)) });
  const { showVerified } = await import('../vendor/verified-app/tab.js');
  await showVerified(place, /** @type {import('../vendor/verified-app/tab.js').Session} */ (/** @type {unknown} */ (session)), pack ? { pack } : undefined);
} catch (error) {
  const said = document.createElement('p');
  said.setAttribute('role', 'alert');
  said.textContent = `This page could not be opened. ${error instanceof Error ? error.message : String(error)}`;
  place.replaceChildren(said);
}
