// Start the page's Worker from the document, before the page's own modules have loaded.
//
// The host passes the entry document's boot hints (`__TENDRIL__.boot`, from the build's
// tendriller-boot.json): the page Worker's module URL and the WASM it compiles at start. As soon
// as the runtime script runs, this
// - starts that Worker (it fetches its module graph meanwhile), and
// - fetches each WASM file, consuming the document's `Link: rel=preload; as=fetch; crossorigin`
//   for it, compiles it (`WebAssembly.compileStreaming`) and posts the compiled module to the
//   Worker, which uses it instead of downloading and compiling its own copy.
// The page adopts the Worker with an ordinary `new Worker(sameUrl, { type: "module" })` (as
// Chronolog's `connectTabWorkerOwner` does inside `openBrowserOwner`): the first such
// construction returns the started Worker, with any message it posted meanwhile replayed.
// Every other construction, and any construction after the Worker failed or after the adoption
// window, creates a new Worker as usual.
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
  const response = await fetch(url);
  if (!response.ok) throw new Error(`WASM ${url}: ${response.status}`);
  // Streaming needs the exact media type; the host serves every published .wasm with it.
  if (typeof WebAssembly.compileStreaming === "function" && /^application\/wasm\b/i.test(response.headers.get("Content-Type") ?? "")) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/** Start the page Worker named by `cfg.boot` and compile its WASM; returns whether it started. */
export function prestartPageWorker(cfg: TendrilConfig, scope: typeof globalThis = globalThis): boolean {
  const boot = cfg.boot, publication = cfg.publication;
  const NativeWorker = scope.Worker;
  if (!boot?.worker || !publication || typeof NativeWorker !== "function") return false;
  // A device whose page data was removed runs none of the page (removal-gate.ts), unless this is
  // the sign-in navigation that opens it again.
  try {
    if (localDataRemoved() && !new URL(location.href).searchParams.has(SIGN_IN_PARAM)) return false;
  } catch { /* Storage unavailable: the page decides. */ }
  let base: URL, workerHref: string, wasm: string[];
  try {
    base = new URL(publication.base, location.href);
    workerHref = new URL(encodePublicationPath(boot.worker), base).href;
    wasm = (boot.wasm ?? []).map(path => new URL(encodePublicationPath(path), base).href);
  } catch { return false; }

  let worker: Worker;
  try { worker = new NativeWorker(workerHref, { type: "module", name: PRESTART_NAME }); }
  catch { return false; }
  runtimeMark("runtime:worker-prestart");
  let pending: Worker | null = worker, failed = false;
  const buffered: unknown[] = [];
  const onMessage = (event: MessageEvent) => { buffered.push(event.data); };
  const onError = () => { failed = true; };
  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", onError);
  // Queued until the Worker's module has evaluated; the plan arrives before anything else.
  worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm-plan", urls: wasm });
  for (const url of wasm) {
    compileFromDocument(url).then(
      module => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm", url, module }); } catch { /* Terminated. */ } },
      () => { try { worker.postMessage({ protocol: PRESTART_PROTOCOL, type: "wasm", url, module: null }); } catch { /* Terminated. */ } },
    );
  }

  const release = () => {
    clearTimeout(timer);
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    if (scope.Worker === adopting) scope.Worker = NativeWorker;
    pending = null;
  };
  const timer = setTimeout(() => { worker.terminate(); release(); }, ADOPTION_WINDOW_MS);
  const hrefOf = (url: unknown) => { try { return new URL(String(url), document.baseURI).href; } catch { return null; } };
  const adopting = new Proxy(NativeWorker, {
    construct(target, args, newTarget) {
      const [url, options] = args as [unknown, WorkerOptions | undefined];
      if (pending && options?.type === "module" && hrefOf(url) === workerHref) {
        const adopted = pending, replay = buffered.splice(0);
        release();
        if (!failed) {
          runtimeMark("runtime:worker-adopted");
          // After the caller attached its listeners (synchronously, right after construction).
          queueMicrotask(() => { for (const data of replay) adopted.dispatchEvent(new MessageEvent("message", { data })); });
          return adopted;
        }
        adopted.terminate();
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  scope.Worker = adopting;
  return true;
}
