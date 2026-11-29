// Hosted bootstrap: headless protocol plus the small operational utility.
import { startRuntime } from "./kernel";
import { mountUtility } from "./utility";
import { rasterizeHomeScreenIcon } from "./icon-raster";
import { installBootRetry } from "./boot-retry";
import { prestartPageWorker } from "./prestart";

const PRESTART_ENABLED = false;

// First, so a page module script that fails to load is retried even if the rest of boot throws.
installBootRetry();

if (!window.tendril) {
  const config = window.__TENDRIL__;
  if (!config) throw new Error("The Tendriller runtime requires an explicit page configuration.");
  // Before the rest of boot: the page Worker fetches its graph and the WASM compiles while the
  // page's own modules load; the page's `openBrowserOwner` then adopts that Worker.
  // Disabled: a reload with a pre-started Worker left the tab's sync link closed and the page
  // offline (chaos membership seed 31 on 51eba63b). Re-enable once the reload path is fixed.
  if (PRESTART_ENABLED) prestartPageWorker(config);
  // The hosted entry keeps the page on the latest selected release (one hibernating watch).
  const api = startRuntime(config, { watchPublication: true });
  Object.defineProperty(window, "tendril", { value: api, configurable: true, enumerable: true, writable: false });
  mountUtility(api);
  rasterizeHomeScreenIcon(config);
}
