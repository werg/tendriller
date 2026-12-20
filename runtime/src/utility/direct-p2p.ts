import type { RuntimeApi } from "../../../contract/index.mjs";
import { getAttachedDirectP2pExtensions, onDirectP2pReady, type DirectP2pExtensionsCaller } from "../direct-p2p-bridge";
import { renderQrSvg } from "../qr";
import { btn, clearChildren, el } from "./dom";

export { onDirectP2pReady };

const TOKEN_RE = /(clrtc1\.[A-Za-z0-9_-]+)/u;

/** Extract a `clrtc1.*` token from raw text, a `#clrtc1=...` fragment, or a full invite URL. */
export function extractDirectP2pToken(raw: string | null | undefined): string {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  try {
    if (text.includes("clrtc1=")) {
      const hashIdx = text.indexOf("#");
      const frag = hashIdx >= 0 ? text.slice(hashIdx + 1) : text;
      const val = new URLSearchParams(frag).get("clrtc1");
      if (val && TOKEN_RE.test(val)) return TOKEN_RE.exec(val)![1]!;
    }
  } catch { /* fall through */ }
  return TOKEN_RE.exec(text)?.[1] ?? "";
}

/** Read a `#clrtc1=...` invite token from a URL hash. */
export function parseDirectP2pHash(hash = typeof location !== "undefined" ? location.hash : ""): string {
  if (!hash || !String(hash).includes("clrtc1")) return "";
  return extractDirectP2pToken(hash);
}

/** Build a shareable invite link carrying `#clrtc1=<token>` on the current page URL. */
export function buildDirectP2pInviteUrl(token: string, baseUrl = typeof location !== "undefined" ? location.href : ""): string {
  const clean = extractDirectP2pToken(token);
  if (!clean || !baseUrl) return clean;
  try {
    const u = new URL(baseUrl);
    u.hash = `clrtc1=${encodeURIComponent(clean)}`;
    return u.href;
  } catch {
    return clean;
  }
}

export function getDirectP2pExtensions(api: RuntimeApi): DirectP2pExtensionsCaller | null {
  const attached = getAttachedDirectP2pExtensions();
  if (attached) return attached;
  const backend = api.application?.available
    ? (api.application.backend as unknown as { extensions?: DirectP2pExtensionsCaller })
    : null;
  return typeof backend?.extensions?.call === "function" ? backend.extensions : null;
}

const getExtensions = getDirectP2pExtensions;

export interface RuntimeDirectP2pCard {
  readonly element: HTMLElement;
  sync(initialToken?: string): void;
  dispose(): void;
}

/**
 * Platform-wide 2-step Zero-Server Direct P2P pairing card inside the Sync & Connections modal.
 * Works on every Tendriller page whose backend exposes Chronolog's `peers.manual*` extensions.
 */
export function createRuntimeDirectP2pCard(api: RuntimeApi): RuntimeDirectP2pCard {
  let disposed = false;
  let pendingOfferId = "";
  let currentOfferToken = "";
  let mode: "invite" | "join" = "invite";

  const card = el("div", undefined, "card-box");
  card.setAttribute("data-runtime-direct-p2p", "true");
  card.hidden = true;

  const head = el("div", undefined, "row-between");
  head.append(el("strong", "Direct P2P (zero-server)"), el("span", "PQ WebRTC", "pill"));
  const intro = el("p", "Pair two browsers directly over ML-DSA-65 + ML-KEM-768 signed WebRTC with no signaling server.", "muted");

  const seg = el("div", undefined, "seg");
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", "Direct P2P pairing mode");
  const inviteTab = btn("1. Invite a peer");
  inviteTab.setAttribute("role", "tab");
  inviteTab.setAttribute("data-p2p-tab", "invite");
  const joinTab = btn("2. Join a peer");
  joinTab.setAttribute("role", "tab");
  joinTab.setAttribute("data-p2p-tab", "join");
  seg.append(inviteTab, joinTab);

  const statusMsg = el("p", "", "status-msg");
  statusMsg.hidden = true;
  statusMsg.setAttribute("role", "status");

  const setStatus = (msg: string, isError = false) => {
    statusMsg.hidden = !msg;
    statusMsg.textContent = msg;
    statusMsg.className = isError ? "status-msg error" : "status-msg";
  };

  // ─ Invite pane ─
  const invitePane = el("div", undefined, "stack");
  const offerRow = el("div", undefined, "row");
  const createOfferBtn = btn("Step 1: Create Offer & Invite Link", "btn primary sm");
  const copyLinkBtn = btn("Copy Invite Link", "btn sm");
  copyLinkBtn.hidden = true;
  const copyTokenBtn = btn("Copy Token", "btn sm");
  copyTokenBtn.hidden = true;
  const qrToggleBtn = btn("QR", "btn sm");
  qrToggleBtn.hidden = true;
  offerRow.append(createOfferBtn, copyLinkBtn, copyTokenBtn, qrToggleBtn);

  const qrSlot = el("div", undefined, "qr-card");
  qrSlot.hidden = true;

  const offerOut = el("textarea", undefined, "input") as HTMLTextAreaElement;
  offerOut.rows = 2;
  offerOut.readOnly = true;
  offerOut.hidden = true;
  offerOut.setAttribute("aria-label", "Generated P2P offer token");

  const answerIn = el("textarea", undefined, "input") as HTMLTextAreaElement;
  answerIn.rows = 2;
  answerIn.placeholder = "Step 2: Paste peer answer token (clrtc1.…)";
  answerIn.setAttribute("aria-label", "Peer P2P answer token");

  const completeBtn = btn("Step 2: Complete Connection", "btn primary sm");
  completeBtn.disabled = true;
  invitePane.append(offerRow, qrSlot, offerOut, answerIn, completeBtn);

  // ─ Join pane ─
  const joinPane = el("div", undefined, "stack");
  const offerIn = el("textarea", undefined, "input") as HTMLTextAreaElement;
  offerIn.rows = 2;
  offerIn.placeholder = "Step 1: Paste invite link or offer token (clrtc1.…)";
  offerIn.setAttribute("aria-label", "Peer P2P invite link or offer token");

  const joinRow = el("div", undefined, "row");
  const acceptBtn = btn("Step 1: Accept Offer & Create Answer", "btn primary sm");
  const copyAnswerBtn = btn("Copy Answer Token", "btn sm");
  copyAnswerBtn.hidden = true;
  joinRow.append(acceptBtn, copyAnswerBtn);

  const answerOut = el("textarea", undefined, "input") as HTMLTextAreaElement;
  answerOut.rows = 2;
  answerOut.readOnly = true;
  answerOut.hidden = true;
  answerOut.setAttribute("aria-label", "Generated P2P answer token");
  joinPane.append(offerIn, joinRow, answerOut);

  card.append(head, intro, seg, invitePane, joinPane, statusMsg);

  const setMode = (next: "invite" | "join") => {
    mode = next;
    invitePane.hidden = next !== "invite";
    joinPane.hidden = next !== "join";
    inviteTab.setAttribute("aria-selected", String(next === "invite"));
    joinTab.setAttribute("aria-selected", String(next === "join"));
  };
  setMode("invite");

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      if (!disposed) setStatus(label);
    } catch {
      if (!disposed) setStatus("Copy the token from the box above.");
    }
  };

  inviteTab.addEventListener("click", () => setMode("invite"));
  joinTab.addEventListener("click", () => setMode("join"));

  answerIn.addEventListener("input", () => {
    completeBtn.disabled = !pendingOfferId || !extractDirectP2pToken(answerIn.value);
  });

  createOfferBtn.addEventListener("click", () => {
    const ext = getExtensions(api);
    if (!ext?.call) { setStatus("Direct P2P is not available on this page.", true); return; }
    createOfferBtn.disabled = true;
    setStatus("Creating PQ-signed WebRTC offer…");
    void (async () => {
      try {
        if (pendingOfferId) {
          await ext.call!("peers.manualCancel", [pendingOfferId]).catch(() => {});
          pendingOfferId = "";
        }
        const res = await ext.call!("peers.manualOffer", [{}]) as { offerId?: string; token?: string };
        if (disposed) return;
        pendingOfferId = res?.offerId ?? "";
        currentOfferToken = res?.token ?? "";
        offerOut.value = currentOfferToken;
        offerOut.hidden = false;
        copyLinkBtn.hidden = false;
        copyTokenBtn.hidden = false;
        qrToggleBtn.hidden = false;
        qrSlot.hidden = true;
        completeBtn.disabled = !extractDirectP2pToken(answerIn.value);
        setStatus("Step 1 done. Send the Invite Link (or Token) to your peer, then paste their Answer below.");
      } catch (err) {
        if (!disposed) setStatus(`Offer failed: ${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        createOfferBtn.disabled = false;
      }
    })();
  });

  copyLinkBtn.addEventListener("click", () => {
    if (!currentOfferToken) return;
    void copyText(buildDirectP2pInviteUrl(currentOfferToken), "Invite link copied — send it to your peer.");
  });

  copyTokenBtn.addEventListener("click", () => {
    if (!currentOfferToken) return;
    void copyText(currentOfferToken, "Offer token copied.");
  });

  qrToggleBtn.addEventListener("click", () => {
    if (!currentOfferToken) return;
    if (!qrSlot.hidden) { qrSlot.hidden = true; return; }
    clearChildren(qrSlot);
    try {
      qrSlot.innerHTML = renderQrSvg(buildDirectP2pInviteUrl(currentOfferToken), { label: "Direct P2P invite", sizePx: 200 });
      qrSlot.append(el("span", "Scan on another device on the same network", "qr-cap"));
    } catch {
      qrSlot.append(el("span", "Offer token is too large for a single QR code — share the Invite Link instead.", "qr-cap"));
    }
    qrSlot.hidden = false;
  });

  completeBtn.addEventListener("click", () => {
    const ext = getExtensions(api);
    const token = extractDirectP2pToken(answerIn.value);
    if (!ext?.call || !pendingOfferId || !token) {
      setStatus("Create an offer first, then paste the peer's clrtc1.… answer token.", true);
      return;
    }
    completeBtn.disabled = true;
    setStatus("Completing direct peer link…");
    void (async () => {
      try {
        await ext.call!("peers.manualComplete", [pendingOfferId, token]);
        if (disposed) return;
        pendingOfferId = "";
        answerIn.value = "";
        setStatus("Direct P2P link established!");
      } catch (err) {
        if (!disposed) setStatus(`Connection failed: ${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        completeBtn.disabled = !pendingOfferId || !extractDirectP2pToken(answerIn.value);
      }
    })();
  });

  acceptBtn.addEventListener("click", () => {
    const ext = getExtensions(api);
    const token = extractDirectP2pToken(offerIn.value);
    if (!ext?.call) { setStatus("Direct P2P is not available on this page.", true); return; }
    if (!token) { setStatus("Paste a valid clrtc1.… invite link or offer token first.", true); return; }
    acceptBtn.disabled = true;
    setStatus("Verifying offer & generating answer…");
    void (async () => {
      try {
        const res = await ext.call!("peers.manualAccept", [token, {}]) as { token?: string };
        if (disposed) return;
        answerOut.value = res?.token ?? "";
        answerOut.hidden = false;
        copyAnswerBtn.hidden = false;
        setStatus("Answer ready! Copy and send it back to the inviter to finish pairing.");
      } catch (err) {
        if (!disposed) setStatus(`Accept failed: ${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        acceptBtn.disabled = false;
      }
    })();
  });

  copyAnswerBtn.addEventListener("click", () => {
    if (!answerOut.value) return;
    void copyText(answerOut.value, "Answer token copied — send it back to the inviter.");
  });

  const sync = (initialToken?: string) => {
    const ext = getExtensions(api);
    card.hidden = !ext;
    if (!ext) return;
    const clean = extractDirectP2pToken(initialToken);
    if (clean) {
      setMode("join");
      offerIn.value = clean;
      setStatus("Invite link detected. Click Step 1 to accept and create your Answer token.");
    }
  };

  return {
    element: card,
    sync,
    dispose() {
      disposed = true;
      if (pendingOfferId) {
        const ext = getExtensions(api);
        void ext?.call?.("peers.manualCancel", [pendingOfferId]).catch(() => {});
        pendingOfferId = "";
      }
    },
  };
}
