import type { AttentionSeverity } from '@tendriller/kit/helpers/attention';
import { openWelcome, minimizeWelcome } from './desktop-shell.ts';
import { createIcon, displayTitle, iconKey } from './desktop-icons.ts';
import { keyLabel } from './desktop-keys.ts';
import type { DesktopContext } from './page.ts';
import type { DesktopWindow } from './desktop-store.ts';

/** What the full-screen button says where a page cannot go full screen (iPhone Safari). */
export const FULLSCREEN_UNAVAILABLE = 'This browser shows only videos full screen. On an iPhone, Share → Add to Home Screen opens the Desktop without Safari\'s bars.';

/** One row of the command palette. */
export interface PaletteItem {
  cat: string;
  icon?: string;
  label: string;
  hint: string;
  run(): unknown;
  keepWelcome?: boolean;
  tone?: AttentionSeverity;
}

const $ = (id: string): PageElement => document.getElementById(id) as PageElement;

export function closeDesktopDock(): void {
  $('sidebar').classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

export function mountDesktopDock({
  files,
  launchProcApp,
  launchDemoWorkspace,
  openLocalWorkspaceApp,
  openFileInWorkspace,
  focusAnyWindow,
  reportError = () => {},
  openConnectAgent = () => {},
  openTerminal,
  openBrowser = null,
  openPrivately = () => null,
  openCustomize = null,
  openEditDesktop = null,
  openNixPackages = null,
  openSharedRooms = null,
  toggleTheme = null,
  showDesktop = null,
  commands = () => [],
  attention = () => [],
  setTour,
  getWindows,
  onFullscreenToggle = () => {},
  toggleLayout,
  toggleFollow,
}: {
  /** The drive that opening a file shows, and which one it is (`place`). Null until there is one. */
  files(): { readonly place: string; list(): Promise<readonly { readonly kind?: string | undefined; readonly path: string; readonly size?: number }[]> } | null;
  launchProcApp(name: string, options: Parameters<DesktopContext['startProcApp']>[1]): unknown;
  launchDemoWorkspace(): unknown;
  openLocalWorkspaceApp(id: string, title: string, kind: string): unknown;
  openFileInWorkspace(path: string): unknown;
  focusAnyWindow(win: DesktopWindow): unknown;
  reportError?(error: unknown): void;
  openConnectAgent?(): unknown;
  openTerminal(options: { forceNew: boolean }): Promise<unknown>;
  openBrowser?: ((url?: string, options?: { newTab?: boolean }) => unknown) | null;
  openPrivately?(button: HTMLElement): (() => unknown) | null;
  openCustomize?: (() => unknown) | null;
  openEditDesktop?: (() => unknown) | null;
  openNixPackages?: (() => unknown) | null;
  openSharedRooms?: (() => unknown) | null;
  toggleTheme?: (() => unknown) | null;
  showDesktop?: (() => unknown) | null;
  commands?(): (PaletteItem | null | undefined)[];
  attention?(): readonly (PaletteItem | null | undefined)[];
  setTour(on: boolean): unknown;
  getWindows(): DesktopWindow[];
  onFullscreenToggle?(on: boolean): unknown;
  toggleLayout?(): unknown;
  toggleFollow?(): unknown;
}) {
  // "New Terminal" always opens a fresh terminal in the active scope (private or shared).
  $('open-local-shell').onclick = () => {
    setTour(false);
    void openTerminal({ forceNew: true }).catch(reportError);
  };
  if ($('open-pi')) $('open-pi').onclick = () => void launchProcApp('pi', { kind: 'tui', tty: { cols: 72, rows: 16, raw: true }, args: ['pi', '/mnt/shared'] });
  if ($('open-files')) $('open-files').onclick = () => { setTour(false); openLocalWorkspaceApp('local-files', 'Files', 'file-explorer'); };
  if ($('open-preview')) $('open-preview').onclick = () => { setTour(false); openLocalWorkspaceApp('local-preview', 'Live Preview', 'live-preview'); };
  if ($('open-edit-desktop') && openEditDesktop) $('open-edit-desktop').onclick = () => { setTour(false); openEditDesktop(); };
  if ($('open-nix-packages') && openNixPackages) $('open-nix-packages').onclick = () => { setTour(false); closeDesktopDock(); openNixPackages(); };
  if ($('open-shared-browser')) $('open-shared-browser').onclick = () => {
    setTour(false);
    if (openBrowser) openBrowser();
    else openLocalWorkspaceApp('local-browser', 'Browser', 'shared-browser');
  };
  const openForksGallery = () => {
    setTour(false);
    closeDesktopDock();
    openLocalWorkspaceApp('local-forks-gallery', 'Remix Workspace', 'forks-gallery');
  };
  if (typeof window !== 'undefined') window.__tendrilOpenForks = () => $('open-forks')?.click();
  if ($('open-forks')) $('open-forks').onclick = openForksGallery;
  if ($('open-connect-agent')) $('open-connect-agent').onclick = () => openConnectAgent();
  if ($('open-connect-agent-side')) $('open-connect-agent-side').onclick = () => openConnectAgent();
  $('sidebar').addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('button[id^="open-"]')) closeDesktopDock();
  });
  $('dock-toggle').onclick = () => {
    const open = $('sidebar').classList.toggle('dock-open');
    $('dock-toggle').setAttribute('aria-expanded', String(open));
  };
  function updateConfiguration(configuration: { page_url?: string } | null | undefined): void {
    if (!configuration?.page_url || !$('open-forks')) return;
    fetch(new URL('_tendril/forks', configuration.page_url), { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: { forks?: unknown } | null) => {
        const n = Array.isArray(data?.forks) ? data.forks.length : 0;
        const forksBtn = $('open-forks');
        if (n > 0 && forksBtn) {
          const nameEl = forksBtn.querySelector('.app-name');
          if (nameEl) nameEl.textContent = `Remix Workspace (${n})`;
          else forksBtn.textContent = `Remix Workspace (${n})`;
        }
      })
      .catch(() => {});
  }
  $('open-procs').onclick = () => {
    setTour(false);
    openLocalWorkspaceApp('local-procs', 'Process Manager', 'procs');
  };
  $('follow-toggle').onclick = toggleFollow ?? null;
  // The page already fills the window; full screen hides the browser too.
  document.addEventListener('fullscreenchange', () => {
    const on = Boolean(document.fullscreenElement);
    $('expand-deck').title = on ? 'Exit full screen' : 'Full screen';
    $('expand-deck').setAttribute('aria-pressed', String(on));
    onFullscreenToggle(on);
  });
  $('expand-deck').onclick = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else if (document.fullscreenEnabled && document.documentElement.requestFullscreen) void document.documentElement.requestFullscreen().catch(reportError);
    // iPhone Safari shows only videos full screen; a Home Screen web app opens without its bars.
    else void import('./desktop-design.ts').then(({ toast }) => toast(FULLSCREEN_UNAVAILABLE, { tone: 'info' }));
  };
  $('open-tour').onclick = () => {
    setTour(false);
    if ($('welcome').hidden) openWelcome(); else minimizeWelcome();
  };
  const triggerDemo = () => {
    minimizeWelcome();
    void launchDemoWorkspace();
  };
  if ($('launch-demo')) $('launch-demo').onclick = triggerDemo;
  if ($('deck-open-shell')) $('deck-open-shell').onclick = () => $('open-local-shell')?.click();
  if ($('tour-palette')) $('tour-palette').onclick = () => void openPalette();
  for (const card of document.querySelectorAll('[data-quick-exp]')) {
    card.addEventListener('click', () => {
      const target = card.getAttribute('data-quick-exp');
      const wins = getWindows();
      if (target === 'connect') {
        openConnectAgent();
      } else if (target === 'pi') {
        const existing = wins.find(w => w.appName === 'pi');
        if (existing) focusAnyWindow(existing);
        else $('open-pi')?.click();
      } else if (target === 'life') {
        const existing = wins.find(w => w.appName === 'life');
        if (existing) focusAnyWindow(existing);
        else $('open-life')?.click();
      } else if (target === 'shell') {
        $('open-local-shell')?.click();
      }
    });
  }

  // --- Quick Command Palette (Ctrl+K / Cmd+K) & Ctrl/Cmd+1..9 window switcher ---
  const paletteEl = $('cmd-palette');
  const paletteInput = $('palette-input') as HTMLInputElement;
  const paletteList = $('palette-list');
  let paletteItems: PaletteItem[] = [];
  let paletteIdx = 0;
  let paletteSeq = 0;
  let cachedFileItems: { place: string; at: number; items: PaletteItem[] } | null = null;

  /** Score a palette item against query `q`: higher is better, -1 means no match. */
  function scorePaletteItem(item: PaletteItem, q: string): number {
    const label = item.label.toLowerCase();
    const hay = `${item.label} ${item.cat} ${item.hint}`.toLowerCase();
    if (label === q) return 1000;
    if (label.startsWith(q)) return 800;
    const idx = label.indexOf(q);
    if (idx >= 0) return (idx === 0 || /[\s·/._-]/u.test(label[idx - 1] ?? '')) ? 650 - idx : 500 - idx;
    const hayIdx = hay.indexOf(q);
    if (hayIdx >= 0) return 350 - Math.min(200, hayIdx);
    // Token prefix / subsequence match (e.g. "ksh" -> "Keyboard shortcuts", "exd" -> "Excalidraw")
    let qi = 0, score = 150, streak = 0;
    for (let hi = 0; hi < hay.length && qi < q.length; hi++) {
      if (hay[hi] === q[qi]) {
        if (hi === 0 || /[\s·/._-]/u.test(hay[hi - 1] ?? '')) score += 15;
        score += streak * 4;
        streak++;
        qi++;
      } else {
        streak = 0;
      }
    }
    return qi === q.length ? score : -1;
  }

  function buildStaticPaletteItems(): PaletteItem[] {
    const priorityItems: PaletteItem[] = [];
    try {
      for (const entry of attention()) {
        if (entry) priorityItems.push(entry);
      }
    } catch (error) { reportError(error); }
    const launchers = [...document.querySelectorAll('#sidebar .dock-grid > button[id^="open-"]')]
      .filter(button => !button.hidden && !button.disabled);
    const appItem = (button: PageElement): PaletteItem => ({
      cat: 'App',
      icon: button.querySelector('.app-icon')?.dataset?.icon || 'app',
      label: button.querySelector('.app-name')?.textContent?.trim() || button.textContent.trim(),
      hint: button.closest('.drawer-cat')?.querySelector('h3')?.textContent?.replace(/\s*\d+$/u, '').trim() || '',
      run: () => button.click(),
    });
    const items: PaletteItem[] = [...priorityItems, ...launchers.map(appItem)];
    // In a Shared VM an app opens shared; its "· local" row opens it in this browser only
    for (const button of launchers) {
      const run = openPrivately(button);
      if (run) items.push({ ...appItem(button), label: appItem(button).label + ' · local', hint: 'This browser only', run });
    }
    const allWins = getWindows();
    if (openSharedRooms) items.push({ cat: 'Action', icon: 'rooms', label: 'Shared VMs · Public or Invite-only', hint: 'Multiplayer VM', run: () => openSharedRooms() });
    if (openEditDesktop) items.push({ cat: 'Action', icon: 'remix', label: 'Edit Desktop Live · Customize & Rebuild /src', hint: 'Self-hosting', run: () => openEditDesktop() });
    if (openNixPackages) items.push({ cat: 'Action', icon: 'app', label: 'Nix Packages · Browse & Install Wasm Tools', hint: 'nixpkgs', run: () => openNixPackages() });
    if (openCustomize) items.push({ cat: 'Action', icon: 'palette', label: 'Customize OS · Wallpaper, Theme & Name', hint: 'Appearance', run: () => openCustomize() });
    if (toggleTheme) items.push({ cat: 'Action', icon: 'palette', label: 'Toggle Dark / Light Theme', hint: 'Theme', run: () => toggleTheme() });
    // What the status bar keeps in popovers (session, agent, trust, time travel) is one search away here.
    try { items.push(...(commands().filter(Boolean) as PaletteItem[])); } catch (error) { reportError(error); }
    if (allWins.length > 0 && showDesktop) items.push({ cat: 'Action', icon: 'home', label: 'Show Desktop (Minimize all windows)', hint: 'Windows', run: () => showDesktop() });
    if (allWins.length > 1 && toggleLayout) items.push({ cat: 'Action', icon: 'app', label: 'Switch Side-by-Side / Focus Layout', hint: 'Layout', run: () => toggleLayout() });
    // Small screens hide the full-screen button in the status bar; it stays one search away here.
    if (document.fullscreenEnabled) {
      items.push({ cat: 'Action', icon: 'app', label: document.fullscreenElement ? 'Exit full screen' : 'Full screen', hint: 'View', keepWelcome: true, run: () => $('expand-deck')?.click() });
    }
    items.push({ cat: 'Help', icon: 'home', label: 'Welcome to Chronolog OS', hint: '', run: () => openWelcome() });
    // Alt+N is the Nth window button in the taskbar (desktop-a11y.mjs)
    const taskbarOrder = [...document.querySelectorAll('#window-tabs .wtab[data-tab-win-id]')]
      .map(tab => tab.dataset.tabWinId).filter(id => id !== 'welcome');
    allWins.forEach(w => {
      const at = taskbarOrder.indexOf(w.id);
      items.push({ cat: 'Window', icon: iconKey(w), label: displayTitle(w), hint: at >= 0 && at < 9 ? keyLabel(`Alt+${at + 1}`) : w.kind, run: () => focusAnyWindow(w) });
    });
    return items;
  }

  function renderPalette(preserveSelection = false): void {
    const rawQuery = paletteInput.value.trim();
    const q = rawQuery.toLowerCase();
    const prevSelectedLabel = preserveSelection
      ? paletteList.querySelector('.palette-item.selected .palette-label')?.textContent ?? null
      : null;
    const filtered = q
      ? paletteItems
        .map((item, order) => ({ item, order, score: scorePaletteItem(item, q) }))
        .filter(entry => entry.score >= 0)
        .sort((a, b) => b.score - a.score || a.order - b.order)
        .map(entry => entry.item)
      : [...paletteItems];
    if (openBrowser && /^(?:https?:\/\/\S+|(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/\S*)?)$/iu.test(rawQuery)) {
      const targetUrl = /^https?:\/\//iu.test(rawQuery) ? rawQuery : `http://${rawQuery}`;
      filtered.unshift({
        cat: 'Browser',
        icon: 'browser',
        label: `Open ${rawQuery} in Browser`,
        hint: 'URL',
        run: () => openBrowser(targetUrl),
      });
    }
    if (prevSelectedLabel) {
      const keptIdx = filtered.slice(0, 24).findIndex(i => i.label === prevSelectedLabel);
      if (keptIdx >= 0) paletteIdx = keptIdx;
    }
    const visible = filtered.slice(0, 24);
    paletteIdx = Math.max(0, Math.min(paletteIdx, visible.length - 1));
    if (filtered.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'palette-empty';
      empty.textContent = `No apps, windows, or files match “${paletteInput.value.trim()}”.`;
      paletteList.replaceChildren(empty);
      paletteInput.removeAttribute('aria-activedescendant');
      return;
    }
    const nodes: HTMLElement[] = visible.map((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `palette-item${idx === paletteIdx ? ' selected' : ''}${item.tone ? ' palette-attention' : ''}`;
      if (item.tone) btn.dataset.tone = item.tone;
      // An option of the search field's listbox: focus stays in the field (desktop-a11y.mjs)
      btn.id = `palette-option-${idx}`;
      btn.tabIndex = -1;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === paletteIdx));
      const ico = createIcon(item.icon || 'app', item.label);
      const cat = document.createElement('span');
      cat.className = 'palette-cat';
      if (item.tone) cat.dataset.tone = item.tone;
      cat.textContent = item.cat;
      const lbl = document.createElement('span');
      lbl.className = 'palette-label';
      lbl.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'palette-hint';
      // An app's group is there to be searched for; on every row it says nothing
      hint.textContent = item.cat === 'App' ? '' : item.hint;
      btn.append(ico, lbl, cat, hint);
      btn.onclick = () => {
        closePalette();
        if (item.cat !== 'Help' && !item.keepWelcome) minimizeWelcome();
        item.run();
      };
      return btn;
    });
    if (filtered.length > 24) {
      const more = document.createElement('p');
      more.className = 'palette-empty';
      more.textContent = `Showing 24 of ${filtered.length} matches — keep typing to narrow.`;
      nodes.push(more);
    }
    paletteList.replaceChildren(...nodes);
    const selected = paletteList.querySelector('.palette-item.selected');
    if (selected) paletteInput.setAttribute('aria-activedescendant', selected.id);
    else paletteInput.removeAttribute('aria-activedescendant');
    selected?.scrollIntoView?.({ block: 'nearest' });
  }
  // Where focus goes back to when the palette closes: what had it when it opened
  let paletteReturn: Element | null = null;
  const shown = (node: Element | null) => Boolean(node?.isConnected && node !== document.body && node.getClientRects().length > 0 && !node.closest('[inert], [hidden]'));

  function openPalette({ focusAttention = false }: { focusAttention?: boolean } = {}): void {
    const seq = ++paletteSeq;
    if (paletteEl.hidden) paletteReturn = document.activeElement;
    // A status bar popover would lie over the palette, and over what is opened from it
    for (const pop of document.querySelectorAll('.sb-pop:popover-open')) (pop as HTMLElement).hidePopover();
    paletteEl.hidden = false;
    // A modal: the desktop behind it takes no focus or clicks (desktop-a11y.mjs keeps Tab inside).
    $('computer-chassis').inert = true;
    paletteInput.value = '';
    paletteIdx = 0;
    paletteItems = buildStaticPaletteItems();
    if (focusAttention) {
      const firstAttn = paletteItems.findIndex(item => Boolean(item.tone));
      if (firstAttn >= 0) paletteIdx = firstAttn;
    }
    renderPalette();
    paletteInput.focus();
    const drive = files();
    if (!drive) return;
    if (cachedFileItems?.place === drive.place && Date.now() - cachedFileItems.at < 8_000) {
      if (cachedFileItems.items.length > 0) {
        paletteItems = [...paletteItems, ...cachedFileItems.items];
        renderPalette(true);
      }
      return;
    }
    void drive.list().then(entries => {
      const fileItems: PaletteItem[] = [];
      for (const f of entries) {
        if (f.kind === 'file') {
          fileItems.push({ cat: 'File', icon: 'folder', label: f.path, hint: f.size === undefined ? '' : `${f.size} B`, run: () => void openFileInWorkspace(f.path) });
        }
      }
      cachedFileItems = { place: drive.place, at: Date.now(), items: fileItems };
      if (seq !== paletteSeq || paletteEl.hidden) return;
      if (fileItems.length > 0) {
        paletteItems = [...paletteItems, ...fileItems];
        renderPalette(true);
      }
    }).catch(() => {});
  }

  function closePalette(): void {
    paletteEl.hidden = true;
    $('computer-chassis').inert = false;
    // Back to what had focus (a terminal, a window), else the Search button, else Apps (Search hides on a phone)
    const back = [paletteReturn, $('open-palette'), $('dock-toggle')].find(shown);
    paletteReturn = null;
    (back as HTMLElement | undefined)?.focus({ preventScroll: true });
  }

  $('open-palette').onclick = () => void openPalette();
  paletteEl.addEventListener('click', ev => { if (ev.target === paletteEl) closePalette(); });
  // Escape closes from anywhere inside, also after a click focused a result
  paletteEl.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape' || ev.defaultPrevented) return;
    ev.preventDefault();
    ev.stopPropagation();
    closePalette();
  });
  paletteInput.addEventListener('input', () => { paletteIdx = 0; renderPalette(); });
  paletteInput.addEventListener('keydown', ev => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closePalette(); return; }
    const buttons = paletteList.querySelectorAll('.palette-item');
    if (ev.key === 'ArrowDown') { ev.preventDefault(); paletteIdx = Math.min(buttons.length - 1, paletteIdx + 1); renderPalette(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); paletteIdx = Math.max(0, paletteIdx - 1); renderPalette(); }
    else if (ev.key === 'Enter' && buttons[paletteIdx]) { ev.preventDefault(); buttons[paletteIdx]?.click(); }
  });

  // Ctrl/⌘+K and Alt+1…9 are registered with the other Desktop keys (desktop-a11y.mjs).
  const togglePalette = () => { if (paletteEl.hidden) void openPalette(); else closePalette(); };

  return { updateConfiguration, togglePalette, openPalette };
}
