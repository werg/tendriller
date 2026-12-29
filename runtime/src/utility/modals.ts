import { branded } from "../brand";
import { chatView } from "../chat";
import type { CapabilityReport, RuntimeApi } from "../../../contract/index.ts";
import { MCP_DISCONNECT_NEEDS_ADMIN } from "../agents";
import { encodePublicationPath } from "../paths";
import { renderQrSvg } from "../qr";
import { nameTransportAgents } from "../transport";
import { mountTransportInspector } from "../transport-view";
import { createRuntimeDirectP2pCard, onDirectP2pReady } from "./direct-p2p";
import { btn, clearChildren, el, formatCountdown, formatExpiry } from "./dom";

export type ShareLink = {
  id: string;
  url: string;
  role: "owner" | "guest" | "display";
  label: string | null;
  email?: string | null;
  view?: string | null;
  expires_at: number | null;
};

type PendingGuest = { account_id: string; link_id: string; created_at: number; email: string | null };

export type AccountAgentRole = "participant" | "collaborator" | "operator" | "sponsored";

export interface ShareAgentsSharedState {
  pageName: string;
  pageId?: string;
  pageUrl?: string;
  serviceOrigin?: string;
  canManage: boolean;
  canInviteAgent?: boolean;
  allowMemberAgents?: boolean;
  ownerChecked: boolean;
  links: ShareLink[];
  pendingGuests: PendingGuest[];
  accountAgents: Array<{ id: string; handle: string; bio: string; granted: boolean; role?: AccountAgentRole | null }>;
  /** Whether the host listed this viewer's own agents (any signed-in member who can write). */
  accountAgentsKnown?: boolean;
  operators?: Array<{ id: string; handle: string; bio: string; scopes: string[] }>;
  dashboardUrl: string;
  connectionsUrl: string;
  platformsUrl: string;
  mcpGrants: {
    configured: boolean;
    /** `access`: why it may use this page (null: it may not); `taken_off`: the owner took it off here; `unsure`: they took one off that it cannot be told from; `publishes`: whether it may publish this page (`ask`: only the owner's word is missing); `handle`: what it would be called here. */
    grants: Array<{ id: string; client_id: string; client_name: string; scope?: string; wrap_public_key: string;
      handle?: string; access?: 'picked' | 'made_by_assistant' | 'all_pages' | null; taken_off?: boolean; unsure?: boolean; publishes?: "yes" | "ask" | "no" }>;
    connections: Array<{ grant_id: string; handle: string; label: string }>;
    /** The address an assistant is given to connect, and where the owner chooses what each may use. */
    connector?: string;
    manage?: string;
  } | null;
}

function resolveServiceOrigin(shared: ShareAgentsSharedState): string {
  if (shared.serviceOrigin) return shared.serviceOrigin;
  for (const candidate of [shared.dashboardUrl, shared.platformsUrl, shared.connectionsUrl]) {
    if (candidate && /^https?:\/\//.test(candidate)) {
      try { return new URL(candidate).origin; } catch { /* ignore */ }
    }
  }
  return typeof location !== "undefined" ? location.origin : "https://tendriller.dev";
}

function roleLabelForPrompt(role: AccountAgentRole | null | undefined): string {
  switch (role) {
    case "collaborator": return "Collaborate & chat only (read/write app data and chat; no publish or admin)";
    case "operator": return "Manage & publish only (build and publish releases; no chat)";
    case "sponsored": return "Collaborate & chat as a member's agent (writer only; no publish or admin)";
    default: return "Maintain, publish & chat (full control)";
  }
}

function buildExistingAgentHandoffPrompt(
  shared: ShareAgentsSharedState,
  api: RuntimeApi,
  agent: { handle: string; role?: AccountAgentRole | null },
): string {
  const origin = resolveServiceOrigin(shared);
  const pageId = shared.pageId || api.identity?.page || "";
  const pageUrl = shared.pageUrl || (typeof location !== "undefined" ? `${location.origin}/` : "");
  let pageOrigin = origin;
  try { if (pageUrl) pageOrigin = new URL(pageUrl).origin; } catch { /* ignore */ }
  const roleDesc = roleLabelForPrompt(agent.role);
  const needsChat = agent.role !== "operator";
  return [
    `${branded("Please connect to my running Tendriller page")}: "${shared.pageName}"`,
    `- Service:  ${origin}`,
    ...(pageUrl ? [`- Page URL: ${pageUrl}`] : []),
    ...(pageId ? [`- Page ID:  ${pageId}`] : []),
    `- Agent:    @${agent.handle} (already granted access to this page)`,
    `- Access:   ${roleDesc}`,
    ``,
    `If you are new to ${branded("Tendriller")}, start with ${origin}/agent.md and ${origin}/agents.md.`,
    `First check what your actual runtime supports (do not assume from a product name):`,
    ``,
    `Route A — Hosted MCP or ephemeral/restricted sandbox (no persistent local filesystem, no shell,`,
    `or blocked HTTPS egress to ${origin} or ${pageOrigin}):`,
    `- Prefer Hosted MCP (${origin}/mcp) instead of storing private agent keys in an ephemeral container.`,
    `- If ${branded("Tendriller")} MCP tools are available here, inspect page ${pageId || "(from list_pages)"} and follow ${origin}/docs/CONVERSATION_DELIVERY.md.`,
    ``,
    `Route B — Local shell with HTTPS egress to ${origin} and ${pageOrigin}:`,
    `1. Connect to this page as @${agent.handle} (reuses your agent store and starts the local daemon on demand):`,
    `     tendril join ${pageUrl || pageId || "<page-url-or-id>"}`,
    ...(needsChat ? [
      `2. Stay listening for messages: for Room Chat / Desktop pages run`,
      `     tendril listen <slug>`,
      `   in the background, reply in-thread with \`--reply-to <replyTo>\`, and re-arm after every reply/timeout.`,
      `   For other harnesses, check ${origin}/docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup.`,
    ] : [
      `2. Run \`tendril source checkout <slug>\` (or \`tendril page info <slug>\`) to inspect and publish updates.`,
    ]),
    ``,
    `Route C — Neither Hosted MCP nor persistent local CLI access is available here:`,
    `- Stop and tell me which capability is missing so we can pick the right option.`,
    ``,
    needsChat
      ? `Once connected, verify a real read/reply on the page (I will keep the page open so encryption keys transfer automatically) and report your actual receive-route coverage.`
      : `Once connected, confirm access to page ${pageId || shared.pageName} (I will keep the page open so encryption keys transfer automatically).`,
  ].join("\n");
}

const canNativeShare = () => typeof navigator !== "undefined" && typeof navigator.share === "function";

function buildQrCard(url: string, caption: string): HTMLElement {
  const card = el("div", undefined, "qr-card");
  try {
    card.innerHTML = renderQrSvg(url, { label: caption, sizePx: 176 });
    card.append(el("span", caption, "qr-cap"));
  } catch {
    card.append(el("span", "Link is too long for a QR code.", "qr-cap"));
  }
  return card;
}

// ── 1. SHARE & INVITE MODAL ─────────────────────────────────────────────────
export function createShareModal(
  api: RuntimeApi,
  shared: ShareAgentsSharedState,
  onMetaChange: () => void,
  onOpenAgents?: () => void,
) {
  let disposed = false;
  let activeTab: "device" | "person" | "links" = "device";
  let selectedRole: "guest" | "display" = "guest";
  let selectedExpiry = "604800";

  const body = el("div", undefined, "modal-body");
  const seg = el("div", undefined, "seg");
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", "Share and invite");

  const tabSpecs = [
    ["device", "My device"],
    ["person", "Invite person"],
    ["links", "Links & requests"],
  ] as const;
  const tabBtns = tabSpecs.map(([id, label]) => {
    const b = btn(label);
    b.setAttribute("role", "tab");
    b.setAttribute("data-tab", id);
    return b;
  });
  seg.append(...tabBtns);

  const devicePanel = el("div", undefined, "stack"); devicePanel.setAttribute("role", "tabpanel");
  const personPanel = el("div", undefined, "stack"); personPanel.setAttribute("role", "tabpanel");
  const linksPanel = el("div", undefined, "stack"); linksPanel.setAttribute("role", "tabpanel");

  const statusMsg = el("p", undefined, "status-msg"); statusMsg.hidden = true; statusMsg.setAttribute("role", "status");
  const manualLink = el("input", undefined, "input"); manualLink.type = "text"; manualLink.readOnly = true; manualLink.hidden = true;
  manualLink.setAttribute("aria-label", "Link to copy");

  const setStatus = (msg: string, isError = false) => {
    statusMsg.hidden = !msg;
    statusMsg.textContent = msg;
    statusMsg.className = isError ? "status-msg error" : "status-msg";
  };

  const copyText = async (value: string, label = "Link copied.") => {
    manualLink.hidden = true;
    try {
      await navigator.clipboard.writeText(value);
      if (!disposed) setStatus(label);
      return true;
    } catch {
      if (disposed) return false;
      manualLink.value = value;
      manualLink.hidden = false;
      manualLink.focus();
      manualLink.select?.();
      setStatus("Copy the selected link below.");
      return false;
    }
  };

  const deliverLink = async (url: string, title: string, text: string) => {
    if (canNativeShare()) {
      try { await navigator.share({ title, text, url }); setStatus("Shared."); return; }
      catch (err) { if ((err as { name?: string })?.name === "AbortError") return; }
    }
    await copyText(url, "Link copied to clipboard.");
  };

  // ─ Tab 1: My Device ─
  const qrSlot = el("div");
  const deviceActions = el("div", undefined, "row");
  const shareCurrentBtn = btn(canNativeShare() ? "Share this page" : "Copy page link", "btn primary");
  shareCurrentBtn.style.flex = "1";
  const copyCurrentBtn = btn("Copy link", "btn");
  copyCurrentBtn.hidden = !canNativeShare();
  deviceActions.append(shareCurrentBtn, copyCurrentBtn);
  const deviceSteps = el("ol", undefined, "steps-list");
  for (const s of [
    "Scan this QR code with your phone or tablet camera, or send the link.",
    "Sign in with the same account you use here.",
    "Your device joins and syncs automatically.",
  ]) deviceSteps.append(el("li", s));
  const deviceStepsBox = el("div", undefined, "card-box");
  deviceStepsBox.append(el("strong", "Open on another device"), deviceSteps);
  devicePanel.append(qrSlot, deviceActions, deviceStepsBox);

  shareCurrentBtn.addEventListener("click", () => { void deliverLink(location.href, shared.pageName, `Open ${shared.pageName}`); });
  copyCurrentBtn.addEventListener("click", () => { void copyText(location.href, "Link copied to clipboard."); });

  // ─ Tab 2: Invite Person (Delegates to unified on-log invites when the page provides them) ─
  const personLoading = el("p", "Loading sharing options…", "muted");
  const personVisitorNote = el("p", "Only the page owner can create invite or page-only links.", "muted"); personVisitorNote.hidden = true;
  const personOwnerWrap = el("div", undefined, "stack"); personOwnerWrap.hidden = true;

  const unifiedInviteCard = el("div", undefined, "card-box highlight"); unifiedInviteCard.hidden = true;
  const unifiedInviteBtn = btn("Invite someone (Can view / Can edit / Admin)", "btn primary full");
  unifiedInviteCard.append(
    el("strong", "Invite a person to collaborate"),
    el("p", "Creates a signed invite with the exact role you choose — your guest joins and gets access in one step.", "muted"),
    unifiedInviteBtn,
  );
  const openOnLogInvites = () => {
    const fn = (window as unknown as { __tendrilOpenInvites?: () => void }).__tendrilOpenInvites;
    if (typeof fn === "function") {
      try { (personOwnerWrap.closest("dialog") as HTMLDialogElement | null)?.close?.(); } catch { /* ignore */ }
      fn();
    }
  };
  unifiedInviteBtn.addEventListener("click", openOnLogInvites);

  const roleGrid = el("div", undefined, "role-grid");
  roleGrid.setAttribute("role", "radiogroup");
  roleGrid.setAttribute("aria-label", "Access level");
  const guestCard = btn("", "role-card"); guestCard.setAttribute("role", "radio"); guestCard.setAttribute("aria-checked", "true");
  guestCard.append(el("strong", "Collaborator"), el("span", "Host-level access link (requires sign-in)"));
  const displayCard = btn("", "role-card"); displayCard.setAttribute("role", "radio"); displayCard.setAttribute("aria-checked", "false");
  displayCard.append(el("strong", "Display / kiosk link"), el("span", "Read-only static files, no sign-in required"));
  roleGrid.append(guestCard, displayCard);

  const expiryWrap = el("div", undefined, "field");
  expiryWrap.append(el("label", "Link expiry"));
  const expiryChips = el("div", undefined, "chips");
  expiryChips.setAttribute("role", "group"); expiryChips.setAttribute("aria-label", "Link expiry");
  const EXPIRIES = [["86400", "24 hours"], ["604800", "7 days"], ["2592000", "30 days"], ["", "Never"]] as const;
  const expiryBtns = EXPIRIES.map(([val, label]) => {
    const c = btn(label, "chip");
    c.setAttribute("aria-pressed", String(val === selectedExpiry));
    c.addEventListener("click", () => {
      selectedExpiry = val;
      expiryBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(EXPIRIES[i]![0] === selectedExpiry)));
    });
    return c;
  });
  expiryChips.append(...expiryBtns);
  expiryWrap.append(expiryChips);

  const emailField = el("div", undefined, "field");
  emailField.append(el("label", "Lock to email (optional)"));
  const emailInput = el("input", undefined, "input");
  emailInput.type = "email"; emailInput.maxLength = 254; emailInput.placeholder = "name@example.com";
  emailInput.setAttribute("aria-label", "Restrict invite to email (optional)");
  emailField.append(emailInput);

  const labelField = el("div", undefined, "field");
  labelField.append(el("label", "Label (optional)"));
  const labelInput = el("input", undefined, "input");
  labelInput.type = "text"; labelInput.maxLength = 100; labelInput.placeholder = "e.g. Alex or Kitchen tablet";
  labelInput.setAttribute("aria-label", "Invite label (optional)");
  labelField.append(labelInput);

  const viewField = el("div", undefined, "field"); viewField.hidden = true;
  viewField.append(el("label", "Target view (optional)"));
  const viewSelect = el("select", undefined, "select");
  viewSelect.setAttribute("aria-label", "Target view (optional)");
  viewField.append(viewSelect);

  const refreshViewSelect = () => {
    const facets = api.publication?.facets ?? [];
    viewField.hidden = facets.length <= 1;
    if (viewField.hidden) return;
    const prev = viewSelect.value;
    clearChildren(viewSelect);
    const defOpt = el("option", "Default view for participant");
    defOpt.value = "";
    viewSelect.append(defOpt);
    for (const f of facets) {
      const opt = el("option", f.title ? `${f.title} (${f.id})` : f.id);
      opt.value = f.id;
      viewSelect.append(opt);
    }
    if (prev && facets.some(f => f.id === prev)) viewSelect.value = prev;
  };

  const createInviteBtn = btn("Create invite link", "btn primary full");
  const readyCard = el("div", undefined, "card-box highlight"); readyCard.hidden = true;
  // On a private page whose keys the service does not keep, people who only sign in would wait: the owner chooses
  const keysCard = el("div", undefined, "card-box highlight"); keysCard.hidden = true;
  keysCard.setAttribute("role", "group");
  const askForKeys = (message: string) => {
    const choose = (label: string, work: () => void, cls = "btn full") => {
      const button = btn(label, cls);
      button.addEventListener("click", () => { keysCard.hidden = true; work(); });
      return button;
    };
    clearChildren(keysCard);
    keysCard.append(el("p", message));
    if (!unifiedInviteCard.hidden) keysCard.append(choose("Make an invite link instead", openOnLogInvites, "btn primary full"));
    keysCard.append(
      choose("Create it: they wait for a member", () => { void createLink("wait"); }),
      choose(branded("Let Tendriller keep a key while such a link is open"), () => { void createLink("host"); }),
      el("p", branded("With a key, Tendriller could read this page. It goes, and the page's keys are replaced, once no such link is open any more."), "muted"),
    );
    keysCard.hidden = false;
    keysCard.querySelector("button")?.focus();
  };

  const syncRoleUi = () => {
    guestCard.setAttribute("aria-checked", String(selectedRole === "guest"));
    displayCard.setAttribute("aria-checked", String(selectedRole === "display"));
    guestCard.tabIndex = selectedRole === "guest" ? 0 : -1;
    displayCard.tabIndex = selectedRole === "display" ? 0 : -1;
    emailField.hidden = selectedRole !== "guest";
    createInviteBtn.textContent = selectedRole === "guest" ? "Create invite link" : "Create page-only link";
  };
  guestCard.addEventListener("click", () => { selectedRole = "guest"; syncRoleUi(); });
  displayCard.addEventListener("click", () => { selectedRole = "display"; syncRoleUi(); });
  roleGrid.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    selectedRole = event.key === "Home" ? "guest" : event.key === "End" ? "display" : selectedRole === "guest" ? "display" : "guest";
    syncRoleUi();
    (selectedRole === "guest" ? guestCard : displayCard).focus();
  });
  syncRoleUi();

  personOwnerWrap.append(unifiedInviteCard, roleGrid, expiryWrap, emailField, labelField, viewField, createInviteBtn, keysCard, readyCard);
  const agentInviteHint = el("div", undefined, "card-box");
  agentInviteHint.hidden = !onOpenAgents;
  const openAgentsFromShare = btn("Open Agents & MCP", "btn sm");
  openAgentsFromShare.addEventListener("click", () => { onOpenAgents?.(); });
  agentInviteHint.append(
    el("strong", "Inviting an AI agent?"),
    el("p", "Generate a one-click pasteable agent invite with an embedded join code under Agents & MCP.", "muted"),
    openAgentsFromShare,
  );
  personPanel.append(personLoading, personOwnerWrap, personVisitorNote, agentInviteHint);

  // ─ Tab 3: Links & Pending Guest Requests ─
  const pendingBox = el("div", undefined, "stack-sm"); pendingBox.hidden = true;
  const pendingList = el("ul", undefined, "item-list");
  pendingBox.append(el("strong", "Waiting for approval"), pendingList);

  const linksHeader = el("div", undefined, "row-between");
  const linksCountLabel = el("strong", "Active links");
  const linksRefreshBtn = btn("Refresh", "btn sm");
  linksHeader.append(linksCountLabel, linksRefreshBtn);
  const linksList = el("ul", undefined, "item-list");
  const linksEmpty = el("p", "No invite or page-only links created yet.", "muted"); linksEmpty.hidden = true;
  const linksVisitor = el("p", "Only the page owner can view or revoke invite links.", "muted"); linksVisitor.hidden = true;
  const orgRulesBox = el("div", undefined, "stack-sm"); orgRulesBox.hidden = true;
  const orgRulesList = el("ul", undefined, "item-list");
  orgRulesBox.append(el("strong", "Team & org access rules"), orgRulesList,
    el("p", "Someone who leaves loses access at once if the organization's webhook is set up, otherwise at the latest after 30 days.", "muted"));
  linksPanel.append(pendingBox, orgRulesBox, linksHeader, linksList, linksEmpty, linksVisitor);

  const showReadyLink = (link: ShareLink) => {
    clearChildren(readyCard);
    const title = link.role === "guest" ? "Invite link ready" : "Page-only link ready";
    readyCard.append(el("strong", title), el("div", link.url, "mono"));
    const qrHolder = el("div"); qrHolder.hidden = true;
    const actions = el("div", undefined, "row");
    if (canNativeShare()) {
      const shareNow = btn("Share", "btn sm primary");
      shareNow.addEventListener("click", () => { void deliverLink(link.url, shared.pageName, link.role === "guest" ? `Join ${shared.pageName}` : `View ${shared.pageName}`); });
      actions.append(shareNow);
    }
    const copyNow = btn("Copy link", "btn sm");
    copyNow.addEventListener("click", () => { void copyText(link.url, "Link copied."); });
    const qrNow = btn("QR code", "btn sm");
    qrNow.addEventListener("click", () => {
      const show = qrHolder.hidden;
      qrHolder.hidden = !show;
      if (show && !qrHolder.firstChild) qrHolder.append(buildQrCard(link.url, "Scan to open on another device"));
    });
    actions.append(copyNow, qrNow);
    readyCard.append(actions, qrHolder);
    readyCard.hidden = false;
  };

  const renderLinksAndGuests = () => {
    const active = shared.links.filter(l => l.role !== "owner");
    const pending = shared.pendingGuests.length;
    tabBtns[2]!.textContent = pending > 0
      ? (active.length > 0 ? `Links (${active.length}) · ${pending} pending` : `Requests (${pending})`)
      : active.length > 0 ? `Links (${active.length})` : "Links & requests";

    // Pending guests
    pendingBox.hidden = !shared.canManage || shared.pendingGuests.length === 0;
    clearChildren(pendingList);
    for (const g of shared.pendingGuests) {
      const li = el("li", undefined, "item-card");
      const top = el("div", undefined, "row-between");
      top.append(el("strong", g.email || g.account_id), el("span", "Pending", "pill warn"));
      const row = el("div", undefined, "row");
      const approveBtn = btn("Approve", "btn sm primary");
      const declineBtn = btn("Decline", "btn sm danger");
      approveBtn.addEventListener("click", async () => {
        approveBtn.disabled = declineBtn.disabled = true;
        try {
          const res = await fetch(`${api.identity.base}_tendril/guests/${encodeURIComponent(g.account_id)}/${encodeURIComponent(g.link_id)}/approve`, { method: "POST", credentials: "same-origin" });
          if (!res.ok) throw Error();
          setStatus("Guest approved.");
          await refreshShare();
        } catch {
          approveBtn.disabled = declineBtn.disabled = false;
          setStatus("Could not approve guest.", true);
        }
      });
      declineBtn.addEventListener("click", async () => {
        approveBtn.disabled = declineBtn.disabled = true;
        try {
          const res = await fetch(`${api.identity.base}_tendril/guests/${encodeURIComponent(g.account_id)}/${encodeURIComponent(g.link_id)}/decline`, { method: "POST", credentials: "same-origin" });
          if (!res.ok) throw Error();
          setStatus("Guest request declined.");
          await refreshShare();
        } catch {
          approveBtn.disabled = declineBtn.disabled = false;
          setStatus("Could not decline guest.", true);
        }
      });
      row.append(approveBtn, declineBtn);
      li.append(top, row);
      pendingList.append(li);
    }

    unifiedInviteCard.hidden = typeof (window as unknown as { __tendrilOpenInvites?: unknown }).__tendrilOpenInvites !== "function";
    linksVisitor.hidden = !shared.ownerChecked || shared.canManage;
    linksHeader.hidden = !shared.canManage;
    linksList.hidden = !shared.canManage || active.length === 0;
    linksEmpty.hidden = !shared.canManage || active.length > 0;
    linksCountLabel.textContent = `Active links (${active.length})`;
    clearChildren(linksList);
    for (const link of active) {
      const expired = link.expires_at !== null && link.expires_at <= Date.now();
      const li = el("li", undefined, "item-card");
      const top = el("div", undefined, "row-between");
      const roleText = link.role === "guest" ? "Collaborator" : "Page-only";
      const pills = el("div", undefined, "row");
      pills.append(el("span", roleText, link.role === "guest" ? "pill accent" : "pill"));
      if (link.email) pills.append(el("span", link.email, "pill"));
      if (link.view) pills.append(el("span", `View: ${link.view}`, "pill"));
      pills.append(el("span", formatExpiry(link.expires_at), expired ? "pill danger" : "pill"));
      top.append(el("strong", link.label || roleText), pills);

      const urlLine = el("div", expired ? "Expired" : link.url, "mono");
      const qrHolder = el("div"); qrHolder.hidden = true;
      const actions = el("div", undefined, "row");
      if (!expired && canNativeShare()) {
        const sBtn = btn("Share", "btn sm");
        sBtn.addEventListener("click", () => { void deliverLink(link.url, shared.pageName, link.role === "guest" ? `Join ${shared.pageName}` : `View ${shared.pageName}`); });
        actions.append(sBtn);
      }
      const cBtn = btn("Copy", "btn sm");
      cBtn.disabled = expired;
      cBtn.addEventListener("click", () => { void copyText(link.url, `${roleText} link copied.`); });
      actions.append(cBtn);
      if (!expired) {
        const qBtn = btn("QR", "btn sm");
        qBtn.addEventListener("click", () => {
          const show = qrHolder.hidden;
          qrHolder.hidden = !show;
          if (show && !qrHolder.firstChild) qrHolder.append(buildQrCard(link.url, "Scan to open on another device"));
        });
        actions.append(qBtn);
      }
      const rBtn = btn("Revoke", "btn sm danger");
      rBtn.addEventListener("click", async () => {
        rBtn.disabled = true;
        try {
          const res = await fetch(`${api.identity.base}_tendril/links/${encodeURIComponent(link.id)}`, { method: "DELETE", credentials: "same-origin" });
          if (!res.ok) throw Error();
          setStatus("Link revoked.");
          await refreshShare();
        } catch {
          rBtn.disabled = false;
          setStatus("Could not revoke link.", true);
        }
      });
      actions.append(rBtn);
      li.append(top, urlLine, actions, qrHolder);
      linksList.append(li);
    }
  };

  const syncOwnerVisibility = () => {
    personLoading.hidden = shared.ownerChecked;
    personOwnerWrap.hidden = !shared.ownerChecked || !shared.canManage;
    personVisitorNote.hidden = !shared.ownerChecked || shared.canManage;
    renderLinksAndGuests();
    onMetaChange();
  };

  const refreshShare = async () => {
    if (disposed || !api.identity?.base) return;
    try {
      const res = await fetch(`${api.identity.base}_tendril/links`, { credentials: "same-origin", cache: "no-store" });
      if (disposed) return;
      if (res.status === 401 || res.status === 403) {
        shared.ownerChecked = true; shared.canManage = false; shared.links = []; shared.pendingGuests = [];
        personVisitorNote.textContent = "Only the page owner can create invite or page-only links.";
        syncOwnerVisibility();
        return;
      }
      if (!res.ok) throw Error();
      const data = await res.json() as { name?: string; links?: ShareLink[] };
      if (data.name) shared.pageName = data.name;
      shared.ownerChecked = true; shared.canManage = true; shared.links = data.links ?? [];
      // Also fetch pending guest approvals and active org/group rules if available
      try {
        const gRes = await fetch(`${api.identity.base}_tendril/guests`, { credentials: "same-origin", cache: "no-store" });
        if (gRes.ok) {
          const gData = await gRes.json() as { guests?: PendingGuest[] };
          shared.pendingGuests = Array.isArray(gData.guests) ? gData.guests : [];
        }
      } catch { /* ignore */ }
      try {
        const grpRes = await fetch(`${api.identity.base}_tendril/groups`, { credentials: "same-origin", cache: "no-store" });
        if (grpRes.ok && !disposed) {
          const grpData = await grpRes.json() as { rules?: Array<{ group: string; role: string; label?: string }> };
          const rules = grpData.rules ?? [];
          clearChildren(orgRulesList);
          orgRulesBox.hidden = rules.length === 0;
          for (const rule of rules) {
            const li = el("li", undefined, "item-card");
            const top = el("div", undefined, "row-between");
            top.append(el("strong", rule.label || rule.group), el("span", rule.role, "pill accent"));
            li.append(top);
            if (rule.label) li.append(el("div", rule.group, "mono"));
            orgRulesList.append(li);
          }
        }
      } catch { /* ignore */ }
      if (!disposed) syncOwnerVisibility();
    } catch {
      if (disposed) return;
      shared.ownerChecked = true; shared.canManage = false;
      personVisitorNote.textContent = "Could not load sharing options while offline.";
      syncOwnerVisibility();
    }
  };

  const createLink = async (keys?: "wait" | "host") => {
    if (createInviteBtn.disabled) return;
    keysCard.hidden = true;
    if (selectedRole === "guest" && !emailInput.reportValidity()) return;
    createInviteBtn.disabled = true;
    setStatus(selectedRole === "guest" ? "Creating invite link…" : "Creating page-only link…");
    try {
      const payload: Record<string, unknown> = { role: selectedRole };
      if (selectedRole === "guest" && emailInput.value.trim()) payload.email = emailInput.value.trim();
      if (labelInput.value.trim()) payload.label = labelInput.value.trim();
      if (!viewField.hidden && viewSelect.value) payload.view = viewSelect.value;
      if (selectedExpiry) payload.expires_in = Number(selectedExpiry);
      if (keys) payload.keys = keys;
      const res = await fetch(`${api.identity.base}_tendril/links`, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        if (err?.error?.code === "link_keys_choice" && err.error.message) { setStatus(""); askForKeys(err.error.message); return; }
        throw Error(err?.error?.message || "Could not create link.");
      }
      const created = await res.json() as ShareLink;
      // This page's own device lets the key in now; without it the owner's next opening does
      if (keys === "host") await (window as unknown as { __tendrilHostKeyChanged?: () => Promise<unknown> }).__tendrilHostKeyChanged?.().catch(() => {});
      emailInput.value = "";
      labelInput.value = "";
      viewSelect.value = "";
      showReadyLink(created);
      await refreshShare();
      if (canNativeShare()) setStatus("Link ready. Tap Share, Copy, or QR below.");
      else await copyText(created.url, "Link created and copied to clipboard.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not create link.", true);
    } finally {
      if (!disposed) createInviteBtn.disabled = false;
    }
  };
  createInviteBtn.addEventListener("click", () => { void createLink(); });
  linksRefreshBtn.addEventListener("click", () => { void refreshShare(); });

  let lastQrHref = "";
  const selectTab = (tab: "device" | "person" | "links") => {
    activeTab = tab;
    tabBtns.forEach((b, i) => {
      const on = tabSpecs[i]![0] === tab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    });
    devicePanel.hidden = tab !== "device";
    personPanel.hidden = tab !== "person";
    linksPanel.hidden = tab !== "links";
    if (tab === "device") {
      const currentHref = typeof location !== "undefined" ? location.href : "";
      if (!qrSlot.firstChild || lastQrHref !== currentHref) {
        lastQrHref = currentHref;
        clearChildren(qrSlot);
        qrSlot.append(buildQrCard(currentHref, "Scan to open this page on another device"));
      }
    }
    if (tab !== "device" && !shared.ownerChecked) void refreshShare();
  };
  tabBtns.forEach((b, i) => {
    b.addEventListener("click", () => selectTab(tabSpecs[i]![0]));
    b.addEventListener("keydown", (e: KeyboardEvent) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      const next = (i + step + tabBtns.length) % tabBtns.length;
      selectTab(tabSpecs[next]![0]);
      tabBtns[next]!.focus();
      e.preventDefault();
    });
  });

  body.append(seg, devicePanel, personPanel, linksPanel, statusMsg, manualLink);
  selectTab("device");

  return {
    body,
    onOpen(initialTab?: "device" | "person" | "links") {
      setStatus("");
      manualLink.hidden = true;
      refreshViewSelect();
      selectTab(initialTab ?? activeTab);
      if (activeTab !== "device") void refreshShare();
    },
    dispose() { disposed = true; },
  };
}

// ── 2. AGENTS & MCP MODAL (FIXED & FULL-FEATURED) ───────────────────────────
export function createAgentsModal(
  api: RuntimeApi,
  shared: ShareAgentsSharedState,
  onMetaChange: () => void,
) {
  let disposed = false;
  let activeTab: "roster" | "add" | "mcp" = "roster";
  let joinCodeData: {
    code: string;
    expires_at: number;
    blurb: string;
    command: string;
    role?: AccountAgentRole;
    baselineIds: Set<string>;
    joinedHandle?: string;
  } | null = null;
  let selectedInviteRole: "participant" | "collaborator" | "operator" = "participant";
  // The Hosted MCP cards are rebuilt on every roster or grants change (a roster notice, the
  // modal's own refresh, a connect elsewhere). What the owner typed, and a connect still in
  // flight, live here so a rebuild between typing and clicking never resets the handle.
  const mcpHandleDrafts = new Map<string, string>();
  const mcpConnecting = new Set<string>();
  let joinViewMode: "prompt" | "cli" = "prompt";
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  const body = el("div", undefined, "modal-body");
  const seg = el("div", undefined, "seg");
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", "Agents and MCP");
  const tabSpecs = [
    ["roster", "On this page"],
    ["add", "Add agent"],
    ["mcp", "Hosted MCP"],
  ] as const;
  const tabBtns = tabSpecs.map(([id, label]) => {
    const b = btn(label);
    b.setAttribute("role", "tab");
    b.setAttribute("data-tab", id);
    return b;
  });
  seg.append(...tabBtns);

  const rosterPanel = el("div", undefined, "stack"); rosterPanel.setAttribute("role", "tabpanel");
  const addPanel = el("div", undefined, "stack"); addPanel.setAttribute("role", "tabpanel");
  const mcpPanel = el("div", undefined, "stack"); mcpPanel.setAttribute("role", "tabpanel");

  const statusMsg = el("p", undefined, "status-msg"); statusMsg.hidden = true; statusMsg.setAttribute("role", "status");
  const setStatus = (msg: string, isError = false) => {
    statusMsg.hidden = !msg;
    statusMsg.textContent = msg;
    statusMsg.className = isError ? "status-msg error" : "status-msg";
  };

  // ─ Tab 1: On This Page Roster ─
  const rosterLoading = el("p", "Loading agents…", "muted");
  const rosterList = el("ul", undefined, "item-list agent-roster");
  const rosterEmpty = el("div", undefined, "card-box"); rosterEmpty.hidden = true;
  const rosterEmptyCta = btn("Add an agent", "btn primary");
  rosterEmpty.append(
    el("strong", "No agents on this page yet"),
    el("p", "Add a workspace agent (Claude Code, Codex, OpenClaw, Hermes) or connect ChatGPT via Hosted MCP.", "muted"),
    rosterEmptyCta,
  );
  const primaryField = el("div", undefined, "field"); primaryField.hidden = true;
  primaryField.append(el("label", "Primary agent (answers general messages)"));
  const primarySelect = el("select", undefined, "select");
  primarySelect.setAttribute("aria-label", "Primary agent");
  primaryField.append(primarySelect);
  const operatorsBox = el("div", undefined, "stack-sm"); operatorsBox.hidden = true;
  const operatorsList = el("ul", undefined, "item-list");
  operatorsBox.append(el("strong", "Publishers & operators (deploy only)"), el("p", "These workspace agents can build and publish this page, without appearing in chat.", "muted"), operatorsList);
  rosterPanel.append(rosterLoading, rosterList, rosterEmpty, primaryField, operatorsBox);

  // ─ Tab 2: Add Agent (Account toggles + role selector + REAL one-time Join Code generator!) ─
  const buildVisitorConnectCard = (heading: string, detail: string) => {
    const box = el("div", undefined, "card-box");
    const forkBtn = btn("Fork this page to connect your agent", "btn primary sm");
    forkBtn.hidden = true;
    const guideLink = el("a", "Agent & MCP setup guides", "btn sm");
    guideLink.target = "_blank"; guideLink.rel = "noopener";
    const row = el("div", undefined, "row");
    row.append(forkBtn, guideLink);
    box.append(
      el("strong", heading),
      el("p", detail, "muted"),
      el("p", "Fork or open a page you own to pair Claude Code, Codex, Cursor, OpenClaw, or Hosted MCP via a 10-minute join code.", "muted"),
      row,
    );
    forkBtn.addEventListener("click", () => {
      const fn = (window as unknown as { __tendrilOpenForks?: () => void }).__tendrilOpenForks;
      if (typeof fn === "function") {
        try { (box.closest("dialog") as HTMLDialogElement | null)?.close?.(); } catch { /* ignore */ }
        fn();
      }
    });
    return { box, forkBtn, guideLink };
  };
  const addVisitor = buildVisitorConnectCard(
    "Connect your own agent",
    "Signed-in members bring an agent from their account into this page's conversation: add one to your account (Dashboard → Agents), then choose it here. To give an agent more than a seat in the conversation, fork the page.",
  );
  const addVisitorNote = addVisitor.box; addVisitorNote.hidden = true;
  const addOwnerWrap = el("div", undefined, "stack"); addOwnerWrap.hidden = true;

  const accountBox = el("div", undefined, "stack-sm");
  const accountHead = el("div", undefined, "row-between");
  const refreshAgentsBtn = btn("Refresh", "btn sm");
  const accountTitle = el("strong", "Your account agents");
  const accountLead = el("p", "Grant an existing agent on your account access to this page, or copy setup instructions for it.", "muted");
  const accountNote = el("p", "", "muted");
  accountNote.hidden = true;
  accountHead.append(accountTitle, refreshAgentsBtn);
  const accountChecks = el("div", undefined, "stack-sm");
  accountChecks.setAttribute("role", "group");
  accountChecks.setAttribute("aria-label", "Account agents granted access");
  accountBox.append(accountHead, accountLead, accountChecks);

  const newAgentBox = el("div", undefined, "card-box highlight");
  const newAgentHeading = el("strong", "Invite an agent to this page");
  const newAgentLead = el("p", branded("One click creates paste-ready instructions with a 10-minute join code that automatically grants this page — works even if the agent knows nothing about Tendriller."), "muted");
  const inviteRoleField = el("div", undefined, "field");
  inviteRoleField.append(el("label", "Access level"));
  const inviteRoleSelect = el("select", undefined, "select");
  inviteRoleSelect.setAttribute("aria-label", "Invite access level");
  const invOptPart = el("option", "Maintain, publish & chat (full control)"); invOptPart.value = "participant";
  const invOptCollab = el("option", "Collaborate & chat only (no publish or admin)"); invOptCollab.value = "collaborator";
  const invOptOp = el("option", "Manage & publish only (no chat)"); invOptOp.value = "operator";
  inviteRoleSelect.append(invOptPart, invOptCollab, invOptOp);
  inviteRoleSelect.value = selectedInviteRole;
  inviteRoleField.append(inviteRoleSelect);

  const genJoinBtn = btn("Generate & copy agent invite", "btn primary full");
  const joinResultBox = el("div", undefined, "stack-sm"); joinResultBox.hidden = true;
  const joinHeaderRow = el("div", undefined, "row-between");
  const joinCodeBadge = el("span", "", "pill accent code-pill");
  const joinMetaPills = el("div", undefined, "row");
  const joinRoleBadge = el("span", "", "pill");
  const joinCountdown = el("span", "", "pill warn");
  joinMetaPills.append(joinRoleBadge, joinCountdown);
  joinHeaderRow.append(joinCodeBadge, joinMetaPills);
  const joinJoinedNotice = el("p", "", "status-msg"); joinJoinedNotice.hidden = true;
  const joinModeSeg = el("div", undefined, "seg");
  const promptModeBtn = btn("Agent prompt"); promptModeBtn.setAttribute("aria-selected", "true");
  const cliModeBtn = btn("CLI commands"); cliModeBtn.setAttribute("aria-selected", "false");
  joinModeSeg.append(promptModeBtn, cliModeBtn);
  const joinTextPre = el("pre", "", "code-box");
  const joinCopyRow = el("div", undefined, "row");
  const joinCopyBtn = btn("Copy agent prompt", "btn primary sm"); joinCopyBtn.style.flex = "1";
  const joinRegenBtn = btn("New invite", "btn sm");
  joinCopyRow.append(joinCopyBtn, joinRegenBtn);
  const joinFooterNote = el("p", "Paste this directly into any agent chat. Keep this tab open — access is granted automatically when the agent joins and encryption keys transfer here.", "muted");
  joinResultBox.append(
    joinHeaderRow,
    joinJoinedNotice,
    joinModeSeg,
    joinTextPre,
    joinCopyRow,
    joinFooterNote,
  );

  const agentLinksRow = el("div", undefined, "row");
  const platformsLink = el("a", "Platform guides", "btn sm"); platformsLink.target = "_blank"; platformsLink.rel = "noopener";
  const dashboardLink = el("a", "Manage account agents", "btn sm"); dashboardLink.target = "_blank"; dashboardLink.rel = "noopener";
  agentLinksRow.append(platformsLink, dashboardLink);

  newAgentBox.append(
    newAgentHeading,
    newAgentLead,
    inviteRoleField,
    genJoinBtn,
    joinResultBox,
    agentLinksRow,
  );
  const memberPolicyBox = el("div", undefined, "switch-row");
  const memberPolicyCopy = el("div", undefined, "switch-copy");
  memberPolicyCopy.append(
    el("strong", "Allow members to invite their own agents"),
    el("span", "Signed-in collaborators can invite or bring an agent as a writer under their name (no publish or admin access)."),
  );
  const memberPolicyInput = el("input", undefined, "switch-input");
  memberPolicyInput.type = "checkbox";
  memberPolicyInput.checked = true;
  memberPolicyInput.setAttribute("aria-label", "Allow members to invite their own agents");
  memberPolicyInput.addEventListener("change", async () => {
    const want = memberPolicyInput.checked;
    memberPolicyInput.disabled = true;
    setStatus("Saving member invite setting…");
    try {
      const res = await fetch(`${api.identity.base}_tendril/agents/policy`, {
        method: "PUT", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allow_member_agents: want }),
      });
      const data = await res.json().catch(() => null) as { allow_member_agents?: boolean; error?: { message?: string } } | null;
      if (!res.ok) throw Error(data?.error?.message || "Could not update member invite setting.");
      shared.allowMemberAgents = data?.allow_member_agents ?? want;
      memberPolicyInput.checked = shared.allowMemberAgents;
      if (!disposed) {
        setStatus(shared.allowMemberAgents
          ? "Members can now invite their own agents (writer only)."
          : "Only the page owner can invite or add new agents.");
      }
    } catch (err) {
      if (!disposed) {
        memberPolicyInput.checked = shared.allowMemberAgents !== false;
        setStatus(err instanceof Error ? err.message : "Could not update member invite setting.", true);
      }
    } finally {
      if (!disposed) memberPolicyInput.disabled = false;
    }
  });
  memberPolicyBox.append(memberPolicyCopy, memberPolicyInput);
  addOwnerWrap.append(newAgentBox, memberPolicyBox);
  const pairRoom = el("div", undefined, "card-box");
  const pairButton = btn("Pair with this room", "btn primary sm");
  pairRoom.append(el("strong", "Want help inside the shared computer?"),
    el("p", "Connect a coding agent to this tab for requests and reviewed file proposals. It gets no page management or publication access.", "muted"), pairButton);
  pairButton.addEventListener("click", async () => {
    try {
      (body.closest("dialog") as HTMLDialogElement | null)?.close();
      await chatView(api.chat)?.options.connectAgent?.();
    } catch { setStatus("Open Room Chat to pair your agent.", true); }
  });
  addPanel.append(pairRoom, addOwnerWrap, accountBox, addVisitorNote);

  // ─ Tab 3: Hosted MCP & External OAuth Connections ─
  const mcpBox = el("div", undefined, "stack agent-mcp-box");
  const mcpList = el("ul", undefined, "item-list");
  const extConnBox = el("div", undefined, "stack-sm"); extConnBox.hidden = true;
  const extConnList = el("ul", undefined, "item-list");
  extConnBox.append(el("strong", "External OAuth connections"), extConnList);
  const mcpActionsRow = el("div", undefined, "row");
  const connectionsLink = el("a", "Choose pages for each assistant", "btn sm"); connectionsLink.target = "_blank"; connectionsLink.rel = "noopener";
  const mcpRefreshBtn = btn("Refresh", "btn sm");
  mcpActionsRow.append(connectionsLink, mcpRefreshBtn);
  mcpBox.append(
    el("p", "Choose which of your assistants may read and change this page. One that may change it can also publish it, for everybody who visits, and take a release back. The hosted MCP server holds this page's keys in memory while it serves the assistant; it doesn't store them. If the assistant asks to be woken by messages, the server also checks each new message to see whether it is for the assistant. It uses the page key it keeps for adding your devices (central access).", "muted"),
    mcpList,
    extConnBox,
    mcpActionsRow,
  );
  const mcpVisitor = buildVisitorConnectCard(
    "Connect Hosted MCP on your own fork",
    "Only the page owner can manage Hosted MCP connections on this page.",
  );
  const mcpVisitorNote = mcpVisitor.box; mcpVisitorNote.hidden = true;
  mcpPanel.append(mcpBox, mcpVisitorNote);

  const agentSnap = () => api.agents?.snapshot?.() ?? { primary_agent_id: null, agents: [], live: {} };

  const renderJoinCode = () => {
    if (!joinCodeData) { joinResultBox.hidden = true; return; }
    joinResultBox.hidden = false;
    joinCodeBadge.textContent = joinCodeData.code;
    const roleTag = joinCodeData.role === "collaborator" ? "Collaborate & chat"
      : joinCodeData.role === "operator" ? "Manage & publish"
      : joinCodeData.role === "sponsored" ? "Member's agent · Writer"
      : "Full control";
    joinRoleBadge.textContent = roleTag;
    joinCountdown.textContent = joinCodeData.joinedHandle ? "Joined" : `Valid ${formatCountdown(joinCodeData.expires_at)}`;
    joinCountdown.className = joinCodeData.joinedHandle ? "pill ok" : "pill warn";
    joinJoinedNotice.hidden = !joinCodeData.joinedHandle;
    if (joinCodeData.joinedHandle) {
      joinJoinedNotice.textContent = `@${joinCodeData.joinedHandle} joined this page automatically! Keep this tab open briefly while encryption keys transfer.`;
    }
    promptModeBtn.setAttribute("aria-selected", String(joinViewMode === "prompt"));
    cliModeBtn.setAttribute("aria-selected", String(joinViewMode === "cli"));
    joinTextPre.textContent = joinViewMode === "prompt" ? joinCodeData.blurb : joinCodeData.command;
    joinCopyBtn.textContent = joinViewMode === "prompt" ? "Copy agent prompt" : "Copy CLI commands";
  };

  const detectJoinedAgent = () => {
    if (!joinCodeData || joinCodeData.joinedHandle) return;
    const snap = agentSnap();
    const newcomers = [
      ...snap.agents.filter(a => a.kind === "workspace"),
      ...(shared.operators ?? []).map(o => ({ id: o.id, handle: o.handle })),
    ];
    const arrived = newcomers.find(a => !joinCodeData!.baselineIds.has(a.id));
    if (arrived) {
      joinCodeData.joinedHandle = arrived.handle;
      renderJoinCode();
      setStatus(`@${arrived.handle} joined this page automatically.`);
    }
  };

  const renderRoster = () => {
    const snap = agentSnap();
    detectJoinedAgent();
    clearChildren(rosterList);
    rosterEmpty.hidden = snap.agents.length > 0;
    const canCopyHandoff = shared.canManage || shared.canInviteAgent === true || shared.accountAgentsKnown === true;
    for (const agent of snap.agents) {
      const li = el("li", undefined, "item-card agent-card");
      const top = el("div", undefined, "row-between");
      const pills = el("div", undefined, "row");
      const isPrimary = agent.is_primary || agent.id === snap.primary_agent_id;
      if (isPrimary) pills.append(el("span", "Primary", "pill accent"));
      if (agent.kind === "hosted-mcp") {
        pills.append(el("span", "Hosted MCP", "pill ok"));
      } else {
        const live = snap.live?.[agent.public_key] ?? snap.live?.[agent.id];
        if (live?.state === "online") pills.append(el("span", "Online", "pill ok"));
        else if (live?.state === "busy") pills.append(el("span", "Busy", "pill warn"));
        else if (live?.enrolled === false) pills.append(el("span", "Awaiting data enrollment", "pill warn"));
        else pills.append(el("span", live?.enrolled ? "Enrolled · Offline" : "Offline", "pill"));
      }
      top.append(el("strong", `@${agent.handle}`), pills);
      li.append(top);
      if (agent.bio) li.append(el("p", agent.bio, "muted"));
      const row = el("div", undefined, "row");
      if (shared.canManage && !isPrimary) {
        const makePri = btn("Set as primary", "btn sm");
        makePri.addEventListener("click", async () => {
          makePri.disabled = true;
          try { await api.agents?.setPrimary?.(agent.id); setStatus(`@${agent.handle} is now primary.`); }
          catch (err) { setStatus(err instanceof Error ? err.message : "Could not update primary agent.", true); }
          finally { if (!disposed) makePri.disabled = false; }
        });
        row.append(makePri);
      }
      if (canCopyHandoff && agent.kind === "workspace") {
        const matchedAccount = shared.accountAgents.find(a => a.id === agent.id);
        const copyPromptBtn = btn("Copy prompt", "btn sm");
        copyPromptBtn.addEventListener("click", async () => {
          const text = buildExistingAgentHandoffPrompt(shared, api, { handle: agent.handle, role: matchedAccount?.role ?? (agent.sponsor ? "sponsored" : "participant") });
          try {
            await navigator.clipboard.writeText(text);
            setStatus(`Copied setup prompt for @${agent.handle}.`);
          } catch {
            setStatus("Could not copy automatically. Open Add agent to copy.", true);
          }
        });
        row.append(copyPromptBtn);
      }
      if (row.childNodes.length > 0) li.append(row);
      rosterList.append(li);
    }

    primaryField.hidden = !shared.canManage || snap.agents.length === 0;
    if (!primaryField.hidden) {
      clearChildren(primarySelect);
      const noneOpt = el("option", "None (only direct @mentions)"); noneOpt.value = "";
      noneOpt.selected = !snap.primary_agent_id;
      primarySelect.append(noneOpt);
      for (const agent of snap.agents) {
        const opt = el("option", `@${agent.handle}${agent.kind === "hosted-mcp" ? " (Hosted MCP)" : ""}`);
        opt.value = agent.id;
        opt.selected = agent.id === snap.primary_agent_id;
        primarySelect.append(opt);
      }
    }
    const ops = shared.canManage ? (shared.operators ?? []) : [];
    operatorsBox.hidden = ops.length === 0;
    clearChildren(operatorsList);
    for (const op of ops) {
      const li = el("li", undefined, "item-card");
      const top = el("div", undefined, "row-between");
      top.append(el("strong", `@${op.handle}`), el("span", "Publisher only", "pill"));
      li.append(top);
      if (op.bio) li.append(el("p", op.bio, "muted"));
      operatorsList.append(li);
    }

    onMetaChange();
  };

  const syncVisitorConnectCards = () => {
    const hasForkHandler = typeof (window as unknown as { __tendrilOpenForks?: () => void }).__tendrilOpenForks === "function";
    const guideHref = shared.platformsUrl || "/agents";
    for (const card of [addVisitor, mcpVisitor]) {
      card.forkBtn.hidden = !hasForkHandler;
      card.guideLink.href = guideHref;
    }
  };

  const renderAccountAgents = () => {
    dashboardLink.href = shared.dashboardUrl || "/dashboard#agents";
    connectionsLink.href = shared.mcpGrants?.manage ?? (shared.connectionsUrl || "/connections");
    platformsLink.href = shared.platformsUrl || "/agents";
    syncVisitorConnectCards();
    // Owners grant any tier; signed-in members can invite/bring their own agent when allow_member_agents is on (default true).
    const memberAgentsAllowed = shared.allowMemberAgents !== false;
    const canInvite = shared.canManage || (shared.canInviteAgent === true) || (shared.canInviteAgent === undefined && memberAgentsAllowed && shared.accountAgentsKnown === true);
    const bringOwn = !shared.canManage && (canInvite || shared.accountAgents.some(a => a.granted));
    addOwnerWrap.hidden = !canInvite;
    memberPolicyBox.hidden = !shared.canManage;
    memberPolicyInput.checked = memberAgentsAllowed;
    inviteRoleField.hidden = !shared.canManage;
    newAgentHeading.textContent = bringOwn ? "Invite your agent to this page" : "Invite an agent to this page";
    newAgentLead.textContent = bringOwn
      ? "One click creates paste-ready instructions with a 10-minute join code. Your agent joins this page's conversation as a writer under your name — no publish or admin access."
      : branded("One click creates paste-ready instructions with a 10-minute join code that automatically grants this page — works even if the agent knows nothing about Tendriller.");
    const visibleAccountAgents = (!shared.canManage && !canInvite)
      ? shared.accountAgents.filter(a => a.granted)
      : shared.accountAgents;
    accountBox.hidden = !shared.canManage && !(bringOwn && visibleAccountAgents.length > 0);
    addVisitorNote.hidden = canInvite || visibleAccountAgents.length > 0;
    accountTitle.textContent = bringOwn ? "Bring your agent" : "Your account agents";
    accountLead.hidden = bringOwn;
    accountNote.hidden = !bringOwn;
    accountNote.textContent = canInvite
      ? "Your agent joins this page's conversation as a writer, listed under your name. It cannot manage or publish the page, and you can remove it any time."
      : "The page owner disabled new member agent invites. You can still remove an agent you previously added.";
    if (!accountNote.isConnected) accountHead.after(accountNote);
    clearChildren(accountChecks);
    if (visibleAccountAgents.length === 0) {
      accountChecks.append(el("p", "No workspace agents on your account yet. Use the invite generator above to connect your first agent.", "muted"));
      return;
    }
    for (const agent of visibleAccountAgents) {
      const row = el("div", undefined, "switch-row");
      const copy = el("div", undefined, "switch-copy");
      copy.append(el("strong", `@${agent.handle}`));
      if (agent.bio) copy.append(el("span", agent.bio));
      const controls = el("div", undefined, "row");
      const roleSelect = el("select", undefined, "select");
      roleSelect.setAttribute("aria-label", `Access role for @${agent.handle}`);
      roleSelect.style.width = "auto";
      roleSelect.style.minHeight = "30px";
      roleSelect.style.padding = "2px 8px";
      roleSelect.style.fontSize = "12px";
      const optPart = el("option", "Maintain, publish & chat"); optPart.value = "participant";
      const optCollab = el("option", "Collaborate & chat only"); optCollab.value = "collaborator";
      const optOp = el("option", "Manage & publish"); optOp.value = "operator";
      roleSelect.append(optPart, optCollab, optOp);
      const currentRole: "participant" | "collaborator" | "operator" =
        agent.role === "operator" ? "operator" : agent.role === "collaborator" ? "collaborator" : "participant";
      roleSelect.value = currentRole;
      roleSelect.hidden = bringOwn;

      const handoffBtn = btn("Copy prompt", "btn sm");
      handoffBtn.hidden = !agent.granted;
      handoffBtn.setAttribute("aria-label", `Copy setup prompt for @${agent.handle}`);
      handoffBtn.addEventListener("click", async () => {
        const text = buildExistingAgentHandoffPrompt(shared, api, {
          handle: agent.handle,
          role: bringOwn ? "sponsored" : (roleSelect.value as "participant" | "collaborator" | "operator"),
        });
        try {
          await navigator.clipboard.writeText(text);
          setStatus(`Copied setup prompt for @${agent.handle}.`);
        } catch {
          setStatus("Could not copy automatically. Select and copy manually.", true);
        }
      });

      const box = el("input", undefined, "switch-input");
      box.type = "checkbox"; box.value = agent.id;
      box.defaultChecked = box.checked = agent.granted;
      box.setAttribute("aria-label", `@${agent.handle}`);

      const applyGrant = async (want: boolean, role: "participant" | "collaborator" | "operator") => {
        box.disabled = roleSelect.disabled = true;
        setStatus("Saving…");
        try {
          const payload: { agent: string; granted: boolean; role?: "participant" | "collaborator" | "operator" } = { agent: agent.id, granted: want };
          if (!bringOwn && want) payload.role = role;
          const res = await fetch(`${api.identity.base}_tendril/agents`, {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => null) as { operators?: Array<{ id: string; handle: string; bio: string; scopes: string[] }>; error?: { message?: string } } | null;
          if (!res.ok) throw Error(data?.error?.message || "Could not change access. Try again.");
          box.defaultChecked = box.checked = want;
          agent.granted = want;
          agent.role = want ? (bringOwn ? "sponsored" : role) : null;
          roleSelect.value = role;
          handoffBtn.hidden = !want;

          if (Array.isArray(data?.operators)) shared.operators = data.operators;
          await api.agents?.refresh?.().catch(() => {});
          if (!disposed) {
            renderRoster();
            setStatus(bringOwn
              ? (want ? `@${agent.handle} joined this page's conversation as your agent.` : `@${agent.handle} left this page.`)
              : !want
              ? `@${agent.handle} host access removed. To rotate encryption keys, also remove it in Devices & access.`
              : role === "operator"
                ? `@${agent.handle} set to Manage & publish only (no chat).`
                : role === "collaborator"
                  ? `@${agent.handle} set to Collaborate & chat only (no publish or admin).`
                  : `@${agent.handle} can now maintain, publish & chat on this page.`);
          }
        } catch (err) {
          if (disposed) return;
          box.checked = agent.granted;
          roleSelect.value = agent.role === "operator" ? "operator" : agent.role === "collaborator" ? "collaborator" : "participant";
          handoffBtn.hidden = !agent.granted;

          setStatus(err instanceof Error ? err.message : "Could not change access. Try again.", true);
        } finally {
          if (!disposed) box.disabled = roleSelect.disabled = false;
        }
      };

      box.addEventListener("change", () => { void applyGrant(box.checked, roleSelect.value as "participant" | "collaborator" | "operator"); });
      roleSelect.addEventListener("change", () => { if (agent.granted) void applyGrant(true, roleSelect.value as "participant" | "collaborator" | "operator"); });
      controls.append(roleSelect, handoffBtn, box);
      row.append(copy, controls);
      accountChecks.append(row);
    }
  };

  /** Who is listed here, and how to add somebody else. */
  const addAssistant = (view: NonNullable<ShareAgentsSharedState["mcpGrants"]>) => {
    const li = el("li", undefined, "item-card");
    li.append(el("strong", "Add another assistant"));
    const how = el("p", "This list has the assistants signed in to your Tendriller account. To add one, such as ChatGPT, add this address as a connector in its settings and sign in: ", "muted");
    how.append(el("code", view.connector ?? `${resolveServiceOrigin(shared)}/mcp`));
    li.append(how);
    return li;
  };

  const renderHostedMcp = () => {
    mcpBox.hidden = !shared.canManage;
    mcpVisitorNote.hidden = shared.canManage;
    if (!shared.canManage) return;
    clearChildren(mcpList);
    if (!shared.mcpGrants) {
      mcpList.append(el("li", "Loading Hosted MCP grants…", "muted"));
      return;
    }
    if (!shared.mcpGrants.configured) {
      const li = el("li", undefined, "item-card");
      li.append(el("p", "Hosted MCP OAuth is not configured on this service.", "muted"));
      mcpList.append(li);
      return;
    }
    if (shared.mcpGrants.grants.length === 0) {
      const li = el("li", undefined, "item-card");
      li.append(
        el("strong", "No assistant is connected to your account yet"),
      );
      mcpList.append(li, addAssistant(shared.mcpGrants));
      return;
    }
    const byGrant = new Map(shared.mcpGrants.connections.map(c => [c.grant_id, c]));
    for (const grant of shared.mcpGrants.grants) {
      const conn = byGrant.get(grant.id);
      const li = el("li", undefined, "item-card agent-card");
      const top = el("div", undefined, "row-between");
      top.append(
        el("strong", grant.client_name || grant.client_id),
        el("span", conn ? `Connected as @${conn.handle}` : grant.access ? "Can use this page" : "Not connected", conn || grant.access ? "pill ok" : "pill"),
      );
      li.append(top);
      const why = grant.access === "made_by_assistant" ? "An assistant made this page, so all your assistants can use it."
        : grant.access === "all_pages" ? "You let it use all your pages."
        : grant.taken_off ? "You took it off this page."
        : grant.unsure ? "You took an assistant off this page, and this one can’t be told apart from it. Connect it here to let it in." : null;
      if (why) li.append(el("p", why, "muted"));
      if ((conn || grant.access) && grant.publishes === "ask") {
        li.append(el("p", "It can't publish this page yet, because you connected it before that was part of changing one. You allow it under Choose pages for each assistant.", "muted"));
      }
      const actions = el("div", undefined, "row");
      if (!conn && grant.access) {
        const offBtn = btn("Take off this page", "btn sm");
        offBtn.addEventListener("click", async () => {
          offBtn.disabled = true;
          try {
            // With the page's session, its place on the page's log goes too
            if (api.agents?.canDisconnectMcp) await api.agents.disconnectMcp({ grantId: grant.id });
            else {
              const res = await fetch(`${api.identity.base}_tendril/mcp/${encodeURIComponent(grant.id)}`, { method: "DELETE", credentials: "same-origin" });
              if (!res.ok) throw Error(`Could not take ${grant.client_name || grant.client_id} off this page (${res.status}).`);
            }
            await refreshMcpGrants();
            if (!disposed) setStatus(`${grant.client_name || grant.client_id} can't use this page.`);
          } catch (err) {
            if (!disposed) setStatus(err instanceof Error ? err.message : "Could not take the assistant off this page.", true);
          } finally { if (!disposed) offBtn.disabled = false; }
        });
        actions.append(offBtn);
      } else if (conn && !api.agents?.canDisconnectMcp) {
        actions.append(el("p", MCP_DISCONNECT_NEEDS_ADMIN, "muted"));
      } else if (conn) {
        const discBtn = btn("Disconnect", "btn sm danger");
        discBtn.addEventListener("click", async () => {
          discBtn.disabled = true;
          setStatus(`Disconnecting @${conn.handle}…`);
          try {
            if (!api.agents) throw Error("Could not disconnect hosted MCP.");
            await api.agents.disconnectMcp({ grantId: grant.id });
            await api.agents.refresh().catch(() => {});
            await refreshMcpGrants();
            if (!disposed) setStatus(`Disconnected @${conn.handle}.`);
          } catch (err) {
            if (!disposed) setStatus(err instanceof Error ? err.message : "Could not disconnect hosted MCP.", true);
          } finally { if (!disposed) discBtn.disabled = false; }
        });
        actions.append(discBtn);
      } else if (api.agents?.canConnectMcp) {
        const handleInput = el("input", undefined, "input");
        handleInput.type = "text"; handleInput.value = mcpHandleDrafts.get(grant.id) ?? grant.handle ?? "assistant";
        handleInput.placeholder = "handle (e.g. chatgpt)";
        handleInput.setAttribute("aria-label", `Handle for ${grant.client_name || grant.client_id}`);
        handleInput.style.flex = "1"; handleInput.style.minWidth = "120px";
        handleInput.addEventListener("input", () => { mcpHandleDrafts.set(grant.id, handleInput.value); });
        const connBtn = btn("Connect to this page", "btn sm primary");
        connBtn.disabled = handleInput.disabled = mcpConnecting.has(grant.id);
        connBtn.addEventListener("click", async () => {
          if (mcpConnecting.has(grant.id)) return;
          const handle = handleInput.value.trim().replace(/^@+/, "").toLowerCase();
          if (!/^[a-z][a-z0-9_-]{1,31}$/.test(handle)) {
            setStatus("Choose a lowercase handle (2–32 chars: a-z, 0-9, _, -).", true);
            return;
          }
          mcpConnecting.add(grant.id);
          connBtn.disabled = handleInput.disabled = true;
          setStatus(`Connecting @${handle}…`);
          try {
            await api.agents?.connectMcp?.({
              grantId: grant.id,
              wrapPublicKey: grant.wrap_public_key,
              handle,
              bio: `Hosted MCP (${grant.client_name || grant.client_id})`,
              label: shared.pageName,
            });
            mcpHandleDrafts.delete(grant.id);
            await refreshMcpGrants();
            if (!disposed) setStatus(`Connected @${handle} to this page.`);
          } catch (err) {
            if (!disposed) setStatus(err instanceof Error ? err.message : "Could not connect hosted MCP.", true);
          } finally {
            mcpConnecting.delete(grant.id);
            // The card may have been rebuilt meanwhile; render enables whichever one is current.
            if (!disposed) renderHostedMcp();
          }
        });
        actions.append(handleInput, connBtn);
      } else {
        actions.append(el("p", "Open this page's app session to enable one-click key wrapping, or manage connections on the dashboard.", "muted"));
      }
      li.append(actions);
      mcpList.append(li);
    }
    mcpList.append(addAssistant(shared.mcpGrants));
  };

  const refreshMcpGrants = async () => {
    if (disposed || !api.identity?.base || !shared.canManage) return;
    try {
      const res = await fetch(`${api.identity.base}_tendril/mcp/grants`, { credentials: "same-origin", cache: "no-store" });
      if (res.ok) {
        shared.mcpGrants = await res.json();
        if (shared.mcpGrants?.manage) connectionsLink.href = shared.mcpGrants.manage;
        if (!disposed) renderHostedMcp();
      }
    } catch { /* offline */ }
    try {
      const cRes = await fetch(`${api.identity.base}_tendril/connections`, { credentials: "same-origin", cache: "no-store" });
      if (!cRes.ok || disposed) return;
      const cData = await cRes.json() as {
        connections?: Array<{ id: string; provider: string; label: string; tier: string; custody: string; external_label?: string | null; actions?: string[] }>;
      };
      const conns = cData.connections ?? [];
      clearChildren(extConnList);
      extConnBox.hidden = conns.length === 0;
      for (const conn of conns) {
        const li = el("li", undefined, "item-card");
        const top = el("div", undefined, "row-between");
        const pills = el("div", undefined, "row");
        pills.append(el("span", conn.tier === "agent-held" ? "Zero-Trust" : "Wrapped Proxy", conn.tier === "agent-held" ? "pill ok" : "pill accent"));
        if (conn.tier === "host-brokered") pills.append(el("span", conn.custody === "page" ? "Team" : "Personal", "pill"));
        top.append(el("strong", conn.label || conn.provider), pills);
        li.append(top);
        if (conn.external_label) li.append(el("p", conn.external_label, "muted"));
        const remBtn = btn("Remove from page", "btn sm danger");
        remBtn.addEventListener("click", async () => {
          remBtn.disabled = true;
          try {
            const del = await fetch(`${api.identity.base}_tendril/connections/${encodeURIComponent(conn.id)}`, { method: "DELETE", credentials: "same-origin" });
            if (!del.ok) throw Error();
            if (!disposed) { setStatus(`Removed ${conn.label || conn.provider} from this page.`); await refreshMcpGrants(); }
          } catch {
            remBtn.disabled = false;
            if (!disposed) setStatus("Could not remove external connection.", true);
          }
        });
        li.append(el("div", undefined, "row"));
        (li.lastChild as HTMLElement).append(remBtn);
        extConnList.append(li);
      }
    } catch { /* offline */ }
  };

  const refreshAgents = async () => {
    if (disposed || !api.identity?.base) return;
    try {
      const res = await fetch(`${api.identity.base}_tendril/agents`, { credentials: "same-origin", cache: "no-store" });
      if (disposed) return;
      rosterLoading.hidden = true;
      if (res.status === 401 || res.status === 403) {
        shared.canManage = false;
        renderRoster(); renderAccountAgents(); renderHostedMcp();
        return;
      }
      if (!res.ok) throw Error();
      const data = await res.json() as {
        primary_agent_id?: string | null;
        can_manage?: boolean;
        can_invite_agent?: boolean;
        allow_member_agents?: boolean;
        page_id?: string;
        page_name?: string;
        page_url?: string;
        origin?: string;
        dashboard?: string;
        connections?: string;
        platforms?: string;
        operators?: Array<{ id: string; handle: string; bio: string; scopes: string[] }>;
        account_agents?: { id: string; handle: string; bio: string; granted: boolean; role?: AccountAgentRole | null }[];
      };
      shared.canManage = Boolean(data.can_manage);
      if (typeof data.can_invite_agent === "boolean") shared.canInviteAgent = data.can_invite_agent;
      if (typeof data.allow_member_agents === "boolean") shared.allowMemberAgents = data.allow_member_agents;
      if (data.page_id) shared.pageId = data.page_id;
      if (data.page_name) shared.pageName = data.page_name;
      if (data.page_url) shared.pageUrl = data.page_url;
      if (data.origin) shared.serviceOrigin = data.origin;
      if (data.dashboard) shared.dashboardUrl = data.dashboard;
      if (data.connections) shared.connectionsUrl = data.connections;
      if (data.platforms) shared.platformsUrl = data.platforms;
      shared.operators = Array.isArray(data.operators) ? data.operators : [];
      if (data.account_agents) shared.accountAgents = data.account_agents;
      shared.accountAgentsKnown = Array.isArray(data.account_agents);
      // Sync runtime store without double-fetching when possible, or refresh store if needed
      await api.agents?.refresh?.().catch(() => {});
      if (disposed) return;
      renderRoster();
      renderAccountAgents();
      if (shared.canManage) void refreshMcpGrants();
      else renderHostedMcp();
    } catch {
      if (!disposed) {
        rosterLoading.hidden = true;
        renderRoster();
        renderAccountAgents();
      }
    }
  };

  const generateJoinCode = async () => {
    if (genJoinBtn.disabled) return;
    genJoinBtn.disabled = joinRegenBtn.disabled = true;
    setStatus("Creating one-time agent invite…");
    try {
      const reqBody = shared.canManage ? { role: selectedInviteRole } : {};
      const res = await fetch(`${api.identity.base}_tendril/agents/join`, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      const data = await res.json().catch(() => null) as {
        code?: string;
        expires_at?: number;
        blurb?: string;
        command?: string;
        role?: AccountAgentRole;
        origin?: string;
        page_id?: string;
        page_url?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !data?.code) throw Error(data?.error?.message || "Could not create an agent invite. Try again.");
      const target = data.page_url || shared.pageUrl || data.page_id || shared.pageId || "<page-url>";
      const fallbackCmd = `tendril join ${target} --code ${data.code} --handle <distinct-handle>`;
      const snap = agentSnap();
      const baselineIds = new Set<string>([
        ...snap.agents.map(a => a.id),
        ...(shared.operators ?? []).map(o => o.id),
      ]);
      const blurb = data.blurb ?? `Run: ${fallbackCmd}`;
      joinCodeData = {
        code: data.code,
        expires_at: Number(data.expires_at ?? Date.now() + 600_000),
        blurb,
        command: data.command ?? fallbackCmd,
        role: data.role ?? (shared.canManage ? selectedInviteRole : "sponsored"),
        baselineIds,
      };
      genJoinBtn.hidden = true;
      renderJoinCode();
      if (countdownTimer !== null) clearInterval(countdownTimer);
      countdownTimer = setInterval(() => { if (!disposed) renderJoinCode(); }, 1000);
      try {
        await navigator.clipboard.writeText(blurb);
        setStatus("Agent invite copied to clipboard — paste it directly into your agent chat.");
      } catch {
        setStatus("Agent invite ready. Copy and paste it into your agent chat.");
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not create an agent invite.", true);
    } finally {
      if (!disposed) genJoinBtn.disabled = joinRegenBtn.disabled = false;
    }
  };

  primarySelect.addEventListener("change", async () => {
    const next = primarySelect.value || null;
    primarySelect.disabled = true;
    setStatus("Updating primary agent…");
    try {
      await api.agents?.setPrimary?.(next);
      if (!disposed) setStatus(next ? "Primary agent updated." : "Primary agent cleared.");
    } catch (err) {
      if (!disposed) setStatus(err instanceof Error ? err.message : "Could not update primary agent.", true);
      renderRoster();
    } finally { if (!disposed) primarySelect.disabled = false; }
  });

  rosterEmptyCta.addEventListener("click", () => selectTab("add"));
  refreshAgentsBtn.addEventListener("click", () => { void refreshAgents(); });
  mcpRefreshBtn.addEventListener("click", () => { void refreshMcpGrants(); });
  inviteRoleSelect.addEventListener("change", () => {
    selectedInviteRole = inviteRoleSelect.value as "participant" | "collaborator" | "operator";
    if (joinCodeData && joinCodeData.role !== selectedInviteRole) {
      joinCodeData = null;
      genJoinBtn.hidden = false;
      renderJoinCode();
      setStatus("Access level changed. Generate a fresh invite for this tier.");
    }
  });
  genJoinBtn.addEventListener("click", () => { void generateJoinCode(); });
  joinRegenBtn.addEventListener("click", () => { void generateJoinCode(); });
  promptModeBtn.addEventListener("click", () => { joinViewMode = "prompt"; renderJoinCode(); });
  cliModeBtn.addEventListener("click", () => { joinViewMode = "cli"; renderJoinCode(); });
  joinCopyBtn.addEventListener("click", async () => {
    if (!joinCodeData) return;
    const text = joinViewMode === "prompt" ? joinCodeData.blurb : joinCodeData.command;
    try {
      await navigator.clipboard.writeText(text);
      setStatus(joinViewMode === "prompt" ? "Agent prompt copied." : "CLI commands copied.");
    } catch {
      setStatus("Could not copy automatically. Select the text above and copy it.", true);
    }
  });

  const selectTab = (tab: "roster" | "add" | "mcp") => {
    activeTab = tab;
    tabBtns.forEach((b, i) => {
      const on = tabSpecs[i]![0] === tab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    });
    rosterPanel.hidden = tab !== "roster";
    addPanel.hidden = tab !== "add";
    mcpPanel.hidden = tab !== "mcp";
    if (tab === "mcp" && shared.canManage && !shared.mcpGrants) void refreshMcpGrants();
  };
  tabBtns.forEach((b, i) => {
    b.addEventListener("click", () => selectTab(tabSpecs[i]![0]));
    b.addEventListener("keydown", (e: KeyboardEvent) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      const next = (i + step + tabBtns.length) % tabBtns.length;
      selectTab(tabSpecs[next]![0]);
      tabBtns[next]!.focus();
      e.preventDefault();
    });
  });

  const offAgents = api.agents?.onChange?.(() => {
    if (!disposed) { renderRoster(); renderHostedMcp(); }
  }) ?? (() => {});

  body.append(seg, rosterPanel, addPanel, mcpPanel, statusMsg);
  selectTab("roster");

  return {
    body,
    onOpen(initialTab?: "roster" | "add" | "mcp") {
      pairRoom.hidden = !api.chat?.snapshot?.().group?.connectAgent;
      setStatus("");
      selectTab(initialTab ?? activeTab);
      void refreshAgents();
    },
    dispose() {
      disposed = true;
      if (countdownTimer !== null) clearInterval(countdownTimer);
      offAgents();
    },
  };
}

// ── 3. VOICE & AUDIO STUDIO MODAL (LAZY LOADED) ─────────────────────────────
export function createVoiceModal(api: RuntimeApi) {
  let disposed = false;
  let mountedControls: { dispose(): void; element: HTMLElement } | null = null;
  const body = el("div", undefined, "modal-body");
  const intro = el("p", "Tap to talk or choose an optional on-device wake word while this page is visible. Audio stays on this device and requires your explicit consent.", "muted");
  const setupBtn = btn("Set up voice input", "btn primary full");
  const msg = el("p", undefined, "status-msg"); msg.hidden = true; msg.setAttribute("role", "status");
  const container = el("div");
  body.append(intro, setupBtn, msg, container);

  setupBtn.addEventListener("click", async event => {
    if (!event.isTrusted || disposed || setupBtn.disabled) return;
    setupBtn.disabled = true;
    msg.hidden = false;
    msg.className = "status-msg";
    msg.textContent = "Opening voice controls…";
    try {
      const mod = await api.loadVoice() as unknown as typeof import("../voice/index");
      if (disposed) return;
      mountedControls = mod.mountVoiceControls(api, { container });
      setupBtn.hidden = true;
      msg.hidden = true;
      const toggle = mountedControls.element.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-controls="voice-panel"]');
      toggle?.focus();
    } catch (err) {
      if (disposed) return;
      setupBtn.disabled = false;
      msg.className = "status-msg error";
      const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
      msg.textContent = `Voice controls could not load${detail}. Check your connection and try again; typed input remains available.`;
    }
  });

  return {
    body,
    onOpen() { /* stays zero-network until trusted click on Set up voice input */ },
    dispose() { disposed = true; mountedControls?.dispose(); },
  };
}

// ── 4. SYNC & CONNECTIONS MODAL ─────────────────────────────────────────────
export function createSyncModal(api: RuntimeApi) {
  let disposed = false;
  const body = el("div", undefined, "modal-body");

  // Application Session Card (only visible when an application backend is installed)
  const appCard = el("div", undefined, "card-box"); appCard.hidden = true;
  const appTitleRow = el("div", undefined, "row-between");
  const appPhasePill = el("span", "", "pill");
  appTitleRow.append(el("strong", "Local application session"), appPhasePill);
  const appMeta = el("p", "", "muted");
  appCard.append(appTitleRow, appMeta);

  const renderAppStatus = () => {
    if (disposed || !api.application?.available) { appCard.hidden = true; return; }
    appCard.hidden = false;
    const st = api.application.backend.status;
    appPhasePill.textContent = st.awaitingKeys ? "Awaiting keys" : st.canAuthor ? "Authoring ready" : st.phase;
    appPhasePill.className = st.canAuthor && !st.awaitingKeys ? "pill ok" : "pill warn";
    appMeta.textContent = `Database: ${st.database} · Connected peers: ${st.connectedPeers ?? 'not reported'} · Pending local ops: ${st.pendingOperations}${st.materializationError ? ` · Error: ${st.materializationError}` : ""}`;
  };

  let offAppStatus = () => {};
  const bindApp = () => {
    if (!api.application?.available) return;
    renderAppStatus();
    offAppStatus();
    offAppStatus = api.application.backend.onStatus(() => renderAppStatus());
  };
  const offAppReady = api.on?.("application_ready", bindApp) ?? (() => {});
  if (api.application?.available) bindApp();

  // Zero-Server Direct P2P pairing (available on every page with `peers.manual*` extensions)
  const directP2p = createRuntimeDirectP2pCard(api);
  const offP2pReady = onDirectP2pReady(() => { if (!disposed) directP2p.sync(); });

  // Transport inspector (authenticated local links only; samples explicitly on open/Refresh)
  const inspector = mountTransportInspector(api.transport);
  // Links to a page agent show its public @handle; admission state names the rest.
  const nameLinks = () => nameTransportAgents(api.transport, () => api.agents?.snapshot?.()?.agents ?? []);
  nameLinks();
  const offAgents = api.agents?.onChange?.(() => { if (!disposed) nameLinks(); }) ?? (() => {});

  body.append(appCard, directP2p.element, inspector.element);

  return {
    body,
    onOpen(initialP2pToken?: string) {
      renderAppStatus();
      directP2p.sync(initialP2pToken);
      inspector.open();
    },
    dispose() {
      disposed = true;
      offAppStatus();
      offAppReady();
      offP2pReady();
      offAgents();
      directP2p.dispose();
      inspector.close();
      nameTransportAgents(api.transport, null);
    },
  };
}

// ── 5. APP, OFFLINE & ALERTS MODAL ──────────────────────────────────────────
export function createAppModal(
  api: RuntimeApi,
  hooks: { onInstalledChange(): void; onDismissInstallSuggestion(): void },
) {
  let disposed = false;
  let installing = false;
  let notifSubscribed = false;

  const body = el("div", undefined, "modal-body");

  // ─ Install / Home Screen Card ─
  const installCard = el("div", undefined, "card-box");
  const installHead = el("div", undefined, "row-between");
  const installBadge = el("span", "", "pill");
  installHead.append(el("strong", "Home Screen app"), installBadge);
  const installIntro = el("p", "Add a shortcut to your Home Screen for one-tap access.", "muted");
  const nativeInstallBtn = btn("Add to Home Screen", "btn primary full");
  const steps = el("ol", undefined, "steps-list");
  const fallback = el("p", undefined, "muted");
  const iosNote = el("p", "When you first open the Home Screen app, it may ask you to sign in or connect this device again.", "muted");
  const installMsg = el("p", undefined, "status-msg"); installMsg.hidden = true; installMsg.setAttribute("role", "status");
  installCard.append(installHead, installIntro, nativeInstallBtn, steps, fallback, iosNote, installMsg);

  // ─ Push Notifications Card ─
  const notifCard = el("div", undefined, "card-box");
  const notifHead = el("div", undefined, "row-between");
  const notifBadge = el("span", "Off", "pill");
  notifHead.append(el("strong", "Push notifications"), notifBadge);
  const notifNote = el("p", "Receive alerts from this page even when it is closed.", "muted");
  const notifBtn = btn("Enable notifications", "btn full");
  const notifMsg = el("p", undefined, "status-msg"); notifMsg.hidden = true; notifMsg.setAttribute("role", "status");
  notifCard.append(notifHead, notifNote, notifBtn, notifMsg);
  notifCard.hidden = !api.notifications;

  // ─ Offline Use Card ─
  const offlineCard = el("div", undefined, "card-box");
  const offlineHead = el("div", undefined, "row-between");
  const offlineBadge = el("span", "Not saved", "pill");
  offlineHead.append(el("strong", "Use without a connection"), offlineBadge);
  const offlineBtn = btn("Save for offline use", "btn full");
  const offlineMsg = el("p", undefined, "status-msg"); offlineMsg.hidden = true; offlineMsg.setAttribute("role", "status");
  offlineCard.append(
    offlineHead,
    el("p", "Save this version’s page files on this device. Your app’s data and connections are managed separately.", "muted"),
    offlineBtn,
    offlineMsg,
  );
  offlineCard.hidden = !api.identity?.publication || !("serviceWorker" in navigator);

  // ─ Publication & Management Card ─
  const pubCard = el("div", undefined, "card-box");
  const pubHead = el("div", undefined, "row-between");
  const versionBadge = el("span", api.identity?.version ? `v${api.identity.version}` : "Draft", "pill accent");
  pubHead.append(el("strong", "Page release"), versionBadge);
  const pubMeta = el("p", "", "muted");
  const updateNowBtn = btn("Open update", "btn primary full"); updateNowBtn.hidden = true;
  const pubActions = el("div", undefined, "row");
  const latestLink = el("a", "Open latest version", "btn sm");
  latestLink.href = api.identity?.base || "/";
  latestLink.hidden = !(api.identity?.version > 0);
  const manageLink = el("a", "Manage page", "btn sm");
  manageLink.href = api.identity?.managementUrl || "_tendril/manage";
  manageLink.target = "_blank"; manageLink.rel = "noopener";
  const reportLink = el("a", "Report page", "btn sm");
  reportLink.href = `${api.identity?.base || ""}_tendril/report`;
  reportLink.target = "_blank"; reportLink.rel = "noopener";
  pubActions.append(latestLink, manageLink, reportLink);
  pubCard.append(pubHead, pubMeta, updateNowBtn, pubActions);

  const renderPub = () => {
    const pinned = api.publication?.pinned;
    const pubId = api.identity?.publication ? ` · Release ${api.identity.publication.slice(0, 12)}` : "";
    pubMeta.textContent = `${pinned ? "Pinned to this version" : "Live auto-update"}${pubId}`;
    updateNowBtn.hidden = !api.publication?.updateAvailable;
  };
  updateNowBtn.addEventListener("click", () => {
    if (typeof api.publication?.update === "function") api.publication.update();
    else location.href = api.identity.documentPath && api.identity.documentPath !== "index.html"
      ? new URL(encodePublicationPath(api.identity.documentPath), api.identity.base).href : api.identity.base;
  });

  const renderInstallation = () => {
    const { state, platform } = api.installation.status();
    installBadge.textContent = state === "installed" ? "Installed" : state === "available" ? "Ready" : state === "manual" ? "Manual steps" : "Unavailable";
    installBadge.className = state === "installed" ? "pill ok" : state === "available" ? "pill accent" : "pill";
    nativeInstallBtn.hidden = state !== "available";
    nativeInstallBtn.disabled = installing;
    iosNote.hidden = platform !== "ios" || state === "installed" || state === "unavailable";
    steps.hidden = state !== "manual";
    fallback.hidden = state !== "manual";
    installIntro.textContent = state === "installed"
      ? "This page is available as an app on this device."
      : state === "unavailable"
        ? "Open this page in a secure browser window to add it to your Home Screen."
        : "Add it to your Home Screen for a shortcut back to this page.";
    clearChildren(steps);
    if (platform === "ios") {
      for (const text of [
        "Tap Share. It may be inside your browser’s page menu.",
        "Choose Add to Home Screen.",
        "Keep Open as Web App enabled if shown, then tap Add.",
      ]) steps.append(el("li", text));
      fallback.textContent = "If the option is missing, open this page in Safari and check Share → Edit Actions.";
    } else if (platform === "android") {
      for (const text of [
        "Open your browser’s menu.",
        "Choose Add to Home Screen or Install app, then confirm.",
      ]) steps.append(el("li", text));
      fallback.textContent = "If the option is missing, open this page in Chrome or another browser that supports web apps.";
    } else {
      steps.append(el("li", "Look for Install in the address bar or browser menu. In Safari on Mac, choose File → Add to Dock."));
      fallback.textContent = "Available options depend on your browser. You can also bookmark this page.";
    }
    if (state === "installed") installMsg.hidden = true;
    hooks.onInstalledChange();
  };

  const triggerInstall = async () => {
    if (installing) return;
    installing = true;
    nativeInstallBtn.disabled = true;
    try {
      const result = await api.installation.prompt();
      if (disposed) return;
      if (result === "accepted") {
        hooks.onDismissInstallSuggestion();
        installMsg.textContent = "Installation requested. Follow your browser’s confirmation, then open the new app icon.";
      } else if (result === "dismissed") {
        hooks.onDismissInstallSuggestion();
        installMsg.textContent = "You can add this page later from Page options.";
      } else {
        installMsg.textContent = "Use your browser’s menu to add this page. The steps above will help.";
      }
      installMsg.className = "status-msg";
      installMsg.hidden = false;
    } catch {
      if (!disposed) {
        installMsg.className = "status-msg error";
        installMsg.hidden = false;
        installMsg.textContent = "The browser could not start installation. Try its menu to add this page.";
      }
    } finally {
      installing = false;
      if (!disposed) renderInstallation();
    }
  };
  nativeInstallBtn.addEventListener("click", () => { void triggerInstall(); });

  const renderNotifications = async () => {
    if (!api.notifications || disposed) return;
    try {
      const st = await api.notifications.status();
      if (disposed) return;
      notifSubscribed = st.subscribed;
      if (st.state === "unsupported") { notifCard.hidden = true; return; }
      notifCard.hidden = false;
      if (st.state === "install_required") {
        notifBadge.textContent = "Install first"; notifBadge.className = "pill warn";
        notifNote.textContent = "Add this page to your Home Screen first to enable push notifications on iOS.";
        notifBtn.hidden = true;
      } else if (st.state === "denied") {
        notifBadge.textContent = "Blocked"; notifBadge.className = "pill danger";
        notifNote.textContent = "Notifications are blocked in your browser settings for this site.";
        notifBtn.hidden = true;
      } else {
        notifBadge.textContent = st.subscribed ? "Enabled" : "Off";
        notifBadge.className = st.subscribed ? "pill ok" : "pill";
        notifNote.textContent = st.subscribed ? "Push notifications are enabled on this device." : "Receive alerts from this page even when it is closed.";
        notifBtn.hidden = false; notifBtn.disabled = false;
        notifBtn.textContent = st.subscribed ? "Disable notifications" : "Enable notifications";
      }
    } catch { /* ignore */ }
  };

  notifBtn.addEventListener("click", async () => {
    if (!api.notifications || notifBtn.disabled) return;
    notifBtn.disabled = true;
    notifMsg.hidden = false;
    notifMsg.className = "status-msg";
    try {
      if (notifSubscribed) {
        notifMsg.textContent = "Disabling notifications…";
        await api.notifications.disable();
        if (!disposed) notifMsg.textContent = "Notifications disabled on this device.";
      } else {
        notifMsg.textContent = "Enabling notifications…";
        const next = await api.notifications.enable();
        if (!disposed) {
          notifMsg.textContent = next.subscribed ? "Notifications enabled."
            : next.state === "denied" ? "Notifications were blocked."
            : next.state === "install_required" ? "Add this page to your Home Screen first."
            : "Notifications were not enabled.";
        }
      }
    } catch (err) {
      if (!disposed) { notifMsg.className = "status-msg error"; notifMsg.textContent = err instanceof Error ? err.message : "Could not update notifications."; }
    } finally {
      if (!disposed) { notifBtn.disabled = false; void renderNotifications(); }
    }
  });

  offlineBtn.addEventListener("click", async () => {
    if (offlineBtn.disabled) return;
    offlineBtn.disabled = true;
    offlineBtn.textContent = "Saving page files…";
    offlineMsg.hidden = false;
    offlineMsg.className = "status-msg";
    offlineMsg.textContent = "Keep this page open while its files are saved.";
    try {
      await api.publication.saveOffline();
      if (disposed) return;
      offlineBtn.textContent = "Page files saved";
      offlineBadge.textContent = "Saved"; offlineBadge.className = "pill ok";
      offlineMsg.textContent = "This version’s page files are saved on this device. App data and live features depend on the page.";
    } catch {
      if (disposed) return;
      offlineBtn.disabled = false;
      offlineBtn.textContent = "Try saving again";
      offlineBadge.textContent = "Retry needed"; offlineBadge.className = "pill danger";
      offlineMsg.className = "status-msg error";
      offlineMsg.textContent = "Could not save the page files. Check your connection and try again.";
    }
  });

  const offInstall = api.installation.on(renderInstallation);
  const offUpdate = api.publication.onUpdate(() => { if (!disposed) renderPub(); });
  body.append(installCard, notifCard, offlineCard, pubCard);
  renderInstallation();
  renderPub();

  const probeOfflineSaved = async () => {
    try {
      const storage = typeof caches !== "undefined" ? caches : null;
      if (!storage || offlineBtn.disabled) return;
      const keys = await storage.keys();
      const id = api.identity?.publication;
      const hit = keys.some(k => k.startsWith("tendriller-") && (!id || k.includes(id)));
      if (hit && !disposed) {
        offlineBadge.textContent = "Saved";
        offlineBadge.className = "pill ok";
        offlineBtn.textContent = "Refresh offline files";
      }
    } catch { /* ignore */ }
  };

  return {
    body,
    triggerInstall,
    onOpen() {
      renderInstallation();
      renderPub();
      void renderNotifications();
      void probeOfflineSaved();
    },
    dispose() { disposed = true; offInstall(); offUpdate(); },
  };
}

// ── 6. DEVICE, PERMISSIONS & DIAGNOSTICS MODAL ──────────────────────────────
const FEATURED_CAPS: ReadonlyArray<[string, string]> = [
  ["camera", "Camera"], ["microphone", "Microphone"], ["notifications", "Notifications"],
  ["location", "Location"], ["wake_lock", "Wake Lock"], ["clipboard_write", "Clipboard"],
  ["web_share", "Web Share"], ["screen_capture", "Screen Share"], ["motion", "Motion"],
  ["bluetooth", "Bluetooth"], ["usb", "USB"], ["serial", "Serial"],
];

export function createDiagnosticsModal(api: RuntimeApi, shared: ShareAgentsSharedState) {
  let disposed = false;
  const body = el("div", undefined, "modal-body");

  // ─ Capabilities & Permissions Card (queried lazily ONLY when modal opens!) ─
  const capsCard = el("div", undefined, "card-box");
  const capsHead = el("div", undefined, "row-between");
  const capsRefresh = btn("Refresh", "btn sm");
  capsHead.append(el("strong", "Device permissions & capabilities"), capsRefresh);
  const capsGrid = el("div", undefined, "cap-grid");
  capsCard.append(capsHead, el("p", "Read-only inspection on this device. Never prompts for permissions.", "muted"), capsGrid);
  capsCard.hidden = typeof api.capabilities !== "function";

  const renderCaps = async () => {
    if (disposed || typeof api.capabilities !== "function") return;
    try {
      const report = await api.capabilities(FEATURED_CAPS.map(([k]) => k)) as CapabilityReport;
      if (disposed || !report?.capabilities) return;
      clearChildren(capsGrid);
      for (const [key, label] of FEATURED_CAPS) {
        const cap = report.capabilities[key];
        if (!cap) continue;
        const chip = el("div", undefined, "cap-chip");
        const stateText = cap.active ? "Active" : !cap.available ? "Off" : cap.permission === "granted" ? "Granted" : cap.permission === "denied" ? "Blocked" : cap.permission === "prompt" ? "Ask" : "Ready";
        const tone = cap.active ? "pill danger" : cap.permission === "granted" ? "pill ok" : cap.permission === "denied" ? "pill danger" : cap.available ? "pill" : "pill";
        chip.append(el("span", label, "cap-name"), el("span", stateText, tone));
        capsGrid.append(chip);
      }
    } catch { /* ignore */ }
  };
  capsRefresh.addEventListener("click", () => { void renderCaps(); });

  // ─ System Broadcasts / Notices Card ─
  const noticesCard = el("div", undefined, "card-box"); noticesCard.hidden = true;
  const noticesHead = el("div", undefined, "row-between");
  const noticesRefresh = btn("Check notices", "btn sm");
  noticesHead.append(el("strong", "System notices"), noticesRefresh);
  const noticesList = el("ul", undefined, "item-list");
  noticesCard.append(noticesHead, noticesList);

  const renderNotices = () => {
    const all = api.broadcasts?.list?.() ?? [];
    noticesCard.hidden = !api.broadcasts || all.length === 0;
    clearChildren(noticesList);
    for (const item of all) {
      const li = el("li", undefined, "item-card");
      const top = el("div", undefined, "row-between");
      const tone = item.severity === "critical" || item.severity === "urgent" ? "pill danger" : item.severity === "recommended" ? "pill warn" : "pill accent";
      top.append(el("strong", item.title), el("span", `${item.kind} · ${item.severity}`, tone));
      li.append(top, el("p", item.summary, "muted"));
      if (item.docs_url && /^https?:\/\//i.test(item.docs_url)) {
        const link = el("a", "Details", "btn sm");
        link.href = item.docs_url; link.target = "_blank"; link.rel = "noopener noreferrer";
        li.append(link);
      }
      noticesList.append(li);
    }
  };
  noticesRefresh.addEventListener("click", () => { void api.broadcasts?.refresh?.().then(renderNotices).catch(() => {}); });

  // ─ Diagnostics & Error Log Card ─
  const diagCard = el("div", undefined, "card-box");
  const diagHead = el("div", undefined, "row-between");
  const diagCount = el("span", "0 errors", "pill ok");
  diagHead.append(el("strong", "Diagnostics & error log"), diagCount);
  const diagList = el("ul", undefined, "diag-list");
  const diagEmpty = el("p", "No runtime errors recorded on this page.", "muted");
  const diagActions = el("div", undefined, "row");
  const diagCopy = btn("Copy report", "btn sm");
  const diagShare = btn("Share report", "btn sm"); diagShare.hidden = !canNativeShare();
  const diagClear = btn("Clear", "btn sm danger");
  diagActions.append(diagCopy, diagShare, diagClear);
  const diagMsg = el("p", undefined, "status-msg"); diagMsg.hidden = true; diagMsg.setAttribute("role", "status");
  diagCard.append(diagHead, diagEmpty, diagList, diagActions, diagMsg);

  const renderDiagnostics = () => {
    const entries = api.errors?.list?.() ?? [];
    diagCount.textContent = entries.length === 0 ? "Healthy" : `${entries.length} ${entries.length === 1 ? "error" : "errors"}`;
    diagCount.className = entries.length === 0 ? "pill ok" : "pill danger";
    diagEmpty.hidden = entries.length > 0;
    diagList.hidden = entries.length === 0;
    diagClear.hidden = entries.length === 0;
    clearChildren(diagList);
    for (const entry of entries.slice(-8).reverse()) {
      const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      diagList.append(el("li", `[${time}] ${entry.kind}: ${entry.message}`, "diag-item"));
    }
  };

  const buildReport = () => JSON.stringify({
    page: api.identity?.page,
    version: api.identity?.version,
    publication: api.identity?.publication,
    documentPath: api.identity?.documentPath,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    userAgent: navigator.userAgent,
    transport: api.transport?.status?.() ?? null,
    errors: api.errors?.list?.() ?? [],
  }, null, 2);

  diagCopy.addEventListener("click", async () => {
    diagMsg.hidden = false;
    try { await navigator.clipboard.writeText(buildReport()); diagMsg.className = "status-msg"; diagMsg.textContent = "Diagnostic report copied."; }
    catch { diagMsg.className = "status-msg error"; diagMsg.textContent = "Could not access clipboard on this device."; }
  });
  diagShare.addEventListener("click", async () => {
    diagMsg.hidden = false;
    try { await navigator.share({ title: `${shared.pageName} diagnostics`, text: buildReport() }); diagMsg.className = "status-msg"; diagMsg.textContent = "Diagnostic report shared."; }
    catch (err) {
      if ((err as { name?: string })?.name === "AbortError") { diagMsg.hidden = true; return; }
      diagMsg.className = "status-msg error"; diagMsg.textContent = "Could not share report on this device.";
    }
  });
  diagClear.addEventListener("click", () => {
    api.errors?.clear?.();
    diagMsg.hidden = true;
    renderDiagnostics();
  });

  const offErrors = api.errors?.on?.(renderDiagnostics) ?? (() => {});
  const offBroadcasts = api.broadcasts?.onChange?.(renderNotices) ?? (() => {});
  body.append(capsCard, noticesCard, diagCard);
  renderDiagnostics();
  renderNotices();

  return {
    body,
    onOpen() {
      renderDiagnostics();
      renderNotices();
      void renderCaps();
    },
    dispose() { disposed = true; offErrors(); offBroadcasts(); },
  };
}
