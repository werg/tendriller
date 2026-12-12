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
import { installNpmPackage, installPypiPackage } from '@tendriller/kit/helpers/pkg-registry';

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

  const saveFile = async () => {
    saveBtn.disabled = true;
    try {
      currentPath = pathInput.value.trim() || currentPath;
      await os.file(currentPath).writeText(editor.getValue(), {
        mediaType: currentPath.endsWith('.md') ? 'text/markdown' : 'text/plain',
      });
      statusEl.textContent = `✓ Saved ${currentPath} to shared VFS`;
    } finally {
      saveBtn.disabled = false;
    }
  };

  const editor = createCodeEditor(editorHost, {
    value: '',
    language: currentPath,
    onChange: renderPreview,
    onSave: () => void saveFile(),
  });

  const loadFile = async path => {
    currentPath = path || '/shared/notes.txt';
    pathInput.value = currentPath;
    const text = await os.file(currentPath).readText();
    editor.setLanguage(currentPath);
    editor.setValue(text ?? '');
    statusEl.textContent = text === null ? `New file: ${currentPath}` : `Loaded ${currentPath} (${text.length} bytes)`;
    renderPreview();
  };

  loadBtn.onclick = () => void loadFile(pathInput.value.trim());
  pathInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') void loadFile(pathInput.value.trim()); });
  saveBtn.onclick = () => void saveFile();
  if (onOpenInTuiEdit) tuiBtn.onclick = () => void onOpenInTuiEdit(currentPath);

  void loadFile(initialPath);
  return { openPath: loadFile, destroy() { editor.destroy(); preview.destroy(); } };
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

/** Interactive VFS File Explorer with collapsible tree, drag-and-drop upload, CAS media preview, and CodeMirror 6 editing. */
export function createFileExplorer(container, {
  os,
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
  left.append(filterInput, treeEl, treeFoot);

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

  const saveCurrent = async () => {
    if (!selectedPath || !editor || !canWrite()) return;
    saveBtn.disabled = true;
    fileSubEl.textContent = 'Saving…';
    try {
      const text = editor.getValue();
      await os.file(selectedPath).writeText(text, { mediaType: mediaTypeFor(selectedPath) });
      dirty = false;
      fileSubEl.textContent = `✓ Saved · ${formatBytes(text.length)}`;
      await refreshTree({ keepSelection: true });
    } catch (err) {
      fileSubEl.textContent = `Save failed: ${err?.message ?? err}`;
    } finally {
      syncWriteButtons();
    }
  };

  const openFile = async path => {
    selectedPath = path;
    currentDir = parentDirOf(path);
    dirty = false;
    pendingDelete = false;
    delBtn.textContent = 'Delete';
    renderCrumbs();
    renderTree();
    disposeEditor();

    const stat = await os.file(path).stat().catch(() => null);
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
      if (url) dl.href = url;
      binBox.append(msg, dl);
      viewerBody.replaceChildren(binBox);
      syncWriteButtons();
      return;
    }

    const text = await os.file(path).readText().catch(() => null);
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
    refreshBtn.disabled = true;
    try {
      const walked = await os.tree('/').walk(5).catch(() => []);
      if (disposed) return;
      entries = walked;
      renderCrumbs();
      renderTree();
      if (!keepSelection || !selectedPath || !entries.some(e => e.path === selectedPath)) {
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
    } finally {
      if (!disposed) {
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
        await os.file(target).writeText('', { mediaType: mediaTypeFor(target) });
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

const TOOL_METADATA = Object.freeze({
  js: { desc: 'QuickJS-NG ES2023 JavaScript runtime', sample: 'js -e "console.log({ os: \'chronolog\', answer: 6 * 7 })"' },
  py: { desc: 'Python Wasm interpreter', sample: 'py -c "print([x * x for x in range(6)])"' },
  sqlite3: { desc: 'SQLite 3 CLI over /mnt VFS', sample: 'sqlite3 --version' },
  jq: { desc: 'jaq JSON query & transform processor', sample: 'jq . /mnt/shared/app/tendril.json' },
  rg: { desc: 'ripgrep fast recursive code search', sample: 'rg -n Oxc /mnt/shared' },
  fd: { desc: 'fd fast recursive file finder', sample: 'fd . /mnt/shared' },
  'tendril-build': { desc: 'Oxc TypeScript/JSX bundler', sample: 'ls -la /pkg/tendril-build' },
  'tree-sitter': { desc: 'tree-sitter incremental AST parser', sample: 'tree-sitter --version' },
  'wasm-tools': { desc: 'WebAssembly binary inspector & WAT tool', sample: 'wasm-tools --version' },
});

/** Nix-style Content-Addressed Package & Sandbox Environment Explorer. */
export function createPackageManager(container, {
  os,
  getSnapshot = () => ({}),
  canWrite = () => false,
  onRunCommand = null,
  onLaunchApp = null,
} = {}) {
  const root = document.createElement('div');
  root.className = 'pkg-wrap';

  const hero = document.createElement('div');
  hero.className = 'pkg-hero';
  hero.innerHTML = [
    '<div class="pkg-hero-head">',
    '  <span class="pkg-badge">NIX-STYLE CAS STORE</span>',
    '  <strong>Reproducible, content-addressed dev environment</strong>',
    '</div>',
    '<p>Every CLI tool under <code>/pkg/*</code> and every resumable POSIX app is pinned by its immutable <code>cas:sha256-...</code> hash in one declarative manifest — zero <code>apt-get</code> drift, instant 1-fact hot install, identical across every agent and browser tab.</p>',
  ].join('');

  const body = document.createElement('div');
  body.className = 'pkg-body';

  // Live npm & PyPI Package Installer (fetches over CORS -> commits to CAS VFS!)
  const installSec = document.createElement('section');
  installSec.className = 'pkg-section';
  const installHead = document.createElement('div');
  installHead.className = 'pkg-sec-head';
  const installTitle = document.createElement('h4');
  installTitle.textContent = 'Install npm & PyPI Packages (into Shared CAS VFS)';
  const installCount = document.createElement('span');
  installCount.className = 'pkg-count';
  installCount.textContent = 'zero-install for peers · works in shell & agents';
  installHead.append(installTitle, installCount);

  const installBar = document.createElement('div');
  installBar.className = 'pkg-install-bar';
  const installRow = document.createElement('div');
  installRow.className = 'pkg-install-row';
  const ecoSelect = document.createElement('select');
  ecoSelect.dataset.pkgEco = '1';
  ecoSelect.innerHTML = '<option value="npm">npm (JS / ESM)</option><option value="pip">pip (Python wheel)</option>';
  const specInput = document.createElement('input');
  specInput.type = 'text';
  specInput.placeholder = 'e.g. marked, ms, zod, or tabulate';
  specInput.dataset.pkgSpec = '1';
  const installBtn = document.createElement('button');
  installBtn.type = 'button';
  installBtn.className = 'primary';
  installBtn.dataset.pkgInstall = '1';
  installBtn.textContent = 'Install';
  installRow.append(ecoSelect, specInput, installBtn);

  const chipsRow = document.createElement('div');
  chipsRow.className = 'pkg-chips';
  const chipsLabel = document.createElement('span');
  chipsLabel.textContent = 'Quick try:';
  chipsRow.append(chipsLabel);
  const quickSpecs = [
    { eco: 'npm', spec: 'marked', sample: `node -e "import { marked } from 'marked'; console.log(marked('# Hello from Chronolog!'))"` },
    { eco: 'npm', spec: 'ms', sample: `node -e "import ms from 'ms'; console.log('2 days =', ms('2 days'), 'ms')"` },
    { eco: 'pip', spec: 'tabulate', sample: `py -c "from tabulate import tabulate; print(tabulate([['Chronolog','Wasm'],['P2P','CAS']], headers=['Layer','Engine']))"` },
    { eco: 'pip', spec: 'jinja2', sample: `py -c "import jinja2; print(jinja2.Template('Hello {{ who }}!').render(who='Chronolog'))"` },
  ];
  const sampleByPkg = new Map(quickSpecs.map(q => [`${q.eco}:${q.spec}`, q.sample]));
  const installStatus = document.createElement('div');
  installStatus.className = 'pkg-status';
  installStatus.textContent = 'Or run `npm install <pkg>` / `pip install <pkg>` directly in any Shell.';

  const installedGrid = document.createElement('div');
  installedGrid.className = 'pkg-grid';

  let installing = false;
  const refreshInstalled = async () => {
    const cards = [];
    try {
      const pkgJsonText = await os.file('/shared/package.json').readText().catch(() => null);
      if (pkgJsonText) {
        const parsed = JSON.parse(pkgJsonText);
        for (const [name, ver] of Object.entries(parsed.dependencies ?? {})) {
          const sample = sampleByPkg.get(`npm:${name}`) ?? `node -e "import * as m from '${name}'; console.log(Object.keys(m))"`;
          cards.push({ eco: 'npm', name, version: String(ver), sample });
        }
      }
    } catch {}
    try {
      const reqText = await os.file('/shared/requirements.lock').readText().catch(() => null);
      if (reqText) {
        for (const line of reqText.split('\n')) {
          const clean = line.split('#')[0].trim();
          const m = /^([A-Za-z0-9._-]+)==([^\s]+)$/u.exec(clean);
          if (!m) continue;
          const [, name, ver] = m;
          const modName = name.toLowerCase().replace(/-/gu, '_');
          const sample = sampleByPkg.get(`pip:${name.toLowerCase()}`) ?? `py -c "import ${modName}; print(${modName})"`;
          cards.push({ eco: 'pip', name, version: ver, sample });
        }
      }
    } catch {}
    if (cards.length === 0) {
      installedGrid.replaceChildren();
      return;
    }
    installedGrid.replaceChildren(...cards.map(item => {
      const card = document.createElement('div');
      card.className = 'pkg-card';
      const top = document.createElement('div');
      top.className = 'pkg-card-top';
      const title = document.createElement('strong');
      title.textContent = `${item.eco}:${item.name}`;
      const badge = document.createElement('code');
      badge.textContent = item.version;
      top.append(title, badge);
      const desc = document.createElement('p');
      desc.textContent = item.eco === 'npm'
        ? 'Committed in /shared/node_modules + .chronolog/js-modules.json'
        : 'Committed in /shared/.venv/site-packages + requirements.lock';
      card.append(top, desc);
      if (onRunCommand) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Test in Shell';
        btn.onclick = () => void onRunCommand(item.sample);
        card.appendChild(btn);
      }
      return card;
    }));
  };

  const runInstall = async (eco, spec) => {
    if (installing || !canWrite()) return;
    const cleanSpec = String(spec ?? '').trim();
    if (!cleanSpec) return;
    installing = true;
    installBtn.disabled = true;
    installStatus.dataset.tone = '';
    installStatus.textContent = `Installing ${eco}:${cleanSpec}…`;
    try {
      const result = eco === 'pip'
        ? await installPypiPackage(os, cleanSpec, { onProgress: m => { installStatus.textContent = m; } })
        : await installNpmPackage(os, cleanSpec, { onProgress: m => { installStatus.textContent = m; } });
      installStatus.dataset.tone = 'ok';
      installStatus.textContent = `✓ Installed ${result.name}@${result.version} (${result.fileCount} files, ${(result.totalBytes / 1024).toFixed(1)} KiB) into shared CAS VFS!`;
      specInput.value = '';
      await refreshInstalled();
    } catch (err) {
      installStatus.dataset.tone = 'err';
      installStatus.textContent = `Install failed: ${err?.message ?? err}`;
    } finally {
      installing = false;
      installBtn.disabled = !canWrite();
    }
  };

  for (const q of quickSpecs) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.textContent = `+ ${q.eco} ${q.spec}`;
    chip.onclick = () => {
      ecoSelect.value = q.eco;
      specInput.value = q.spec;
      void runInstall(q.eco, q.spec);
    };
    chipsRow.append(chip);
  }
  installBtn.onclick = () => void runInstall(ecoSelect.value, specInput.value);
  specInput.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); void runInstall(ecoSelect.value, specInput.value); }
  };

  installBar.append(installRow, chipsRow, installStatus);
  installSec.append(installHead, installBar, installedGrid);

  const toolsSec = document.createElement('section');
  toolsSec.className = 'pkg-section';
  const toolsHead = document.createElement('div');
  toolsHead.className = 'pkg-sec-head';
  const toolsTitle = document.createElement('h4');
  toolsTitle.textContent = 'Installed /pkg/* CLI Tools';
  const toolsCount = document.createElement('span');
  toolsCount.className = 'pkg-count';
  toolsHead.append(toolsTitle, toolsCount);
  const toolsGrid = document.createElement('div');
  toolsGrid.className = 'pkg-grid';
  toolsSec.append(toolsHead, toolsGrid);

  const appsSec = document.createElement('section');
  appsSec.className = 'pkg-section';
  const appsHead = document.createElement('div');
  appsHead.className = 'pkg-sec-head';
  const appsTitle = document.createElement('h4');
  appsTitle.textContent = 'Resumable POSIX Apps (Asyncify Continuations)';
  const appsCount = document.createElement('span');
  appsCount.className = 'pkg-count';
  appsHead.append(appsTitle, appsCount);
  const appsGrid = document.createElement('div');
  appsGrid.className = 'pkg-grid';
  appsSec.append(appsHead, appsGrid);

  const lockSec = document.createElement('section');
  lockSec.className = 'pkg-section';
  const lockHead = document.createElement('div');
  lockHead.className = 'pkg-sec-head';
  const lockTitle = document.createElement('h4');
  lockTitle.textContent = 'Declarative Environment Lockfile (chronolog-env/v1)';
  const lockBtns = document.createElement('div');
  lockBtns.className = 'pkg-lock-btns';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.textContent = 'Copy JSON';
  const saveLockBtn = document.createElement('button');
  saveLockBtn.type = 'button';
  saveLockBtn.className = 'primary';
  saveLockBtn.textContent = 'Export to /shared/chronolog-env.json';
  const lockStatus = document.createElement('span');
  lockStatus.className = 'pkg-count';
  lockBtns.append(copyBtn, saveLockBtn, lockStatus);
  lockHead.append(lockTitle, lockBtns);
  const lockPre = document.createElement('pre');
  lockPre.className = 'pkg-lock';
  lockSec.append(lockHead, lockPre);

  body.append(installSec, toolsSec, appsSec, lockSec);
  root.append(hero, body);
  container.replaceChildren(root);

  let latestManifestJson = '{}';

  const shortRef = ref => {
    const s = String(ref ?? '');
    const m = /^cas:sha256-([a-f0-9]+)/u.exec(s);
    return m ? `sha256:${m[1].slice(0, 12)}…` : (s.slice(0, 22) || 'pinned');
  };

  const render = () => {
    const snap = getSnapshot() ?? {};
    const osEnv = snap.os ?? {};
    const rawPkgs = osEnv.packages && typeof osEnv.packages === 'object' ? osEnv.packages : {};
    const pkgNames = Object.keys(rawPkgs).sort();
    toolsCount.textContent = `${pkgNames.length} packages · + 35 POSIX coreutils & CAS git`;

    toolsGrid.replaceChildren(...pkgNames.map(name => {
      const entry = rawPkgs[name];
      const ref = typeof entry === 'string' ? entry : (entry?.ref ?? entry?.descriptorRef ?? entry?.hash ?? '');
      const meta = TOOL_METADATA[name] ?? { desc: 'Content-addressed wasm32-wasip1 binary', sample: `${name} --help` };
      const card = document.createElement('div');
      card.className = 'pkg-card';
      const top = document.createElement('div');
      top.className = 'pkg-card-top';
      const title = document.createElement('strong');
      title.textContent = `/pkg/${name}`;
      const hash = document.createElement('code');
      hash.textContent = shortRef(ref);
      hash.title = String(ref);
      top.append(title, hash);
      const desc = document.createElement('p');
      desc.textContent = meta.desc;
      card.append(top, desc);
      if (onRunCommand) {
        const tryBtn = document.createElement('button');
        tryBtn.type = 'button';
        tryBtn.textContent = `Run: ${meta.sample.slice(0, 32)}${meta.sample.length > 32 ? '…' : ''}`;
        tryBtn.onclick = () => void onRunCommand(meta.sample);
        card.appendChild(tryBtn);
      }
      return card;
    }));

    const apps = Object.values(snap.wm?.apps ?? {}).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    appsCount.textContent = `${apps.length} apps`;
    appsGrid.replaceChildren(...apps.map(app => {
      const card = document.createElement('div');
      card.className = 'pkg-card';
      const top = document.createElement('div');
      top.className = 'pkg-card-top';
      const title = document.createElement('strong');
      title.textContent = app.name;
      const hash = document.createElement('code');
      hash.textContent = shortRef(app.descriptorRef);
      hash.title = String(app.descriptorRef ?? '');
      top.append(title, hash);
      const desc = document.createElement('p');
      desc.textContent = `${app.kind} · resumable 4 KiB paged continuation`;
      card.append(top, desc);
      if (onLaunchApp) {
        const launchBtn = document.createElement('button');
        launchBtn.type = 'button';
        launchBtn.textContent = `Launch ${app.name}`;
        launchBtn.onclick = () => void onLaunchApp(app.name, app.kind);
        card.appendChild(launchBtn);
      }
      return card;
    }));

    const manifest = {
      format: 'chronolog-env/v1',
      runtime: 'wasm32-wasip1 (native) + rv64/arm64 (emulated)',
      packages: Object.fromEntries(pkgNames.map(n => [n, rawPkgs[n]])),
      apps: Object.fromEntries(apps.map(a => [a.name, { kind: a.kind, descriptorRef: a.descriptorRef }])),
    };
    latestManifestJson = JSON.stringify(manifest, null, 2);
    lockPre.textContent = latestManifestJson;
    saveLockBtn.disabled = !canWrite();
    installBtn.disabled = installing || !canWrite();
    void refreshInstalled();
  };

  copyBtn.onclick = () => {
    void navigator.clipboard?.writeText(latestManifestJson).then(() => {
      lockStatus.textContent = '✓ Copied';
      setTimeout(() => { lockStatus.textContent = ''; }, 2000);
    }).catch(() => {});
  };
  saveLockBtn.onclick = async () => {
    if (!canWrite()) return;
    saveLockBtn.disabled = true;
    try {
      await os.file('/shared/chronolog-env.json').writeText(`${latestManifestJson}\n`, { mediaType: 'application/json' });
      lockStatus.textContent = '✓ Saved /shared/chronolog-env.json';
    } catch (err) {
      lockStatus.textContent = `Error: ${err?.message ?? err}`;
    } finally {
      saveLockBtn.disabled = !canWrite();
    }
  };

  render();
  return { update: render, destroy() {} };
}
