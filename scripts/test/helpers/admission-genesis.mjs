import { createSigningIdentity, createWrapKeyPair } from '@chronolog/peer-session';
import { createPageGenesis } from '../../../session/admission.mjs';

export async function createPageGenesisWith(options) {
  return createPageGenesis({identity:await createSigningIdentity(),wrapKey:(await createWrapKeyPair()).publicKey,...options});
}
