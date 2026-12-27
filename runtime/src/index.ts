// Hosted bootstrap: headless protocol plus the small operational utility.
import { startRuntime } from "./kernel";
import { mountUtility } from "./utility";
import { rasterizeHomeScreenIcon } from "./icon-raster";
import { installBootRetry } from "./boot-retry";
import { prestartPageWorker } from "./prestart";

const PRESTART_ENABLED = true;

// First, so a page module script that fails to load is retried even if the rest of boot throws.
installBootRetry();

if (!window.tendril) {
  const config = window.__TENDRIL__;
  if (!config) throw new Error("The Tendriller runtime requires an explicit page configuration.");
  // Before the rest of boot: the page Worker fetches its graph and the WASM compiles while the
  // page's own modules load; the page's `openBrowserOwner` takes it with `tendril.takeWorker`.
  const prestarted = PRESTART_ENABLED ? prestartPageWorker(config) : null;
  // The hosted entry keeps the page on the latest selected release (one hibernating watch).
  const api = startRuntime(config, { watchPublication: true, paranoiaNotice: true, prestarted });
  // A removed or signed-out-and-wiped device starts nothing: drop a Worker nobody took.
  if (prestarted) api.local.onClose(() => prestarted.discard());
  Object.defineProperty(window, "tendril", { value: api, configurable: true, enumerable: true, writable: false });
  mountUtility(api);
  rasterizeHomeScreenIcon(config, { onReady: fn => api.on("ready", fn) });
}
