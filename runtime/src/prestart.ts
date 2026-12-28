// Start the page's Worker from the document, before the page's own modules have loaded.
//
// The host passes the entry document's boot hints (`__TENDRIL__.boot`, from the build's
// tendriller-boot.json): the page Worker's module URL and the WASM it compiles at start. As soon
// as the runtime script runs, this
// - starts that Worker (it fetches its module graph meanwhile), and
// - fetches each WASM file, consuming the document's `Link: rel=preload; as=fetch`
//   for it, compiles it (`WebAssembly.compileStreaming`) and posts the compiled module to the
//   Worker, which uses it instead of downloading and compiling its own copy.
// The page takes the Worker explicitly with `tendril.takeWorker(url)` and hands it to Chronolog's
// `connectTabWorkerOwner({ worker })` (`openBrowserOwner` does). The first take for the Worker's
// URL returns it, once, with every message it posted meanwhile replayed right after the caller's
// synchronous listeners are attached. Any other take, a take after the Worker failed to load, or
// one after the adoption window returns undefined, and the page constructs its own Worker.
// Nothing else is interposed: `window.Worker` stays the browser's own.
//
// Worker side (docs/tutorial/shared/helpers/page-worker.mjs): a Worker named PRESTART_NAME first
// receives `{ protocol: PRESTART_PROTOCOL, type: "wasm-plan", urls }`, then one
// `{ type: "wasm", url, module }` per planned URL (`module` is null when the document could not
// compile it; the Worker then downloads it itself).
import type { TendrilConfig } from "./types";
import { localDataRemoved, SIGN_IN_PARAM } from "./device";
import { encodePublicationPath } from "./paths";
import { runtimeMark } from "./perf";

export const PRESTART_NAME = "tendriller-prestart";
export const PRESTART_PROTOCOL = "tendriller/prestart";
/** An unadopted Worker is terminated after this long; the page then starts its own. */
export const ADOPTION_WINDOW_MS = 60_000;

async function compileFromDocument(url: string): Promise<WebAssembly.Module> {
  // The page's own files, asked for as the document preloads them (server/src/boot-hints.ts `bootLinks`).
  // Cross-origin shared static assets (`static.<domain>`) require CORS mode so the response is readable.
  const crossOrigin = new URL(url, location.href).origin !== location.origin;
  const response = await fetch(url, { mode: crossOrigin ? "cors" : "no-cors", credentials: crossOrigin ? "same-origin" : "include" });
  if (!response.ok) throw new Error(`WASM ${url}: ${response.status}`);
  // Streaming needs the exact media type; the host serves every published .wasm with it.
  if (typeof WebAssembly.compileStreaming === "function" && /^application\/wasm\b/i.test(response.headers.get("Content-Type") ?? "")) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/** The document's prestarted page Worker, until the page takes it or it is discarded. */
export interface PrestartedWorker {
  /** The Worker, once, for its own module URL (with its buffered messages replayed), else undefined. */
  take(url: string | URL): Worker | undefined;
  /** Terminate it if nobody took it (local data closed, for example). */
  discard(): void;
}

interface EarlyPrestartHandle {
  w: Worker;
  wh: string;
  buf: unknown[];
  fail(): boolean;
  off(): void;
}

/** Start the page Worker named by `cfg.boot` and compile its WASM; null when it did not start. */
export function prestartPageWorker(cfg: TendrilConfig, scope: typeof globalThis = globalThis): PrestartedWorker | null {
  const boot = cfg.boot, publication = cfg.publication;
  const NativeWorker = scope.Worker;
  const earlySlot = scope as typeof globalThis & { __TENDRIL_PRESTART__?: EarlyPrestartHandle };
  const early = earlySlot.__TENDRIL_PRESTART__;
  if (early) delete earlySlot.__TENDRIL_PRESTART__;
  if (!boot?.worker || !publication || typeof NativeWorker !== "function") {
    try { early?.off(); early?.w.terminate(); } catch { /* ignore */ }
    return null;
  }
  // A device whose page data was removed runs none of the page (removal-gate.ts), unless this is
  // the sign-in navigation that opens it again.
  try {
    if (localDataRemoved() && !new URL(location.href).searchParams.has(SIGN_IN_PARAM)) {
      try { early?.off(); early?.w.terminate(); } catch { /* ignore */ }
      return null;
    }
  } catch { /* Storage unavailable: the page decides. */ }
  let base: URL, workerHref: string, wasm: string[];
  try {
    base = new URL(publication.base, location.href);
    workerHref = new URL(encodePublicationPath(boot.worker), base).href;
    wasm = (boot.wasm ?? []).map(path => /^https?:\/\//i.test(path) ? path : path.startsWith("/") ? new URL(path, location.href).href : new URL(encodePublicationPath(path), base).href);
  } catch {
    try { early?.off(); early?.w.terminate(); } catch { /* ignore */ }
    return null;
  }

  let worker: Worker;
  let pending: Worker | null;
  let failed = false;
  const buffered: unknown[] = [];
  const onMessage = (event: MessageEvent) => { buffered.push(event.data); };
  const onError = () => { failed = true; };

  if (early && early.wh === workerHref) {
    // Adopt the Worker already started by `<head>`'s inline prestart script.
    worker = early.w;
    pending = worker;
    failed = early.fail();
    buffered.push(...early.buf.splice(0));
    early.off();
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    runtimeMark("runtime:worker-prestart");
  } else {
    if (early) {
      try { early.off(); early.w.terminate(); } catch { /* ignore */ }
    }
    try { worker = new NativeWorker(workerHref, { type: "module", name: PRESTART_NAME }); }
    catch { return null; }
    runtimeMark("runtime:worker-prestart");
    pending = worker;
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    // Queued until the Worker's module has evaluated; the plan arrives before anything else.
    let pageLogUrl: string | null = null;
    if (typeof cfg.base === "string" && cfg.base) {
      try { pageLogUrl = new URL("_tendril/log/page", new URL(cfg.base, location.href)).href; } catch { /* ignore */ }
    }
    worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm-plan", urls: wasm, ...(pageLogUrl ? { pageLogUrl } : {}) });
    if (pageLogUrl) {
      const url = pageLogUrl;
      fetch(url, { credentials: "same-origin", cache: "no-store" })
        .then(res => (res.ok ? res.json() : null))
        .then(
          data => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "page-log", url, data }); } catch { /* Terminated. */ } },
          () => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "page-log", url, data: null }); } catch { /* Terminated. */ } },
        );
    }
    for (const url of wasm) {
      compileFromDocument(url).then(
        module => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm", url, module }); } catch { /* Terminated. */ } },
        () => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm", url, module: null }); } catch { /* Terminated. */ } },
      );
    }
  }

  const release = () => {
    clearTimeout(timer);
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    pending = null;
  };
  const discard = () => { if (pending) { worker.terminate(); release(); } };
  const timer = setTimeout(discard, ADOPTION_WINDOW_MS);
  const hrefOf = (url: unknown) => { try { return new URL(String(url), document.baseURI).href; } catch { return null; } };
  return Object.freeze({
    take(url: string | URL) {
      if (!pending || hrefOf(url) !== workerHref) return undefined;
      const adopted = pending, replay = buffered.splice(0);
      release();
      if (failed) { adopted.terminate(); return undefined; }
      runtimeMark("runtime:worker-adopted");
      // After the caller attached its listeners (synchronously, right after the take).
      if (replay.length) queueMicrotask(() => { for (const data of replay) adopted.dispatchEvent(new MessageEvent("message", { data })); });
      return adopted;
    },
    discard,
  });
}
