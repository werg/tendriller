import { branded } from "./brand";
import type { InstallationStatus, RuntimeLocalCopy, RuntimeInstallation } from "../../contract/index.mjs";
import type { Bus, TendrilConfig } from "./types";
import { runtimeMark } from "./perf";
import { watchNameNotice } from "./name-notice";
import type { HostUiView } from "./host-ui";
import { watchBuiltinLoading } from "./builtin-loading";
import { attachDirectP2pExtensions } from "./direct-p2p-bridge";

/** Query parameter of a navigation that must reach the host (the service worker never answers it from a saved copy). */
export const SIGN_IN_PARAM = "_tendril_signin";
const FORGET_TIMEOUT_MS = 5_000;
/** Writes still undelivered to the host after this long count as undeliverable even while the device looks online. */
export const UNDELIVERED_GRACE_MS = 10_000;

/**
 * Only a confirmed on-log removal of this device's own key triggers a wipe. The admission
 * controller sets `selfRemoved` when the phase is `removed`, the key is on the verified
 * removed list of the page's roster and two consecutive completed host control syncs
 * agreed. A host reply, a transient phase or a missing field never qualifies.
 */
export function confirmedRemoval(state: unknown): boolean {
  const value = state as { phase?: unknown; selfRemoved?: unknown } | null;
  return !!value && typeof value === "object" && value.phase === "removed" && value.selfRemoved === true;
}

/**
 * One page owns its origin, so every tab of it, whatever base it entered through (`/s/<key>/`
 * or the bare `/`), shares this channel and the removal marker below.
 */
const LOCAL_CHANNEL = "tendril-local";
/**
 * The removal marker: `{ reason, at }`, written to `localStorage` when local data closes. It is
 * not page data. A tab that boots, or comes back from the back/forward cache, while it is set
 * shows the removal page and writes nothing; a sibling tab that missed the channel message
 * sees it through the `storage` event. Only a sign-in navigation (`?_tendril_signin=1`, the
 * removal page's "Open this page again") clears it.
 */
export const REMOVED_MARKER = "tendril:local-removed";
/**
 * The closing tab deletes nothing until every live sibling it knows of has acknowledged the
 * close and no channel message has arrived for this long (a sibling that announced itself
 * just before the close, or an ack from a tab this one had not heard of yet).
 */
export const CLOSE_QUIET_MS = 50;
/** A known sibling that never acknowledges (frozen, or gone without saying so) holds deletion at most this long. */
export const CLOSE_ACK_MAX_MS = 1_000;
const SWEEP_TIMEOUT_MS = 3_000;
type ForgetReason = "removed" | "signed-out";
const forgetReason = (value: unknown): ForgetReason | null => value === "removed" || value === "signed-out" ? value : null;

function readRemovedMarker(): ForgetReason | null {
  try {
    const raw = localStorage.getItem(REMOVED_MARKER);
    return raw === null ? null : forgetReason((JSON.parse(raw) as { reason?: unknown } | null)?.reason) ?? "removed";
  } catch { return null; }
}

/** Whether this page's data was removed from this device (the removal marker is set). */
export function localDataRemoved(): boolean { return readRemovedMarker() !== null; }

/** Called by the runtime when a sign-in navigation reached the host: the person opened this page again. */
export function clearRemovedMarker(): void {
  try { localStorage.removeItem(REMOVED_MARKER); } catch { /* Storage unavailable. */ }
}

const removedError = () => new DOMException("This page's local data was removed from this device", "InvalidStateError");
function replaceMethod(proto: object | undefined, name: string, value: (...args: never[]) => unknown): void {
  try { if (proto) Object.defineProperty(proto, name, { value, configurable: true, writable: true }); } catch { /* Not replaceable. */ }
}

/**
 * From the close on, this document creates no local data: Web Storage `setItem` does nothing
 * (removal still works), `indexedDB.open` throws (`deleteDatabase` still works), no Worker
 * can start (a session Worker would recreate the profile's databases and key), and no service
 * worker registers or Cache Storage cache opens.
 */
function freezeLocalWrites(): void {
  const scope = globalThis as Record<string, unknown> & { Storage?: { prototype: Storage }; IDBFactory?: { prototype: IDBFactory };
    ServiceWorkerContainer?: { prototype: ServiceWorkerContainer }; CacheStorage?: { prototype: CacheStorage } };
  replaceMethod(scope.Storage?.prototype, "setItem", function setItem() { /* Local data removed. */ });
  replaceMethod(scope.IDBFactory?.prototype, "open", function open() { throw removedError(); });
  replaceMethod(scope.ServiceWorkerContainer?.prototype, "register", function register() { return Promise.reject(removedError()); });
  replaceMethod(scope.CacheStorage?.prototype, "open", function open() { return Promise.reject(removedError()); });
  for (const name of ["Worker", "SharedWorker"]) {
    if (typeof scope[name] !== "function") continue;
    try { Object.defineProperty(scope, name, { value: function RemovedWorker() { throw removedError(); }, configurable: true, writable: true }); } catch { /* Not replaceable. */ }
  }
}

/** Delete every `chronolog-*` database left at this origin (one page owns it); a blocked delete finishes once its holder lets go. */
async function sweepDatabases(): Promise<void> {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (typeof factory?.databases !== "function") return;
  const names = (await factory.databases().catch(() => [])).map(db => db.name).filter((name): name is string => !!name?.startsWith("chronolog-"));
  await Promise.all(names.map(name => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, SWEEP_TIMEOUT_MS);
    const done = () => { clearTimeout(timer); resolve(); };
    try { const request = factory.deleteDatabase(name); request.onsuccess = done; request.onerror = done; } catch { done(); }
  })));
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

export function createDevice(cfg: TendrilConfig, { bus, installation, hostUi = null }: { bus: Bus; installation: RuntimeInstallation; hostUi?: HostUiView | null }): DeviceController {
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

  // The removal page replaces the whole document and carries no element ids, so a page
  // handler that runs after the swap finds none of the app's elements (null, not a stale node).
  let removalShown: { reason: ForgetReason; head: HTMLElement; body: HTMLElement } | undefined;
  const renderRemovalPage = (reason: "removed" | "signed-out") => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    // Still parsing, before the parser made <html>: the observer in holdPageCode renders it then.
    if (!root) return;
    if (removalShown?.reason === reason && removalShown.body.isConnected) return;
    const title = reason === "removed" ? "This device was removed" : "Signed out";
    const detail = reason === "removed"
      ? "An administrator removed this device from the page. Its local copy, keys and saved app files were deleted from this device."
      : "You signed out. This page's local copy, keys and saved app files were deleted from this device.";
    const head = document.createElement("head"), body = document.createElement("body");
    removalShown = { reason, head, body };
    const meta = document.createElement("meta"); meta.name = "viewport"; meta.content = "width=device-width, initial-scale=1";
    const titleEl = document.createElement("title"); titleEl.textContent = title;
    const style = document.createElement("style");
    style.textContent = `
      html{color-scheme:light dark;background:#f6f1e7;color:#1b2621;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
      @media(prefers-color-scheme:dark){html{background:#101814;color:#edf2ef}}
      body{margin:0;padding:2.5rem 1.25rem}
      main{max-width:34rem;margin:0 auto;padding:1.75rem;border-radius:18px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);background:color-mix(in srgb,currentColor 3%,transparent)}
      h1{margin:0 0 .65rem;font-size:1.35rem;line-height:1.25}
      p{margin:0 0 1.15rem;opacity:.85}
      .actions{display:flex;flex-wrap:wrap;gap:.65rem;align-items:center}
      a.btn,button.btn{display:inline-flex;align-items:center;padding:.6rem 1.05rem;border-radius:10px;font:600 .95rem/1.2 inherit;text-decoration:none;cursor:pointer;border:1px solid color-mix(in srgb,currentColor 20%,transparent);background:transparent;color:inherit}
      a.btn.primary{background:#165c43;border-color:#165c43;color:#fff}
    `;
    head.append(meta, titleEl, style);
    const main = document.createElement("main");
    const h1 = document.createElement("h1"); h1.textContent = title;
    const p = document.createElement("p"); p.textContent = detail;
    const actions = document.createElement("div"); actions.className = "actions";
    const link = document.createElement("a"); link.className = "btn primary"; link.href = signInUrl; link.textContent = "Open this page again";
    actions.append(link);
    if (reason === "signed-out") {
      try {
        const serviceOrigin = new URL(signInUrl, location.href).origin;
        if (serviceOrigin && serviceOrigin !== location.origin) {
          // The service confirms before it signs out; it refuses a logout POST from this page's origin.
          const acctOut = document.createElement("a");
          acctOut.href = `${serviceOrigin}/auth/logout`;
          acctOut.className = "btn";
          acctOut.textContent = branded("Sign out of Tendriller account too");
          actions.append(acctOut);
        }
      } catch { /* ignore */ }
    }
    main.append(h1, p, actions);
    body.append(main);
    root.replaceChildren(head, body);
    h1.tabIndex = -1; h1.focus?.();
  };

  // Page code (the page's own scripts) is still ahead while this runtime boots during parsing
  // (a parser-inserted runtime script, or a test's init script) or as the deferred runtime
  // script, which runs before the page's module scripts; it has started once
  // DOMContentLoaded fired. A close before then holds the page code: it never runs.
  let pageCodeAhead = typeof document !== "undefined" && (document.readyState === "loading" ||
    (document.readyState === "interactive" && !!document.currentScript));
  if (pageCodeAhead) document.addEventListener?.("DOMContentLoaded", () => { pageCodeAhead = false; }, { once: true });
  const holdPageCode = (reason: ForgetReason) => {
    if (!pageCodeAhead) return;
    pageCodeAhead = false;
    if (document.readyState === "loading") {
      // Still parsing: every node the parser adds from here on goes. A script removed before
      // its end tag is parsed never runs; its type changes too, so nothing can prepare it.
      const sweep = (records: MutationRecord[]) => {
        for (const record of records) for (const node of record.addedNodes) {
          // The doctype and <html> stay; so does the removal page with whatever the runtime adds to it.
          if (record.target === document || node === removalShown?.head || node === removalShown?.body ||
            removalShown?.head.contains(record.target) || removalShown?.body.contains(record.target)) continue;
          if ((node as Element).localName === "script") (node as HTMLScriptElement).type = "text/x-tendril-held";
          (node as ChildNode).remove();
        }
        renderRemovalPage(reason);
      };
      const observer = new MutationObserver(sweep);
      observer.observe(document, { childList: true, subtree: true });
      document.addEventListener("DOMContentLoaded", () => { sweep(observer.takeRecords()); observer.disconnect(); }, { once: true });
    } else if (!document.querySelector("plaintext[data-tendril-held]")) {
      // The deferred runtime, with the page's module scripts already queued behind it (the
      // host's removal gate held the document unless the removal began after it was parsed):
      // a fresh document drops them.
      try { document.open(); document.write("<!doctype html>"); document.close(); }
      catch { try { window.stop(); } catch { /* Nothing more to stop. */ } }
    }
    renderRemovalPage(reason);
  };

  // Every service worker registered at this origin (one per base the page was entered through).
  const forgetServiceWorker = async () => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const container = navigator.serviceWorker;
    const registrations = typeof container.getRegistrations === "function"
      ? await container.getRegistrations().catch(() => [] as readonly ServiceWorkerRegistration[])
      : [await container.getRegistration(base).catch(() => undefined)].filter((item): item is ServiceWorkerRegistration => !!item);
    // Every worker of a registration hears the forget: one still installing (a base entered for
    // the first time) is saving the whole release, and unregistering alone would let it finish.
    await Promise.all(registrations.map(async registration => {
      const workers = new Set([registration.installing, registration.waiting, registration.active].filter((item): item is ServiceWorker => !!item));
      await Promise.all([...workers].map(worker => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        const timer = setTimeout(resolve, FORGET_TIMEOUT_MS);
        channel.port1.onmessage = () => { clearTimeout(timer); channel.port1.close(); resolve(); };
        try { worker.postMessage({ t: "forget" }, [channel.port2]); } catch { clearTimeout(timer); resolve(); }
      })));
      await registration.unregister().catch(() => false);
    }));
  };

  // The runtime's own keys for every base of this origin; the removal marker stays.
  const forgetRuntimeKeys = () => {
    try {
      for (let index = localStorage.length - 1; index >= 0; index--) {
        const key = localStorage.key(index);
        if (key?.startsWith("tendril:") && key !== REMOVED_MARKER) localStorage.removeItem(key);
      }
    } catch { /* Storage unavailable. */ }
  };

  // Sibling tabs of this page (any base) hold the same profile open. The channel is per origin.
  // Each open tab announces itself (`hello`) at boot, when it becomes visible or resumes, and
  // answers another tab's `hello` (`here`); it says `bye` when it is hidden in the back/forward
  // cache, frozen or unloaded. A tab that is not live writes nothing, and it honours the removal
  // marker when it comes back, so the closer waits only for the live siblings it knows of.
  const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let siblings: BroadcastChannel | undefined;
  try { siblings = new BroadcastChannel(LOCAL_CHANNEL); } catch { /* Single tab only. */ }
  const post = (message: Record<string, unknown>) => { try { siblings?.postMessage(message); } catch { /* Channel closed. */ } };
  const liveSiblings = new Set<string>(), ackedClose = new Set<string>();
  let lastHeard = 0;
  const announce = () => { if (!closed) post({ t: "hello", from: tabId }); };

  // From the first moment of a removal wipe, nothing in this document may write local data
  // again: `closed` turns true and close listeners run synchronously (starter helpers turn
  // their view store, draft, snapshot and flush paths into no-ops), the removal marker is
  // written, every sibling tab is told to close, and this document's local writes stop
  // (`freezeLocalWrites`), so a late `pagehide` save cannot leave fresh data. Every wipe
  // registered when local data closes still runs, even one whose owner detaches (and
  // unregisters it) from a close listener.
  let wipesAtClose: Array<() => Promise<unknown>> = [];
  const close = (reason: ForgetReason) => {
    if (closed) return;
    closed = true;
    wipesAtClose = [...localData];
    try { localStorage.setItem(REMOVED_MARKER, JSON.stringify({ reason, at: Date.now() })); } catch { /* Storage unavailable. */ }
    post({ t: "close", reason, from: tabId });
    for (const listener of [...closeListeners]) { try { listener(); } catch (error) { console.warn("[tendril] local close listener failed:", error); } }
    closeListeners.clear();
    freezeLocalWrites();
    // Closed before the page's own code started (a boot with the removal marker, or a sibling's
    // close while this tab was still loading): that code never runs, and the removal page shows now.
    holdPageCode(reason);
  };

  // Siblings ack the close. Nothing is deleted until every known live sibling acked and the
  // channel stayed quiet for CLOSE_QUIET_MS (at most CLOSE_ACK_MAX_MS after the close), so every
  // live tab has stopped writing first. A tab alone deletes CLOSE_QUIET_MS after its close.
  const ackWindow = async () => {
    if (!siblings) return;
    const started = Date.now();
    lastHeard = started;
    for (;;) {
      const now = Date.now();
      const waiting = [...liveSiblings].some(id => !ackedClose.has(id));
      const done = (capped: boolean) => runtimeMark("local:ack-window", { ms: now - started, capped, live: liveSiblings.size, acked: ackedClose.size,
        unacked: [...liveSiblings].filter(id => !ackedClose.has(id)).length });
      if (now - started >= CLOSE_ACK_MAX_MS) return done(true);
      const quietFor = now - lastHeard;
      if (!waiting && quietFor >= CLOSE_QUIET_MS) return done(false);
      await new Promise(resolve => setTimeout(resolve, waiting ? 10 : Math.max(5, CLOSE_QUIET_MS - quietFor)));
    }
  };

  const forget: RuntimeLocalCopy["forget"] = ({ reason }) => forgetting ??= (async () => {
    close(reason);
    await ackWindow();
    // Diagnostics: how long each wipe stage took (`local:wiped`), to attribute a slow removal.
    let stageAt = Date.now();
    const stages: Record<string, number> = {};
    const stage = (name: string) => { const at = Date.now(); stages[name] = at - stageAt; stageAt = at; };
    const wipes = new Set([...wipesAtClose, ...localData]);
    for (const wipe of wipes) { try { await wipe(); } catch (error) { console.warn("[tendril] local data wipe failed:", error); } }
    stage("wipes");
    // Whatever a wipe did not cover (a profile no tab of this document opened, a database a
    // sibling recreated before its close) goes too.
    await sweepDatabases().catch(() => {});
    stage("sweep");
    await forgetServiceWorker().catch(() => {});
    stage("serviceWorker");
    forgetRuntimeKeys();
    runtimeMark("local:wiped", { ...stages, count: wipes.size });
    setNotice(false);
    renderRemovalPage(reason);
  })();

  // A sibling's close needs no confirmation of this tab's own: it already confirmed (or the
  // person chose "Sign out and remove"). Close at once, ack, then wipe and show the removal page.
  if (siblings) siblings.onmessage = event => {
    const data = event.data as { t?: unknown; reason?: unknown; from?: unknown; to?: unknown } | null;
    const from = typeof data?.from === "string" ? data.from : null;
    if (!from || from === tabId) return;
    lastHeard = Date.now();
    if (data?.t === "hello") { liveSiblings.add(from); if (!closed) post({ t: "here", from: tabId, to: from }); return; }
    if (data?.t === "here") { if (data.to === tabId) liveSiblings.add(from); return; }
    if (data?.t === "bye") { liveSiblings.delete(from); return; }
    if (data?.t === "closed") { if (data.to === tabId) { liveSiblings.add(from); ackedClose.add(from); } return; }
    const reason = forgetReason(data?.reason);
    if (data?.t !== "close" || !reason) return;
    void forget({ reason });
    post({ t: "closed", from: tabId, to: from });
  };
  // A tab that missed the channel message (or was in the back/forward cache) sees the marker.
  const honourMarker = () => { const reason = readRemovedMarker(); if (reason && !closed) void forget({ reason }); };
  const leave = () => { if (!closed) post({ t: "bye", from: tabId }); };
  if (typeof window !== "undefined") {
    window.addEventListener?.("storage", event => { if ((event as StorageEvent).key === REMOVED_MARKER && (event as StorageEvent).newValue !== null) honourMarker(); });
    window.addEventListener?.("pageshow", event => { if ((event as PageTransitionEvent).persisted) { honourMarker(); announce(); } });
    window.addEventListener?.("pagehide", leave);
  }
  if (typeof document !== "undefined") {
    document.addEventListener?.("visibilitychange", () => { if (document.visibilityState === "visible") { honourMarker(); announce(); } });
    // Page Lifecycle: a frozen tab runs no code (so it writes nothing) and checks the marker when it resumes.
    document.addEventListener?.("freeze", leave);
    document.addEventListener?.("resume", () => { honourMarker(); announce(); });
  }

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
      if (options.removeData) close("signed-out");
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

  // A tab opened or reloaded after this page's data was removed from this device shows the
  // removal page and creates nothing (no Worker, database or key) until a sign-in navigation.
  // The page's own code never runs in it (holdPageCode).
  honourMarker();
  announce();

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
      // The first time this person is a member here: how others see them, editably (name-notice.ts)
      // (unless the page asks itself: `tendril.hostUi.configure({ nameNotice: "page" })`)
      try { watchNameNotice(extensions, hostUi); } catch { /* No notice. */ }
      // While the page waits on SQL or the Linux machine to load: a small line saying so (builtin-loading.ts)
      try { watchBuiltinLoading(extensions); } catch { /* No line. */ }
      // Enable Zero-Server Direct P2P pairing in Sync & Connections on every page with an owner
      try { attachDirectP2pExtensions(extensions); } catch { /* No manual P2P. */ }
    },
  };
}
