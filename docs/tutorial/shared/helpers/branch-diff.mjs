// Interactive SQL + UI Time-Travel & Branch Diffing helper (`@tendriller/kit/helpers/branch-diff`).
// Combines `/src/.branches/*` Git diffs, `/db` SQLite schema comparison, and side-by-side live UI
// branch iframes (`P~<branch>/` or confidential `#~<branch>`) with 1-click promote/merge.
import { branchUrl } from './branch-view.mjs';
import { promoteProposalBranch } from './customize-panel.mjs';

/** @typedef {import('@tendriller/core/source').SourceSession & { query?: (topic: string, input: unknown) => Promise<unknown> }} DiffSession */
/**
 * Two branches compared: their `/src` commits and files, and the SQL schema.
 * @typedef {object} BranchDiff
 * @property {string} base
 * @property {string} head
 * @property {{ available: boolean, error?: string, baseSha: string | null, headSha: string | null, changes: readonly { path: string, status: string }[] }} source
 * @property {{ topic: string | null, liveSchema: SqlSchema | null, diff: SqlSchemaDiff }} sql
 * @property {{ sourceFilesChanged: number, sqlSchemaChanged: boolean, liveTableCount: number }} summary
 */

/**
 * A table of a `schema` snapshot, its columns as `name:type!` (`!`: not null), sorted.
 * @typedef {{ name: string, sql: string, columns: string[] }} TableShape
 */
/**
 * What `chronolog/sql`'s `schema` query answers, as far as it is compared.
 * @typedef {{ tables?: readonly { name?: unknown, sql?: unknown, columns?: readonly { name: string, type?: string | null, notnull?: unknown }[] }[], dbRoot?: unknown, schemaVersion?: unknown }} SqlSchema
 */
/** @typedef {{ name: string, addedColumns: string[], removedColumns: string[], baseSql: string, headSql: string }} ChangedTable */
/** @typedef {{ addedTables: TableShape[], removedTables: TableShape[], changedTables: ChangedTable[], hasChanges: boolean }} SqlSchemaDiff */

/** @param {SqlSchema | null | undefined} schema */
function indexTables(schema) {
  /** @type {Map<string, TableShape>} */
  const map = new Map();
  const tables = Array.isArray(schema?.tables) ? schema.tables : [];
  for (const t of tables) {
    if (!t || typeof t.name !== 'string') continue;
    const cols = Array.isArray(t.columns)
      ? /** @type {{ name: string, type?: string | null, notnull?: unknown }[]} */ (t.columns).map(c => `${c.name}:${c.type ?? ''}${c.notnull ? '!' : ''}`).sort()
      : [];
    map.set(t.name, { name: t.name, sql: typeof t.sql === 'string' ? t.sql : '', columns: cols });
  }
  return map;
}

/**
 * Compute a deterministic structural diff between two `chronolog/sql` schema snapshots.
 * @param {SqlSchema | null | undefined} baseSchema
 * @param {SqlSchema | null | undefined} headSchema
 * @returns {SqlSchemaDiff}
 */
export function diffSqlSchemas(baseSchema, headSchema) {
  const baseMap = indexTables(baseSchema);
  const headMap = indexTables(headSchema);
  /** @type {TableShape[]} */
  const addedTables = [];
  /** @type {TableShape[]} */
  const removedTables = [];
  /** @type {ChangedTable[]} */
  const changedTables = [];

  for (const [name, headTable] of headMap) {
    const baseTable = baseMap.get(name);
    if (!baseTable) {
      addedTables.push(headTable);
      continue;
    }
    const baseSet = new Set(baseTable.columns);
    const headSet = new Set(headTable.columns);
    const addedColumns = headTable.columns.filter(c => !baseSet.has(c));
    const removedColumns = baseTable.columns.filter(c => !headSet.has(c));
    if (addedColumns.length || removedColumns.length || baseTable.sql !== headTable.sql) {
      changedTables.push({ name, addedColumns, removedColumns, baseSql: baseTable.sql, headSql: headTable.sql });
    }
  }
  for (const [name, baseTable] of baseMap) {
    if (!headMap.has(name)) removedTables.push(baseTable);
  }
  return {
    addedTables,
    removedTables,
    changedTables,
    hasChanges: addedTables.length > 0 || removedTables.length > 0 || changedTables.length > 0,
  };
}

/**
 * Inspect differences between two branches (`base` vs `head`) across BOTH `/src` (Git source repo)
 * and `/db` (SQLite-CAS schema snapshots).
 * @param {DiffSession} session
 * @param {object} options
 * @param {string} [options.base]
 * @param {string} options.head
 * @param {string | null} [options.dbTopic] Tried before `db` and `sql`.
 * @param {SqlSchema | null} [options.baseSqlSchema]
 * @param {SqlSchema | null} [options.headSqlSchema]
 * @param {typeof import('@tendriller/core/source').createSourceRepo | null} [options.createSourceRepo]
 * @returns {Promise<BranchDiff>}
 */
export async function diffPageBranches(session, {
  base = 'main',
  head,
  dbTopic = null,
  baseSqlSchema = null,
  headSqlSchema = null,
  createSourceRepo: createRepo = null,
} = /** @type {{ head: string }} */ ({})) {
  if (!head || typeof head !== 'string') {
    throw Object.assign(new Error('diffPageBranches requires a head branch name.'), { code: 'invalid_arguments' });
  }

  /** @type {BranchDiff['source']} */
  let source = { available: false, baseSha: null, headSha: null, changes: [] };
  try {
    const repoFn = createRepo ?? (await import('@tendriller/core/source')).createSourceRepo;
    const repo = repoFn(session);
    const baseRef = base.startsWith('refs/') ? base : `refs/heads/${base}`;
    const headRef = head.startsWith('refs/') ? head : `refs/heads/${head}`;
    const res = await repo.diff(baseRef, headRef, { limit: 256 });
    source = { available: true, baseSha: res.baseSha ?? null, headSha: res.headSha ?? null, changes: res.changes ?? [] };
  } catch (err) {
    source = { available: false, error: /** @type {{ message?: string } | null | undefined} */ (err)?.message ?? String(err), baseSha: null, headSha: null, changes: [] };
  }

  let resolvedDbTopic = dbTopic;
  /** @type {SqlSchema | null} */
  let liveSchema = null;
  if (typeof session?.query === 'function') {
    for (const candidate of [dbTopic, 'db', 'sql'].filter(value => typeof value === 'string' && value !== '')) {
      const topic = /** @type {string} */ (candidate);
      const q = /** @type {SqlSchema | null} */ (await session.query(topic, { query: 'schema', arguments: {} }).catch(() => null));
      if (q && typeof q === 'object' && ('tables' in q || 'dbRoot' in q || 'schemaVersion' in q)) {
        resolvedDbTopic = topic;
        liveSchema = q;
        break;
      }
    }
  }

  const sqlDiff = (baseSqlSchema || headSqlSchema)
    ? diffSqlSchemas(baseSqlSchema ?? liveSchema, headSqlSchema ?? liveSchema)
    : diffSqlSchemas(liveSchema, liveSchema);

  return {
    base,
    head,
    source,
    sql: {
      topic: resolvedDbTopic,
      liveSchema,
      diff: sqlDiff,
    },
    summary: {
      sourceFilesChanged: source.changes.length,
      sqlSchemaChanged: sqlDiff.hasChanges,
      liveTableCount: Array.isArray(liveSchema?.tables) ? liveSchema.tables.length : 0,
    },
  };
}

/** @param {string} branch @param {{ runtime: Window['tendril'] | null, isPrivate: boolean }} options */
function previewHrefForBranch(branch, { runtime, isPrivate }) {
  if (isPrivate) {
    const base = typeof location !== 'undefined' ? `${location.origin}${location.pathname}${location.search}` : './';
    return `${base}#~${encodeURIComponent(branch)}`;
  }
  return branchUrl(branch, { runtime, explicit: true });
}

/**
 * Mount an interactive Split UI + `/src` Diff + `/db` SQL Schema Diff component into `container`.
 * @param {Element | null | undefined} container
 * @param {object} [options]
 * @param {(DiffSession & Parameters<typeof promoteProposalBranch>[0]) | null} [options.session]
 * @param {Window['tendril'] | null} [options.runtime]
 * @param {string} [options.base]
 * @param {string} [options.head] Without it nothing is mounted.
 * @param {string} [options.group]
 * @param {SqlSchema | null} [options.baseSqlSchema]
 * @param {SqlSchema | null} [options.headSqlSchema]
 * @param {((merge: { base: string, head: string, group: string }) => unknown) | null} [options.onMerge] Default: promote the proposal branch.
 * @param {(() => unknown) | null} [options.onClose] Adds a Close button.
 * @returns {{ refresh: () => Promise<BranchDiff | null>, unmount: () => void }}
 */
export function mountBranchDiff(container, {
  session = null,
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  base = 'main',
  head,
  group = 'default',
  baseSqlSchema = null,
  headSqlSchema = null,
  onMerge = null,
  onClose = null,
} = {}) {
  if (!container || !head) return { refresh: async () => null, unmount() {} };

  const isPrivate = Boolean(runtime?.privateApp);
  const root = document.createElement('section');
  root.className = 'tendril-branch-diff';
  root.setAttribute('aria-label', `Compare ${base} and ${head}`);
  root.style.cssText = 'border:1px solid var(--ds-line-strong,rgba(128,128,128,.28));border-radius:14px;overflow:hidden;background:var(--ds-surface,Canvas);color:var(--ds-ink,CanvasText);font:13px/1.45 var(--ds-font,system-ui,sans-serif)';

  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--ds-line,rgba(128,128,128,.2))';

  const title = document.createElement('strong');
  title.textContent = `${base} ↔ ${head}`;

  const tabs = document.createElement('div');
  tabs.style.cssText = 'display:inline-flex;gap:4px';
  /** @param {string} label @param {boolean} [active] */
  const makeBtn = (label, active = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = active
      ? 'font:600 12px/1 var(--ds-font,system-ui,sans-serif);padding:6px 10px;border-radius:8px;border:0;background:var(--ds-accent,#165c43);color:#fff;cursor:pointer'
      : 'font:600 12px/1 var(--ds-font,system-ui,sans-serif);padding:6px 10px;border-radius:8px;border:1px solid var(--ds-line-strong,rgba(128,128,128,.3));background:transparent;color:inherit;cursor:pointer';
    return b;
  };
  const splitTabBtn = makeBtn('Split UI', true);
  const srcTabBtn = makeBtn('/src Diff', false);
  const sqlTabBtn = makeBtn('/db Schema', false);
  tabs.append(splitTabBtn, srcTabBtn, sqlTabBtn);

  const controls = document.createElement('div');
  controls.style.cssText = 'display:inline-flex;gap:6px;align-items:center';
  const statusEl = document.createElement('span');
  statusEl.style.cssText = 'font-size:12px;opacity:.75';
  const mergeBtn = makeBtn('Promote & Merge', true);
  controls.append(statusEl, mergeBtn);
  if (typeof onClose === 'function') {
    const closeBtn = makeBtn('Close', false);
    closeBtn.addEventListener('click', () => { unmount(); onClose(); });
    controls.appendChild(closeBtn);
  }
  bar.append(title, tabs, controls);

  const splitPane = document.createElement('div');
  splitPane.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1px;background:var(--ds-line,rgba(128,128,128,.2));min-height:420px';

  const mkFrameCol = (/** @type {string} */ labelText, /** @type {string} */ branchName) => {
    const col = document.createElement('div');
    col.style.cssText = 'display:flex;flex-direction:column;background:var(--ds-bg,Canvas)';
    const cap = document.createElement('div');
    cap.textContent = `${labelText}: ${branchName}`;
    cap.style.cssText = 'padding:6px 10px;font-size:12px;font-weight:600;border-bottom:1px solid var(--ds-line,rgba(128,128,128,.2))';
    const frame = document.createElement('iframe');
    frame.title = `${labelText} (${branchName})`;
    frame.src = previewHrefForBranch(branchName, { runtime, isPrivate });
    frame.style.cssText = 'border:0;width:100%;flex:1;min-height:380px;background:#fff';
    col.append(cap, frame);
    return col;
  };
  splitPane.append(mkFrameCol('Base', base), mkFrameCol('Candidate', head));

  const srcPane = document.createElement('div');
  srcPane.hidden = true;
  srcPane.style.cssText = 'padding:12px;max-height:420px;overflow:auto';

  const sqlPane = document.createElement('div');
  sqlPane.hidden = true;
  sqlPane.style.cssText = 'padding:12px;max-height:420px;overflow:auto';

  const setActiveTab = (/** @type {'split' | 'src' | 'sql'} */ tab) => {
    splitPane.hidden = tab !== 'split';
    srcPane.hidden = tab !== 'src';
    sqlPane.hidden = tab !== 'sql';
    for (const [btn, key] of /** @type {Array<[HTMLButtonElement, string]>} */ ([[splitTabBtn, 'split'], [srcTabBtn, 'src'], [sqlTabBtn, 'sql']])) {
      const on = key === tab;
      btn.style.background = on ? 'var(--ds-accent,#165c43)' : 'transparent';
      btn.style.color = on ? '#fff' : 'inherit';
      btn.style.border = on ? '0' : '1px solid var(--ds-line-strong,rgba(128,128,128,.3))';
    }
  };
  splitTabBtn.addEventListener('click', () => setActiveTab('split'));
  srcTabBtn.addEventListener('click', () => setActiveTab('src'));
  sqlTabBtn.addEventListener('click', () => setActiveTab('sql'));

  mergeBtn.addEventListener('click', async () => {
    mergeBtn.disabled = true;
    statusEl.textContent = `Promoting ${head}…`;
    try {
      if (typeof onMerge === 'function') {
        await onMerge({ base, head, group });
      } else {
        await promoteProposalBranch(/** @type {Parameters<typeof promoteProposalBranch>[0]} */ (session), { branch: head, targetBranch: base, group });
      }
      statusEl.textContent = `Promoted ${head} -> ${base}.`;
    } catch (err) {
      statusEl.textContent = `Merge failed: ${/** @type {{ message?: unknown } | null | undefined} */ (err)?.message ?? err}`;
    } finally {
      mergeBtn.disabled = false;
    }
  });

  root.append(bar, splitPane, srcPane, sqlPane);
  container.appendChild(root);

  const renderData = (/** @type {BranchDiff} */ diff) => {
    srcPane.innerHTML = '';
    if (!diff.source.available) {
      const p = document.createElement('p');
      p.textContent = diff.source.error ? `Source diff unavailable: ${diff.source.error}` : 'No /src Git history between these branches.';
      srcPane.appendChild(p);
    } else if (diff.source.changes.length === 0) {
      const p = document.createElement('p');
      p.textContent = 'No file differences in /src between these branches.';
      srcPane.appendChild(p);
    } else {
      const ul = document.createElement('ul');
      ul.style.cssText = 'list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px';
      for (const ch of diff.source.changes) {
        const li = document.createElement('li');
        li.style.cssText = 'font-family:ui-monospace,monospace;font-size:12px;padding:4px 8px;border-radius:6px;background:rgba(128,128,128,.08)';
        const tag = ch.status === 'added' ? '+A' : ch.status === 'deleted' ? '-D' : '~M';
        li.textContent = `${tag} ${ch.path}`;
        ul.appendChild(li);
      }
      srcPane.appendChild(ul);
    }

    sqlPane.innerHTML = '';
    const d = diff.sql.diff;
    const summaryP = document.createElement('p');
    summaryP.textContent = diff.sql.topic
      ? `SQLite topic "${diff.sql.topic}" · ${diff.summary.liveTableCount} table(s) · ${d.hasChanges ? 'schema changes detected' : 'schema unchanged'}`
      : 'No SQLite-CAS (/db) topic detected on this page.';
    sqlPane.appendChild(summaryP);
    for (const [heading, lines] of /** @type {const} */ ([
      ['Added tables', d.addedTables.map(t => `+ ${t.name} (${t.columns.join(', ')})`)],
      ['Removed tables', d.removedTables.map(t => `- ${t.name}`)],
      ['Changed tables', d.changedTables.map(t => `~ ${t.name} (+${t.addedColumns.join(', ')} / -${t.removedColumns.join(', ')})`)],
    ])) {
      if (!lines.length) continue;
      const h = document.createElement('strong');
      h.textContent = heading;
      sqlPane.appendChild(h);
      const pre = document.createElement('pre');
      pre.style.cssText = 'margin:4px 0 10px;padding:8px;border-radius:8px;background:rgba(128,128,128,.08);font-size:12px;overflow:auto';
      pre.textContent = lines.join('\n');
      sqlPane.appendChild(pre);
    }
  };

  let stopped = false;
  const refresh = async () => {
    if (stopped || !session) return null;
    const diff = await diffPageBranches(session, { base, head, baseSqlSchema, headSqlSchema });
    if (!stopped) renderData(diff);
    return diff;
  };
  void refresh();

  function unmount() {
    stopped = true;
    root.remove();
  }
  return { refresh, unmount };
}
