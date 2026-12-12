import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { createLocalLlmServer } from '@tendriller/kit/helpers/local-llm-server';

export function desktopProcessViews({ session, pageId, tabId, shortWho, canWrite, isFocused, procOf, jobFor, refreshFor, scrubberFor }) {
  function mountTuiBody(win, body) {
    let keyBuf = '';
    let keyTimer = null;
    let pendingResize = null;
    let opRunning = false;
    let destroyed = false;
    let scrubber;
    const isRawTui = win.appName === 'tui-edit' || win.appName === 'kilo' || win.appName === 'pi';
    const isPiAgent = win.appName === 'pi';
    let llmServer = null;
    let llmStatusEl = null;
    let thisTabInteracted = Boolean(win.isLocal);
    const handledHttpReqs = new Set();

    const termMount = document.createElement('div');
    termMount.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    if (isPiAgent) {
      const llmBar = document.createElement('div');
      llmBar.className = 'llm-bar';
      const tag = document.createElement('span');
      tag.className = 'llm-tag';
      tag.textContent = 'http://llm.local/v1';

      const modeSel = document.createElement('select');
      modeSel.setAttribute('aria-label', 'Virtual OpenAI backend');
      modeSel.innerHTML = [
        '<option value="webgpu">LFM3-1.7B (WebGPU)</option>',
        '<option value="endpoint">Ollama / OpenAI URL</option>',
        '<option value="demo">Demo Responder (No GPU)</option>',
      ].join('');

      const preloadBtn = document.createElement('button');
      preloadBtn.type = 'button';
      preloadBtn.textContent = 'Load Model';
      preloadBtn.title = 'Download & warm onnx-community/LFM3-1.7B-ONNX (q4f16) in local WebGPU';

      const epWrap = document.createElement('span');
      epWrap.className = 'llm-ep';
      epWrap.hidden = true;
      const urlIn = document.createElement('input');
      urlIn.type = 'text';
      urlIn.value = 'http://127.0.0.1:11434/v1';
      urlIn.placeholder = 'Local LLM Base URL';
      urlIn.setAttribute('aria-label', 'Local LLM Base URL');
      const modelIn = document.createElement('input');
      modelIn.type = 'text';
      modelIn.value = 'qwen2.5-coder:1.5b';
      modelIn.placeholder = 'Model';
      modelIn.style.width = '130px';
      modelIn.setAttribute('aria-label', 'Model name');
      const keyIn = document.createElement('input');
      keyIn.type = 'text';
      keyIn.autocomplete = 'off';
      keyIn.spellcheck = false;
      keyIn.style.cssText = 'width:118px;-webkit-text-security:disc';
      keyIn.placeholder = 'Bearer token';
      keyIn.setAttribute('aria-label', 'Tab-only bearer token');
      epWrap.append(urlIn, modelIn, keyIn);

      llmStatusEl = document.createElement('span');
      llmStatusEl.className = 'llm-status';

      llmServer = createLocalLlmServer({
        onStatus: st => {
          if (!llmStatusEl) return;
          llmStatusEl.textContent = st.detail;
          llmStatusEl.dataset.phase = st.phase;
          preloadBtn.disabled = st.phase === 'loading' || st.phase === 'busy' || !st.webgpuSupported;
          if (st.phase === 'ready' && st.mode === 'webgpu') preloadBtn.textContent = '✓ WebGPU Ready';
        },
        onToken: chunk => {
          if (!llmStatusEl) return;
          const clean = String(chunk ?? '').replace(/\s+/gu, ' ');
          if (clean.trim()) llmStatusEl.textContent = `Streaming: …${clean.slice(-36)}`;
        },
      });
      const initialSt = llmServer.getStatus();
      modeSel.value = initialSt.mode;
      llmStatusEl.textContent = initialSt.detail;
      preloadBtn.hidden = initialSt.mode !== 'webgpu';
      preloadBtn.disabled = !initialSt.webgpuSupported;

      const syncConfig = () => {
        const mode = modeSel.value;
        preloadBtn.hidden = mode !== 'webgpu';
        epWrap.hidden = mode !== 'endpoint';
        llmServer.setConfig({ mode, baseUrl: urlIn.value, endpointModel: modelIn.value, apiKey: keyIn.value });
      };
      modeSel.onchange = syncConfig;
      urlIn.onchange = syncConfig;
      modelIn.onchange = syncConfig;
      keyIn.onchange = syncConfig;
      preloadBtn.onclick = () => void llmServer.preload().catch(() => {});

      llmBar.append(tag, modeSel, preloadBtn, epWrap, llmStatusEl);
      body.replaceChildren(llmBar, termMount);
    } else {
      body.replaceChildren(termMount);
    }

    const drainQueue = async () => {
      if (opRunning || destroyed) return;
      opRunning = true;
      try {
        while (!destroyed && !scrubber?.historical && (pendingResize || keyBuf)) {
          if (pendingResize) {
            const target = pendingResize;
            pendingResize = null;
            const cur = procOf(win)?.tty;
            if (!cur || cur.cols !== target.cols || cur.rows !== target.rows) {
              try {
                await jobFor(win).resize(win.pid, target.cols, target.rows, { step: true });
                await refreshFor(win);
              } catch (err) {
                console.error('[tui resize failed]', win.pid, target, err);
              }
            }
          }
          if (keyBuf && !scrubber?.historical) {
            const chunk = keyBuf;
            keyBuf = '';
            clearTimeout(keyTimer);
            keyTimer = null;
            const shouldFlushVfs = (win.appName === 'kilo' && chunk.includes('\x13'))
              || (isPiAgent && (chunk.includes('\r') || chunk.includes('\n')));
            try {
              await jobFor(win).deliver(win.pid, { kind: 'stdin', data: chunk, step: true });
              if (shouldFlushVfs) await jobFor(win).flushVfs?.().catch(() => {});
              await refreshFor(win);
            } catch (err) {
              console.error('[tui stdin failed]', win.pid, err);
            }
          }
        }
      } finally {
        opRunning = false;
        if (!destroyed && (pendingResize || keyBuf)) void drainQueue();
      }
    };

    const fulfillVirtualHttpIfNeeded = proc => {
      if (!isPiAgent || !llmServer || destroyed || scrubber?.historical) return;
      if (!win.isLocal && (!canWrite() || !thisTabInteracted)) return;
      const frame = proc?.frame;
      if (frame?.format !== 'chronolog-virtual-http/v1' || !frame.request?.id) return;
      const req = frame.request;
      if (handledHttpReqs.has(req.id)) return;
      handledHttpReqs.add(req.id);
      void (async () => {
        const response = await llmServer.handleVirtualHttpRequest(req);
        if (destroyed) return;
        try {
          await jobFor(win).deliver(win.pid, { kind: 'message', data: response, step: true });
          await jobFor(win).flushVfs?.().catch(() => {});
          await refreshFor(win);
        } catch (err) {
          console.error('[pi virtual http deliver failed]', win.pid, req.id, err);
        }
      })();
    };

    const queueResize = ({ cols, rows, force = false } = {}) => {
      if (destroyed || scrubber?.historical || (!win.isLocal && !canWrite())) return;
      if (!force && !isFocused(win.id)) return;
      if (!cols || !rows) return;
      const cur = procOf(win)?.tty;
      if (cur && cur.cols === cols && cur.rows === rows) return;
      pendingResize = { cols, rows };
      void drainQueue();
    };

    const syncTtySize = ({ force = false } = {}) => {
      const size = term.getSize?.();
      if (size?.cols && size?.rows) queueResize({ cols: size.cols, rows: size.rows, force });
    };

    const term = createTerminalWidget(termMount, {
      mode: isRawTui ? 'tui' : 'shell',
      rawKeys: isRawTui,
      historyKey: `desktop-tui:${pageId}:${win.pid}`,
      prompt: () => `${win.pid}>`,
      onRawData: data => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        keyBuf += data;
        if (
          keyBuf.length >= 32 ||
          data.includes('\r') || data.includes('\n') || data.startsWith('\x1b') ||
          data === '\x13' || data === '\x11' || data === '\x06' || data === '\x7f' || data === '\b'
        ) {
          clearTimeout(keyTimer);
          keyTimer = null;
          void drainQueue();
        } else {
          clearTimeout(keyTimer);
          keyTimer = setTimeout(() => void drainQueue(), 90);
        }
      },
      onInterrupt: async () => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        try {
          await jobFor(win).signal(win.pid, 'SIGINT', { step: true });
          await refreshFor(win);
        } catch (err) {
          console.error('[tui signal failed]', win.pid, err);
        }
      },
      onResize: ({ cols, rows }) => {
        queueResize({ cols, rows, force: false });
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
      fulfillVirtualHttpIfNeeded(proc);
    });
    return {
      fit() {
        term.fit();
        if (isRawTui) syncTtySize({ force: true });
      },
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const reqId = proc.frame?.request?.id ?? '';
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.stdout?.length ?? 0}:${proc.stepHistory?.length ?? 0}:${proc.tty?.cols ?? 0}x${proc.tty?.rows ?? 0}:${reqId}`;
        if (sig === lastProcSig) return;
        lastProcSig = sig;
        scrubber.update(proc);
      },
      destroy() {
        destroyed = true;
        clearTimeout(keyTimer);
        llmServer?.destroy();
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
