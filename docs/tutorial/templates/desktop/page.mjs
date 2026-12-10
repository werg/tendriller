import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { buildPageOnSandbox } from '@tendriller/core/sandbox-build';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { createTerminalWidget } from './terminal.mjs';
import { createCanvasAppView } from './canvas-view.mjs';

const $ = id => document.getElementById(id);
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'procs';

const boot = async () => {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await untilLocalOpen();
  const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
  const signInUrl = configuration.serviceOrigin && configuration.pageId
    ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;

  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId: browserProfileId(configuration.applicationId),
    applicationId: configuration.applicationId,
    configuration,
    timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('status').textContent = `Reconnecting in ${Math.ceil(delayMs / 1000)}s…`; },
  });
  const session = attachment.session;
  const tabId = crypto.randomUUID().slice(0, 8);
  let names = null;
  let member = Boolean(session.status?.canAuthor);
  let snapshot = { wm: { layout: 'grid', focusedId: null, windows: {}, list: [], apps: {} }, os: null, procs: {} };
  const canWrite = () => member || Boolean(names?.guestWrites);

  // Per-client ephemeral windows live strictly in this browser tab (0 log writes!)
  const localWindows = new Map();
  let localFocusedId = null;
  // Mounted DOM controllers by window id (preserved across live re-renders so inputs/canvases never lose focus!)
  const mounted = new Map();
  const remotePeers = new Map();

  const desktop = $('desktop');
  const winListEl = $('win-list');
  const winCountEl = $('win-count');
  const presenceEl = $('presence-list');

  const shortWho = () => (names?.displayName || names?.account || tabId).slice(0, 14);

  async function derive(view) {
    const wm = (await view.query('wm', { query: 'wm', arguments: {} }).catch(() => null))
      ?? { layout: 'grid', focusedId: null, windows: {}, list: [], apps: {} };
    const os = await view.query(OS_TOPIC, null).catch(() => null);
    const procState = await view.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null);
    return { wm, os, procs: procState?.procs ?? {} };
  }

  async function wmCommand(name, args) {
    const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'wm_refused');
    await live.refresh();
  }

  async function procSubmit(updates, { attest = 'deferred' } = {}) {
    const op = await session.submit({
      operationId: `proc.${crypto.randomUUID()}`,
      attest,
      updates,
    });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'proc_refused');
    await live.refresh();
  }

  async function forkProcWindow(win) {
    if (!win.pid) return;
    const childPid = `${win.pid.split('-f')[0]}-f${crypto.randomUUID().slice(0, 4)}`;
    const childWinId = `win-${childPid}`;
    await procSubmit([
      { topic: PROCS_TOPIC, command: 'fork', input: { command: 'fork', arguments: { pid: win.pid, childPid } } },
    ], { attest: true });
    await wmCommand('openWindow', {
      id: childWinId,
      title: `${win.kind}:${childPid} (fork of ${win.pid})`,
      kind: win.kind,
      pid: childPid,
    });
  }

  // Ephemeral live peer presence via session.signals (0 log facts)
  const announcePresence = focusedTitle => {
    if (session.signals?.available) {
      void session.signals.send('wm', { kind: 'presence', from: tabId, label: shortWho(), focusedTitle }).catch(() => {});
    }
  };
  if (session.signals?.available) {
    void (async () => {
      try {
        for await (const sig of session.signals.subscribe({ topics: ['wm'] })) {
          const msg = sig?.payload;
          if (!msg || msg.from === tabId) continue;
          if (msg.kind === 'presence') {
            remotePeers.set(msg.from, { label: msg.label ?? msg.from, focusedTitle: msg.focusedTitle ?? '', at: Date.now() });
            renderPresence();
          }
        }
      } catch {}
    })();
  }
  function renderPresence() {
    const now = Date.now();
    const lines = [];
    for (const [id, p] of remotePeers.entries()) {
      if (now - p.at > 30_000) { remotePeers.delete(id); continue; }
      lines.push(`${p.label}${p.focusedTitle ? ` · ${p.focusedTitle}` : ''}`);
    }
    presenceEl.textContent = lines.length ? lines.join('\n') : 'No remote peers yet';
  }

  function activeWindowId(all) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    if (snapshot.wm?.focusedId && all.some(w => w.id === snapshot.wm.focusedId)) return snapshot.wm.focusedId;
    return all.length ? all[all.length - 1].id : null;
  }

  function focusAnyWindow(win) {
    localFocusedId = win.id;
    announcePresence(win.title);
    if (!win.isLocal && canWrite() && snapshot.wm?.focusedId !== win.id) {
      void wmCommand('focusWindow', { id: win.id }).catch(() => {});
    }
    syncWindows();
  }

  function mountShellBody(win, body, publishBtn) {
    let cwd = '/mnt/shared';
    let branch = null;
    const ensureBranch = async () => {
      if (!branch) branch = await session.branch({ domain: 'os' });
      return branch;
    };
    const updatePublishBadge = () => {
      if (!publishBtn) return;
      const n = branch?.pending?.length ?? 0;
      publishBtn.hidden = !win.isLocal || n === 0;
      publishBtn.textContent = `Publish (${n})`;
    };
    if (publishBtn) {
      publishBtn.onclick = async () => {
        if (!branch || branch.pending.length === 0) return;
        publishBtn.disabled = true;
        try {
          const ops = await branch.publish({ attest: true });
          for (const op of ops) await op.materialized();
          term.appendBlock({ text: '\x1b[32m✓ Published local branch writes to shared log.\x1b[0m' });
          await live.refresh();
        } catch (err) {
          term.appendBlock({ text: `Publish failed: ${err?.message ?? err}`, error: true });
        } finally {
          publishBtn.disabled = false;
          updatePublishBadge();
        }
      };
    }
    const term = createTerminalWidget(body, {
      mode: 'shell',
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      placeholder: win.isLocal ? 'Local branch shell (0 shared facts)…' : 'Shared os/desktop shell…',
      prompt: () => `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
      onComplete: async prefix => {
        const lastSpace = prefix.lastIndexOf(' ');
        const token = prefix.slice(lastSpace + 1);
        const candidates = new Set(['ls', 'cat', 'echo', 'mkdir', 'pwd', 'cd', 'git', 'chronolog', 'clear', 'help']);
        for (const name of Object.keys(snapshot.os?.packages ?? {})) candidates.add(name);
        try {
          const view = await session.readView();
          try {
            const vfsPath = cwd.startsWith('/mnt') ? (cwd.slice(4) || '/') : '/';
            const listed = await view.query('vfs', { query: 'readdir', arguments: { path: vfsPath } }).catch(() => null);
            for (const entry of listed?.entries ?? []) candidates.add(entry.name);
          } finally { view.release?.(); }
        } catch {}
        return [...candidates].filter(c => c.startsWith(token)).sort().slice(0, 12);
      },
      onSubmit: async raw => {
        const cmd = raw.trim();
        if (cmd === 'cd' || cmd.startsWith('cd ')) {
          const target = cmd.slice(2).trim() || '/mnt/shared';
          cwd = target.startsWith('/') ? target : `${cwd.replace(/\/$/u, '')}/${target}`;
          term.appendBlock({ command: cmd, text: cwd, meta: 'cwd' });
          return;
        }
        const updates = [
          { topic: OS_TOPIC, command: 'run', input: { command: { cmd, cwd } } },
          { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: OS_TOPIC } } },
        ];
        if (win.isLocal) {
          const b = await ensureBranch();
          const res = await b.submit({ updates });
          const osState = res.states?.[OS_TOPIC];
          const latest = Array.isArray(osState?.results) ? osState.results[osState.results.length - 1] : null;
          const out = latest?.result ?? null;
          const ok = Boolean(res.accepted);
          if (out?.cwd) cwd = out.cwd;
          term.appendBlock({
            command: cmd,
            text: ok ? (`${out?.stdout ?? ''}${out?.stderr ?? ''}` || '(ok)') : (res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'refused'),
            error: !ok || out?.exitCode !== 0,
            meta: `local branch · pending ${b.pending.length}`,
          });
          updatePublishBadge();
          return;
        }
        // Shared shell: preview on ephemeral branch first; auto-skip log write if VFS root is unchanged!
        const probe = await session.branch({ domain: 'os' });
        try {
          const beforeVfs = await probe.query('vfs', null).catch(() => null);
          const res = await probe.submit({ updates });
          const afterVfs = await probe.query('vfs', null).catch(() => null);
          const osState = res.states?.[OS_TOPIC];
          const latest = Array.isArray(osState?.results) ? osState.results[osState.results.length - 1] : null;
          const out = latest?.result ?? null;
          if (out?.cwd) cwd = out.cwd;
          const mutated = beforeVfs?.rootHash !== afterVfs?.rootHash || beforeVfs?.root !== afterVfs?.root;
          if (!mutated || !res.accepted) {
            term.appendBlock({
              command: cmd,
              text: res.accepted ? (`${out?.stdout ?? ''}${out?.stderr ?? ''}` || '(ok)') : (res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'refused'),
              error: !res.accepted || out?.exitCode !== 0,
              meta: 'ephemeral · 0 facts',
            });
            return;
          }
        } finally {
          await probe.close().catch(() => {});
        }
        const op = await session.submit({
          domain: 'os',
          operationId: `shell.${crypto.randomUUID()}`,
          attest: 'deferred',
          updates,
        });
        const done = await op.materialized();
        await live.refresh();
        const found = (snapshot.os?.results ?? []).at(-1)?.result ?? null;
        if (found?.cwd) cwd = found.cwd;
        term.appendBlock({
          command: cmd,
          text: done.outcome === 'accepted' ? (`${found?.stdout ?? ''}${found?.stderr ?? ''}` || '(ok)') : (done.rejectionCode ?? 'refused'),
          error: done.outcome !== 'accepted' || found?.exitCode !== 0,
          meta: 'shared fact',
        });
      },
    });
    term.appendBlock({
      text: win.isLocal
        ? '\x1b[36mEphemeral local-branch shell (0 shared log facts until Publish). Try: ls /mnt/shared, chronolog pkg\x1b[0m'
        : '\x1b[33mShared Wasm OS shell (read-only commands run ephemerally; writes commit atomically).\x1b[0m',
    });
    return {
      update() {},
      destroy() { if (branch) void branch.close().catch(() => {}); },
    };
  }

  function mountTuiBody(win, body) {
    const term = createTerminalWidget(body, {
      mode: 'tui',
      historyKey: `desktop-tui:${configuration.pageId}:${win.pid}`,
      placeholder: 'Type interactive TUI command (help, set k v, calc 6 * 7, count, theme cyan)…',
      prompt: () => `${win.pid}>`,
      onInterrupt: async () => {
        await procSubmit([
          { topic: PROCS_TOPIC, command: 'signal', input: { command: 'signal', arguments: { pid: win.pid, signal: 'SIGINT', step: true } } },
        ]).catch(() => {});
      },
      onSubmit: async line => {
        await procSubmit([
          { topic: PROCS_TOPIC, command: 'deliver', input: { command: 'deliver', arguments: { pid: win.pid, kind: 'stdin', data: `${line}\n`, step: true } } },
        ]);
      },
    });
    let lastLen = -1;
    return {
      update() {
        const proc = snapshot.procs?.[win.pid];
        if (!proc) return;
        const text = proc.stdout ?? '';
        if (text.length !== lastLen) {
          lastLen = text.length;
          term.setAnsiText(text);
        }
      },
      destroy() {},
    };
  }

  function mountCanvasBody(win, body) {
    const view = createCanvasAppView(body, {
      authorLabel: shortWho(),
      onAction: async action => {
        await procSubmit([
          { topic: PROCS_TOPIC, command: 'deliver', input: { command: 'deliver', arguments: { pid: win.pid, kind: 'message', data: JSON.stringify(action), step: true } } },
        ]);
      },
    });
    return {
      update() {
        const proc = snapshot.procs?.[win.pid];
        if (proc?.frame) view.update(proc.frame, proc);
      },
      destroy() {},
    };
  }

  function mountEditorBody(win, body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const row = document.createElement('div');
    row.className = 'pane-row';
    const pathIn = document.createElement('input');
    pathIn.value = win.path || '/shared/app/page.tsx';
    pathIn.style.flex = '1';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button'; loadBtn.textContent = 'Load';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.textContent = 'Save';
    const buildBtn = document.createElement('button');
    buildBtn.type = 'button'; buildBtn.className = 'primary'; buildBtn.textContent = 'Build (Oxc Wasm)';
    row.append(pathIn, loadBtn, saveBtn, buildBtn);

    const area = document.createElement('textarea');
    area.className = 'code-area';
    area.value = [
      ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
      'const label: string = "Hello from Desktop Oxc Wasm!";',
      'document.body.innerHTML = `<h2 style="font-family:sans-serif;color:#0f172a">${label} (liveView=${typeof createLiveView})</h2>`;',
    ].join('\n');

    const status = document.createElement('div');
    status.className = 'cterm-meta';
    status.textContent = 'Edit TypeScript on /mnt and click Build (Oxc Wasm).';

    const preview = document.createElement('iframe');
    preview.hidden = true;
    preview.sandbox = 'allow-scripts allow-same-origin';
    preview.style.cssText = 'width:100%;height:78px;border:1px solid var(--line);border-radius:8px;background:#fff';

    const ensureVfsDirs = async dirPath => {
      const parts = dirPath.split('/').filter(Boolean);
      let acc = '';
      for (const part of parts) {
        acc += `/${part}`;
        await (await session.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: acc } })).materialized().catch(() => {});
      }
    };

    loadBtn.onclick = async () => {
      const view = await session.readView();
      try {
        const res = await view.query('vfs', { query: 'readRange', arguments: { path: pathIn.value.trim(), encoding: 'utf8' } });
        area.value = res?.text ?? '';
        status.textContent = `Loaded ${pathIn.value.trim()}`;
      } catch (e) { status.textContent = `Load error: ${e?.message ?? e}`; }
      finally { view.release?.(); }
    };
    const saveCurrent = async () => {
      const p = pathIn.value.trim();
      const dir = p.slice(0, p.lastIndexOf('/')) || '/';
      if (dir !== '/') await ensureVfsDirs(dir);
      await (await session.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: p, text: area.value, mediaType: 'text/plain' } })).materialized();
      status.textContent = `Saved ${p}`;
    };
    saveBtn.onclick = () => void saveCurrent();
    buildBtn.onclick = async () => {
      buildBtn.disabled = true;
      status.textContent = 'Compiling with /pkg/tendril-build (Oxc Wasm)…';
      try {
        await saveCurrent();
        const p = pathIn.value.trim();
        const dir = p.slice(0, p.lastIndexOf('/')) || '/shared/app';
        const entry = p.slice(p.lastIndexOf('/') + 1) || 'page.tsx';
        await (await session.write('vfs', 'writeFile', {
          command: 'writeFile',
          arguments: { path: `${dir}/index.html`, text: '<!doctype html><html><body><script type="module" src="./page.mjs"></script></body></html>', mediaType: 'text/html' },
        })).materialized();
        await (await session.write('vfs', 'writeFile', {
          command: 'writeFile',
          arguments: { path: `${dir}/tendril.json`, text: JSON.stringify({ entry, html: 'index.html' }, null, 2), mediaType: 'application/json' },
        })).materialized();
        const built = await buildPageOnSandbox(session, {
          topic: OS_TOPIC,
          domain: 'os',
          pageDir: `/mnt${dir}`,
          outDir: `/mnt${dir}/dist`,
          preview: true,
          minify: true,
        });
        if (!built.ok) {
          status.textContent = `Build failed (${built.stage ?? 'build'}): ${built.stderr || built.stdout}`;
        } else {
          status.textContent = `Built ${built.totalBytes} B · ${built.treeRoot.slice(0, 24)}…`;
          const dec = new TextDecoder();
          const byPath = new Map((built.entries ?? []).map(e => [e.path, dec.decode(e.bytes)]));
          const html = byPath.get('index.html') ?? '';
          const js = (byPath.get('page.mjs') ?? '').replaceAll('</script>', '<\\/script>');
          preview.srcdoc = html.replace(/<script\s+type="module"\s+src="\.\/page\.mjs"\s*><\/script>/u, `<script type="module">\n${js}\n</script>`);
          preview.hidden = false;
        }
      } catch (e) { status.textContent = `Build error: ${e?.message ?? e}`; }
      finally { buildBtn.disabled = false; }
    };

    pad.append(row, area, status, preview);
    body.replaceChildren(pad);
    return { update() {}, destroy() {} };
  }

  function mountProcsBody(body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const table = document.createElement('table');
    table.className = 'proc-table';
    table.innerHTML = '<thead><tr><th>PID</th><th>Status</th><th>Step</th><th>Wait</th><th>Actions</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody');
    pad.append(table);
    body.replaceChildren(pad);
    return {
      update() {
        const procs = Object.values(snapshot.procs ?? {});
        const rows = procs.map(p => {
          const tr = document.createElement('tr');
          tr.innerHTML = `<td>${p.pid}</td><td>${p.status}</td><td>${p.step ?? 0}</td><td>${p.waitReason ?? '—'}</td><td></td>`;
          const cell = tr.lastElementChild;
          if (p.status === 'suspended' || p.status === 'running') {
            const forkBtn = document.createElement('button');
            forkBtn.type = 'button'; forkBtn.textContent = 'Fork';
            forkBtn.onclick = () => void forkProcWindow({ pid: p.pid, kind: p.frame ? 'canvas' : 'tui' });
            const killBtn = document.createElement('button');
            killBtn.type = 'button'; killBtn.textContent = 'Kill';
            killBtn.onclick = () => void procSubmit([
              { topic: PROCS_TOPIC, command: 'kill', input: { command: 'kill', arguments: { pid: p.pid } } },
            ]);
            cell.append(forkBtn, ' ', killBtn);
          }
          return tr;
        });
        tbody.replaceChildren(...rows);
      },
      destroy() {},
    };
  }

  function syncWindows() {
    const all = [
      ...(snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false })),
      ...[...localWindows.values()].map(w => ({ ...w, isLocal: true })),
    ];
    const layout = snapshot.wm?.layout === 'focus' ? 'focus' : 'grid';
    const focused = activeWindowId(all);
    desktop.classList.toggle('layout-focus', layout === 'focus');
    $('layout-toggle').textContent = layout === 'focus' ? 'Layout: Focus' : 'Layout: Split';
    $('empty-hint').hidden = all.length > 0;
    winCountEl.textContent = String(all.length);

    // Render sidebar window switcher list
    const navNodes = all.map(win => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `win-nav-item ${win.isLocal ? 'local' : 'shared'}${win.id === focused ? ' active' : ''}`;
      btn.dataset.navWinId = win.id;
      const dot = document.createElement('span');
      dot.className = `win-nav-dot ${win.isLocal ? 'local' : 'shared'}`;
      const label = document.createElement('span');
      label.className = 'win-nav-label';
      label.textContent = win.title;
      btn.append(dot, label);
      btn.onclick = () => focusAnyWindow(win);
      return btn;
    });
    winListEl.replaceChildren(...navNodes);

    const activeIds = new Set(all.map(w => w.id));
    for (const [id, entry] of mounted.entries()) {
      if (!activeIds.has(id)) {
        entry.controller.destroy?.();
        entry.el.remove();
        mounted.delete(id);
      }
    }

    for (const win of all) {
      let entry = mounted.get(win.id);
      if (!entry) {
        const el = document.createElement('section');
        el.className = `wm-window ${win.isLocal ? 'local' : 'shared'}`;
        el.dataset.winId = win.id;
        el.dataset.winKind = win.kind;
        if (win.pid) el.dataset.pid = win.pid;
        el.addEventListener('pointerdown', () => {
          if (localFocusedId !== win.id) focusAnyWindow(win);
        }, true);

        const titlebar = document.createElement('div');
        titlebar.className = 'wm-titlebar';
        const titleSpan = document.createElement('span');
        titleSpan.className = 'wm-title';
        titleSpan.textContent = win.title;
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal ? 'local' : 'shared';

        let publishBtn = null;
        if (win.isLocal && win.kind === 'terminal') {
          publishBtn = document.createElement('button');
          publishBtn.type = 'button';
          publishBtn.className = 'primary';
          publishBtn.hidden = true;
          publishBtn.dataset.action = 'publish';
        }
        let forkBtn = null;
        if (!win.isLocal && (win.kind === 'tui' || win.kind === 'canvas') && win.pid) {
          forkBtn = document.createElement('button');
          forkBtn.type = 'button';
          forkBtn.textContent = 'Fork';
          forkBtn.dataset.action = 'fork';
          forkBtn.title = 'O(1) CoW fork this live Wasm process into a new window';
          forkBtn.onclick = () => void forkProcWindow(win);
        }
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.dataset.action = 'close';
        closeBtn.onclick = () => {
          if (win.isLocal) {
            localWindows.delete(win.id);
            if (localFocusedId === win.id) localFocusedId = null;
            syncWindows();
            renderStatus();
          } else {
            void wmCommand('closeWindow', { id: win.id }).catch(() => {});
          }
        };

        titlebar.append(titleSpan, badge, ...(publishBtn ? [publishBtn] : []), ...(forkBtn ? [forkBtn] : []), closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.kind === 'terminal') controller = mountShellBody(win, body, publishBtn);
        else if (win.kind === 'tui') controller = mountTuiBody(win, body);
        else if (win.kind === 'canvas') controller = mountCanvasBody(win, body);
        else if (win.kind === 'editor') controller = mountEditorBody(win, body);
        else controller = mountProcsBody(body);

        entry = { el, titleSpan, controller };
        mounted.set(win.id, entry);
      }

      entry.el.classList.toggle('focused', win.id === focused);
      entry.el.hidden = layout === 'focus' && win.id !== focused;
      entry.titleSpan.textContent = win.title;
      entry.controller.update?.(win);
    }
  }

  function renderStatus() {
    const statusEl = $('status');
    const signed = member || Boolean(names?.signedIn);
    if (!signed && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(a, ' · read-only');
    } else {
      const procCount = Object.keys(snapshot.procs ?? {}).length;
      const winCount = (snapshot.wm?.list?.length ?? 0) + localWindows.size;
      statusEl.textContent = `${shortWho()} · ${winCount} win · ${procCount} proc${procCount === 1 ? '' : 's'}`;
    }
    const disabled = !canWrite();
    $('open-shared-shell').disabled = disabled;
    $('open-tui').disabled = disabled || !snapshot.wm?.apps?.['tui-repl'];
    $('open-canvas').disabled = disabled || !snapshot.wm?.apps?.['canvas-paint'];
    $('open-editor').disabled = disabled;
    $('layout-toggle').disabled = disabled;
  }

  // Launcher buttons
  $('open-local-shell').onclick = () => {
    const id = `local-sh-${crypto.randomUUID().slice(0, 6)}`;
    localWindows.set(id, { id, title: 'shell (ephemeral local branch)', kind: 'terminal' });
    localFocusedId = id;
    syncWindows();
    renderStatus();
  };
  $('open-shared-shell').onclick = () => {
    const id = `sh-${crypto.randomUUID().slice(0, 6)}`;
    localFocusedId = id;
    void wmCommand('openWindow', { id, title: 'shell (os/desktop)', kind: 'terminal' });
  };
  $('open-tui').onclick = async () => {
    const appSpec = snapshot.wm?.apps?.['tui-repl'];
    if (!appSpec) return;
    const pid = `tui-${crypto.randomUUID().slice(0, 5)}`;
    const id = `win-${pid}`;
    localFocusedId = id;
    await procSubmit([{
      topic: PROCS_TOPIC,
      command: 'spawn',
      input: {
        command: 'spawn',
        arguments: {
          pid,
          descriptorRef: appSpec.descriptorRef,
          lifecycle: 'resident',
          tty: { cols: 80, rows: 24, raw: true },
          halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
          permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
          entry: '_start',
          wasi: true,
        },
      },
    }], { attest: true });
    await wmCommand('openWindow', { id, title: `tui:${pid}`, kind: 'tui', pid });
  };
  $('open-canvas').onclick = async () => {
    const appSpec = snapshot.wm?.apps?.['canvas-paint'];
    if (!appSpec) return;
    const pid = `canvas-${crypto.randomUUID().slice(0, 5)}`;
    const id = `win-${pid}`;
    localFocusedId = id;
    await procSubmit([{
      topic: PROCS_TOPIC,
      command: 'spawn',
      input: {
        command: 'spawn',
        arguments: {
          pid,
          descriptorRef: appSpec.descriptorRef,
          lifecycle: 'resident',
          halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
          permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
          entry: '_start',
          wasi: true,
        },
      },
    }], { attest: true });
    await wmCommand('openWindow', { id, title: `canvas:${pid}`, kind: 'canvas', pid });
  };
  $('open-editor').onclick = () => {
    const id = `ed-${crypto.randomUUID().slice(0, 6)}`;
    localFocusedId = id;
    void wmCommand('openWindow', { id, title: 'Code & Build (Oxc Wasm)', kind: 'editor', path: '/shared/app/page.tsx' });
  };
  $('open-procs').onclick = () => {
    const id = 'local-procs';
    localWindows.set(id, { id, title: 'Process Manager (procs)', kind: 'procs' });
    localFocusedId = id;
    syncWindows();
    renderStatus();
  };
  $('layout-toggle').onclick = () => {
    const next = snapshot.wm?.layout === 'focus' ? 'grid' : 'focus';
    void wmCommand('setLayout', { layout: next });
  };

  const live = createLiveView(session, derive, {
    onError(err) { $('status').textContent = `Sync error: ${err?.message ?? err}`; },
  });
  live.subscribe(snap => {
    if (snap?.value) {
      snapshot = snap.value;
      syncWindows();
      renderStatus();
    }
  });

  session.onStatus?.(st => {
    member = Boolean(st?.canAuthor);
    renderStatus();
  });

  if (session.extensions?.call) {
    session.extensions.call('name.state', []).then(state => {
      names = state;
      renderStatus();
    }).catch(() => {});
  }
  syncWindows();
  renderStatus();
  await live.refresh();
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
