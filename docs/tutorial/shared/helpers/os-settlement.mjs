// Who anchors the log of a page that runs Chronolog OS: Chronolog OS's own policy. The page's host
// anchors it by default (`notaryPolicy` over the host's anchor key, a 2-minute window, debounced
// statements); a page set to keep its host out (`owners`) gets the owner devices' policy instead.
// Pass it as the page's `settlement` (servePageWorker, openNativePage, openLogPage). Nothing in the
// desktop waits for finality either way (docs/TIME_AND_FINALITY.md).
export { osSettlement } from '@chronolog/wasm-os/browser';
