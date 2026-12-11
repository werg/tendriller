import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';

export function desktopProcessViews({ session, pageId, tabId, shortWho, canWrite, isFocused, procOf, jobFor, refreshFor, scrubberFor }) {
  function mountTuiBody(win, body) {
    let keyBuf = '';
    let keyTimer = null;
    let flushing = false;
    const flushRawKeys = async () => {
      if (flushing) return;
      if (!keyBuf || scrubber.historical) { keyBuf = ''; return; }
      flushing = true;
      try {
        while (keyBuf && !scrubber.historical) {
          const chunk = keyBuf;
          keyBuf = '';
          clearTimeout(keyTimer);
          keyTimer = null;
          await jobFor(win).deliver(win.pid, { kind: 'stdin', data: chunk, step: true }).catch(() => {});
          await refreshFor(win);
        }
      } finally {
        flushing = false;
      }
    };
    let scrubber;
    const isRawTui = win.appName === 'tui-edit' || win.appName === 'kilo';
    let lastResizeSent = '';
    const syncTtySize = ({ force = false } = {}) => {
      if (scrubber?.historical || (!win.isLocal && !canWrite())) return;
      if (!force && !isFocused(win.id)) return;
      const { cols, rows } = term.getSize?.() ?? {};
      if (!cols || !rows) return;
      const cur = procOf(win)?.tty;
      if (cur && cur.cols === cols && cur.rows === rows) return;
      const key = `${cols}x${rows}:${procOf(win)?.step ?? 0}`;
      if (key === lastResizeSent) return;
      lastResizeSent = key;
      void jobFor(win).resize(win.pid, cols, rows, { step: true }).then(() => refreshFor(win)).catch(() => {});
    };
    const term = createTerminalWidget(body, {
      mode: isRawTui ? 'tui' : 'shell',
      rawKeys: isRawTui,
      historyKey: `desktop-tui:${pageId}:${win.pid}`,
      prompt: () => `${win.pid}>`,
      onRawData: data => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        syncTtySize({ force: true });
        keyBuf += data;
        if (
          keyBuf.length >= 24 ||
          data.includes('\r') || data.includes('\n') || data.startsWith('\x1b') ||
          data === '\x13' || data === '\x11' || data === '\x06' || data === '\x7f' || data === '\b'
        ) {
          void flushRawKeys();
        } else {
          clearTimeout(keyTimer);
          keyTimer = setTimeout(() => void flushRawKeys(), 75);
        }
      },
      onInterrupt: async () => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        await jobFor(win).signal(win.pid, 'SIGINT', { step: true }).catch(() => {});
        await refreshFor(win);
      },
      onResize: ({ cols, rows }) => {
        if (scrubber?.historical || (!win.isLocal && !canWrite()) || !isFocused(win.id)) return;
        const cur = procOf(win)?.tty;
        if (cur && cur.cols === cols && cur.rows === rows) return;
        lastResizeSent = `${cols}x${rows}:${procOf(win)?.step ?? 0}`;
        void jobFor(win).resize(win.pid, cols, rows, { step: true }).then(() => refreshFor(win)).catch(() => {});
      },
      onSubmit: async line => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        await jobFor(win).deliver(win.pid, { kind: 'stdin', data: `${line}\n`, step: true });
        await refreshFor(win);
      },
    });
    if (isRawTui) {
      term.el.addEventListener('pointerdown', () => syncTtySize({ force: true }));
    }
    let lastText = null;
    let lastProcSig = '';
    scrubber = scrubberFor(win, body, proc => {
      const text = proc.stdout ?? '';
      if (text !== lastText) { lastText = text; term.setAnsiText(text); }
      if (isRawTui && isFocused(win.id)) syncTtySize();
    });
    return {
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.stdout?.length ?? 0}:${proc.stepHistory?.length ?? 0}`;
        if (sig === lastProcSig) return;
        lastProcSig = sig;
        scrubber.update(proc);
      },
      destroy() {
        clearTimeout(keyTimer);
        term.destroy();
      },
    };
  }

  function mountCanvasBody(win, body) {
    const cursorTopic = `os-canvas-cursor:${win.pid}`;
    let lastCursorSent = 0;
    let playTimer = null;
    let lastPlayKey = '';
    const cursorAc = new AbortController();
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(host);
    const view = createCanvasAppView(host, {
      appName: win.appName || 'canvas-paint',
      authorLabel: shortWho(),
      onCursor: cursor => {
        if (win.isLocal || !session.signals?.available) return;
        const now = Date.now();
        if (cursor && now - lastCursorSent < 45) return;
        lastCursorSent = now;
        void session.signals.send(cursorTopic, { from: tabId, label: shortWho(), cursor }).catch(() => {});
      },
      onAction: async action => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        try {
          await jobFor(win).deliver(win.pid, { kind: 'message', data: action, step: true });
          await refreshFor(win);
        } catch (err) {
          console.error('[canvas action failed]', win.pid, action?.type, err);
        }
      },
    });
    let lastCanvasSig = '';
    const scrubber = scrubberFor(win, body, proc => view.update(proc.frame, proc));
    if (!win.isLocal && session.signals?.available) {
      void (async () => {
        try {
          for await (const sig of session.signals.subscribe({ topics: [cursorTopic], signal: cursorAc.signal })) {
            const p = sig?.payload;
            if (!p || p.from === tabId) continue;
            view.setRemoteCursor?.(p.from, p.label, p.cursor);
          }
        } catch {}
      })();
    }
    return {
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.nextDeadlineMs ?? ''}:${proc.stepHistory?.length ?? 0}:${proc.frame?.count ?? 0}`;
        if (sig !== lastCanvasSig) {
          lastCanvasSig = sig;
          scrubber.update(proc);
        }
        // Fallback browser timer for autonomous life-sim Play mode (local sandbox or browser-only without agent).
        if (win.appName === 'life-sim' && proc?.status === 'waiting' && Number(proc.nextDeadlineMs) > 0 && (win.isLocal || canWrite())) {
          const playKey = `${proc.step}:${proc.nextDeadlineMs}`;
          if (playKey !== lastPlayKey) {
            lastPlayKey = playKey;
            clearTimeout(playTimer);
            const expectedStep = proc.step;
            const delay = win.isLocal ? 750 : Math.max(950, Number(proc.nextDeadlineMs) - Date.now() + 450);
            playTimer = setTimeout(async () => {
              const cur = procOf(win);
              if (document.visibilityState !== 'visible' || !cur || cur.step !== expectedStep || cur.status !== 'waiting' || !cur.nextDeadlineMs) return;
              await jobFor(win).deliver(win.pid, { kind: 'message', data: { action: 'tick' }, step: true }).catch(() => {});
              await refreshFor(win);
            }, delay);
          }
        } else if (playTimer) {
          clearTimeout(playTimer);
          playTimer = null;
          lastPlayKey = '';
        }
      },
      destroy() {
        clearTimeout(playTimer);
        cursorAc.abort();
        view.destroy?.();
      },
    };
  }

  function mountViewBody(win, body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.flex = '1';
    const meta = document.createElement('div');
    meta.className = 'cterm-meta view-meta';
    const host = document.createElement('div');
    pad.append(meta, host);
    body.replaceChildren(pad);

    const renderer = createChronologView(host, {
      onAction: async ({ action, payload }) => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        await jobFor(win).deliver(win.pid, { kind: 'message', data: { action, ...payload }, step: true });
        await refreshFor(win);
      },
    });
    let displayed;
    const scrubber = scrubberFor(win, body, proc => {
      const version = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.frame?.count ?? 0}`;
      // A focus change must not replace the input that is about to receive its click.
      if (displayed === version) return;
      displayed = version;
      meta.textContent = `${proc.frame?.count ?? 0} rows · Step ${proc.step}`;
      renderer.update(proc.frame);
    });
    return {
      update() { scrubber.update(procOf(win)); },
      destroy() { renderer.destroy(); },
    };
  }
  return { mountTuiBody, mountCanvasBody, mountViewBody };
}
