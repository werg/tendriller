// Hosted bootstrap: headless protocol plus lazy-loaded operational utility.
import { startRuntime } from "./kernel";
import { rasterizeHomeScreenIcon } from "./icon-raster";
import { installBootRetry } from "./boot-retry";
import { prestartPageWorker } from "./prestart";
import { importRuntimeAsset } from "./assets";
import type { RuntimeApi } from "../../contract/index.ts";
import type { TendrilConfig } from "./types";

const PRESTART_ENABLED = true;

function scheduleUtilityMount(config: TendrilConfig, api: RuntimeApi): void {
  let started = false;
  let engaged = false;
  let closed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let disposeUtility: (() => void) | null = null;
  const onInteract = (event: Event) => {
    if (!event.isTrusted) return;
    engaged = true;
    load();
  };
  const detachInteract = () => {
    if (typeof document === "undefined") return;
    document.removeEventListener("pointerdown", onInteract, true);
    document.removeEventListener("keydown", onInteract, true);
  };
  const load = () => {
    if (started) return;
    started = true;
    detachInteract();
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    void importRuntimeAsset<{ mountUtility?: (runtime: RuntimeApi, options?: { engaged?: boolean }) => () => void }>(config, "utility.mjs")
      .then(mod => {
        if (!closed && typeof mod?.mountUtility === "function") disposeUtility = mod.mountUtility(api, { engaged });
      })
      // The page works without its menu, but nobody should have to guess why there is none
      .catch(error => console.warn("Tendriller: the page menu did not load", error));
  };
  api.local.onClose(() => {
    started = closed = true;
    detachInteract();
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    try { disposeUtility?.(); } catch {}
    disposeUtility = null;
  });
  // Direct P2P links open their modal immediately on hash arrival.
  if (typeof location !== "undefined" && /^#(?:p2p|direct-p2p)(?:[=?/]|$)/iu.test(location.hash)) {
    load();
    return;
  }
  // Short-lived Home setup/unlock popups and redirects close or navigate immediately: skip utility.mjs.
  if (typeof location !== "undefined" && /^#(?:unlock-page|access-setup|connect|signin)(?:[=?/&]|$)/iu.test(location.hash)) {
    return;
  }
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", onInteract, { capture: true, passive: true });
    document.addEventListener("keydown", onInteract, { capture: true, passive: true });
  }
  const onReady = () => {
    // Yield one frame after ready so first-paint rendering completes before fetching utility.mjs.
    setTimeout(load, 50);
  };
  api.on("ready", onReady);
  // Many pages never call tendril.ready(): their menu comes once the page has loaded, whatever
  // scripts it has. The long timer is for a page whose load never ends.
  if (typeof document === "undefined") {
    fallbackTimer = setTimeout(load, 1_500);
    return;
  }
  const afterLoad = () => {
    if (started) return;
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(load, 1_500);
  };
  if (document.readyState === "complete") afterLoad();
  else {
    fallbackTimer = setTimeout(load, 15_000);
    window.addEventListener("load", afterLoad, { once: true });
  }
}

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
  scheduleUtilityMount(config, api);
  rasterizeHomeScreenIcon(config, { onReady: fn => api.on("ready", fn) });
}
