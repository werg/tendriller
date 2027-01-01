// Interactive Site Copy Editor view mounted inside Project Hub (`#/tools/copy-editor`).
// Self-contained browser ESM module: receives live Chronolog bridge, CAS asset tree mounter,
// router query params, and active session context via `mount(container, ctx)`.

interface CopyEditItem {
  key: string;
  before: string;
  after: string;
}

interface CopyBatchItem {
  batchId: string;
  page: string;
  note?: string;
  edits: CopyEditItem[];
  applied?: boolean;
}

interface CopyPreviewPage {
  id: string;
  title: string;
  group?: string;
  path: string;
}

interface CopyPreviewState {
  manifestRef?: Record<string, unknown>;
  treeId?: string | null;
  gitSha?: string | null;
  runnerId?: string | null;
  pages?: CopyPreviewPage[];
}

interface CopyViewState {
  edits?: CopyEditItem[];
  submitted?: CopyEditItem[];
  batches?: CopyBatchItem[];
  preview?: CopyPreviewState | null;
}

interface MountedAssetTree {
  mode: string;
  treeId: string;
  urlFor: (path: string) => string | null;
  readText: (path: string) => string | null;
  unmount: () => void;
}

interface HubOperation {
  operationId: string;
  materialized: (opts: { signal: AbortSignal }) => Promise<{ outcome: string; rejectionCode?: string }>;
}

interface HubHostAction {
  id: string;
  status: string;
  payload?: { action?: string };
  result?: { error?: string; previewError?: string };
}

interface HubMachine {
  id: string;
  hostname: string;
  runnerOnline?: boolean;
}

export interface CopyEditorMountContext {
  query?: { page?: string };
  room?: string;
  activeSession?: { handle: string };
  tool?: { previewRef?: Record<string, unknown>; previewMeta?: { treeId?: string } };
  hub?: {
    activeSessions?: Array<{ handle: string }>;
    machines?: HubMachine[];
    hostActions?: HubHostAction[];
  };
  mountAssetTree: (manifestRef: Record<string, unknown>) => Promise<MountedAssetTree>;
  bridge: {
    submit: (tx: { command: string; arguments: Record<string, unknown> }) => Promise<unknown>;
    submitAndNotify: (tx: { command: string; arguments: Record<string, unknown> }, note: Record<string, unknown>) => Promise<HubOperation>;
    requestHostAction: (action: string, payload: Record<string, unknown>, opts: { targetMachine: string }) => Promise<HubOperation>;
    subscribe: (cb: (next: CopyViewState | null) => void) => () => void;
  };
}

const STYLES = `
.ce-root{display:grid;grid-template-rows:auto minmax(0,1fr) auto;gap:0;color:var(--text-primary);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif}
.ce-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;border-bottom:1px solid var(--border);background:var(--surface-2)}
.ce-head-left,.ce-head-right{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ce-select{font:inherit;font-weight:600;padding:6px 10px;border-radius:9px;border:1px solid var(--border-strong);background:var(--surface-1);color:var(--text-primary);max-width:260px}
.ce-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:.74rem;font-weight:700;background:var(--surface-1);border:1px solid var(--border);color:var(--text-secondary)}
.ce-pill[data-tone=warn]{background:var(--warn-bg);border-color:var(--warn-border);color:var(--warn-text)}
.ce-pill[data-tone=ok]{background:var(--ok-bg);color:var(--ok-text)}
.ce-btn{font:inherit;font-size:.8rem;font-weight:650;padding:6px 12px;border-radius:9px;border:1px solid var(--border-strong);background:var(--surface-1);color:var(--text-primary);cursor:pointer;white-space:nowrap}
.ce-btn:hover:not(:disabled){border-color:var(--accent);background:var(--surface-2)}
.ce-btn:disabled{opacity:.48;cursor:default}
.ce-btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.ce-btn-primary:hover:not(:disabled){filter:brightness(1.07);background:var(--accent)}
.ce-stage{position:relative;min-height:460px;background:var(--bg)}
.ce-frame{width:100%;height:clamp(460px,58vh,720px);border:0;display:block;background:#fff}
.ce-hint{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 16px;font-size:.78rem;color:var(--text-secondary);background:color-mix(in srgb,var(--accent) 6%,var(--surface-1));border-bottom:1px solid var(--border)}
.ce-empty{padding:36px 24px;color:var(--text-secondary);font-size:.9rem;line-height:1.6;display:grid;gap:10px;justify-items:start}
.ce-tray{border-top:1px solid var(--border);padding:14px 16px;display:grid;gap:12px;background:var(--surface-1)}
.ce-tray-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.ce-tray-head h4{margin:0;font-size:.78rem;text-transform:uppercase;letter-spacing:.07em;color:var(--text-secondary)}
.ce-edits{display:grid;gap:8px;max-height:220px;overflow-y:auto}
.ce-edit-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:start;padding:9px 11px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border)}
.ce-edit-key{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.74rem;font-weight:700;color:var(--accent)}
.ce-diff{display:grid;gap:3px;font-size:.82rem;margin-top:3px}
.ce-before{color:var(--text-secondary);text-decoration:line-through}
.ce-after{color:var(--text-primary);font-weight:550}
.ce-submit-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ce-note{flex:1 1 220px;font:inherit;padding:7px 10px;border-radius:9px;border:1px solid var(--border-strong);background:var(--bg);color:var(--text-primary)}
.ce-batches{display:grid;gap:6px;padding-top:8px;border-top:1px solid var(--grid)}
.ce-batch-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:9px;background:var(--surface-2);font-size:.8rem}
@media(max-width:720px){.ce-frame{height:420px}}
`;

const IFRAME_OVERLAY_CSS = `
[data-copy]{outline:1px dashed rgba(26,86,72,.35);outline-offset:2px;cursor:text;border-radius:3px;transition:outline-color .12s,background .12s}
[data-copy]:hover{outline:2px solid #1a5648;background:rgba(26,86,72,.08)}
[data-copy][data-ce-state=pending]{outline:2px solid #d97706;background:rgba(245,158,11,.14)}
[data-copy][data-ce-state=submitted]{outline:2px solid #2563eb;background:rgba(37,99,235,.10)}
[data-copy]:focus{outline:2px solid #c46a10;background:rgba(255,248,235,.95);color:#111}
`;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string | null): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
};

function escapeCopyHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

// Match server/src/site-copy.ts (`renderCopyText`): safe escaped HTML with **bold** and `code`.
function renderCopyHtml(raw: string): string {
  return escapeCopyHtml(raw)
    .replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>')
    .replace(/`([^`]+)`/gu, '<code>$1</code>');
}

export function mount(container: HTMLElement, initialCtx: CopyEditorMountContext) {
  let ctx = initialCtx;
  let state: CopyViewState = { edits: [], submitted: [], batches: [], preview: null };
  let activePageId: string | null = ctx.query?.page || null;
  let mountedTree: MountedAssetTree | null = null;
  let mountedTreeId: string | null = null;
  let loadingTreeId: string | null = null;
  let queuedTreeReload = false;
  let treeLoading = false;
  let statusMessage = '';
  let pendingActionId: string | null = null;
  let destroyed = false;

  const styleEl = document.createElement('style');
  styleEl.textContent = STYLES;
  const root = el('div', 'ce-root');
  const head = el('div', 'ce-head');
  const headLeft = el('div', 'ce-head-left');
  const headRight = el('div', 'ce-head-right');
  const pageSelect = el('select', 'ce-select');
  pageSelect.setAttribute('aria-label', 'Preview page');
  const editBadge = el('span', 'ce-pill', '0 pending');
  const previewMetaPill = el('span', 'ce-pill', 'No preview');
  const runnerSelect = el('select', 'ce-select');
  runnerSelect.setAttribute('aria-label', 'Checkout runner');
  const rebuildBtn = el('button', 'ce-btn', 'Refresh preview');
  rebuildBtn.type = 'button';
  headLeft.append(pageSelect, editBadge, previewMetaPill);
  headRight.append(runnerSelect, rebuildBtn);
  head.append(headLeft, headRight);

  const hintBar = el('div', 'ce-hint');
  hintBar.append(
    el('span', '', 'Click any highlighted text in the preview to edit inline — changes save automatically to your pending tray below.'),
  );
  const stage = el('div', 'ce-stage');
  const iframe = el('iframe', 'ce-frame');
  iframe.setAttribute('sandbox', 'allow-same-origin');
  iframe.setAttribute('title', 'Editable site page preview');
  const emptyNotice = el('div', 'ce-empty');
  stage.append(hintBar, iframe, emptyNotice);

  const tray = el('div', 'ce-tray');
  const trayHead = el('div', 'ce-tray-head');
  const trayTitle = el('h4', '', 'Pending copy edits');
  const statusEl = el('span', 'ce-pill');
  statusEl.hidden = true;
  trayHead.append(trayTitle, statusEl);
  const editsList = el('div', 'ce-edits');

  const submitRow = el('div', 'ce-submit-row');
  const noteInput = el('input', 'ce-note');
  noteInput.placeholder = 'Optional note for the coding agent (e.g. tighten hero tone)…';
  const targetSelect = el('select', 'ce-select');
  targetSelect.setAttribute('aria-label', 'Target agent handle');
  const submitBtn = el('button', 'ce-btn ce-btn-primary', 'Submit to agent');
  submitBtn.type = 'button';
  submitRow.append(noteInput, targetSelect, submitBtn);

  const batchesBox = el('div', 'ce-batches');
  tray.append(trayHead, editsList, submitRow, batchesBox);
  root.append(head, stage, tray);
  container.replaceChildren(styleEl, root);

  const setStatus = (msg: string, tone = ''): void => {
    statusMessage = msg;
    statusEl.hidden = !msg;
    statusEl.textContent = msg;
    if (tone) statusEl.dataset.tone = tone;
    else delete statusEl.dataset.tone;
  };

  function populateTargets(): void {
    const prev = targetSelect.value;
    targetSelect.replaceChildren();
    const sessions = ctx.hub?.activeSessions ?? [];
    const optAuto = el('option', '', ctx.activeSession ? `Wake @${ctx.activeSession.handle}` : 'Post to channel');
    optAuto.value = ctx.activeSession?.handle ?? '';
    targetSelect.append(optAuto);
    for (const s of sessions) {
      if (s.handle === ctx.activeSession?.handle) continue;
      const o = el('option', '', `Wake @${s.handle}`);
      o.value = s.handle;
      targetSelect.append(o);
    }
    if (prev && [...targetSelect.options].some(o => o.value === prev)) targetSelect.value = prev;
  }

  function wireIframeEditing(): void {
    let doc: Document | null;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc?.body) return;
    if (!doc.getElementById('ce-overlay-style')) {
      const s = doc.createElement('style');
      s.id = 'ce-overlay-style';
      s.textContent = IFRAME_OVERLAY_CSS;
      doc.head?.append(s);
    }
    const pendingMap = new Map((state.edits ?? []).map(e => [e.key, e]));
    const submittedMap = new Map((state.submitted ?? []).map(e => [e.key, e]));

    for (const node of doc.querySelectorAll<HTMLElement>('[data-copy]')) {
      const key = node.getAttribute('data-copy');
      if (!key) continue;
      if (node.dataset.ceOrig === undefined) {
        node.dataset.ceOrig = node.getAttribute('data-copy-raw') ?? node.textContent ?? '';
        node.dataset.ceInitHtml = node.innerHTML;
        node.dataset.ceRaw = node.dataset.ceOrig;
      }
      const pend = pendingMap.get(key);
      const sub = submittedMap.get(key);
      const desiredRaw = pend ? pend.after : sub ? sub.after : node.dataset.ceOrig;
      if (pend) node.dataset.ceState = 'pending';
      else if (sub) node.dataset.ceState = 'submitted';
      else delete node.dataset.ceState;

      if (doc.activeElement !== node && node.dataset.ceRaw !== desiredRaw) {
        node.dataset.ceRaw = desiredRaw;
        node.innerHTML = desiredRaw === node.dataset.ceOrig && node.dataset.ceInitHtml !== undefined
          ? node.dataset.ceInitHtml
          : renderCopyHtml(desiredRaw);
      }

      if (node.dataset.ceBound === '1') continue;
      node.dataset.ceBound = '1';
      node.contentEditable = 'true';
      node.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); node.focus(); });
      node.addEventListener('focus', () => {
        const raw = node.dataset.ceRaw ?? node.dataset.ceOrig ?? '';
        if (node.textContent !== raw || node.childElementCount > 0) node.textContent = raw;
      });
      node.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); node.blur(); }
        if (ev.key === 'Escape') {
          const cur = (state.edits ?? []).find(e => e.key === key)?.after
            ?? (state.submitted ?? []).find(e => e.key === key)?.after
            ?? node.dataset.ceOrig
            ?? '';
          node.textContent = cur;
          node.blur();
        }
      });
      node.addEventListener('blur', () => {
        const before = node.dataset.ceOrig ?? '';
        const after = (node.textContent ?? '').replace(/\u00a0/g, ' ').trim();
        node.dataset.ceRaw = after;
        node.innerHTML = after === before && node.dataset.ceInitHtml !== undefined
          ? node.dataset.ceInitHtml
          : renderCopyHtml(after);
        const curPending = (state.edits ?? []).find(e => e.key === key);
        const curSubmitted = (state.submitted ?? []).find(e => e.key === key);
        const curEffective = curPending ? curPending.after : curSubmitted ? curSubmitted.after : before;
        if (curEffective === after) return;
        setStatus(`Saving ${key}…`);
        void ctx.bridge.submit({ command: 'putEdit', arguments: { key, before, after } }).then(() => {
          setStatus(`Saved ${key}`, 'ok');
        }).catch(err => setStatus(err instanceof Error ? err.message : String(err), 'warn'));
      });
    }
  }

  iframe.addEventListener('load', () => wireIframeEditing());

  function loadActivePreviewPage(): void {
    const pages = state.preview?.pages ?? [];
    if (!pages.length || !mountedTree) {
      iframe.hidden = true;
      emptyNotice.hidden = false;
      emptyNotice.textContent = treeLoading
        ? 'Decrypting preview tree from Chronolog CAS…'
        : 'No preview snapshot published yet. Run `tendril hub tool run copy-editor rebuild_preview` (or click "Refresh preview" while `tendril hub runner` is active) to publish encrypted CAS previews.';
      return;
    }
    const chosen = pages.find(p => p.id === activePageId) ?? pages[0];
    if (!chosen) return;
    activePageId = chosen.id;
    pageSelect.value = chosen.id;
    iframe.hidden = false;
    emptyNotice.hidden = true;

    const url = mountedTree.mode === 'sw' ? mountedTree.urlFor(chosen.path) : null;
    if (url) {
      if (iframe.getAttribute('src') !== url) iframe.src = url;
      else wireIframeEditing();
    } else {
      const html = mountedTree.readText(chosen.path) ?? '';
      if (iframe.dataset.ceSrcKey !== `${mountedTree.treeId}:${chosen.path}`) {
        iframe.dataset.ceSrcKey = `${mountedTree.treeId}:${chosen.path}`;
        iframe.srcdoc = html;
      } else {
        wireIframeEditing();
      }
    }
  }

  async function ensurePreviewTree(): Promise<void> {
    const preview = state.preview;
    const manifestRef = preview?.manifestRef ?? ctx.tool?.previewRef ?? null;
    const targetId = preview?.treeId ?? ctx.tool?.previewMeta?.treeId ?? (manifestRef ? JSON.stringify(manifestRef) : null);
    if (!manifestRef) {
      if (mountedTree) { mountedTree.unmount(); mountedTree = null; mountedTreeId = null; }
      loadActivePreviewPage();
      return;
    }
    if (mountedTree && mountedTreeId === targetId) {
      loadActivePreviewPage();
      return;
    }
    if (treeLoading) {
      if (loadingTreeId !== targetId) queuedTreeReload = true;
      return;
    }
    treeLoading = true;
    loadingTreeId = targetId;
    queuedTreeReload = false;
    loadActivePreviewPage();
    try {
      const nextTree = await ctx.mountAssetTree(manifestRef);
      if (destroyed) { nextTree.unmount(); return; }
      if (mountedTree) mountedTree.unmount();
      mountedTree = nextTree;
      mountedTreeId = targetId;
      treeLoading = false;
      loadingTreeId = null;
      if (statusMessage.startsWith('Preview load failed:')) setStatus('');
      loadActivePreviewPage();
    } catch (err) {
      treeLoading = false;
      loadingTreeId = null;
      const message = err instanceof Error ? err.message : String(err);
      try { (window as { tendril?: { errors?: { report?: (e: unknown, tag: string) => void } } }).tendril?.errors?.report?.(err, 'tool:copy-editor:preview'); } catch {}
      setStatus(`Preview load failed: ${message}`, 'warn');
      iframe.hidden = true;
      emptyNotice.hidden = false;
      const retryBtn = el('button', 'ce-btn ce-btn-primary', 'Retry preview');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { mountedTreeId = null; void ensurePreviewTree(); });
      emptyNotice.replaceChildren(
        el('strong', '', 'Could not load encrypted preview yet'),
        el('span', '', message || 'The encrypted preview assets may still be syncing from your agent.'),
        retryBtn,
      );
    } finally {
      if (queuedTreeReload && !destroyed) {
        queuedTreeReload = false;
        void ensurePreviewTree();
      }
    }
  }

  function populateRunners(): void {
    const current = runnerSelect.value;
    const runners = (ctx.hub?.machines ?? []).filter(machine => /^runner-[a-f0-9]{64}-[a-f0-9]{32}$/.test(machine.id));
    const placeholder = el('option', '', runners.length ? 'Select checkout runner' : 'No checkout runners');
    placeholder.value = '';
    runnerSelect.replaceChildren(placeholder);
    for (const runner of runners) {
      const option = el('option', '', runner.hostname + (runner.runnerOnline ? '' : ' (offline)'));
      option.value = runner.id;
      runnerSelect.append(option);
    }
    const selected = current || state.preview?.runnerId;
    if (runners.some(runner => runner.id === selected)) runnerSelect.value = selected ?? '';
    runnerSelect.disabled = runners.length === 0;
  }

  async function accepted(operation: HubOperation): Promise<void> {
    const result = await operation.materialized({ signal: AbortSignal.timeout(15_000) });
    if (result.outcome !== 'accepted') throw Error('Copy Editor action rejected (' + (result.rejectionCode ?? result.outcome) + ').');
  }

  function queueOnRunner(action: string, payload: Record<string, unknown>, pendingText: string, successText: string): void {
    const runner = runnerSelect.value;
    if (!runner) { setStatus('Select a checkout runner to continue.', 'warn'); return; }
    setStatus(pendingText);
    void ctx.bridge.requestHostAction(action, payload, { targetMachine: runner }).then(async operation => {
      await accepted(operation);
      pendingActionId = operation.operationId;
      setStatus(successText, 'ok');
      renderActionResult();
    }).catch(error => setStatus(error instanceof Error ? error.message : String(error), 'warn'));
  }

  function renderActionResult(): void {
    if (!pendingActionId) return;
    const action = ctx.hub?.hostActions?.find(item => item.id === pendingActionId);
    if (!action || !['done', 'failed', 'cancelled'].includes(action.status)) return;
    pendingActionId = null;
    if (action.status === 'failed') setStatus(action.result?.error || 'Checkout action failed.', 'warn');
    else if (action.status === 'cancelled') setStatus('Checkout action cancelled.', 'warn');
    else if (action.result?.previewError) setStatus(`Batch applied. Preview refresh failed. ${action.result.previewError}`, 'warn');
    else setStatus(action.payload?.action === 'apply_batch' ? 'Copy batch applied to the checkout.' : 'Preview refreshed.', 'ok');
  }

  function renderUI(): void {
    populateTargets();
    populateRunners();
    renderActionResult();
    const pages = state.preview?.pages ?? [];
    const prevVal = activePageId;
    pageSelect.replaceChildren();
    if (!pages.length) {
      pageSelect.append(el('option', '', 'No preview pages'));
      pageSelect.disabled = true;
    } else {
      pageSelect.disabled = false;
      const groups = new Map<string, CopyPreviewPage[]>();
      for (const p of pages) {
        const g = p.group || 'Pages';
        const list = groups.get(g) ?? [];
        if (!groups.has(g)) groups.set(g, list);
        list.push(p);
      }
      for (const [groupName, items] of groups) {
        const og = document.createElement('optgroup');
        og.label = groupName;
        for (const item of items) {
          const opt = el('option', '', item.title);
          opt.value = item.id;
          og.append(opt);
        }
        pageSelect.append(og);
      }
      if (prevVal && pages.some(p => p.id === prevVal)) pageSelect.value = prevVal;
      else if (pages[0]) activePageId = pages[0].id;
    }

    const edits = state.edits ?? [];
    editBadge.textContent = `${edits.length} pending`;
    if (edits.length) editBadge.dataset.tone = 'warn';
    else delete editBadge.dataset.tone;

    if (state.preview) {
      previewMetaPill.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'}${state.preview.gitSha ? ` · ${state.preview.gitSha}` : ''}`;
      previewMetaPill.dataset.tone = 'ok';
    } else {
      previewMetaPill.textContent = 'No preview';
      delete previewMetaPill.dataset.tone;
    }

    editsList.replaceChildren();
    if (!edits.length) {
      const hint = el('span', 'ce-empty', 'Click any highlighted text inside the page preview above to edit inline.');
      hint.style.padding = '4px 0';
      editsList.append(hint);
    } else {
      for (const item of edits) {
        const row = el('div', 'ce-edit-row');
        const body = el('div');
        body.append(el('div', 'ce-edit-key', item.key));
        const diff = el('div', 'ce-diff');
        diff.append(el('span', 'ce-before', item.before), el('span', 'ce-after', item.after));
        body.append(diff);
        const undo = el('button', 'ce-btn', 'Undo');
        undo.type = 'button';
        undo.addEventListener('click', () => void ctx.bridge.submit({ command: 'undoEdit', arguments: { key: item.key } }));
        row.append(body, undo);
        editsList.append(row);
      }
    }
    submitBtn.disabled = edits.length === 0;

    batchesBox.replaceChildren();
    const batches = [...(state.batches ?? [])].reverse().slice(0, 6);
    if (batches.length) {
      const heading = el('h4', '', 'Recent submitted batches');
      heading.style.cssText = 'margin:0 0 4px;font-size:.74rem;text-transform:uppercase;letter-spacing:.07em;color:var(--text-secondary)';
      batchesBox.append(heading);
      for (const b of batches) {
        const row = el('div', 'ce-batch-row');
        const info = el('div');
        info.append(
          el('strong', '', `${b.edits.length} edit${b.edits.length === 1 ? '' : 's'} on ${b.page}`),
          ...(b.note ? [el('span', '', ` — ${b.note}`)] : []),
        );
        const right = el('div', 'ce-head-right');
        const pill = el('span', 'ce-pill', b.applied ? 'Applied' : 'Awaiting apply');
        pill.dataset.tone = b.applied ? 'ok' : 'warn';
        right.append(pill);
        if (!b.applied) {
          const applyBtn = el('button', 'ce-btn', 'Apply to checkout');
          applyBtn.type = 'button';
          applyBtn.addEventListener('click', () => {
            queueOnRunner('apply_batch', { batchId: b.batchId }, 'Requesting batch application…', 'Batch queued for the selected checkout.');
          });
          right.append(applyBtn);
        }
        row.append(info, right);
        batchesBox.append(row);
      }
    }
    wireIframeEditing();
  }

  pageSelect.addEventListener('change', () => {
    activePageId = pageSelect.value;
    loadActivePreviewPage();
  });

  rebuildBtn.addEventListener('click', () => {
    queueOnRunner('rebuild_preview', {}, 'Requesting preview refresh…', 'Preview refresh queued.');
  });

  submitBtn.addEventListener('click', () => {
    const edits = state.edits ?? [];
    if (!edits.length) return;
    const batchId = `copy-${globalThis.crypto.randomUUID().slice(0, 8)}`;
    const note = noteInput.value.trim();
    const targetHandle = targetSelect.value || null;
    const page = activePageId || 'site';
    const summary = `${edits.length} copy edit${edits.length === 1 ? '' : 's'} on ${page}`;
    const deepLink = `#/tools/copy-editor?batch=${batchId}&page=${encodeURIComponent(page)}`;
    const text = [
      targetHandle ? `@${targetHandle}` : '',
      `Submitted **${summary}**${note ? `: ${note}` : '.'}`,
      `[Open in Copy Editor](${deepLink})`,
    ].filter(Boolean).join(' ');

    submitBtn.disabled = true;
    setStatus('Submitting batch…');
    void ctx.bridge.submitAndNotify(
      {
        command: 'submitBatch',
        arguments: {
          batchId,
          page,
          note,
          ...(state.preview?.treeId ? { previewTreeId: state.preview.treeId } : {}),
          edits: edits.map(({ key, before, after }) => ({ key, before, after })),
        },
      },
      {
        text,
        room: ctx.room || 'main',
        toHandles: targetHandle ? [targetHandle] : [],
        data: {
          kind: 'tool.submit',
          toolId: 'copy-editor',
          summary,
          batchId,
          deepLink,
        },
      },
    ).then(accepted).then(() => {
      noteInput.value = '';
      setStatus(`Submitted ${batchId} to ${targetHandle ? `@${targetHandle}` : `#${ctx.room || 'main'}`}`, 'ok');
    }).catch(err => {
      submitBtn.disabled = false;
      setStatus(err instanceof Error ? err.message : String(err), 'warn');
    });
  });

  const unsubscribe = ctx.bridge.subscribe(next => {
    if (destroyed) return;
    state = next && typeof next === 'object' ? next : { edits: [], submitted: [], batches: [], preview: null };
    renderUI();
    void ensurePreviewTree();
  });

  renderUI();
  void ensurePreviewTree();

  return {
    update(nextCtx: CopyEditorMountContext) {
      ctx = nextCtx;
      if (ctx.query?.page && ctx.query.page !== activePageId) {
        activePageId = ctx.query.page;
        loadActivePreviewPage();
      }
      renderUI();
      void ensurePreviewTree();
    },
    unmount() {
      destroyed = true;
      unsubscribe();
      if (mountedTree) { mountedTree.unmount(); mountedTree = null; }
      root.remove();
      styleEl.remove();
    },
  };
}
