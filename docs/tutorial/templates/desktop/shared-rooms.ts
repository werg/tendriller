// Shared OS Instances Hub: browse active public shared Chronolog OS instances (with live
// participant count, style swatch, name & description) or start your own Open or Closed
// (invite-only) transitory shared OS fork (soft cap 10 simultaneous participants).
import { accentColor, wallpaperSwatch, type DesktopStyle } from './appearance.ts';
import { copyWithFeedback } from './desktop-design.ts';
import type { createActivityTracker } from '@tendriller/kit/helpers/activity-progress';
import type { WireContracts } from '@tendriller/core/contract';

export type { DesktopStyle };

/** The Shared VM this page is in. */
export interface RoomMeta {
  visibility?: string;
  inviteUrl?: string | null;
  bareUrl?: string | null;
  parentOrigin?: string | null;
}

/** A VM in the public directory. */
export interface DirectoryRoom {
  origin: string;
  name?: string;
  description?: string;
  publicRead?: boolean;
  visibility?: string;
  participants?: number;
  participantCap?: number | null;
  updatedAt?: number;
  announcedAt?: number;
  expiresAt?: number;
  style?: DesktopStyle;
}

/** What the host is asked for when a Shared VM is launched. */
export type RoomRequest = Omit<WireContracts['pageForkRequest'], 'style'> & {
  carryPrivateState: boolean;
  style?: DesktopStyle;
};

export interface RoomLinks {
  page_url: string;
  invite_url?: string | null;
  bare_url?: string | null;
}

export interface MountSharedRoomsOptions {
  getDirectoryUrl: () => string;
  createSharedFork: (request: RoomRequest) => Promise<RoomLinks>;
  currentStyle?: () => DesktopStyle | null | undefined;
  currentName?: () => string | null | undefined;
  isInSharedRoom?: () => boolean;
  isPrivateMode?: () => boolean;
  getRoomMeta?: () => RoomMeta | null | undefined;
  onClaimPermanent?: (() => unknown) | null;
  isSignedIn?: () => boolean;
  getSignInUrl?: () => string | null | undefined;
  onDirectoryUpdate?: ((rooms: DirectoryRoom[]) => unknown) | null;
  activity?: Pick<ReturnType<typeof createActivityTracker>, 'start'> | null;
}

const DEFAULT_CAP = 10;
const INSTANT_NAMES = Object.freeze([
  'Emerald Lounge', 'Amber Lab', 'Cedar Studio', 'Quartz Deck',
  'Harbor Forge', 'Moss Workshop', 'Solstice Den', 'Pebble Arcade',
]);
const pickInstantName = () => INSTANT_NAMES[Math.floor(Math.random() * INSTANT_NAMES.length)] ?? 'Shared Room';

function formatExpiry(expiresAt: number | undefined) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return '';
  const mins = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  if (mins < 60) return `${mins}m left`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h left`;
}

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
}: MountSharedRoomsOptions) {
  // All unset until ensureDialog builds the dialog, then set together
  let dialog!: HTMLDialogElement;
  let listEl!: HTMLDivElement;
  let statusEl!: HTMLElement;
  let createBtn!: HTMLButtonElement;
  let createStatusEl!: HTMLSpanElement;
  let inviteResultEl!: HTMLDivElement;
  let nameInput!: HTMLInputElement;
  let descInput!: HTMLInputElement;
  let visClosedRadio!: HTMLInputElement;
  let loading = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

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
    title.textContent = 'Shared VMs';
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
    intro.textContent = 'Work in one live VM with up to 10 people (public or invite-only link). Your personal browser desktop stays separate.';

    // --- Optional: Current Shared VM quick peer actions ---
    let currentCard: HTMLDivElement | null = null;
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
      titleEl.textContent = meta?.visibility === 'closed'
        ? 'You are in an Invite-only Shared VM'
        : 'You are in a Public Shared VM';
      const hintEl = document.createElement('small');
      hintEl.textContent = meta?.visibility === 'closed'
        ? 'Unlisted — only people with the invite link can join. Open a 2nd tab to test live sync.'
        : 'Listed publicly — invite friends or open a 2nd tab to test live P2P sync & multiplayer.';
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
            if (createStatusEl) createStatusEl.textContent = (err as { message?: string } | null | undefined)?.message || 'Could not claim permanent VM.';
          });
        };
        btns.append(claimBtn);
      }
      currentCard.append(copy, btns);
    }

    // --- Shared VMs anyone may join ---
    const publicSec = document.createElement('section');
    publicSec.className = 'sr-section';
    const pubHead = document.createElement('div');
    pubHead.className = 'sr-sec-head';
    const pubTitle = document.createElement('h3');
    pubTitle.textContent = 'Join an open one';
    statusEl = document.createElement('small');
    statusEl.className = 'sr-status';
    pubHead.append(pubTitle, statusEl);
    listEl = document.createElement('div');
    listEl.className = 'sr-list';
    publicSec.append(pubHead, listEl);

    // --- Launch one: a name is there already, so one click is enough ---
    const createSec = document.createElement('section');
    createSec.className = 'sr-section sr-create';
    const createTitle = document.createElement('h3');
    createTitle.textContent = 'Launch your own';

    const form = document.createElement('form');
    form.className = 'sr-form';

    const nameRow = document.createElement('label');
    nameRow.className = 'sr-field';
    nameRow.textContent = 'Name';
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
    visLegend.textContent = 'Who can join';
    const makeRadio = (val: string, labelText: string, hintText: string, checked: boolean) => {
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
    const openOpt = makeRadio('open', 'Public Shared VM', 'Anyone can join · listed here', true);
    const closedOpt = makeRadio('closed', 'Invite-only Shared VM', 'People with the link · not listed', false);
    visClosedRadio = closedOpt.inp;
    visField.append(visLegend, openOpt.wrap, closedOpt.wrap);

    const actions = document.createElement('div');
    actions.className = 'sr-actions';
    createBtn = document.createElement('button');
    createBtn.type = 'submit';
    createBtn.className = 'os-btn primary';
    createBtn.id = 'sr-launch';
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
    // A launch that did not finish is taken up again, not made twice: the same request names the same
    // Shared VM (server/src/page-forks.ts), and the starting copy is sent to it again
    let unfinished: { entered: string; name: string; requestId: string } | null = null;
    async function launchRoom({ entered, name, description, visibility }: { entered: string; name: string; description: string; visibility: 'open' | 'closed' }) {
      const style = currentStyle?.() ?? undefined;
      if (unfinished?.entered !== entered) unfinished = { entered, name, requestId: `room-${crypto.randomUUID()}` };
      name = unfinished.name;
      const { requestId } = unfinished;
      createBtn.disabled = true;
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
          requestId,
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
        unfinished = null;
        clearInterval(progressTimer);
        const shareUrl = visibility === 'closed'
          ? (result.invite_url ?? result.page_url)
          : (result.bare_url ?? result.page_url);
        createStatusEl.textContent = `${name} is ready!`;
        inviteResultEl.hidden = false;
        inviteResultEl.replaceChildren();
        const heading = document.createElement('strong');
        heading.textContent = visibility === 'closed'
          ? `${name} · Invite-only Shared VM ready (keep link secret):`
          : `${name} · Public Shared VM ready:`;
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
        const failure = err as { message?: string; code?: string; roomUrl?: string } | null | undefined;
        createStatusEl.textContent = failure?.message ?? 'Could not launch Shared VM.';
        if (failure?.roomUrl) {
          inviteResultEl.hidden = false;
          inviteResultEl.replaceChildren();
          const heading = document.createElement('strong');
          heading.textContent = 'The Shared VM was created, but sending its starting copy did not finish:';
          const urlBox = document.createElement('code');
          urlBox.textContent = failure.roomUrl;
          const hint = document.createElement('small');
          hint.textContent = 'Keep this tab open and click Launch Shared VM again, or copy the link above after setup finishes.';
          const row = document.createElement('div');
          row.className = 'sr-invite-btns';
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'os-btn sm';
          copyBtn.textContent = 'Copy link';
          copyBtn.onclick = () => void copyWithFeedback(copyBtn, failure.roomUrl as string);
          row.append(copyBtn);
          inviteResultEl.append(heading, urlBox, hint, row);
        }
      } finally {
        clearInterval(progressTimer);
        roomActivity?.done();
        createProgressEl.hidden = true;
        createBtn.disabled = false;
      }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const name = nameInput.value.trim() || pickInstantName();
      const description = descInput.value.trim();
      const visibility = visClosedRadio.checked ? 'closed' : 'open';
      // What the person entered, which a second click leaves as it was (an empty name is picked anew)
      const entered = JSON.stringify([nameInput.value.trim(), description, visibility]);
      void launchRoom({ entered, name, description, visibility });
    });

    createSec.append(createTitle, form);
    body.append(...(currentCard ? [currentCard] : []), intro, createSec, inviteResultEl, publicSec);

    if (isInSharedRoom()) {
      const meta = getRoomMeta?.();
      if (meta?.parentOrigin) {
        const foot = document.createElement('footer');
        foot.className = 'os-panel-foot';
        const back = document.createElement('a');
        back.className = 'os-btn sm';
        back.href = meta.parentOrigin;
        back.textContent = '← Return to Personal desktop';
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

  function renderRooms(forks: DirectoryRoom[]) {
    if (!listEl) return;
    clearTimeout(expiryTimer);
    const expired = (f: DirectoryRoom) => typeof f.expiresAt === 'number' && f.expiresAt <= Date.now();
    const publicRooms = (Array.isArray(forks) ? forks : [])
      .filter(f => f && f.publicRead !== false && f.visibility !== 'closed' && !expired(f))
      .sort((a, b) => (b.participants ?? 0) - (a.participants ?? 0) || (b.updatedAt ?? b.announcedAt ?? 0) - (a.updatedAt ?? a.announcedAt ?? 0));
    statusEl.textContent = publicRooms.length
      ? `${publicRooms.length} open VM${publicRooms.length === 1 ? '' : 's'}`
      : 'None open right now';
    if (!publicRooms.length) {
      const empty = document.createElement('p');
      empty.className = 'sr-empty';
      empty.textContent = 'No public Shared VMs are open right now. Launch one to invite others.';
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
        textContent: `Could not reach Shared VM directory (${(err as { message?: string } | null | undefined)?.message ?? err}).`,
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
