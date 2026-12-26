// The tab of every verified page (docs/VERIFIED_PAGES.md): the only module script that its document has.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from './browser-profile.mjs';
import { loadPublicConfiguration } from './boot-fetch.mjs';

const place = /** @type {HTMLElement} */ (document.getElementById('app'));
const say = (/** @type {string} */ words) => {
  const said = document.createElement('p');
  said.setAttribute('role', 'alert');
  said.textContent = words;
  return said;
};
const why = (/** @type {unknown} */ error) => (error instanceof Error ? error.message : String(error));
// Whoever was invited joins with it, once. It doesn't stay in the address
const invitation = /^#(invite=[0-9a-f]{64})$/u.exec(location.hash)?.[1];
if (invitation) history.replaceState(history.state, '', location.pathname + location.search);
try {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', document.baseURI) });
  // Optional validated WCAG AA theme (`UiTheme`) checked once on load by `showVerified`.
  const verified = /** @type {{ currency?: string, theme?: import('../vendor/verified-app/tab.js').UiTheme } | undefined} */ (configuration.verified);
  const { session } = await openBrowserOwner({ configuration, applicationId: configuration.applicationId, profileId: browserProfileId(configuration.applicationId),
    workerUrl: new URL('./kit-verified-worker.mjs', new URL('/_tendril/sdk/', location.origin)) });
  if (invitation) void session.extensions.call('admission.redeem', [invitation]).catch(error => { place.before(say(`Your invitation could not be used. ${why(error)}`)); });
  const { showVerified } = await import('../vendor/verified-app/tab.js');
  // A page's money is somebody's passkey's, and the window that signs for it is the service's
  const approval = verified?.currency === undefined || !configuration.serviceOrigin ? undefined : new URL('/passkey/approve', String(configuration.serviceOrigin)).href;
  const fallback = new URLSearchParams(location.search).get('fallback') === '1';
  await showVerified(place, /** @type {import('../vendor/verified-app/tab.js').Session} */ (/** @type {unknown} */ (session)), { ...(verified?.theme ? { theme: verified.theme } : {}), ...(approval ? { approval } : {}), ...(fallback ? { fallback } : {}) });
} catch (error) {
  place.replaceChildren(say(`This page could not be opened. ${why(error)}`));
}
