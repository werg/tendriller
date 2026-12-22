// Shared OS Instances Hub: browse active public shared Chronolog OS instances (with live
// participant count, style swatch, name & description) or start your own Open or Closed
// (invite-only) transitory shared OS fork (soft cap 10 simultaneous participants).
import { accentColor, wallpaperSwatch } from './appearance.mjs';
import { copyWithFeedback } from './desktop-design.mjs';

/** @typedef {import('./appearance.mjs').DesktopStyle} DesktopStyle */
/** The Shared VM this page is in. @typedef {{ visibility?: string, inviteUrl?: string | null, bareUrl?: string | null, parentOrigin?: string | null }} RoomMeta */
/** A VM in the public directory. @typedef {{ origin: string, name?: string, description?: string, publicRead?: boolean, visibility?: string, participants?: number, participantCap?: number | null, updatedAt?: number, announcedAt?: number, expiresAt?: number, style?: DesktopStyle }} DirectoryRoom */
/**
 * What the host is asked for when a Shared VM is launched.
 * @typedef {{ requestId: string, name: string, description?: string, mode: string, starter: string, announce: boolean, publicRead: boolean, publicWrite: boolean, keepParentWriters: boolean, lifetime: string, transitory: boolean, carryPrivateState: boolean, visibility: string, participantCap: number, style?: DesktopStyle }} RoomRequest
 */
/** @typedef {{ page_url: string, invite_url?: string | null, bare_url?: string | null }} RoomLinks */

const DEFAULT_CAP = 10;
const INSTANT_NAMES = Object.freeze([
  'Emerald Lounge', 'Amber Lab', 'Cedar Studio', 'Quartz Deck',
  'Harbor Forge', 'Moss Workshop', 'Solstice Den', 'Pebble Arcade',
]);
const pickInstantName = () => INSTANT_NAMES[Math.floor(Math.random() * INSTANT_NAMES.length)];

function formatExpiry(/** @type {number | undefined} */ expiresAt) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return '';
  const mins = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  if (mins < 60) return `${mins}m left`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h left`;
}

/**
 * @param {{ getDirectoryUrl: () => string, createSharedFork: (request: RoomRequest) => Promise<RoomLinks>, currentStyle?: () => DesktopStyle | null | undefined, currentName?: () => string | null | undefined, isInSharedRoom?: () => boolean, isPrivateMode?: () => boolean, getRoomMeta?: () => RoomMeta | null | undefined, onClaimPermanent?: (() => unknown) | null, isSignedIn?: () => boolean, getSignInUrl?: () => string | null | undefined, onDirectoryUpdate?: ((rooms: DirectoryRoom[]) => unknown) | null, activity?: Pick<ReturnType<typeof import('@tendriller/kit/helpers/activity-progress').createActivityTracker>, 'start'> | null }} options
 */
export function mountSharedRooms({
  getDirectoryUrl,
  createSharedFork,
  currentStyle,
  currentName,
  isInSharedRoom = () => false,
  isPrivateMode = () => false,
  getRoomMeta = () => null,
  onClaimPermanent = null,
  isSignedIn = () => false,
  getSignInUrl = () => null,
  onDirectoryUpdate = null,
  activity = null,
}) {
  // All unset until ensureDialog builds the dialog, then set together
  /** @type {HTMLDialogElement} */
  let dialog;
  /** @type {HTMLDivElement} */
  let listEl;
  /** @type {HTMLElement} */
  let statusEl;
  /** @type {HTMLButtonElement} */
  let createBtn;
  /** @type {HTMLSpanElement} */
  let createStatusEl;
  /** @type {HTMLDivElement} */
  let inviteResultEl;
  /** @type {HTMLInputElement} */
  let nameInput;
  /** @type {HTMLInputElement} */
  let descInput;
  /** @type {HTMLInputElement} */
  let visClosedRadio;
  let loading = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let expiryTimer;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'shared-rooms-dialog';
    dialog.className = 'os-dialog shared-rooms-dialog';
    dialog.setAttribute('aria-labelledby', 'sr-title');

    const panel = document.createElement('div');
    panel.className = 'os-panel';

    const head = document.createElement('header');
    head.className = 'os-panel-head';
    const title = document.createElement('h2');
    title.id = 'sr-title';
    title.textContent = 'Shared Chronolog OS VMs';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'os-btn sm';
    refreshBtn.textContent = '↻ Refresh';
    refreshBtn.onclick = () => void refreshList();
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'os-btn ghost sm';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.onclick = () => dialog.close();
    head.append(title, refreshBtn, closeBtn);

    const body = document.createElement('div');
    body.className = 'os-panel-body sr-body';

    const intro = document.createElement('p');
    intro.className = 'sr-intro';
    intro.textContent = 'Your personal desktop is a private VM saved locally in this browser. Launch a Shared VM to collaborate in real time with up to 10 people, or join an open public Shared VM below.';

    // --- Optional: Current Shared VM quick peer actions ---
    let currentCard = null;
    if (isInSharedRoom()) {
      const meta = getRoomMeta?.();
      const shareUrl = meta?.visibility === 'closed'
        ? (meta?.inviteUrl || location.href)
        : (meta?.bareUrl || meta?.inviteUrl || location.href);
      currentCard = document.createElement('div');
      currentCard.className = 'sr-current';
      const copy = document.createElement('div');
      copy.className = 'sr-current-copy';
      const titleEl = document.createElement('strong');
      titleEl.textContent = 'You are in a live Shared VM';
      const hintEl = document.createElement('small');
      hintEl.textContent = 'Invite friends or open a 2nd browser tab to test real-time P2P sync & multiplayer.';
      copy.append(titleEl, hintEl);
      const btns = document.createElement('div');
      btns.className = 'sr-current-btns';
      const cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'os-btn sm primary';
      cp.textContent = 'Copy invite link';
      cp.onclick = () => void copyWithFeedback(cp, shareUrl);
      const peerTab = document.createElement('a');
      peerTab.className = 'os-btn sm';
      peerTab.href = shareUrl;
      peerTab.target = '_blank';
      peerTab.rel = 'noopener';
      peerTab.textContent = 'Open 2nd peer tab ↗';
      btns.append(cp, peerTab);
      if (onClaimPermanent) {
        const claimBtn = document.createElement('button');
        claimBtn.type = 'button';
        claimBtn.className = 'os-btn sm';
        claimBtn.textContent = isSignedIn() ? 'Claim permanent VM' : 'Sign in & claim VM';
        claimBtn.onclick = () => {
          if (!isSignedIn()) {
            const url = getSignInUrl?.();
            if (url) { location.href = url; return; }
          }
          claimBtn.disabled = true;
          claimBtn.textContent = 'Claiming…';
          void Promise.resolve(onClaimPermanent()).then(() => {
            claimBtn.textContent = 'Claimed ✓';
            setTimeout(() => {
              claimBtn.disabled = false;
              claimBtn.textContent = isSignedIn() ? 'Claim permanent VM' : 'Sign in & claim VM';
            }, 2500);
          }, err => {
            claimBtn.disabled = false;
            claimBtn.textContent = isSignedIn() ? 'Claim permanent VM' : 'Sign in & claim VM';
            if (createStatusEl) createStatusEl.textContent = err?.message || 'Could not claim permanent VM.';
          });
        };
        btns.append(claimBtn);
      }
      currentCard.append(copy, btns);
    }

    // --- Quick-launch: 1-click Instant Shared Sandbox ---
    const instantCard = document.createElement('div');
    instantCard.className = 'sr-instant';
    const instantCopy = document.createElement('div');
    instantCopy.className = 'sr-instant-copy';
    const instantTitle = document.createElement('strong');
    instantTitle.textContent = 'Instant Shared VM';
    const instantSub = document.createElement('small');
    instantSub.textContent = 'Spin up a live multiplayer VM in one click — share a POSIX terminal, Python, Excalidraw, or Doom Clone right away.';
    instantCopy.append(instantTitle, instantSub);
    const instantBtn = document.createElement('button');
    instantBtn.type = 'button';
    instantBtn.className = 'os-btn primary';
    instantBtn.id = 'sr-instant-start';
    instantBtn.textContent = 'Launch Instant Shared VM';
    instantCard.append(instantCopy, instantBtn);

    // --- Section 1: Public Shared VMs ---
    const publicSec = document.createElement('section');
    publicSec.className = 'sr-section';
    const pubHead = document.createElement('div');
    pubHead.className = 'sr-sec-head';
    const pubTitle = document.createElement('h3');
    pubTitle.textContent = 'Open public Shared VMs';
    statusEl = document.createElement('small');
    statusEl.className = 'sr-status';
    pubHead.append(pubTitle, statusEl);
    listEl = document.createElement('div');
    listEl.className = 'sr-list';
    publicSec.append(pubHead, listEl);

    // --- Section 2: Start Your Own Shared OS ---
    const createSec = document.createElement('section');
    createSec.className = 'sr-section sr-create';
    const createTitle = document.createElement('h3');
    createTitle.textContent = 'Configure your own Shared VM';

    const form = document.createElement('form');
    form.className = 'sr-form';

    const nameRow = document.createElement('label');
    nameRow.className = 'sr-field';
    nameRow.textContent = 'VM name';
    nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.maxLength = 100;
    nameInput.required = true;
    nameInput.placeholder = 'e.g. Retro Lounge, Python Jam…';
    nameRow.append(nameInput);

    const descRow = document.createElement('label');
    descRow.className = 'sr-field';
    descRow.textContent = 'Description (optional)';
    descInput = document.createElement('input');
    descInput.type = 'text';
    descInput.maxLength = 240;
    descInput.placeholder = 'What are you building or playing together?';
    descRow.append(descInput);

    const visField = document.createElement('fieldset');
    visField.className = 'sr-vis';
    const visLegend = document.createElement('legend');
    visLegend.textContent = 'Access & visibility';
    const makeRadio = (/** @type {string} */ val, /** @type {string} */ labelText, /** @type {string} */ hintText, /** @type {boolean} */ checked) => {
      const wrap = document.createElement('label');
      wrap.className = 'sr-radio';
      const inp = document.createElement('input');
      inp.type = 'radio';
      inp.name = 'sr-visibility';
      inp.value = val;
      inp.checked = checked;
      const txt = document.createElement('span');
      const strong = document.createElement('strong');
      strong.textContent = labelText;
      const small = document.createElement('small');
      small.textContent = hintText;
      txt.append(strong, small);
      wrap.append(inp, txt);
      return { wrap, inp };
    };
    const openOpt = makeRadio('open', 'Open (Public)', 'Listed here so anyone can join · up to 10 online', true);
    const closedOpt = makeRadio('closed', 'Invite-only (Private link)', 'Unlisted · only people with your invite link can join', false);
    visClosedRadio = closedOpt.inp;
    visField.append(visLegend, openOpt.wrap, closedOpt.wrap);

    const actions = document.createElement('div');
    actions.className = 'sr-actions';
    createBtn = document.createElement('button');
    createBtn.type = 'submit';
    createBtn.className = 'os-btn primary';
    createBtn.textContent = 'Launch Shared VM';
    createStatusEl = document.createElement('span');
    createStatusEl.className = 'sr-create-status';
    createStatusEl.setAttribute('role', 'status');
    const createProgressEl = document.createElement('div');
    createProgressEl.className = 'sr-create-progress';
    createProgressEl.setAttribute('role', 'progressbar');
    createProgressEl.setAttribute('aria-label', 'Launching Shared VM');
    createProgressEl.hidden = true;
    actions.append(createBtn, createStatusEl);

    inviteResultEl = document.createElement('div');
    inviteResultEl.className = 'sr-invite-result';
    inviteResultEl.hidden = true;

    form.append(nameRow, descRow, visField, actions, createProgressEl);
    async function launchRoom(/** @type {{ name: string, description: string, visibility: 'open' | 'closed', triggerBtn: HTMLButtonElement }} */ { name, description, visibility, triggerBtn }) {
      const style = currentStyle?.() ?? undefined;
      createBtn.disabled = true;
      instantBtn.disabled = true;
      const prevLabel = triggerBtn?.textContent;
      if (triggerBtn === instantBtn) instantBtn.textContent = 'Launching VM…';
      createStatusEl.textContent = 'Allocating Shared VM…';
      createProgressEl.hidden = false;
      inviteResultEl.hidden = true;
      const startedAt = Date.now();
      const roomActivity = activity?.start(name || 'Shared VM', { detail: 'Allocating Shared VM…' }) ?? null;
      const progressTimer = setInterval(() => {
        const secs = Math.round((Date.now() - startedAt) / 1000);
        const stage = secs < 6
          ? `Allocating Shared VM (${secs}s)…`
          : `Booting live Shared VM (${secs}s)…`;
        createStatusEl.textContent = stage;
        roomActivity?.update(secs < 6 ? 'Allocating Shared VM…' : 'Booting live Shared VM…');
      }, 1000);
      try {
        const result = await createSharedFork({
          requestId: `room-${crypto.randomUUID()}`,
          name,
          ...(description ? { description } : {}),
          mode: 'closed',
          starter: 'state',
          announce: visibility === 'open',
          publicRead: visibility === 'open',
          publicWrite: true,
          keepParentWriters: false,
          lifetime: 'ephemeral',
          transitory: true,
          carryPrivateState: Boolean(isPrivateMode?.()),
          visibility,
          participantCap: DEFAULT_CAP,
          ...(style ? { style } : {}),
        });
        clearInterval(progressTimer);
        const shareUrl = visibility === 'closed'
          ? (result.invite_url ?? result.page_url)
          : (result.bare_url ?? result.page_url);
        createStatusEl.textContent = `${name} is ready!`;
        inviteResultEl.hidden = false;
        inviteResultEl.replaceChildren();
        const heading = document.createElement('strong');
        heading.textContent = visibility === 'closed'
          ? `${name} · Invite link (keep secret):`
          : `${name} · Live Shared VM ready:`;
        const urlBox = document.createElement('code');
        urlBox.textContent = shareUrl;
        const row = document.createElement('div');
        row.className = 'sr-invite-btns';
        const openNow = document.createElement('a');
        openNow.className = 'os-btn sm primary';
        openNow.href = shareUrl;
        openNow.textContent = 'Enter Shared VM →';
        const secondPeer = document.createElement('a');
        secondPeer.className = 'os-btn sm';
        secondPeer.href = shareUrl;
        secondPeer.target = '_blank';
        secondPeer.rel = 'noopener';
        secondPeer.textContent = 'Open 2nd peer tab ↗';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'os-btn sm';
        copyBtn.textContent = 'Copy invite link';
        copyBtn.onclick = () => void copyWithFeedback(copyBtn, shareUrl);
        row.append(openNow, secondPeer, copyBtn);
        inviteResultEl.append(heading, urlBox, row);
        inviteResultEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        void refreshList();
      } catch (err) {
        createStatusEl.textContent = /** @type {{ message?: string } | null | undefined} */ (err)?.message ?? 'Could not launch Shared VM.';
      } finally {
        clearInterval(progressTimer);
        roomActivity?.done();
        createProgressEl.hidden = true;
        createBtn.disabled = false;
        instantBtn.disabled = false;
        if (triggerBtn === instantBtn && prevLabel) instantBtn.textContent = prevLabel;
      }
    }
    instantBtn.onclick = () => {
      const roomName = pickInstantName();
      if (nameInput) nameInput.value = roomName;
      void launchRoom({
        name: roomName,
        description: 'Quick multiplayer Shared VM — open two tabs or invite friends!',
        visibility: 'open',
        triggerBtn: instantBtn,
      });
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      const name = nameInput.value.trim() || pickInstantName();
      const description = descInput.value.trim();
      const visibility = visClosedRadio.checked ? 'closed' : 'open';
      void launchRoom({ name, description, visibility, triggerBtn: createBtn });
    });

    createSec.append(createTitle, form);
    body.append(...(currentCard ? [currentCard] : []), intro, instantCard, inviteResultEl, publicSec, createSec);

    if (isInSharedRoom()) {
      const meta = getRoomMeta?.();
      if (meta?.parentOrigin) {
        const foot = document.createElement('footer');
        foot.className = 'os-panel-foot';
        const back = document.createElement('a');
        back.className = 'os-btn sm';
        back.href = meta.parentOrigin;
        back.textContent = '← Return to my Private VM';
        foot.append(back);
        panel.append(head, body, foot);
      } else {
        panel.append(head, body);
      }
    } else {
      panel.append(head, body);
    }

    dialog.append(panel);
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close();
    });
    document.body.append(dialog);
    return dialog;
  }

  function renderRooms(/** @type {DirectoryRoom[]} */ forks) {
    if (!listEl) return;
    clearTimeout(expiryTimer);
    const expired = (/** @type {DirectoryRoom} */ f) => typeof f.expiresAt === 'number' && f.expiresAt <= Date.now();
    const publicRooms = (Array.isArray(forks) ? forks : [])
      .filter(f => f && f.publicRead !== false && f.visibility !== 'closed' && !expired(f))
      .sort((a, b) => (b.participants ?? 0) - (a.participants ?? 0) || (b.updatedAt ?? b.announcedAt ?? 0) - (a.updatedAt ?? a.announcedAt ?? 0));
    statusEl.textContent = publicRooms.length
      ? `${publicRooms.length} open VM${publicRooms.length === 1 ? '' : 's'}`
      : 'None open right now';
    if (!publicRooms.length) {
      const empty = document.createElement('p');
      empty.className = 'sr-empty';
      empty.textContent = 'No public Shared VMs are open right now. Launch one above or below to invite others!';
      listEl.replaceChildren(empty);
      return;
    }
    const cards = publicRooms.map(room => {
      const cap = room.participantCap ?? DEFAULT_CAP;
      const count = room.participants ?? 0;
      const full = count >= cap;
      const card = document.createElement('article');
      card.className = `sr-card ${count > 0 ? 'sr-card-active' : 'sr-card-idle'}`;
      const swatch = document.createElement('div');
      swatch.className = 'sr-swatch';
      swatch.style.background = wallpaperSwatch(room.style?.wallpaper);
      const dot = document.createElement('span');
      dot.className = 'sr-swatch-accent';
      dot.style.background = accentColor(room.style?.accent, true);
      swatch.append(dot);

      const info = document.createElement('div');
      info.className = 'sr-card-info';
      const headRow = document.createElement('div');
      headRow.className = 'sr-card-head';
      const name = document.createElement('strong');
      name.textContent = room.name || 'Shared Chronolog OS VM';
      const pill = document.createElement('span');
      pill.className = 'os-badge';
      pill.dataset.tone = full ? 'warn' : count > 0 ? 'ok' : 'accent';
      pill.textContent = full ? `Full (${count}/${cap}) · Rejoin ok` : `${count} / ${cap} online`;
      headRow.append(name, pill);

      const desc = document.createElement('p');
      desc.className = 'sr-card-desc';
      const exp = formatExpiry(room.expiresAt);
      desc.textContent = [room.description || 'Shared Chronolog OS VM', exp].filter(Boolean).join(' · ');
      info.append(headRow, desc);

      const join = document.createElement('a');
      join.className = 'os-btn sm primary';
      join.href = `${room.origin}/`;
      join.target = '_blank';
      join.rel = 'noopener';
      join.textContent = full ? 'Rejoin ↗' : 'Join ↗';

      card.append(swatch, info, join);
      return card;
    });
    listEl.replaceChildren(...cards);
    // A list left open drops each VM when its time is up
    const nextExpiry = Math.min(...publicRooms.map(f => f.expiresAt ?? Infinity));
    if (Number.isFinite(nextExpiry)) expiryTimer = setTimeout(() => renderRooms(forks), Math.min(nextExpiry - Date.now() + 50, 2 ** 31 - 1));
  }

  async function refreshList() {
    if (loading || !statusEl) return;
    loading = true;
    statusEl.textContent = 'Loading…';
    try {
      const url = getDirectoryUrl();
      const sameOrigin = new URL(url, location.href).origin === location.origin;
      const res = await fetch(url, { credentials: sameOrigin ? 'same-origin' : 'omit', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const forks = data.forks ?? [];
      renderRooms(forks);
      onDirectoryUpdate?.(forks);
    } catch (err) {
      statusEl.textContent = 'Could not load Shared VMs';
      listEl?.replaceChildren(Object.assign(document.createElement('p'), {
        className: 'sr-empty',
        textContent: `Could not reach Shared VM directory (${/** @type {{ message?: string } | null | undefined} */ (err)?.message ?? err}).`,
      }));
    } finally {
      loading = false;
    }
  }

  function open() {
    const dlg = ensureDialog();
    if (nameInput && !nameInput.value.trim()) {
      const cur = currentName?.();
      nameInput.value = cur && cur !== 'Chronolog OS Demo' && cur !== 'Chronolog Workspace' && cur !== 'Chronolog OS'
        ? `${cur} (Shared)`
        : pickInstantName();
    }
    if (!dlg.open) dlg.showModal();
    void refreshList();
  }

  return { open, refresh: refreshList };
}
