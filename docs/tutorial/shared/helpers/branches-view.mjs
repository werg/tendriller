// A small page-level branch UI. Allocation stays with the caller's authenticated
// page provider; this view never receives credentials, private keys or fork bytes.
import { describePageBranches, previewPageMerge } from '@tendriller/core/branches';
import { createBrowserPageForkProvider } from '@tendriller/core/browser-branches';
import { openPageStorage } from './page-storage.mjs';
import { browserProfileId } from './browser-profile.mjs';

const element = (tag, properties = {}, ...children) => {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
};
const short = value => `${String(value).slice(0, 12)}…${String(value).slice(-6)}`;
const actionId = () => `page-branch-${crypto.randomUUID()}`;
const button = (label, run) => {
  const node = element('button', { type: 'button', textContent: label });
  node.addEventListener('click', run); return node;
};
const outcome = async operation => {
  const result = await operation.materialized({ timeoutMs: 30_000 });
  if (result.outcome !== 'accepted') throw Object.assign(Error(result.rejectionCode ?? 'The page rejected this change.'), { code: result.rejectionCode });
  return result;
};

/**
 * Mount a branch panel into an empty root; returns { refresh, close }.
 * `onFork({name,mode,announce,keepParentWriters,requestId})` is an authenticated page allocation
 * provider. It must retain/retry the exact requestId and return {page_url,logId}.
 * `openSource(logId)` returns {session,close()} for a readable source branch.
 * These explicit callbacks let browser-first and agent-owned pages share the UI.
 */
export function mountPageBranches({ root, session, configuration, onFork, openSource, storage }) {
  onFork ??= configuration ? createBrowserPageForkProvider({ session, configuration }) : undefined;
  storage ??= configuration ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : undefined;
  const title = element('h2', { textContent: 'Forks and branches' });
  const lineage = element('p', { className: 'muted' });
  const status = element('p', { role: 'status' });
  const branches = element('ul', { className: 'page-branches' });
  const forkForm = element('form', { className: 'page-fork' });
  const prefix = root.id || `page-branches-${crypto.randomUUID()}`;
  const name = element('input', { id: `${prefix}-name`, required: true, maxLength: 100, placeholder: 'Name your fork' });
  const mode = element('select', { id: `${prefix}-mode` },
    element('option', { value: 'closed', textContent: 'Copy state' }),
    element('option', { value: 'open', textContent: 'Copy state and allow parent updates' }));
  const parentHelp = element('p', { id: `${prefix}-parent-help`, className: 'muted',
    textContent: 'Parent changes can be delivered later by an authorized participant. This choice does not start automatic synchronization.' });
  mode.setAttribute('aria-describedby', parentHelp.id);
  const announce = element('input', { id: `${prefix}-announce`, type: 'checkbox' });
  const writers = element('input', { id: `${prefix}-writers`, type: 'checkbox', disabled: true });
  writers.dataset.fixed = 'true';
  mode.addEventListener('change', () => {
    if (mode.value !== 'open') writers.checked = false;
    writers.dataset.fixed = String(mode.value !== 'open'); writers.disabled = mode.value !== 'open';
  });
  const create = element('button', { type: 'submit', textContent: 'Fork this page' });
  const created = element('p', { role: 'status' });
  forkForm.append(element('label', { htmlFor: name.id, textContent: 'New page name' }), name,
    element('label', { htmlFor: mode.id, textContent: 'Parent changes' }), mode, parentHelp,
    element('label', { htmlFor: writers.id }, writers, ' Allow current parent contributors to write to the fork (no reading or administration)'),
    element('label', { htmlFor: announce.id }, announce, ' Notify this page’s community'), create, created);
  if (!onFork) {
    forkForm.hidden = true;
    created.textContent = 'Your workspace can fork this page with tendril page fork SOURCE NEW-SLUG.';
  }
  const review = element('section', { hidden: true, className: 'branch-review' });
  root.replaceChildren(title, lineage, forkForm, ...(!onFork ? [created] : []),
    element('h3', { textContent: 'Registered branches' }), branches, review, status);
  let closed = false, busy = false, request = null, known = null;
  try {
    request = JSON.parse(storage?.getItem('page-fork-pending') ?? 'null');
    if (request) {
      name.value = request.name; mode.value = request.mode; announce.checked = request.announce; writers.checked = request.keepParentWriters;
      writers.dataset.fixed = String(mode.value !== 'open'); writers.disabled = mode.value !== 'open';
      created.textContent = 'A fork request is retained on this device. Retry to finish that exact page.';
    }
  } catch { status.textContent = 'This browser cannot restore its retained fork request. Check local storage before starting another fork.'; }
  const setBusy = value => {
    busy = value;
    for (const control of root.querySelectorAll('button,input,select')) control.disabled = value || control.dataset.fixed === 'true';
  };
  const run = async task => {
    if (busy || closed) return;
    setBusy(true); status.textContent = 'Working…';
    try { await task(); if (!closed) status.textContent = ''; }
    catch (error) { if (!closed) status.textContent = error.message ?? String(error); }
    finally { if (!closed) setBusy(false); }
  };
  forkForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!onFork || !name.value.trim()) return;
    void run(async () => {
      // A failed/uncertain reply keeps this request and its original reviewed
      // fields. Retrying cannot mint a second page from changed controls.
      request ??= { requestId: actionId(), name: name.value.trim(), mode: mode.value, announce: announce.checked, keepParentWriters: mode.value === 'open' && writers.checked };
      storage?.setItem('page-fork-pending', JSON.stringify(request));
      const result = await onFork(request);
      const url = new URL(result.page_url);
      if (!['https:', 'http:'].includes(url.protocol)) throw Error('The page provider returned an invalid page URL.');
      if (closed) return;
      created.replaceChildren('Fork created. ', element('a', { href: url.href, textContent: 'Open your fork' }));
      if (result.notice && !['not-requested', 'announced'].includes(result.notice.status)) created.append(' The parent notice was not accepted. Enable its branch registry and announce this existing fork when ready.');
      request = null;
      storage?.removeItem('page-fork-pending');
      await refresh();
    });
  });
  const changeStatus = (row, action) => run(async () => {
    const op = await session.setBranchStatus({ logId: row.logId, action }, { operationId: actionId() });
    await outcome(op); await refresh();
  });
  const inspect = row => run(async () => {
    const opened = await openSource(row.logId);
    let preview;
    try { preview = await previewPageMerge(opened.session); } finally { await opened.close(); }
    if (closed) return;
    const selected = new Set(), selections = element('ul');
    for (const operation of preview.rows) {
      const check = element('input', { type: 'checkbox' });
      check.addEventListener('change', () => check.checked ? selected.add(operation.opId) : selected.delete(operation.opId));
      selections.append(element('li', {}, element('label', {}, check,
        ` ${operation.operationId} · ${operation.topics.join(', ')} · ${short(operation.opId)}`)));
    }
    let mergeRequest = null, retainedSelection = null;
    const resultText = element('p', { role: 'status' });
    const resetSelection = button('Change selection', () => {
      mergeRequest = null;
      retainedSelection = null;
      for (const check of selections.querySelectorAll('input')) { check.disabled = false; delete check.dataset.fixed; }
      resetSelection.hidden = true;
      resultText.textContent = 'Selection unlocked. Pick the changes you want to preview or merge.';
    });
    resetSelection.hidden = true;
    const exact = () => {
      if (!selected.size && !mergeRequest) throw Error('Select at least one change.');
      mergeRequest ??= { operationId: actionId(), opIds: [...selected].sort() };
      for (const check of selections.querySelectorAll('input')) { check.disabled = true; check.dataset.fixed = 'true'; }
      resetSelection.hidden = false;
      return mergeRequest;
    };
    const loadSelection = async () => {
      const request = exact();
      if (!retainedSelection) {
        const selectedSource = await openSource(row.logId);
        try { retainedSelection = await previewPageMerge(selectedSource.session, { opIds: request.opIds }); }
        finally { await selectedSource.close(); }
      }
      await session.mergeFacts({ casNodes: retainedSelection.history.casNodes, publicOps: [], encryptedEnvelopes: [], retentions: [], evidence: [] });
      return retainedSelection;
    };
    const simulate = async () => {
      const data = await loadSelection();
      const value = await session.previewBranchMerge({ operations: data.operations }, { operationId: exact().operationId });
      resultText.textContent = value.simulation.ok
        ? `All ${data.rows.length} selected changes can apply atomically. Changed topics: ${value.simulation.changedTopics.join(', ') || 'none'}. Preview at ${short(value.before.digest)}.`
        : `The complete selection would be rejected: ${value.simulation.rejectionCode}. No application change was committed.`;
      return value;
    };
    const approve = button('Approve selected hashes', () => void run(async () => {
      const request = exact();
      await outcome(await session.setBranchStatus({ action: 'select', logId: row.logId, opIds: request.opIds },
        { operationId: `${request.operationId}-select` }));
      resultText.textContent = 'These exact hashes are approved. Preview them against the current page before merging.';
      await refresh();
    }));
    const previewButton = button('Preview selected changes', () => void run(simulate));
    const merge = button('Merge selected changes', () => void run(async () => {
      const value = await simulate();
      if (!value.simulation.ok || closed) return;
      const op = await session.includeHistory({ historyRef: value.historyRef }, { operationId: exact().operationId });
      const result = await op.materialized();
      resultText.textContent = result.outcome === 'accepted'
        ? 'The complete selection was accepted as one atomic history inclusion.'
        : `The complete selection was rejected: ${result.rejectionCode}. None of its application changes were committed.`;
      await refresh();
    }));
    review.hidden = false;
    review.replaceChildren(element('h3', { textContent: `Review ${row.label || short(row.logId)}` }),
      element('p', { textContent: `${preview.rows.length} signed application changes available. Preview or approve locks the selection so the exact reviewed changes are merged; click Change selection to adjust.` }), selections, approve, previewButton, merge, resetSelection, resultText);
  });
  async function refresh() {
    const current = await describePageBranches(session);
    const administrator = await session.can('administrator');
    if (closed) return;
    known = current;
    lineage.textContent = current.parentLogId
      ? `Fork of ${short(current.parentLogId)} · ${current.mode === 'open' ? 'Allows parent updates' : 'Independent'} · ${current.depth} branch level${current.depth === 1 ? '' : 's'}`
      : `Original page · ${short(current.logId)}`;
    const rows = current.branches.map(row => {
      const item = element('li', {}, element('strong', { textContent: row.label || short(row.logId) }),
        ` · ${row.status} · ${(row.selectedOpIds ?? []).length} selected changes `);
      if (administrator && openSource && row.status !== 'closed') item.append(button('Review changes', () => void inspect(row)));
      if (administrator) item.append(row.status === 'included'
        ? button('Stop admitting branch changes', () => void changeStatus(row, 'close'))
        : button('Admit all branch changes', () => void changeStatus(row, 'include')));
      return item;
    });
    branches.replaceChildren(...(rows.length ? rows : [element('li', { textContent: 'No branches have been announced yet.' })]));
    if (administrator && !current.enabled) branches.append(element('li', {}, button('Enable branch announcements', () => void run(async () => {
      await outcome(await session.enableBranches({ operationId: actionId() })); await refresh();
    }))));
  }
  const details = root.closest?.('details') ?? null;
  const visible = () => !details || details.open;
  const triggerRefresh = () => { if (!busy && !closed && visible()) void refresh().catch(error => { if (!closed) status.textContent = error.message; }); };
  const stop = session.onStatus?.(() => { if (!busy && visible()) void refresh().catch(() => {}); }) ?? (() => {});
  const onToggle = () => { if (details?.open) triggerRefresh(); };
  details?.addEventListener('toggle', onToggle);
  if (visible()) triggerRefresh();
  return { refresh, get state() { return known; }, close() { closed = true; stop(); details?.removeEventListener('toggle', onToggle); root.replaceChildren(); } };
}
