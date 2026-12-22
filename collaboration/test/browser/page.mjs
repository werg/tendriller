import { openBrowserOwner, createBrowserIdentity } from '../../../session/browser.mjs';
import { createViewStore } from '@chronolog/peer-session/browser';

const query = new URL(location.href).searchParams;
const profileId = query.get('profile') || 'browser-owner-test';
window.ownerStage = 'identity';
window.ownerReplacedCount = 0;

window.ready = (async () => {
  const workerUrl = new URL(`./worker.mjs?profile=${profileId}`, import.meta.url);
  if (query.get('identity') === 'create') {
    await createBrowserIdentity({ workerUrl, profileId });
    const retained = new URL(location.href);
    retained.searchParams.delete('identity');
    history.replaceState(null, '', retained);
  }
  window.ownerStage = 'attachment';
  // This document's view of the page (its drafts), kept across reloads of the tab
  const viewId = sessionStorage.getItem('fixture-view') || query.get('view') || crypto.randomUUID();
  // The page names no applicationId, which openBrowserOwner allows and its declaration does not
  const ownerOptions = /** @type {Parameters<typeof openBrowserOwner>[0]} */ (/** @type {object} */ ({ workerUrl, profileId }));
  const attachment = await openBrowserOwner(ownerOptions);
  sessionStorage.setItem('fixture-view', viewId);
  window.attachment = attachment;
  window.session = attachment.session;
  window.viewStore = createViewStore({
    storage: localStorage,
    applicationId: '91'.repeat(32),
    profileId,
    viewId,
  });
  window.reattach = async () => {
    await window.attachment.detach();
    const next = await openBrowserOwner(ownerOptions);
    window.attachment = next;
    window.session = next.session;
    return next.ownerInstanceId;
  };
  window.ownerProfile = profileId;
  window.ownerStage = 'ready';
  return {
    mode: attachment.mode,
    ownerInstanceId: attachment.ownerInstanceId,
    viewId,
    publicKey: attachment.session.identity.publicKey,
    status: attachment.session.status,
  };
})().catch(error => {
  window.ownerStage = `failed:${window.ownerStage}`;
  window.ownerFailure = { name: error.name, code: error.code, message: error.message };
  throw error;
});
