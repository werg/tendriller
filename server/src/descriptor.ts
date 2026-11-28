import { CONTRACT_VERSION, CORE_RELEASE, RESOURCE_LIMITS } from '../../contract/index.mjs';
import type { Env } from './env';
import { hostAttestationKey } from './host-attestation';
/** Limits of the page host and the host attestation key pages pin. */
export function serviceDescriptor(env: Env) {
  return { contract: CONTRACT_VERSION, core_release: CORE_RELEASE,
    limits: { resources: RESOURCE_LIMITS }, attestationKey: hostAttestationKey(env) };
}
