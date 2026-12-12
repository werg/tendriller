const $ = id => document.getElementById(id);

export function closeDesktopDock() {
  $('sidebar').classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

export function mountDesktopDock({ configuration, os, canWrite, launchProcApp, launchDemoWorkspace,
  wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError = () => {},
  openConnectAgent = () => {},
  getTour, setTour, setFocused, getWindows, getSnapshot, onFullscreenToggle = () => {}, toggleLayout, toggleFollow }) {
  $('open-studio').onclick = () => {
    setTour(false);
    if (!canWrite()) {
      openLocalWorkspaceApp('local-agent-studio', 'Agent Studio (Local Preview)', 'agent-studio');
      return;
    }
    const id = 'win-agent-studio';
    setFocused(id);
    void wmCommand('openWindow', { id, title: 'Agent Studio (Live Edits & Preview)', kind: 'agent-studio' }).catch(reportError);
  };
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
  if ($('open-packages')) $('open-packages').onclick = () => { setTour(false); openLocalWorkspaceApp('local-packages', 'Packages & Build Studio', 'packages'); };
  if ($('open-build-studio')) $('open-build-studio').onclick = () => { setTour(false); openLocalWorkspaceApp('local-packages', 'Packages & Build Studio', 'packages'); };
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
  if (typeof window !== 'undefined') window.__tendrilOpenForks = openForksGallery;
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
  // Show live count of announced community forks on the topbar button.
  if (configuration?.page_url && $('open-forks')) {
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
  $('layout-toggle').onclick = () => {
    toggleLayout();
  };
  $('follow-toggle').onclick = toggleFollow;
  const setExpanded = expanded => {
    document.body.classList.toggle('deck-expanded', expanded);
    if ($('expand-deck')) $('expand-deck').textContent = expanded ? 'Exit Full ⤡' : 'Full Screen ⤢';
    if ($('intro-expand-deck')) $('intro-expand-deck').textContent = expanded ? 'Exit Full ⤡' : 'Full Screen ⤢';
    onFullscreenToggle(expanded);
  };
  if ($('open-tour')) {
    $('open-tour').onclick = () => {
      setExpanded(false);
      $('overview')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
  if ($('close-tour')) {
    $('close-tour').onclick = () => {
      setTour(false);
      syncWindows();
      $('computer-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
  if ($('expand-deck')) $('expand-deck').onclick = () => setExpanded(!document.body.classList.contains('deck-expanded'));
  if ($('intro-expand-deck')) $('intro-expand-deck').onclick = () => setExpanded(!document.body.classList.contains('deck-expanded'));
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && document.body.classList.contains('deck-expanded') && $('cmd-palette')?.hidden) {
      if (document.activeElement?.closest('.wm-window[data-win-kind="tui"]')) return;
      setExpanded(false);
    }
  });
  const triggerDemo = () => {
    $('computer-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    void launchDemoWorkspace();
  };
  if ($('launch-demo')) $('launch-demo').onclick = triggerDemo;
  if ($('deck-launch-demo')) $('deck-launch-demo').onclick = triggerDemo;
  if ($('deck-open-shell')) $('deck-open-shell').onclick = () => $('open-local-shell')?.click();
  if ($('tour-palette')) $('tour-palette').onclick = () => void openPalette();
  for (const card of document.querySelectorAll('[data-quick-exp]')) {
    card.addEventListener('click', () => {
      const target = card.getAttribute('data-quick-exp');
      $('computer-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const wins = getWindows();
      if (target === 'connect') {
        openConnectAgent();
      } else if (target === 'pi') {
        const existing = wins.find(w => w.appName === 'pi');
        if (existing) focusAnyWindow(existing);
        else $('open-pi')?.click();
      } else if (target === 'packages') {
        $('open-packages')?.click();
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
      } else if (target === 'studio') {
        $('open-studio')?.click();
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
    const items = [...document.querySelectorAll('#sidebar button[id^="open-"], #open-forks, #open-connect-agent, #launch-demo, #layout-toggle, #follow-toggle')]
      .filter(button => !button.hidden && !button.disabled)
      .map(button => ({
        cat: 'App',
        label: button.querySelector('span:first-child')?.textContent?.trim() || button.textContent.trim(),
        hint: button.querySelector('.app-tag')?.textContent?.trim() || '',
        run: () => button.click(),
      }));
    const allWins = getWindows();
    allWins.forEach((w, idx) => {
      items.push({ cat: 'Window', label: w.title, hint: idx < 9 ? `Alt+${idx + 1}` : w.kind, run: () => focusAnyWindow(w) });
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

}
