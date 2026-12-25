// The tab of every verified page (docs/VERIFIED_PAGES.md): the only module script that its document has.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from './browser-profile.mjs';
import { loadPublicConfiguration } from './boot-fetch.mjs';

const place = /** @type {HTMLElement} */ (document.getElementById('app'));
try {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', document.baseURI) });
  // The page's components, in the one library that it names. The app and its proof are the same with either
  const drawing = /** @type {{ components?: string } | undefined} */ (configuration.verified)?.components === 'material' ? import('../vendor/verified-app/material.js') : import('../vendor/verified-app/tab.js');
  const { session } = await openBrowserOwner({ configuration, applicationId: configuration.applicationId, profileId: browserProfileId(configuration.applicationId),
    workerUrl: new URL('./kit-verified-worker.mjs', new URL('/_tendril/sdk/', location.origin)) });
  const { showVerified } = await drawing;
  await showVerified(place, /** @type {import('../vendor/verified-app/tab.js').Session} */ (/** @type {unknown} */ (session)));
} catch (error) {
  const said = document.createElement('p');
  said.setAttribute('role', 'alert');
  said.textContent = `This page could not be opened. ${error instanceof Error ? error.message : String(error)}`;
  place.replaceChildren(said);
}
