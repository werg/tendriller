import { observeUtilityBar, observeVisualViewport, utilityBottom, utilityLeft, utilityMaxWidth, utilityRight, utilityTop } from "./utility-layout";
import type { RuntimeApi, SensorStatus } from "../../contract/index.ts";
import { btn, clearChildren, el, iconEl, setData } from "./utility/dom";
import type { IconName } from "./utility/icons";
import { UTILITY_CSS } from "./utility/styles";
import { observePageTheme } from "./utility/theme";
import { createChatModal, type TalkDockState } from "./utility/chat-modal";
import { extractDirectP2pToken, getDirectP2pExtensions, onDirectP2pReady, parseDirectP2pHash } from "./utility/direct-p2p";
import { onDirectP2pOpenRequest } from "./direct-p2p-bridge";
import { chatView } from "./chat";
import { hostUiView } from "./host-ui";
import {
  createAgentsModal,
  createAppModal,
  createDiagnosticsModal,
  createShareModal,
  createSyncModal,
  createVoiceModal,
  type ShareAgentsSharedState,
} from "./utility/modals";

const labels: Record<string, string> = { camera: "Camera", microphone: "Microphone", screen: "Screen sharing", location: "Location", motion: "Motion", wake_lock: "Keep awake" };
const SUGGEST_AFTER_MS = 12_000;
const DISMISS_FOR_MS = 30 * 24 * 60 * 60 * 1000;
const HOLD_TO_TALK_MS = 280;

/** Local-only presentation; caller inserts message as text, never markup. */
export function sensorSummary(status: SensorStatus) {
  const resources = status.resources ?? [];
  const name = (kind: string) => labels[kind] ?? kind;
  const describedActive = new Set(resources.filter(r => r.state === "active").map(r => r.kind));
  const describedPending = new Set(resources.filter(r => r.state === "pending").map(r => r.kind));
  const active = status.active.filter(kind => !describedActive.has(kind));
  const pending = status.pending.filter(kind => !describedPending.has(kind));
  const phase = { active: "active", pending: "request pending", stopping: "stopping", failed: "failed" };
  const parts = [
    active.length ? active.map(name).join(", ") + " active" : "",
    pending.length ? pending.map(name).join(", ") + " request pending" : "",
    ...resources.map(resource => (resource.label ?? name(resource.kind)) + " " + phase[resource.state]),
  ].filter(Boolean);
  const names = [...new Set([...active, ...pending].map(name).concat(resources.map(resource => resource.label ?? name(resource.kind))))];
  return {
    message: parts.join(". "),
    names,
    visible: parts.length > 0,
    canStop: status.active.length > 0 || status.pending.length > 0 || resources.length > 0,
  };
}

type ModalId = "chat" | "share" | "agents" | "voice" | "sync" | "app" | "diagnostics" | "signout";
type Corner = "bottom-right" | "bottom-left" | "top-right" | "top-left";
const CORNERS: ReadonlyArray<[Corner, string]> = [
  ["top-left", "Top left"],
  ["top-right", "Top right"],
  ["bottom-left", "Bottom left"],
  ["bottom-right", "Bottom right"],
];

/** Reactive floating dock (Talk + Page Options icon), compact menu, and mobile-first modals. */
export function mountUtility(api: RuntimeApi, options?: { engaged?: boolean }): () => void {
  const host = document.createElement("tendril-utility");
  host.style.cssText = `position:fixed!important;inset:auto ${utilityRight} ${utilityBottom} auto!important;z-index:2147483647!important;display:flex!important;flex-direction:column!important;align-items:flex-end!important;max-width:${utilityMaxWidth}!important;max-height:calc(100vh - ${utilityTop} - ${utilityBottom})!important;max-height:calc(100dvh - ${utilityTop} - ${utilityBottom})!important;contain:style!important;pointer-events:none!important;`;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = UTILITY_CSS;
  const themeStyle = document.createElement("style");

  let disposed = false;
  let activeModal: ModalId | null = null;
  let modalOpener: HTMLElement | null = null;

  const shared: ShareAgentsSharedState = {
    pageName: (typeof document !== "undefined" && document.title) || "Tendriller page",
    canManage: false,
    ownerChecked: false,
    links: [],
    pendingGuests: [],
    accountAgents: [],
    dashboardUrl: "/dashboard#agents",
    connectionsUrl: "/connections",
    platformsUrl: "/agents",
    mcpGrants: null,
  };

  // ── Floating Status Cards (Broadcast, Publication Update, Install Suggestion) ──
  // Cards stack beside the dock inside the same fixed host, so they follow its corner and the
  // app's --tendril-utility-inset-* clearances. Each one can be put away (button or Escape).
  // Cards are not live regions themselves: one polite announcer reports a card appearing
  // without moving focus, so re-rendering a card's content never repeats an announcement.
  // A bare polite live region (no role): it is an announcer, not a status landmark of its own.
  const announcer = el("div", "", "sr-only");
  announcer.setAttribute("aria-live", "polite"); announcer.setAttribute("aria-atomic", "true");
  const announce = (text: string) => {
    announcer.textContent = "";
    // A changed text node is what screen readers announce; clear, then set on the next task.
    setTimeout(() => { if (!disposed) announcer.textContent = text; }, 50);
  };
  // Per-tab-session memory of what the person put away. Storage may be blocked: never rely on it.
  const sessionKey = (name: string) => `tendril:${name}:` + (api.identity?.base ?? "");
  const readSession = (key: string): string | null => { try { return sessionStorage.getItem(key); } catch { return null; } };
  const writeSession = (key: string, value: string) => { try { sessionStorage.setItem(key, value); } catch { /* storage blocked */ } };

  let updatePending = false;
  const updateCard = el("aside", undefined, "float-card update-card"); updateCard.hidden = true;
  updateCard.setAttribute("aria-label", "Publication update");
  const updateCardDetail = el("p", "", "card-detail");
  const openUpdate = btn("Update now", "btn primary sm");
  openUpdate.addEventListener("click", () => { api.publication?.update?.(); });
  const updateLaterBtn = btn("Later", "btn sm");
  updateLaterBtn.title = "Hide this notice. Page options still offers the update.";
  const updateActions = el("div", undefined, "row card-actions");
  updateActions.append(openUpdate, updateLaterBtn);
  updateCard.append(el("strong", "New version published"), updateCardDetail, updateActions);

  const broadcastCard = el("aside", undefined, "float-card broadcast-card"); broadcastCard.hidden = true;
  broadcastCard.setAttribute("aria-label", "System notice");

  const voiceErrorCard = el("aside", undefined, "float-card voice-error-card"); voiceErrorCard.hidden = true;
  voiceErrorCard.setAttribute("aria-label", "Voice error"); voiceErrorCard.setAttribute("role", "alert"); voiceErrorCard.setAttribute("aria-live", "assertive");
  const voiceErrorTitle = el("strong", "Voice recognition error");
  const voiceErrorMsg = el("p", "");
  const voiceErrorRetry = btn("Try again", "btn primary sm");
  const voiceErrorDismiss = btn("Dismiss", "btn sm");
  const voiceErrorActions = el("div", undefined, "row card-actions");
  voiceErrorActions.append(voiceErrorRetry, voiceErrorDismiss);
  voiceErrorCard.append(voiceErrorTitle, voiceErrorMsg, voiceErrorActions);

  // ── Local-first notices: expired sign-in, durable storage (docs/LOCAL_FIRST.md) ──
  const signInCard = el("aside", undefined, "float-card session-card"); signInCard.hidden = true;
  signInCard.setAttribute("aria-label", "Sign in to sync"); signInCard.setAttribute("role", "status");
  const signInLink = el("a", "Sign in", "btn primary sm") as HTMLAnchorElement;
  signInLink.href = api.local?.signInUrl ?? api.identity?.base ?? "/";
  const signInLater = btn("Later", "btn sm");
  const signInActions = el("div", undefined, "row card-actions"); signInActions.append(signInLink, signInLater);
  signInCard.append(el("strong", "Sign in to sync"),
    el("p", "Your sign-in expired. This page keeps working on this device and syncs your changes after you sign in."), signInActions);
  // "Later" hides the notice until the session state changes again; it never signs anything in or out.
  let signInPutAway = false;
  const renderSignIn = () => {
    const expired = api.local?.session === "expired";
    if (!expired) signInPutAway = false;
    signInCard.hidden = !expired || signInPutAway;
  };
  signInLater.addEventListener("click", () => { signInPutAway = true; renderSignIn(); });

  const storageCard = el("aside", undefined, "float-card"); storageCard.hidden = true;
  storageCard.setAttribute("aria-label", "Keep this page's data"); storageCard.setAttribute("role", "status");
  const storageKeep = btn("Keep data on this device", "btn primary sm");
  const storageLater = btn("Not now", "btn sm");
  const storageActions = el("div", undefined, "row card-actions"); storageActions.append(storageKeep, storageLater);
  storageCard.append(el("strong", "Keep this page's data on this device?"),
    el("p", "This device holds changes it could not send yet. Ask the browser not to clear them when space runs low."), storageActions);
  // The browser prompt follows this click (a user gesture).
  storageKeep.addEventListener("click", () => { void api.local?.storage.request().then(() => api.local?.storage.dismissNotice()); });
  storageLater.addEventListener("click", () => api.local?.storage.dismissNotice());
  const renderStorageNotice = () => { storageCard.hidden = !api.local?.storage.notice; };

  const suggestion = el("aside", undefined, "float-card"); suggestion.hidden = true;
  suggestion.setAttribute("aria-label", "Home screen suggestion");
  const suggestAdd = btn("Show me how", "btn primary sm"); suggestAdd.style.flex = "1";
  const suggestDismiss = btn("Not now", "btn sm");
  const suggestActions = el("div", undefined, "row card-actions"); suggestActions.append(suggestAdd, suggestDismiss);
  suggestion.append(el("strong", "Keep this page one tap away"), el("p", "Add a shortcut to your Home Screen."), suggestActions);

  // ── Floating Dock (Always-reachable Stop + Talk Icon + Options Icon) ──
  const nav = el("nav", undefined, "dock");
  nav.setAttribute("aria-label", "Page operations");

  const activeSensors = el("span", undefined, "sensors-pill");
  activeSensors.setAttribute("role", "status");
  activeSensors.hidden = true;
  const stopSensors = btn("Stop sensors", "stop-btn");
  stopSensors.hidden = true;

  const recChip = el("div", undefined, "rec-chip"); recChip.hidden = true;
  const recPulse = el("span", undefined, "rec-pulse");
  const recText = el("span", "Listening…");
  const recUpgrade = btn("+ Talk back & wake", "rec-upgrade");
  recUpgrade.setAttribute("aria-pressed", "false");
  recUpgrade.title = "Switch to spoken replies and on-device wake word in the same go";
  recUpgrade.hidden = true;
  const recCancel = btn("Cancel", "rec-cancel");
  recChip.append(recPulse, recText, recUpgrade, recCancel);

  const talkPill = el("div", undefined, "talk-pill");
  const voiceReveal = el("div", undefined, "voice-reveal");
  const voiceBtn = btn("", "dock-btn dock-voice");
  voiceBtn.setAttribute("aria-label", "Voice input");
  voiceBtn.title = "Tap to dictate · Hold to talk";
  voiceBtn.append(iconEl("mic"));
  const talkSep = el("span", undefined, "talk-sep");
  talkSep.setAttribute("aria-hidden", "true");
  voiceReveal.append(voiceBtn, talkSep);

  const talkBtn = btn("", "dock-btn dock-talk");
  talkBtn.setAttribute("aria-label", "Talk to assistant");
  talkBtn.title = "Assistant chat";
  talkBtn.append(iconEl("chat"));
  const talkDot = el("span", undefined, "dock-dot"); talkDot.hidden = true;
  const talkBadge = el("span", "", "dock-badge"); talkBadge.hidden = true;
  talkBtn.append(talkDot, talkBadge);
  talkPill.append(voiceReveal, talkBtn);

  const optionsBtn = btn("", "dock-btn");
  optionsBtn.setAttribute("aria-label", "Page options");
  optionsBtn.setAttribute("aria-expanded", "false");
  optionsBtn.setAttribute("aria-controls", "page-options");
  optionsBtn.title = "Page options";
  optionsBtn.append(iconEl("options"));
  const optionsDot = el("span", undefined, "dock-dot"); optionsDot.hidden = true;
  optionsBtn.append(optionsDot);

  nav.append(activeSensors, stopSensors, recChip, talkPill, optionsBtn);
  // A page with its own Page options entry (`tendril.hostUi.configure({ pageOptions: "page" })`,
  // host-ui.ts) floats no options button; the page opens the menu and shows its dot itself. With
  // nothing else in it (chat hidden, no sensors) the dock is not drawn at all.
  const hostUi = hostUiView(api.hostUi);
  let pageOpener: HTMLElement | null = null;
  const syncNav = () => {
    optionsBtn.hidden = hostUi?.settings.pageOptions === "page";
    nav.hidden = [activeSensors, stopSensors, recChip, talkPill, optionsBtn].every(node => node.hidden);
  };
  const offHostUi = hostUi?.onSettings(() => syncNav()) ?? (() => {});
  syncNav();
  /** Where focus returns when the menu or a dialog closes: the page's own entry when it has one. */
  const menuHome = (): HTMLElement => (optionsBtn.hidden && pageOpener?.isConnected ? pageOpener : optionsBtn);

  // ── Compact Options Popover Menu (Launches Dedicated Modals) ──────────
  const panel = el("section", undefined, "popover");
  panel.id = "page-options";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Save and manage page");

  const popHead = el("div", undefined, "pop-head");
  const popTitleWrap = el("div", undefined, "pop-title-wrap");
  const popHeading = el("h2", shared.pageName, "pop-title"); popHeading.tabIndex = -1;
  const popMeta = el("div", undefined, "pop-meta");
  const popVersion = el("span", api.identity?.version ? `v${api.identity.version}` : "Draft", "pill");
  const popSync = el("span", "Local", "pill");
  popMeta.append(popVersion, popSync);
  popTitleWrap.append(popHeading, popMeta);
  const popClose = btn("", "pop-close");
  popClose.setAttribute("aria-label", "Close page options");
  popClose.append(iconEl("close"));
  popHead.append(popTitleWrap, popClose);

  const popBody = el("div", undefined, "pop-body");
  const popUpdateBanner = el("div", undefined, "pop-banner"); popUpdateBanner.hidden = true;
  const popUpdateLink = btn("Update now", "btn primary sm");
  popUpdateLink.addEventListener("click", () => { api.publication?.update?.(); });
  // The collapsed update lives here, with the same detail (pause reason or pinned note) as the card.
  const popUpdateCopy = el("div");
  const popUpdateDetail = el("div", "", "muted");
  popUpdateCopy.append(el("div", "New version available"), popUpdateDetail);
  popUpdateBanner.append(popUpdateCopy, popUpdateLink);
  popBody.append(popUpdateBanner);

  const makeMenuItem = (icon: IconName, title: string, subtitle: string, onClick: () => void) => {
    const item = btn("", "menu-item");
    const ico = el("span", undefined, "menu-ico"); ico.append(iconEl(icon));
    const copy = el("span", undefined, "menu-copy");
    const lbl = el("span", title, "menu-label");
    const sub = el("span", subtitle, "menu-sub");
    copy.append(lbl, sub);
    const trail = el("span", undefined, "menu-trail");
    const badge = el("span", "", "pill accent"); badge.hidden = true;
    trail.append(badge, iconEl("chevronRight"));
    item.append(ico, copy, trail);
    item.addEventListener("click", onClick);
    return { item, sub, badge };
  };
  const shareItem = makeMenuItem("share", "Share & invite", "My device, invite people & links", () => {
    const pendingCount = shared.pendingGuests.length || (api.agents?.snapshot?.().pending_guests ?? 0);
    openModal("share", optionsBtn, pendingCount > 0 ? "links" : undefined);
  });
  const agentsItem = makeMenuItem("agents", "Agents & MCP", "Add agents, primary & ChatGPT MCP", () => openModal("agents", optionsBtn));
  const voiceItem = makeMenuItem("voice", "Voice & audio", "Mic, wake word & spoken replies", () => openModal("voice", optionsBtn));
  const syncItem = makeMenuItem("sync", "Sync & connections", "Peer links & local session status", () => openModal("sync", optionsBtn));
  const appItem = makeMenuItem("app", "App & offline", "Install, offline cache & notifications", () => openModal("app", optionsBtn));
  const diagItem = makeMenuItem("device", "Device & diagnostics", "Permissions, notices & error logs", () => openModal("diagnostics", optionsBtn));

  popBody.append(shareItem.item, agentsItem.item, voiceItem.item, syncItem.item, appItem.item, diagItem.item);

  // Footer with clean links + compact visual mini-screen 4-corner dock picker
  const popFoot = el("div", undefined, "pop-foot");
  const links = el("div", undefined, "links pop-links");
  const homeLink = el("a", "My Home", "pop-link");
  homeLink.href = shared.dashboardUrl || "/dashboard";
  homeLink.title = "Return to your Personal Home";
  const syncHomeLink = () => {
    if (shared.dashboardUrl && shared.dashboardUrl.startsWith("http")) {
      try { homeLink.href = new URL("/", shared.dashboardUrl).href; } catch { homeLink.href = shared.dashboardUrl; }
    }
  };
  syncHomeLink();
  optionsBtn.addEventListener("click", syncHomeLink);
  const latest = el("a", "Open latest version", "pop-link"); latest.href = api.identity?.base || "/";
  latest.title = "Open the currently selected publication";
  const manage = el("a", "Manage page", "pop-link"); manage.href = api.identity?.managementUrl || "_tendril/manage";
  manage.title = "Page recovery and device management"; manage.target = "_blank"; manage.rel = "noopener";
  if ((api.identity?.version ?? 0) > 0) links.append(latest);
  links.append(manage);
  if (api.identity?.role !== "display") links.append(homeLink);
  // Display links are not signed in. Everyone else may end this browser's page session.
  if (api.local && api.identity?.role !== "display") {
    const signOutLink = btn("Sign out", "pop-link");
    signOutLink.addEventListener("click", () => openModal("signout", optionsBtn));
    links.append(signOutLink);
  }

  const cornerKey = "tendril:utility-corner:" + (api.identity?.base ?? "");
  let corner: Corner = "bottom-right";
  try { const saved = localStorage.getItem(cornerKey); if (CORNERS.some(([v]) => v === saved)) corner = saved as Corner; } catch { /* ignore */ }
  const cornerPicker = el("div", undefined, "corner-picker");
  cornerPicker.setAttribute("role", "group");
  cornerPicker.setAttribute("aria-label", "Button position");
  cornerPicker.title = "Dock corner (or drag the dock)";
  const cornerButtons = CORNERS.map(([value, label]) => {
    const choice = btn("", "corner-dot");
    choice.setAttribute("aria-label", label);
    choice.setAttribute("aria-pressed", "false");
    choice.setAttribute("data-corner", value);
    choice.title = label;
    choice.addEventListener("click", () => { setCorner(value); choice.focus(); });
    return choice;
  });
  cornerPicker.append(...cornerButtons);
  popFoot.append(links, cornerPicker);

  panel.append(popHead, popBody, popFoot);

  // ── Unified Reactive Modal Shell (Desktop Dialog / Full-Screen Mobile View) ──
  const modalBackdrop = el("div", undefined, "modal-backdrop");
  modalBackdrop.hidden = true;
  const modalBox = el("section", undefined, "modal");
  modalBox.setAttribute("role", "dialog");
  modalBox.setAttribute("aria-modal", "true");
  const modalHead = el("header", undefined, "modal-head");
  const modalHeadLeft = el("div", undefined, "modal-head-left");
  const modalHeadIco = el("span", undefined, "modal-head-ico");
  const modalHeadCopy = el("div", undefined, "modal-head-copy");
  const modalTitle = el("h2"); modalTitle.tabIndex = -1;
  const modalSub = el("div", "", "modal-head-sub");
  modalHeadCopy.append(modalTitle, modalSub);
  modalHeadLeft.append(modalHeadIco, modalHeadCopy);

  const modalHeadActions = el("div", undefined, "modal-head-actions");
  const modalStopSensors = btn("Stop sensors", "stop-btn sm");
  modalStopSensors.hidden = true;
  const modalExtraSlot = el("div");
  const modalCloseBtn = btn("", "pop-close");
  modalCloseBtn.setAttribute("aria-label", "Close dialog");
  modalCloseBtn.append(iconEl("close"));
  modalHeadActions.append(modalStopSensors, modalExtraSlot, modalCloseBtn);
  modalHead.append(modalHeadLeft, modalHeadActions);

  const modalContentSlot = el("div");
  modalContentSlot.style.cssText = "display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden";
  modalBox.append(modalHead, modalContentSlot);
  modalBackdrop.append(modalBox);

  // ── Install Suggestion Lifecycle ──────────────────────────────────────
  let engaged = options?.engaged === true, suggested = false, suppressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dismissalKey = "tendril:install-dismissed:" + (api.identity?.base ?? "");
  const cancelSuggestion = () => { clearTimeout(timer); timer = undefined; };
  const isDismissed = () => {
    if (suppressed) return true;
    try { return Number(localStorage.getItem(dismissalKey) || 0) > Date.now(); }
    catch { return false; }
  };
  const rememberDismissal = () => {
    suppressed = true; suggestion.hidden = true; cancelSuggestion();
    try { localStorage.setItem(dismissalKey, String(Date.now() + DISMISS_FOR_MS)); }
    catch { /* ignore */ }
  };
  const eligible = () => {
    const st = api.installation.status();
    return !!api.identity?.publication && st.platform !== "desktop"
      && (st.state === "available" || (st.platform === "ios" && st.state === "manual")) && !isDismissed();
  };
  const scheduleSuggestion = () => {
    if (!engaged || suggested || timer !== undefined || !panel.hidden || activeModal !== null || !eligible()) return;
    timer = setTimeout(() => {
      timer = undefined;
      const focused = document.activeElement;
      const editing = focused?.matches?.("input,textarea,select,[contenteditable]:not([contenteditable=false])");
      const sensors = api.sensors.status();
      if (disposed || document.hidden || editing || !panel.hidden || activeModal !== null || sensors.active.length || sensors.pending.length || sensors.resources?.length || !eligible()) return;
      suggested = true; suggestion.hidden = false;
    }, SUGGEST_AFTER_MS);
  };
  const renderInstallSuggestion = () => {
    const st = api.installation.status();
    suggestAdd.textContent = st.state === "available" ? "Add to Home Screen" : "Show me how";
    if (!eligible()) { suggestion.hidden = true; cancelSuggestion(); }
    scheduleSuggestion();
  };

  // ── Instantiate Modals ────────────────────────────────────────────────
  const updateMenuMeta = () => {
    if (disposed) return;
    const roster = api.agents?.snapshot?.() ?? { primary_agent_id: null, agents: [], live: {} };
    const count = roster.agents.length;
    const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary);
    agentsItem.sub.textContent = count === 0
      ? "Add workspace agents or ChatGPT MCP"
      : `${count} ${count === 1 ? "agent" : "agents"}${primary ? ` · @${primary.handle} primary` : ""}`;
    agentsItem.badge.hidden = count === 0;
    agentsItem.badge.textContent = String(count);

    const pendingCount = shared.pendingGuests.length || (roster.pending_guests ?? 0);
    shareItem.badge.hidden = pendingCount === 0;
    shareItem.badge.textContent = `${pendingCount} pending`;
    shareItem.badge.className = "pill warn";

    const errCount = api.errors?.list?.().length ?? 0;
    const broadcasts = api.broadcasts?.active?.() ?? [];
    const diagCount = errCount + broadcasts.length;
    const urgentBroadcast = broadcasts.some(b => b.severity === "critical" || b.severity === "urgent");
    diagItem.badge.hidden = diagCount === 0;
    diagItem.badge.textContent = String(diagCount);
    diagItem.badge.className = errCount > 0 || urgentBroadcast ? "pill danger" : "pill warn";

    const tr = api.transport?.status?.();
    const peers = tr?.authenticatedPeers;
    if (peers && peers > 0) {
      syncItem.sub.textContent = `Connected directly to ${peers} ${peers === 1 ? "device" : "devices"}`;
      popSync.textContent = `${peers} ${peers === 1 ? "peer" : "peers"}`;
      popSync.className = "pill ok";
    } else {
      syncItem.sub.textContent = "Local-first · peer links & sync";
      popSync.textContent = api.application?.available ? "Local ready" : "Local";
      popSync.className = "pill";
    }

    const inst = api.installation.status();
    appItem.sub.textContent = inst.state === "installed"
      ? "Installed · offline files & alerts"
      : "Install app, offline cache & alerts";

    const hasAlert = Boolean(updatePending || pendingCount > 0 || errCount > 0 || broadcasts.length > 0);
    optionsDot.hidden = !hasAlert;
    const tone = errCount > 0 || urgentBroadcast ? "danger"
      : pendingCount > 0 || broadcasts.length > 0 ? "busy" : "update";
    setData(optionsDot, "tone", tone);
    // The dot is visual; the accessible name says why it is there.
    const reason = updatePending
      ? "New version available"
      : pendingCount > 0
        ? "Guest requests waiting"
        : errCount > 0
          ? "Diagnostics need attention"
          : broadcasts.length > 0
            ? "System notice"
            : null;
    optionsBtn.setAttribute("aria-label", reason ? `Page options, ${reason.toLowerCase()}` : "Page options");
    // A page's own Page options entry shows the same dot (host-ui.ts)
    hostUi?.setStatus({ attention: hasAlert, tone: hasAlert ? tone : null, reason: hasAlert ? reason : null });
  };

  let lastVoiceRecording = false;
  let lastDockErrorKind: "voice" | "chat" = "voice";
  const applyTalkDockState = (st: TalkDockState) => {
    talkPill.hidden = Boolean(st.hideTalkPill);
    syncNav();
    setData(talkPill, "glow", String(st.glowing));
    setData(talkPill, "recording", String(st.recording));
    setData(talkPill, "working", String(st.working && !st.recording));
    setData(talkPill, "wake", String(st.wakeActive));

    setData(talkBtn, "glow", String(st.glowing));
    // The page cannot take a chat message: the talk button still opens the chat (it explains why); dictation is off.
    setData(talkBtn, "unavailable", String(st.assistantUnavailable));
    const isCustomChat = Boolean(st.chatTitle && st.chatTitle !== "Assistant");
    talkBtn.title = st.assistantUnavailable ? "Assistant unavailable on this page" : (isCustomChat ? st.chatTitle : "Assistant chat");
    voiceBtn.disabled = st.assistantUnavailable && !st.recording && !st.working;
    setData(voiceBtn, "recording", String(st.recording));
    setData(voiceBtn, "working", String(st.working && !st.recording));
    setData(voiceBtn, "wake", String(st.wakeActive));
    setData(voiceBtn, "error", String(Boolean(st.errorMessage) && !st.recording && !st.working));
    voiceBtn.style.setProperty?.("--level", st.audioLevel.toFixed(3));
    if (st.recording !== lastVoiceRecording) {
      lastVoiceRecording = st.recording;
      clearChildren(voiceBtn);
      voiceBtn.append(iconEl(st.recording ? "stop" : "mic"));
      voiceBtn.setAttribute("aria-label", st.recording ? "Finish voice input" : "Voice input");
      voiceBtn.title = st.recording ? "Finish voice input" : "Tap to dictate · Hold to talk";
    }

    talkBadge.hidden = !st.pingCount && st.unreadCount <= 0;
    if (st.unreadCount > 0) talkBadge.textContent = st.unreadCount > 9 ? "9+" : String(st.unreadCount);
    if (st.pingCount) {
      talkBadge.textContent = "@";
      talkBtn.title += " · " + st.pingCount + " mentions or replies";
    }
    talkDot.hidden = !!st.pingCount || st.unreadCount > 0 || (st.presenceStatus !== "online" && st.presenceStatus !== "busy" && !st.wakeActive);
    setData(talkDot, "tone", st.presenceStatus === "busy" ? "busy" : "online");

    const showChip = Boolean(st.statusChip) && activeModal !== "chat";
    recChip.hidden = !showChip;
    if (showChip) {
      recText.textContent = st.statusChip;
      const showUpgrade = st.recording || st.working;
      recUpgrade.hidden = !showUpgrade;
      if (showUpgrade) {
        recUpgrade.setAttribute("aria-pressed", String(st.talkBackAndWake));
        recUpgrade.textContent = st.talkBackAndWake ? "Talk back + wake on" : "+ Talk back & wake";
      }
      recCancel.textContent = st.wakeActive && !st.recording && !st.working ? "Stop wake" : "Cancel";
    }
    const showDockError = Boolean(st.errorMessage) && activeModal !== "chat" && !st.recording && !st.working;
    voiceErrorCard.hidden = !showDockError;
    if (showDockError) {
      lastDockErrorKind = st.errorKind === "chat" ? "chat" : "voice";
      voiceErrorTitle.textContent = lastDockErrorKind === "chat" ? "Message error" : "Voice recognition error";
      voiceErrorRetry.textContent = lastDockErrorKind === "chat" ? "Open chat" : "Try again";
      voiceErrorMsg.textContent = st.errorMessage;
    }
    voiceItem.sub.textContent = st.wakeActive ? "Wake word listening" : st.speaking ? "Speaking reply…" : st.errorMessage ? "Needs attention" : "Mic, wake word & spoken replies";
  };

  const chatModal = createChatModal(api, {
    onDockStateChange: applyTalkDockState,
    onOpenAgentsModal: () => openModal("agents", talkBtn, "add"),
    onOpenVoiceModal: () => openModal("voice", talkBtn),
    onRequestOpen: () => openModal("chat", talkBtn),
  });
  const shareModal = createShareModal(api, shared, updateMenuMeta, () => openModal("agents", optionsBtn, "add"));
  const agentsModal = createAgentsModal(api, shared, updateMenuMeta);
  const voiceModal = createVoiceModal(api);
  const syncModal = createSyncModal(api);
  const appModal = createAppModal(api, {
    onInstalledChange: () => { renderInstallSuggestion(); updateMenuMeta(); },
    onDismissInstallSuggestion: () => rememberDismissal(),
  });
  const diagModal = createDiagnosticsModal(api, shared);

  const MODAL_META: Record<ModalId, { icon: IconName; title: string; subtitle: string; closeLabel: string }> = {
    chat: { icon: "chat", title: "Assistant", subtitle: "", closeLabel: "Close assistant chat" },
    share: { icon: "share", title: "Share & invite", subtitle: "Open on another device or invite people", closeLabel: "Close share dialog" },
    agents: { icon: "agents", title: "Agents & MCP", subtitle: "Manage page agents, join codes & Hosted MCP", closeLabel: "Close agents dialog" },
    voice: { icon: "voice", title: "Voice & audio", subtitle: "On-device mic, wake word & spoken replies", closeLabel: "Close voice dialog" },
    sync: { icon: "sync", title: "Sync & connections", subtitle: "Authenticated local peer links", closeLabel: "Close sync dialog" },
    app: { icon: "app", title: "Keep this page handy", subtitle: "Install, offline files, notifications & release", closeLabel: "Close app dialog" },
    diagnostics: { icon: "device", title: "Device & diagnostics", subtitle: "Permissions, system notices & error log", closeLabel: "Close diagnostics dialog" },
    signout: { icon: "device", title: "Sign out", subtitle: "Choose what stays on this device", closeLabel: "Close sign-out dialog" },
  };

  // Sign out: two plain choices. Keeping the copy leaves it usable offline ("Sign in to sync");
  // removing it is for shared computers (and reminds/helps the user also sign out of Tendriller).
  const signOutBody = el("div", undefined, "modal-body");
  const signOutKeep = btn("Sign out of this page", "btn primary full");
  const signOutRemove = btn("Sign out and remove this page's data from this device", "btn danger full");
  const signOutAccountNote = el("p", "Using a shared computer? After removing this page's data, also sign out of your Tendriller account on the confirmation screen.", "muted");
  const signOutStatus = el("p", "", "muted"); signOutStatus.setAttribute("role", "status");
  signOutBody.append(
    el("p", "Sign out keeps this device's copy of the page, so it still opens here, including offline."),
    signOutKeep,
    el("p", "On a shared computer, also remove this page's local copy, keys and saved app files."),
    signOutRemove, signOutAccountNote, signOutStatus);
  const runSignOut = (removeData: boolean) => {
    signOutKeep.disabled = signOutRemove.disabled = true;
    signOutStatus.textContent = removeData ? "Signing out and removing this page's data…" : "Signing out…";
    void api.local.signOut({ removeData }).then(() => { if (!removeData) closeModal(); }).catch(error => {
      signOutStatus.textContent = `Could not sign out: ${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => { signOutKeep.disabled = signOutRemove.disabled = false; });
  };
  signOutKeep.addEventListener("click", () => runSignOut(false));
  signOutRemove.addEventListener("click", () => runSignOut(true));

  const closeMenu = (restoreFocus = false) => {
    panel.hidden = true;
    optionsBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus) menuHome().focus();
    updateKeyboardLayout();
  };

  const isFineDesktop = () => typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(hover: hover) and (pointer: fine)").matches
    && (window.innerWidth || 0) >= 640;

  const closeModal = (restoreFocus = true) => {
    if (!activeModal) return;
    const closing = activeModal;
    activeModal = null;
    modalBackdrop.hidden = true;
    nav.classList?.remove("behind-modal");
    if (closing === "chat") chatModal.onClose();
    clearChildren(modalContentSlot);
    clearChildren(modalExtraSlot);
    const target = modalOpener;
    modalOpener = null;
    renderSensors();
    if (restoreFocus) (target ?? menuHome()).focus();
    updateKeyboardLayout();
  };

  function openModal(id: ModalId, opener?: HTMLElement, subTab?: string) {
    if (disposed) return;
    if (activeModal === "chat" && id !== "chat") chatModal.onClose();
    closeMenu(false);
    suggested = true; suggestion.hidden = true; cancelSuggestion();
    activeModal = id;
    if (opener) modalOpener = opener;
    const meta = MODAL_META[id];
    modalBox.className = id === "chat" ? "modal modal-chat" : "modal";
    modalBox.setAttribute("aria-label", meta.title);
    modalCloseBtn.setAttribute("aria-label", meta.closeLabel);
    clearChildren(modalHeadIco); modalHeadIco.append(iconEl(meta.icon));
    clearChildren(modalHeadCopy);
    clearChildren(modalExtraSlot);
    clearChildren(modalContentSlot);

    if (id === "chat") {
      modalHeadCopy.append(chatModal.headerTitle, chatModal.headerSub);
      modalExtraSlot.append(chatModal.headerExtra);
      modalContentSlot.append(chatModal.body);
      modalBackdrop.hidden = false;
      nav.classList?.remove("tucked");
      nav.classList?.add("behind-modal");
      chatModal.onOpen();
      // Only auto-focus the text input on desktop; on touch/mobile let the user read the chat without forcing the keyboard up.
      if (isFineDesktop()) chatModal.focusInput();
      else chatModal.headerTitle.focus();
    } else {
      modalTitle.textContent = meta.title;
      modalSub.textContent = meta.subtitle;
      modalHeadCopy.append(modalTitle, modalSub);
      const map = {
        share: () => { modalContentSlot.append(shareModal.body); shareModal.onOpen(subTab as "device" | "person" | "links" | undefined); },
        agents: () => { modalContentSlot.append(agentsModal.body); agentsModal.onOpen(subTab as "roster" | "add" | "mcp" | undefined); },
        voice: () => { modalContentSlot.append(voiceModal.body); voiceModal.onOpen(); },
        sync: () => { modalContentSlot.append(syncModal.body); syncModal.onOpen(subTab); },
        app: () => { modalContentSlot.append(appModal.body); appModal.onOpen(); },
        diagnostics: () => { modalContentSlot.append(diagModal.body); diagModal.onOpen(); },
        signout: () => { signOutStatus.textContent = ""; modalContentSlot.append(signOutBody); },
      };
      map[id]();
      modalBackdrop.hidden = false;
      nav.classList?.remove("tucked");
      nav.classList?.add("behind-modal");
      modalTitle.focus();
    }
    renderSensors();
    updateKeyboardLayout();
  }

  const openMenu = () => {
    if (activeModal) closeModal(false);
    suggested = true; suggestion.hidden = true; cancelSuggestion();
    panel.hidden = false;
    nav.classList?.remove("tucked");
    optionsBtn.setAttribute("aria-expanded", "true");
    popHeading.textContent = (typeof document !== "undefined" && document.title) || shared.pageName;
    updateMenuMeta();
    popHeading.focus();
  };

  // ── Floating Broadcast Card & Updates ─────────────────────────────────
  // "Later" collapses the card for that pending version and phase for this tab session. The
  // card returns for a different version, or when the phase changes (pinned ↔ deferred);
  // reason changes and repeated notices for the same version do not bring it back. Automatic
  // switching at a safe point is unaffected.
  type UpdateNotice = { version: number; phase: "deferred" | "pinned" };
  const updateLaterKey = sessionKey("update-later");
  const parseNotice = (raw: string | null): UpdateNotice | null => {
    try {
      const value = raw ? JSON.parse(raw) as Partial<UpdateNotice> : null;
      return value && typeof value.version === "number" && (value.phase === "deferred" || value.phase === "pinned")
        ? { version: value.version, phase: value.phase } : null;
    } catch { return null; }
  };
  let updateLater = parseNotice(readSession(updateLaterKey));
  let updateNotice: UpdateNotice | null = null;
  // Show a persistent, dismissible floating toast whenever a new publication is waiting
  // (deferred or pinned). "Later" (or Escape) collapses it for that version and phase in
  // this tab session while keeping the Page options dot and menu banner reachable.
  let announcedUpdate = "";
  const renderUpdateCard = () => {
    const putAway = !!updateNotice && !!updateLater
      && updateLater.version === updateNotice.version && updateLater.phase === updateNotice.phase;
    updateCard.hidden = !updateNotice || putAway;
    const key = updateNotice ? `${updateNotice.version}:${updateNotice.phase}` : "";
    if (key && key !== announcedUpdate && !putAway) {
      announce(updateNotice!.phase === "deferred"
        ? `New version published. ${updateCardDetail.textContent}`
        : `New version published. ${updateCardDetail.textContent}`);
    }
    announcedUpdate = key;
    popUpdateBanner.hidden = !updatePending;
    popUpdateDetail.textContent = updateNotice ? updateCardDetail.textContent ?? "" : "";
    updateMenuMeta();
  };
  const putUpdateAway = () => {
    if (!updateNotice) return;
    const hadFocus = Boolean(root.activeElement && updateCard.contains?.(root.activeElement));
    updateLater = { ...updateNotice };
    writeSession(updateLaterKey, JSON.stringify(updateLater));
    renderUpdateCard();
    // Page options is where the update stays reachable.
    if (hadFocus) optionsBtn.focus();
  };
  updateLaterBtn.addEventListener("click", putUpdateAway);
  const offUpdate = api.publication.onUpdate(({ version, kind, phase, reasons }) => {
    if (disposed) return;
    const pending = version !== null && kind !== "hot-swapped";
    const resolvedPhase = phase ?? (pending ? (api.publication.pinned ? "pinned" : "deferred") : "current");
    const showCard = pending && (resolvedPhase === "deferred" || resolvedPhase === "pinned");
    if (showCard) {
      updateCardDetail.textContent = resolvedPhase === "pinned"
        ? "This address shows a fixed version. Open the latest version when you are ready."
        : reasons && reasons.length > 0
          ? `Paused (${reasons[0]}). Switches automatically when clear, or update now.`
          : "This page switches as soon as your current work finishes, or update now.";
    }
    updatePending = pending;
    updateNotice = showCard ? { version: version!, phase: resolvedPhase as UpdateNotice["phase"] } : null;
    renderUpdateCard();
  });

  const renderBroadcastCard = () => {
    if (disposed) return;
    // Only urgent/critical notices take a card. Info/recommended ones start collapsed: the
    // Page options dot plus one polite announcement, listed under Device & diagnostics.
    // "Later" hides a card for this tab session only; "Dismiss" is the explicit, remembered
    // acknowledgement (dismissible notices only). Hidden notices keep the Page options dot.
    const all = api.broadcasts?.active?.() ?? [];
    for (const quiet of all) {
      if (quiet.severity === "urgent" || quiet.severity === "critical" || announcedBroadcasts.has(quiet.id)) continue;
      announcedBroadcasts.add(quiet.id);
      announce(`${quiet.title}. Page options, Device & diagnostics lists this notice.`);
    }
    const activeBroadcasts = all.filter(b => (b.severity === "urgent" || b.severity === "critical") && !hiddenBroadcasts.has(b.id));
    if (!activeBroadcasts.length) { broadcastCard.hidden = true; shownBroadcast = null; updateMenuMeta(); return; }
    const rank = { critical: 4, urgent: 3, recommended: 2, info: 1 } as const;
    const sorted = [...activeBroadcasts].sort((a, b) => (rank[b.severity] - rank[a.severity]) || (b.seq - a.seq));
    const current = sorted[0]!;
    const tone = current.severity === "critical" || current.severity === "urgent" ? "danger"
      : current.severity === "recommended" ? "warn" : "";
    broadcastCard.className = `float-card broadcast-card${tone ? " " + tone : ""}`;
    clearChildren(broadcastCard);
    const head = el("div", undefined, "broadcast-head");
    head.append(el("span", `${current.kind} · ${current.severity}`, tone ? `pill ${tone}` : "pill accent"));
    if (sorted.length > 1) head.append(el("span", `+${sorted.length - 1} more`, "muted"));
    broadcastCard.append(head, el("strong", current.title), el("p", current.summary));
    if (current.action?.requires_republish) {
      broadcastCard.append(el("p", "Reconnect an agent from your dashboard to rebuild and republish this page."));
    } else if (current.action?.requires_tab_reload) {
      broadcastCard.append(el("p", "Close all tabs of this page and reopen it to apply the update."));
    }
    const row = el("div", undefined, "row card-actions");
    if (current.docs_url && /^https?:\/\//i.test(current.docs_url)) {
      const detailsLink = el("a", "Details", "btn primary sm");
      detailsLink.href = current.docs_url; detailsLink.target = "_blank"; detailsLink.rel = "noopener noreferrer";
      row.append(detailsLink);
    }
    if (current.dismissible) {
      const dismissBtn = btn("Dismiss", "btn sm");
      dismissBtn.addEventListener("click", () => { api.broadcasts?.dismiss?.(current.id); });
      row.append(dismissBtn);
    }
    const laterBtn = btn("Later", "btn sm");
    laterBtn.title = "Hide this notice for now. Device & diagnostics still lists it.";
    laterBtn.addEventListener("click", hideBroadcast);
    row.append(laterBtn);
    broadcastCard.append(row);
    const wasHidden = broadcastCard.hidden;
    broadcastCard.hidden = false;
    if (wasHidden || shownBroadcast !== current.id) announce(`${current.title}. ${current.summary}`);
    shownBroadcast = current.id;
    updateMenuMeta();
  };
  const hiddenBroadcastsKey = sessionKey("broadcasts-later");
  const hiddenBroadcasts = new Set<string>((() => {
    try { const ids = JSON.parse(readSession(hiddenBroadcastsKey) ?? "[]"); return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : []; }
    catch { return []; }
  })());
  let shownBroadcast: string | null = null;
  const announcedBroadcasts = new Set<string>();
  function hideBroadcast() {
    const id = shownBroadcast;
    if (!id || broadcastCard.hidden) return;
    const hadFocus = Boolean(root.activeElement && broadcastCard.contains?.(root.activeElement));
    hiddenBroadcasts.add(id);
    writeSession(hiddenBroadcastsKey, JSON.stringify([...hiddenBroadcasts].slice(-100)));
    renderBroadcastCard();
    if (hadFocus) optionsBtn.focus();
  }
  const offBroadcasts = api.broadcasts?.onChange?.(renderBroadcastCard) ?? (() => {});

  suggestAdd.addEventListener("click", () => {
    if (api.installation.status().state === "available") {
      openModal("app", optionsBtn);
      void appModal.triggerInstall();
    } else {
      openModal("app", optionsBtn);
    }
  });
  suggestDismiss.addEventListener("click", () => { rememberDismissal(); optionsBtn.focus(); });

  // ── Dock & Modal Controls ─────────────────────────────────────────────
  optionsBtn.addEventListener("click", () => { if (panel.hidden) openMenu(); else closeMenu(true); });
  popClose.addEventListener("click", () => closeMenu(true));
  modalCloseBtn.addEventListener("click", () => closeModal(true));
  modalBackdrop.addEventListener("click", (e: MouseEvent) => { if (e.target === modalBackdrop) closeModal(true); });
  stopSensors.addEventListener("click", () => { api.sensors.stopAll(); optionsBtn.focus(); });
  modalStopSensors.addEventListener("click", () => { api.sensors.stopAll(); });
  recUpgrade.addEventListener("click", () => chatModal.upgradeToTalkBackAndWake());
  recCancel.addEventListener("click", () => chatModal.cancelHoldVoice());
  voiceErrorRetry.addEventListener("click", () => {
    if (lastDockErrorKind === "chat") openModal("chat", talkBtn);
    else chatModal.toggleDockVoice();
  });
  voiceErrorDismiss.addEventListener("click", () => { chatModal.dismissVoiceError(); voiceBtn.focus(); });

  // ── Corner Positioning & Drag-to-Snap + Hold-to-Talk Coexistence ──────
  let lastKeyboardHeight = 0;
  function applyCorner() {
    const [vertical, horizontal] = corner.split("-") as ["top" | "bottom", "left" | "right"];
    host.setAttribute("data-v", vertical); host.setAttribute("data-h", horizontal);
    const set = (name: string, value: string) => host.style.setProperty?.(name, value, "important");
    set("inset", "auto");
    set("top", vertical === "top" ? utilityTop : "auto");
    set("left", horizontal === "left" ? utilityLeft : "auto");
    set("right", horizontal === "right" ? utilityRight : "auto");
    set("flex-direction", vertical === "top" ? "column-reverse" : "column");
    set("align-items", horizontal === "left" ? "flex-start" : "flex-end");
    cornerButtons.forEach((choice, index) => choice.setAttribute("aria-pressed", String(CORNERS[index]![0] === corner)));
    updateKeyboardLayout();
  }
  function setCorner(next: Corner) {
    corner = next;
    try { localStorage.setItem(cornerKey, next); } catch { /* ignore */ }
    applyCorner();
  }

  let drag: { id: number; x: number; y: number; moved: boolean; onVoice: boolean } | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let holdVoiceActive = false;
  let suppressNavClick = false;

  const clearHoldTimer = () => { if (holdTimer !== null) { clearTimeout(holdTimer); holdTimer = null; } };

  nav.addEventListener("click", event => {
    if (suppressNavClick) { suppressNavClick = false; event.stopPropagation(); event.preventDefault(); }
  }, true);

  talkBtn.addEventListener("click", () => {
    if (activeModal === "chat") closeModal(true);
    else openModal("chat", talkBtn);
  });

  voiceBtn.addEventListener("click", () => {
    chatModal.toggleDockVoice();
  });

  const onMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id || holdVoiceActive) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 8) return;
      clearHoldTimer();
      drag.moved = true;
      nav.classList?.add("dragging");
    }
    event.preventDefault();
    host.style.setProperty?.("transform", `translate(${dx}px,${dy}px)`, "important");
  };
  const stopFollowing = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
  };
  const onUp = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    clearHoldTimer();
    const wasHoldVoice = holdVoiceActive;
    const moved = drag.moved;
    drag = null;
    stopFollowing();
    if (wasHoldVoice) {
      holdVoiceActive = false;
      chatModal.finishHoldVoice();
      suppressNavClick = true; setTimeout(() => { suppressNavClick = false; }, 0);
      return;
    }
    if (!moved) return;
    nav.classList?.remove("dragging"); host.style.removeProperty?.("transform");
    const vertical = event.clientY < window.innerHeight / 2 ? "top" : "bottom";
    const horizontal = event.clientX < window.innerWidth / 2 ? "left" : "right";
    setCorner(`${vertical}-${horizontal}` as Corner);
    suppressNavClick = true; setTimeout(() => { suppressNavClick = false; }, 0);
  };
  const onCancel = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    clearHoldTimer();
    drag = null;
    stopFollowing();
    if (holdVoiceActive) { holdVoiceActive = false; chatModal.cancelHoldVoice(); }
    nav.classList?.remove("dragging"); host.style.removeProperty?.("transform");
  };
  nav.addEventListener("pointerdown", (event: PointerEvent) => {
    if (!event.isPrimary || (event.button !== 0 && event.pointerType === "mouse")) return;
    const path = event.composedPath?.() ?? [];
    if (path.includes(recUpgrade) || path.includes(recCancel)) return;
    const onVoice = path.includes(voiceBtn);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, onVoice };
    if (onVoice) {
      const st = chatModal.getDockState();
      if (!st.recording && !st.working) {
        clearHoldTimer();
        holdTimer = setTimeout(() => {
          holdTimer = null;
          if (!drag || drag.moved) return;
          holdVoiceActive = true;
          chatModal.startHoldVoice();
        }, HOLD_TO_TALK_MS);
      }
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  });

  // ── Keyboard & Visual Viewport Reactivity ─────────────────────────────
  let prevKbOpen = false;
  const syncModalViewport = () => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const kbOpen = lastKeyboardHeight > 80;
    setData(modalBackdrop, "kb", String(kbOpen));
    const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
    setData(modalBackdrop, "vv-shifted", String(offsetTop > 0));
    if (vv && activeModal !== null) {
      const mobile = (typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < 640);
      if (mobile || kbOpen || offsetTop > 0) {
        const w = Number.isFinite(vv.width) && vv.width > 0 ? `${Math.round(vv.width)}px` : "100vw";
        const h = Math.max(180, Math.round(vv.height));
        modalBackdrop.style.top = `${offsetTop}px`;
        modalBackdrop.style.left = `${Math.max(0, Math.round(vv.offsetLeft || 0))}px`;
        modalBackdrop.style.width = w;
        modalBackdrop.style.height = `${h}px`;
        modalBackdrop.style.right = "auto";
        modalBackdrop.style.bottom = "auto";
      } else {
        modalBackdrop.style.top = "";
        modalBackdrop.style.left = "";
        modalBackdrop.style.width = "";
        modalBackdrop.style.height = "";
        modalBackdrop.style.right = "";
        modalBackdrop.style.bottom = "";
      }
    } else if (activeModal === null) {
      modalBackdrop.style.top = "";
      modalBackdrop.style.left = "";
      modalBackdrop.style.width = "";
      modalBackdrop.style.height = "";
      modalBackdrop.style.right = "";
      modalBackdrop.style.bottom = "";
    }
    if (kbOpen && !prevKbOpen && activeModal === "chat") {
      chatModal.scrollToBottom();
    }
    prevKbOpen = kbOpen;
  };

  const updateKeyboardLayout = () => {
    if (disposed) return;
    syncModalViewport();
    const focused = document.activeElement;
    const editingExternal = Boolean(
      focused && !host.contains?.(focused)
      && focused.matches?.("input,textarea,select,[contenteditable]:not([contenteditable=false])"),
    );
    const hasSensors = !stopSensors.hidden;
    const kbOpen = lastKeyboardHeight > 120;
    const atBottom = !corner.startsWith("top");
    if (kbOpen && hasSensors && activeModal === null) {
      nav.classList?.remove("tucked");
      host.style.setProperty?.("bottom", atBottom ? `calc(${utilityBottom} + ${lastKeyboardHeight}px)` : "auto", "important");
    } else {
      host.style.setProperty?.("bottom", atBottom ? utilityBottom : "auto", "important");
      nav.classList?.toggle("tucked", kbOpen && editingExternal && panel.hidden && activeModal === null && !hasSensors);
    }
  };

  const renderSensors = () => {
    const summary = sensorSummary(api.sensors.status());
    const modalOpen = activeModal !== null;
    activeSensors.hidden = !summary.visible || modalOpen;
    stopSensors.hidden = !summary.visible || modalOpen;
    modalStopSensors.hidden = !summary.visible || !modalOpen;
    setData(nav, "sensors", String(summary.visible && !modalOpen));
    syncNav();
    activeSensors.textContent = summary.message;
    activeSensors.title = summary.message;
    stopSensors.disabled = modalStopSensors.disabled = !summary.canStop;
    stopSensors.setAttribute("aria-label", "Stop " + summary.names.join(", "));
    modalStopSensors.setAttribute("aria-label", "Stop " + summary.names.join(", "));
    if (summary.visible) { suggestion.hidden = true; cancelSuggestion(); } else scheduleSuggestion();
    updateKeyboardLayout();
  };

  const interact = (event: Event) => {
    if (!event.isTrusted || event.composedPath?.().includes(host)) return;
    engaged = true;
    scheduleSuggestion();
  };
  const onOutsidePointerDown = (event: PointerEvent) => {
    if (panel.hidden) return;
    if (event.composedPath?.().includes(host)) return;
    closeMenu(false);
  };
  // Escape puts away the card holding focus, or (from the dock, or when nothing on the page has
  // focus) the card nearest the dock. Escape inside the page's own controls stays the page's.
  const putAwayCard = (card: HTMLElement) => {
    if (card === updateCard) putUpdateAway();
    else if (card === broadcastCard) hideBroadcast();
    else if (card === voiceErrorCard) { chatModal.dismissVoiceError(); voiceBtn.focus(); }
    else if (card === suggestion) { rememberDismissal(); optionsBtn.focus(); }
    else if (card === storageCard) api.local?.storage.dismissNotice();
    else if (card === signInCard) { signInPutAway = true; renderSignIn(); optionsBtn.focus(); }
  };
  const floatingCards = () => [broadcastCard, signInCard, storageCard, updateCard, voiceErrorCard, suggestion];
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Tab" && activeModal !== null && typeof modalBox.querySelectorAll === "function") {
      const focusable = [...modalBox.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )].filter(node => !node.hidden && node.offsetParent !== null);
      if (focusable.length > 0) {
        const first = focusable[0]!, last = focusable[focusable.length - 1]!;
        const current = root.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!current || current === first || !modalBox.contains(current)) { last.focus(); event.preventDefault(); return; }
        } else {
          if (current === last || !modalBox.contains(current)) { first.focus(); event.preventDefault(); return; }
        }
      }
    }
    if (event.key === "Escape") {
      if (activeModal !== null) {
        if (activeModal === "chat" && chatModal.closeSubpanel()) { event.preventDefault(); return; }
        closeModal(true); event.preventDefault(); return;
      }
      if (!panel.hidden) { closeMenu(true); event.preventDefault(); return; }
      if (!event.defaultPrevented) {
        const visible = floatingCards().filter(card => !card.hidden);
        const focused = root.activeElement;
        const focusedCard = focused ? visible.find(card => card.contains?.(focused)) : undefined;
        const pageIdle = !document.activeElement || document.activeElement === document.body;
        const fromDock = Boolean(focused && nav.contains?.(focused));
        // The card nearest the dock is last in a bottom corner and first in a top one.
        const nearest = corner.startsWith("top") ? visible[0] : visible[visible.length - 1];
        const target = focusedCard ?? (fromDock || pageIdle ? nearest : undefined);
        if (target) { putAwayCard(target); event.preventDefault(); return; }
      }
    }
    interact(event);
  };
  const hide = () => { suggestion.hidden = true; cancelSuggestion(); };
  const show = () => { renderInstallSuggestion(); renderSensors(); };

  document.addEventListener("pointerdown", onOutsidePointerDown, true);
  document.addEventListener("pointerup", interact);
  document.addEventListener("keydown", keydown);
  document.addEventListener("focusin", updateKeyboardLayout);
  document.addEventListener("focusout", updateKeyboardLayout);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);

  // Shareable Zero-Server Direct P2P invite links (`#clrtc1=...`): hold the token until the page's
  // owner extensions are attached so the Direct P2P card is actually visible before stripping the hash.
  let pendingP2pToken = parseDirectP2pHash(typeof location !== "undefined" ? location.hash : "");
  const openDirectP2pHash = () => {
    if (disposed) return;
    const fromHash = parseDirectP2pHash(typeof location !== "undefined" ? location.hash : "");
    if (fromHash) pendingP2pToken = fromHash;
    if (!pendingP2pToken || !getDirectP2pExtensions(api)) return;
    const token = pendingP2pToken;
    pendingP2pToken = "";
    try {
      if (parseDirectP2pHash(location.hash)) history.replaceState(null, "", location.pathname + location.search);
    } catch { /* ignore */ }
    openModal("sync", optionsBtn, token);
  };
  window.addEventListener("hashchange", openDirectP2pHash);
  const offP2pReady = api.on?.("application_ready", openDirectP2pHash) ?? (() => {});
  const offDirectP2pReady = onDirectP2pReady(openDirectP2pHash);
  // A page's own control (the desktop's Network popover) opens the same card: `api.openDirectP2p`
  // `tendril.hostUi.openPageOptions(section?)`: the page's own entry opens the menu or one dialog
  hostUi?.setOpener(section => {
    const active = document.activeElement;
    pageOpener = active instanceof HTMLElement && active !== document.body ? active : null;
    if (!section) { openMenu(); return; }
    const opener = menuHome();
    if (section === "share") {
      const pendingCount = shared.pendingGuests.length || (api.agents?.snapshot?.().pending_guests ?? 0);
      openModal("share", opener, pendingCount > 0 ? "links" : undefined);
    } else openModal(section, opener);
  });
  const offDirectP2pOpen = onDirectP2pOpenRequest(token => openModal("sync", optionsBtn, extractDirectP2pToken(token) || undefined));
  queueMicrotask(openDirectP2pHash);

  root.append(style, themeStyle, announcer, broadcastCard, signInCard, storageCard, updateCard, voiceErrorCard, suggestion, panel, nav, modalBackdrop);

  const attach = () => { const parent = document.body || document.documentElement; if (host.parentNode !== parent) parent.append(host); };
  const observer = new MutationObserver(attach);
  const offSensors = api.sensors.on(renderSensors);
  const offInstallation = api.installation.on(() => { renderInstallSuggestion(); updateMenuMeta(); });
  const offErrors = api.errors?.on?.(updateMenuMeta) ?? (() => {});
  const offAgentsMeta = api.agents?.onChange?.(updateMenuMeta) ?? (() => {});
  const offTransportMeta = api.transport?.onChange?.(() => updateMenuMeta()) ?? (() => {});
  const offSession = api.on?.("session", renderSignIn) ?? (() => {});
  const offStorageNotice = api.on?.("storage_notice", renderStorageNotice) ?? (() => {});
  // A page can embed the same chat in its own layout (`tendril.chat.mount(container)`): the modal's
  // body in a shadow root that carries the runtime's styles, under the page's theme.
  chatView(api.chat)?.setMounter(container => {
    const embedHost = document.createElement("tendril-chat");
    embedHost.style.cssText = "display:flex!important;flex-direction:column!important;min-height:0!important;height:100%!important;";
    const embedRoot = embedHost.attachShadow({ mode: "open" });
    const embedStyle = document.createElement("style");
    embedStyle.textContent = UTILITY_CSS + ":host{position:static!important}.modal.embedded{position:static;inset:auto;transform:none;width:100%;height:100%;max-height:none;box-shadow:none;border-radius:0;pointer-events:auto}";
    const embedTheme = document.createElement("style");
    const frame = el("section", undefined, "modal modal-chat embedded");
    const head = el("header", undefined, "modal-head");
    const embedded = createChatModal(api, {
      onDockStateChange: () => {},
      onOpenAgentsModal: () => openModal("agents", talkBtn, "add"),
      onOpenVoiceModal: () => openModal("voice", talkBtn),
      onRequestOpen: () => {},
    });
    const copy = el("div", undefined, "modal-head-copy");
    copy.append(embedded.headerTitle, embedded.headerSub);
    head.append(copy, embedded.headerExtra);
    const slot = el("div");
    slot.style.cssText = "display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden";
    slot.append(embedded.body);
    frame.append(head, slot);
    embedRoot.append(embedStyle, embedTheme, frame);
    container.append(embedHost);
    const offEmbedTheme = observePageTheme(embedHost, embedTheme);
    embedded.onOpen();
    return {
      focus: () => embedded.focusInput(),
      close: () => { embedded.onClose(); embedded.dispose(); offEmbedTheme(); embedHost.remove(); },
    };
  });
  const offChatOpen = api.chat?.onOpenRequest?.(open => { if (open) openModal("chat", talkBtn); else if (activeModal === "chat") closeModal(false); }) ?? (() => {});

  applyCorner();
  renderInstallSuggestion();
  renderSensors();
  renderBroadcastCard();
  renderSignIn();
  renderStorageNotice();
  updateMenuMeta();
  applyTalkDockState(chatModal.getDockState());
  attach();
  const offTheme = observePageTheme(host, themeStyle);
  observer.observe(document, { childList: true, subtree: true });
  const offGeometry = observeUtilityBar(nav);
  const offViewport = observeVisualViewport(({ keyboardHeight }) => {
    lastKeyboardHeight = keyboardHeight;
    updateKeyboardLayout();
  });

  return () => {
    disposed = true;
    clearHoldTimer();
    stopFollowing();
    chatView(api.chat)?.setMounter(null);
    chatModal.dispose();
    shareModal.dispose();
    agentsModal.dispose();
    voiceModal.dispose();
    syncModal.dispose();
    appModal.dispose();
    diagModal.dispose();
    offUpdate();
    offBroadcasts();
    offSensors();
    offInstallation();
    offErrors();
    offAgentsMeta();
    offTransportMeta();
    offChatOpen();
    offSession();
    offStorageNotice();
    offP2pReady();
    offDirectP2pReady();
    offDirectP2pOpen();
    offHostUi();
    hostUi?.setOpener(null);
    offTheme();
    cancelSuggestion();
    observer.disconnect();
    offGeometry();
    offViewport();
    document.removeEventListener("pointerdown", onOutsidePointerDown, true);
    document.removeEventListener("pointerup", interact);
    document.removeEventListener("keydown", keydown);
    document.removeEventListener("focusin", updateKeyboardLayout);
    document.removeEventListener("focusout", updateKeyboardLayout);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    window.removeEventListener("hashchange", openDirectP2pHash);
    host.remove();
  };
}
