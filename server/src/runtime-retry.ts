// The runtime retry: an inline script the host injects right before the deferred runtime tag
// (`<script defer data-tendril-runtime src=".../tendril.js">`). The runtime's own boot recovery
// (runtime/src/boot-retry.ts) cannot help when the runtime itself fails to load (a 502/503 or a
// dropped connection on a flaky first visit): the page's module scripts then run without
// `window.tendril` and the page is stranded half-loaded. This catches that `error`, shows the
// same status notice ("Opening retries in N s…"), backs off with jitter from 1 s doubling to
// 30 s (the attempt count is shared with boot-retry through sessionStorage, so it carries across
// reloads and the runtime clears it once a load completes), retries at once when the device comes
// back online, and reloads the document only once both the runtime and the document answer. That
// probe makes a reload into an error page unlikely, not impossible: on a first visit (no service
// worker yet) the reload itself can still meet a 5xx, which only a person reloading recovers.
// A loaded runtime (`window.tendril`) is left alone.
import { RUNTIME_RETRY_CODE } from "../../contract/platform-scripts.mjs";

export const RUNTIME_RETRY_SCRIPT = `<script>${RUNTIME_RETRY_CODE}</script>`;
