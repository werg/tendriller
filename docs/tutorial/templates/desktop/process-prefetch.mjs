// Thin wrapper over upstream `prefetchOsProcess` in `@chronolog/wasm-os/browser`.
import { prefetchOsProcess } from '@chronolog/wasm-os/browser';

export function queueProcessPrefetch(app, request = {}) {
  return prefetchOsProcess(app, request);
}
