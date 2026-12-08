/** Home reservation metadata is transport configuration; Home governance lives on the page log. */
export const HOME_SETUP_FORMAT = 'tendriller-home-setup/v1';
export const HOME_INITIALIZATION_DOMAIN = 'tendriller-home-genesis/v1';
export const HOME_SETUP_KEY = 'home_owner_setup';
export function homeInitializationPayload(setup, logId) {
  return { pageId:setup.pageId, applicationId:setup.applicationId, scope:setup.scope, logId };
}
export function validHomeOutbox(policy) {
  return policy?.format === 'chronolog-outbox/v1' && policy.authority === 'self' &&
    Object.keys(policy).sort().join(',') === 'authority,channels,format' &&
    Array.isArray(policy.channels) && policy.channels.length === 2 && policy.channels[0] === 'invitations' && policy.channels[1] === 'messages';
}
