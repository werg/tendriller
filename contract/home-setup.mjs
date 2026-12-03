/** Home reservation metadata is transport configuration; controller authority lives in genesis. */
export const HOME_SETUP_FORMAT = 'tendriller-home-setup/v1';
export const HOME_INITIALIZATION_DOMAIN = 'tendriller-home-genesis/v1';
export const HOME_SETUP_KEY = 'home_owner_setup';
const SIGNING = /^[0-9a-f]{3904}$/u;
const invalid = message => { throw Object.assign(new Error(message), { code: 'HOME_AUTHORITY_POLICY_INVALID' }); };
export function homeAuthorityPolicy(setup, initializer, choice) {
  if (setup?.format !== HOME_SETUP_FORMAT || !['personal','organization'].includes(setup.kind) ||
      typeof setup.scope !== 'string' || (setup.kind === 'personal' ? setup.scope !== 'account' : !/^[a-z][a-z0-9-]*:[^\s:]{1,253}$/u.test(setup.scope)) ||
      !SIGNING.test(initializer)) invalid('Invalid Home setup or initializing device.');
  if (setup.kind === 'personal') {
    if (choice !== undefined) invalid('Personal Home authority starts with this owner device.');
    return { format: 'chronolog-authority/v1', controllers: [initializer], threshold: 1 };
  }
  if (!choice || !Array.isArray(choice.controllers) || !Number.isInteger(choice.threshold)) invalid('Choose the organization controller keys and threshold before creating its Home.');
  const controllers = [initializer,...choice.controllers];
  if (controllers.length > 16 || controllers.some(key=>!SIGNING.test(key)) || new Set(controllers).size !== controllers.length ||
      choice.threshold < 1 || choice.threshold > controllers.length) invalid('Use distinct controller keys and a threshold from one to the controller count.');
  return { format:'chronolog-authority/v1', controllers:controllers.sort(), threshold:choice.threshold };
}
export function homeInitializationPayload(setup, logId) {
  return { pageId:setup.pageId, applicationId:setup.applicationId, scope:setup.scope, logId };
}
export function validHomeAuthorityPolicy(setup, policy, initializer) {
  if (!policy || policy.format !== 'chronolog-authority/v1' || Object.keys(policy).sort().join(',') !== 'controllers,format,threshold' ||
      !Array.isArray(policy.controllers) || !policy.controllers.includes(initializer)) return false;
  try {
    const expected=homeAuthorityPolicy(setup,initializer,setup.kind==='personal'?undefined:{controllers:policy.controllers.filter(key=>key!==initializer),threshold:policy.threshold});
    return expected.threshold === policy.threshold && expected.controllers.length === policy.controllers.length && expected.controllers.every((key,index)=>key===policy.controllers[index]);
  } catch { return false; }
}

export function validHomeOutbox(policy) {
  return policy?.format === 'chronolog-outbox/v1' && policy.authority === 'self' &&
    Object.keys(policy).sort().join(',') === 'authority,channels,format' &&
    Array.isArray(policy.channels) && policy.channels.length === 2 && policy.channels[0] === 'invitations' && policy.channels[1] === 'messages';
}
