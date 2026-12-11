// SPDX-License-Identifier: MIT
/**
 * High-utility `chronolog-view/v1` workspace apps built on `@tendriller/core/os-bridge`
 * and `@tendriller/kit/helpers/view-renderer`:
 * - SQLite Studio (interactive `/pkg/sqlite3` explorer over `/shared/*.db`)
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

/** Interactive SQLite Studio backed by `/pkg/sqlite3` on `os/<name>`. */
export function createSqliteStudio(container, { os } = {}) {
  const dbPath = '/mnt/shared/workspace.db';
  const root = document.createElement('div');
  root.className = 'studio-wrap';

  const controls = document.createElement('div');
  controls.className = 'studio-pane';
  controls.style.paddingBottom = '0';

  const bar = document.createElement('div');
  bar.className = 'pane-row';
  const seedBtn = document.createElement('button');
  seedBtn.type = 'button';
  seedBtn.className = 'primary';
  seedBtn.dataset.sqliteAction = 'seed';
  seedBtn.textContent = 'Init Sample DB';
  const tablesBtn = document.createElement('button');
  tablesBtn.type = 'button';
  tablesBtn.textContent = 'Tables';
  const tasksBtn = document.createElement('button');
  tasksBtn.type = 'button';
  tasksBtn.textContent = 'SELECT * FROM tasks';
  const addRowBtn = document.createElement('button');
  addRowBtn.type = 'button';
  addRowBtn.dataset.sqliteAction = 'insert';
  addRowBtn.textContent = '+ Insert Task';
  bar.append(seedBtn, tablesBtn, tasksBtn, addRowBtn);

  const queryRow = document.createElement('div');
  queryRow.className = 'pane-row';
  const sqlInput = document.createElement('input');
  sqlInput.type = 'text';
  sqlInput.style.flex = '1';
  sqlInput.style.fontFamily = 'ui-monospace,SFMono-Regular,Menlo,monospace';
  sqlInput.value = 'SELECT id, title, owner, status FROM tasks ORDER BY id;';
  sqlInput.placeholder = 'SQL query against /mnt/shared/workspace.db…';
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'primary';
  runBtn.dataset.sqliteAction = 'run';
  runBtn.textContent = 'Run SQL';
  queryRow.append(sqlInput, runBtn);
  controls.append(bar, queryRow);

  const viewHost = document.createElement('div');
  viewHost.className = 'studio-pane';
  const view = createChronologView(viewHost);

  root.append(controls, viewHost);
  container.replaceChildren(root);

  const runSql = async (sql, { forceCommit = false } = {}) => {
    const trimmed = String(sql || '').trim();
    if (!trimmed) return;
    runBtn.disabled = true;
    try {
      const t0 = performance.now();
      const res = await os.execBin('/pkg/sqlite3', ['-json', dbPath, trimmed], {
        mode: forceCommit ? 'commit' : 'auto',
      });
      const elapsedMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        view.update(cardDoc('SQLite Studio · Error', trimmed, [
          { type: 'badge', text: `exit ${res.exitCode}`, tone: 'error' },
          { type: 'code', language: 'text', text: res.stderr || res.stdout || res.reason || 'SQL error' },
        ]));
        return;
      }
      let rows = [];
      const raw = (res.stdout || '').trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) rows = parsed;
        } catch { /* non-JSON DDL/DML response */ }
      }
      const columns = rows.length ? Object.keys(rows[0]).map(k => ({ key: k, label: k })) : [];
      view.update(cardDoc('SQLite Studio · /shared/workspace.db', trimmed, [
        {
          type: 'metrics',
          items: [
            { label: 'Rows', value: String(rows.length) },
            { label: 'Mode', value: res.ephemeral ? 'ephemeral (0 facts)' : 'committed' },
            { label: 'Latency', value: `${elapsedMs} ms` },
          ],
        },
        rows.length
          ? { type: 'table', columns, rows }
          : { type: 'text', text: raw || 'Statement executed cleanly (0 rows returned).' },
      ]));
    } finally {
      runBtn.disabled = false;
    }
  };

  const initSampleDb = async () => {
    const ddl = [
      'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL);',
      "INSERT INTO tasks (title, owner, status) SELECT 'Compile page with Oxc Wasm', 'agent', 'done' WHERE NOT EXISTS (SELECT 1 FROM tasks);",
      "INSERT INTO tasks (title, owner, status) SELECT 'Review live branch preview', 'human', 'in_progress' WHERE (SELECT COUNT(*) FROM tasks) < 2;",
      "INSERT INTO tasks (title, owner, status) SELECT 'Publish @chronolog/wasm-os@0.3.0', 'ci', 'ready' WHERE (SELECT COUNT(*) FROM tasks) < 3;",
    ].join(' ');
    await runSql(ddl, { forceCommit: true });
    await runSql('SELECT id, title, owner, status FROM tasks ORDER BY id;');
  };

  seedBtn.onclick = () => void initSampleDb();
  tablesBtn.onclick = () => {
    sqlInput.value = "SELECT name, type FROM sqlite_master WHERE type IN ('table','index') ORDER BY name;";
    void runSql(sqlInput.value);
  };
  tasksBtn.onclick = () => {
    sqlInput.value = 'SELECT id, title, owner, status FROM tasks ORDER BY id;';
    void runSql(sqlInput.value);
  };
  addRowBtn.onclick = async () => {
    const id = Math.floor(Math.random() * 900 + 100);
    await runSql(`INSERT INTO tasks (title, owner, status) VALUES ('SQLite task #${id}', 'workspace', 'open');`, { forceCommit: true });
    await runSql('SELECT id, title, owner, status FROM tasks ORDER BY id;');
  };
  runBtn.onclick = () => void runSql(sqlInput.value);
  sqlInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') void runSql(sqlInput.value); });

  view.update(cardDoc(
    'SQLite Studio (/pkg/sqlite3)',
    'Read queries run ephemerally (0 log facts); DDL/INSERT commit atomically.',
    [{ type: 'text', text: 'Click "Init Sample DB" to create /shared/workspace.db or run any SQL query above.' }],
  ));
  return { refresh: () => void runSql(sqlInput.value), destroy() { view.destroy(); } };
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
      const [statusRes, logRes, diffRes] = await Promise.all([
        os.run('git status', { cwd: repoDir, mode: 'ephemeral' }),
        os.run('git log', { cwd: repoDir, mode: 'ephemeral' }),
        os.run('git diff', { cwd: repoDir, mode: 'ephemeral' }),
      ]);
      const hasRepo = statusRes.ok && !/not a git repository/i.test(statusRes.stderr + statusRes.stdout);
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
      const logLines = (logRes.stdout || '').trim().split('\n').filter(Boolean);
      const commits = logLines.slice(0, 20).map((line, i) => {
        const m = /^([0-9a-f]{7,40})\s+(.*)$/u.exec(line.trim());
        return m ? { idx: String(i + 1), sha: m[1].slice(0, 10), message: m[2] } : { idx: String(i + 1), sha: 'commit', message: line.trim() };
      });
      const diffText = (diffRes.stdout || '').trim();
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
          { type: 'code', language: 'text', text: (statusRes.stdout || 'clean').trim() },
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
      await os.run('git init; git add .', { cwd: repoDir, mode: 'commit' });
      await os.execBin('git', ['commit', '-m', msg], { cwd: repoDir, mode: 'commit' });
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
