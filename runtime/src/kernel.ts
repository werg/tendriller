import { scheduleParanoiaNotice } from "./paranoia-notice";
import { installLimitNotice } from "./limit-notice";
import { validateDocumentContext, resolveDocumentUrl, guardLiveHistoryNavigation } from "./document";
import { readPerf, runtimeMark } from "./perf";
import { renderQrSvg } from "./qr";
import { explicitlyPinned, watchPublicationUpdates } from "./updates";
import { createSlotManager } from "./slots";
import { buildFacetUrl, mountFacets } from "./facets";
// Importing this module mounts nothing and requests no device permissions.
// One application session owns data. A page owns all application UI.
import { createCore } from "./core";
import { describeCapabilities, observeCapabilities } from "./capabilities";
import { installSensorWrappers } from "./sensors";
import { runtimeAsset } from "./assets";
import { savePublicationOffline } from "./publication";
import { createInstallation } from "./installation";
import { clearRemovedMarker, createDevice, SIGN_IN_PARAM } from "./device";
import type { TendrilConfig } from "./types";
import type { RuntimeApi, RuntimeServices } from "../../contract/index.mjs";
import { createTransportBinding } from "./transport";
import { attachErrorReporter, createErrorTracker } from "./errors";
import { createSignalBinding } from "../../contract/signals.mjs";
import { createWakeLockLease } from "./wake-lock";
import { createShareTarget } from "./share-target";
import { createNotifications } from "./notifications";
import { createAgentsStore } from "./agents";
import { createChatStore } from "./chat";
import { createHostUi } from "./host-ui";
import { createBroadcastsStore } from "./broadcasts";
import { requestDirectP2pOpen } from "./direct-p2p-bridge";

async function registerServiceWorker(
  cfg: TendrilConfig,
  core: ReturnType<typeof createCore>,
  getPublication: () => import("../../contract/index.mjs").PublicationManifest | null | undefined = () => cfg.publication,
): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator) || !getPublication()) return null;
  if (window.__TENDRIL_NO_SW__) return null;
  try {
    const registration = await navigator.serviceWorker.register(cfg.base + "_tendril/sw.js", { scope: cfg.base, updateViaCache: "all" });
    // Blocked or unavailable support must not leave callbacks holding no registration.
    if (!registration) return null;
    const announce = () => {
      const pub = getPublication();
      if (!pub) return;
      // A worker can stop between selection and messaging. The explicit save
      // acknowledgement determines success; an advisory announcement must not
      // invalidate registration and cause duplicate listeners on a later retry.
      try { (registration.active || registration.waiting || registration.installing)?.postMessage({ t: "publication", page: cfg.id, publication: pub }); }
      catch { /* A later activation or explicit save can announce again. */ }
    };
    navigator.serviceWorker.addEventListener("controllerchange", announce);
    navigator.serviceWorker.addEventListener("message", event => {
      if (event.data?.t === "publication_request") announce();
    });
    // Defer initial background offline-save announcement until after critical boot traffic settles.
    const scheduleAnnounce = () => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === "function") ric(announce, { timeout: 2500 });
      else setTimeout(announce, 1500);
    };
    if (document.readyState === "complete") scheduleAnnounce();
    else window.addEventListener("load", scheduleAnnounce, { once: true });
    return registration;
  } catch (error) {
    console.info("[tendril] offline support unavailable:", error instanceof Error ? error.message : error);
    return null;
  }
}

export interface RuntimeOptions {
  application?: import("../../contract/application.mjs").ApplicationBackend;
  signals?: import("../../contract/signals.mjs").Signals;
  /** Open the page's publication watch and switch to a newly selected release at the next safe point (the hosted tendril.js entry does). */
  watchPublication?: boolean;
  /** Show the paranoid-preference notice the host put in this viewer's document (`cfg.paranoia`; the hosted tendril.js entry does). */
  paranoiaNotice?: boolean;
  /** The Worker the document prestarted (prestart.ts); `tendril.takeWorker` hands it over once. */
  prestarted?: import("./prestart").PrestartedWorker | null;
}
export function startRuntime(cfg: TendrilConfig, options: RuntimeOptions = {}): RuntimeApi {
  runtimeMark("runtime:start");
  validateDocumentContext(cfg);
  const agents = createAgentsStore(cfg);
  const chat = createChatStore(cfg);
  // What the page shows of the runtime's own chrome (host-ui.ts): the utility and name notice read it
  const hostUi = createHostUi();
  agents.api.onChange(roster => {
    if (roster.people) chat.view.setPeople(roster.people);
  });
  const broadcasts = createBroadcastsStore(cfg, { autoFetch: options.watchPublication === true });
  const core = createCore(cfg, options.application);
  // A viewer who prefers paranoid pages is told when this one is not (paranoia-notice.ts; the hosted entry only).
  if (options.paranoiaNotice === true) scheduleParanoiaNotice(cfg);
  // Platform-wide limit & proactive 80%/95% quota banner across tabs and Workers (limit-notice.ts).
  const limitNotice = installLimitNotice(cfg);
  // A sign-in navigation reached the host and came back signed in: drop its marker. It is
  // also how a person opens this page again after its data was removed from this device
  // (the removal page's link), so the removal marker goes too, before the device boots.
  try {
    const here = new URL(location.href);
    if (here.searchParams.has(SIGN_IN_PARAM)) {
      clearRemovedMarker();
      here.searchParams.delete(SIGN_IN_PARAM); history.replaceState(history.state, "", here.href);
    }
  } catch { /* No history in this document. */ }
  const pinned = explicitlyPinned(cfg);
  guardLiveHistoryNavigation(cfg, pinned);
  const fetchLatestPublication = async () => {
    const infoPath = cfg.branch?.id ? `info?branch=${encodeURIComponent(cfg.branch.id)}` : "info";
    const info = await core.host.request<{ version: number; publication?: import("../../contract/index.mjs").PublicationManifest | null }>(infoPath);
    return {
      version: typeof info?.version === "number" ? info.version : 0,
      publication: info?.publication ?? null,
    };
  };
  const slotManager = createSlotManager(cfg, {
    latest: fetchLatestPublication,
    privateRelease: () => (window as { __TENDRIL_PRIVATE__?: import("./slots").PrivateReleaseFiles }).__TENDRIL_PRIVATE__ ?? null,
  });
  // If the user already opted into offline caching, mirror hot-swapped publications
  // into the existing Service Worker cache in the background (never registers a new SW).
  const syncHotSwappedOfflineCache = (publication: import("../../contract/index.mjs").PublicationManifest | null | undefined) => {
    if (!publication || typeof navigator === "undefined" || !("serviceWorker" in navigator) || window.__TENDRIL_NO_SW__) return;
    const expectedScope = new URL(cfg.base, location.href).href;
    void navigator.serviceWorker.getRegistration(expectedScope).then(existing => {
      if (existing?.active && existing.scope === expectedScope) {
        return savePublicationOffline(cfg.base, publication);
      }
    }).catch(() => {});
  };
  // The address bar keeps the page's own URL so a reload or new tab opens the latest
  // selected release. Opening an immutable /_publications/ID/ URL pins explicitly.
  const updates = watchPublicationUpdates(cfg, {
    pinned,
    watch: options.watchPublication === true,
    onAgents: notice => agents.applyNotice(notice),
    onMcpSync: notice => core.bus.emit("mcp-sync", notice),
    onSessionExpired: () => device.markExpired(),
    onHostReachable: reachable => device.setHostReachable(reachable),
    hasHotSwappableSlots: () => slotManager.hasRegistrations(),
    onBeforeSwitch: async version => {
      const outcome = await slotManager.handlePublicationChange(version);
      if (outcome.handled && outcome.kind === "hot-swapped") syncHotSwappedOfflineCache(outcome.publication);
      return outcome;
    },
  });
  let registration: Promise<ServiceWorkerRegistration> | undefined;
  const registerOffline = () => registration ??= registerServiceWorker(cfg, core, () => slotManager.current ?? cfg.publication).then(registered => {
    if (!registered) throw Object.assign(new Error("Offline saving could not be prepared on this device. Check your connection and try again."), { code: "offline_unavailable" });
    return registered;
  }).catch(error => {
    registration = undefined;
    throw error;
  });
  // Auto-register the scoped Service Worker so repeat visits serve the saved release
  // (stale-while-revalidate HTML, immutable assets) without requiring a manual "Save
  // offline" click. Registering installs the worker, which saves the whole release (every
  // chunk, also the ones boot never loads); that must not compete with boot, so it waits
  // until the page reports ready (or BOOT_GRACE_MS, for a page that never does: long enough
  // that a first visit over a slow line has finished), then AFTER_READY_MS more (ready is the
  // session; the page still renders its first data and links its peers after it, all
  // through the same host), then for an idle period. Honors `__TENDRIL_NO_SW__` for
  // tests/isolation.
  if (options.watchPublication === true && cfg.publication && typeof navigator !== "undefined" && "serviceWorker" in navigator && !window.__TENDRIL_NO_SW__) {
    const BOOT_GRACE_MS = 60_000, AFTER_READY_MS = 3_000;
    // A failed registration (a 5xx or a dropped connection for sw.js) retries later in this
    // session: 5 s doubling to 5 min, at most 8 times, and at once when the device comes online.
    const SW_RETRY_MS = 5_000, SW_RETRY_MAX_MS = 300_000, SW_RETRIES = 8;
    let warmed = false, swFailures = 0, swRetry: ReturnType<typeof setTimeout> | undefined;
    const autoWarmSw = () => {
      if (warmed) return;
      warmed = true;
      clearTimeout(swRetry);
      void registerOffline().catch(() => {
        warmed = false;
        if (++swFailures > SW_RETRIES) return;
        swRetry = setTimeout(whenIdle, Math.min(SW_RETRY_MAX_MS, SW_RETRY_MS * 2 ** (swFailures - 1)));
        window.addEventListener("online", autoWarmSw, { once: true });
      });
    };
    const whenIdle = () => {
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(autoWarmSw, { timeout: 3000 });
      else setTimeout(autoWarmSw, 500);
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const offReady = core.bus.on("ready", () => { clearTimeout(grace); offReady(); grace = setTimeout(whenIdle, AFTER_READY_MS); });
    grace = setTimeout(() => { offReady(); whenIdle(); }, BOOT_GRACE_MS);
    window.addEventListener("appinstalled", autoWarmSw, { once: true });
  }
  const tracker = installSensorWrappers();
  const installation = createInstallation();
  const device = createDevice(cfg, { bus: core.bus, installation: installation.api, hostUi: hostUi.view });
  const transport = createTransportBinding({ onInstall: source => device.attach(source) });
  const errors = createErrorTracker(cfg.id, entry => core.bus.emit("error", entry));
  const identity = Object.freeze({
    page: cfg.id,
    version: cfg.version,
    publication: cfg.publication?.id || null,
    documentPath: cfg.documentPath,
    base: new URL(cfg.base, location.href).href,
    managementUrl: new URL(cfg.base + "_tendril/manage", location.href).href,
    ...(cfg.viewerRole ? { role: cfg.viewerRole } : {}),
    ...(cfg.defaultView ? { defaultView: cfg.defaultView } : {}),
    ...(cfg.branch ? { branch: Object.freeze({ ...cfg.branch, base: new URL(cfg.branch.base, location.href).href, readable: Object.freeze([...cfg.branch.readable]) }) } : {}),
  });
  let mountedFacetsCatalog: readonly import("../../contract/index.mjs").FacetDescriptor[] = Object.freeze([]);
  const observe = () => observeCapabilities(() => tracker.status().active, report => core.bus.emit("capabilities", report));
  let capabilityObserver: ReturnType<typeof observe> | null = observe();
  const sensorChanged = () => {
    const status = tracker.status();
    core.bus.emit("sensors", status);
    capabilityObserver?.refresh();
  };
  let offSensors: (() => void) | null = tracker.onChange(sensorChanged);
  const stopSensors = () => {
    const count = tracker.stopAll();
    core.bus.emit("sensors_stopped", { count });
    return count;
  };
  // BFCache restores the same JavaScript realm without running startRuntime again.
  // Suspend observation while away, then reattach and resynchronize the utility.
  window.addEventListener("pagehide", event => {
    stopSensors();
    installation.suspend(); transport.suspend();
    capabilityObserver?.dispose(); capabilityObserver = null;
    offSensors?.(); offSensors = null;
    if (!event.persisted) {
      errorReporter.dispose();
      slotManager.close();
      limitNotice.dispose();
    }
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    installation.resume(); transport.resume();
    offSensors ??= tracker.onChange(sensorChanged);
    capabilityObserver ??= observe();
    sensorChanged();
  });
  let p2pAssetProvider: ((req: { url: string; sha256: string; type?: string; path?: string; publicationId?: string }) => Promise<{ bytes: Uint8Array; type?: string } | null>) | null = null;
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", event => {
      // The service worker served this document from its saved copy and the
      // background revalidation found the page unavailable or gone. It already
      // dropped the copy, so one reload reaches the host's own navigation response.
      if (event.data?.t === "navigation_stale") { location.reload(); return; }
      // Only the sign-in session lapsed: keep running locally and offer sign-in.
      if (event.data?.t === "session_expired") { device.markExpired(); return; }
      if (event.data?.t !== "p2p_asset_request") return;
      const port = event.ports?.[0];
      if (!port) return;
      const provider = p2pAssetProvider;
      // Peer recovery is keyed by the SHA-256 the service worker took from a retained manifest.
      if (!provider || typeof event.data.sha256 !== "string") { port.postMessage({ ok: false }); return; }
      void provider({
        url: String(event.data.url ?? ""),
        sha256: event.data.sha256,
        ...(typeof event.data.type === "string" ? { type: event.data.type } : {}),
        ...(typeof event.data.path === "string" ? { path: event.data.path } : {}),
        ...(typeof event.data.publicationId === "string" ? { publicationId: event.data.publicationId } : {}),
      }).then(res => {
        if (!res || !(res.bytes instanceof Uint8Array)) { port.postMessage({ ok: false }); return; }
        const copy = new Uint8Array(res.bytes.byteLength);
        copy.set(res.bytes);
        port.postMessage({ ok: true, bytes: copy.buffer, ...(res.type ? { type: res.type } : {}) }, [copy.buffer]);
      }).catch(() => { try { port.postMessage({ ok: false }); } catch {} });
    });
  }
  const signals = createSignalBinding(options.signals);
  const errorReporter = attachErrorReporter(errors.api, signals, {
    pageId: cfg.id,
    version: cfg.version,
    publication: cfg.publication?.id || null,
    branch: cfg.branch?.id || null,
  });
  const shared: RuntimeServices = {
    host: core.host, application: core.application, agents: agents.api, chat: chat.api, hostUi: hostUi.api, transport: transport.api, errors: errors.api,
    signals,
    on: (type, listener) => core.bus.on(type, listener),
    ready: () => core.ready(),
    perf: () => readPerf(),
    qrSvg: (text, qrOptions) => renderQrSvg(text, qrOptions),
    openDirectP2p: token => requestDirectP2pOpen(token),
    capabilities: filter => describeCapabilities(tracker.status().active, filter),
    version: cfg.version,
    identity,
    installation: installation.api,
    local: device.api,
    takeWorker: url => device.api.closed ? undefined : options.prestarted?.take(url),
    publication: {
      async saveOffline() { await registerOffline(); return savePublicationOffline(cfg.base, slotManager.current ?? cfg.publication); },
      get current() { return slotManager.current; },
      get pinned() { return updates.pinned; },
      get policy() { return updates.policy; },
      get updateAvailable() { return updates.updateAvailable; },
      get facets() { return mountedFacetsCatalog; },
      latest: () => slotManager.latest(),
      assetUrl: (path, publication) => slotManager.assetUrl(path, publication),
      facetUrl: (id, opts) => buildFacetUrl(cfg, id, { ...opts, pinned: opts?.pinned ?? updates.pinned }),
      mountSlot: (name, container, opts) => slotManager.mountSlot(name, container, opts),
      mountFacets: (container, opts) => mountFacets(slotManager, cfg, container, {
        ...opts,
        pinned: updates.pinned,
        onCatalogChange: list => { mountedFacetsCatalog = Object.freeze([...list]); },
      }),
      onUpdate: listener => updates.onUpdate(listener),
      onBeforeReload: handler => updates.onBeforeReload(handler),
      hold: reason => updates.hold(reason),
      privateRelease: newer => updates.privateRelease(newer),
      update: () => updates.update(),
      registerP2pAssetProvider(provider) {
        p2pAssetProvider = provider;
        return () => { if (p2pAssetProvider === provider) p2pAssetProvider = null; };
      },
    },
    documentUrl(reference) { return resolveDocumentUrl(cfg, reference, updates.pinned); },
    assetUrl(path) {
      if (!path || /[?#\\]/.test(path) || path.startsWith("/") || /^[a-z]+:/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..") || decodeURIComponent(path) !== path)
        throw new TypeError("Runtime assets require an unencoded relative path");
      return runtimeAsset(cfg, path);
    },
    loadVoice() {
      const url = runtimeAsset(cfg, "voice.mjs");
      return import(/* @vite-ignore */ url);
    },
    sensors: {
      status: () => tracker.status(),
      on: listener => core.bus.on("sensors", listener),
      register: options => tracker.register(options),
      wakeLock: options => createWakeLockLease(o => tracker.register(o), fn => core.bus.on("sensors_stopped", fn), options),
      stopAll: stopSensors,
    },
    shareTarget: createShareTarget(identity.base),
    notifications: createNotifications(identity.base, installation.api, () => registerOffline().catch(() => null)),
    broadcasts: broadcasts.api,
  };
  return Object.freeze(shared);
}
