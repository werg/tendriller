import { openWelcome, closeWelcome } from './desktop-shell.mjs';
import { displayTitle } from './desktop-icons.mjs';

const $ = id => document.getElementById(id);

export function closeDesktopDock() {
  $('sidebar').classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

export function mountDesktopDock({ getOs, canWrite, launchProcApp, launchDemoWorkspace,
  wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError = () => {},
  openConnectAgent = () => {},
  getTour, setTour, setFocused, getWindows, getSnapshot, onFullscreenToggle = () => {}, toggleLayout, toggleFollow }) {
  $('open-data').onclick = () => void launchProcApp('data-explorer', { kind: 'view' });
  $('open-local-shell').onclick = () => {
    setTour(false);
    openLocalWorkspaceApp(`local-sh-${crypto.randomUUID().slice(0, 6)}`, 'Private Shell', 'terminal');
  };
  $('open-shared-shell').onclick = () => {
    setTour(false);
    const id = `sh-${crypto.randomUUID().slice(0, 6)}`;
    setFocused(id);
    void wmCommand('openWindow', { id, title: 'Shared Shell', kind: 'terminal' }).catch(reportError);
  };
  $('open-tui').onclick = () => void launchProcApp('tui-repl', { kind: 'tui', tty: { cols: 72, rows: 15, raw: true } });
  $('open-tui-edit').onclick = () => void launchProcApp('tui-edit', { kind: 'tui', tty: { cols: 72, rows: 15, raw: true } });
  if ($('open-kilo')) $('open-kilo').onclick = () => void launchProcApp('kilo', { kind: 'tui', tty: { cols: 72, rows: 15, raw: true }, args: ['kilo', '/mnt/shared/notes.txt'] });
  if ($('open-pi')) $('open-pi').onclick = () => void launchProcApp('pi', { kind: 'tui', tty: { cols: 72, rows: 16, raw: true }, args: ['pi', '/mnt/shared'] });
  if ($('open-files')) $('open-files').onclick = () => { setTour(false); openLocalWorkspaceApp('local-files', 'File Explorer', 'file-explorer'); };
  $('open-canvas').onclick = () => void launchProcApp('canvas-paint', { kind: 'canvas' });
  $('open-life').onclick = () => void launchProcApp('life-sim', { kind: 'canvas' });
  if ($('open-chip8')) $('open-chip8').onclick = () => void launchProcApp('chip8', { kind: 'canvas' });
  if ($('open-calc')) $('open-calc').onclick = () => void launchProcApp('calc-grid', { kind: 'canvas' });
  if ($('open-diagram')) $('open-diagram').onclick = () => void launchProcApp('canvas-diagram', { kind: 'canvas' });
  $('open-sqlite').onclick = () => { setTour(false); openLocalWorkspaceApp('local-sqlite', 'SQLite Studio', 'sqlite-studio'); };
  $('open-git').onclick = () => { setTour(false); openLocalWorkspaceApp('local-git', 'Git History', 'git-viewer'); };
  $('open-markdown').onclick = () => { setTour(false); void openFileInWorkspace('/shared/notes.txt'); };
  $('open-editor').onclick = () => {
    setTour(false);
    const id = `ed-${crypto.randomUUID().slice(0, 6)}`;
    setFocused(id);
    void wmCommand('openWindow', { id, title: 'Code & Build (Oxc Wasm)', kind: 'editor', path: '/shared/app/page.tsx' }).catch(reportError);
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
    if (event.target.closest('button[id^="open-"]')) closeDesktopDock();
  });
  $('dock-toggle').onclick = () => {
    const open = $('sidebar').classList.toggle('dock-open');
    $('dock-toggle').setAttribute('aria-expanded', String(open));
  };
  if ($('open-js-repl')) $('open-js-repl').onclick = () => {
    setTour(false);
    closeDesktopDock();
    openLocalWorkspaceApp(`local-js-${crypto.randomUUID().slice(0, 5)}`, 'QuickJS Shell (/pkg/js)', 'terminal', {
      banner: '\x1b[33mQuickJS-NG Wasm (/pkg/js). Try: js -e "console.log(6 * 7)"  or  echo "1+2" | js -i\x1b[0m',
    });
  };
  if ($('open-py-repl')) $('open-py-repl').onclick = () => {
    setTour(false);
    closeDesktopDock();
    openLocalWorkspaceApp(`local-py-${crypto.randomUUID().slice(0, 5)}`, 'Python Wasm Shell (/pkg/py)', 'terminal', {
      banner: '\x1b[32mPython Wasm (/pkg/py). Try: py -c "print([x*x for x in range(6)])"  or  echo "2+2" | py -i\x1b[0m',
    });
  };
  function updateConfiguration(configuration) {
    if (!configuration?.page_url || !$('open-forks')) return;
    fetch(new URL('_tendril/forks', configuration.page_url), { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        const n = Array.isArray(data?.forks) ? data.forks.length : 0;
        if (n > 0 && $('open-forks')) $('open-forks').textContent = `Remix Workspace (${n})`;
      })
      .catch(() => {});
  }
  $('open-procs').onclick = () => {
    setTour(false);
    openLocalWorkspaceApp('local-procs', 'Process Manager', 'procs');
  };
  $('follow-toggle').onclick = toggleFollow;
  // The page already fills the window; full screen hides the browser too.
  document.addEventListener('fullscreenchange', () => {
    const on = Boolean(document.fullscreenElement);
    $('expand-deck').title = on ? 'Exit full screen' : 'Full screen';
    $('expand-deck').setAttribute('aria-pressed', String(on));
    onFullscreenToggle(on);
  });
  $('expand-deck').onclick = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void document.documentElement.requestFullscreen?.().catch(reportError);
  };
  $('open-tour').onclick = () => {
    setTour(false);
    if ($('welcome').hidden) openWelcome(); else closeWelcome();
  };
  const triggerDemo = () => {
    closeWelcome();
    void launchDemoWorkspace();
  };
  if ($('launch-demo')) $('launch-demo').onclick = triggerDemo;
  if ($('deck-launch-demo')) $('deck-launch-demo').onclick = triggerDemo;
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
      } else if (target === 'canvas') {
        const existing = wins.find(w => w.appName === 'canvas-paint');
        if (existing) focusAnyWindow(existing);
        else $('open-canvas')?.click();
      } else if (target === 'life') {
        const existing = wins.find(w => w.appName === 'life-sim');
        if (existing) focusAnyWindow(existing);
        else $('open-life')?.click();
      } else if (target === 'shell') {
        if (canWrite() && $('app-scope')?.value === 'shared') $('open-shared-shell')?.click();
        else $('open-local-shell')?.click();
      }
    });
  }
  if ($('demo-lock-toggle')) {
    $('demo-lock-toggle').onclick = () => void wmCommand('setDemoLock', { lockLiveApp: !getSnapshot().wm?.demoLock }).catch(reportError);
  }
  if ($('demo-reset')) {
    $('demo-reset').onclick = () => void wmCommand('resetDemo', {}).catch(reportError);
  }

  // --- Quick Command Palette (Ctrl+K / Cmd+K) & Ctrl/Cmd+1..9 window switcher ---
  const paletteEl = $('cmd-palette');
  const paletteInput = $('palette-input');
  const paletteList = $('palette-list');
  let paletteItems = [];
  let paletteIdx = 0;

  let paletteSeq = 0;

  function buildStaticPaletteItems() {
    const items = [...document.querySelectorAll('#sidebar .dock-grid > button[id^="open-"]')]
      .filter(button => !button.hidden && !button.disabled)
      .map(button => ({
        cat: 'App',
        label: button.querySelector('.app-name')?.textContent?.trim() || button.textContent.trim(),
        hint: button.closest('.drawer-cat')?.querySelector('h3')?.textContent?.replace(/\s*\d+$/u, '').trim() || '',
        run: () => button.click(),
      }));
    items.push({ cat: 'Help', label: 'Welcome to Chronolog OS', hint: '', run: () => openWelcome() });
    const allWins = getWindows();
    allWins.forEach((w, idx) => {
      items.push({ cat: 'Window', label: displayTitle(w), hint: idx < 9 ? `Alt+${idx + 1}` : w.kind, run: () => focusAnyWindow(w) });
    });
    return items;
  }

  function renderPalette() {
    const q = paletteInput.value.trim().toLowerCase();
    const filtered = q
      ? paletteItems.filter(i => `${i.cat} ${i.label} ${i.hint}`.toLowerCase().includes(q))
      : paletteItems;
    paletteIdx = Math.max(0, Math.min(paletteIdx, filtered.length - 1));
    paletteList.replaceChildren(...filtered.slice(0, 24).map((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `palette-item${idx === paletteIdx ? ' selected' : ''}`;
      const cat = document.createElement('span');
      cat.className = 'palette-cat';
      cat.textContent = item.cat;
      const lbl = document.createElement('span');
      lbl.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'palette-hint';
      hint.textContent = item.hint;
      btn.append(cat, lbl, hint);
      btn.onclick = () => { closePalette(); item.run(); };
      return btn;
    }));
  }

  function openPalette() {
    const seq = ++paletteSeq;
    paletteEl.hidden = false;
    paletteInput.value = '';
    paletteIdx = 0;
    paletteItems = buildStaticPaletteItems();
    renderPalette();
    paletteInput.focus();
    const os = getOs();
    if (!os) return;
    void os.tree('/shared').walk(3).then(files => {
      if (seq !== paletteSeq || paletteEl.hidden) return;
      const fileItems = [];
      for (const f of files) {
        if (f.kind === 'file') {
          fileItems.push({ cat: 'File', label: f.path, hint: `${f.size} B`, run: () => void openFileInWorkspace(f.path) });
        }
      }
      if (fileItems.length > 0) {
        paletteItems = [...paletteItems, ...fileItems];
        renderPalette();
      }
    }).catch(() => {});
  }

  function closePalette() {
    paletteEl.hidden = true;
    $('open-palette').focus();
  }

  $('open-palette').onclick = () => void openPalette();
  paletteEl.addEventListener('click', ev => { if (ev.target === paletteEl) closePalette(); });
  paletteInput.addEventListener('input', () => { paletteIdx = 0; renderPalette(); });
  paletteInput.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { ev.preventDefault(); closePalette(); return; }
    const buttons = paletteList.querySelectorAll('.palette-item');
    if (ev.key === 'ArrowDown') { ev.preventDefault(); paletteIdx = Math.min(buttons.length - 1, paletteIdx + 1); renderPalette(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); paletteIdx = Math.max(0, paletteIdx - 1); renderPalette(); }
    else if (ev.key === 'Enter' && buttons[paletteIdx]) { ev.preventDefault(); buttons[paletteIdx].click(); }
  });

  window.addEventListener('keydown', ev => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      if (paletteEl.hidden) void openPalette();
      else closePalette();
      return;
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && /^[1-9]$/u.test(ev.key)) {
      const idx = Number(ev.key) - 1;
      const allWins = getWindows();
      if (allWins[idx]) {
        ev.preventDefault();
        focusAnyWindow(allWins[idx]);
      }
    }
  });

  return { updateConfiguration };
}
