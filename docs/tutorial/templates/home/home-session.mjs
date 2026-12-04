import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { configureHomeAuthority } from '@tendriller/kit/helpers/home-setup';

let opening;
export function openHome(onRetry) {
  opening ??= attach(onRetry).catch(error => { opening = undefined; throw error; });
  return opening;
}

async function attach(onRetry) {
  const configuration = await loadPublicConfiguration({url:new URL('./configuration.json', import.meta.url)});
  await configureHomeAuthority(configuration);
  const profileId = browserProfileId(configuration.applicationId);
  const pageStorage = openPageStorage({profileId});
  const {session} = await openBrowserOwner({
    workerUrl:new URL('./worker.mjs', import.meta.url), profileId, configuration,
    applicationId:configuration.applicationId, context:{viewId:pageStorage.viewId},
    timeoutMs:30_000, onRetry,
  });
  session.signal?.addEventListener('abort', () => { opening = undefined; }, {once:true});
  return {configuration, pageStorage, session};
}
