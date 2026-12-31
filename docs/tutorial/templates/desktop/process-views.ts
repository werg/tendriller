import { createProcessCoprocessor, processLiveStatus } from '@chronolog/wasm-os/proc-coprocessor';
import type { CommandUpdate, ProcRecord } from '@chronolog/wasm-os/shapes';
import { isCookedLineTty, shouldCommitSharedResize, shouldRebaseLineInput, slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
import { followOutput, outputLength, type FollowedOutput } from '@chronolog/wasm-os/run-output';
import type { LogOperation } from '@chronolog/peer-session';
import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { processWake, writerWait } from '@tendriller/kit/helpers/process-scheduler';
import { createSilenceWatch, silenceKey, type SilenceWatch } from '@tendriller/kit/helpers/silent-steps';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import type { ProgramResumeHint, ProgramStatusSummary } from '@tendriller/kit/helpers/terminal-osc';
import { createLocalLlmServer, llmSummary, type LlmStatus } from '@tendriller/kit/helpers/local-llm-server';
import { createVirtualHttpEffects, matchesVirtualHttpEffect, virtualHttpEffect } from '@tendriller/kit/helpers/virtual-http-effects';
import type { WindowGroup } from '@tendriller/kit/helpers/window-group';
import { stepUpdate, stopUpdate } from './process-submit.ts';
import { draftRow, interrupting, processDraft, type DraftSession, type InputStatus, type ProcessDraft, type ShownProcess, type WindowStatus } from './process-draft.ts';
import { friendlyError, procFailureReason } from './friendly-failures.ts';
import { nanoExit, editorExit } from './nano-exit.ts';
import { editorGrid, terminalInputPolicy, viewInputPolicy } from './interaction-policy.ts';
import { processManifestOf } from './app-manifest.ts';
import { silenceNotice } from './silent-program.ts';
import {
  EMPTY_PROGRAM_STATUS,
  acknowledgeTerminalStatus,
  notifyTerminalProcessExit,
  programNotice,
  programStatusChrome,
  programTitle,
  wantAttention,
} from './program-chrome.ts';
import { programs, speaksFor, utf8Bytes } from '@tendriller/kit/helpers/terminal-who';
import { registerTerminal } from './key-bar.ts';
import type { DesktopWindow } from './desktop-store.ts';
import type { DesktopContext, DesktopSession } from './page.ts';
import type { mountProcessScrubber } from './scrubber.ts';

export type { ProcRecord };
/** A window that shows one process; `job` marks a terminal's foreground job. */
export type ProcWindow = DesktopWindow & { pid: string; procTopic: string; job?: unknown };
/** The people in a process window's presence group, and their signals. */
export type ProcessGroup = Pick<WindowGroup, 'viewers'> & { signals?: WindowGroup['signals'] | null };
export interface BodyOptions {
  onSyncStatus?: ((status: WindowStatus) => unknown) | null;
  group?: ProcessGroup | null;
  onProgramStatus?: ((summary: ProgramStatusSummary) => unknown) | null;
  onProgramResume?: ((hint: ProgramResumeHint) => unknown) | null;
}
export type ProcessSession = DesktopSession & { applicationId: string; publicKeyHex: string };
export type Scrubber = ReturnType<typeof mountProcessScrubber>;

export interface DesktopProcessViewsOptions {
  /** Shared input is shown here alone until Done is chosen. */
  previewUntilDone?: () => unknown;
  session: ProcessSession;
  pageId: string;
  tabId: string;
  shortWho: () => string;
  canWrite: () => unknown;
  isFocused: (id: string) => unknown;
  procOf: (win: ProcWindow) => ProcRecord | null | undefined;
  /** The processes of the window's tree. */
  treeOf: (win: ProcWindow) => Readonly<Record<string, ProcRecord>> | null | undefined;
  jobFor: (win: ProcWindow) => { submitBatch(updates: readonly CommandUpdate[], options: object): Promise<unknown> };
  /** Counts the steps this device runs of which nothing shows. */
  silence?: SilenceWatch;
  refreshFor: (win: ProcWindow) => Promise<unknown>;
  /** Bring the window forward: a program's notification was asked to be shown. */
  revealWindow?: (id: string) => unknown;
  /** Launch a URL in the Desktop's default Browser app (OSC 777 open-url or clicked links). */
  openBrowserUrl?: (url: string, options?: { newTab?: boolean }) => unknown;
  scrubberFor: (win: ProcWindow, body: HTMLElement, render: (proc: ProcRecord) => unknown) => Scrubber;
  activity?: DesktopContext['activity'] | null;
  /** A window begins, or ceases, to step its shared process. */
  onStepping?: (win: ProcWindow, stepping: boolean) => unknown;
  /** The account that what this device signs counts for: a program that waits for it is stepped here. */
  account?: () => string | null | undefined;
  /** How an account is shown to people. */
  accountName?: (account: string) => string;
  /** Live OSC 7501 program status updates for standalone TUI windows. */
  onProgramStatus?: (winId: string, summary: ProgramStatusSummary) => unknown;
}

interface WindowDraftOptions {
  staged: boolean;
  together?: (proc: ProcRecord | null | undefined) => boolean;
  onShown: (proc: ProcRecord, about: ShownProcess) => unknown;
  onStatus?: (status: InputStatus) => unknown;
}

export function desktopProcessViews({
  previewUntilDone = () => false,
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
  activity = null,
  onStepping = () => {},
  silence = createSilenceWatch(),
  revealWindow = () => {},
  openBrowserUrl = undefined,
  account = () => null,
  accountName,
  onProgramStatus: onDesktopProgramStatus = undefined,
}: DesktopProcessViewsOptions) {
  // A private window's input is nobody else's to see, so there is nothing to hold back
  const stagedFor = (win: ProcWindow) => Boolean(!win.isLocal && previewUntilDone());

  const openDraft = (win: ProcWindow, { staged, together, onShown, onStatus }: WindowDraftOptions): ProcessDraft => processDraft({
    pid: win.pid,
    topic: win.procTopic,
    session: win.isLocal ? null : session as unknown as DraftSession,
    writeLocal: updates => jobFor(win).submitBatch(updates, {}),
    staged,
    ...(together ? { together } : {}),
    async preview(updates) {
      const { outcomes, states } = await session.simulate({ updates, states: [win.procTopic] });
      const refused = outcomes.length === 0 || outcomes.some(at => at.outcome !== 'accepted');
      const tree = states?.[win.procTopic] as { procs?: Record<string, ProcRecord> } | undefined;
      return { proc: refused ? null : slimProcessRecord(tree?.procs?.[win.pid] ?? null), code: refused ? procFailureReason(outcomes) : null };
    },
    procOf: () => procOf(win),
    onShown,
    onStatus: st => onStatus?.(st),
    onWritten(write) {
      // The record names the write that last typed into a program: which of them were typed here
      // decides who answers its queries (terminal-who.ts)
      for (const id of write.commandIds) programs.of(win.pid).mine.add(id);
      const label = win.title || win.appName || 'Process';
      void activity?.track(label, () => write.materialized(), { detail: `Running ${label}…` }).catch(() => {});
    },
    onError: error => console.error('[process input]', win.pid, error),
  });
  /** The row with Done, Discard and what was refused. */
  const rowFor = (body: HTMLElement, draft: () => ProcessDraft) => draftRow(body, {
    onDone: () => draft().flush({ done: true }), onDiscard: () => draft().discard(), onDismiss: () => draft().dismiss(),
  });

  /** A line at a window whose program waits for somebody else's device. A terminal's job has its own line. */
  const writerRow = (win: ProcWindow, body: HTMLElement) => {
    const row = document.createElement('div');
    row.className = 'pane-row process-draft writer-wait';
    row.setAttribute('role', 'status');
    row.hidden = true;
    body.append(row);
    return () => {
      const wait = win.job ? null : writerWait(procOf(win), account(), accountName, { local: Boolean(win.isLocal) });
      row.hidden = !wait;
      // Told once: a status region reads out every change
      if (wait && row.textContent !== wait.text) row.textContent = wait.text;
    };
  };

  function mountTuiBody(win: ProcWindow, body: HTMLElement, {
    onSyncStatus = null,
    group = null,
    onProgramStatus: onBodyProgramStatus = null,
    onProgramResume = null,
  }: BodyOptions = {}) {
    let destroyed = false;
    let scrubber: Scrubber | undefined;
    // Mounted before any input can arrive
    const scrubbed = () => scrubber as Scrubber;
    const staged = stagedFor(win);
    const isJob = Boolean(win.job);
    const manifest = processManifestOf(win.appName, { isJob });
    const isPiAgent = manifest.virtualHttp;
    // A foreground job of a terminal: keys go to its tty as typed, and its line discipline
    // echoes, edits and turns ^C, ^\ and ^Z into signals as its termios says.
    const isRawTui = manifest.isRawTui;
    const isNano = manifest.isNano;
    const sharedNano = isNano && !win.isLocal;
    const getLineTty = !isNano ? () => draft.shown?.tty : null;
    let exitChoice: ReturnType<typeof nanoExit> | undefined;
    let pendingExit = false;
    let displayedTty = sharedNano ? procOf(win)?.tty : null;
    let llmServer: ReturnType<typeof createLocalLlmServer> | null = null;
    let llmStatusEl: HTMLElement | null = null;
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
      const openSettings = (open: boolean, { auto = false } = {}) => {
        settings.hidden = !open;
        gear.setAttribute('aria-expanded', String(open));
        autoOpened = open && auto;
      };
      gear.onclick = () => openSettings(Boolean(settings.hidden));

      const showModel = (st: LlmStatus) => {
        if (!llmStatusEl) return;
        const busy = st.phase === 'loading' || st.phase === 'busy';
        modeSel.value = st.mode;
        modeSel.disabled = busy;
        const webgpuOpt = modeSel.querySelector<HTMLOptionElement>('[value="webgpu"]');
        if (webgpuOpt) webgpuOpt.disabled = !st.webgpuSupported;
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
        onToken: (chunk: string) => {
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
          detailEl.textContent = error instanceof Error ? error.message : String(error);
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

    let lastText: string | null = null;
    // The record of a long output holds only its end: this is all that was read of it here
    let seen: FollowedOutput | null = null;
    const renderProcScreen = (proc: ProcRecord | null | undefined, { force = false } = {}) => {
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
        term.setAnsiText(text, { force, historical: scrubber?.historical, dropped, position: proc.stdoutBytes ?? utf8Bytes(proc.stdout ?? '') });
        exitChoice?.rendered();
      }
    };

    const showHttpStatus = (text: string) => { if (!destroyed && llmStatusEl) llmStatusEl.textContent = text; };
    const httpEffects = isPiAgent ? createVirtualHttpEffects({
      scope: `${session.applicationId}:${win.isLocal ? 'private' : 'shared'}`,
      author: (session as { id?: string }).id ?? session.publicKeyHex,
      live: effect => !destroyed && !scrubber?.historical && (win.isLocal || canWrite()) &&
        matchesVirtualHttpEffect(procOf(win), effect),
      invoke: request => (llmServer as NonNullable<typeof llmServer>).handleVirtualHttpRequest(request),
      notice: showHttpStatus,
      async submit(command, args, options) {
        // A shared model call is a paid external request that should run once, and two tabs or peers
        // may each fold their own claim first. Waiting for a final claim would hold every model turn
        // for the log's whole backdating window, so the claim is optimistic: push it, pull once, and
        // dispatch only if this device's claim still wins. Of two devices that both do this, at
        // least one sees the other's claim, and the log admits one receipt. Only a backdated claim
        // that arrives late can cause a second call; its receipt is then refused.
        const check = async (op: LogOperation) => {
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
        else await check(await session.submit({ ...options, updates }));
        if (command === 'completeVirtualHttp' && !destroyed) await refreshFor(win);
      },
    }) : null;

    const fulfillVirtualHttpIfNeeded = (proc: ProcRecord) => {
      if (!httpEffects || destroyed || scrubber?.historical || (!win.isLocal && !canWrite())) return;
      void virtualHttpEffect(proc).then(effect => httpEffects.run(effect, { allowDispatch: thisTabInteracted })).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        showHttpStatus(/virtual_http_claimed/u.test(message) ? 'Another tab claimed this model request.' : message);
      });
    };

    const row = rowFor(body, () => draft);
    // The newest key is drawn here already: a screen from before it would take it back
    let echoed = false;
    const draft = openDraft(win, {
      staged,
      together: proc => shouldRebaseLineInput(proc, { stagedEditor: isNano }),
      onShown: (proc, { open, newest }) => {
        if (scrubber?.historical || destroyed) return;
        const line = draft.heldLine(), before = lastText;
        if (newest || !echoed) renderProcScreen(proc, { force: line === null });
        if (line !== null && lastText !== before) redraw(line);
        if (!open) {
          if (isRawTui && isFocused(win.id)) syncTtySize();
          fulfillVirtualHttpIfNeeded(proc);
        }
      },
      onStatus: st => {
        if (st.refused !== null) { exitChoice?.reset(); pendingExit = echoed = false; }
        row(st);
        onSyncStatus?.(st);
      },
    });
    let flushing = false;
    const queueResize = ({ cols, rows, force = false, fromShell = false }: {
      cols?: number;
      rows?: number;
      force?: boolean;
      fromShell?: boolean;
    } = {}) => {
      if (destroyed || scrubber?.historical || (!win.isLocal && (!canWrite() || (!thisTabInteracted && !fromShell)))) return;
      if (staged || sharedNano || flushing || !cols || !rows) return;
      if (draft.heldLine() !== null || draft.refused !== null) return;
      const curProc = draft.shown;
      const cur = curProc?.tty;
      // Cooked line-mode REPLs wrap locally in each viewer's xterm; only commit shared
      // resize steps when POSIX TTY discipline requires it (raw TUIs or local processes).
      if (!shouldCommitSharedResize(curProc, { isLocal: win.isLocal })) return;
      const narrowerThanRemote = Boolean(cur?.cols && cols < cur.cols);
      if (!force && !isFocused(win.id) && !narrowerThanRemote) return;
      // Focus transfer, layout and ResizeObserver can all request the same
      // dimensions before the first resize reaches a heavyweight process.
      const target = draft.resizing ?? cur;
      if (target?.cols === cols && target.rows === rows) return;
      draft.act({ kind: 'resize', cols, rows }, { now: !draft.typing && (force || narrowerThanRemote || isCookedLineTty(cur)) });
    };

    const syncTtySize = ({ force = false, fromShell = false } = {}) => {
      const size = term.getSize?.();
      if (size?.cols && size?.rows) queueResize({ cols: size.cols, rows: size.rows, force, fromShell });
    };

    function deliverInput(data: string) {
      if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
      thisTabInteracted = true;
      const xterm = term.terminal;
      const buffer = xterm?.buffer.active;
      const prompt = (isNano || staged) && buffer ? buffer.getLine(buffer.baseY + xterm.rows - 3)?.translateToString(true) : '';
      const tty = getLineTty?.();
      const policy = terminalInputPolicy({ appName: win.appName, data, prompt, tty });
      const predicted = isRawTui && (!isNano || editorGrid(win.appName, xterm)) && !policy.barrier && !prompt?.startsWith('Save modified buffer?')
        ? term.predictRawInput(data)
        : false;
      echoed = predicted;
      draft.act({ kind: 'text', data }, { now: policy.barrier });
    }
    /** Shows a line that waits here again, after the program's own output. */
    const redraw = (line: string) => {
      for (const data of line.match(/[\x20-\x7e]+|\x7f/gu) ?? []) term.predictRawInput(data);
    };
    const type = (data: string) => {
      if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
      if (pendingExit || exitChoice?.input(data)) return;
      term.feedbackRawInput?.(data);
      // Held until Done, a Ctrl-C reaches nobody yet
      if (data === '\x03' && !staged) interrupting(draft, coprocessor, () => deliverInput(data));
      else deliverInput(data);
    };
    // What the program does outside its terminal. Its name is its command, which it does not choose.
    const programName = () => (procOf(win)?.argv?.[0] ?? win.appName ?? 'program').split('/').pop() || 'program';
    const showTitle = programTitle(termMount);
    const delegatesStatus = Boolean(isJob && onBodyProgramStatus);
    let ownStatusChrome: ReturnType<typeof programStatusChrome> | null = null;
    const handleProgramStatus = (summary: ProgramStatusSummary): void => {
      if (destroyed) return;
      if (delegatesStatus) {
        onBodyProgramStatus?.(summary);
        return;
      }
      ownStatusChrome?.update(summary);
      onDesktopProgramStatus?.(win.id, summary);
    };
    let shownTitle: string | null = null;
    let shownPercent: number | null = null;
    const retitle = () => {
      const status = procOf(win)?.status;
      const ended = destroyed || status === 'exited' || status === 'killed';
      showTitle(programName(), ended ? null : shownTitle, ended ? null : shownPercent);
    };
    const program = isRawTui ? {
      memory: programs.of(win.pid),
      speaks: () => !destroyed && speaksFor({
        historical: Boolean(scrubber?.historical), canWrite: Boolean(canWrite()), local: Boolean(win.isLocal),
        lastInput: procOf(win)?.lastInput, sending: draft.typing, memory: programs.of(win.pid),
      }),
      // Not typing: nothing is predicted, and no prompt of this window reads it
      send: (data: string) => {
        if (destroyed || scrubber?.historical || (!win.isLocal && !canWrite())) return;
        draft.act({ kind: 'text', data }, { now: true });
      },
      title: (title: string | null) => { shownTitle = title; retitle(); },
      progress: (percent: number | null) => { shownPercent = percent; retitle(); },
      status: (summary: ProgramStatusSummary) => handleProgramStatus(summary),
      resume: (hint: ProgramResumeHint) => { if (!destroyed) onProgramResume?.(hint); },
      notify: (note: { title: string; body: string }, others: number) => programNotice(programName(), note, others, () => revealWindow(win.id)),
      bell: () => wantAttention(termMount),
    } : null;
    const term = createTerminalWidget(termMount, {
      program,
      mode: isRawTui ? 'tui' : 'shell',
      rawKeys: isRawTui,
      onOpenUrl: openBrowserUrl ? (url: string) => void openBrowserUrl(url) : null,
      getSharedGrid: sharedNano ? () => displayedTty : null,
      frameLayout: manifest.frameLayout ?? undefined,
      predictMinCol: manifest.predictMinCol,
      historyKey: `desktop-tui:${pageId}:${win.pid}`,
      prompt: () => `${win.pid}>`,
      getLineTty,
      onRawData: type,
      onInterrupt: isJob ? null : () => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        if (isPiAgent && draft.open.length > 0) return draft.discard();
        interrupting(draft, staged ? null : coprocessor, () => draft.act({ kind: 'signal', signal: 'SIGINT' }, { now: true }));
      },
      onResize: ({ cols, rows }: { cols: number; rows: number }) => {
        const cur = draft.shown?.tty;
        const narrower = Boolean(cur?.cols && cols < cur.cols);
        queueResize({ cols, rows, force: narrower });
      },
      onSubmit: (line: string) => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        thisTabInteracted = true;
        draft.act({ kind: 'text', data: `${line}\n` }, { now: true });
      },
    });
    if (isNano) {
      termMount.style.position = 'relative';
      exitChoice = nanoExit(termMount, term.terminal as Parameters<typeof nanoExit>[1], deliverInput, (action, name) => {
        const op = editorExit(procOf(win), action, name);
        if (!op) return false;
        pendingExit = true;
        draft.act(op, { now: true });
        return true;
      });
    }
    if (!delegatesStatus) {
      ownStatusChrome = programStatusChrome(termMount, {
        onAcknowledge: () => {
          const next = acknowledgeTerminalStatus(term);
          if (!next) onDesktopProgramStatus?.(win.id, EMPTY_PROGRAM_STATUS);
        },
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
    let processExited = false;
    scrubber = scrubberFor(win, body, proc => {
      if (scrubbed().historical) {
        exitChoice?.reset();
        // A historical step can have identical stdout but must hide local typing.
        renderProcScreen(proc, { force: !wasHistorical });
        wasHistorical = true;
      } else {
        renderProcScreen(draft.shown ?? proc, { force: wasHistorical });
        if (wasHistorical) {
          wasHistorical = false;
          redraw(draft.heldLine() ?? '');
        }
        if (isRawTui && isFocused(win.id)) syncTtySize();
        fulfillVirtualHttpIfNeeded(proc);
      }
    });

    let coprocessor: ReturnType<typeof createProcessCoprocessor> | null = null;
    let coprocessorAccount: string | null = null;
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
    const showCoprocNotice = (text: string, { canContinue = false } = {}) => {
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
    const silent = silenceNotice({
      win,
      silence,
      tree: () => treeOf(win),
      stop: pid => jobFor(win).submitBatch([stopUpdate(win.procTopic, pid)], {}),
      onChange: () => {
        const cur = procOf(win);
        if (silent.shown) endCoprocessor();
        else if (cur) ensureCoprocessor(cur);
      },
    });
    body.append(silent.row);
    const showWriterWait = writerRow(win, body);
    const ensureCoprocessor = (proc: ProcRecord) => {
      if (destroyed || win.isLocal || scrubber?.historical || !canWrite()) return;
      const me = account() ?? null;
      // It was made for whoever this device signed for then
      if (coprocessor && coprocessorAccount !== me) endCoprocessor();
      if (!processLiveStatus(proc, { deviceKey: null, ...(me && { account: me }) }).cooperative) {
        if (!coprocNotice.hidden && proc?.status !== 'yielded') coprocNotice.hidden = true;
        return;
      }
      if (!silence.mayStep(silenceKey(win, win.pid), proc)) return;
      if (!coprocessor) {
        coprocessorAccount = me;
        coprocessor = createProcessCoprocessor({
          ...(me && { account: me }),
          pid: win.pid,
          peerId: tabId,
          by: shortWho(),
          // A step grows with this device's speed: saving a large program takes longer than running it
          sized: true,
          // Its window's program runs as long as it takes; `silence` pauses one that shows nothing
          maxQuanta: Number.MAX_SAFE_INTEGER,
          signals: group?.signals ?? null,
          getProc: async () => procOf(win),
          async stepProc(_pid, curProc, signal, quantumFuel) {
            if (destroyed || !canWrite() || signal?.aborted) return { stepped: false, yielded: false, proc: curProc };
            // Fenced to the step it resumes: another device's step that came first refuses this one
            const wake = processWake(curProc, Date.now(), account() ?? null);
            if (!wake?.args || !silence.mayStep(silenceKey(win, win.pid), curProc)) return { stepped: false, yielded: false, proc: curProc };
            try {
              await jobFor(win).submitBatch([stepUpdate(win.procTopic, { ...wake.args, ...(quantumFuel !== undefined && { quantumFuel }) })],
                { operationId: `wake.${crypto.randomUUID()}`, authorTimeMs: Date.now(), signal });
              silence.stepped(silenceKey(win, win.pid));
            } catch (error) {
              // Interrupted by other work of this page, not by this window: tried again like a step another device took
              const { name, code } = error as Error & { code?: string };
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
            const msg = plain ? `${plain.title} ${plain.next}` : `Background step failed: ${err instanceof Error ? err.message : err}`;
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
      /** Keys typed before this program had the keyboard. */
      type(data: string) { if (data) type(data); },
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
      async flush(options: Parameters<ProcessDraft['flush']>[0]) {
        flushing = true;
        try { await draft.flush(options); }
        finally { flushing = false; }
      },
      dismissRefusal: () => draft.dismiss(),
      /** Takes back what isn't sent. */
      discard: () => draft.discard(),
      acknowledgeStatus: () => {
        ownStatusChrome?.acknowledge();
        return acknowledgeTerminalStatus(term);
      },
      onProcessExit: () => notifyTerminalProcessExit(term),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        showWriterWait();
        const reqId = proc.frame?.request?.id ?? '';
        const exchangesSig = Array.isArray(proc.exchanges) ? proc.exchanges.map((e: { id?: number; n?: number; got?: number }) => `${e.id ?? ''}:${e.n ?? 0}:${e.got ?? 0}`).join(',') : '';
        const sig = `${account() ?? ''}:${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${outputLength(proc)}:${proc.stepHistory?.length ?? 0}:${proc.tty?.cols ?? 0}x${proc.tty?.rows ?? 0}:${reqId}:${exchangesSig}`;
        // A child may read what is typed here: its steps leave this process as it was
        if (sig === lastProcSig) return draft.changed();
        lastProcSig = sig;
        retitle();
        scrubbed().update(proc);
        if ((proc.status === 'exited' || proc.status === 'killed') && !processExited) {
          processExited = true;
          // Queue after xterm parses the final output so OSC 7501 done/error survives while working/blocked clears.
          term.terminal.write('', () => { if (!destroyed) notifyTerminalProcessExit(term); });
        }
        draft.changed();
        ensureCoprocessor(proc);
      },
      destroy() {
        destroyed = true;
        retitle();
        if (!delegatesStatus) {
          ownStatusChrome?.destroy();
          onDesktopProgramStatus?.(win.id, EMPTY_PROGRAM_STATUS);
        }
        endCoprocessor();
        silent.destroy();
        exitChoice?.destroy();
        draft.destroy();
        llmServer?.destroy();
        term.destroy();
      },
    };
  }

  function mountCanvasBody(win: ProcWindow, body: HTMLElement, { onSyncStatus = null, group = null }: BodyOptions = {}) {
    const cursorTopic = `os-canvas-cursor:${win.pid}`;
    let lastCursorSent = 0;
    const cursorAc = new AbortController();
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(host);

    let scrubber: Scrubber | undefined;
    const scrubbed = () => scrubber as Scrubber;

    const staged = stagedFor(win);
    const row = rowFor(body, () => draft);
    const draft = openDraft(win, {
      staged,
      onShown: proc => { if (!scrubber?.historical) view.update(proc.frame, proc); },
      onStatus: st => { row(st); onSyncStatus?.(st); },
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
      onAction: (action, stroke) => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        const last = !stroke || stroke.done;
        // The others see a shape grow. A private window has no others, and one held back is shown when it is whole
        const seen = !staged && !win.isLocal;
        if (!last && !seen) return;
        draft.act({ kind: 'message', data: action, ...(stroke && { replaces: `stroke:${stroke.id}` }) },
          { now: last && (!staged || action.type === 'clear'), whole: seen && stroke !== undefined });
      },
      onStrokeDropped: () => { if (!staged && !win.isLocal) draft.discard(); },
    });

    const silent = silenceNotice({ win, silence, tree: () => treeOf(win), stop: pid => jobFor(win).submitBatch([stopUpdate(win.procTopic, pid)], {}) });
    body.append(silent.row);
    const showWriterWait = writerRow(win, body);

    let lastCanvasSig = '';
    scrubber = scrubberFor(win, body, proc => {
      const target = scrubbed().historical ? proc : (draft.shown ?? proc);
      if (target) view.update(target.frame, target);
    });

    const signals = group?.signals;
    if (signals) {
      void (async () => {
        try {
          for await (const sig of signals.subscribe({ topics: [cursorTopic], signal: cursorAc.signal })) {
            const p = sig?.payload as { from?: unknown; label?: string; cursor: Parameters<NonNullable<typeof view.setRemoteCursor>>[2] } | undefined;
            if (!p || typeof p.from !== 'string' || p.from === tabId) continue;
            view.setRemoteCursor?.(p.from, p.label, p.cursor);
          }
        } catch {}
      })();
    }

    return {
      flush: (options: Parameters<ProcessDraft['flush']>[0]) => draft.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        showWriterWait();
        const sig = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.status ?? ''}:${proc.nextDeadlineMs ?? ''}:${proc.stepHistory?.length ?? 0}:${proc.frame?.count ?? 0}`;
        if (sig !== lastCanvasSig) {
          lastCanvasSig = sig;
          scrubbed().update(proc);
          draft.changed();
        }
      },
      destroy() {
        cursorAc.abort();
        silent.destroy();
        draft.destroy();
        view.destroy?.();
      },
    };
  }

  function mountViewBody(win: ProcWindow, body: HTMLElement, { onSyncStatus = null }: BodyOptions = {}) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.flex = '1';
    const meta = document.createElement('div');
    meta.className = 'cterm-meta view-meta';
    const host = document.createElement('div');
    pad.append(meta, host);
    body.replaceChildren(pad);

    let latestIsOpen = false;
    let scrubber: Scrubber | undefined;
    const scrubbed = () => scrubber as Scrubber;
    let displayed = '';

    const renderViewProc = (proc: ProcRecord | null | undefined, open = false) => {
      if (!proc) return;
      const version = `${proc.step}:${proc.checkpointRoot ?? ''}:${proc.frame?.count ?? 0}:${open ? 'p' : 'c'}`;
      if (displayed === version && !open) return;
      displayed = version;
      meta.textContent = `${proc.frame?.count ?? 0} rows · Step ${proc.step}${open ? ' · provisional' : ''}`;
      renderer.update(proc.frame);
    };

    const staged = stagedFor(win);
    const row = rowFor(body, () => draft);
    const showWriterWait = writerRow(win, body);
    const draft = openDraft(win, {
      staged,
      onShown: (proc, { open }) => {
        latestIsOpen = open;
        if (!scrubber?.historical) renderViewProc(proc, open);
      },
      onStatus: st => { row(st); onSyncStatus?.(st); },
    });

    const renderer = createChronologView(host, {
      onAction: ({ action, payload }) => {
        if (scrubbed().historical || (!win.isLocal && !canWrite())) return;
        const { replaceKey, barrier } = viewInputPolicy(action);
        draft.act({ kind: 'message', data: { action, ...payload }, ...(replaceKey && { replaces: replaceKey }) }, { now: barrier });
      },
    });

    scrubber = scrubberFor(win, body, proc => {
      if (scrubbed().historical) renderViewProc(proc, false);
      else renderViewProc(draft.shown ?? proc, latestIsOpen);
    });

    return {
      flush: (options: Parameters<ProcessDraft['flush']>[0]) => draft.flush(options),
      update() {
        const proc = procOf(win);
        if (!proc) return;
        showWriterWait();
        scrubbed().update(proc);
        draft.changed();
      },
      destroy() {
        draft.destroy();
        renderer.destroy();
      },
    };
  }
  return { mountTuiBody, mountCanvasBody, mountViewBody };
}
