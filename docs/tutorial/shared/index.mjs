// @tendriller/kit: what every page needs before anything shows. Everything else is imported from its
// own file ('@tendriller/kit/helpers/*', '/ui/*', '/media/*'), so a page loads only what it uses: a
// browser loads all of this file's modules whichever names are imported. `KIT_MAIN_NAMES`
// (contract/sdk-importmap.mjs) lists the names, `npm run bench:gate` limits its size.
export { pageElement, untilLocalOpen } from './helpers/page-element.mjs';
export { openPageStorage } from './helpers/page-storage.mjs';
export { loadPublicConfiguration } from './helpers/boot-fetch.mjs';
export { browserProfileId } from './helpers/browser-profile.mjs';
export { liveViewKey, liveViewStorage, persistedSnapshot, savePersistedSnapshot, syncState, zeroRecordState } from './helpers/persisted-view.mjs';
