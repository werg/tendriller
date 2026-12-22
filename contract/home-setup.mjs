/**
 * `organizationGroup`: the classical OAuth group admission adapter; never a native controller.
 * @typedef {{
 *   readonly format: 'tendriller-home-setup/v1',
 *   readonly kind: 'personal' | 'organization',
 *   readonly scope: string,
 *   readonly organizationGroup?: string,
 *   readonly pageId: string,
 *   readonly applicationId: string,
 * }} HomeSetup
 */

/** Home reservation metadata is transport configuration; Home governance lives on the page log. */
export const HOME_SETUP_FORMAT = 'tendriller-home-setup/v1';
export const HOME_SETUP_KEY = 'home_owner_setup';
/** @param {HomeSetup} setup @param {string} logId */
export function homeInitializationPayload(setup, logId) {
  return { pageId:setup.pageId, applicationId:setup.applicationId, scope:setup.scope, logId };
}
