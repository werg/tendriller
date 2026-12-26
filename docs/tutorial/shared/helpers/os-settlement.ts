// Who anchors the log of a page that runs Chronolog OS: Chronolog OS's own policy. The page's host
// anchors it by default (`notaryPolicy` over the host's anchor key); a page set to keep its host
// out (`owners`) gets the owner devices' policy instead. Pass it as the page's `settlement`
// (servePageWorker, openNativePage, openLogPage). Nothing in the desktop waits for finality either
// way (docs/TIME_AND_FINALITY.md).
import { osSettlement as wasmOsSettlement } from '@chronolog/wasm-os/browser';
import type { PageLogInfo } from '@tendriller/core/log-page';

export function osSettlement(
  info?: (Partial<PageLogInfo> & { voterId?: string | null }) | null,
  overrides: Parameters<typeof wasmOsSettlement>[1] = {},
) {
  const voterId = typeof info?.voterId === 'string' && info.voterId
    ? info.voterId
    : (typeof info?.anchorKeyHex === 'string' && info.anchorKeyHex ? info.anchorKeyHex : undefined);
  return wasmOsSettlement(voterId ? { voterId } : null, overrides);
}
