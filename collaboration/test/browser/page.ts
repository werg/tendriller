import { openBrowserOwner, createBrowserIdentity } from '../../../session/browser.ts';
import { createViewStore } from '@chronolog/peer-session/browser';

interface FixtureWindow extends Window {
  ownerStage?: string;
  ownerReplacedCount?: number;
  ownerProfile?: string;
  ownerFailure?: { name: string; code?: string; message: string };
  attachment?: Awaited<ReturnType<typeof openBrowserOwner>>;
  session?: Awaited<ReturnType<typeof openBrowserOwner>>['session'];
  viewStore?: ReturnType<typeof createViewStore>;
  reattach?: () => Promise<string>;
  ready?: Promise<{
    mode: string;
    ownerInstanceId: string;
    viewId: string;
    publicKey: string;
    status: unknown;
  }>;
}

const win = window as FixtureWindow;
const query = new URL(location.href).searchParams;
const profileId = query.get('profile') || 'browser-owner-test';
win.ownerStage = 'identity';
win.ownerReplacedCount = 0;

win.ready = (async () => {
  const workerUrl = new URL(`./worker.mjs?profile=${profileId}`, import.meta.url);
  if (query.get('identity') === 'create') {
    await createBrowserIdentity({ workerUrl, profileId });
    const retained = new URL(location.href);
    retained.searchParams.delete('identity');
    history.replaceState(null, '', retained);
  }
  win.ownerStage = 'attachment';
  // This document's view of the page (its drafts), kept across reloads of the tab
  const viewId = sessionStorage.getItem('fixture-view') || query.get('view') || crypto.randomUUID();
  // The page names no applicationId, which openBrowserOwner allows and its declaration does not
  const ownerOptions = { workerUrl, profileId } as unknown as Parameters<typeof openBrowserOwner>[0];
  const attachment = await openBrowserOwner(ownerOptions);
  sessionStorage.setItem('fixture-view', viewId);
  win.attachment = attachment;
  win.session = attachment.session;
  win.viewStore = createViewStore({
    storage: localStorage,
    applicationId: '91'.repeat(32),
    profileId,
    viewId,
  });
  win.reattach = async () => {
    await win.attachment!.detach();
    const next = await openBrowserOwner(ownerOptions);
    win.attachment = next;
    win.session = next.session;
    return next.ownerInstanceId;
  };
  win.ownerProfile = profileId;
  win.ownerStage = 'ready';
  return {
    mode: attachment.mode,
    ownerInstanceId: attachment.ownerInstanceId,
    viewId,
    publicKey: attachment.session.identity.publicKey,
    status: attachment.session.status,
  };
})().catch((error: unknown) => {
  const err = error as { name?: string; code?: string; message?: string };
  win.ownerStage = `failed:${win.ownerStage}`;
  win.ownerFailure = { name: err.name ?? 'Error', code: err.code, message: err.message ?? String(error) };
  throw error;
});
