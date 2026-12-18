// Shared OS Instances Hub: browse active public shared Chronolog OS instances (with live
// participant count, style swatch, name & description) or start your own Open or Closed
// (invite-only) transitory shared OS fork (soft cap 10 simultaneous participants).
import { accentColor, wallpaperSwatch } from './appearance.mjs';

const DEFAULT_CAP = 10;

function formatExpiry(expiresAt) {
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
  getRoomMeta = () => null,
}) {
  let dialog = null;
  let listEl = null;
  let statusEl = null;
  let createBtn = null;
  let createStatusEl = null;
  let inviteResultEl = null;
  let nameInput = null;
  let descInput = null;
  let visOpenRadio = null;
  let visClosedRadio = null;
  let loading = false;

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
    title.textContent = 'Shared Chronolog OS Rooms';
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
    intro.textContent = 'Your personal desktop is private and saved locally in this browser. Start a shared OS room to collaborate in real time with up to 10 people (returning participants can always rejoin), or join an open public room below.';

    // --- Section 1: Public Shared Rooms ---
    const publicSec = document.createElement('section');
    publicSec.className = 'sr-section';
    const pubHead = document.createElement('div');
    pubHead.className = 'sr-sec-head';
    const pubTitle = document.createElement('h3');
    pubTitle.textContent = 'Open public rooms';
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
    createTitle.textContent = 'Start your own shared OS';

    const form = document.createElement('form');
    form.className = 'sr-form';

    const nameRow = document.createElement('label');
    nameRow.className = 'sr-field';
    nameRow.textContent = 'Room name';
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
    const makeRadio = (val, labelText, hintText, checked) => {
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
    const closedOpt = makeRadio('closed', 'Closed (Invite-only)', 'Unlisted · only people with your invite link can join', false);
    visOpenRadio = openOpt.inp;
    visClosedRadio = closedOpt.inp;
    visField.append(visLegend, openOpt.wrap, closedOpt.wrap);

    const actions = document.createElement('div');
    actions.className = 'sr-actions';
    createBtn = document.createElement('button');
    createBtn.type = 'submit';
    createBtn.className = 'os-btn primary';
    createBtn.textContent = 'Start shared OS room';
    createStatusEl = document.createElement('span');
    createStatusEl.className = 'sr-create-status';
    createStatusEl.setAttribute('role', 'status');
    actions.append(createBtn, createStatusEl);

    inviteResultEl = document.createElement('div');
    inviteResultEl.className = 'sr-invite-result';
    inviteResultEl.hidden = true;

    form.append(nameRow, descRow, visField, actions, inviteResultEl);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const name = nameInput.value.trim() || 'Shared Chronolog OS';
      const description = descInput.value.trim();
      const visibility = visClosedRadio.checked ? 'closed' : 'open';
      const style = currentStyle?.() ?? undefined;
      createBtn.disabled = true;
      createStatusEl.textContent = 'Creating shared OS room…';
      inviteResultEl.hidden = true;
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
          visibility,
          participantCap: DEFAULT_CAP,
          ...(style ? { style } : {}),
        });
        const shareUrl = visibility === 'closed'
          ? (result.invite_url ?? result.page_url)
          : (result.bare_url ?? result.page_url);
        createStatusEl.textContent = 'Shared room ready!';
        inviteResultEl.hidden = false;
        inviteResultEl.replaceChildren();
        const heading = document.createElement('strong');
        heading.textContent = visibility === 'closed' ? 'Invite link (keep secret):' : 'Public room link:';
        const urlBox = document.createElement('code');
        urlBox.textContent = shareUrl;
        const row = document.createElement('div');
        row.className = 'sr-invite-btns';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'os-btn sm primary';
        copyBtn.textContent = 'Copy invite link';
        copyBtn.onclick = () => {
          void navigator.clipboard?.writeText(shareUrl).then(() => {
            copyBtn.textContent = 'Copied ✓';
            setTimeout(() => { copyBtn.textContent = 'Copy invite link'; }, 1800);
          }).catch(() => {});
        };
        const openLink = document.createElement('a');
        openLink.className = 'os-btn sm';
        openLink.href = shareUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener';
        openLink.textContent = 'Open room ↗';
        row.append(copyBtn, openLink);
        inviteResultEl.append(heading, urlBox, row);
        void refreshList();
      } catch (err) {
        createStatusEl.textContent = err?.message ?? 'Could not create shared room.';
      } finally {
        createBtn.disabled = false;
      }
    });

    createSec.append(createTitle, form);
    body.append(intro, publicSec, createSec);

    if (isInSharedRoom()) {
      const meta = getRoomMeta?.();
      if (meta?.parentOrigin) {
        const foot = document.createElement('footer');
        foot.className = 'os-panel-foot';
        const back = document.createElement('a');
        back.className = 'os-btn sm';
        back.href = meta.parentOrigin;
        back.textContent = '← Return to my Private OS';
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

  function renderRooms(forks) {
    if (!listEl) return;
    const publicRooms = (Array.isArray(forks) ? forks : [])
      .filter(f => f && f.publicRead !== false && f.visibility !== 'closed')
      .sort((a, b) => (b.participants ?? 0) - (a.participants ?? 0) || (b.updatedAt ?? b.announcedAt ?? 0) - (a.updatedAt ?? a.announcedAt ?? 0));
    statusEl.textContent = publicRooms.length
      ? `${publicRooms.length} open room${publicRooms.length === 1 ? '' : 's'}`
      : 'None open right now';
    if (!publicRooms.length) {
      const empty = document.createElement('p');
      empty.className = 'sr-empty';
      empty.textContent = 'No public shared OS rooms are open right now. Start one below to invite others!';
      listEl.replaceChildren(empty);
      return;
    }
    const cards = publicRooms.map(room => {
      const card = document.createElement('article');
      card.className = 'sr-card';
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
      name.textContent = room.name || 'Shared Chronolog OS';
      const cap = room.participantCap ?? DEFAULT_CAP;
      const count = room.participants ?? 0;
      const full = count >= cap;
      const pill = document.createElement('span');
      pill.className = 'os-badge' + (full ? '' : '');
      pill.dataset.tone = full ? 'warn' : count > 0 ? 'ok' : 'accent';
      pill.textContent = full ? `Full (${count}/${cap}) · Rejoin ok` : `${count} / ${cap} online`;
      headRow.append(name, pill);

      const desc = document.createElement('p');
      desc.className = 'sr-card-desc';
      const exp = formatExpiry(room.expiresAt);
      desc.textContent = [room.description || 'Shared Chronolog OS instance', exp].filter(Boolean).join(' · ');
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
      renderRooms(data.forks ?? []);
    } catch (err) {
      statusEl.textContent = 'Could not load rooms';
      listEl?.replaceChildren(Object.assign(document.createElement('p'), {
        className: 'sr-empty',
        textContent: `Could not reach room directory (${err?.message ?? err}).`,
      }));
    } finally {
      loading = false;
    }
  }

  function open() {
    const dlg = ensureDialog();
    if (nameInput && !nameInput.value.trim()) {
      const cur = currentName?.();
      nameInput.value = cur && cur !== 'Chronolog OS Demo' && cur !== 'Chronolog Workspace'
        ? `${cur} (Shared)`
        : 'Shared Chronolog OS';
    }
    if (!dlg.open) dlg.showModal();
    void refreshList();
  }

  return { open, refresh: refreshList };
}
