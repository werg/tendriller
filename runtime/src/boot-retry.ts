// Recovery for a page whose own module scripts fail to load (a 5xx, a truncated response, a
// dropped connection on a flaky first visit). Such a failure fires `error` on the
// `<script type="module">` element and nothing else: the page code never runs, so without this
// the document sits on its static loading copy forever.
//
// A failed fetch stays failed in the document's module map, so a retry must not ask for the
// same URL again. The first retries re-add the failed entry script under a fresh query
// (`?tendril-retry=N`); that recovers a failed entry module. A failed dependency of the entry
// stays failed for this document, so later retries reload the document, once a probe shows it is
// reachable again (a reload into a 5xx would leave only the browser's error page). Waits back
// off with jitter from 1 s doubling to 30 s, carry across those reloads (sessionStorage), are
// shown in a status notice ("Opening retries in N s…"), and coming back online retries at once.
// Evaluation errors in page code are not load failures and are left alone.

import { localDataRemoved } from "./device";

const STORAGE_KEY = "tendril:boot-retry";
/** Cache-busting re-adds of the entry script before falling back to a reload. */
const ENTRY_RETRIES = 2;
/** A stored attempt older than this belongs to an earlier visit. */
const ATTEMPT_MEMORY_MS = 10 * 60_000;
const RETRY_PARAM = "tendril-retry";

export function bootRetryDelay(attempt: number, random = Math.random): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.5 + random() * 0.5));
}

interface StoredAttempt { readonly path: string; readonly attempt: number; readonly at: number }

function readAttempt(): number {
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null") as StoredAttempt | null;
    if (stored && stored.path === location.pathname && Date.now() - stored.at < ATTEMPT_MEMORY_MS && Number.isSafeInteger(stored.attempt)) return stored.attempt;
  } catch { /* No session storage: start over. */ }
  return 0;
}
function writeAttempt(attempt: number): void {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ path: location.pathname, attempt, at: Date.now() } satisfies StoredAttempt)); } catch { /* Best effort. */ }
}
function clearAttempt(): void {
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Best effort. */ }
}

function createNotice(): { show(text: string): void; hide(): void } {
  let host: HTMLElement | null = null, text: HTMLElement | null = null;
  return {
    show(value) {
      if (!host) {
        host = document.createElement("tendril-boot-retry");
        host.style.cssText = "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 32px)";
        const shadow = host.attachShadow({ mode: "open" });
        text = document.createElement("p");
        text.setAttribute("role", "status");
        text.style.cssText = "margin:0;padding:10px 14px;border-radius:10px;font:14px/1.4 system-ui,sans-serif;background:#1f2933;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25)";
        shadow.append(text);
        (document.body ?? document.documentElement).append(host);
      }
      text!.textContent = value;
    },
    hide() { host?.remove(); host = text = null; },
  };
}

/** Install the module-script recovery. Call before the page's module scripts run (the deferred runtime does). */
export function installBootRetry(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const notice = createNotice();
  let attempt = readAttempt(), failed: HTMLScriptElement | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  let countdown: ReturnType<typeof setInterval> | undefined, retryNow: (() => void) | null = null;

  const clearWait = () => {
    clearTimeout(timer); clearInterval(countdown); timer = countdown = undefined; retryNow = null;
    window.removeEventListener("online", onOnline);
  };
  const onOnline = () => retryNow?.();

  const reachable = async (): Promise<boolean | "gone"> => {
    try {
      const { ok, status } = await fetch(location.href, { cache: "no-store", credentials: "same-origin" });
      return status === 404 || status === 410 ? "gone" : ok;
    } catch { return false; }
  };

  const requestPublicationRefresh = (): Promise<void> => new Promise(resolve => {
    try {
      const controller = navigator.serviceWorker?.controller;
      if (!controller) { resolve(); return; }
      if (typeof MessageChannel === "function") {
        const channel = new MessageChannel();
        const done = () => { clearTimeout(timer); channel.port1.onmessage = null; resolve(); };
        const timer = setTimeout(done, 250);
        channel.port1.onmessage = done;
        controller.postMessage({ t: "publication_refresh" }, [channel.port2]);
        return;
      }
      controller.postMessage({ t: "publication_refresh" });
    } catch { /* Best effort. */ }
    resolve();
  });

  const retry = async () => {
    const script = failed;
    if (!script) return;
    if (script.src && attempt <= ENTRY_RETRIES) {
      const url = new URL(script.src);
      url.searchParams.set(RETRY_PARAM, String(attempt));
      const next = document.createElement("script");
      next.type = "module";
      next.src = url.href;
      next.dataset.tendrilRetry = String(attempt);
      next.addEventListener("load", () => { failed = null; clearAttempt(); notice.hide(); }, { once: true });
      // Its `error` reaches the capture listener below and schedules the next attempt.
      script.after(next);
      return;
    }
    const answer = await reachable();
    // Deleted, or its link withdrawn: another try finds nothing either
    if (answer === "gone") {
      clearAttempt();
      notice.show("This page is no longer here.");
      return;
    }
    if (answer) {
      writeAttempt(attempt);
      await requestPublicationRefresh();
      location.reload();
    }
    else schedule();
  };

  function schedule(): void {
    clearWait();
    attempt += 1;
    const delayMs = bootRetryDelay(attempt);
    const due = Date.now() + delayMs;
    const render = () => notice.show(`This page did not finish loading. Opening retries in ${Math.max(1, Math.ceil((due - Date.now()) / 1000))} s…`);
    render();
    countdown = setInterval(render, 1_000);
    retryNow = () => { clearWait(); notice.show("This page did not finish loading. Opening again…"); void retry(); };
    timer = setTimeout(retryNow, delayMs);
    window.addEventListener("online", onOnline);
  }

  const onError = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLScriptElement) || target.type !== "module") return;
    // Only the document's own module scripts (they run before `load`) and this module's retries;
    // a module script a page inserts later is the page's to handle.
    if (loaded && target.dataset.tendrilRetry === undefined) return;
    // A document held at the removal page drops the page's scripts on purpose.
    if (localDataRemoved()) return;
    failed = target;
    schedule();
  };
  // Script `error` events do not bubble; the capture phase sees them.
  window.addEventListener("error", onError, true);
  // A load that completed with no failure ends any retry sequence of an earlier reload.
  let loaded = document.readyState === "complete";
  const onLoad = () => { loaded = true; if (!failed) clearAttempt(); };
  if (loaded) onLoad(); else window.addEventListener("load", onLoad, { once: true });
  return () => { clearWait(); window.removeEventListener("error", onError, true); window.removeEventListener("load", onLoad); notice.hide(); };
}
