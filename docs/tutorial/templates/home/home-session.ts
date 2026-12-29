import { openBrowserOwner, type BrowserPageConfiguration } from '@tendriller/core/browser-owner';
import type { homeFacetsExtensions } from '@tendriller/core/log-home-facets';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { requireHomeSetup } from '@tendriller/kit/helpers/home-setup';

export type OnRetry = NonNullable<NonNullable<Parameters<typeof openBrowserOwner>[0]>['onRetry']>;
export type OpenHome = Awaited<ReturnType<typeof openHome>>;
export type HomeSession = OpenHome['session'];
export type HomeFacetsStatus = Awaited<ReturnType<ReturnType<typeof homeFacetsExtensions>['methods']['homeFacets.status']>>;

async function attach(onRetry?: OnRetry) {
  // The host pins the document base to this publication. A shared module can
  // live in chunks/, while configuration and the Worker stay beside index.html.
  const configuration = await loadPublicConfiguration();
  requireHomeSetup(configuration);
  const profileId = browserProfileId(configuration.applicationId);
  const pageStorage = openPageStorage({ profileId });
  const { session } = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', document.baseURI),
    profileId,
    configuration: configuration as unknown as BrowserPageConfiguration,
    applicationId: configuration.applicationId,
    context: { viewId: pageStorage.viewId },
    timeoutMs: 30_000,
    onRetry,
  });
  session.signal?.addEventListener('abort', () => { opening = undefined; }, { once: true });
  return { configuration, pageStorage, session };
}

let opening: ReturnType<typeof attach> | undefined;

/** Home as soon as it takes a choice of how to unlock: a new one still puts its programs on its log. */
export function openHomeForSetup(onRetry?: OnRetry) {
  opening ??= attach(onRetry).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

/** Home with everything it shows. */
export async function openHome(onRetry?: OnRetry) {
  const home = await openHomeForSetup(onRetry);
  await home.session.extensions.call('home.ready', []);
  return home;
}
