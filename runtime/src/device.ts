import type { InstallationStatus, RuntimeLocalCopy, RuntimeInstallation } from "../../contract/index.mjs";
import type { Bus, TendrilConfig } from "./types";

/** Query parameter of a navigation that must reach the host (the service worker never answers it from a saved copy). */
export const SIGN_IN_PARAM = "_tendril_signin";
const FORGET_TIMEOUT_MS = 5_000;
/** Writes still undelivered to the host after this long count as undeliverable even while the device looks online. */
export const UNDELIVERED_GRACE_MS = 10_000;

/**
 * Only a confirmed on-log removal of this device's own key triggers a wipe. The admission
 * controller sets `selfRemoved` when the phase is `removed`, the key is on the verified
 * `$admission.admission.removed` list and two consecutive completed host control syncs
 * agreed. A host reply, a transient phase or a missing field never qualifies.
 */
export function confirmedRemoval(state: unknown): boolean {
  const value = state as { phase?: unknown; selfRemoved?: unknown } | null;
  return !!value && typeof value === "object" && value.phase === "removed" && value.selfRemoved === true;
}

/** After a removal wipe starts, `localStorage.setItem` and `sessionStorage.setItem` do nothing in this document (removal still works). */
function freezeWebStorage(): void {
  try {
    const proto = (globalThis as { Storage?: { prototype: Storage } }).Storage?.prototype;
    if (proto) Object.defineProperty(proto, "setItem", { value: function setItem() { /* Local data removed. */ }, configurable: true, writable: true });
  } catch { /* No Web Storage. */ }
}

/** After the wipes, opening an IndexedDB database in this document fails instead of recreating a removed one. */
function freezeIndexedDb(): void {
  try {
    const proto = (globalThis as { IDBFactory?: { prototype: IDBFactory } }).IDBFactory?.prototype;
    if (proto) Object.defineProperty(proto, "open", { value: function open() { throw new DOMException("This page's local data was removed from this device", "InvalidStateError"); }, configurable: true, writable: true });
  } catch { /* No IndexedDB. */ }
}

/** A device's undelivered write needs durable storage while it cannot reach the host. */
export function writeUndeliverable(input: { online: boolean; session: "active" | "expired"; hostReachable: boolean }): boolean {
  return !input.online || input.session === "expired" || !input.hostReachable;
}

interface ExtensionSource {
  extensions?: { call?(name: string, args: unknown[]): Promise<unknown>; subscribe?(listener: (message: unknown) => void): () => void };
}

export interface DeviceController {
  api: RuntimeLocalCopy;
  /** The service worker or publication watch saw the host's sign-in session lapse. */
  markExpired(): void;
  /** The runtime's publication watch link is up (true) or reconnecting (false). */
  setHostReachable(reachable: boolean): void;
  /** Observe the installed application participant's admission state for a confirmed removal. */
  attach(source: unknown): void;
}

export function createDevice(cfg: TendrilConfig, { bus, installation }: { bus: Bus; installation: RuntimeInstallation }): DeviceController {
  let session: "active" | "expired" = "active", hostReachable = true, forgetting: Promise<void> | undefined;
  let noticeVisible = false;
  const sessionListeners = new Set<(value: "active" | "expired") => void>();
  // Closed: this document's local data is being (or was) removed. Final for the document.
  let closed = false;
  const closeListeners = new Set<() => void>();
  const localData = new Set<() => Promise<unknown>>();
  const base = new URL(cfg.base, location.href).href;
  const dismissedKey = "tendril:storage-notice:" + base;
  const signInUrl = (() => { const url = new URL(location.href); url.hash = ""; url.searchParams.set(SIGN_IN_PARAM, "1"); return url.href; })();
  const storage = () => (typeof navigator !== "undefined" ? navigator.storage : undefined) as StorageManager | undefined;

  const persisted = async (): Promise<boolean | null> => {
    try { const s = storage(); return typeof s?.persisted === "function" ? await s.persisted() : null; } catch { return null; }
  };
  const request = async (): Promise<boolean | null> => {
    try {
      const s = storage();
      if (typeof s?.persist !== "function") return null;
      if (typeof s.persisted === "function" && await s.persisted()) return true;
      return await s.persist();
    } catch { return null; }
  };
  const setNotice = (visible: boolean) => {
    if (noticeVisible === visible) return;
    noticeVisible = visible;
    bus.emit("storage_notice", { visible });
  };
  const dismissed = () => { try { return localStorage.getItem(dismissedKey) === "1"; } catch { return false; } };

  // (a) Installed apps: Chromium grants persistence to installed apps without a prompt.
  const onInstallation = (status: InstallationStatus) => { if (status.state === "installed") void request(); };
  if (installation.status().state === "installed") void request();
  installation.on(onInstallation);

  const markExpired = () => {
    if (session === "expired") return;
    session = "expired";
    if (pending > 0) offerStorage();
    bus.emit("session", session);
    for (const listener of [...sessionListeners]) { try { listener(session); } catch { /* listener error */ } }
  };

  const renderRemovalPage = (reason: "removed" | "signed-out") => {
    const title = reason === "removed" ? "This device was removed" : "Signed out";
    const detail = reason === "removed"
      ? "An administrator removed this device from the page. Its local copy, keys and saved app files were deleted from this device."
      : "You signed out. This page's local copy, keys and saved app files were deleted from this device.";
    const head = document.createElement("head"), body = document.createElement("body");
    const meta = document.createElement("meta"); meta.name = "viewport"; meta.content = "width=device-width, initial-scale=1";
    const titleEl = document.createElement("title"); titleEl.textContent = title;
    head.append(meta, titleEl);
    const main = document.createElement("main");
    main.style.cssText = "font:1.05rem/1.5 system-ui,sans-serif;max-width:36rem;margin:0 auto;padding:2rem 1rem";
    const h1 = document.createElement("h1"); h1.textContent = title;
    const p = document.createElement("p"); p.textContent = detail;
    const link = document.createElement("a"); link.href = signInUrl; link.textContent = "Open this page again";
    main.append(h1, p, link);
    body.append(main);
    document.documentElement.replaceChildren(head, body);
    h1.tabIndex = -1; h1.focus();
  };

  const forgetServiceWorker = async () => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration(base).catch(() => undefined);
    const worker = registration?.active;
    if (worker) {
      await new Promise<void>(resolve => {
        const channel = new MessageChannel();
        const timer = setTimeout(resolve, FORGET_TIMEOUT_MS);
        channel.port1.onmessage = () => { clearTimeout(timer); channel.port1.close(); resolve(); };
        try { worker.postMessage({ t: "forget" }, [channel.port2]); } catch { clearTimeout(timer); resolve(); }
      });
    }
    await registration?.unregister().catch(() => false);
  };

  const forgetRuntimeKeys = () => {
    try {
      for (let index = localStorage.length - 1; index >= 0; index--) {
        const key = localStorage.key(index);
        if (key?.startsWith("tendril:") && key.endsWith(base)) localStorage.removeItem(key);
      }
    } catch { /* Storage unavailable. */ }
  };

  // From the first moment of a removal wipe, nothing in this document may write local data
  // again: `closed` turns true and close listeners run synchronously (starter helpers turn
  // their view store, draft, snapshot and flush paths into no-ops), and Web Storage writes
  // in this document become no-ops, so a late `pagehide` save cannot leave fresh data.
  // Every wipe registered when local data closes still runs, even one whose owner detaches
  // (and unregisters it) from a close listener.
  let wipesAtClose: Array<() => Promise<unknown>> = [];
  const close = () => {
    if (closed) return;
    closed = true;
    wipesAtClose = [...localData];
    for (const listener of [...closeListeners]) { try { listener(); } catch (error) { console.warn("[tendril] local close listener failed:", error); } }
    closeListeners.clear();
    freezeWebStorage();
  };

  // Sibling tabs of this page hold the same profile open; each detaches and wipes too.
  let siblings: BroadcastChannel | undefined;
  try { siblings = new BroadcastChannel("tendril-local:" + base); } catch { /* Single tab only. */ }
  const forget: RuntimeLocalCopy["forget"] = ({ reason }) => forgetting ??= (async () => {
    close();
    const wipes = new Set([...wipesAtClose, ...localData]);
    try { siblings?.postMessage({ t: "forget", reason }); } catch { /* Channel closed. */ }
    for (const wipe of wipes) { try { await wipe(); } catch (error) { console.warn("[tendril] local data wipe failed:", error); } }
    // The profile's databases are gone; opening any database now would recreate one.
    freezeIndexedDb();
    await forgetServiceWorker().catch(() => {});
    forgetRuntimeKeys();
    setNotice(false);
    renderRemovalPage(reason);
  })();

  if (siblings) siblings.onmessage = event => {
    const reason = (event.data as { t?: unknown; reason?: unknown } | null)?.reason;
    if ((event.data as { t?: unknown })?.t === "forget" && (reason === "removed" || reason === "signed-out")) void forget({ reason });
  };

  const api: RuntimeLocalCopy = Object.freeze({
    get session() { return session; },
    get closed() { return closed; },
    onClose(listener: () => void) {
      if (typeof listener !== "function") throw TypeError("Provide a close listener");
      if (closed) { listener(); return () => {}; }
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    onSession(listener: (value: "active" | "expired") => void) { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; },
    signInUrl,
    registerWipe(wipe: () => Promise<unknown>) {
      if (typeof wipe !== "function") throw TypeError("Register a local data wipe function");
      localData.add(wipe);
      return () => { localData.delete(wipe); };
    },
    forget,
    async signOut(options: { readonly removeData?: boolean } = {}) {
      // Removing this device's copy closes local data before the logout round trip.
      if (options.removeData) close();
      // Ending an already-expired session answers 401; either way this page is signed out.
      try {
        const response = await fetch(cfg.base + "_tendril/auth/logout", { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "manual" });
        await response.body?.cancel();
      } catch { /* Offline: the session cookie is cleared on the next sign-in. */ }
      if (options.removeData) await forget({ reason: "signed-out" });
      else markExpired();
    },
    storage: Object.freeze({
      get notice() { return noticeVisible; },
      dismissNotice() {
        try { localStorage.setItem(dismissedKey, "1"); } catch { /* Not remembered. */ }
        setNotice(false);
      },
      persisted,
      async request() { const granted = await request(); if (granted) setNotice(false); return granted; },
      // (b) The first local write this device could not deliver: explain, then ask on a click.
      get pendingDelivery() { return pending; },
    }),
  });

  // (b) The first time this device holds writes it could not deliver: the session's host
  // link reports `pending` facts the host has not received. Offline, signed out or with the
  // host unreachable that is immediate; otherwise only after UNDELIVERED_GRACE_MS, so an
  // ordinary write that is about to be pushed never raises the notice.
  let pending = 0, pendingTimer: ReturnType<typeof setTimeout> | undefined;
  const offerStorage = () => {
    if (pending === 0 || noticeVisible || dismissed() || forgetting) return;
    void persisted().then(value => { if (value === false && pending > 0) setNotice(true); });
  };
  const considerDelivery = () => {
    clearTimeout(pendingTimer); pendingTimer = undefined;
    if (pending === 0) return;
    const online = typeof navigator === "undefined" || navigator.onLine !== false;
    if (writeUndeliverable({ online, session, hostReachable })) offerStorage();
    else pendingTimer = setTimeout(offerStorage, UNDELIVERED_GRACE_MS);
  };
  const setPending = (count: unknown) => {
    const next = typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
    if (next === pending) return;
    const started = pending === 0;
    pending = next;
    if (pending === 0 || started) considerDelivery();
  };
  if (typeof window !== "undefined") window.addEventListener?.("offline", () => { if (pending > 0) offerStorage(); });

  let attached = false;
  return {
    api,
    markExpired,
    setHostReachable(reachable: boolean) { hostReachable = reachable; if (!reachable && pending > 0) offerStorage(); },
    attach(source: unknown) {
      if (attached) return;
      const extensions = (source as ExtensionSource | null)?.extensions;
      if (typeof extensions?.subscribe !== "function") return;
      attached = true;
      let pushed = false;
      const consider = (state: unknown) => { if (confirmedRemoval(state)) void forget({ reason: "removed" }); };
      try {
        extensions.subscribe(message => {
          const value = message as { topic?: unknown; state?: unknown } | null;
          if (value?.topic === "admission") consider(value.state);
          else if (value?.topic === "delivery") { pushed = true; setPending((value.state as { pending?: unknown } | null)?.pending); }
        });
        void Promise.resolve(extensions.call?.("admission.state", [])).then(consider, () => {});
        // The initial read must not overwrite a newer pushed count.
        void Promise.resolve(extensions.call?.("delivery.pending", [])).then(value => { if (!pushed) setPending((value as { pending?: unknown } | null)?.pending); }, () => {});
      } catch { /* An owner without admission has no removal to observe. */ }
    },
  };
}
