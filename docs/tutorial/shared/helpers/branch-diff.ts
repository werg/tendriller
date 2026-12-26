// Interactive SQL + UI Time-Travel & Branch Diffing helper (`@tendriller/kit/helpers/branch-diff`).
// Combines `/src/.branches/*` Git diffs, `/db` SQLite schema comparison, and side-by-side live UI
// branch iframes (`P~<branch>/` or confidential `#~<branch>`) with 1-click promote/merge.
import type { createSourceRepo as CreateSourceRepo } from '@tendriller/core/source';
import { branchUrl } from './branch-view.ts';
import { promoteProposalBranch } from './customize-panel.ts';

export type DiffSession = Parameters<typeof CreateSourceRepo>[0] & {
  query?: (topic: string, input: unknown) => Promise<unknown>;
};

/** A table of a `schema` snapshot, its columns as `name:type!` (`!`: not null), sorted. */
export interface TableShape {
  name: string;
  sql: string;
  columns: string[];
}

export interface SqlColumnShape {
  name: string;
  type?: string | null;
  notnull?: unknown;
}

export interface SqlTableSnapshot {
  name?: unknown;
  sql?: unknown;
  columns?: readonly SqlColumnShape[];
}

/** What `chronolog/sql`'s `schema` query answers, as far as it is compared. */
export interface SqlSchema {
  tables?: readonly SqlTableSnapshot[];
  dbRoot?: unknown;
  schemaVersion?: unknown;
}

export interface ChangedTable {
  name: string;
  addedColumns: string[];
  removedColumns: string[];
  baseSql: string;
  headSql: string;
}

export interface SqlSchemaDiff {
  addedTables: TableShape[];
  removedTables: TableShape[];
  changedTables: ChangedTable[];
  hasChanges: boolean;
}

/** Two branches compared: their `/src` commits and files, and the SQL schema. */
export interface BranchDiff {
  base: string;
  head: string;
  source: {
    available: boolean;
    error?: string;
    baseSha: string | null;
    headSha: string | null;
    changes: readonly { path: string; status: string }[];
  };
  sql: {
    topic: string | null;
    liveSchema: SqlSchema | null;
    diff: SqlSchemaDiff;
  };
  summary: {
    sourceFilesChanged: number;
    sqlSchemaChanged: boolean;
    liveTableCount: number;
  };
}

export interface DiffPageBranchesOptions {
  base?: string;
  head: string;
  /** Tried before `db` and `sql`. */
  dbTopic?: string | null;
  baseSqlSchema?: SqlSchema | null;
  headSqlSchema?: SqlSchema | null;
  createSourceRepo?: typeof CreateSourceRepo | null;
}

export interface MountBranchDiffOptions {
  session?: (DiffSession & Parameters<typeof promoteProposalBranch>[0]) | null;
  runtime?: Window['tendril'] | null;
  base?: string;
  /** Without it nothing is mounted. */
  head?: string;
  group?: string;
  baseSqlSchema?: SqlSchema | null;
  headSqlSchema?: SqlSchema | null;
  /** Default: promote the proposal branch. */
  onMerge?: ((merge: { base: string; head: string; group: string }) => unknown) | null;
  /** Adds a Close button. */
  onClose?: (() => unknown) | null;
}

function indexTables(schema: SqlSchema | null | undefined): Map<string, TableShape> {
  const map = new Map<string, TableShape>();
  const tables = Array.isArray(schema?.tables) ? schema.tables : [];
  for (const t of tables) {
    if (!t || typeof t.name !== 'string') continue;
    const cols = Array.isArray(t.columns)
      ? t.columns.map((c: SqlColumnShape) => `${c.name}:${c.type ?? ''}${c.notnull ? '!' : ''}`).sort()
      : [];
    map.set(t.name, { name: t.name, sql: typeof t.sql === 'string' ? t.sql : '', columns: cols });
  }
  return map;
}

/**
 * Compute a deterministic structural diff between two `chronolog/sql` schema snapshots.
 */
export function diffSqlSchemas(
  baseSchema: SqlSchema | null | undefined,
  headSchema: SqlSchema | null | undefined,
): SqlSchemaDiff {
  const baseMap = indexTables(baseSchema);
  const headMap = indexTables(headSchema);
  const addedTables: TableShape[] = [];
  const removedTables: TableShape[] = [];
  const changedTables: ChangedTable[] = [];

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
 */
export async function diffPageBranches(
  session: DiffSession,
  {
    base = 'main',
    head,
    dbTopic = null,
    baseSqlSchema = null,
    headSqlSchema = null,
    createSourceRepo: createRepo = null,
  }: DiffPageBranchesOptions = {} as DiffPageBranchesOptions,
): Promise<BranchDiff> {
  if (!head || typeof head !== 'string') {
    throw Object.assign(new Error('diffPageBranches requires a head branch name.'), { code: 'invalid_arguments' });
  }

  let source: BranchDiff['source'] = { available: false, baseSha: null, headSha: null, changes: [] };
  try {
    const repoFn = createRepo ?? (await import('@tendriller/core/source')).createSourceRepo;
    const repo = repoFn(session);
    const baseRef = base.startsWith('refs/') ? base : `refs/heads/${base}`;
    const headRef = head.startsWith('refs/') ? head : `refs/heads/${head}`;
    const res = await repo.diff(baseRef, headRef, { limit: 256 });
    source = { available: true, baseSha: res.baseSha ?? null, headSha: res.headSha ?? null, changes: res.changes ?? [] };
  } catch (err) {
    const message = err instanceof Error ? err.message : (err as { message?: string } | null | undefined)?.message ?? String(err);
    source = { available: false, error: message, baseSha: null, headSha: null, changes: [] };
  }

  let resolvedDbTopic = dbTopic;
  let liveSchema: SqlSchema | null = null;
  if (typeof session?.query === 'function') {
    for (const candidate of [dbTopic, 'db', 'sql'].filter((value): value is string => typeof value === 'string' && value !== '')) {
      const q = await session.query(candidate, { query: 'schema', arguments: {} }).catch(() => null) as SqlSchema | null;
      if (q && typeof q === 'object' && ('tables' in q || 'dbRoot' in q || 'schemaVersion' in q)) {
        resolvedDbTopic = candidate;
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

function previewHrefForBranch(
  branch: string,
  { runtime, isPrivate }: { runtime: Window['tendril'] | null; isPrivate: boolean },
): string {
  if (isPrivate) {
    const base = typeof location !== 'undefined' ? `${location.origin}${location.pathname}${location.search}` : './';
    return `${base}#~${encodeURIComponent(branch)}`;
  }
  return branchUrl(branch, { runtime, explicit: true });
}

/**
 * Mount an interactive Split UI + `/src` Diff + `/db` SQL Schema Diff component into `container`.
 */
export function mountBranchDiff(
  container: Element | null | undefined,
  {
    session = null,
    runtime = typeof window !== 'undefined' ? window.tendril : null,
    base = 'main',
    head,
    group = 'default',
    baseSqlSchema = null,
    headSqlSchema = null,
    onMerge = null,
    onClose = null,
  }: MountBranchDiffOptions = {},
): { refresh: () => Promise<BranchDiff | null>; unmount: () => void } {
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
  const makeBtn = (label: string, active = false): HTMLButtonElement => {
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

  const mkFrameCol = (labelText: string, branchName: string): HTMLDivElement => {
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

  const tabEntries: readonly [HTMLButtonElement, 'split' | 'src' | 'sql'][] = [
    [splitTabBtn, 'split'],
    [srcTabBtn, 'src'],
    [sqlTabBtn, 'sql'],
  ];
  const setActiveTab = (tab: 'split' | 'src' | 'sql'): void => {
    splitPane.hidden = tab !== 'split';
    srcPane.hidden = tab !== 'src';
    sqlPane.hidden = tab !== 'sql';
    for (const [btn, key] of tabEntries) {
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
        await promoteProposalBranch(session, { branch: head, targetBranch: base, group });
      }
      statusEl.textContent = `Promoted ${head} -> ${base}.`;
    } catch (err) {
      const message = err instanceof Error ? err.message : (err as { message?: unknown } | null | undefined)?.message ?? err;
      statusEl.textContent = `Merge failed: ${String(message)}`;
    } finally {
      mergeBtn.disabled = false;
    }
  });

  root.append(bar, splitPane, srcPane, sqlPane);
  container.appendChild(root);

  const renderData = (diff: BranchDiff): void => {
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
    const sections = [
      ['Added tables', d.addedTables.map(t => `+ ${t.name} (${t.columns.join(', ')})`)],
      ['Removed tables', d.removedTables.map(t => `- ${t.name}`)],
      ['Changed tables', d.changedTables.map(t => `~ ${t.name} (+${t.addedColumns.join(', ')} / -${t.removedColumns.join(', ')})`)],
    ] as const;
    for (const [heading, lines] of sections) {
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
  const refresh = async (): Promise<BranchDiff | null> => {
    if (stopped || !session) return null;
    const diff = await diffPageBranches(session, { base, head, baseSqlSchema, headSqlSchema });
    if (!stopped) renderData(diff);
    return diff;
  };
  void refresh();

  function unmount(): void {
    stopped = true;
    root.remove();
  }
  return { refresh, unmount };
}
