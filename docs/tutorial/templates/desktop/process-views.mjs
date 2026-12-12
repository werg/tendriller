import { processLearning } from './process-experiments.mjs';
import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { createLocalLlmServer } from '@tendriller/kit/helpers/local-llm-server';
import { auditVirtualReceipt, createVirtualHttpEffects, matchesVirtualHttpEffect, virtualHttpEffect } from '@tendriller/kit/helpers/virtual-http-effects';
import { liveTopicSignals } from '@tendriller/kit/helpers/topic-affinity';
import {
  createProcOutbox, createProvisionalProcController, planProcOperation, provisionalTopicFor,
} from '@tendriller/kit/helpers/provisional-proc';

export function desktopProcessViews({
  trials,
  allowOrdered,
  session,
  pageId,
  tabId,
  shortWho,
  canWrite,
  isFocused,
  procOf,
  jobFor,
  refreshFor,
  scrubberFor,
  previewProvisional,
  resolveConflict,
  simulateSubmission,
  processStorage,
}) {
  // Joining preview traffic is independent of writing. A mounted, hidden or
  // private window must never start a connection simply by being rendered.
  function livePreviews(win, body, topics = []) {
    if (win.isLocal) return null;
    const bar = document.createElement('div');
    bar.className = 'live-previews';
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = 'live-previews';
    const note = document.createElement('span');
    note.setAttribute('role', 'status');
    bar.append(button, note);
    body.append(bar);
    let joined = false;
    function update(state) {
      joined = state.joined;
      button.setAttribute('aria-pressed',String(joined));
      button.textContent = joined ? 'Leave live preview' : 'Join live preview';
      note.textContent = joined ? (state.peers ? state.peers+' direct · sharing drafts' : 'Waiting for another member…')
        : 'Join to share drafts as you type';
    }
    const live = liveTopicSignals(session, {
      topic: 'proc/' + win.pid, id: tabId, topics: [provisionalTopicFor(win.pid), ...topics], onChange: update,
    });
    update({joined:false});
    button.onclick = async () => {
      if (joined) return live.leave();
      try { await live.join(); } catch(error) { note.textContent = error.message; }
    };
    return live;
  }

  const makeProvisional = (win, live, {
    debounceMs = 280,
    maxWaitMs = 1100,
    previewDebounceMs = 0,
    previewMaxWaitMs = 160,
    orderedInput = false,
    holdForBarrier = false,
    onDisplayProc,
    onStatus,
    onRemoteDraft = null,
    onError = null,
  }) => {
    const mode = win.isLocal ? 'private' : 'shared';
    const submit = ({ updates, ...options }) => jobFor(win).submitBatch(updates, { ...options, attest: true });
    const read = async () => {
      if (win.isLocal) return { proc: procOf(win) };
      const view = await session.readView();
      try {
        return {
          proc: await view.query('procs', { query: 'get', arguments: { pid: win.pid } }),
          reads: { procs: view.topicLastOpId('procs'), vfs: view.topicLastOpId('vfs') },
        };
      } finally {
        await view.release();
      }
    };
    const lab = trials?.(win);
    const learning=lab && processLearning({lab,read,simulate:input=>simulateSubmission(mode,input)});
    const settled=event=>{ void learning?.settled(event).catch(e=>lab.note('Trial unavailable · '+e.message)); };
    let controller;
    const operationJournal = win.isLocal ? null : createProcOutbox({
      storage: processStorage.storage,
      key: `process-input:${processStorage.viewId}:${win.pid}`,
      scope: session.applicationId,
      author: session.publicKeyHex,
      pid: win.pid,
      lookup: id => session.operations.get(id),
      retry: id => session.operations.retry(id),
      submit,
      onSettled: event => { controller?.onOperationSettled(event); settled(event); },
    });
    controller = createProvisionalProcController({
      pid: win.pid,
      mode,
      appName: win.appName || win.kind || '',
      authorId: tabId,
      authorLabel: shortWho(),
      signals: live?.signals,
      canWrite: () => Boolean(win.isLocal || canWrite()),
      getCommittedProc: () => procOf(win),
      previewProvisional,
      resolveConflict,
      operationJournal,
      orderedInput,
      allowOrdered,
      holdForBarrier,
      prepareOperation: async ({ operationId: id, ...attempt }) => {
        const task=await planProcOperation({
        ...attempt, id, scope: session.applicationId, pid: win.pid, read,
        simulate: input => simulateSubmission(mode, input),
        });
        learning?.prepare(task);
        return task;
      },
      commitUpdates: async input=>{
        const reply=await submit(input);
        if(win.isLocal)settled({id:input.operationId,status:'accepted'});
        return reply;
      },
      refreshCommitted: async () => {
        await refreshFor(win);
        return procOf(win);
      },
      onDisplayProc,
      onStatus,
      onRemoteDraft,
      onError,
      debounceMs,
      maxWaitMs,
      previewDebounceMs,
      previewMaxWaitMs,
    });
    return controller;
  };

  function mountTuiBody(win, body, { onSyncStatus = null } = {}) {
    let destroyed = false;
    let scrubber;
    let latestDisplayProc = null;
    const isRawTui = win.appName === 'tui-edit' || win.appName === 'kilo' || win.appName === 'pi';
    const isPiAgent = win.appName === 'pi';
    let llmServer = null;
    let llmStatusEl = null;
    let thisTabInteracted = false;

    const termMount = document.createElement('div');
    termMount.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    if (isPiAgent) {
      const llmBar = document.createElement('div');
      llmBar.className = 'llm-bar';
      const tag = document.createElement('span');
      tag.className = 'llm-tag';
      tag.textContent = 'Pi';
      tag.title = 'Sandbox model endpoint · http://llm.local/v1';

      const modeSel = document.createElement('select');
      modeSel.setAttribute('aria-label', 'Pi model provider');
      modeSel.innerHTML = [
        '<option value="webgpu">LFM3-1.7B (WebGPU)</option>',
        '<option value="endpoint">Ollama / OpenAI URL</option>',
        '<option value="demo">Demo responder</option>',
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

    let lastText = null;
    const renderProcScreen = (proc, { force = false } = {}) => {
      if (!proc || destroyed) return;
      const text = proc.stdout ?? '';
      if (text !== lastText || force) {
        lastText = text;
        term.setAnsiText(text, { force });
      }
    };

    const showHttpStatus = text => { if (!destroyed && llmStatusEl) llmStatusEl.textContent = text; };
    const httpEffects = isPiAgent ? createVirtualHttpEffects({
      scope: `${session.applicationId}:${win.isLocal ? 'private' : 'shared'}`,
      author: session.publicKeyHex,
      live: effect => !destroyed && !scrubber?.historical && (win.isLocal || canWrite()) &&
        matchesVirtualHttpEffect(procOf(win), effect),
      invoke: request => llmServer.handleVirtualHttpRequest(request),
      notice: showHttpStatus,
      onReceipt(expected) {
        const proc=procOf(win);
        if(destroyed || !proc?.descriptorRef || expected.incarnation!==proc.incarnation)return;
        trials?.(win).submit({type:'receipt',id:expected.id,build:proc.descriptorRef,pair:[24,25],
          point:proc.checkpointRoot,expected},async job=>{
          const input={query:'virtualHttp',arguments:{pid:win.pid}};
          if(win.isLocal)return auditVirtualReceipt(job.expected,await session.extensions.call('sandbox.query',[{domain:'os',topic:'procs',input}]));
          const view=await session.readView();
          try {return auditVirtualReceipt(job.expected,await view.query('procs',input))}
          finally {view.release()}
        });
      },
      async submit(command, args, options) {
        const check = async op => {
          const outcome = await op.finalized();
          if (outcome.outcome !== 'accepted') throw Error(outcome.rejectionCode ?? 'Virtual HTTP operation refused.');
        };
        const prior = win.isLocal ? null : await session.operations.get(options.operationId);
        if (prior) return check(prior);
        const updates = [{ topic: 'procs', command, input: { command, arguments: args } }];
        if (command === 'completeVirtualHttp') {
          const preview = await simulateSubmission(win.isLocal ? 'private' : 'shared', { ...options, updates });
          if (preview.states?.procs?.driveOutput?.commands?.length) {
            updates.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'procs' } } });
          }
        }
        if (win.isLocal) await jobFor(win).submitBatch(updates, options);
        else await check(await session.submit({ domain: 'os', ...options, updates, attest: true }));
        if (command === 'completeVirtualHttp' && !destroyed) await refreshFor(win);
      },
    }) : null;

    const fulfillVirtualHttpIfNeeded = proc => {
      if (!httpEffects || destroyed || scrubber?.historical || (!win.isLocal && !canWrite())) return;
      void virtualHttpEffect(proc).then(effect => httpEffects.run(effect, { allowDispatch: thisTabInteracted })).catch(error => {
        showHttpStatus(/virtual_http_claimed/u.test(error.message) ? 'Another tab claimed this model request.' : error.message);
      });
    };

    const live = livePreviews(win, body);
    const inputControl = document.createElement('div');
    // A draft indicator inside the terminal's layout changes its row count.
    // That resize creates another draft and can prevent a receipt barrier.
    inputControl.className = 'pane-row process-draft';
    inputControl.hidden = true;
    const discardInput = document.createElement('button');
    discardInput.type = 'button';
    discardInput.textContent = 'Discard draft';
    inputControl.append(discardInput);
    body.append(inputControl);
    const provisional = makeProvisional(win, live, {
      debounceMs: 320,
      maxWaitMs: 1100,
      previewDebounceMs: isRawTui ? 70 : 0,
      previewMaxWaitMs: 170,
      orderedInput: true,
      holdForBarrier: isPiAgent,
      onDisplayProc: (proc, meta) => {
        latestDisplayProc = proc;
        if (!scrubber?.historical) {
          renderProcScreen(proc, { force: true });
          if (!meta?.provisional) {
            if (isRawTui && isFocused(win.id)) syncTtySize();
            fulfillVirtualHttpIfNeeded(proc);
          }
        }
      },
      onStatus: st => {
        inputControl.hidden = !st.hasDraft;
        onSyncStatus?.(st);
      },
      onError: err => console.error('[tui provisional failed]', win.pid, err),
    });

    discardInput.onclick = () => provisional.discardDraft();
    let flushing=false;
    const queueResize = ({ cols, rows, force = false } = {}) => {
      if (destroyed || scrubber?.historical || (!win.isLocal && (!canWrite() || !thisTabInteracted))) return;
      if (flushing || !cols || !rows) return;
      const cur = (latestDisplayProc ?? procOf(win))?.tty;
      const narrowerThanRemote = Boolean(cur?.cols && cols < cur.cols);
      if (!force && !isFocused(win.id) && !narrowerThanRemote) return;
      if (cur && cur.cols === cols && cur.rows === rows) return;
      const promptPending = isPiAgent && provisional.getState().localDraft?.ops.some(op => op.opKind === 'stdin');
      provisional.enqueue({ opKind: 'resize', cols, rows, barrier: !promptPending && (force || narrowerThanRemote) });
    };

    const syncTtySize = ({ force = false } = {}) => {
      const size = term.getSize?.();
      if (size?.cols && size?.rows) queueResize({ cols: size.cols, rows: size.rows, force });
    };

    const term = createTerminalWidget(termMount, {
      mode: isRawTui ? 'tui' : 'shell',
      rawKeys: isRawTui,
      frameLayout: isPiAgent ? 'transcript' : 'grid',
      predictMinCol: isPiAgent ? 4 : 0,
      historyKey: `desktop-tui:${pageId}:${win.pid}`,
      prompt: () => `${win.pid}>`,
      onRawData: data => {
        if (scrubber.historical || provisional.getState().staleDraft || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        const isSave = win.appName === 'kilo' && data.includes('\x13');
        const isPiSubmit = isPiAgent && (data.includes('\r') || data.includes('\n'));
        const isQuit = data === '\x11';
        const predicted = isRawTui && !isSave && !isPiSubmit && !isQuit ? term.predictRawInput(data) : false;
        provisional.enqueue({
          opKind: 'stdin',
          data,
          predicted,
          flushVfs: isSave || isPiSubmit,
          barrier: isSave || isPiSubmit || isQuit,
        });
      },
      onInterrupt: () => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        if (isPiAgent && provisional.discardDraft()) return;
        provisional.enqueue({ opKind: 'signal', signal: 'SIGINT', barrier: true });
      },
      onResize: ({ cols, rows }) => {
        const cur = (latestDisplayProc ?? procOf(win))?.tty;
        const narrower = Boolean(cur?.cols && cols < cur.cols);
        queueResize({ cols, rows, force: narrower });
      },
      onSubmit: line => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        provisional.enqueue({ opKind: 'stdin', data: `${line}\n`, barrier: true });
      },
    });
    if (isRawTui) {
      term.el.addEventListener('pointerdown', () => {
        thisTabInteracted = true;
        syncTtySize({ force: true });
      });
    }

    let lastProcSig = '';
    scrubber = scrubberFor(win, body, proc => {
      if (scrubber.historical) {
        renderProcScreen(proc);
      } else {
        renderProcScreen(latestDisplayProc ?? proc);
        if (isRawTui && isFocused(win.id)) syncTtySize();
        fulfillVirtualHttpIfNeeded(proc);
      }
    });

    return {
      fit() {
        term.fit();
        if (isRawTui) syncTtySize({ force: true });
      },
      async flush(options) {
        flushing=true;
        try {await provisional.flush(options)}
        finally {flushing=false}
      },
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const reqId = proc.frame?.request?.id ?? '';
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.stdout?.length ?? 0}:${proc.stepHistory?.length ?? 0}:${proc.tty?.cols ?? 0}x${proc.tty?.rows ?? 0}:${reqId}:${proc.httpRequest ? '1' : '0'}`;
        if (sig === lastProcSig) return;
        lastProcSig = sig;
        scrubber.update(proc);
        provisional.onCommittedProc(proc);
      },
      destroy() {
        destroyed = true;
        provisional.destroy();
        live?.close();
        llmServer?.destroy();
        term.destroy();
      },
    };
  }

  function mountCanvasBody(win, body, { onSyncStatus = null } = {}) {
    const cursorTopic = `os-canvas-cursor:${win.pid}`;
    let lastCursorSent = 0;
    let latestDisplayProc = null;
    const cursorAc = new AbortController();
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(host);

    const isChip = win.appName === 'chip8';
    const isCalc = win.appName === 'calc-grid';
    let scrubber;

    const live = livePreviews(win, body, [cursorTopic]);
    const provisional = makeProvisional(win, live, {
      debounceMs: isChip ? 110 : 170,
      maxWaitMs: 900,
      onDisplayProc: (proc, meta) => {
        latestDisplayProc = proc;
        if (!scrubber?.historical && proc) {
          view.update(proc.frame, proc, meta);
        }
      },
      onStatus: st => onSyncStatus?.(st),
      onRemoteDraft: (from, label, overlay) => view.setRemoteDraft?.(from, label, overlay),
      onError: err => console.error('[canvas provisional failed]', win.pid, err),
    });

    const view = createCanvasAppView(host, {
      appName: win.appName || 'canvas-paint',
      authorLabel: shortWho(),
      onCursor: cursor => {
        if (!live?.stats()?.peers) return;
        const now = Date.now();
        if (cursor && now - lastCursorSent < 45) return;
        lastCursorSent = now;
        void live.signals.send(cursorTopic, { from: tabId, label: shortWho(), cursor }).catch(() => {});
      },
      onDraftOverlay: overlay => {
        if (!win.isLocal) provisional.setDraftOverlay(overlay);
      },
      onAction: action => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        const type = action?.type ?? '';
        const replaceKey = isCalc && type === 'set_cell' && action.cell ? `cell:${action.cell}` : undefined;
        const barrier = type === 'clear' || type === 'export_csv' || type === 'export_svg' || type === 'load_rom' || type === 'reset';
        provisional.enqueue({ opKind: 'message', data: action, replaceKey, barrier });
      },
    });

    let lastCanvasSig = '';
    scrubber = scrubberFor(win, body, proc => {
      const target = scrubber.historical ? proc : (latestDisplayProc ?? proc);
      if (target) view.update(target.frame, target);
    });

    if (live) {
      void (async () => {
        try {
          for await (const sig of live.signals.subscribe({ topics: [cursorTopic], signal: cursorAc.signal })) {
            const p = sig?.payload;
            if (!p || p.from !== sig.peerId || p.from === tabId) continue;
            view.setRemoteCursor?.(p.from, p.label, p.cursor);
          }
        } catch {}
      })();
    }

    return {
      flush: options => provisional.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.nextDeadlineMs ?? ''}:${proc.stepHistory?.length ?? 0}:${proc.frame?.count ?? 0}`;
        if (sig !== lastCanvasSig) {
          lastCanvasSig = sig;
          scrubber.update(proc);
          provisional.onCommittedProc(proc);
        }
      },
      destroy() {
        cursorAc.abort();
        provisional.destroy();
        live?.close();
        view.destroy?.();
      },
    };
  }

  function mountViewBody(win, body, { onSyncStatus = null } = {}) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.flex = '1';
    const meta = document.createElement('div');
    meta.className = 'cterm-meta view-meta';
    const host = document.createElement('div');
    pad.append(meta, host);
    body.replaceChildren(pad);

    let latestDisplayProc = null;
    let latestIsProvisional = false;
    let scrubber;
    let displayed = '';

    const renderViewProc = (proc, provisionalFlag = false) => {
      if (!proc) return;
      const version = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.frame?.count ?? 0}:${provisionalFlag ? 'p' : 'c'}`;
      if (displayed === version && !provisionalFlag) return;
      displayed = version;
      meta.textContent = `${proc.frame?.count ?? 0} rows · Step ${proc.step}${provisionalFlag ? ' · provisional' : ''}`;
      renderer.update(proc.frame);
    };

    const live = livePreviews(win, body);
    const provisional = makeProvisional(win, live, {
      debounceMs: 240,
      maxWaitMs: 950,
      onDisplayProc: (proc, metaInfo) => {
        latestDisplayProc = proc;
        latestIsProvisional = Boolean(metaInfo?.provisional);
        if (!scrubber?.historical) renderViewProc(proc, latestIsProvisional);
      },
      onStatus: st => onSyncStatus?.(st),
      onError: err => console.error('[view provisional failed]', win.pid, err),
    });

    const renderer = createChronologView(host, {
      onAction: ({ action, payload }) => {
        if (scrubber.historical || (!win.isLocal && !canWrite())) return;
        const replaceKey = action === 'filter' || action === 'sort' ? `view:${action}` : undefined;
        const barrier = action === 'reset' || action === 'export_csv';
        provisional.enqueue({ opKind: 'message', data: { action, ...payload }, replaceKey, barrier });
      },
    });

    scrubber = scrubberFor(win, body, proc => {
      if (scrubber.historical) renderViewProc(proc, false);
      else renderViewProc(latestDisplayProc ?? proc, latestDisplayProc ? latestIsProvisional : false);
    });

    return {
      flush: options => provisional.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        scrubber.update(proc);
        provisional.onCommittedProc(proc);
      },
      destroy() {
        provisional.destroy();
        live?.close();
        renderer.destroy();
      },
    };
  }
  return { mountTuiBody, mountCanvasBody, mountViewBody };
}
