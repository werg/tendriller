import { createProcessCoprocessor, processLiveStatus } from '@chronolog/wasm-os/proc-coprocessor';
import { resolveDesktopDomain } from './domain-id.mjs';
import { stepUpdate, stopUpdate } from './process-submit.mjs';
import { isCookedLineTty, shouldCommitSharedResize, shouldRebaseLineInput } from '@chronolog/wasm-os/proc-interactions';
import { friendlyError } from './friendly-failures.mjs';
import { nanoExit, editorExit } from './nano-exit.mjs';
import { isNanoEditor, editorGrid, terminalInputPolicy, terminalPreviewBarrier, canvasInputPolicy, viewInputPolicy, draftPaths } from './interaction-policy.mjs';
import { processManifestOf } from './app-manifest.mjs';
import { readDesktopProcess, readDesktopProcessBasis } from './startup.mjs';
import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { processWake } from '@tendriller/kit/helpers/process-scheduler';
import { createSilenceWatch, silenceKey } from '@tendriller/kit/helpers/silent-steps';
import { silenceNotice } from './silent-program.mjs';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { followOutput, outputLength } from '@chronolog/wasm-os/run-output';
import { registerTerminal } from './key-bar.mjs';
import { createLocalLlmServer, llmSummary } from '@tendriller/kit/helpers/local-llm-server';
import { createVirtualHttpEffects, matchesVirtualHttpEffect, virtualHttpEffect } from '@tendriller/kit/helpers/virtual-http-effects';
import {
  createProcOutbox, createProvisionalProcController, planProcOperation,
} from '@tendriller/kit/helpers/provisional-proc';
import { formatActivityBytes } from '@tendriller/kit/helpers/activity-progress';

/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */
/** A window that shows one process; `job` marks a terminal's foreground job. @typedef {import('./desktop-store.mjs').DesktopWindow & { pid: string, procTopic: string, job?: unknown }} ProcWindow */
/** @typedef {Parameters<typeof createProvisionalProcController>[0] & object} ControllerOptions */
/** @typedef {ReturnType<typeof createProvisionalProcController>} Provisional */
/**
 * What the controller reports to `onStatus`: its state and the words for it.
 * @typedef {object} ControllerStatus
 * @property {string} phase
 * @property {string} [text]
 * @property {{ received?: number, total?: number | null, fraction?: number | null } | null} [commitProgress]
 * @property {boolean} canCancelCommit
 * @property {boolean} canFlushNow
 * @property {boolean} hasDraft
 * @property {boolean} receiptUnknown
 * @property {boolean} staleDraft
 * @property {boolean} [refused]
 * @property {boolean} [pendingExit]
 */
/** An input not yet committed. @typedef {{ opKind: string, data?: unknown, cols?: number, rows?: number }} Op */
/** @typedef {Parameters<Parameters<typeof createProcOutbox>[0]['submit']>[0]} ProcessSubmission */
/** The people in a process window's presence group, and their signals. @typedef {Pick<import('@tendriller/kit/helpers/window-group').WindowGroup, 'viewers'> & { signals?: import('@tendriller/kit/helpers/window-group').WindowGroup['signals'] | null }} ProcessGroup */
/** @typedef {{ onSyncStatus?: ((status: unknown) => unknown) | null, group?: ProcessGroup | null }} BodyOptions */
/** @typedef {import('./page.mjs').DesktopSession & { applicationId: string, publicKeyHex: string }} ProcessSession */
/** @typedef {ReturnType<typeof import('./scrubber.mjs').mountProcessScrubber>} Scrubber */


/**
 * @param {object} options
 * @param {ControllerOptions['allowOrdered']} [options.allowOrdered]
 * @param {() => unknown} [options.previewUntilDone]
 * @param {ControllerOptions['getDraftReads']} [options.getDraftReads]
 * @param {Parameters<typeof readDesktopProcessBasis>[2]} [options.draftCache]
 * @param {ProcessSession} options.session
 * @param {string} options.pageId
 * @param {string} options.tabId
 * @param {() => string} options.shortWho
 * @param {() => unknown} options.canWrite
 * @param {(id: string) => unknown} options.isFocused
 * @param {(win: ProcWindow) => ProcRecord | null | undefined} options.procOf
 * @param {(win: ProcWindow) => Readonly<Record<string, ProcRecord>> | null | undefined} options.treeOf the processes of the window's tree
 * @param {(win: ProcWindow) => { submitBatch(updates: ProcessSubmission['updates'], options: object): Promise<unknown> }} options.jobFor
 * @param {import('@tendriller/kit/helpers/silent-steps').SilenceWatch} [options.silence] counts the steps this device runs of which nothing shows
 * @param {(win: ProcWindow) => Promise<unknown>} options.refreshFor
 * @param {(win: ProcWindow, body: HTMLElement, render: (proc: ProcRecord) => unknown) => Scrubber} options.scrubberFor
 * @param {(params: Parameters<ControllerOptions['previewProvisional']>[0], win: ProcWindow) => ReturnType<ControllerOptions['previewProvisional']>} options.previewProvisional
 * @param {(params: Parameters<ControllerOptions['resolveConflict']>[0], win: ProcWindow) => ReturnType<ControllerOptions['resolveConflict']>} options.resolveConflict
 * @param {(mode: 'private' | 'shared', submission: object, win?: ProcWindow) => Promise<{ outcomes?: readonly { outcome?: string, reason?: string | null, applies?: readonly import('@chronolog/wasm-os/shapes').SentCommands[] }[], states?: Record<string, unknown> }>} options.simulateSubmission
 * @param {{ viewId: string, storage: Pick<Storage, 'getItem' | 'setItem'> }} options.processStorage the page's, open before any shared window
 * @param {import('./page.mjs').DesktopContext['activity'] | null} [options.activity]
 * @param {(win: ProcWindow, stepping: boolean) => unknown} [options.onStepping] a window begins, or ceases, to step its shared process
 */
export function desktopProcessViews({
  allowOrdered,
  previewUntilDone = () => false, getDraftReads, draftCache,
  session,
  pageId,
  tabId,
  shortWho,
  canWrite,
  isFocused,
  procOf,
  treeOf,
  jobFor,
  refreshFor,
  scrubberFor,
  previewProvisional,
  resolveConflict,
  simulateSubmission,
  processStorage,
  activity = null,
  onStepping = () => {},
  silence = createSilenceWatch(),
}) {
  // Process previews and canvas coordinates follow their process across views.
  // Local windows and drafts held until submission have no outbound previews.
  const stagedFor = (/** @type {ProcWindow} */ win) => Boolean(!win.isLocal && previewUntilDone());
  /**
   * @param {ProcWindow} win
   * @param {ProcessGroup | null} group
   * @param {object} options
   * @param {boolean} [options.staged]
   * @param {ReturnType<typeof draftControls> | null} [options.controls]
   * @param {number} [options.debounceMs]
   * @param {number} [options.maxWaitMs]
   * @param {number} [options.previewDebounceMs]
   * @param {number} [options.previewMaxWaitMs]
   * @param {boolean} [options.orderedInput]
   * @param {boolean | (() => boolean)} [options.rebaseLineMode]
   * @param {boolean} [options.holdForBarrier]
   * @param {(proc: ProcRecord, meta?: { provisional?: boolean }) => unknown} options.onDisplayProc
   * @param {(status: ControllerStatus) => unknown} options.onStatus
   * @param {ControllerOptions['onRemoteDraft']} [options.onRemoteDraft]
   * @param {((error: Error) => unknown) | null} [options.onError]
   * @returns {Provisional}
   */
  const makeProvisional = (win, group, {
    staged = false,
    controls = null,
    debounceMs = 80,
    maxWaitMs = 350,
    previewDebounceMs = 0,
    previewMaxWaitMs = 60,
    orderedInput = false,
    rebaseLineMode = false,
    holdForBarrier = false,
    onDisplayProc,
    onStatus,
    onRemoteDraft = null,
    onError = null,
  }) => {
    const mode = win.isLocal ? 'private' : 'shared';
    const topic = win.procTopic;
    if (staged && !getDraftReads) throw Error('Staged input requires a file snapshot.');
    const submit = (/** @type {ProcessSubmission} */ { updates, ...options }) => jobFor(win).submitBatch(updates, { ...options, attest: true });
    const read = async () => {
      if (win.isLocal) return { proc: procOf(win) };
      return { proc: await readDesktopProcess(session, win.pid, topic, { history: 'refs' }) };
    };
    /** @type {Provisional | undefined} */
    let controller;
    /** @type {ReturnType<NonNullable<typeof activity>['start']> | null} */
    let commitActivity = null;
    const procLabel = win.title || win.appName || 'Process';
    const clearCommitActivity = () => {
      commitActivity?.done();
      commitActivity = null;
    };
    /** A step of an operation being prepared, as its status shows it. @typedef {(progress: { stage: string, detail: string, received?: number, total?: number | null, fraction?: number | null }) => unknown} Progress */
    const watchCommitDownloads = (/** @type {Progress | undefined} */ onProgress) => {
      if (typeof session?.onContentProgress !== 'function' || typeof onProgress !== 'function') return () => {};
      const active = new Map();
      let stopped = false;
      let sawDownload = false;
      const off = session.onContentProgress((/** @type {{ ref?: unknown, done?: unknown, received?: unknown, total?: unknown } | null | undefined} */ event) => {
        if (stopped || !event || typeof event !== 'object') return;
        const ref = String(event.ref ?? 'cas');
        if (event.done) {
          active.delete(ref);
        } else {
          const received = Math.max(0, Number(event.received) || 0);
          const total = Number.isFinite(event.total) && Number(event.total) > 0 ? Number(event.total) : null;
          active.set(ref, { received, total });
          sawDownload = true;
        }
        if (active.size === 0) {
          if (sawDownload) onProgress({ stage: 'executing', detail: `Running ${procLabel}…` });
          return;
        }
        let received = 0;
        let total = 0;
        let allTotalsKnown = true;
        for (const entry of active.values()) {
          received += entry.received;
          if (entry.total === null || entry.received > entry.total) allTotalsKnown = false;
          else total += entry.total;
        }
        const knownTotal = allTotalsKnown && total > 0 ? total : null;
        const fraction = knownTotal ? Math.min(1, received / knownTotal) : null;
        const percent = Math.floor((fraction ?? 0) * 100);
        const detail = knownTotal
          ? `Downloading checkpoint (${formatActivityBytes(received)} / ${formatActivityBytes(knownTotal)} · ${percent}%)…`
          : received > 0
            ? `Downloading checkpoint (${formatActivityBytes(received)})…`
            : 'Downloading checkpoint…';
        onProgress({ stage: 'downloading', detail, received, total: knownTotal, fraction });
      });
      return () => {
        if (stopped) return;
        stopped = true;
        try { off?.(); } catch { /* ignore unsubscribe errors */ }
        active.clear();
      };
    };
    const operationJournal = win.isLocal ? null : createProcOutbox({
      topic,
      storage: processStorage.storage,
      key: `process-input:${processStorage.viewId}:${topic}:${win.pid}`,
      scope: session.applicationId,
      author: /** @type {{ id?: string }} */ (session).id ?? session.publicKeyHex,
      pid: win.pid,
      lookup: id => session.operations.get(id),
      retry: id => session.operations.retry(id),
      submit,
      onSettled: event => controller?.onOperationSettled(event),
    });
    controller = createProvisionalProcController({
      topic,
      pid: win.pid,
      mode,
      authorId: tabId,
      authorLabel: shortWho(),
      signals: group?.signals ?? null,
      canWrite: () => Boolean(win.isLocal || canWrite()),
      getCommittedProc: () => procOf(win),
      getInputProc: () => procOf(win),
      getDraftReads: staged ? getDraftReads : null, draftPaths,
      stagedEditor: isNanoEditor(win.appName),
      previewProvisional: params => previewProvisional(params, win),
      resolveConflict: params => resolveConflict(params, win),
      operationJournal,
      orderedInput,
      rebaseLineMode,
      allowOrdered,
      holdForBarrier,
      /**
       * @param {{ operationId: string, conditional?: boolean, updates: ProcessSubmission['updates'] }} attempt
       * @param {{ signal?: AbortSignal, onProgress?: Progress }} [options]
       */
      prepareOperation: async ({ operationId: id, ...attempt }, { signal, onProgress } = {}) => {
        const checked = attempt.updates[0]?.command === 'interact';
        const stopDownloads = watchCommitDownloads(onProgress);
        try {
          return await planProcOperation({
            ...attempt, id, topic, scope: session.applicationId, pid: win.pid,
            // The reducer checks this exact process and its launch-time file.
            // Reading a fresh full desktop snapshot here would add no authority.
            // The planner awaits it, so this device's own process may answer at once
            read: /** @type {Parameters<typeof planProcOperation>[0]['read']} */ (checked ? () => ({ proc: procOf(win) }) :
              attempt.conditional ? () => readDesktopProcessBasis(session, win.pid, draftCache, topic) : read),
            simulate: (/** @type {object} */ input) => {
              onProgress?.({ stage: 'executing', detail: `Running ${procLabel}…` });
              return simulateSubmission(mode, { ...input, ...(signal ? { signal } : {}) }, win);
            },
          });
        } finally {
          stopDownloads();
        }
      },
      commitUpdates: submit,
      refreshCommitted: async () => {
        await refreshFor(win);
        return procOf(win);
      },
      onDisplayProc,
      onStatus: (/** @type {ControllerStatus} */ st) => {
        if (activity) {
          if (st.phase === 'committing' || st.phase === 'queued') {
            const detail = st.text || 'Running…';
            const progress = st.commitProgress
              ? { received: st.commitProgress.received, total: st.commitProgress.total, fraction: st.commitProgress.fraction }
              : undefined;
            if (!commitActivity) commitActivity = activity.start(procLabel, { detail, ...progress });
            else commitActivity.update(detail, progress);
          } else if (commitActivity) {
            clearCommitActivity();
          }
        }
        controls?.update(st);
        onStatus?.(st);
      },
      onRemoteDraft,
      onError,
      debounceMs,
      maxWaitMs,
      previewDebounceMs,
      previewMaxWaitMs,
    });
    const baseDestroy = controller.destroy?.bind(controller);
    if (baseDestroy) {
      controller.destroy = (/** @type {Parameters<typeof baseDestroy>} */ ...args) => {
        clearCommitActivity();
        return baseDestroy(...args);
      };
    }
    controls?.bind(controller);
    return controller;
  };

  function draftControls(/** @type {HTMLElement} */ body) {
    const bar = document.createElement('div');
    bar.className = 'pane-row process-draft staged';
    bar.hidden = true;
    const label = document.createElement('span');
    const done = document.createElement('button');
    const cancel = document.createElement('button');
    const discard = document.createElement('button');
    const review = document.createElement('button');
    const input = document.createElement('textarea');
    input.readOnly = true;
    input.hidden = true;
    input.setAttribute('aria-label','Unsent input');
    done.type = cancel.type = review.type = discard.type = 'button';
    done.textContent = 'Done';
    cancel.textContent = 'Cancel';
    cancel.hidden = true;
    discard.textContent = 'Discard draft';
    review.textContent = 'Review';
    bar.append(label,done,cancel,review,discard,input);
    body.append(bar);
    return {
      bind(/** @type {Provisional} */ controller) {
        done.onclick = () => void controller.flush();
        cancel.onclick = () => controller.cancelCommit();
        discard.onclick = () => controller.discardDraft();
        review.onclick = () => {
          input.hidden = !input.hidden;
          input.value = (controller.getState().localDraft?.ops ?? []).map((/** @type {Op} */ op) =>
            op.opKind === 'stdin' ? String(op.data).replace(/[\x00-\x1f]/gu, c => '^'+String.fromCharCode(c.charCodeAt(0)+64))
              : JSON.stringify(op.data ?? op.opKind)).join('');
          if (!input.hidden) input.select();
        };
      },
      update(/** @type {ControllerStatus} */ st) {
        bar.hidden = !st.hasDraft && !st.receiptUnknown && !st.canCancelCommit;
        label.textContent = st.staleDraft ? 'Shared state changed' : st.receiptUnknown ? 'Not saved yet' : st.canCancelCommit ? (st.text || 'Committing…') : 'Local preview';
        done.textContent = st.receiptUnknown ? 'Retry' : 'Done';
        done.disabled = !st.canFlushNow;
        done.hidden = Boolean(st.canCancelCommit);
        cancel.hidden = !st.canCancelCommit;
        discard.hidden = !st.hasDraft;
        review.hidden = !st.staleDraft;
        if (!st.staleDraft) { input.hidden = true; input.value = ''; }
      },
    };
  }

  function mountTuiBody(/** @type {ProcWindow} */ win, /** @type {HTMLElement} */ body, /** @type {BodyOptions} */ { onSyncStatus = null, group = null } = {}) {
    let destroyed = false;
    /** @type {Scrubber | undefined} */
    let scrubber;
    // Mounted before any input can arrive
    const scrubbed = () => /** @type {Scrubber} */ (scrubber);
    /** @type {ProcRecord | null} */
    let latestDisplayProc = null;
    const staged = stagedFor(win);
    const isJob = Boolean(win.job);
    const manifest = processManifestOf(win.appName, { isJob });
    const isPiAgent = manifest.virtualHttp;
    // A foreground job of a terminal: keys go to its tty as typed, and its line discipline
    // echoes, edits and turns ^C, ^\ and ^Z into signals as its termios says.
    const isRawTui = manifest.isRawTui;
    const isNano = manifest.isNano;
    const sharedNano = isNano && !win.isLocal;
    const getLineTty = !isNano ? () => (latestDisplayProc ?? procOf(win))?.tty : null;
    /** @type {ReturnType<typeof nanoExit> | undefined} */
    let exitChoice;
    let pendingExit = false;
    let displayedTty = sharedNano ? procOf(win)?.tty : null;
    /** @type {ReturnType<typeof createLocalLlmServer> | null} */
    let llmServer = null;
    /** @type {HTMLElement | null} */
    let llmStatusEl = null;
    let thisTabInteracted = false;

    const termMount = document.createElement('div');
    termMount.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    if (isPiAgent) {
      // One header row: the Pi badge, a one-line status ("LFM3-1.7B · ready") and a gear. The
      // provider, endpoint and model settings live in the panel the gear opens; it opens by itself
      // only when Pi has no working model, and then says what to do next.
      const llmBar = document.createElement('div');
      llmBar.className = 'llm-bar';
      const tag = document.createElement('span');
      tag.className = 'llm-tag';
      tag.textContent = 'Pi';
      tag.title = 'Sandbox model endpoint · http://llm.local/v1';

      llmStatusEl = document.createElement('span');
      llmStatusEl.className = 'llm-status';
      llmStatusEl.setAttribute('role', 'status');

      const settings = document.createElement('div');
      settings.className = 'llm-settings';
      settings.id = 'llm-settings-' + String(win.id).replace(/[^\w-]/gu, '_');
      settings.hidden = true;
      settings.setAttribute('role', 'group');
      settings.setAttribute('aria-label', 'Pi model settings');

      const gear = document.createElement('button');
      gear.type = 'button';
      gear.className = 'llm-gear';
      gear.textContent = '⚙';
      gear.title = 'Model settings';
      gear.setAttribute('aria-label', 'Pi model settings');
      gear.setAttribute('aria-controls', settings.id);
      gear.setAttribute('aria-expanded', 'false');

      const nextStep = document.createElement('p');
      nextStep.className = 'llm-next';
      nextStep.hidden = true;

      const modeSel = document.createElement('select');
      modeSel.setAttribute('aria-label', 'Pi model provider');
      modeSel.innerHTML = [
        '<option value="webgpu">LFM3-1.7B (WebGPU)</option>',
        '<option value="cpu">LFM3-1.7B (CPU)</option>',
        '<option value="endpoint">Ollama / OpenAI URL</option>',
      ].join('');

      const preloadBtn = document.createElement('button');
      preloadBtn.type = 'button';
      preloadBtn.textContent = 'Load Model';
      preloadBtn.title = 'Download LFM3-1.7B and load it in this browser';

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

      // The provider's own words ("Endpoint ready (200)", "Downloading … (42%)"), next to its controls
      const detailEl = document.createElement('span');
      detailEl.className = 'llm-detail';

      let autoOpened = false, neededSetup = false;
      const openSettings = (/** @type {boolean} */ open, { auto = false } = {}) => {
        settings.hidden = !open;
        gear.setAttribute('aria-expanded', String(open));
        autoOpened = open && auto;
      };
      gear.onclick = () => openSettings(Boolean(settings.hidden));

      const showModel = (/** @type {import('@tendriller/kit/helpers/local-llm-server').LlmStatus} */ st) => {
        if (!llmStatusEl) return;
        const busy = st.phase === 'loading' || st.phase === 'busy';
        modeSel.value = st.mode;
        modeSel.disabled = busy;
        /** @type {HTMLOptionElement} */ (modeSel.querySelector('[value="webgpu"]')).disabled = !st.webgpuSupported;
        epWrap.hidden = st.mode !== 'endpoint';
        for (const field of [urlIn, modelIn, keyIn]) field.disabled = busy;
        preloadBtn.hidden = st.mode === 'endpoint';
        preloadBtn.disabled = busy || st.phase === 'ready';
        preloadBtn.textContent = st.phase === 'ready' ? '✓ Ready' : st.phase === 'loading' ? 'Loading…' : 'Load Model';
        detailEl.textContent = detailEl.title = st.detail ?? '';
        const summary = llmSummary(st, llmServer?.getConfig() ?? { mode: st.mode, baseUrl: urlIn.value, endpointModel: modelIn.value });
        llmStatusEl.textContent = summary.text;
        llmStatusEl.title = st.detail ?? '';
        llmStatusEl.dataset.phase = summary.needsSetup ? 'error' : st.phase;
        gear.classList.toggle('attention', summary.needsSetup);
        nextStep.hidden = !summary.needsSetup;
        nextStep.textContent = summary.nextStep;
        // Open by itself when Pi just lost its working model; close again once it works, unless
        // the person opened it themselves
        if (summary.needsSetup && !neededSetup && settings.hidden) openSettings(true, { auto: true });
        else if (!summary.needsSetup && neededSetup && autoOpened && st.phase === 'ready') openSettings(false);
        neededSetup = summary.needsSetup;
      };
      llmServer = createLocalLlmServer({
        onStatus: showModel,
        onToken: (/** @type {string} */ chunk) => {
          if (!llmStatusEl) return;
          const clean = String(chunk ?? '').replace(/\s+/gu, ' ');
          if (clean.trim()) llmStatusEl.textContent = `Streaming: …${clean.slice(-36)}`;
        },
      });
      showModel(llmServer.getStatus());

      const server = llmServer;
      const syncConfig = () => {
        const mode = modeSel.value;
        try {
          server.setConfig({ mode, baseUrl: urlIn.value, endpointModel: modelIn.value, apiKey: keyIn.value });
        } catch (error) {
          showModel(server.getStatus());
          detailEl.textContent = /** @type {Error} */ (error).message;
        }
      };
      modeSel.onchange = syncConfig;
      urlIn.onchange = syncConfig;
      modelIn.onchange = syncConfig;
      keyIn.onchange = syncConfig;
      preloadBtn.onclick = () => void server.preload().catch(() => {});

      llmBar.append(tag, llmStatusEl, gear);
      settings.append(nextStep, modeSel, preloadBtn, epWrap, detailEl);
      body.replaceChildren(llmBar, settings, termMount);
    } else {
      body.replaceChildren(termMount);
    }

    /** @type {string | null} */
    let lastText = null;
    // The record of a long output holds only its end: this is all that was read of it here
    /** @type {import('@chronolog/wasm-os/run-output').FollowedOutput | null} */
    let seen = null;
    const renderProcScreen = (/** @type {ProcRecord | null | undefined} */ proc, { force = false } = {}) => {
      if (!proc || destroyed) return;
      if (sharedNano && proc.tty && (proc.tty.cols !== displayedTty?.cols || proc.tty.rows !== displayedTty?.rows)) {
        displayedTty = proc.tty;
        term.fit();
      }
      // A past step is not where the process went: it is shown by itself
      const past = Boolean(scrubber?.historical);
      const read = followOutput(past ? null : seen, proc);
      if (!past) seen = read;
      const { text, dropped } = read;
      if (text !== lastText || force) {
        lastText = text;
        term.setAnsiText(text, { force, historical: scrubber?.historical, dropped });
        exitChoice?.rendered();
      }
    };

    const showHttpStatus = (/** @type {string} */ text) => { if (!destroyed && llmStatusEl) llmStatusEl.textContent = text; };
    const httpEffects = isPiAgent ? createVirtualHttpEffects({
      scope: `${session.applicationId}:${win.isLocal ? 'private' : 'shared'}`,
      author: /** @type {{ id?: string }} */ (session).id ?? session.publicKeyHex,
      live: effect => !destroyed && !scrubber?.historical && (win.isLocal || canWrite()) &&
        matchesVirtualHttpEffect(procOf(win), effect),
      invoke: request => /** @type {NonNullable<typeof llmServer>} Pi has one */ (llmServer).handleVirtualHttpRequest(request),
      notice: showHttpStatus,
      async submit(command, args, options) {
        // A shared model call is a paid external request that should run once, and two tabs or peers
        // may each fold their own claim first. Waiting for a final claim would hold every model turn
        // for the log's whole backdating window, so the claim is optimistic: push it, pull once, and
        // dispatch only if this device's claim still wins. Of two devices that both do this, at
        // least one sees the other's claim, and the log admits one receipt. Only a backdated claim
        // that arrives late can cause a second call; its receipt is then refused.
        const check = async (/** @type {import('@chronolog/peer-session').LogOperation} */ op) => {
          let outcome = await op.materialized();
          if (outcome.outcome === 'accepted' && command === 'claimVirtualHttp' && !win.isLocal && typeof session.sync === 'function') {
            await session.sync();
            outcome = (await op.inspect()).materialized ?? outcome;
          }
          if (outcome.outcome !== 'accepted') throw Error(outcome.rejectionCode ?? 'Virtual HTTP operation refused.');
        };
        const prior = win.isLocal ? null : await session.operations.get(options.operationId);
        if (prior) return check(prior);
        const topic = win.procTopic;
        const updates = [{ topic, command, input: { command, arguments: args } }];
        if (win.isLocal) await jobFor(win).submitBatch(updates, options);
        else await check(await session.submit({ domain: resolveDesktopDomain(session), ...options, updates, attest: true }));
        if (command === 'completeVirtualHttp' && !destroyed) await refreshFor(win);
      },
    }) : null;

    const fulfillVirtualHttpIfNeeded = (/** @type {ProcRecord} */ proc) => {
      if (!httpEffects || destroyed || scrubber?.historical || (!win.isLocal && !canWrite())) return;
      void virtualHttpEffect(proc).then(effect => httpEffects.run(effect, { allowDispatch: thisTabInteracted })).catch(error => {
        showHttpStatus(/virtual_http_claimed/u.test(error.message) ? 'Another tab claimed this model request.' : error.message);
      });
    };

    const inputControl = document.createElement('div');
    // A draft indicator inside the terminal's layout changes its row count.
    // That resize creates another draft and can prevent a receipt barrier.
    inputControl.className = 'pane-row process-draft';
    inputControl.hidden = true;
    const cancelInput = document.createElement('button');
    cancelInput.type = 'button';
    cancelInput.textContent = 'Cancel';
    cancelInput.hidden = true;
    const retryInput = document.createElement('button');
    retryInput.type = 'button';
    retryInput.textContent = 'Retry';
    retryInput.hidden = true;
    const discardInput = document.createElement('button');
    discardInput.type = 'button';
    discardInput.textContent = 'Discard draft';
    discardInput.hidden = true;
    inputControl.append(cancelInput, retryInput, discardInput);
    if (!staged) body.append(inputControl);
    /** @type {ReturnType<typeof setTimeout> | null} */
    let cancelRevealTimer = null;
    let cancelVisible = false;
    const syncInputControl = (/** @type {ControllerStatus} */ st) => {
      if (st?.canCancelCommit) {
        if (!cancelVisible && cancelRevealTimer === null) {
          cancelRevealTimer = setTimeout(() => {
            cancelRevealTimer = null;
            if (destroyed || !provisional.getState().canCancelCommit) return;
            cancelVisible = true;
            cancelInput.hidden = false;
            inputControl.hidden = false;
          }, 1500);
        }
      } else {
        if (cancelRevealTimer !== null) {
          clearTimeout(cancelRevealTimer);
          cancelRevealTimer = null;
        }
        cancelVisible = false;
      }
      cancelInput.hidden = !(st?.canCancelCommit && cancelVisible);
      const showRetry = Boolean(st?.canFlushNow && (st.phase === 'conflict' || st.receiptUnknown));
      retryInput.hidden = !showRetry;
      retryInput.textContent = st?.receiptUnknown ? 'Check receipt' : 'Retry';
      discardInput.hidden = !st?.hasDraft;
      inputControl.hidden = cancelInput.hidden && retryInput.hidden && discardInput.hidden;
    };
    const provisional = makeProvisional(win, group, {
      staged, controls: staged ? draftControls(body) : null,
      debounceMs: 80,
      maxWaitMs: 350,
      previewDebounceMs: isRawTui ? 16 : 0,
      previewMaxWaitMs: 60,
      orderedInput: true,
      rebaseLineMode: () => shouldRebaseLineInput(latestDisplayProc ?? procOf(win), { stagedEditor: isNano }),
      holdForBarrier: manifest.holdForBarrier,
      onDisplayProc: (proc, meta) => {
        latestDisplayProc = proc;
        if (!scrubber?.historical) {
          renderProcScreen(proc, { force: true });
          if (staged && meta?.provisional && terminalPreviewBarrier(proc) &&
              provisional.getState().localDraft && !provisional.getState().committingBatch) void provisional.flush();
          if (!meta?.provisional) {
            if (isRawTui && isFocused(win.id)) syncTtySize();
            fulfillVirtualHttpIfNeeded(proc);
          }
        }
      },
      onStatus: st => {
        if (st.staleDraft || st.refused || st.receiptUnknown) exitChoice?.reset();
        pendingExit = Boolean(st.pendingExit);
        if (!staged) syncInputControl(st);
        onSyncStatus?.(st);
      },
      onError: err => { exitChoice?.reset(); console.error('[tui provisional failed]', win.pid, err, err?.cause ?? ''); },
    });

    cancelInput.onclick = () => { exitChoice?.reset(); provisional.cancelCommit(); };
    retryInput.onclick = () => { void provisional.flush(); };
    discardInput.onclick = () => { exitChoice?.reset(); provisional.discardDraft(); };
    const heldLine = ({ localDraft, staleDraft } = provisional.getState()) => {
      if (staleDraft || localDraft?.forceImmediate || localDraft?.ops.length !== 1) return null;
      const [op] = localDraft.ops;
      return op.deferPreview ? /** @type {string} what was typed */ (op.data) : null;
    };
    let flushing=false;
    /**
     * @param {{ cols?: number, rows?: number, force?: boolean, fromShell?: boolean }} [options]
     */
    const queueResize = ({ cols, rows, force = false, fromShell = false } = {}) => {
      if (destroyed || scrubber?.historical || (!win.isLocal && (!canWrite() || (!thisTabInteracted && !fromShell)))) return;
      if (staged || sharedNano || flushing || !cols || !rows) return;
      const state = provisional.getState();
      if (heldLine(state) || state.staleDraft) return;
      const curProc = latestDisplayProc ?? procOf(win);
      const cur = curProc?.tty;
      // Cooked line-mode REPLs wrap locally in each viewer's xterm; only commit shared
      // resize steps when POSIX TTY discipline requires it (raw TUIs or local processes).
      if (!shouldCommitSharedResize(curProc, { isLocal: win.isLocal })) return;
      const narrowerThanRemote = Boolean(cur?.cols && cols < cur.cols);
      if (!force && !isFocused(win.id) && !narrowerThanRemote) return;
      // Focus transfer, layout and ResizeObserver can all request the same
      // dimensions before the first resize reaches a heavyweight process.
      const pending = state.localDraft?.ops.findLast((/** @type {Op} */ op) => op.opKind === 'resize') ??
        state.committingBatch?.ops.findLast((/** @type {Op} */ op) => op.opKind === 'resize');
      const target = pending ?? cur;
      if (target?.cols === cols && target.rows === rows) return;
      const stdinPending = Boolean(
        state.localDraft?.ops.some((/** @type {Op} */ op) => op.opKind === 'stdin') ||
        state.committingBatch?.ops.some((/** @type {Op} */ op) => op.opKind === 'stdin'),
      );
      const promptPending = isPiAgent && state.localDraft?.ops.some((/** @type {Op} */ op) => op.opKind === 'stdin');
      const cooked = isCookedLineTty(cur);
      provisional.enqueue({ opKind: 'resize', cols, rows, barrier: !stdinPending && !promptPending && (force || narrowerThanRemote || cooked) });
    };

    const syncTtySize = ({ force = false, fromShell = false } = {}) => {
      const size = term.getSize?.();
      if (size?.cols && size?.rows) queueResize({ cols: size.cols, rows: size.rows, force, fromShell });
    };

    function deliverInput(/** @type {string} */ data) {
      if (scrubbed().historical || provisional.getState().staleDraft || (!win.isLocal && !canWrite())) return;
      thisTabInteracted = true;
      const xterm = term.terminal;
      const buffer = xterm?.buffer.active;
      const prompt = (isNano || staged) && buffer ? buffer.getLine(buffer.baseY + xterm.rows - 3)?.translateToString(true) : '';
      const tty = getLineTty?.();
      const policy = terminalInputPolicy({ appName: win.appName, data, prompt, tty });
      const predicted = isRawTui && (!isNano || editorGrid(win.appName, xterm)) && !policy.barrier && !prompt?.startsWith('Save modified buffer?')
        ? term.predictRawInput(data)
        : false;
      provisional.enqueue({
        opKind: 'stdin',
        data,
        predicted,
        ...(predicted && policy.deferPreview && { deferPreview: true }),
        flushVfs: policy.flushVfs,
        barrier: policy.barrier,
      });
    }
    const type = (/** @type {string} */ data) => {
      if (scrubbed().historical || provisional.getState().staleDraft || (!win.isLocal && !canWrite())) return;
      if (pendingExit || exitChoice?.input(data)) return;
      term.feedbackRawInput?.(data);
      deliverInput(data);
    };
    const term = createTerminalWidget(termMount, {
      mode: isRawTui ? 'tui' : 'shell',
      rawKeys: isRawTui,
      getSharedGrid: sharedNano ? () => displayedTty : null,
      frameLayout: manifest.frameLayout,
      predictMinCol: manifest.predictMinCol,
      historyKey: `desktop-tui:${pageId}:${win.pid}`,
      prompt: () => `${win.pid}>`,
      getLineTty,
      onRawData: type,
      onInterrupt: isJob ? null : () => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        if (isPiAgent && provisional.discardDraft()) return;
        provisional.enqueue({ opKind: 'signal', signal: 'SIGINT', barrier: true });
      },
      onResize: (/** @type {{ cols: number, rows: number }} */ { cols, rows }) => {
        const cur = (latestDisplayProc ?? procOf(win))?.tty;
        const narrower = Boolean(cur?.cols && cols < cur.cols);
        queueResize({ cols, rows, force: narrower });
      },
      onSubmit: (/** @type {string} */ line) => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        provisional.enqueue({ opKind: 'stdin', data: `${line}\n`, barrier: true });
      },
    });
    if (isNano) {
      termMount.style.position = 'relative';
      exitChoice = nanoExit(termMount, /** @type {Parameters<typeof nanoExit>[1]} xterm */ (term.terminal), deliverInput, (action,name) => {
        const op=editorExit(procOf(win),action,name);
        if (!op) return false;
        provisional.enqueue(op);
        return true;
      });
    }
    registerTerminal(term); // the touch key bar (key-bar.mjs)
    if (isRawTui) {
      term.el.addEventListener('pointerdown', () => {
        thisTabInteracted = true;
        syncTtySize({ force: true });
      });
    }

    let lastProcSig = '';
    let wasHistorical = false;
    scrubber = scrubberFor(win, body, proc => {
      if (scrubbed().historical) {
        exitChoice?.reset();
        // A historical step can have identical stdout but must hide local typing.
        renderProcScreen(proc, { force: !wasHistorical });
        wasHistorical = true;
      } else {
        renderProcScreen(latestDisplayProc ?? proc, { force: wasHistorical });
        if (wasHistorical) {
          wasHistorical = false;
          // Repaint the current draft without delivering input a second time.
          for (const data of heldLine()?.match(/[\x20-\x7e]+|\x7f/gu) ?? []) term.predictRawInput(data);
        }
        if (isRawTui && isFocused(win.id)) syncTtySize();
        fulfillVirtualHttpIfNeeded(proc);
      }
    });

    /** @type {ReturnType<typeof createProcessCoprocessor> | null} */
    let coprocessor = null;
    const endCoprocessor = () => {
      if (!coprocessor) return;
      coprocessor.stop();
      coprocessor = null;
      onStepping(win, false);
    };
    const coprocNotice = document.createElement('div');
    coprocNotice.className = 'pane-row process-draft';
    coprocNotice.hidden = true;
    const coprocText = document.createElement('span');
    const coprocContinue = document.createElement('button');
    coprocContinue.type = 'button';
    coprocContinue.textContent = 'Continue';
    coprocContinue.hidden = true;
    const coprocDismiss = document.createElement('button');
    coprocDismiss.type = 'button';
    coprocDismiss.textContent = 'Dismiss';
    coprocDismiss.onclick = () => { coprocNotice.hidden = true; };
    coprocNotice.append(coprocText, coprocContinue, coprocDismiss);
    body.append(coprocNotice);
    const showCoprocNotice = (/** @type {string} */ text, { canContinue = false } = {}) => {
      if (destroyed) return;
      coprocText.textContent = text;
      coprocContinue.hidden = !canContinue;
      coprocNotice.hidden = false;
    };
    coprocContinue.onclick = () => {
      coprocNotice.hidden = true;
      endCoprocessor();
      const cur = procOf(win);
      if (cur) ensureCoprocessor(cur);
    };
    const silent = silenceNotice({ win, silence, tree: () => treeOf(win), stop: pid => jobFor(win).submitBatch([stopUpdate(win.procTopic, pid)], {}),
      onChange: () => {
        const cur = procOf(win);
        if (silent.shown) endCoprocessor();
        else if (cur) ensureCoprocessor(cur);
      } });
    body.append(silent.row);
    const ensureCoprocessor = (/** @type {ProcRecord} */ proc) => {
      if (destroyed || win.isLocal || scrubber?.historical || !canWrite()) return;
      if (!processLiveStatus(proc).cooperative) {
        if (!coprocNotice.hidden && proc?.status !== 'yielded') coprocNotice.hidden = true;
        return;
      }
      if (!silence.mayStep(silenceKey(win, win.pid), proc)) return;
      if (!coprocessor) {
        coprocessor = createProcessCoprocessor({
          pid: win.pid,
          peerId: tabId,
          by: shortWho(),
          // Its window's program runs as long as it takes; `silence` pauses one that shows nothing
          maxQuanta: Number.MAX_SAFE_INTEGER,
          signals: group?.signals ?? null,
          getProc: async () => procOf(win),
          async stepProc(_pid, curProc, signal) {
            if (destroyed || !canWrite() || signal?.aborted) return { stepped: false, yielded: false, proc: curProc };
            // Fenced to the step it resumes: another device's step that came first refuses this one
            const wake = processWake(curProc, Date.now());
            if (!wake?.args || !silence.mayStep(silenceKey(win, win.pid), curProc)) return { stepped: false, yielded: false, proc: curProc };
            try {
              await jobFor(win).submitBatch([stepUpdate(win.procTopic, wake.args)],
                { operationId: `wake.${crypto.randomUUID()}`, authorTimeMs: Date.now(), signal });
              silence.stepped(silenceKey(win, win.pid));
            } catch (error) {
              // Interrupted by other work of this page, not by this window: tried again like a step another device took
              const { name, code } = /** @type {Error & { code?: string }} */ (error);
              if (!signal.aborted && (name === 'AbortError' || code === 'kernel:interrupted')) throw Object.assign(new Error('proc:stale', { cause: error }), { code: 'proc:stale' });
              throw error;
            }
            await refreshFor(win);
            const next = procOf(win);
            return { stepped: true, yielded: next?.status === 'yielded', proc: next };
          },
          onError: (err, op) => {
            console.warn('[process coprocessor]', win.pid, op, err);
            const plain = friendlyError(err);
            const msg = plain ? `${plain.title} ${plain.next}` : `Background step failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
            showCoprocNotice(msg, { canContinue: procOf(win)?.status === 'yielded' });
          },
        });
        onStepping(win, true);
        coprocessor.start();
      } else {
        void coprocessor.tick().catch(() => {});
      }
    };

    return {
      /** Keys typed before this program had the keyboard */
      type(/** @type {string} */ data) { if (data) type(data); },
      focusFromShell() {
        term.focus();
        // Keyboard launches have no pointerdown in the new terminal. Size
        // this job before the first key without enabling other tab effects.
        if (isJob && !win.isLocal) syncTtySize({ force: true, fromShell: true });
      },
      fit() {
        term.fit();
        if (isRawTui) syncTtySize({ force: true });
      },
      async flush(/** @type {Parameters<Provisional['flush']>[0]} */ options) {
        flushing=true;
        try {await provisional.flush(options)}
        finally {flushing=false}
      },
      cancelCommit: () => provisional.cancelCommit(),
      discardDraft: () => provisional.discardDraft(),
      dismissRefusal: () => provisional.dismissRefusal(),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        // A child may read what is typed here: its steps leave this process as it was
        provisional.changed();
        const reqId = proc.frame?.request?.id ?? '';
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${outputLength(proc)}:${proc.stepHistory?.length ?? 0}:${proc.tty?.cols ?? 0}x${proc.tty?.rows ?? 0}:${reqId}:${proc.httpRequest ? '1' : '0'}`;
        if (sig === lastProcSig) {
          if (heldLine()) provisional.onCommittedProc(proc);
          else if (staged) provisional.checkDraft(proc);
          return;
        }
        lastProcSig = sig;
        scrubbed().update(proc);
        provisional.onCommittedProc(proc);
        ensureCoprocessor(proc);
      },
      destroy() {
        destroyed = true;
        if (cancelRevealTimer !== null) {
          clearTimeout(cancelRevealTimer);
          cancelRevealTimer = null;
        }
        endCoprocessor();
        silent.destroy();
        exitChoice?.destroy();
        provisional.destroy();
        llmServer?.destroy();
        term.destroy();
      },
    };
  }

  function mountCanvasBody(/** @type {ProcWindow} */ win, /** @type {HTMLElement} */ body, /** @type {BodyOptions} */ { onSyncStatus = null, group = null } = {}) {
    const cursorTopic = `os-canvas-cursor:${win.pid}`;
    let lastCursorSent = 0;
    /** @type {ProcRecord | null} */
    let latestDisplayProc = null;
    const cursorAc = new AbortController();
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(host);

    /** @type {Scrubber | undefined} */
    let scrubber;
    const scrubbed = () => /** @type {Scrubber} mounted before any input */ (scrubber);

    const staged = stagedFor(win);
    const provisional = makeProvisional(win, group, {
      staged, controls:staged ? draftControls(body) : null,
      debounceMs: 50,
      maxWaitMs: 250,
      onDisplayProc: proc => {
        latestDisplayProc = proc;
        if (!scrubber?.historical && proc) {
          view.update(proc.frame, proc);
        }
      },
      onStatus: st => onSyncStatus?.(st),
      onRemoteDraft: (/** @type {string} */ from, /** @type {string} */ label, /** @type {Parameters<NonNullable<typeof view.setRemoteDraft>>[2]} */ overlay) => view.setRemoteDraft?.(from, label, overlay),
      onError: err => console.error('[canvas provisional failed]', win.pid, err),
    });

    const view = createCanvasAppView(host, {
      authorLabel: shortWho(),
      onCursor: cursor => {
        if (staged || !group?.viewers().length) return;
        const now = Date.now();
        if (cursor && now - lastCursorSent < 45) return;
        lastCursorSent = now;
        void group.signals?.send(cursorTopic, { from: tabId, label: shortWho(), cursor }).catch(() => {});
      },
      onDraftOverlay: overlay => {
        if (!staged && !win.isLocal) provisional.setDraftOverlay(overlay);
      },
      onAction: action => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        provisional.enqueue({ opKind: 'message', data: action, ...canvasInputPolicy(action) });
      },
    });

    const silent = silenceNotice({ win, silence, tree: () => treeOf(win), stop: pid => jobFor(win).submitBatch([stopUpdate(win.procTopic, pid)], {}) });
    body.append(silent.row);

    let lastCanvasSig = '';
    scrubber = scrubberFor(win, body, proc => {
      const target = scrubbed().historical ? proc : (latestDisplayProc ?? proc);
      if (target) view.update(target.frame, target);
    });

    const signals = group?.signals;
    if (signals) {
      void (async () => {
        try {
          for await (const sig of signals.subscribe({ topics: [cursorTopic], signal: cursorAc.signal })) {
            const p = /** @type {{ from?: unknown, label?: string, cursor: Parameters<NonNullable<typeof view.setRemoteCursor>>[2] } | undefined} */ (sig?.payload);
            if (!p || typeof p.from !== 'string' || p.from === tabId) continue;
            view.setRemoteCursor?.(p.from, p.label, p.cursor);
          }
        } catch {}
      })();
    }

    return {
      flush: (/** @type {Parameters<Provisional['flush']>[0]} */ options) => provisional.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.nextDeadlineMs ?? ''}:${proc.stepHistory?.length ?? 0}:${proc.frame?.count ?? 0}`;
        if (sig !== lastCanvasSig) {
          lastCanvasSig = sig;
          scrubbed().update(proc);
          provisional.onCommittedProc(proc);
        }
      },
      destroy() {
        cursorAc.abort();
        silent.destroy();
        provisional.destroy();
        view.destroy?.();
      },
    };
  }

  function mountViewBody(/** @type {ProcWindow} */ win, /** @type {HTMLElement} */ body, /** @type {BodyOptions} */ { onSyncStatus = null, group = null } = {}) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.flex = '1';
    const meta = document.createElement('div');
    meta.className = 'cterm-meta view-meta';
    const host = document.createElement('div');
    pad.append(meta, host);
    body.replaceChildren(pad);

    /** @type {ProcRecord | null} */
    let latestDisplayProc = null;
    let latestIsProvisional = false;
    /** @type {Scrubber | undefined} */
    let scrubber;
    const scrubbed = () => /** @type {Scrubber} mounted before any input */ (scrubber);
    let displayed = '';

    const renderViewProc = (/** @type {ProcRecord | null | undefined} */ proc, provisionalFlag = false) => {
      if (!proc) return;
      const version = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.frame?.count ?? 0}:${provisionalFlag ? 'p' : 'c'}`;
      if (displayed === version && !provisionalFlag) return;
      displayed = version;
      meta.textContent = `${proc.frame?.count ?? 0} rows · Step ${proc.step}${provisionalFlag ? ' · provisional' : ''}`;
      renderer.update(proc.frame);
    };

    const staged = stagedFor(win);
    const provisional = makeProvisional(win, group, {
      staged, controls:staged ? draftControls(body) : null,
      debounceMs: 80,
      maxWaitMs: 350,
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
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        const { replaceKey, barrier } = viewInputPolicy(action);
        provisional.enqueue({ opKind: 'message', data: { action, ...payload }, replaceKey, barrier });
      },
    });

    scrubber = scrubberFor(win, body, proc => {
      if (scrubbed().historical) renderViewProc(proc, false);
      else renderViewProc(latestDisplayProc ?? proc, latestDisplayProc ? latestIsProvisional : false);
    });

    return {
      flush: (/** @type {Parameters<Provisional['flush']>[0]} */ options) => provisional.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        scrubbed().update(proc);
        provisional.onCommittedProc(proc);
      },
      destroy() {
        provisional.destroy();
        renderer.destroy();
      },
    };
  }
  return { mountTuiBody, mountCanvasBody, mountViewBody };
}
