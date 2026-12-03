import verifier from '@chronolog/peer-session/device-registry-verifier-metered.wasm';
import { DEVICE_REGISTRY_METERED_VERIFIER_SHA256 } from '@chronolog/peer-session/kernel';

// Workers prohibit dynamic WASM compilation. The pinned instrumented verifier is a module asset.
export const observationProofModules = { [DEVICE_REGISTRY_METERED_VERIFIER_SHA256]: verifier };
