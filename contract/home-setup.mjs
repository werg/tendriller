/** Home reservation metadata is transport configuration; Home governance lives on the page log. */
export const HOME_SETUP_FORMAT = 'tendriller-home-setup/v1';
export const HOME_SETUP_KEY = 'home_owner_setup';
export function homeInitializationPayload(setup, logId) {
  return { pageId:setup.pageId, applicationId:setup.applicationId, scope:setup.scope, logId };
}
