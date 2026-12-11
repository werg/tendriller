// SPDX-License-Identifier: MIT
/**
 * High-utility `chronolog-view/v1` workspace apps built on `@tendriller/core/os-bridge`
 * and `@tendriller/kit/helpers/view-renderer`:
 * - SQLite Studio (shared SQL statements over chronolog-db)
 * - Git History & Diff Viewer (CAS-native `git` inside `chronolog-shell.wasm`)
 * - Live Markdown & Code Split Preview (direct VFS edit + live render)
 */

import { createChronologView } from '@tendriller/kit/helpers/view-renderer';

function cardDoc(title, subtitle, children) {
  return {
    format: 'chronolog-view/v1',
    root: {
      type: 'card',
      title,
      children: [
        ...(subtitle ? [{ type: 'text', tone: 'muted', text: subtitle }] : []),
        ...children,
      ],
    },
  };
}

const TASKS_SQL = 'SELECT rowid AS id, title, owner, status FROM tasks ORDER BY rowid';
const TASKS_SEARCH_SQL = "SELECT rowid AS id, title FROM tasks WHERE tasks MATCH 'workspace'";
export const SQLITE_SAMPLE_STATEMENTS = [
  'CREATE VIRTUAL TABLE IF NOT EXISTS tasks USING fts5(title, owner UNINDEXED, status UNINDEXED)',
  "INSERT INTO tasks (title, owner, status) SELECT 'Review the shared workspace', 'team', 'open' WHERE NOT EXISTS (SELECT 1 FROM tasks)",
];

/** Read queries never author a fact; a write submits a batch of statements, not a database file. */
export function createSqliteStudio(container, { session, canWrite }) {
  const root = document.createElement('div');
  root.className = 'studio-wrap';
  const controls = document.createElement('div');
  controls.className = 'studio-pane';
  const bar = document.createElement('div');
  bar.className = 'pane-row';
  const queryRow = document.createElement('div');
  queryRow.className = 'pane-row';
  const sqlInput = document.createElement('input');
  sqlInput.type = 'text';
  sqlInput.style.flex = '1';
  sqlInput.value = TASKS_SQL;
  sqlInput.setAttribute('aria-label', 'SQL statement');
  const viewHost = document.createElement('div');
  viewHost.className = 'studio-pane';
  const view = createChronologView(viewHost);
  const button = (parent, label, action, callback) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.dataset.sqliteAction = action;
    btn.onclick = () => void callback();
    parent.append(btn);
    return btn;
  };
  controls.append(bar, queryRow);
  queryRow.append(sqlInput);
  root.append(controls, viewHost);
  container.replaceChildren(root);

  let lastQuery = null, lastRoot, busy = false, disposed = false, refreshPending = false;
  const render = (title, text, rows = [], columns = []) => {
    if (!disposed) view.update(cardDoc(`SQLite Studio · ${title}`, text, [
      columns.length ? { type: 'table', columns: columns.map(label => ({ key: label, label })), rows }
        : { type: 'text', text: 'No rows returned.' },
    ]));
  };
  const query = async sql => {
    // A peer may open the query just before setup or another write settles.
    lastQuery = sql;
    const readView = await session.readView();
    try {
      const result = await readView.query('db', { query: 'sql', arguments: { sql, format: 'objects' } });
      render(`${result.rows.length} rows`, sql, result.rows, result.columns);
    } finally { readView.release?.(); }
  };
  const write = async statements => {
    if (!canWrite()) throw new Error('Sign in with access to the Shared Workspace to make changes.');
    const op = await session.write('db', 'exec', { command: 'exec', arguments: { statements } });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'SQL write refused');
  };
  const perform = async callback => {
    if (busy || disposed) return;
    busy = true;
    enable();
    try { await callback(); }
    catch (error) { render('Error', error?.message ?? String(error)); }
    finally {
      busy = false;
      if (!disposed) enable();
      if (refreshPending && lastQuery) { refreshPending = false; void perform(() => query(lastQuery)); }
    }
  };
  const select = sql => { sqlInput.value = sql; return perform(() => query(sql)); };
  const seed = button(bar, 'Init Sample DB', 'seed', () => perform(async () => { await write(SQLITE_SAMPLE_STATEMENTS); await query(TASKS_SQL); }));
  button(bar, 'Tables', 'tables', () => select("SELECT name, type FROM sqlite_master WHERE type IN ('table','index') ORDER BY name"));
  button(bar, 'Tasks', 'tasks', () => select(TASKS_SQL));
  button(bar, 'Search Tasks', 'search', () => select(TASKS_SEARCH_SQL));
  const insert = button(bar, '+ Insert Task', 'insert', () => perform(async () => {
    await write(["INSERT INTO tasks (title, owner, status) SELECT 'New workspace task', substr(author, 1, 12), 'open' FROM chronolog_tx"]);
    await query(TASKS_SQL);
  }));
  const read = button(queryRow, 'Run Query', 'run', () => perform(() => query(sqlInput.value.trim())));
  const apply = button(queryRow, 'Apply Write', 'write', () => perform(async () => {
    await write([sqlInput.value.trim()]);
    if (lastQuery) await query(lastQuery);
    else render('Write accepted', 'Everyone in the workspace can now see the change.');
  }));
  function enable() {
    read.disabled = busy;
    for (const btn of [seed, insert, apply]) btn.disabled = busy || !canWrite();
  }
  sqlInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') read.click(); });
  view.update(cardDoc('SQLite Studio', 'A shared database. Run a read query or explicitly apply a write.', [
    { type: 'text', text: 'Initialize the sample to try live task edits and full-text search.' },
  ]));
  enable();
  return {
    update(dbRoot) {
      enable();
      if (lastRoot === dbRoot) return;
      lastRoot = dbRoot;
      if (!lastQuery) return;
      if (busy) refreshPending = true;
      else void perform(() => query(lastQuery));
    },
    destroy() { disposed = true; view.destroy(); },
  };
}

/** CAS-native Git History & Diff Viewer over `chronolog-shell.wasm` built-in `git`. */
export function createGitViewer(container, { os } = {}) {
  const repoDir = '/mnt/shared/app';
  const root = document.createElement('div');
  root.className = 'studio-wrap';

  const barWrap = document.createElement('div');
  barWrap.className = 'studio-pane';
  barWrap.style.paddingBottom = '0';
  const bar = document.createElement('div');
  bar.className = 'pane-row';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.textContent = 'Refresh Status & Log';
  const commitBtn = document.createElement('button');
  commitBtn.type = 'button';
  commitBtn.className = 'primary';
  commitBtn.dataset.gitAction = 'commit';
  commitBtn.textContent = 'Init / Commit Snapshot';
  const msgInput = document.createElement('input');
  msgInput.type = 'text';
  msgInput.style.flex = '1';
  msgInput.value = 'Snapshot /shared/app from Desktop Git Viewer';
  msgInput.placeholder = 'Commit message…';
  bar.append(refreshBtn, msgInput, commitBtn);
  barWrap.appendChild(bar);

  const viewHost = document.createElement('div');
  viewHost.className = 'studio-pane';
  const view = createChronologView(viewHost);

  root.append(barWrap, viewHost);
  container.replaceChildren(root);

  const refresh = async () => {
    refreshBtn.disabled = true;
    try {
      const sep1 = '__CHRONOLOG_GIT_LOG__';
      const sep2 = '__CHRONOLOG_GIT_DIFF__';
      const res = await os.run(
        `git status && printf '\\n${sep1}\\n' && (git log || true) && printf '\\n${sep2}\\n' && (git diff || true)`,
        { cwd: repoDir, mode: 'ephemeral' },
      );
      const rawOut = res.stdout || '';
      const hasRepo = res.ok && rawOut.includes(sep1) && !/not a git repository/i.test(res.stderr + rawOut);
      if (!hasRepo) {
        view.update(cardDoc(
          'CAS-Native Git · /shared/app',
          'No repository initialized yet in /shared/app.',
          [
            { type: 'badge', text: 'uninitialized', tone: 'warn' },
            { type: 'text', text: 'Click "Init / Commit Snapshot" to run `git init && git add . && git commit` directly inside Chronolog CAS.' },
          ],
        ));
        return;
      }
      const [statusOut, rest = ''] = rawOut.split(sep1);
      const [logOut, diffOut = ''] = rest.split(sep2);
      const logLines = logOut.trim().split('\n').filter(Boolean);
      const commits = logLines.slice(0, 20).map((line, i) => {
        const m = /^([0-9a-f]{7,40})\s+(.*)$/u.exec(line.trim());
        return m ? { idx: String(i + 1), sha: m[1].slice(0, 10), message: m[2] } : { idx: String(i + 1), sha: 'commit', message: line.trim() };
      });
      const diffText = diffOut.trim();
      view.update(cardDoc(
        'CAS-Native Git · /shared/app',
        'Backed by Chronolog Content-Addressed Storage (zero external Git server).',
        [
          {
            type: 'metrics',
            items: [
              { label: 'Commits', value: String(commits.length) },
              { label: 'Working Tree', value: diffText ? 'modified' : 'clean' },
            ],
          },
          { type: 'code', language: 'text', text: (statusOut || 'clean').trim() },
          commits.length
            ? { type: 'table', columns: [{ key: 'idx', label: '#' }, { key: 'sha', label: 'Hash' }, { key: 'message', label: 'Commit' }], rows: commits }
            : { type: 'text', text: 'No commits yet.' },
          ...(diffText ? [{ type: 'diff', diff: diffText }] : []),
        ],
      ));
    } finally {
      refreshBtn.disabled = false;
    }
  };

  commitBtn.onclick = async () => {
    commitBtn.disabled = true;
    try {
      const msg = msgInput.value.trim() || 'Workspace snapshot';
      const quotedMsg = `'${msg.replace(/'/gu, `'\\''`)}'`;
      await os.run(`git init; git add . && git commit -m ${quotedMsg}`, { cwd: repoDir, mode: 'commit' });
      await refresh();
    } finally {
      commitBtn.disabled = false;
    }
  };
  refreshBtn.onclick = () => void refresh();
  void refresh();
  return { refresh, destroy() { view.destroy(); } };
}

/** Live Markdown & Code Split Preview directly over VFS (`os.file`). */
export function createMarkdownStudio(container, { os, initialPath = '/shared/notes.txt', onOpenInTuiEdit = null } = {}) {
  let currentPath = initialPath;
  const root = document.createElement('div');
  root.className = 'studio-wrap';

  const top = document.createElement('div');
  top.className = 'studio-pane';
  top.style.paddingBottom = '0';

  const bar = document.createElement('div');
  bar.className = 'pane-row';
  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.style.flex = '1';
  pathInput.style.fontFamily = 'ui-monospace,SFMono-Regular,Menlo,monospace';
  pathInput.value = currentPath;
  const loadBtn = document.createElement('button');
  loadBtn.type = 'button';
  loadBtn.textContent = 'Load';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'primary';
  saveBtn.dataset.mdAction = 'save';
  saveBtn.textContent = 'Save to VFS';
  const tuiBtn = document.createElement('button');
  tuiBtn.type = 'button';
  tuiBtn.textContent = 'Open in tui-edit';
  tuiBtn.hidden = !onOpenInTuiEdit;
  bar.append(pathInput, loadBtn, saveBtn, tuiBtn);

  const statusEl = document.createElement('div');
  statusEl.className = 'cterm-meta';
  top.append(bar, statusEl);

  const splitWrap = document.createElement('div');
  splitWrap.className = 'studio-pane';
  const split = document.createElement('div');
  split.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;flex:1;min-height:0;overflow:hidden';
  const editor = document.createElement('textarea');
  editor.style.cssText = 'width:100%;height:100%;resize:none;border:1px solid var(--line);border-radius:6px;background:#070a10;color:#e2e8f0;padding:8px;font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;outline:none';
  const previewHost = document.createElement('div');
  previewHost.style.cssText = 'overflow:auto;min-height:0';
  const preview = createChronologView(previewHost);
  split.append(editor, previewHost);
  splitWrap.appendChild(split);

  root.append(top, splitWrap);
  container.replaceChildren(root);

  const renderPreview = () => {
    const text = editor.value;
    const isCode = /\.(tsx|ts|mjs|js|json|html|css|csv|rs)$/u.test(currentPath);
    const lines = text ? text.split('\n').length : 0;
    preview.update(cardDoc(
      currentPath,
      `${lines} lines · ${text.length} chars`,
      [isCode
        ? { type: 'code', language: currentPath.split('.').pop() || 'text', text }
        : { type: 'markdown', text }],
    ));
  };

  const loadFile = async path => {
    currentPath = path || '/shared/notes.txt';
    pathInput.value = currentPath;
    const text = await os.file(currentPath).readText();
    editor.value = text ?? '';
    statusEl.textContent = text === null ? `New file: ${currentPath}` : `Loaded ${currentPath} (${text.length} bytes)`;
    renderPreview();
  };

  editor.addEventListener('input', renderPreview);
  loadBtn.onclick = () => void loadFile(pathInput.value.trim());
  pathInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') void loadFile(pathInput.value.trim()); });
  saveBtn.onclick = async () => {
    saveBtn.disabled = true;
    try {
      currentPath = pathInput.value.trim() || currentPath;
      await os.file(currentPath).writeText(editor.value, {
        mediaType: currentPath.endsWith('.md') ? 'text/markdown' : 'text/plain',
      });
      statusEl.textContent = `✓ Saved ${currentPath} to shared VFS`;
    } finally {
      saveBtn.disabled = false;
    }
  };
  if (onOpenInTuiEdit) tuiBtn.onclick = () => void onOpenInTuiEdit(currentPath);

  void loadFile(initialPath);
  return { openPath: loadFile, destroy() { preview.destroy(); } };
}
