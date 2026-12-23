// Live publication update controller: one explicit state machine, zero hidden policies,
// zero 300ms timers. The page automatically adopts the latest selected release as soon as
// no application hold, active IME composition, active pointer gesture, or typed draft defers it.
// Whenever an update is deferred or pinned, listeners immediately receive `phase: "deferred" | "pinned"`
// with human-readable `reasons` so the UI surfaces a deterministic "Update now" notice.
import { watchPublicationUpdates as watchPublicationSelection, type AgentsRosterNotice, type McpSyncNotice } from "../../contract/publication-watch.mjs";
import type { PublicationUpdate, PublicationUpdatePhase } from "../../contract/index.mjs";
import { documentUrl } from "./document";
import type { TendrilConfig } from "./types";
import type { PublicationChangeOutcome } from "./slots";

export type UpdatePolicy = "live";
export type BeforeReloadHandler = (update: PublicationUpdate) => boolean | void | Promise<boolean | void>;

export interface PublicationUpdates {
  readonly pinned: boolean;
  readonly policy: UpdatePolicy;
  readonly updateAvailable: boolean;
  readonly phase: PublicationUpdatePhase;
  readonly reasons: readonly string[];
  onUpdate(listener: (update: PublicationUpdate) => void): () => void;
  onBeforeReload(handler: BeforeReloadHandler): () => void;
  hold(reason?: string): () => void;
  privateRelease(newer: boolean): void;
  update(): void;
  close(): void;
}

function viewOf(node: Node | null | undefined): (Window & typeof globalThis) | null {
  return (node?.ownerDocument?.defaultView as (Window & typeof globalThis) | null) ?? (typeof window !== "undefined" ? window : null);
}
function isHtmlElement(node: unknown): node is HTMLElement {
  if (!node || typeof node !== "object" || (node as Node).nodeType !== 1) return false;
  const view = viewOf(node as Node);
  const Ctor = view?.HTMLElement ?? (typeof HTMLElement !== "undefined" ? HTMLElement : null);
  return Ctor ? node instanceof Ctor : false;
}
function isInput(node: unknown): node is HTMLInputElement {
  if (!isHtmlElement(node)) return false;
  const Ctor = viewOf(node)?.HTMLInputElement ?? (typeof HTMLInputElement !== "undefined" ? HTMLInputElement : null);
  return Ctor ? node instanceof Ctor : node.tagName === "INPUT";
}
function isTextArea(node: unknown): node is HTMLTextAreaElement {
  if (!isHtmlElement(node)) return false;
  const Ctor = viewOf(node)?.HTMLTextAreaElement ?? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement : null);
  return Ctor ? node instanceof Ctor : node.tagName === "TEXTAREA";
}
function isSelect(node: unknown): node is HTMLSelectElement {
  if (!isHtmlElement(node)) return false;
  const Ctor = viewOf(node)?.HTMLSelectElement ?? (typeof HTMLSelectElement !== "undefined" ? HTMLSelectElement : null);
  return Ctor ? node instanceof Ctor : node.tagName === "SELECT";
}
function isIframe(node: unknown): node is HTMLIFrameElement {
  if (!isHtmlElement(node)) return false;
  const Ctor = viewOf(node)?.HTMLIFrameElement ?? (typeof HTMLIFrameElement !== "undefined" ? HTMLIFrameElement : null);
  return Ctor ? node instanceof Ctor : node.tagName === "IFRAME";
}
function sameOriginDocument(frame: HTMLIFrameElement): Document | null {
  try {
    const doc = frame.contentDocument;
    return doc && doc.documentElement ? doc : null;
  } catch {
    return null;
  }
}

function editableHost(element: HTMLElement): HTMLElement {
  let cur: HTMLElement = element;
  while (cur.parentElement && isHtmlElement(cur.parentElement) && cur.parentElement.isContentEditable) {
    cur = cur.parentElement;
  }
  return cur;
}

function editedElement(event: Event): Element | null {
  const target = event.composedPath?.()[0] ?? event.target;
  if (target && typeof target === "object") {
    if ((target as Node).nodeType === 1) return target as Element;
    if ((target as Node).parentElement) return (target as Node).parentElement;
  }
  return null;
}

function isHiddenOrHelperControl(element: Element): boolean {
  if (!isHtmlElement(element)) return false;
  if (element.hidden || element.getAttribute("aria-hidden") === "true" || element.hasAttribute("data-tendril-ephemeral")) return true;
  if (element.classList?.contains("xterm-helper-textarea")) return true;
  if (typeof element.closest === "function" && element.closest("[hidden], [inert], [aria-hidden='true'], [data-tendril-ephemeral]")) return true;
  return false;
}

function controlDraftLabel(element: Element): string | null {
  if (!isHtmlElement(element)) return null;
  const clip = (raw: string | null | undefined): string | null => {
    const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!clean) return null;
    return clean.length > 36 ? `${clean.slice(0, 35)}…` : clean;
  };
  const aria = clip(element.getAttribute("aria-label"));
  if (aria) return aria;
  const labels = "labels" in element && element.labels ? Array.from(element.labels as NodeListOf<HTMLLabelElement>) : [];
  if (labels.length > 0) {
    const labelText = clip(labels[0]?.textContent);
    if (labelText) return labelText;
  }
  if ((isInput(element) || isTextArea(element)) && element.placeholder) {
    const ph = clip(element.placeholder);
    if (ph) return ph;
  }
  const name = clip(element.getAttribute("name"));
  if (name) return name;
  return null;
}

/** Returns a human-readable draft reason when a visible control holds an unsaved draft, or null. */
function typedDraftPending(edited: Set<Element>): string | null {
  for (const element of [...edited]) {
    if (!element.isConnected || isHiddenOrHelperControl(element)) { edited.delete(element); continue; }
    let dirty = false;
    if (isInput(element)) {
      if (element.disabled || element.readOnly) { edited.delete(element); continue; }
      if (["hidden", "button", "submit", "reset", "image", "range", "color", "search"].includes(element.type)) { edited.delete(element); continue; }
      if (element.type === "file") {
        if ((element.files?.length ?? 0) > 0) dirty = true;
      } else if (element.type === "checkbox" || element.type === "radio") {
        // Standalone UI toggles outside a <form> are live app controls, not unsaved text drafts.
        if (element.form && element.checked !== element.defaultChecked) dirty = true;
      } else if (element.value !== "" && element.value !== element.defaultValue) dirty = true;
    } else if (isTextArea(element)) {
      if (element.disabled || element.readOnly) { edited.delete(element); continue; }
      if (element.value !== "" && element.value !== element.defaultValue) dirty = true;
    } else if (isSelect(element)) {
      if (element.disabled) { edited.delete(element); continue; }
      // Standalone dropdowns outside a <form> are live app controls, not unsaved text drafts.
      if (element.form && [...element.options].some(opt => opt.selected !== opt.defaultSelected)) dirty = true;
    } else if (isHtmlElement(element) && element.isContentEditable) {
      const host = editableHost(element);
      const doc = host.ownerDocument;
      const frameFocused = !doc || doc === document || doc.hasFocus();
      const root = host.getRootNode() as Document | ShadowRoot;
      const active = root && "activeElement" in root ? root.activeElement : null;
      if (frameFocused && active && (active === host || host.contains(active) || active.contains(host))) dirty = true;
    }
    if (dirty) {
      const label = controlDraftLabel(element);
      return label ? `Unsaved draft in “${label}”` : "Unsaved text draft";
    }
    edited.delete(element);
  }
  return null;
}

export function explicitlyPinned(cfg: TendrilConfig, href = location.href): boolean {
  if (!cfg.publication) return false;
  const current = new URL(href), base = new URL(cfg.base, current);
  if (current.origin !== base.origin || !current.pathname.startsWith(base.pathname)) return false;
  const match = /^_publications\/([1-9][0-9]*)\//.exec(current.pathname.slice(base.pathname.length));
  return !!match && Number.isSafeInteger(Number(match[1]));
}

const holdingStatus = (state: string) => state === "connected" ? "Your agent is preparing the first version. It will open here automatically."
  : state === "reconnecting" ? "Connection interrupted. Retrying automatically."
  : state === "session_expired" ? "Your sign-in expired. Reload this page to sign in again."
  : "This page could not be opened. Select Check now to try again.";

/**
 * Asks the controlling Service Worker to save the selected release, its whole boot closure
 * included; resolves with its answer: true saved, false not. Without a Service Worker nothing can
 * save it (undefined): the reload then needs the network.
 */
function prepareWithServiceWorker(): Promise<boolean | void> {
  const controller = typeof navigator === "undefined" ? null : navigator.serviceWorker?.controller ?? null;
  if (!controller || typeof MessageChannel === "undefined") return Promise.resolve();
  return new Promise<boolean | void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = event => { channel.port1.close(); resolve(event.data?.status === "ready"); };
    try { controller.postMessage({ t: "publication_prepare" }, [channel.port2]); } catch { resolve(); }
  });
}

/** Retry of a switch whose release could not be saved on this device yet. */
const PREPARE_RETRY_MS = 30_000;
/** Reason a switch waits while its release could not be saved on this device. */
export const RELEASE_NOT_SAVED = "Waiting to save the new version on this device";

export function watchPublicationUpdates(cfg: TendrilConfig, options: {
  pinned: boolean;
  watch?: boolean;
  reload?: () => void;
  beforeReloadTimeoutMs?: number;
  /**
   * Saves the newer release on this device before the switch (default: the Service Worker saves
   * it). The page stays as usable as before while it runs; the reload then opens from the saved copy.
   * `true`: saved. `false`: it could not be saved (offline, the host failing), so the page stays on
   * its release. Nothing (undefined): there was nothing to save it with, so the page switches only
   * while the device is online.
   */
  prepare?: () => Promise<boolean | void>;
  /** How long a switch waits for `prepare`; past it the release counts as not saved (default 20 s). */
  prepareTimeoutMs?: number;
  onAgents?: (notice: AgentsRosterNotice) => void;
  onMcpSync?: (notice: McpSyncNotice) => void;
  /** The watch found the host's sign-in session expired (401 or sign-in redirect). */
  onSessionExpired?: () => void;
  /** The watch link to the host is up (true) or interrupted (false). */
  onHostReachable?: (reachable: boolean) => void;
  hasHotSwappableSlots?: () => boolean;
  onBeforeSwitch?: (version: number) => Promise<PublicationChangeOutcome>;
} = { pinned: false }): PublicationUpdates {
  const listeners = new Set<(update: PublicationUpdate) => void>();
  const beforeReloadHandlers = new Set<BeforeReloadHandler>();
  const holds = new Map<object, string | undefined>();
  const edited = new Set<Element>();
  const composingDocs = new Set<Document>();
  const activePointers = new Map<Document, Set<number>>();
  const attachedDocs = new Map<Document, () => void>();
  const reload = options.reload ?? (() => location.reload());
  const beforeReloadTimeoutMs = Math.max(100, options.beforeReloadTimeoutMs ?? 2500);
  const prepareTimeoutMs = Math.max(0, options.prepareTimeoutMs ?? 20_000);
  const prepare = options.prepare ?? prepareWithServiceWorker;
  const latestUrl = () => new URL(cfg.base, location.href).href;
  let activeVersion = cfg.version;
  let available: number | null = null;
  // A private page's app is in its log, not in the host's release: publishing it again leaves the
  // public shell, and so the host's version, as it was. The page's loader reads the log and says so.
  let privateNewer = false;
  /** The version a reload would open while a switch is due, or null. */
  const pending = () => available ?? (privateNewer ? activeVersion : null);
  let availableOutcome: PublicationChangeOutcome | undefined;
  let phase: PublicationUpdatePhase = "current";
  let currentReasons: readonly string[] = Object.freeze([]);
  let lastAnnouncedKey = "";
  let switching = false, switchReset: ReturnType<typeof setTimeout> | undefined, closed = false;
  let noticeEpoch = 0;

  const pruneDetachedDocs = () => {
    for (const [doc, cleanup] of [...attachedDocs.entries()]) {
      if (doc === document) continue;
      if (!doc.defaultView || !doc.documentElement?.isConnected) {
        attachedDocs.delete(doc);
        try { cleanup(); } catch {}
      }
    }
  };
  const hasActivePointer = () => {
    for (const [doc, ids] of [...activePointers.entries()]) {
      if (!doc.defaultView) { activePointers.delete(doc); continue; }
      if (ids.size > 0) return true;
    }
    return false;
  };
  const hasComposing = () => {
    for (const doc of [...composingDocs]) {
      if (!doc.defaultView) composingDocs.delete(doc);
    }
    return composingDocs.size > 0;
  };
  const computeReasons = (): string[] => {
    pruneDetachedDocs();
    const reasons: string[] = [];
    for (const reason of holds.values()) {
      const label = typeof reason === "string" && reason.trim() ? reason.trim() : "Pending app work";
      if (!reasons.includes(label)) reasons.push(label);
    }
    if (hasComposing()) reasons.push("Active text composition");
    if (hasActivePointer()) reasons.push("Active pointer gesture");
    const draftReason = typedDraftPending(edited);
    if (draftReason) reasons.push(draftReason);
    return reasons;
  };

  const buildUpdate = (
    version: number | null,
    kind: "hot-swapped" | "reload" | "reverted",
    nextPhase: PublicationUpdatePhase,
    reasons: readonly string[],
    outcome?: PublicationChangeOutcome,
  ): PublicationUpdate => Object.freeze({
    version,
    kind,
    phase: nextPhase,
    reasons: Object.freeze([...reasons]),
    ...(outcome?.publication !== undefined ? { publication: outcome.publication } : {}),
    ...(outcome?.changedPaths !== undefined ? { changedPaths: outcome.changedPaths } : {}),
  });

  const emitState = (update: PublicationUpdate, force = false) => {
    const key = `${update.version}|${update.kind}|${update.phase}|${(update.reasons ?? []).join("\u001f")}`;
    if (!force && key === lastAnnouncedKey) return;
    lastAnnouncedKey = key;
    phase = update.phase ?? "current";
    currentReasons = update.reasons ?? Object.freeze([]);
    for (const listener of listeners) { try { listener(update); } catch { /* Observers cannot block the switch. */ } }
  };

  const commitReload = () => {
    clearTimeout(switchReset);
    switchReset = setTimeout(() => {
      switching = false;
      switchReset = undefined;
      const due = pending();
      if (!closed && due !== null) {
        const reasons = computeReasons();
        emitState(buildUpdate(due, "reload", "deferred", reasons.length ? reasons : ["Reload deferred"], availableOutcome));
      }
    }, 5000);
    try { navigator.serviceWorker?.controller?.postMessage({ t: "publication_refresh" }); } catch {}
    reload();
  };

  // The newer release is saved on this device first: until then the page keeps working on the
  // release it runs (a save, a draft), and the reload after it opens at once instead of downloading
  // the release while the composer is gone. Whatever started meanwhile (a typed draft) defers it.
  // A release that could not be saved (offline, the host failing), or whose save did not answer
  // within `prepareTimeoutMs`, is not switched to: a reload then would open a blank page or wait on
  // the network. Nor is one nothing could save while the device is offline. The page keeps its
  // release and tries again when the device is back online, or after `PREPARE_RETRY_MS`.
  let prepareRetry: ReturnType<typeof setTimeout> | undefined;
  const prepareThenReload = () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), prepareTimeoutMs); });
    const answer = prepare().then(saved => saved === true ? "saved" as const : saved === false ? "unsaved" as const : "unconfirmed" as const, () => "unsaved" as const);
    void Promise.race([answer, bound]).then(outcome => {
      clearTimeout(timer);
      const due = pending();
      if (closed || due === null || options.pinned) { switching = false; return; }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      if (outcome === "unsaved" || outcome === "timeout" || (outcome === "unconfirmed" && offline)) {
        switching = false;
        clearTimeout(prepareRetry);
        prepareRetry = setTimeout(attempt, PREPARE_RETRY_MS);
        emitState(buildUpdate(due, "reload", "deferred", [...computeReasons(), RELEASE_NOT_SAVED], availableOutcome));
        return;
      }
      const reasons = computeReasons();
      if (reasons.length > 0) {
        switching = false;
        emitState(buildUpdate(due, "reload", "deferred", reasons, availableOutcome));
        return;
      }
      commitReload();
    });
  };

  const attempt = () => {
    const due = pending();
    if (closed || due === null) return;
    if (options.pinned) {
      emitState(buildUpdate(due, "reload", "pinned", [], availableOutcome));
      return;
    }
    if (switching) return;
    const reasons = computeReasons();
    if (reasons.length > 0) {
      emitState(buildUpdate(due, "reload", "deferred", reasons, availableOutcome));
      return;
    }
    switching = true;
    const applyingUpdate = buildUpdate(due, "reload", "applying", [], availableOutcome);
    emitState(applyingUpdate);
    if (beforeReloadHandlers.size === 0) {
      prepareThenReload();
      return;
    }
    const handlers = [...beforeReloadHandlers];
    let vetoed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runAll = Promise.all(handlers.map(async (handler) => {
      try {
        const result = await handler(applyingUpdate);
        if (result === false) vetoed = true;
      } catch {
        // A failing flush hook must not crash the update watcher.
      }
    }));
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => { resolve(); }, beforeReloadTimeoutMs);
    });
    void Promise.race([runAll, timeout]).then(() => {
      if (timer !== undefined) clearTimeout(timer);
      const stillDue = pending();
      if (closed || stillDue === null || options.pinned) {
        switching = false;
        return;
      }
      const nextReasons = computeReasons();
      if (vetoed || nextReasons.length > 0) {
        switching = false;
        emitState(buildUpdate(stillDue, "reload", "deferred", nextReasons.length ? nextReasons : ["Pending changes"], availableOutcome));
        return;
      }
      prepareThenReload();
    });
  };

  const browser = typeof document !== "undefined" && typeof document.addEventListener === "function" && typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (!browser) {
    return Object.freeze({
      pinned: options.pinned,
      policy: "live" as const,
      updateAvailable: false,
      phase: "current" as const,
      reasons: Object.freeze([]),
      onUpdate: () => () => {},
      onBeforeReload: () => () => {},
      hold: () => () => {},
      privateRelease() {},
      update() { reload(); },
      close() {},
    });
  }

  let watch: { close(): void } | undefined;
  const applyReloadNotice = (current: number, outcome?: PublicationChangeOutcome) => {
    if (available === current && phase !== "current") return;
    available = current;
    availableOutcome = outcome;
    attempt();
  };

  if (options.watch) try {
    watch = watchPublicationSelection({ base: latestUrl(), ...(cfg.branch?.id ? { branch: cfg.branch.id } : {}),
      onCurrent({ current }: { current: number }) {
        if (closed) return;
        const epoch = ++noticeEpoch;
        if (cfg.version === 0) {
          if (current > 0 && !switching) { switching = true; reload(); }
          return;
        }
        if (current === 0 || current === activeVersion) {
          if (available !== null) {
            available = null; availableOutcome = undefined;
            if (privateNewer) { attempt(); return; }
            switching = false;
            emitState(buildUpdate(null, "reverted", "current", []), true);
          }
          return;
        }
        if (!options.pinned && options.onBeforeSwitch && options.hasHotSwappableSlots?.()) {
          void options.onBeforeSwitch(current).then(outcome => {
            if (closed || epoch !== noticeEpoch) return;
            if (outcome.handled && outcome.kind === "hot-swapped") {
              activeVersion = current;
              available = null;
              availableOutcome = undefined;
              emitState(buildUpdate(current, "hot-swapped", "current", [], outcome), true);
              return;
            }
            applyReloadNotice(current, outcome);
          }).catch(() => {
            if (!closed && epoch === noticeEpoch) applyReloadNotice(current);
          });
          return;
        }
        applyReloadNotice(current);
      },
      onAgents(notice: AgentsRosterNotice) {
        if (!closed) options.onAgents?.(notice);
      },
      onMcpSync(notice: McpSyncNotice) {
        if (!closed) options.onMcpSync?.(notice);
      },
      onStatus({ state }: { state: string }) {
        if (closed) return;
        if (state === "connected") options.onHostReachable?.(true);
        else if (state === "reconnecting") options.onHostReachable?.(false);
        else if (state === "session_expired") options.onSessionExpired?.();
        if (cfg.version !== 0) return;
        const status = document.getElementById("publication-status");
        if (status) status.textContent = holdingStatus(state);
      } });
  } catch { /* A document outside its page origin has no publication watch. */ }

  document.addEventListener("visibilitychange", attempt);
  window.addEventListener("pageshow", attempt);
  window.addEventListener("online", attempt);

  let deferred: ReturnType<typeof setTimeout> | undefined;
  const scheduleAttempt = () => {
    if (closed || pending() === null || options.pinned || switching) return;
    clearTimeout(deferred); deferred = setTimeout(attempt, 0);
  };

  const afterEdit = (event: Event) => {
    if (event.type === "submit" || event.type === "reset") {
      const form = event.target;
      if (form && typeof form === "object") {
        for (const el of [...edited]) {
          if ((isInput(el) || isTextArea(el) || isSelect(el)) && el.form === form) edited.delete(el);
        }
      }
      scheduleAttempt();
      return;
    }
    if (event.type === "input" || event.type === "change" || event.type === "beforeinput") {
      const element = editedElement(event);
      if (element && !isHiddenOrHelperControl(element) && (event.isTrusted || ((event.type === "input" || event.type === "change") && isInput(element) && element.type === "file"))) {
        edited.add(isHtmlElement(element) && element.isContentEditable ? editableHost(element) : element);
      }
    }
    scheduleAttempt();
  };

  const editEvents = ["beforeinput", "input", "change", "focusout", "reset", "submit"];

  const attachDocument = (doc: Document | null) => {
    if (!doc || closed || attachedDocs.has(doc)) return;
    const onCompositionStart = () => { composingDocs.add(doc); };
    const onCompositionEnd = () => { composingDocs.delete(doc); scheduleAttempt(); };
    const onPointerDown = (event: Event) => {
      if (!event.isTrusted) return;
      const pe = event as PointerEvent;
      let set = activePointers.get(doc);
      if (!set) { set = new Set(); activePointers.set(doc, set); }
      set.add(pe.pointerId ?? 0);
    };
    const onPointerDone = (event: Event) => {
      const pe = event as PointerEvent;
      const set = activePointers.get(doc);
      if (set) {
        set.delete(pe.pointerId ?? 0);
        if (set.size === 0) activePointers.delete(doc);
      }
      scheduleAttempt();
    };
    const onWinBlur = () => {
      const had = activePointers.delete(doc);
      if (had || doc !== document) scheduleAttempt();
    };
    const onParentFocusIn = () => {
      if (attachedDocs.size > 1) scheduleAttempt();
    };
    const onFrameLoad = (event: Event) => {
      if (isIframe(event.target)) {
        attachDocument(sameOriginDocument(event.target));
      }
    };
    for (const event of editEvents) doc.addEventListener(event, afterEdit, true);
    if (doc === document) doc.addEventListener("focusin", onParentFocusIn, true);
    doc.addEventListener("compositionstart", onCompositionStart, true);
    doc.addEventListener("compositionend", onCompositionEnd, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("pointerup", onPointerDone, true);
    doc.addEventListener("pointercancel", onPointerDone, true);
    doc.addEventListener("load", onFrameLoad, true);
    const win = doc.defaultView;
    win?.addEventListener("blur", onWinBlur);

    attachedDocs.set(doc, () => {
      for (const event of editEvents) doc.removeEventListener(event, afterEdit, true);
      if (doc === document) doc.removeEventListener("focusin", onParentFocusIn, true);
      doc.removeEventListener("compositionstart", onCompositionStart, true);
      doc.removeEventListener("compositionend", onCompositionEnd, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointerup", onPointerDone, true);
      doc.removeEventListener("pointercancel", onPointerDone, true);
      doc.removeEventListener("load", onFrameLoad, true);
      win?.removeEventListener("blur", onWinBlur);
      composingDocs.delete(doc);
      activePointers.delete(doc);
    });

    try {
      for (const frame of doc.querySelectorAll("iframe")) {
        if (isIframe(frame)) attachDocument(sameOriginDocument(frame));
      }
    } catch { /* Ignore detached/restricted frame trees. */ }
  };

  attachDocument(document);

  return Object.freeze({
    pinned: options.pinned,
    policy: "live" as const,
    get updateAvailable() { return pending() !== null; },
    get phase() { return phase; },
    get reasons() { return currentReasons; },
    onUpdate(listener: (update: PublicationUpdate) => void) {
      if (closed) return () => {};
      listeners.add(listener);
      const due = pending();
      if (due !== null) {
        listener(buildUpdate(due, "reload", phase, currentReasons, availableOutcome));
      }
      return () => { listeners.delete(listener); };
    },
    onBeforeReload(handler: BeforeReloadHandler) {
      if (closed || typeof handler !== "function") return () => {};
      beforeReloadHandlers.add(handler);
      return () => { beforeReloadHandlers.delete(handler); };
    },
    hold(reason?: string) {
      const token = {};
      if (!closed) {
        holds.set(token, reason);
        if (pending() !== null && !options.pinned && !switching) attempt();
      }
      return () => { if (holds.delete(token)) attempt(); };
    },
    privateRelease(newer: boolean) {
      if (closed || newer === privateNewer) return;
      privateNewer = newer;
      if (newer || available !== null) { attempt(); return; }
      switching = false;
      emitState(buildUpdate(null, "reverted", "current", []), true);
    },
    update() {
      if (closed) return;
      switching = true;
      try { navigator.serviceWorker?.controller?.postMessage({ t: "publication_refresh" }); } catch {}
      const explicitBranch = cfg.branch?.base && location.pathname.startsWith(new URL(cfg.branch.base, location.href).pathname);
      if (options.pinned) location.assign(documentUrl(cfg, new URL(explicitBranch ? cfg.branch!.base : latestUrl(), location.href)).href);
      else reload();
    },
    close() {
      if (closed) return;
      closed = true; clearTimeout(deferred); clearTimeout(switchReset); clearTimeout(prepareRetry); watch?.close();
      document.removeEventListener("visibilitychange", attempt); window.removeEventListener("pageshow", attempt); window.removeEventListener("online", attempt);
      for (const cleanup of attachedDocs.values()) { try { cleanup(); } catch {} }
      attachedDocs.clear();
      holds.clear(); listeners.clear(); beforeReloadHandlers.clear(); edited.clear();
      composingDocs.clear(); activePointers.clear(); available = null; privateNewer = false; phase = "current"; currentReasons = Object.freeze([]);
    },
  });
}
