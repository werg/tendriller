// A small page-level branch UI. Allocation stays with the caller's authenticated
// page provider; this view never receives credentials, private keys or fork bytes.
import { describePageBranches, previewPageMerge } from '@tendriller/core/branches';
import { createBrowserPageForkProvider } from '@tendriller/core/browser-branches';
import { openPageStorage } from './page-storage.mjs';
import { browserProfileId } from './browser-profile.mjs';
import { adoptDesign, icon, badge, toast } from '../ui/design.mjs';

const element = (tag, properties = {}, ...children) => {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
};
const short = value => `${String(value).slice(0, 12)}…${String(value).slice(-6)}`;
const actionId = () => `page-branch-${crypto.randomUUID()}`;
const button = (label, run, { className = 'ds-btn secondary sm', iconName } = {}) => {
  const node = element('button', { type: 'button', className }, iconName ? icon(iconName) : null, label);
  node.addEventListener('click', run); return node;
};
const STATUS_WORDS = { announced: ['Announced', 'info'], selected: ['Changes picked', 'info'], included: ['Merging all changes', 'ok'], closed: ['Closed', 'neutral'] };
const STYLE = `
.bv [hidden],.bv[hidden]{display:none!important}
.bv,.bv *{box-sizing:border-box}
.bv{display:grid;gap:1.1rem;min-width:0}
.bv .bv-h{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bv h3{margin:0;font-size:.78rem;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted);display:flex;align-items:center;gap:.4rem}
.bv section{display:grid;gap:.6rem}
.bv .lineage{display:flex;gap:.75rem;align-items:center;padding:.85rem 1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .lineage .bubble{display:grid;place-items:center;width:2.5rem;height:2.5rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink,var(--ds-accent));flex:none}
.bv .lineage b{display:block}.bv .lineage span{color:var(--ds-muted);font-size:.86rem}
.bv .page-fork{display:grid;gap:.75rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .page-fork .field{display:grid;gap:.3rem}.bv .page-fork .field>label{font-size:.82rem;font-weight:650;color:var(--ds-muted)}
.bv .page-fork .hint{margin:0;font-size:.82rem;color:var(--ds-muted)}
.bv .page-fork .suggest{display:flex;gap:.35rem;flex-wrap:wrap}
.bv .toggle{display:flex;gap:.75rem;align-items:center;justify-content:space-between;font-size:.9rem;cursor:pointer}
.bv .toggle:has(input:disabled){opacity:.55;cursor:default}
.bv .created{margin:0;padding:.7rem .85rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 8%,var(--ds-surface));border:1px solid color-mix(in srgb,var(--ds-accent) 30%,var(--ds-line))}
.bv .created:empty{display:none}
.bv .page-branches{list-style:none;margin:0;padding:0;display:grid;gap:.45rem}
.bv .page-branches li{display:flex;flex-wrap:wrap;gap:.4rem .6rem;align-items:center;padding:.65rem .8rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .page-branches li .name{font-weight:650;flex:1 1 10rem;min-width:0;overflow-wrap:anywhere}
.bv .page-branches li .name small{display:block;font-weight:400;color:var(--ds-muted)}
.bv .page-branches li.empty{color:var(--ds-muted);font-size:.9rem;border-style:dashed;background:transparent}
.bv .branch-review{padding:1rem 1.1rem;border-radius:16px;border:1px solid color-mix(in srgb,var(--ds-accent) 35%,var(--ds-line));background:var(--ds-surface)}
.bv .branch-review ul{list-style:none;margin:0;padding:0;display:grid;gap:.3rem;max-height:18rem;overflow:auto}
.bv .branch-review li label{display:flex;gap:.5rem;align-items:center;padding:.4rem .5rem;border-radius:10px;background:var(--ds-surface-2);font-size:.86rem}
.bv .branch-review .row{display:flex;gap:.4rem;flex-wrap:wrap}
.bv .bv-status{margin:0;font-size:.86rem;color:var(--ds-muted)}.bv .bv-status:empty{display:none}
`;
const outcome = async operation => {
  const result = await operation.materialized({ timeoutMs: 30_000 });
  if (result.outcome !== 'accepted') throw Object.assign(Error(result.rejectionCode ?? 'The page rejected this change.'), { code: result.rejectionCode });
  return result;
};

/**
 * Mount a branch panel into an empty root; returns { refresh, close }.
 * `onFork({name,mode,starter,announce,keepParentWriters,requestId})` is an authenticated page allocation
 * provider. It must retain/retry the exact requestId and return {page_url,logId}.
 * Only a proven preparation rejection may set error.canStartAnotherCopy; an
 * uncertain or restored request always remains an exact retry in this panel.
 * `openSource(logId)` returns {session,close()} for a readable source branch.
 * These explicit callbacks let browser-first and agent-owned pages share the UI.
 */
export function mountPageBranches({ root, session, configuration, onFork, onBlueprintExport, openSource, storage }) {
  onFork ??= configuration ? createBrowserPageForkProvider({ session, configuration }) : undefined;
  storage ??= configuration ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : undefined;
  adoptDesign(document, { page: false });
  if (!document.getElementById('bv-style')) document.head.append(element('style', { id: 'bv-style', textContent: STYLE }));
  root.classList.add('bv');
  const title = element('h2', { textContent: 'Forks and branches', className: 'bv-h' });
  const lineageTitle = element('b', { textContent: 'This page' }), lineageSub = element('span', { textContent: 'Looking up where it came from…' });
  const lineage = element('div', { className: 'lineage' }, element('span', { className: 'bubble' }, icon('branch')), element('div', {}, lineageTitle, lineageSub));
  const status = element('p', { role: 'status', className: 'bv-status' });
  const branches = element('ul', { className: 'page-branches' });
  const forkForm = element('form', { className: 'page-fork' });
  const prefix = root.id || `page-branches-${crypto.randomUUID()}`;
  const name = element('input', { id: `${prefix}-name`, required: true, maxLength: 100, placeholder: 'For example: “Trying a new layout”', className: 'ds-input' });
  const baseTitle = (document.title || 'this page').replace(/\s+[·|–-]\s+.*$/, '');
  const suggest = element('div', { className: 'suggest', ariaLabel: 'Suggested names' }, ...[`${baseTitle} (my copy)`, `${baseTitle} — experiment`, `${baseTitle} — draft`].map(text =>
    element('button', { type: 'button', className: 'ds-chip', textContent: text, onclick: () => { name.value = text; name.focus(); } })));
  const mode = element('select', { id: `${prefix}-mode`, className: 'ds-input' },
    element('option', { value: 'closed', textContent: 'Independent copy' }),
    element('option', { value: 'open', textContent: 'Copy that can receive this page’s later changes' }));
  const parentHelp = element('p', { id: `${prefix}-parent-help`, className: 'hint',
    textContent: 'Later changes are delivered by someone allowed to, when they choose; nothing syncs automatically.' });
  mode.setAttribute('aria-describedby', parentHelp.id);
  const starter = element('select', { id: `${prefix}-starter`, className: 'ds-input' },
    element('option', { value: 'state', textContent: 'Copy current data' }),
    element('option', { value: 'clean', textContent: 'Start clean (keep app and source)' }));
  const starterHelp = element('p', { id: `${prefix}-starter-help`, className: 'hint',
    textContent: 'Clean copies keep the app and source but start without current data. Receiving parent changes requires copying current data.' });
  starter.setAttribute('aria-describedby', starterHelp.id);
  const announce = element('input', { id: `${prefix}-announce`, type: 'checkbox', className: 'ds-switch' });
  const writers = element('input', { id: `${prefix}-writers`, type: 'checkbox', disabled: true, className: 'ds-switch' });
  const create = element('button', { type: 'submit', className: 'ds-btn' }, icon('branch'), 'Fork this page');
  const created = element('p', { role: 'status', className: 'created' });
  const retained = element('p', { hidden: true, className: 'hint', textContent: 'This request’s choices are locked. Retry this copy to finish the same page, with the original target browser profile.' });
  const restart = button('Choose a different copy', () => void run(async () => {
    if (!request || !restartAllowed) return;
    storage?.removeItem('page-fork-pending');
    request = null; retryOnly = false; restartAllowed = false;
    created.textContent = 'The previously allocated page remains. Choose the options for a new copy.';
  }));
  const restartHelp = element('div', { hidden: true }, element('p', { className: 'hint',
    textContent: 'Preparation was rejected before a package was sent. You can choose a different copy. The allocated page remains; this does not delete it.' }), restart);
  forkForm.append(
    element('div', { className: 'field' }, element('label', { htmlFor: name.id, textContent: 'New page name' }), name, suggest),
    element('div', { className: 'field' }, element('label', { htmlFor: mode.id, textContent: 'Parent changes' }), mode, parentHelp),
    element('div', { className: 'field' }, element('label', { htmlFor: starter.id, textContent: 'Starting data' }), starter, starterHelp),
    element('label', { htmlFor: writers.id, className: 'toggle' }, element('span', { textContent: 'Allow current parent contributors to write to the fork (no reading or administration)' }), writers),
    element('label', { htmlFor: announce.id, className: 'toggle' }, element('span', { textContent: 'Notify this page’s community' }), announce),
    element('div', {}, create), retained, restartHelp, created);
  if (!onFork) {
    forkForm.hidden = true;
    created.textContent = 'Your workspace can fork this page with tendril page fork SOURCE NEW-SLUG.';
  }
  const sharePrivate = element('input', { id: `${prefix}-share-private`, type: 'checkbox' });
  const blueprint = element('section', {}, element('h3', {}, 'Portable app blueprint'),
    element('p', { className: 'hint', textContent: 'Download the app programs and empty schemas. Application rows, history, and encryption keys are excluded.' }),
    element('label', { htmlFor: sharePrivate.id }, sharePrivate, ' Include private source and configuration'),
    element('p', { className: 'hint', textContent: 'Including private programs intentionally shares their source and configuration, which can contain secrets. Review the file before sharing it.' }));
  const exportBlueprint = onBlueprintExport ?? (session.extensions?.call
    ? options => session.extensions.call('page.blueprint.export', [options], { timeoutMs: 120_000 }) : null);
  blueprint.hidden = !exportBlueprint;
  blueprint.append(button('Download blueprint', () => void run(async () => {
    const value = await exportBlueprint({ title: baseTitle, includePrivatePrograms: sharePrivate.checked });
    const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
    const link = element('a', { href: url, download: `${baseTitle.replace(/[^A-Za-z0-9_-]+/gu, '-').slice(0, 80) || 'page'}-blueprint.json` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    toast('Blueprint downloaded');
  })));
  const review = element('section', { hidden: true, className: 'branch-review' });
  root.replaceChildren(title, lineage,
    element('section', {}, element('h3', {}, icon('plus'), 'Make your own copy'), forkForm, ...(!onFork ? [created] : [])),
    element('section', {}, element('h3', {}, icon('list'), 'Copies people announced'), branches), blueprint, review, status);
  let closed = false, busy = false, request = null, known = null, retryOnly = false, restartAllowed = false;
  try {
    request = JSON.parse(storage?.getItem('page-fork-pending') ?? 'null');
    if (request) {
      retryOnly = true;
      created.textContent = 'A fork request is retained on this device. Retry to finish that exact page.';
    }
  } catch { status.textContent = 'This browser cannot restore its retained fork request. Check local storage before starting another fork.'; }
  const setBusy = value => {
    busy = value;
    if (request) {
      name.value = request.name; mode.value = request.mode; starter.value = request.starter === 'clean' ? 'clean' : 'state';
      announce.checked = request.announce; writers.checked = request.keepParentWriters;
    }
    if (mode.value === 'open') starter.value = 'state'; else writers.checked = false;
    for (const control of [name, mode, announce, ...suggest.querySelectorAll('button')]) control.dataset.fixed = String(Boolean(request));
    starter.dataset.fixed = String(Boolean(request) || mode.value === 'open');
    writers.dataset.fixed = String(Boolean(request) || mode.value !== 'open');
    create.replaceChildren(icon('branch'), request ? 'Retry this copy' : 'Fork this page');
    retained.hidden = !request;
    restartHelp.hidden = !request || !restartAllowed;
    for (const control of root.querySelectorAll('button,input,select')) control.disabled = value || control.dataset.fixed === 'true';
  };
  mode.addEventListener('change', () => setBusy(busy));
  setBusy(false);
  const run = async task => {
    if (busy || closed) return;
    setBusy(true); status.textContent = 'Working…';
    try { await task(); if (!closed) status.textContent = ''; }
    catch (error) { if (!closed) status.textContent = error.message ?? String(error); }
    finally { if (!closed) setBusy(false); }
  };
  forkForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!onFork || (!request && !name.value.trim())) return;
    void run(async () => {
      // A failed/uncertain reply keeps this request and its original reviewed
      // fields. Retrying cannot mint a second page from changed controls.
      request ??= { requestId: actionId(), name: name.value.trim(), mode: mode.value,
        starter: mode.value === 'open' ? 'follow' : starter.value, announce: announce.checked, keepParentWriters: mode.value === 'open' && writers.checked };
      storage?.setItem('page-fork-pending', JSON.stringify(request));
      const alreadyUncertain = retryOnly;
      retryOnly = true; restartAllowed = false; setBusy(true);
      let result;
      try { result = await onFork(request); }
      catch (error) {
        if (!alreadyUncertain && error?.canStartAnotherCopy === true) { retryOnly = false; restartAllowed = true; }
        throw error;
      }
      const url = new URL(result.page_url);
      if (!['https:', 'http:'].includes(url.protocol)) throw Error('The page provider returned an invalid page URL.');
      if (closed) return;
      created.replaceChildren('Your copy is ready. ', element('a', { href: url.href, textContent: 'Open your fork' }));
      toast('Your copy is ready');
      if (result.notice && !['not-requested', 'announced'].includes(result.notice.status)) created.append(' The parent notice was not accepted. Enable its branch registry and announce this existing fork when ready.');
      storage?.removeItem('page-fork-pending');
      request = null; retryOnly = false; restartAllowed = false;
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
      selections.append(element('li', {}, element('label', { title: `${operation.operationId} · ${operation.opId}` }, check,
        element('span', { textContent: `A change to ${operation.topics.join(', ')}` }), element('small', { className: 'bv-status', textContent: short(operation.opId) }))));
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
        ? `All ${data.rows.length} selected changes can be merged cleanly (${value.simulation.changedTopics.join(', ') || 'no topic changes'}).`
        : `The selection could not be merged: ${value.simulation.rejectionCode}. No changes were applied.`;
      return value;
    };
    const approve = button('Approve selected changes', () => void run(async () => {
      const request = exact();
      await outcome(await session.setBranchStatus({ action: 'select', logId: row.logId, opIds: request.opIds },
        { operationId: `${request.operationId}-select` }));
      resultText.textContent = 'Selected changes approved. Preview them against the current page before merging.';
      await refresh();
    }));
    const previewButton = button('Preview selected changes', () => void run(simulate));
    const merge = button('Merge selected changes', () => void run(async () => {
      const value = await simulate();
      if (!value.simulation.ok || closed) return;
      const op = await session.includeHistory({ historyRef: value.historyRef }, { operationId: exact().operationId });
      const result = await op.materialized();
      resultText.textContent = result.outcome === 'accepted'
        ? 'Merged your selected changes cleanly.'
        : `Could not merge the selection: ${result.rejectionCode}. No changes were applied.`;
      await refresh();
    }));
    review.hidden = false;
    approve.className = 'ds-btn secondary sm'; previewButton.className = 'ds-btn secondary sm'; merge.className = 'ds-btn sm';
    review.replaceChildren(element('h3', {}, icon('inbox'), `Review ${row.label || short(row.logId)}`),
      element('p', { className: 'bv-status', textContent: `${preview.rows.length} changes to pick from. Previewing or approving locks your pick, so exactly what you reviewed is merged.` }), selections,
      element('div', { className: 'row' }, previewButton, approve, merge, resetSelection), resultText);
    review.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  async function refresh() {
    const current = await describePageBranches(session);
    const administrator = await session.can('administrator');
    if (closed) return;
    known = current;
    // The text stays one line for scripts that read it ("Original page · …" / "Fork of …").
    lineage.dataset.text = current.parentLogId
      ? `Fork of ${short(current.parentLogId)} · ${current.mode === 'open' ? 'Allows parent updates' : 'Independent'} · ${current.depth} branch level${current.depth === 1 ? '' : 's'}`
      : `Original page · ${short(current.logId)}`;
    lineageTitle.textContent = current.parentLogId ? 'A copy of another page' : 'The original page';
    lineageSub.textContent = lineage.dataset.text;
    const rows = current.branches.map(row => {
      const [word, tone] = STATUS_WORDS[row.status] ?? [row.status, 'neutral'];
      const picked = (row.selectedOpIds ?? []).length;
      const item = element('li', {}, element('span', { className: 'name' }, row.label || short(row.logId), element('small', { textContent: picked ? `${picked} change${picked === 1 ? '' : 's'} picked to merge` : 'Nothing picked yet' })), badge(word, tone));
      if (administrator && openSource && row.status !== 'closed') item.append(button('Review changes', () => void inspect(row), { iconName: 'inbox' }));
      if (administrator) item.append(row.status === 'included'
        ? button('Stop merging all changes', () => void changeStatus(row, 'close'), { className: 'ds-btn ghost sm' })
        : button('Merge all its changes', () => void changeStatus(row, 'include'), { className: 'ds-btn ghost sm' }));
      return item;
    });
    branches.replaceChildren(...(rows.length ? rows : [element('li', { className: 'empty', textContent: 'Nobody has announced a copy of this page yet. Copies made with “Notify this page’s community” show up here.' })]));
    if (administrator && !current.enabled) branches.append(element('li', { className: 'empty' }, element('span', { className: 'name', textContent: 'Let people announce their copies here so you can review and merge their changes.' }), button('Turn on announcements', () => void run(async () => {
      await outcome(await session.enableBranches({ operationId: actionId() })); await refresh();
    }), { className: 'ds-btn sm' })));
  }
  const details = root.closest?.('details') ?? null;
  const visible = () => !details || details.open;
  const triggerRefresh = () => { if (!busy && !closed && visible()) void refresh().catch(error => {
    if (closed) return;
    lineageSub.textContent = 'Branch details aren’t available on this page right now.';
    if (!branches.children.length) branches.replaceChildren(element('li', { className: 'empty', textContent: 'Copies people announce show up here once branch details load.' }));
    status.textContent = /is not a function/.test(error.message ?? '') ? '' : `Couldn’t load copies: ${error.message}`;
  }); };
  const stop = session.onStatus?.(() => { if (!busy && visible()) void refresh().catch(() => {}); }) ?? (() => {});
  const onToggle = () => { if (details?.open) triggerRefresh(); };
  details?.addEventListener('toggle', onToggle);
  if (visible()) triggerRefresh();
  return { refresh, get state() { return known; }, close() { closed = true; stop(); details?.removeEventListener('toggle', onToggle); root.replaceChildren(); } };
}
