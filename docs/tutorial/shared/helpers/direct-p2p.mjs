/**
 * Zero-Server Direct P2P (`clrtc1.*`) helper & 2-step UI panel.
 *
 * Drives `peers.manualOffer`, `peers.manualAccept`, `peers.manualComplete`, and
 * `peers.manualCancel` over ML-DSA-65 + ML-KEM-768 signed out-of-band WebRTC tokens,
 * with shareable `#clrtc1=...` URL links and explicit Invite / Join steps (no hidden
 * overloaded button state).
 */

const TOKEN_RE = /(clrtc1\.[A-Za-z0-9_-]+)/u;

/** Extract a `clrtc1.*` token from raw text, a `#clrtc1=...` hash, or a full invite URL. */
export function extractDirectP2pToken(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  try {
    if (text.includes('clrtc1=')) {
      const hashIdx = text.indexOf('#');
      const frag = hashIdx >= 0 ? text.slice(hashIdx + 1) : text;
      const params = new URLSearchParams(frag);
      const val = params.get('clrtc1');
      if (val && TOKEN_RE.test(val)) return TOKEN_RE.exec(val)[1];
    }
  } catch { /* fall through to regex */ }
  return TOKEN_RE.exec(text)?.[1] ?? '';
}

/** Read a `#clrtc1=...` invite token from a URL hash (default `location.hash`). */
export function parseDirectP2pHash(hash = typeof location !== 'undefined' ? location.hash : '') {
  if (!hash || !String(hash).includes('clrtc1')) return '';
  return extractDirectP2pToken(hash);
}

/** Build a shareable invite link carrying `#clrtc1=<token>` on the current page URL. */
export function buildDirectP2pInviteUrl(token, baseUrl = typeof location !== 'undefined' ? location.href : '') {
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

/**
 * Mount a clean 2-step Direct P2P (Zero-Server) panel.
 * Works on any Tendriller page whose session exposes `extensions.call('peers.manual*')`.
 */
export function createDirectP2pPanel({
  session,
  initialToken = '',
  open = false,
  onChanged = () => {},
  onToast = null,
} = {}) {
  const details = document.createElement('details');
  details.dataset.net = 'manual-p2p';
  details.open = Boolean(open || initialToken);
  details.style.cssText = 'margin:8px 0;padding-top:6px;border-top:1px solid var(--os-line,rgba(128,128,128,.22))';

  const summary = document.createElement('summary');
  summary.style.cssText = 'cursor:pointer;font-size:var(--os-text-sm,13px);font-weight:600;user-select:none';
  summary.textContent = 'Direct P2P (Zero-Server)';

  const help = document.createElement('p');
  help.style.cssText = 'margin:4px 0 8px;font-size:12px;opacity:.82';
  help.textContent = 'Pair two browsers directly over PQ-signed WebRTC (ML-DSA-65 + ML-KEM-768) with no signaling server.';

  // Explicit mode tabs: Invite a peer vs Join a peer (never silently flip one button's meaning)
  const tabs = document.createElement('div');
  tabs.style.cssText = 'display:flex;gap:6px;margin-bottom:8px';
  const mkBtn = (label, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = primary
      ? 'padding:5px 10px;border-radius:6px;border:1px solid var(--os-accent,#38bdf8);background:var(--os-accent,#0284c7);color:#fff;font-size:12px;font-weight:600;cursor:pointer'
      : 'padding:5px 10px;border-radius:6px;border:1px solid var(--os-line,rgba(128,128,128,.35));background:transparent;color:inherit;font-size:12px;cursor:pointer';
    return b;
  };
  const inviteTab = mkBtn('1. Invite a peer', !initialToken);
  const joinTab = mkBtn('2. Join a peer', Boolean(initialToken));
  inviteTab.dataset.p2pTab = 'invite';
  joinTab.dataset.p2pTab = 'join';
  tabs.append(inviteTab, joinTab);

  const statusEl = document.createElement('p');
  statusEl.dataset.p2p = 'status';
  statusEl.style.cssText = 'margin:6px 0 0;font-family:var(--os-font-mono,ui-monospace);font-size:11.5px;min-height:1.2em';

  // ── Invite (Offerer) view ──
  const invitePane = document.createElement('div');
  invitePane.dataset.p2pPane = 'invite';
  const offerBtn = mkBtn('Step 1: Create Offer & Invite Link', true);
  const copyLinkBtn = mkBtn('Copy Invite Link');
  copyLinkBtn.hidden = true;
  const copyOfferBtn = mkBtn('Copy Token');
  copyOfferBtn.hidden = true;
  const offerRow = document.createElement('div');
  offerRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px';
  offerRow.append(offerBtn, copyLinkBtn, copyOfferBtn);

  const offerOut = document.createElement('textarea');
  offerOut.rows = 2;
  offerOut.readOnly = true;
  offerOut.hidden = true;
  offerOut.setAttribute('aria-label', 'Generated P2P offer token');
  offerOut.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';

  const answerIn = document.createElement('textarea');
  answerIn.rows = 2;
  answerIn.placeholder = 'Step 2: Paste peer answer token (clrtc1.…)';
  answerIn.setAttribute('aria-label', 'Peer P2P answer token');
  answerIn.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';
  const completeBtn = mkBtn('Step 2: Complete Connection', true);
  completeBtn.disabled = true;
  invitePane.append(offerRow, offerOut, answerIn, completeBtn);

  // ── Join (Acceptor) view ──
  const joinPane = document.createElement('div');
  joinPane.dataset.p2pPane = 'join';
  const joinIn = document.createElement('textarea');
  joinIn.rows = 2;
  joinIn.value = initialToken ? extractDirectP2pToken(initialToken) : '';
  joinIn.placeholder = 'Step 1: Paste invite link or clrtc1.… offer token';
  joinIn.setAttribute('aria-label', 'Peer P2P offer token');
  joinIn.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';
  const acceptBtn = mkBtn('Step 1: Accept Offer & Create Answer', true);
  const copyAnswerBtn = mkBtn('Step 2: Copy Answer Token');
  copyAnswerBtn.hidden = true;
  const joinRow = document.createElement('div');
  joinRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin:4px 0';
  joinRow.append(acceptBtn, copyAnswerBtn);
  const answerOut = document.createElement('textarea');
  answerOut.rows = 2;
  answerOut.readOnly = true;
  answerOut.hidden = true;
  answerOut.setAttribute('aria-label', 'Generated P2P answer token');
  answerOut.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';
  joinPane.append(joinIn, joinRow, answerOut);

  let mode = initialToken ? 'join' : 'invite';
  let pendingOfferId = null;
  let lastOfferToken = '';
  let lastAnswerToken = '';

  const setMode = next => {
    mode = next;
    invitePane.hidden = mode !== 'invite';
    joinPane.hidden = mode !== 'join';
    inviteTab.style.fontWeight = mode === 'invite' ? '700' : '400';
    joinTab.style.fontWeight = mode === 'join' ? '700' : '400';
  };
  inviteTab.onclick = () => setMode('invite');
  joinTab.onclick = () => setMode('join');
  setMode(mode);

  const copyText = async (value, label) => {
    try {
      await navigator.clipboard?.writeText?.(value);
      statusEl.textContent = `${label} copied to clipboard.`;
    } catch {
      statusEl.textContent = `Copy manually from the box above (${label}).`;
    }
  };

  copyLinkBtn.onclick = () => copyText(buildDirectP2pInviteUrl(lastOfferToken), 'Invite link');
  copyOfferBtn.onclick = () => copyText(lastOfferToken, 'Offer token');
  copyAnswerBtn.onclick = () => copyText(lastAnswerToken, 'Answer token');

  offerBtn.onclick = async () => {
    offerBtn.disabled = true;
    statusEl.textContent = 'Gathering ICE candidates & signing offer…';
    try {
      if (pendingOfferId) {
        await session.extensions?.call?.('peers.manualCancel', [pendingOfferId]).catch(() => {});
      }
      const res = await session.extensions.call('peers.manualOffer', [{}]);
      pendingOfferId = res.offerId;
      lastOfferToken = res.token;
      offerOut.value = res.token;
      offerOut.hidden = false;
      copyLinkBtn.hidden = false;
      copyOfferBtn.hidden = false;
      completeBtn.disabled = false;
      await navigator.clipboard?.writeText?.(buildDirectP2pInviteUrl(res.token)).catch(() => {});
      statusEl.textContent = 'Step 1 done — invite link copied! Send it to your peer, then paste their answer below.';
    } catch (err) {
      statusEl.textContent = `Offer failed: ${err?.message ?? err}`;
    } finally {
      offerBtn.disabled = false;
    }
  };

  completeBtn.onclick = async () => {
    const token = extractDirectP2pToken(answerIn.value);
    if (!pendingOfferId) { statusEl.textContent = 'Create an offer in Step 1 first.'; return; }
    if (!token) { statusEl.textContent = 'Paste a valid clrtc1.… answer token first.'; return; }
    completeBtn.disabled = true;
    statusEl.textContent = 'Verifying signed answer & establishing PQ-sealed link…';
    try {
      const res = await session.extensions.call('peers.manualComplete', [pendingOfferId, token]);
      pendingOfferId = null;
      offerOut.hidden = true;
      copyLinkBtn.hidden = true;
      copyOfferBtn.hidden = true;
      answerIn.value = '';
      statusEl.textContent = `Connected directly to ${String(res?.peer ?? '').slice(0, 12)}…`;
      onToast?.('Direct zero-server P2P link connected!', { tone: 'ok' });
      onChanged();
    } catch (err) {
      completeBtn.disabled = false;
      statusEl.textContent = `Handshake failed: ${err?.message ?? err}`;
    }
  };

  acceptBtn.onclick = async () => {
    const token = extractDirectP2pToken(joinIn.value);
    if (!token) { statusEl.textContent = 'Paste an invite link or clrtc1.… offer token first.'; return; }
    acceptBtn.disabled = true;
    statusEl.textContent = 'Verifying offer & signing answer token…';
    try {
      const res = await session.extensions.call('peers.manualAccept', [token, {}]);
      lastAnswerToken = res.token;
      answerOut.value = res.token;
      answerOut.hidden = false;
      copyAnswerBtn.hidden = false;
      joinIn.value = '';
      await navigator.clipboard?.writeText?.(res.token).catch(() => {});
      statusEl.textContent = 'Answer copied! Send it back to the inviter to complete pairing.';
      onChanged();
    } catch (err) {
      statusEl.textContent = `Accept failed: ${err?.message ?? err}`;
    } finally {
      acceptBtn.disabled = false;
    }
  };

  details.append(summary, help, tabs, invitePane, joinPane, statusEl);
  details.hidden = typeof session?.extensions?.call !== 'function';
  details.setJoinToken = token => {
    const clean = extractDirectP2pToken(token);
    if (!clean) return;
    joinIn.value = clean;
    setMode('join');
    details.open = true;
    statusEl.textContent = 'Offer loaded from invite link — click "Accept Offer & Create Answer".';
  };
  return details;
}
