// SPDX-License-Identifier: MIT
/**
 * Agent Feedback Triage Tendril & Admin Panel (`chronolog-feedback/v1`).
 *
 * Groups agent & CLI bug/DX reports from `/api/admin/feedback` by error code / tool / kind,
 * surfaces OS image digests and repro commands, generates copyable regression-test skeletons,
 * and lets admins triage/resolve reports inline via `PATCH /api/admin/feedback/:id`.
 */

/**
 * A `chronolog-feedback/v1` report, as `/api/admin/feedback` lists it.
 * @typedef {object} FeedbackReport
 * @property {string} [id]
 * @property {string} [status]
 * @property {string} [severity]
 * @property {string} [kind]
 * @property {string} [title]
 * @property {string} [description]
 * @property {string} [errorCode]
 * @property {string} [tool]
 * @property {string} [surface]
 * @property {string} [page]
 * @property {string} [command]
 * @property {string} [repro]
 * @property {string[]} [tags]
 * @property {{ osImage?: string, image?: string }} [context]
 * @property {number} [createdAt]
 * @property {string} [createdAtIso]
 * @property {number} [resolvedAt]
 * @property {string | null} [resolutionNote]
 */
/** @typedef {{ key: string, label: string, reports: FeedbackReport[], openCount: number, maxSeverity: string, latestAt: number }} FeedbackCluster */

const SEVERITY_RANK = /** @type {Readonly<Record<string, number>>} */ (Object.freeze({ blocker: 4, high: 3, medium: 2, low: 1 }));
const STATUS_ORDER = Object.freeze(['open', 'triaged', 'resolved', 'wontfix']);

/** @param {unknown} sev */
export function severityRank(sev) {
  return SEVERITY_RANK[String(sev ?? '').toLowerCase()] ?? 0;
}

/**
 * Compute aggregate counts and top error/tool buckets over a list of `chronolog-feedback/v1` reports.
 * @param {FeedbackReport[]} [reports]
 */
export function summarizeFeedback(reports = []) {
  const list = Array.isArray(reports) ? reports : [];
  const byStatus = { open: 0, triaged: 0, resolved: 0, wontfix: 0 };
  const byErrorCode = /** @type {Map<string, number>} */ (new Map());
  const byTool = /** @type {Map<string, number>} */ (new Map());
  const bySurface = /** @type {Map<string, number>} */ (new Map());
  let blockers = 0;
  let high = 0;
  for (const r of list) {
    const st = String(r?.status ?? 'open').toLowerCase();
    if (Object.hasOwn(byStatus, st)) byStatus[/** @type {keyof typeof byStatus} */ (st)] += 1;
    if (st === 'open' || st === 'triaged') {
      if (r?.severity === 'blocker') blockers += 1;
      else if (r?.severity === 'high') high += 1;
    }
    if (r?.errorCode) byErrorCode.set(r.errorCode, (byErrorCode.get(r.errorCode) ?? 0) + 1);
    if (r?.tool) byTool.set(r.tool, (byTool.get(r.tool) ?? 0) + 1);
    if (r?.surface) bySurface.set(r.surface, (bySurface.get(r.surface) ?? 0) + 1);
  }
  const top = (/** @type {Map<string, number>} */ map) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => ({ key, count }));
  return {
    total: list.length,
    ...byStatus,
    blockers,
    high,
    byErrorCode: top(byErrorCode),
    byTool: top(byTool),
    bySurface: top(bySurface),
  };
}

/**
 * Group reports into prioritized triage clusters by `(errorCode || tool || kind)`.
 * Sorted by open/triaged urgency (max severity), then open count, then newest report.
 * @param {FeedbackReport[]} [reports]
 */
export function groupFeedbackReports(reports = []) {
  const clusters = /** @type {Map<string, FeedbackCluster>} */ (new Map());
  for (const r of Array.isArray(reports) ? reports : []) {
    const key = r?.errorCode
      ? `code:${r.errorCode}`
      : r?.tool
        ? `tool:${r.tool}`
        : `kind:${r?.kind ?? 'bug'}`;
    const label = r?.errorCode
      ? r.errorCode
      : r?.tool
        ? `tool: ${r.tool}`
        : `kind: ${r?.kind ?? 'bug'}`;
    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = { key, label, reports: [], openCount: 0, maxSeverity: 'low', latestAt: 0 };
      clusters.set(key, cluster);
    }
    cluster.reports.push(r);
    const active = r?.status === 'open' || r?.status === 'triaged';
    if (active) {
      cluster.openCount += 1;
      if (severityRank(r?.severity) > severityRank(cluster.maxSeverity)) cluster.maxSeverity = /** @type {string} */ (r.severity);
    }
    const at = Number(r?.createdAt ?? 0);
    if (at > cluster.latestAt) cluster.latestAt = at;
  }
  return [...clusters.values()].sort((a, b) =>
    (b.openCount > 0 ? 1 : 0) - (a.openCount > 0 ? 1 : 0)
    || severityRank(b.maxSeverity) - severityRank(a.maxSeverity)
    || b.openCount - a.openCount
    || b.latestAt - a.latestAt
    || a.key.localeCompare(b.key),
  );
}

/**
 * Build a copyable reproduction & regression-test note from a feedback report.
 * @param {FeedbackReport | null | undefined} report
 */
export function formatReproSnippet(report) {
  if (!report || typeof report !== 'object') return '';
  const lines = [
    `# Feedback ${report.id ?? '(draft)'} [${report.severity ?? 'medium'}/${report.kind ?? 'bug'}]`,
    `# Title: ${report.title ?? ''}`,
  ];
  if (report.errorCode) lines.push(`# Error code: ${report.errorCode}`);
  if (report.tool) lines.push(`# Tool: ${report.tool}`);
  if (report.page) lines.push(`# Page: ${report.page}`);
  const osImage = report.context?.osImage ?? report.context?.image ?? null;
  if (osImage) lines.push(`# OS image: ${osImage}`);
  if (report.command) lines.push('', `# Command:`, report.command);
  if (report.repro) lines.push('', `# Repro steps:`, report.repro);
  if (report.description) lines.push('', `# Details:`, report.description);
  return lines.join('\n');
}

/** @param {unknown} text */
function escapeHtml(text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Mount the interactive Agent Feedback Triage panel into a Home admin tab or standalone page.
 * @param {{ fetchJson: (url: string) => Promise<unknown>, patchJson: (url: string, body: unknown) => Promise<unknown>, toast?: (message: string, options?: { tone?: 'danger' }) => unknown, basePath?: string }} options
 */
export function createFeedbackTriagePanel({
  fetchJson,
  patchJson,
  toast = () => {},
  basePath = '/api/admin/feedback',
}) {
  let reports = /** @type {FeedbackReport[]} */ ([]);
  let filterStatus = 'open';
  let filterSeverity = 'all';
  let filterQuery = '';
  let grouped = true;
  let busy = false;

  const root = document.createElement('section');
  root.className = 'ds-card';
  root.style.cssText = 'display:grid;gap:.9rem';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between';
  const titleBox = document.createElement('div');
  titleBox.innerHTML = '<h2 style="margin:0;font-size:1.15rem">Agent Feedback Triage</h2><p class="ds-muted" style="margin:.15rem 0 0;font-size:.86rem">Bug, DX, and performance reports filed via MCP <code>report_feedback</code> and CLI <code>tendril feedback</code>.</p>';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'ds-btn secondary sm';
  refreshBtn.textContent = '↻ Refresh';
  head.append(titleBox, refreshBtn);

  const summaryEl = document.createElement('div');
  summaryEl.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:.55rem';

  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;flex-wrap:wrap;gap:.5rem;align-items:center';
  const mkSel = (/** @type {string} */ label, /** @type {[string, string][]} */ opts, /** @type {string} */ value, /** @type {(value: string) => void} */ onChange) => {
    const sel = document.createElement('select');
    sel.className = 'ds-input';
    sel.setAttribute('aria-label', label);
    sel.style.cssText = 'min-height:2rem;padding:.2rem 1.8rem .2rem .6rem;font-size:.84rem;width:auto';
    for (const [v, t] of opts) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = t;
      if (v === value) opt.selected = true;
      sel.append(opt);
    }
    sel.onchange = () => onChange(sel.value);
    return sel;
  };
  const statusSel = mkSel('Status filter', [
    ['all', 'All statuses'], ['open', 'Open'], ['triaged', 'Triaged'], ['resolved', 'Resolved'], ['wontfix', "Won't fix"],
  ], filterStatus, v => { filterStatus = v; render(); });
  const sevSel = mkSel('Severity filter', [
    ['all', 'All severities'], ['blocker', 'Blocker'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low'],
  ], filterSeverity, v => { filterSeverity = v; render(); });
  const modeSel = mkSel('View mode', [
    ['grouped', 'Grouped by error/tool'], ['list', 'Chronological'],
  ], 'grouped', v => { grouped = v === 'grouped'; render(); });
  const searchIn = document.createElement('input');
  searchIn.type = 'search';
  searchIn.className = 'ds-input';
  searchIn.placeholder = 'Search title, error code, tool, repro…';
  searchIn.style.cssText = 'flex:1 1 200px;min-height:2rem;font-size:.84rem';
  searchIn.oninput = () => { filterQuery = searchIn.value.trim().toLowerCase(); render(); };
  controls.append(statusSel, sevSel, modeSel, searchIn);

  const listEl = document.createElement('div');
  listEl.style.cssText = 'display:grid;gap:.65rem';

  const statusNote = document.createElement('p');
  statusNote.className = 'ds-muted';
  statusNote.setAttribute('role', 'status');
  statusNote.style.cssText = 'margin:0;font-size:.84rem';

  root.append(head, summaryEl, controls, statusNote, listEl);

  function filteredReports() {
    return reports.filter(r => {
      if (filterStatus !== 'all' && r.status !== filterStatus) return false;
      if (filterSeverity !== 'all' && r.severity !== filterSeverity) return false;
      if (filterQuery) {
        const hay = `${r.title} ${r.description} ${r.errorCode ?? ''} ${r.tool ?? ''} ${r.command ?? ''} ${r.repro ?? ''} ${(r.tags ?? []).join(' ')}`.toLowerCase();
        if (!hay.includes(filterQuery)) return false;
      }
      return true;
    });
  }

  /** @param {string} id @param {string} nextStatus @param {string | null} resolutionNote */
  async function updateReport(id, nextStatus, resolutionNote) {
    try {
      const updated = /** @type {Partial<FeedbackReport>} */ (await patchJson(`${basePath}/${encodeURIComponent(id)}`, { status: nextStatus, resolutionNote }));
      reports = reports.map(r => r.id === id ? { ...r, status: updated.status ?? nextStatus, resolutionNote: updated.resolutionNote ?? resolutionNote, resolvedAt: updated.resolvedAt ?? r.resolvedAt } : r);
      toast(`Marked ${id} as ${nextStatus}`);
      render();
    } catch (err) {
      toast(/** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Could not update feedback status', { tone: 'danger' });
    }
  }

  /** @param {FeedbackReport} r */
  function renderReportCard(r) {
    const card = document.createElement('article');
    card.style.cssText = 'border:1px solid var(--ds-line,#d8e0dc);border-radius:.75rem;padding:.7rem .85rem;display:grid;gap:.45rem;background:var(--ds-surface-2,transparent)';
    const sevColor = r.severity === 'blocker' ? '#c4302b' : r.severity === 'high' ? '#b86e00' : 'var(--ds-muted,#5d6870)';
    const metaPills = [
      `<span style="font-weight:700;color:${sevColor}">${escapeHtml(r.severity)}</span>`,
      `<span>${escapeHtml(r.kind)}</span>`,
      `<span>${escapeHtml(r.status)}</span>`,
      r.errorCode ? `<code>${escapeHtml(r.errorCode)}</code>` : '',
      r.tool ? `<code>${escapeHtml(r.tool)}</code>` : '',
      `<span>${escapeHtml(r.surface)}</span>`,
      r.createdAtIso ? `<span>${escapeHtml(r.createdAtIso.slice(0, 16).replace('T', ' '))}</span>` : '',
    ].filter(Boolean).join(' · ');

    const header = document.createElement('div');
    header.innerHTML = `<div style="font-weight:650">${escapeHtml(r.title)}</div><div class="ds-muted" style="font-size:.78rem;margin-top:.15rem">${metaPills}</div>`;

    const desc = document.createElement('p');
    desc.style.cssText = 'margin:0;font-size:.86rem;white-space:pre-wrap';
    desc.textContent = r.description ?? null;

    card.append(header, desc);

    if (r.command || r.repro || r.context?.osImage || r.context?.image) {
      const det = document.createElement('details');
      det.innerHTML = '<summary style="cursor:pointer;font-size:.82rem">Command, repro &amp; environment</summary>';
      const pre = document.createElement('pre');
      pre.style.cssText = 'margin:.35rem 0 0;padding:.5rem .65rem;border-radius:.5rem;background:var(--ds-surface,#0001);font-size:.78rem;overflow:auto;white-space:pre-wrap';
      pre.textContent = formatReproSnippet(r);
      det.append(pre);
      card.append(det);
    }

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;margin-top:.15rem';
    const noteIn = document.createElement('input');
    noteIn.type = 'text';
    noteIn.className = 'ds-input';
    noteIn.value = r.resolutionNote ?? '';
    noteIn.placeholder = 'Resolution note or PR/commit…';
    noteIn.style.cssText = 'flex:1 1 180px;min-height:1.9rem;font-size:.8rem';

    const mkAction = (/** @type {string} */ label, /** @type {string} */ nextSt) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ds-btn secondary sm';
      b.textContent = label;
      b.disabled = r.status === nextSt;
      b.onclick = () => void updateReport(/** @type {string} */ (r.id), nextSt, noteIn.value.trim() || null);
      return b;
    };
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'ds-btn secondary sm';
    copyBtn.textContent = 'Copy repro';
    copyBtn.onclick = () => {
      void navigator.clipboard?.writeText(formatReproSnippet(r)).then(() => toast('Copied repro snippet'));
    };

    actions.append(noteIn, copyBtn, ...STATUS_ORDER.map(st => mkAction(st === 'wontfix' ? "Won't fix" : st[0].toUpperCase() + st.slice(1), st)));
    card.append(actions);
    return card;
  }

  function render() {
    const sum = summarizeFeedback(reports);
    const topErr = sum.byErrorCode[0] ? `${sum.byErrorCode[0].key} (${sum.byErrorCode[0].count})` : 'None';
    summaryEl.innerHTML = [
      ['Open / Triaged', `${sum.open + sum.triaged} (${sum.open} open)`],
      ['Blockers / High', `${sum.blockers} / ${sum.high}`],
      ['Top Error Code', escapeHtml(topErr)],
      ['Resolved', `${sum.resolved} of ${sum.total}`],
    ].map(([k, v]) => `<div style="border:1px solid var(--ds-line,#d8e0dc);border-radius:.65rem;padding:.55rem .7rem"><div class="ds-muted" style="font-size:.76rem">${k}</div><div style="font-weight:700;font-size:.96rem;margin-top:.15rem">${v}</div></div>`).join('');

    const visible = filteredReports();
    statusNote.textContent = visible.length
      ? `Showing ${visible.length} of ${reports.length} reports.`
      : (reports.length ? 'No reports match the current filters.' : 'No agent feedback reports yet.');

    if (!visible.length) {
      listEl.replaceChildren();
      return;
    }

    if (!grouped) {
      listEl.replaceChildren(...visible.map(renderReportCard));
      return;
    }

    const clusters = groupFeedbackReports(visible);
    listEl.replaceChildren(...clusters.map(cluster => {
      const box = document.createElement('div');
      box.style.cssText = 'display:grid;gap:.45rem;padding:.55rem .65rem;border:1px solid var(--ds-line,#d8e0dc);border-radius:.85rem';
      const headRow = document.createElement('div');
      headRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:.5rem';
      headRow.innerHTML = `<strong>${escapeHtml(cluster.label)}</strong><span class="ds-muted" style="font-size:.8rem">${cluster.reports.length} ${cluster.reports.length === 1 ? 'report' : 'reports'} · ${cluster.openCount} active · max ${escapeHtml(cluster.maxSeverity)}</span>`;
      box.append(headRow, ...cluster.reports.map(renderReportCard));
      return box;
    }));
  }

  async function refresh() {
    if (busy) return false;
    busy = true;
    refreshBtn.disabled = true;
    statusNote.textContent = 'Loading agent feedback…';
    try {
      const data = /** @type {{ reports?: FeedbackReport[] } | null} */ (await fetchJson(`${basePath}?limit=200`));
      reports = Array.isArray(data?.reports) ? data.reports : [];
      render();
      return true;
    } catch (err) {
      statusNote.textContent = /** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Could not load agent feedback.';
      return false;
    } finally {
      busy = false;
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.onclick = () => void refresh();

  return { element: root, refresh, render };
}
