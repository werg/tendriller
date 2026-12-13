// SPDX-License-Identifier: MIT
/**
 * High-utility `chronolog-view/v1` workspace apps built on `@tendriller/core/os-bridge`
 * and `@tendriller/kit/helpers/view-renderer`:
 * - SQLite Studio (shared SQL statements over chronolog-db)
 * - Git History & Diff Viewer (CAS-native `git` inside `chronolog-shell.wasm`)
 * - Live Markdown & Code Split Preview (direct VFS edit + live render)
 */

import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createCodeEditor } from '@tendriller/kit/helpers/code-editor';
import { diffSurface, observePaths, observeRows } from '@tendriller/kit/helpers/interaction';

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

/** A read-only comparison. Keep the last meaningful change through duplicate refreshes. */
export function workspaceComparison(before, after, previous = null) {
  if (!before) return { phase: 'baseline', changes: [] };
  const { changes, schema } = diffSurface(before, after);
  if (schema) return { phase: 'schema', changes: [] };
  if (!changes.length) return previous ?? { phase: 'baseline', changes: [] };
  return { phase: 'changes', changes: changes.map(({ key, before, after }) => ({
    key, label: !before.present ? 'Added' : !after.present ? 'Removed' : 'Changed',
  })) };
}

function makeSurfaceOverview(kind) {
  const root = document.createElement('div');
  root.dataset.surface = kind;
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Show changes';
  const list = document.createElement('ul');
  list.style.cssText = 'max-height:8rem;overflow:auto';
  details.append(summary, list);
  root.append(status, details);
  details.hidden = true;
  return { root, render(comparison, message) {
    const changes = comparison?.changes ?? [];
    details.hidden = changes.length === 0;
    if (changes.length) {
      const count = label => changes.filter(change => change.label === label).length;
      status.textContent = `${count('Added')} added · ${count('Changed')} changed · ${count('Removed')} removed`;
    } else status.textContent = message;
    list.replaceChildren(...changes.slice(0, 20).map(({ label, key }) => {
      const row = document.createElement('li');
      const description = Array.isArray(key) ? JSON.stringify(key) : key;
      row.textContent = `${label} ${description.length > 200 ? description.slice(0, 200) + '…' : description}`;
      return row;
    }));
    summary.textContent = changes.length > 20 ? `Show 20 of ${changes.length} changes` : 'Show changes';
  } };
}

export function observeWorkspaceRows({ scope, revision, result, keyText }) {
  if (!keyText.trim()) return null;
  const key = keyText.split(',').map(column => column.trim());
  return observeRows({ scope, resource: 'db/query', revision, key, columns: result.columns, rows: result.rows });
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
  const keyInput = document.createElement('input');
  keyInput.type = 'text';
  keyInput.placeholder = 'Row key, e.g. id or repo, id';
  keyInput.setAttribute('aria-label', 'Row key columns');
  const overview = makeSurfaceOverview('rows');
  overview.render(null, 'Enter key columns to compare query results.');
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
  controls.append(bar, queryRow, keyInput, overview.root);
  queryRow.append(sqlInput);
  root.append(controls, viewHost);
  container.replaceChildren(root);

  let lastQuery = null, lastRoot, busy = false, disposed = false, refreshPending = false;
  let comparedQuery, observedRows, rowComparison;
  const render = (title, text, rows = [], columns = []) => {
    if (!disposed) view.update(cardDoc(`SQLite Studio · ${title}`, text, [
      columns.length ? { type: 'table', columns: columns.map((label, index) => ({ key: String(index), label })),
        rows: rows.map(row => Object.fromEntries(row.map((value, index) => [String(index), value]))) }
        : { type: 'text', text: 'No rows returned.' },
    ]));
  };
  const query = async sql => {
    // A peer may open the query just before setup or another write settles.
    lastQuery = sql;
    const keyText = keyInput.value;
    const identity = JSON.stringify([sql, keyText.split(',').map(column => column.trim())]);
    if (comparedQuery !== identity) {
      comparedQuery = identity;
      observedRows = null;
      rowComparison = null;
    }
    let readView;
    try {
      readView = await session.readView();
      const result = await readView.query('db', { query: 'sql', arguments: { sql } });
      if (disposed) return;
      render(`${result.rows.length} rows`, sql, result.rows, result.columns);
      try {
        const next = observeWorkspaceRows({ scope: session.applicationId, revision: readView.topicLastOpId?.('db') ?? null, result, keyText });
        rowComparison = next ? workspaceComparison(observedRows, next, rowComparison) : null;
        observedRows = next;
        overview.render(rowComparison, !next ? 'Enter key columns to compare query results.'
          : rowComparison.phase === 'schema' ? 'Query columns changed. Comparison restarted.' : 'Query result captured for comparison.');
      } catch (error) {
        observedRows = null;
        rowComparison = null;
        overview.render(null, `Comparison unavailable. ${error.message}`);
      }
    } catch (error) {
      observedRows = null;
      rowComparison = null;
      if (!disposed) overview.render(null, 'Query result unavailable for comparison.');
      throw error;
    } finally { readView?.release?.(); }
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
    keyInput.disabled = busy;
    for (const btn of [seed, insert, apply]) btn.disabled = busy || !canWrite();
  }
  sqlInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') read.click(); });
  keyInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') read.click(); });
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
  split.className = 'md-split';
  const editorHost = document.createElement('div');
  editorHost.style.cssText = 'min-height:0;height:100%;overflow:hidden';
  const previewHost = document.createElement('div');
  previewHost.style.cssText = 'overflow:auto;min-height:0';
  const preview = createChronologView(previewHost);
  split.append(editorHost, previewHost);
  splitWrap.appendChild(split);

  root.append(top, splitWrap);
  container.replaceChildren(root);

  const renderPreview = () => {
    const text = editor.getValue();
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

  let loaded, generation = 0, saving = false;
  const saveFile = async () => {
    if (saving) return;
    saving = saveBtn.disabled = true;
    const path = pathInput.value.trim() || currentPath;
    const text = editor.getValue(), sequence = ++generation;
    try {
      const done = await os.file(path).writeText(text, {
        ...(loaded?.path === path ? loaded : {expectedVersion:0}),
        mediaType: path.endsWith('.md') ? 'text/markdown' : 'text/plain',
      });
      if (sequence !== generation) return;
      currentPath = path;
      loaded = {path,expectedVersion:done.version};
      statusEl.textContent = text === editor.getValue() ? 'Saved ' + path : 'Newer edits unsaved';
    } catch (e) {
      statusEl.textContent = 'Save failed. Choose a new name to keep your draft. ' + e.message;
    } finally { saving = saveBtn.disabled = false; }
  };

  const editor = createCodeEditor(editorHost, {
    value: '',
    language: currentPath,
    onChange: renderPreview,
    onSave: () => void saveFile(),
  });

  const loadFile = async path => {
    const target = path || '/shared/notes.txt';
    const seq = ++generation, draft = editor.getValue();
    pathInput.value = target;
    try {
      const snap = await os.file(target).readSnapshot();
      if (seq !== generation || pathInput.value !== target) return;
      if (draft !== editor.getValue()) { statusEl.textContent = 'Kept your edits during load'; return; }
      loaded = {path:target,...snap};
      currentPath = target;
      editor.setLanguage(target);
      editor.setValue(snap.text ?? '');
      statusEl.textContent = (snap.text === null ? 'New file ' : 'Loaded ') + target;
      renderPreview();
    } catch (e) { if (seq === generation) statusEl.textContent = 'Load failed. ' + e.message; }
  };

  loadBtn.onclick = () => void loadFile(pathInput.value.trim());
  pathInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') void loadFile(pathInput.value.trim()); });
  saveBtn.onclick = () => void saveFile();
  if (onOpenInTuiEdit) tuiBtn.onclick = () => void onOpenInTuiEdit(currentPath);

  void loadFile(initialPath);
  return { openPath: loadFile, destroy() { generation++; editor.destroy(); preview.destroy(); } };
}

function formatBytes(n) {
  const num = Number(n ?? 0);
  if (!Number.isFinite(num) || num < 1024) return `${Math.max(0, Math.round(num))} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KiB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
}

function fileBadge(name, kind) {
  if (kind === 'dir') return { label: 'DIR', tone: 'dir' };
  const ext = String(name).split('.').pop()?.toLowerCase() ?? '';
  if (['tsx', 'ts'].includes(ext)) return { label: ext.toUpperCase(), tone: 'code' };
  if (['js', 'mjs', 'cjs'].includes(ext)) return { label: 'JS', tone: 'code' };
  if (['md', 'markdown'].includes(ext)) return { label: 'MD', tone: 'doc' };
  if (['json', 'toml', 'yaml', 'yml'].includes(ext)) return { label: ext.toUpperCase().slice(0, 4), tone: 'data' };
  if (['sql', 'csv'].includes(ext)) return { label: ext.toUpperCase(), tone: 'data' };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return { label: ext === 'svg' ? 'SVG' : 'IMG', tone: 'media' };
  if (['html', 'css'].includes(ext)) return { label: ext.toUpperCase(), tone: 'code' };
  if (['wasm', 'bin'].includes(ext)) return { label: 'BIN', tone: 'bin' };
  return { label: 'TXT', tone: 'doc' };
}

function isImagePath(path) {
  return /\.(png|jpe?g|gif|webp|svg)$/iu.test(path);
}

function isBinaryPath(path) {
  return /\.(png|jpe?g|gif|webp|wasm|pdf|zip|gz|tar|ico|mp3|mp4|woff2?)$/iu.test(path);
}

function mediaTypeFor(path) {
  const ext = String(path).split('.').pop()?.toLowerCase() ?? '';
  const map = {
    md: 'text/markdown', txt: 'text/plain', tsx: 'text/tsx', ts: 'text/typescript',
    js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
    html: 'text/html', css: 'text/css', svg: 'image/svg+xml', csv: 'text/csv', sql: 'text/sql',
  };
  return map[ext] ?? 'text/plain';
}

/** Read the visible workspace tree at one cut, including content versions for same-size edits. */
export async function readWorkspaceTree(session, topic = 'vfs') {
  const view = await session.readView();
  try {
    const tree = await view.query(topic, { query: 'tree', arguments: {} });
    if (!Array.isArray(tree?.entries) || (tree.entries.length && !tree.treeRoot) ||
      tree.entries.some(entry => typeof entry?.path !== 'string')) throw new Error('File tree unavailable.');
    const records = tree.entries.filter(entry => entry.path.split('/').filter(Boolean).length <= 6);
    const observed = observePaths({ scope: session.applicationId, resource: `${topic}:/`, revision: tree.treeRoot ?? null, entries: records });
    const entries = records.filter(entry => entry.path !== '/').map(entry => ({
      name: entry.path.slice(entry.path.lastIndexOf('/') + 1), path: entry.path, kind: entry.kind,
      size: entry.size ?? 0, hash: entry.pageRoot ?? entry.ref ?? null,
    })).sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1);
    return { entries, observed };
  } finally { view.release?.(); }
}

/** Interactive VFS File Explorer with collapsible tree, drag-and-drop upload, CAS media preview, and CodeMirror 6 editing. */
export function createFileExplorer(container, {
  os,
  session,
  canWrite = () => true,
  onOpenMarkdown = null,
  onOpenInKilo = null,
} = {}) {
  const root = document.createElement('div');
  root.className = 'fe-wrap';

  // Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'fe-toolbar';
  const crumbsEl = document.createElement('div');
  crumbsEl.className = 'fe-crumbs';
  const actionsEl = document.createElement('div');
  actionsEl.className = 'fe-actions';

  const makeBtn = (label, title, action, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (title) b.title = title;
    if (action) b.dataset.feAction = action;
    if (cls) b.className = cls;
    return b;
  };
  const newFileBtn = makeBtn('+ File', 'Create a new file in the selected folder', 'new-file');
  const newDirBtn = makeBtn('+ Folder', 'Create a new folder in the selected folder', 'new-folder');
  const uploadBtn = makeBtn('Upload', 'Upload files from your computer into VFS', 'upload');
  const refreshBtn = makeBtn('↻', 'Refresh directory tree', 'refresh');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.hidden = true;
  actionsEl.append(newFileBtn, newDirBtn, uploadBtn, refreshBtn, fileInput);
  toolbar.append(crumbsEl, actionsEl);

  // Inline create bar (replaces window.prompt)
  const createBar = document.createElement('form');
  createBar.className = 'fe-create-bar';
  createBar.hidden = true;
  const createLabel = document.createElement('span');
  createLabel.className = 'fe-create-label';
  const createInput = document.createElement('input');
  createInput.type = 'text';
  createInput.spellcheck = false;
  createInput.autocomplete = 'off';
  const createSubmit = makeBtn('Create', '', 'create-confirm', 'primary');
  createSubmit.type = 'submit';
  const createCancel = makeBtn('Cancel', '', 'create-cancel');
  createBar.append(createLabel, createInput, createSubmit, createCancel);

  // Split body
  const split = document.createElement('div');
  split.className = 'fe-split';

  // Left tree pane
  const left = document.createElement('div');
  left.className = 'fe-left';
  const filterInput = document.createElement('input');
  filterInput.type = 'search';
  filterInput.className = 'fe-filter';
  filterInput.placeholder = 'Filter files…';
  filterInput.setAttribute('aria-label', 'Filter files');
  const treeEl = document.createElement('div');
  treeEl.className = 'fe-tree';
  treeEl.setAttribute('role', 'tree');
  const treeFoot = document.createElement('div');
  treeFoot.className = 'fe-tree-foot';
  const overview = makeSurfaceOverview('paths');
  left.append(filterInput, treeEl, treeFoot, overview.root);

  // Right inspector / editor pane
  const right = document.createElement('div');
  right.className = 'fe-right';
  const fileHead = document.createElement('div');
  fileHead.className = 'fe-file-head';
  const fileMeta = document.createElement('div');
  fileMeta.className = 'fe-file-meta';
  const filePathEl = document.createElement('strong');
  filePathEl.className = 'fe-file-path';
  filePathEl.textContent = 'Select a file';
  const fileSubEl = document.createElement('span');
  fileSubEl.className = 'fe-file-sub';
  fileMeta.append(filePathEl, fileSubEl);
  const fileBtns = document.createElement('div');
  fileBtns.className = 'fe-file-btns';
  const saveBtn = makeBtn('Save', 'Save changes to VFS (Ctrl/Cmd+S)', 'save', 'primary');
  const svgToggleBtn = makeBtn('Source', 'Toggle SVG preview / source', 'svg-toggle');
  const mdBtn = makeBtn('Markdown', 'Open in Markdown Studio', 'open-md');
  const kiloBtn = makeBtn('Kilo', 'Open in Kilo terminal editor', 'open-kilo');
  const delBtn = makeBtn('Delete', 'Delete this file from VFS', 'delete');
  saveBtn.hidden = true;
  svgToggleBtn.hidden = true;
  mdBtn.hidden = true;
  kiloBtn.hidden = true;
  delBtn.hidden = true;
  fileBtns.append(saveBtn, svgToggleBtn, mdBtn, kiloBtn, delBtn);
  fileHead.append(fileMeta, fileBtns);

  const viewerBody = document.createElement('div');
  viewerBody.className = 'fe-viewer';
  right.append(fileHead, viewerBody);

  split.append(left, right);
  root.append(toolbar, createBar, split);
  container.replaceChildren(root);

  let entries = [];
  let selectedPath = null;
  let currentDir = '/shared';
  const expanded = new Set(['/', '/shared', '/shared/app', '/shared/assets']);
  let editor = null;
  let dirty = false;
  let svgSourceMode = false;
  let createMode = null; // 'file' | 'folder' | null
  let pendingDelete = false;
  let disposed = false;
  let observedTree, treeComparison;
  let refreshSequence = 0;

  const disposeEditor = () => {
    if (editor) { editor.destroy(); editor = null; }
  };

  const parentDirOf = path => {
    if (!path || path === '/') return '/';
    const idx = path.lastIndexOf('/');
    return idx > 0 ? path.slice(0, idx) : '/';
  };

  const renderCrumbs = () => {
    const active = selectedPath || currentDir || '/';
    const parts = active.split('/').filter(Boolean);
    const items = [];
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'fe-crumb';
    rootBtn.textContent = '/';
    rootBtn.onclick = () => { currentDir = '/'; expanded.add('/'); renderCrumbs(); renderTree(); };
    items.push(rootBtn);
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const sep = document.createElement('span');
      sep.className = 'fe-crumb-sep';
      sep.textContent = '›';
      items.push(sep);
      acc += `/${parts[i]}`;
      const segPath = acc;
      const isLast = i === parts.length - 1;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `fe-crumb${isLast ? ' active' : ''}`;
      btn.textContent = parts[i];
      btn.onclick = () => {
        const hit = entries.find(e => e.path === segPath);
        if (!hit || hit.kind === 'dir') {
          currentDir = segPath;
          expanded.add(segPath);
          renderCrumbs();
          renderTree();
        } else {
          void openFile(segPath);
        }
      };
      items.push(btn);
    }
    crumbsEl.replaceChildren(...items);
  };

  const syncWriteButtons = () => {
    const writable = canWrite();
    newFileBtn.disabled = !writable;
    newDirBtn.disabled = !writable;
    uploadBtn.disabled = !writable;
    saveBtn.disabled = !writable || !dirty;
    delBtn.disabled = !writable;
  };

  const renderTree = () => {
    const q = filterInput.value.trim().toLowerCase();
    const visible = [];
    if (q) {
      for (const e of entries) {
        if (e.path.toLowerCase().includes(q)) visible.push({ ...e, depth: 0 });
      }
    } else {
      const byParent = new Map();
      for (const e of entries) {
        const p = parentDirOf(e.path);
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(e);
      }
      const walk = (dir, depth) => {
        const list = byParent.get(dir) ?? [];
        for (const item of list) {
          visible.push({ ...item, depth });
          if (item.kind === 'dir' && expanded.has(item.path)) {
            walk(item.path, depth + 1);
          }
        }
      };
      walk('/', 0);
    }

    const rows = visible.map(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `fe-node${item.path === selectedPath ? ' selected' : ''}${item.kind === 'dir' && item.path === currentDir ? ' active-dir' : ''}`;
      btn.dataset.fePath = item.path;
      btn.style.paddingLeft = `${10 + item.depth * 14}px`;

      const twist = document.createElement('span');
      twist.className = 'fe-twist';
      twist.textContent = item.kind === 'dir' ? (expanded.has(item.path) ? '▾' : '▸') : '';

      const badge = fileBadge(item.name, item.kind);
      const pill = document.createElement('span');
      pill.className = `fe-pill tone-${badge.tone}`;
      pill.textContent = badge.label;

      const name = document.createElement('span');
      name.className = 'fe-name';
      name.textContent = q ? item.path : item.name;
      name.title = item.path;

      const size = document.createElement('span');
      size.className = 'fe-size';
      size.textContent = item.kind === 'dir' ? '' : formatBytes(item.size);

      btn.append(twist, pill, name, size);
      btn.onclick = () => {
        if (item.kind === 'dir') {
          if (expanded.has(item.path)) expanded.delete(item.path);
          else expanded.add(item.path);
          currentDir = item.path;
          renderCrumbs();
          renderTree();
        } else {
          void openFile(item.path);
        }
      };
      return btn;
    });

    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'fe-empty-tree';
      empty.textContent = q ? `No matches for "${q}"` : 'Workspace VFS is empty';
      treeEl.replaceChildren(empty);
    } else {
      treeEl.replaceChildren(...rows);
    }
    const fileCount = entries.filter(e => e.kind === 'file').length;
    const dirCount = entries.filter(e => e.kind === 'dir').length;
    treeFoot.textContent = `${fileCount} files · ${dirCount} folders · drop files to upload`;
  };

  let fileRevision, opening = 0, savingFile = false;
  const saveCurrent = async () => {
    if (savingFile || !selectedPath || !editor || !fileRevision || !canWrite()) return;
    savingFile = true;
    const active = editor;
    saveBtn.disabled = true;
    fileSubEl.textContent = 'Saving…';
    try {
      const text = editor.getValue();
      const done = await os.file(selectedPath).writeText(text, { ...fileRevision, mediaType: mediaTypeFor(selectedPath) });
      if (editor !== active) return;
      fileRevision = {expectedVersion:done.version};
      dirty = text !== editor.getValue();
      if (dirty) { fileSubEl.textContent = 'Newer edits unsaved'; return; }
      fileSubEl.textContent = `✓ Saved · ${formatBytes(text.length)}`;
      await refreshTree({ keepSelection: true });
    } catch (err) {
      if (editor === active) fileSubEl.textContent = 'Save failed. Copy your draft before reloading. ' + err.message;
    } finally {
      savingFile = false;
      syncWriteButtons();
    }
  };

  const openFile = async path => {
    const seq = ++opening;
    const before = editor?.getValue();
    let stat, snap;
    try {
      const file = os.file(path);
      stat = await file.stat();
      if (!isBinaryPath(path) && !isImagePath(path) || (/\.svg$/iu.test(path) && svgSourceMode))
        snap = await file.readSnapshot();
    } catch (e) {
      if (seq === opening) fileSubEl.textContent = 'Open failed. ' + e.message;
      return;
    }
    if (disposed || seq !== opening || before !== editor?.getValue()) return;
    fileRevision = snap;
    selectedPath = path;
    currentDir = parentDirOf(path);
    dirty = false;
    pendingDelete = false;
    delBtn.textContent = 'Delete';
    renderCrumbs();
    renderTree();
    disposeEditor();


    filePathEl.textContent = path;
    const isSvg = /\.svg$/iu.test(path);
    const isImg = isImagePath(path);
    const isBin = isBinaryPath(path) && !isSvg;

    svgToggleBtn.hidden = !isSvg;
    svgToggleBtn.textContent = svgSourceMode ? 'Preview' : 'Source';
    mdBtn.hidden = !onOpenMarkdown || isBin;
    kiloBtn.hidden = !onOpenInKilo || isBin;
    delBtn.hidden = false;

    if (isImg && (!isSvg || !svgSourceMode)) {
      saveBtn.hidden = true;
      fileSubEl.textContent = `${formatBytes(stat?.size ?? 0)} · ${stat?.mediaType || 'image'}`;
      viewerBody.replaceChildren();
      const mediaBox = document.createElement('div');
      mediaBox.className = 'fe-media';
      const url = await os.blobUrl(path).catch(() => null);
      if (disposed || seq !== opening) return;
      if (url) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = path;
        mediaBox.appendChild(img);
      } else {
        mediaBox.textContent = 'Unable to load image preview.';
      }
      viewerBody.replaceChildren(mediaBox);
      syncWriteButtons();
      return;
    }

    if (isBin) {
      saveBtn.hidden = true;
      fileSubEl.textContent = `${formatBytes(stat?.size ?? 0)} · binary`;
      const binBox = document.createElement('div');
      binBox.className = 'fe-binary';
      const msg = document.createElement('p');
      msg.textContent = `Binary CAS file (${formatBytes(stat?.size ?? 0)})`;
      const dl = document.createElement('a');
      dl.className = 'fe-download';
      dl.textContent = `Download ${path.split('/').pop()}`;
      dl.download = path.split('/').pop() || 'file';
      const url = await os.blobUrl(path).catch(() => null);
      if (disposed || seq !== opening) return;
      if (url) dl.href = url;
      binBox.append(msg, dl);
      viewerBody.replaceChildren(binBox);
      syncWriteButtons();
      return;
    }

    const text = snap.text;
    if (disposed || selectedPath !== path) return;
    saveBtn.hidden = false;
    fileSubEl.textContent = `${formatBytes(text?.length ?? 0)} · ${mediaTypeFor(path)}`;
    const edHost = document.createElement('div');
    edHost.className = 'fe-editor-host';
    viewerBody.replaceChildren(edHost);
    editor = createCodeEditor(edHost, {
      value: text ?? '',
      language: path,
      readOnly: !canWrite(),
      onChange: () => {
        if (!dirty) {
          dirty = true;
          fileSubEl.textContent = 'Unsaved edits (⌘S to save)';
          syncWriteButtons();
        }
      },
      onSave: () => void saveCurrent(),
    });
    syncWriteButtons();
  };

  const refreshTree = async ({ keepSelection = true } = {}) => {
    const sequence = ++refreshSequence;
    refreshBtn.disabled = true;
    try {
      const read = session ? await readWorkspaceTree(session, os.vfsTopic) : { entries: await os.tree('/').walk(5) };
      if (disposed || sequence !== refreshSequence) return;
      if (read.observed) {
        treeComparison = workspaceComparison(observedTree, read.observed, treeComparison);
        observedTree = read.observed;
        overview.render(treeComparison, 'File tree captured. Refresh to compare.');
      }
      entries = read.entries;
      renderCrumbs();
      renderTree();
      if (!dirty && (!keepSelection || !selectedPath || !entries.some(e => e.path === selectedPath))) {
        const preferred = ['/shared/app/page.tsx', '/shared/notes.txt', '/shared/assets/logo.svg']
          .find(p => entries.some(e => e.path === p))
          ?? entries.find(e => e.kind === 'file')?.path;
        if (preferred) await openFile(preferred);
        else {
          selectedPath = null;
          disposeEditor();
          filePathEl.textContent = 'No file selected';
          fileSubEl.textContent = '';
          viewerBody.replaceChildren();
        }
      }
    } catch (error) {
      if (!disposed && sequence === refreshSequence) overview.render(null, `File tree refresh failed. ${error.message}`);
    } finally {
      if (!disposed && sequence === refreshSequence) {
        refreshBtn.disabled = false;
        syncWriteButtons();
      }
    }
  };

  const openCreateBar = mode => {
    createMode = mode;
    createBar.hidden = false;
    createLabel.textContent = mode === 'folder' ? `New folder in ${currentDir}:` : `New file in ${currentDir}:`;
    createInput.value = mode === 'folder' ? '' : 'untitled.md';
    createInput.placeholder = mode === 'folder' ? 'folder-name' : 'notes.md';
    createInput.focus();
    createInput.select();
  };

  const closeCreateBar = () => {
    createMode = null;
    createBar.hidden = true;
    createInput.value = '';
  };

  createBar.onsubmit = async ev => {
    ev.preventDefault();
    const raw = createInput.value.trim().replace(/^\/+/u, '');
    if (!raw || !canWrite()) return;
    const base = currentDir === '/' ? '' : currentDir;
    const target = `${base}/${raw}`.replace(/\/+/gu, '/');
    createSubmit.disabled = true;
    try {
      if (createMode === 'folder') {
        await os.tree(target).mkdir();
        expanded.add(currentDir);
        expanded.add(target);
        currentDir = target;
        closeCreateBar();
        await refreshTree({ keepSelection: true });
      } else {
        await os.file(target).writeText('', { expectedVersion:0, mediaType: mediaTypeFor(target) });
        expanded.add(currentDir);
        closeCreateBar();
        await refreshTree({ keepSelection: false });
        await openFile(target);
      }
    } catch (err) {
      fileSubEl.textContent = `Create failed: ${err?.message ?? err}`;
    } finally {
      createSubmit.disabled = false;
    }
  };
  createCancel.onclick = closeCreateBar;
  newFileBtn.onclick = () => openCreateBar('file');
  newDirBtn.onclick = () => openCreateBar('folder');
  refreshBtn.onclick = () => void refreshTree({ keepSelection: true });
  saveBtn.onclick = () => void saveCurrent();
  svgToggleBtn.onclick = () => {
    svgSourceMode = !svgSourceMode;
    if (selectedPath) void openFile(selectedPath);
  };
  if (onOpenMarkdown) mdBtn.onclick = () => { if (selectedPath) void onOpenMarkdown(selectedPath); };
  if (onOpenInKilo) kiloBtn.onclick = () => { if (selectedPath) void onOpenInKilo(selectedPath); };
  delBtn.onclick = async () => {
    if (!selectedPath || !canWrite()) return;
    if (!pendingDelete) {
      pendingDelete = true;
      delBtn.textContent = 'Confirm Delete';
      fileSubEl.textContent = `Click "Confirm Delete" again to remove ${selectedPath}`;
      return;
    }
    delBtn.disabled = true;
    try {
      await os.file(selectedPath).remove();
      selectedPath = null;
      pendingDelete = false;
      delBtn.textContent = 'Delete';
      await refreshTree({ keepSelection: false });
    } catch (err) {
      fileSubEl.textContent = `Delete failed: ${err?.message ?? err}`;
    } finally {
      syncWriteButtons();
    }
  };

  const uploadFiles = async files => {
    if (!files?.length || !canWrite()) return;
    const base = currentDir === '/' ? '' : currentDir;
    fileSubEl.textContent = `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`;
    let lastPath = null;
    for (const f of files) {
      const safeName = String(f.name || 'upload.bin').replace(/[^A-Za-z0-9._-]/gu, '_');
      const dest = `${base}/${safeName}`.replace(/\/+/gu, '/');
      await os.importFile(f, dest);
      lastPath = dest;
    }
    expanded.add(currentDir);
    await refreshTree({ keepSelection: true });
    if (lastPath) await openFile(lastPath);
  };

  uploadBtn.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = '';
    void uploadFiles(files);
  };
  root.addEventListener('dragover', ev => {
    if (ev.dataTransfer?.types?.includes('Files') && canWrite()) {
      ev.preventDefault();
      root.classList.add('fe-drop-active');
    }
  });
  root.addEventListener('dragleave', () => root.classList.remove('fe-drop-active'));
  root.addEventListener('drop', ev => {
    root.classList.remove('fe-drop-active');
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length && canWrite()) {
      ev.preventDefault();
      void uploadFiles(files);
    }
  });
  filterInput.addEventListener('input', renderTree);

  syncWriteButtons();
  void refreshTree({ keepSelection: false });
  return {
    refresh: () => refreshTree({ keepSelection: true }),
    openPath: openFile,
    update: syncWriteButtons,
    destroy() {
      disposed = true;
      disposeEditor();
    },
  };
}
