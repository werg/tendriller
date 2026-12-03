import verifier from '@chronolog/peer-session/device-registry-verifier-metered.wasm';
import { DEVICE_REGISTRY_METERED_VERIFIER_SHA256 } from '@chronolog/peer-session/kernel';

// Workerd accepts modules compiled at build time. The key must match the pinned
// metered bytes; certificates cannot select another verifier or inject a module.
export const observationProofModules: Readonly<Record<string, WebAssembly.Module>> = Object.freeze({
  [DEVICE_REGISTRY_METERED_VERIFIER_SHA256]: verifier,
});
