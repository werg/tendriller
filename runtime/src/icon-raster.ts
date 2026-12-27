// Android home-screen installs need PNG icons; the page's emoji icon exists only as
// SVG. When the host asks (owner pages only), draw the page's own icon SVGs into
// 512px PNGs with this device's emoji font and store them once. Failures are silent:
// the SVG icons keep working everywhere else.
import type { TendrilConfig } from "./types";

const SIZE = 512;
const SMALL_SIZE = 192;

async function draw(url: string, size = SIZE): Promise<string> {
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D canvas");
  context.drawImage(image, 0, 0, size, size);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("PNG encoding failed");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function rasterizeHomeScreenIcon(cfg: TendrilConfig, ready?: { onReady?(fn: () => void): (() => void) | void }): void {
  const request = cfg.iconRaster;
  if (!request || typeof document === "undefined" || typeof fetch !== "function") return;
  const run = async () => {
    const base = new URL(cfg.base, location.href);
    const anyUrl = new URL("_tendril/icon.svg", base).href;
    const maskUrl = new URL("_tendril/icon-maskable.svg", base).href;
    const [any, any192, maskable] = await Promise.all([draw(anyUrl, SIZE), draw(anyUrl, SMALL_SIZE), draw(maskUrl, SIZE)]);
    const response = await fetch(new URL("_tendril/icon-raster", base).href, {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: request.key, any, any192, maskable }),
    });
    if (!response.ok) return;
    // Replace the manifest link node so Chromium re-fetches the updated manifest and
    // re-evaluates installability with the page's own 512px PNG icons without a reload.
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (link) {
      const href = new URL(link.href);
      href.searchParams.set("icons", String(Date.now()));
      const next = document.createElement("link");
      next.rel = "manifest";
      if (link.crossOrigin) next.crossOrigin = link.crossOrigin;
      next.href = href.href;
      link.replaceWith(next);
    }
  };
  let started = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let offReady: (() => void) | void;
  const start = () => {
    if (started) return;
    started = true;
    if (fallbackTimer !== null) { clearTimeout(fallbackTimer); fallbackTimer = null; }
    if (typeof offReady === "function") offReady();
    document.removeEventListener("tendril:private-ready", scheduleIdle);
    run().catch(() => { /* Keep the SVG/brand icons. */ });
  };
  const scheduleIdle = () => {
    if (started) return;
    // Wait briefly after ready/dataRendered so the 3-PNG base64 upload never races cold boot finishes.
    const queue = () => {
      if (started) return;
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === "function") ric(start, { timeout: 2000 });
      else setTimeout(start, 250);
    };
    setTimeout(queue, 4_000);
  };
  // Defer icon rasterization & upload until after the page (and any encrypted app) finishes
  // booting so three base64 PNG uploads never compete with critical Worker/WASM downloads on
  // constrained connections.
  document.addEventListener("tendril:private-ready", scheduleIdle, { once: true });
  offReady = ready?.onReady?.(scheduleIdle);
  const armFallback = () => {
    if (started || fallbackTimer !== null) return;
    // Encrypted shells render `#tendril-private-shell` until `tendril:private-ready` fires;
    // don't race a 3-PNG base64 upload against a cold encrypted Worker/WASM download.
    const privateShellActive = Boolean(document.getElementById("tendril-private-shell"));
    fallbackTimer = setTimeout(scheduleIdle, privateShellActive ? 30_000 : 6_000);
  };
  if (document.readyState === "complete") armFallback();
  else window.addEventListener("load", armFallback, { once: true });
}
