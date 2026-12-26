// SPDX-License-Identifier: MIT
/**
 * The Files app: a VFS explorer over `@tendriller/core/os-bridge` with a
 * CodeMirror editor, uploads, media previews and a read-only change summary.
 */

import { diffSurface, observePaths } from '@tendriller/kit/helpers/interaction';
import { followOutput } from '@chronolog/wasm-os/run-output';
import { resolveDesktopDomain } from './domain-id.mjs';
import { keyLabel } from './desktop-keys.mjs';
import { diffLines, parseFileLocation } from './diff-utils.mjs';

const PRIVATE_SRC_DRAFT_PREFIX = '/shared/.src-draft';

/** @typedef {ReturnType<typeof observePaths>} ObservedPaths */
/** @typedef {{ phase: string, changes: { key: unknown, label: string }[] }} Comparison */
/** The revision a write or removal assumes. @typedef {{ expectedVersion?: number, expectedPageRoot?: string | null, expectedOpId?: string | null }} FileRevision */
/** What a write answers: `local` from this device's private drive. @typedef {{ local?: boolean, version?: number, opId?: string | null, pageRoot?: string | null }} Written */
/** @typedef {{ version?: number, opId?: string | null, pageRoot?: string | null, size?: number, mediaType?: string }} FileStat */
/**
 * @typedef {object} ExplorerFile
 * @property {() => Promise<FileStat | null | undefined>} stat
 * @property {() => Promise<FileRevision & { text?: string | null }>} readSnapshot
 * @property {(text: string, options: FileRevision & { mediaType?: string }) => Promise<Written>} writeText
 * @property {(revision: FileRevision) => Promise<unknown>} remove
 */
/**
 * The part of the OS bridge the explorer uses: the shared drive's, or `privateExplorerOs`.
 * @typedef {object} ExplorerOs
 * @property {string} [vfsTopic]
 * @property {(path: string) => ExplorerFile} file
 * @property {(dir: string) => { mkdir(): Promise<unknown>, walk(depth: number): Promise<TreeEntry[]> }} tree
 * @property {(file: File, path: string) => Promise<unknown>} importFile
 * @property {(path: string) => Promise<string | null>} blobUrl
 */
/** @typedef {Pick<import('./page.mjs').DesktopSession, 'applicationId' | 'query'> & Partial<Pick<import('./page.mjs').DesktopSession, 'readView' | 'submit' | 'content' | 'operations' | 'session'>>} ExplorerSession */
/** @typedef {{ name?: string, path: string, kind?: string, size?: number, hash?: unknown }} TreeEntry */

/** @type {Promise<typeof import('@tendriller/core/source')> | null} */
let sourceRepoModulePromise = null;
const loadSourceRepo = () => (sourceRepoModulePromise ??= import('@tendriller/core/source').catch(error => {
  sourceRepoModulePromise = null;
  throw error;
}));

// Lazy-load CodeMirror 6 (~620 KiB) only when a visitor opens a text file to edit,
// keeping the File Explorer directory tree instant (< 200 ms) on first open.
/** @type {Promise<typeof import('@tendriller/kit/helpers/code-editor')> | null} */
let codeEditorModulePromise = null;
const loadCodeEditor = () => (codeEditorModulePromise ??= import('@tendriller/kit/helpers/code-editor').catch(error => {
  codeEditorModulePromise = null;
  throw error;
}));

/** A read-only comparison. Keep the last meaningful change through duplicate refreshes. */
export function workspaceComparison(/** @type {Parameters<typeof diffSurface>[0] | null | undefined} */ before, /** @type {Parameters<typeof diffSurface>[1]} */ after, /** @type {Comparison | null} */ previous = null) {
  if (!before) return { phase: 'baseline', changes: [] };
  const diff = diffSurface(before, after);
  // Two path surfaces differ by entry
  const changes = /** @type {Extract<typeof diff.changes[number], { key: unknown }>[]} */ (diff.changes);
  const { schema } = diff;
  if (schema) return { phase: 'schema', changes: [] };
  if (!changes.length) return previous ?? { phase: 'baseline', changes: [] };
  return { phase: 'changes', changes: changes.map(({ key, before, after }) => ({
    key, label: !before.present ? 'Added' : !after.present ? 'Removed' : 'Changed',
  })) };
}

function makeSurfaceOverview(/** @type {string} */ kind) {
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
  return { root, render(/** @type {Comparison | null | undefined} */ comparison, /** @type {string} */ message) {
    const changes = comparison?.changes ?? [];
    details.hidden = changes.length === 0;
    if (changes.length) {
      const count = (/** @type {string} */ label) => changes.filter(change => change.label === label).length;
      status.textContent = `${count('Added')} added · ${count('Changed')} changed · ${count('Removed')} removed`;
    } else status.textContent = message;
    root.hidden = !changes.length && !message;
    list.replaceChildren(...changes.slice(0, 20).map(({ label, key }) => {
      const row = document.createElement('li');
      const description = Array.isArray(key) ? JSON.stringify(key) : String(key);
      row.textContent = `${label} ${description.length > 200 ? description.slice(0, 200) + '…' : description}`;
      return row;
    }));
    summary.textContent = changes.length > 20 ? `Show 20 of ${changes.length} changes` : 'Show changes';
  } };
}

function formatBytes(/** @type {unknown} */ n) {
  const num = Number(n ?? 0);
  if (!Number.isFinite(num) || num < 1024) return `${Math.max(0, Math.round(num))} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KiB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
}

function fileBadge(/** @type {unknown} */ name, /** @type {string | undefined} */ kind) {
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

function isImagePath(/** @type {string} */ path) {
  return /\.(png|jpe?g|gif|webp|svg)$/iu.test(path);
}

function isBinaryPath(/** @type {string} */ path) {
  return /\.(png|jpe?g|gif|webp|wasm|pdf|zip|gz|tar|ico|mp3|mp4|woff2?)$/iu.test(path);
}

function mediaTypeFor(/** @type {string} */ path) {
  const ext = String(path).split('.').pop()?.toLowerCase() ?? '';
  /** @type {Record<string, string>} */
  const map = {
    md: 'text/markdown', txt: 'text/plain', tsx: 'text/tsx', ts: 'text/typescript',
    js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
    html: 'text/html', css: 'text/css', svg: 'image/svg+xml', csv: 'text/csv', sql: 'text/sql',
  };
  return map[ext] ?? 'text/plain';
}

/** Read the visible workspace tree at one cut, including content versions for same-size edits. */
export async function readWorkspaceTree(/** @type {Pick<ExplorerSession, 'applicationId' | 'query' | 'readView'>} */ session, topic = 'vfs') {
  /** @typedef {{ entries?: { path: string, kind: string, size?: number, pageRoot?: string | null, ref?: string | null }[], treeRoot?: string | null }} VfsListing */
  /** @type {VfsListing | null | undefined} */
  let tree;
  if (typeof session.query === 'function') {
    // Direct worker query hydrates cold prolly pages into the live engine cache without
    // copying a captured domain snapshot across readView.open / readView.release.
    tree = /** @type {VfsListing} */ (await session.query(topic, { query: 'tree', arguments: {} }));
  } else {
    const view = await /** @type {NonNullable<typeof session.readView>} a session without query has views */ (session.readView)();
    try {
      tree = /** @type {VfsListing} */ (await view.query(topic, { query: 'tree', arguments: {} }));
    } finally { view.release?.(); }
  }
  if (!Array.isArray(tree?.entries) || (tree.entries.length && !tree.treeRoot) ||
    tree.entries.some(entry => typeof entry?.path !== 'string')) throw new Error('File tree unavailable.');
  const records = tree.entries.filter(entry => entry.path.split('/').filter(Boolean).length <= 6);
  const observed = observePaths({ scope: session.applicationId, resource: `${topic}:/`, revision: tree.treeRoot ?? null, entries: records });
  const entries = records.filter(entry => entry.path !== '/').map(entry => ({
    name: entry.path.slice(entry.path.lastIndexOf('/') + 1), path: entry.path, kind: entry.kind,
    size: entry.size ?? 0, hash: entry.pageRoot ?? entry.ref ?? null,
  })).sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1);
  return { entries, observed };
}

// Shared snapshots and replay tapes are split into immutable chunks. Only
// suppress the exact staging convention, leaving other dotfiles accessible.
/** @template {{ kind?: string, path: string }} E @param {E[]} entries */
export function explorerEntries(entries, showChunks = false) {
  const chunk = /^\/shared\/\.gui-(?:sim-|tape-|rec-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[0-9]+$/u;
  return showChunks ? entries : entries.filter(e => e.kind !== 'file' || !chunk.test(e.path));
}

// A receipt names the signed fact. The file names its intent, which
// can have a different ID. Only advance the editor to our own write.
export async function savedFileRevision(/** @type {Pick<ExplorerSession, 'operations'>} */ session, /** @type {Pick<ExplorerFile, 'stat'>} */ file, /** @type {Written} */ done) {
  if (done?.local === true) {
    return { expectedVersion: done.version, expectedOpId: done.opId, expectedPageRoot: done.pageRoot };
  }
  const stat = await file.stat();
  if (!stat || stat.version !== done.version || !stat.opId || !done.opId) return null;
  if (stat.opId !== done.opId) {
    const own = await session.operations?.get(stat.opId);
    if (!own || (await own.inspect()).opId !== done.opId) return null;
  }
  return {expectedVersion:stat.version, expectedOpId:stat.opId, expectedPageRoot:stat.pageRoot};
}

/** The process trees `/proc` lists: every bound one. @param {Partial<Pick<ExplorerSession, 'session'>>} session @returns {string[]} */
export function procMountTopics(session) {
  const bindings = session.session?.authority?.latest().registers.bindings;
  return bindings
    ? [...bindings.keys()].filter(t => t === 'proc-tree' || t === 'procs' || t.startsWith('proc-tree/')).sort()
    : ['proc-tree'];
}

/**
 * The private drive as the explorer uses it. A new file never replaces one that
 * exists: the private drive has no version check of its own.
 * @param {ReturnType<typeof import('@tendriller/kit/helpers/local-sandbox').localVfsAdapter>} drive
 * @returns {ExplorerOs}
 */
export function privateExplorerOs(drive) {
  return {
    vfsTopic: drive.vfsTopic,
    blobUrl: path => drive.blobUrl(path),
    file: path => {
      const file = drive.file(path);
      return {
        stat: () => file.stat(),
        readSnapshot: () => file.readSnapshot(),
        async writeText(text, options) {
          if (options.expectedVersion === 0 && await file.stat()) throw new Error(`${path} already exists.`);
          return file.writeText(text, options);
        },
        remove: () => file.delete(),
      };
    },
    tree: dir => ({ mkdir: () => drive.mkdir(dir), walk: () => drive.tree(dir).walk() }),
    importFile: async (file, path) => drive.file(path).writeBytes(new Uint8Array(await file.arrayBuffer()), { mediaType: file.type }),
  };
}

/**
 * Interactive VFS File Explorer with collapsible tree, drag-and-drop upload, CAS media preview, and CodeMirror 6 editing.
 * @param {HTMLElement} container
 * @param {object} options
 * @param {ExplorerOs} options.os
 * @param {ExplorerSession} [options.session]
 * @param {() => unknown} [options.canWrite]
 * @param {((path: string) => unknown) | null} [options.whereFrom]
 * @param {((path: string) => unknown) | null} [options.copyLink]
 * @param {((path: string) => unknown) | null} [options.onPreview]
 * @param {boolean} [options.privateSrc]
 * @param {import('./page.mjs').DesktopContext['activity'] | null} [options.activity]
 */
export function createFileExplorer(container, {
  os,
  session,
  canWrite = () => true,
  // "Where from?": the command or save that made the selected file (trust-ui.mjs)
  whereFrom = null,
  // "Copy link": a link that opens the selected file (time-travel.mjs, deep-link.mjs)
  copyLink = null,
  // "Live Preview": open web app files right in the Live Preview window
  onPreview = null,
  // Private Mode `/src` live editing writes to a local VFS draft overlay (`/shared/.src-draft/*`)
  privateSrc = false,
  activity = null,
}) {
  const trackFiles = (/** @type {string} */ detail, /** @type {(report: (detail: string, progress?: { fraction: number }) => unknown) => Promise<unknown>} */ fn) => (activity ? activity.track('Files', fn, { detail }) : fn(() => {}));
  const root = document.createElement('div');
  root.className = 'fe-wrap';

  // Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'fe-toolbar';
  const crumbsEl = document.createElement('div');
  crumbsEl.className = 'fe-crumbs';
  const actionsEl = document.createElement('div');
  actionsEl.className = 'fe-actions';

  const makeBtn = (/** @type {string} */ label, /** @type {string} */ title, /** @type {string} */ action, cls = '') => {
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
  // Unified Chronolog Mounts bar: browse /mnt (shared drive), /src (Git source), /db (SQLite tables), /www (served UI), /sys (topics)
  const mountsBar = document.createElement('div');
  mountsBar.className = 'fe-mounts';
  mountsBar.style.cssText = 'display:flex;gap:4px;padding:6px 6px 2px;flex-wrap:wrap';
  const MOUNTS = [
    { id: 'mnt', label: '/mnt', title: 'Shared workspace drive (chronolog/vfs)' },
    { id: 'src', label: '/src', title: 'Writable Git source repository (chronolog/source)' },
    { id: 'db', label: '/db', title: 'Live SQLite database schema, tables & SQL runner (chronolog/sql)' },
    { id: 'www', label: '/www', title: 'Currently served published UI bundle ($publications)' },
    { id: 'proc', label: '/proc', title: 'Live running Chronolog processes (chronolog/proc-tree)' },
    { id: 'sys', label: '/sys', title: 'Live Chronolog topics state (/sys/topics)' },
  ];
  let activeMount = 'mnt';
  let activeSrcTopic = 'source';
  const mountBtns = new Map();
  /** @typedef {() => Promise<string>} Loader */
  /** @type {Map<string, Loader>} */
  let virtualFiles = new Map(); // by path
  /** @type {HTMLFormElement | null} */
  let sqlBar = null;
  const updateMountButtons = () => {
    for (const [id, btn] of mountBtns) {
      const active = id === activeMount;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.fontWeight = active ? '600' : '400';
      btn.style.opacity = active ? '1' : '0.72';
    }
    if (sqlBar) sqlBar.hidden = activeMount !== 'db';
  };
  const switchMount = (/** @type {string} */ mountId, /** @type {{ openTarget?: string | null }} */ { openTarget = null } = {}) => {
    activeMount = mountId;
    selectedPath = null;
    selectedHash = null;
    fileRevision = null;
    dirty = false;
    pendingDelete = false;
    delBtn.textContent = 'Delete';
    disposeEditor();
    filePathEl.textContent = `/${mountId}`;
    fileSubEl.textContent = 'Loading…';
    saveBtn.hidden = true;
    delBtn.hidden = true;
    whereBtn.hidden = true;
    linkBtn.hidden = true;
    previewBtn.hidden = true;
    svgToggleBtn.hidden = true;
    diffBtn.hidden = true;
    revertBtn.hidden = true;
    diffDrawer.hidden = true;
    diffOpen = false;
    viewerBody.replaceChildren();
    currentDir = '/';
    expanded.clear();
    expanded.add('/');
    if (mountId === 'mnt') { expanded.add('/shared'); expanded.add('/shared/app'); }
    updateMountButtons();
    syncWriteButtons();
    return refreshTree({ keepSelection: false }).then(() => {
      if (openTarget) return openFile(openTarget);
    });
  };
  for (const m of MOUNTS) {
    const b = makeBtn(m.label, m.title, `mount-${m.id}`, 'fe-mount-btn');
    b.style.cssText = 'font-size:11px;padding:2px 7px;border-radius:6px';
    b.onclick = () => {
      if (activeMount === m.id) return;
      void switchMount(m.id);
    };
    mountBtns.set(m.id, b);
    mountsBar.appendChild(b);
  }
  updateMountButtons();
  const filterInput = document.createElement('input');
  filterInput.type = 'search';
  filterInput.className = 'fe-filter';
  filterInput.placeholder = 'Filter files…';
  filterInput.setAttribute('aria-label', 'Filter files');
  const treeEl = document.createElement('div');
  treeEl.className = 'fe-tree';
  const treeFoot = document.createElement('div');
  treeFoot.className = 'fe-tree-foot';
  const overview = makeSurfaceOverview('paths');
  const showChunks = document.createElement('button');
  showChunks.type = 'button';
  showChunks.hidden = true;
  showChunks.title = 'Pieces of app saves and replays. Removing them may break shared history.';
  showChunks.onclick = () => {
    showChunks.setAttribute('aria-pressed',String(showChunks.getAttribute('aria-pressed') !== 'true'));
    renderTree();
  };
  left.append(mountsBar, filterInput, treeEl, showChunks, treeFoot, overview.root);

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
  const diffBtn = makeBtn('Diff', 'Show line diff against saved/published content', 'diff');
  const revertBtn = makeBtn('Revert', 'Discard edits and restore saved/published version', 'revert');
  const svgToggleBtn = makeBtn('Source', 'Toggle SVG preview / source', 'svg-toggle');
  const delBtn = makeBtn('Delete', 'Delete this file from VFS', 'delete');
  saveBtn.hidden = true;
  diffBtn.hidden = true;
  revertBtn.hidden = true;
  svgToggleBtn.hidden = true;
  delBtn.hidden = true;
  const whereBtn = makeBtn('Where from?', 'Which command made this file, who ran it, when, and whether your browser checked it', 'where-from');
  whereBtn.hidden = true;
  if (whereFrom) whereBtn.onclick = () => { if (selectedPath) void whereFrom(selectedPath); };
  const linkBtn = makeBtn('Copy link', 'Copy a link that opens this file', 'copy-link');
  linkBtn.hidden = true;
  if (copyLink) linkBtn.onclick = () => { if (selectedPath) void copyLink(selectedPath); };
  const previewBtn = makeBtn('Live Preview', 'Open this app in Live Preview', 'live-preview');
  previewBtn.hidden = true;
  if (onPreview) {
    previewBtn.onclick = () => {
      if (activeMount === 'src') void onPreview('/src');
      else if (selectedPath) void onPreview(selectedPath);
    };
  }
  fileBtns.append(previewBtn, diffBtn, revertBtn, whereBtn, linkBtn, saveBtn, svgToggleBtn, delBtn);
  fileHead.append(fileMeta, fileBtns);

  const diffDrawer = document.createElement('div');
  diffDrawer.className = 'fe-diff-drawer';
  diffDrawer.hidden = true;
  diffDrawer.style.cssText = 'max-height:220px;overflow:auto;border-bottom:1px solid var(--border,rgba(128,128,128,.22));background:var(--os-surface-2,#121c17);font:11.5px/1.4 var(--font-mono,monospace);padding:6px 10px';

  sqlBar = document.createElement('form');
  sqlBar.className = 'fe-sql-bar';
  sqlBar.hidden = true;
  sqlBar.style.cssText = 'display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid var(--border, rgba(128,128,128,.22));align-items:center';
  const sqlInput = document.createElement('input');
  sqlInput.type = 'text';
  sqlInput.placeholder = 'SQL on /db/main.sqlite (SELECT … or CREATE/INSERT …)';
  sqlInput.setAttribute('aria-label', 'SQL statement on /db/main.sqlite');
  sqlInput.style.cssText = 'flex:1;min-width:0;font-family:var(--font-mono,monospace);font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,.3));background:transparent;color:inherit';
  const sqlRunBtn = makeBtn('Run SQL', 'Run query or commit SQL write to /db', 'run-sql', 'primary');
  sqlRunBtn.type = 'submit';
  sqlBar.append(sqlInput, sqlRunBtn);
  const splitSql = (/** @type {string} */ text) => {
    /** @type {string[]} */
    const out = [];
    /** @type {string | null} */
    let quote = null;
    let cur = '', lineComment = false, blockComment = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i], next = text[i + 1] ?? '';
      if (lineComment) { cur += ch; if (ch === '\n') lineComment = false; continue; }
      if (blockComment) { cur += ch; if (ch === '*' && next === '/') { cur += '/'; i++; blockComment = false; } continue; }
      if (quote) { cur += ch; if (ch === quote) { if (next === quote) { cur += next; i++; } else quote = null; } continue; }
      if (ch === '-' && next === '-') { cur += '--'; i++; lineComment = true; continue; }
      if (ch === '/' && next === '*') { cur += '/*'; i++; blockComment = true; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { cur += ch; quote = ch; continue; }
      if (ch === ';') { const t = cur.trim(); if (t) out.push(t); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  sqlBar.onsubmit = async ev => {
    ev.preventDefault();
    const sql = sqlInput.value.trim();
    if (!sql || !session) return;
    sqlRunBtn.disabled = true;
    const stmts = splitSql(sql);
    const isMutating = stmts.length > 1 || /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE|VACUUM|ATTACH|DETACH)\b|\bPRAGMA\s+[A-Za-z_][A-Za-z0-9_]*\s*=/iu.test(sql);
    try {
      let outText = '';
      if (isMutating) {
        if (!canWrite()) throw new Error('Read-only session: cannot execute mutating SQL.');
        if (!session.submit) throw new Error('This drive has no database to write.');
        const input = stmts.length > 1
          ? { statements: stmts.map(s => ({ sql: s, params: [] })) }
          : { sql: stmts[0] ?? sql, params: [] };
        const op = await session.submit({
          domain: resolveDesktopDomain(session),
          attest: true,
          updates: [{ topic: 'db', command: 'exec', input }],
        });
        const done = await op.materialized();
        if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'SQL write rejected');
        outText = `-- Committed to /db (${op.id ?? 'ok'})\n${sql}\n`;
        await refreshTree({ keepSelection: false });
      } else {
        const res = /** @type {SqlAnswer} */ (await session.query('db', { query: 'sql', arguments: { sql: stmts[0] ?? sql, params: [] } }));
        const cols = res?.columns ?? [];
        const rows = res?.rows ?? [];
        outText = JSON.stringify({ columns: cols, rowCount: rows.length, rows: rows.map(r => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? null]))) }, null, 2) + '\n';
      }
      const editorModule = await loadCodeEditor();
      if (disposed) return;
      disposeEditor();
      filePathEl.textContent = isMutating ? '/db/exec-result.sql' : '/db/query-result.json';
      fileSubEl.textContent = isMutating ? '✓ Committed SQL to /db' : 'Live SQL query result';
      saveBtn.hidden = true;
      delBtn.hidden = true;
      whereBtn.hidden = true;
      linkBtn.hidden = true;
      previewBtn.hidden = true;
      svgToggleBtn.hidden = true;
      const edHost = document.createElement('div');
      edHost.className = 'fe-editor-host';
      viewerBody.replaceChildren(edHost);
      editor = editorModule.createCodeEditor(edHost, { value: outText, language: isMutating ? 'result.sql' : 'result.json', readOnly: true, lineWrapping: true, label: `View ${filePathEl.textContent}` });
    } catch (err) {
      const msg = String(/** @type {Error | undefined} */ (err)?.message ?? err);
      fileSubEl.textContent = `SQL error: ${msg}`;
      disposeEditor();
      const box = document.createElement('pre');
      box.setAttribute('role', 'alert');
      box.style.cssText = 'margin:12px;padding:10px 12px;border-radius:8px;border:1px solid rgba(220,38,38,.45);background:rgba(220,38,38,.08);white-space:pre-wrap;font-family:var(--font-mono,monospace);font-size:12px';
      box.textContent = `SQL error: ${msg}`;
      viewerBody.replaceChildren(box);
    } finally {
      sqlRunBtn.disabled = false;
    }
  };

  const viewerBody = document.createElement('div');
  viewerBody.className = 'fe-viewer';
  right.append(fileHead, sqlBar, diffDrawer, viewerBody);

  split.append(left, right);
  root.append(toolbar, createBar, split);
  container.replaceChildren(root);

  /** @typedef {{ columns?: string[], rows?: unknown[][] } | null | undefined} SqlAnswer */
  /** @type {TreeEntry[]} */
  let entries = [];
  /** @type {string | null} */
  let selectedPath = null;
  let currentDir = '/shared';
  const expanded = new Set(['/', '/shared', '/shared/app', '/shared/assets']);
  /** @type {import('@tendriller/kit/helpers/code-editor').CodeEditor | null} */
  let editor = null;
  let dirty = false;
  let diffOpen = false;
  /** @type {string | null} */
  let baselineText = null;
  let hasPrivateDraft = false;
  let svgSourceMode = false;
  /** @type {string | null} */
  let createMode = null; // 'file' | 'folder'
  let pendingDelete = false;
  let disposed = false;
  /** @type {ObservedPaths | undefined} */
  let observedTree;
  /** @type {Comparison | undefined} */
  let treeComparison;
  let refreshSequence = 0;
  /** @type {string | null} */
  let lastVfsOpId = null;
  /** @type {unknown} */
  let selectedHash = null;

  const disposeEditor = () => {
    if (editor) { editor.destroy(); editor = null; }
  };

  const parentDirOf = (/** @type {string | null | undefined} */ path) => {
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

  const isEditableSrc = () => activeMount === 'src' && Boolean(selectedPath) && selectedPath !== '/.meta.json' && (privateSrc || Boolean(session?.content));
  const renderDiffDrawer = () => {
    if (!diffOpen || !editor || baselineText === null) { diffDrawer.hidden = true; return; }
    const { rows, added, removed, truncated } = diffLines(baselineText, editor.getValue());
    diffDrawer.hidden = false;
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;margin-bottom:4px;font-weight:600;color:var(--os-muted,#9bb2a6)';
    head.textContent = rows.length
      ? `+${added} / -${removed} lines${truncated ? ' (large file summary)' : ''}`
      : 'No changes compared to baseline.';
    const pre = document.createElement('div');
    pre.style.cssText = 'white-space:pre-wrap;word-break:break-word';
    for (const row of rows.slice(0, 220)) {
      const line = document.createElement('div');
      const bg = row.type === 'add' ? 'rgba(110,211,159,.14)' : row.type === 'del' ? 'rgba(240,123,77,.14)' : 'transparent';
      const fg = row.type === 'add' ? '#6ed39f' : row.type === 'del' ? '#f07b4d' : 'inherit';
      line.style.cssText = `background:${bg};color:${fg};padding:0 4px`;
      const mark = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
      const num = row.newLine ?? row.oldLine ?? '';
      line.textContent = `${String(num).padStart(4, ' ')} ${mark} ${row.text}`;
      pre.append(line);
    }
    diffDrawer.replaceChildren(head, pre);
  };
  const syncWriteButtons = () => {
    const writableMnt = canWrite() && activeMount === 'mnt';
    const writableSrc = canWrite() && isEditableSrc();
    newFileBtn.disabled = !writableMnt;
    newDirBtn.disabled = !writableMnt;
    uploadBtn.disabled = !writableMnt;
    saveBtn.disabled = !(writableMnt ? (dirty && Boolean(fileRevision)) : (writableSrc && dirty)) || Boolean(savingFile);
    delBtn.disabled = !writableMnt || !fileRevision || Boolean(savingFile);
    const hasChanges = Boolean(editor && baselineText !== null && (dirty || hasPrivateDraft));
    diffBtn.hidden = !hasChanges;
    revertBtn.hidden = !hasChanges || Boolean(savingFile);
    diffBtn.setAttribute('aria-pressed', String(diffOpen));
    if (diffOpen) renderDiffDrawer();
  };
  diffBtn.onclick = () => {
    diffOpen = !diffOpen;
    diffBtn.setAttribute('aria-pressed', String(diffOpen));
    renderDiffDrawer();
  };
  revertBtn.onclick = async () => {
    if (!editor || baselineText === null || !selectedPath) return;
    if (activeMount === 'src' && privateSrc && hasPrivateDraft) {
      const relPath = selectedPath.replace(/^\/+/u, '');
      await os.file(`${PRIVATE_SRC_DRAFT_PREFIX}/${relPath}`).remove({}).catch(() => {});
      hasPrivateDraft = false;
    }
    editor.setValue(baselineText);
    dirty = false;
    diffOpen = false;
    diffDrawer.hidden = true;
    fileSubEl.textContent = 'Reverted to baseline';
    syncWriteButtons();
    if (activeMount === 'src' && privateSrc) void refreshTree({ keepSelection: true });
  };

  // The tree is one Tab stop: the arrow keys move inside it, and open and close folders
  /** @type {string | null} */
  let treePath = null;
  const treeRows = () => /** @type {HTMLElement[]} */ ([...treeEl.querySelectorAll('.fe-node')]);
  const moveTreeStop = (/** @type {HTMLElement} */ row) => {
    treePath = row.dataset.fePath ?? null;
    for (const other of treeRows()) other.tabIndex = other === row ? 0 : -1;
  };
  treeEl.addEventListener('focusin', event => {
    const row = /** @type {HTMLElement} */ (event.target).closest('.fe-node');
    // Only the rows carry the class
    if (row) moveTreeStop(/** @type {HTMLElement} */ (row));
  });
  treeEl.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = treeRows();
    const at = rows.findIndex(row => row === document.activeElement);
    if (at < 0) return;
    const row = rows[at], open = row.getAttribute('aria-expanded');
    /** @type {HTMLElement | undefined} */
    let to;
    if (event.key === 'ArrowDown') to = rows[at + 1];
    else if (event.key === 'ArrowUp') to = rows[at - 1];
    else if (event.key === 'Home') to = rows[0];
    else if (event.key === 'End') to = rows.at(-1);
    else if (event.key === 'ArrowRight') {
      if (open === 'false') row.click();
      else if (open === 'true' && Number(rows[at + 1]?.ariaLevel) > Number(row.ariaLevel)) to = rows[at + 1];
    } else if (event.key === 'ArrowLeft') {
      if (open === 'true') row.click();
      else to = rows.find(other => other.dataset.fePath === parentDirOf(row.dataset.fePath));
    } else return;
    event.preventDefault();
    to?.focus();
  });

  const renderTree = () => {
    const q = filterInput.value.trim().toLowerCase();
    const ordinary = explorerEntries(entries);
    const count = entries.length - ordinary.length;
    const show = showChunks.getAttribute('aria-pressed') === 'true';
    showChunks.hidden = !count;
    showChunks.textContent = (show ? 'Hide' : 'Show') + ' app data (' + count + ')';
    const listed = show ? entries : ordinary;
    /** @type {(TreeEntry & { depth: number })[]} */
    const visible = [];
    if (q) {
      for (const e of listed) {
        if (e.path.toLowerCase().includes(q)) visible.push({ ...e, depth: 0 });
      }
    } else {
      /** @type {Map<string, TreeEntry[]>} */
      const byParent = new Map();
      for (const e of listed) {
        const p = parentDirOf(e.path);
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p)?.push(e);
      }
      const walk = (/** @type {string} */ dir, /** @type {number} */ depth) => {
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
      btn.setAttribute('role', 'treeitem');
      btn.setAttribute('aria-level', String(item.depth + 1));
      btn.setAttribute('aria-selected', String(item.path === selectedPath));
      // A filtered list is flat: its folders do not open in place
      if (item.kind === 'dir' && !q) btn.setAttribute('aria-expanded', String(expanded.has(item.path)));
      btn.style.paddingLeft = `${10 + item.depth * 14}px`;

      const twist = document.createElement('span');
      twist.className = 'fe-twist';
      twist.setAttribute('aria-hidden', 'true');
      twist.textContent = item.kind === 'dir' ? (expanded.has(item.path) ? '▾' : '▸') : '';

      const badge = fileBadge(item.name, item.kind);
      const pill = document.createElement('span');
      pill.className = `fe-pill tone-${badge.tone}`;
      pill.textContent = badge.label;

      const name = document.createElement('span');
      name.className = 'fe-name';
      name.textContent = q ? item.path : item.name ?? '';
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
      // Drawing the rows again keeps the keyboard where it was, or on the nearest folder still shown
      const held = treeEl.contains(document.activeElement);
      treeEl.replaceChildren(...rows);
      let at = treePath ?? selectedPath;
      while (at && at !== '/' && !rows.some(row => row.dataset.fePath === at)) at = parentDirOf(at);
      const row = rows.find(row => row.dataset.fePath === at) ?? rows[0];
      moveTreeStop(row);
      if (held) row.focus();
    }
    // A tree must hold items: while loading or empty this is a plain box
    if (rows.length) {
      treeEl.setAttribute('role', 'tree');
      treeEl.setAttribute('aria-label', 'Files');
    } else {
      treeEl.removeAttribute('role');
      treeEl.removeAttribute('aria-label');
    }
    const fileCount = listed.filter(e => e.kind === 'file').length;
    const dirCount = listed.filter(e => e.kind === 'dir').length;
    treeFoot.textContent = `${fileCount} files · ${dirCount} folders${matchMedia('(pointer: coarse)').matches ? '' : ' · drop files to upload'}`;
  };

  /** @typedef {{ editor: import('@tendriller/kit/helpers/code-editor').CodeEditor, queued?: string }} Saving */
  /** @type {Saving | null} */
  let savingFile = null;
  /** @type {FileRevision | null | undefined} */
  let fileRevision;
  let opening = 0;
  const saveCurrent = async () => {
    if (!selectedPath || !editor || !dirty || !canWrite()) return;
    if (activeMount === 'src') {
      if (!isEditableSrc()) return;
      const active = editor;
      if (savingFile?.editor === active) return;
      const text = active.getValue();
      const relPath = selectedPath.replace(/^\/+/u, '');
      const pending = savingFile = /** @type {Saving} */ ({ editor: active });
      const saveHandle = activity?.start('Files', { detail: privateSrc ? `Saving private /src/${relPath}…` : `Committing /src/${relPath}…` }) ?? null;
      syncWriteButtons();
      try {
        if (privateSrc) {
          fileSubEl.textContent = 'Saving private /src draft…';
          await os.file(`${PRIVATE_SRC_DRAFT_PREFIX}/${relPath}`).writeText(text, { mediaType: mediaTypeFor(selectedPath) });
          if (disposed || editor !== active) return;
          hasPrivateDraft = true;
          dirty = text !== active.getValue();
          fileSubEl.textContent = dirty
            ? 'Newer edits unsaved'
            : `✓ Saved local /src draft · ${formatBytes(text.length)} (Live Preview updates automatically)`;
          void refreshTree({ keepSelection: true });
          return;
        }
        fileSubEl.textContent = 'Committing to /src…';
        const { createSourceRepo } = await loadSourceRepo();
        const repo = createSourceRepo(/** @type {Parameters<typeof createSourceRepo>[0]} src is editable only with a whole session */ (/** @type {unknown} */ (session)), { topic: activeSrcTopic });
        const committed = await repo.commit({
          message: `Edit ${relPath}`,
          patch: { [relPath]: text },
          operationId: `fe.src.${crypto.randomUUID()}`,
        });
        // A branch that moved keeps the commit aside: not saved to /src
        if (committed.outcome === 'conflict') throw new Error(`the branch changed first. Your commit is kept at ${committed.conflictRef}.`);
        if (committed.outcome === 'rejected') throw new Error(committed.rejectionCode ?? 'rejected');
        if (disposed || editor !== active) return;
        baselineText = text;
        dirty = text !== active.getValue();
        const shortSha = String(committed.commitSha ?? '').slice(0, 8);
        fileSubEl.textContent = dirty
          ? 'Newer edits unsaved'
          : `✓ Committed to /src${shortSha ? ` (${shortSha})` : ''} · ${formatBytes(text.length)}`;
        void refreshTree({ keepSelection: true });
      } catch (err) {
        if (editor === active) fileSubEl.textContent = `Commit to /src failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
      } finally {
        saveHandle?.done();
        if (savingFile === pending) savingFile = null;
        if (!disposed) syncWriteButtons();
      }
      return;
    }
    if (!fileRevision) return;
    const active = editor;
    let text = active.getValue();
    if (savingFile?.editor === active) {
      // Only explicit saves replace this slot. Typing alone never requests a write.
      savingFile.queued = text;
      fileSubEl.textContent = 'Save queued…';
      return;
    }
    const pending = savingFile = /** @type {Saving} */ ({ editor: active });
    const file = os.file(selectedPath);
    const saveHandle = activity?.start('Files', { detail: `Saving ${selectedPath.split('/').pop() || selectedPath}…` }) ?? null;
    syncWriteButtons();
    try {
      for (;;) {
        fileSubEl.textContent = 'Saving…';
        const done = await file.writeText(text, { ...fileRevision, mediaType: mediaTypeFor(selectedPath) });
        if (disposed || editor !== active) return;
        /** @type {FileRevision | null} */
        let next;
        try { next = await savedFileRevision(/** @type {ExplorerSession} the private drive's answers need none */ (session), file, done); }
        catch (error) {
          if (!disposed && editor === active) {
            fileRevision = null;
            fileSubEl.textContent = 'Save accepted. Could not confirm the revision. Copy newer edits before reopening. ' + (/** @type {Error | undefined} */ (error)?.message ?? error);
          }
          return;
        }
        if (disposed || editor !== active) return;
        if (!next) {
          fileRevision = null;
          fileSubEl.textContent = 'Save accepted. Copy any newer edits and reopen this file to check the latest revision.';
          return;
        }
        fileRevision = next;
        baselineText = text;
        dirty = text !== active.getValue();
        if (pending.queued === undefined || pending.queued === text || !canWrite()) break;
        text = pending.queued;
        delete pending.queued;
      }
      fileSubEl.textContent = dirty ? 'Newer edits unsaved' : `✓ Saved · ${formatBytes(text.length)}`;
      void refreshTree({ keepSelection: true });
    } catch (err) {
      if (editor === active) fileSubEl.textContent = 'Save failed. Copy your draft before reloading. ' + /** @type {Error} */ (err).message;
    } finally {
      saveHandle?.done();
      if (savingFile === pending) savingFile = null;
      if (!disposed) syncWriteButtons();
    }
  };

  /** @returns {Promise<void>} */
  const openFile = async (/** @type {string} */ path) => {
    // A folder's path (from a terminal, say) shows the folder
    const folder = path.length > 1 ? path.replace(/\/+$/u, '') : path;
    if (entries.some(entry => entry.path === folder && entry.kind === 'dir')) {
      for (let at = folder; at && at !== '/'; at = parentDirOf(at)) expanded.add(at);
      currentDir = treePath = folder;
      renderCrumbs();
      renderTree();
      treeRows().find(row => row.dataset.fePath === folder)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const seq = ++opening;
    const before = editor?.getValue();
    if (activeMount !== 'mnt') {
      const loader = virtualFiles.get(path);
      if (!loader) return;
      const openHandle = activity?.start('Files', { detail: `Reading /${activeMount}${path}…` }) ?? null;
      /** @type {string} */
      let text;
      /** @type {Awaited<ReturnType<typeof loadCodeEditor>>} */
      let editorModule;
      try {
        [text, editorModule] = await Promise.all([loader(), loadCodeEditor()]);
      } catch (e) {
        if (!disposed && seq === opening) fileSubEl.textContent = 'Open failed. ' + /** @type {Error} */ (e).message;
        return;
      } finally {
        openHandle?.done();
      }
      if (disposed || seq !== opening) return;
      fileRevision = null;
      selectedPath = path;
      currentDir = parentDirOf(path);
      dirty = false;
      renderCrumbs();
      renderTree();
      disposeEditor();
      const editable = activeMount === 'src' && path !== '/.meta.json' && canWrite() && (privateSrc || Boolean(session?.content));
      let displayText = text;
      baselineText = text;
      hasPrivateDraft = false;
      if (activeMount === 'src' && privateSrc && path !== '/.meta.json') {
        const relPath = path.replace(/^\/+/u, '');
        const draftSnap = await os.file(`${PRIVATE_SRC_DRAFT_PREFIX}/${relPath}`).readSnapshot().catch(() => null);
        if (typeof draftSnap?.text === 'string') {
          displayText = draftSnap.text;
          hasPrivateDraft = true;
        }
      }
      diffOpen = false;
      diffDrawer.hidden = true;
      filePathEl.textContent = `/${activeMount}${path}`;
      svgToggleBtn.hidden = true;
      delBtn.hidden = true;
      whereBtn.hidden = true;
      linkBtn.hidden = true;
      previewBtn.hidden = !(onPreview && activeMount === 'src' && path !== '/.meta.json');
      saveBtn.hidden = !editable;
      fileSubEl.textContent = editable
        ? (privateSrc
          ? `${formatBytes(displayText.length)} · local /src live draft${hasPrivateDraft ? ' (modified)' : ''} (${keyLabel('Mod+S')} rebuilds preview)`
          : `${formatBytes(displayText.length)} · writable /src Git repo (${keyLabel('Mod+S')} commits directly)`)
        : `${formatBytes(displayText.length)} · live /${activeMount} mount (read-only view; edit via Terminal or Agent)`;
      const edHost = document.createElement('div');
      edHost.className = 'fe-editor-host';
      viewerBody.replaceChildren(edHost);
      const { createCodeEditor } = editorModule;
      editor = createCodeEditor(edHost, {
        value: displayText,
        language: path,
        label: `${editable ? 'Edit' : 'View'} /${activeMount}${path}`,
        readOnly: !editable,
        lineWrapping: true,
        ...(editable ? {
          onChange: () => {
            if (!dirty) {
              dirty = true;
              fileSubEl.textContent = privateSrc
                ? `Unsaved local draft (${keyLabel('Mod+S')} to rebuild preview)`
                : `Unsaved edits (${keyLabel('Mod+S')} to commit to /src)`;
            }
            syncWriteButtons();
          },
          onSave: () => void saveCurrent(),
        } : {}),
      });
      syncWriteButtons();
      return;
    }
    const isSvg = /\.svg$/iu.test(path);
    const isImg = isImagePath(path);
    const isBin = isBinaryPath(path) && !isSvg;
    /** @type {FileStat | null | undefined} */
    let stat;
    /** @type {Awaited<ReturnType<ExplorerFile['readSnapshot']>> | undefined} */
    let snap;
    /** @type {Awaited<ReturnType<typeof loadCodeEditor>> | undefined} */
    let editorModule;
    const openHandle = activity?.start('Files', { detail: `Opening ${path.split('/').pop() || path}…` }) ?? null;
    try {
      const file = os.file(path);
      if (isBin || (isImg && !(isSvg && svgSourceMode))) {
        stat = await file.stat();
      } else {
        // Keep the current editor alive until both resources are available.
        [snap, editorModule] = await Promise.all([file.readSnapshot(), loadCodeEditor()]);
      }
    } catch (e) {
      if (!disposed && seq === opening) fileSubEl.textContent = 'Open failed. ' + /** @type {Error} */ (e).message;
      return;
    } finally {
      openHandle?.done();
    }
    if (disposed || seq !== opening || before !== editor?.getValue()) return;
    fileRevision = snap ?? (stat && {expectedVersion:stat.version, expectedPageRoot:stat.pageRoot, expectedOpId:stat.opId});
    selectedPath = path;
    selectedHash = entries.find(e => e.path === path)?.hash ?? snap?.expectedPageRoot ?? null;
    currentDir = parentDirOf(path);
    dirty = false;
    pendingDelete = false;
    delBtn.textContent = 'Delete';
    renderCrumbs();
    renderTree();
    disposeEditor();


    filePathEl.textContent = path;
    svgToggleBtn.hidden = !isSvg;
    svgToggleBtn.textContent = svgSourceMode ? 'Preview' : 'Source';
    delBtn.hidden = false;
    whereBtn.hidden = !whereFrom;
    linkBtn.hidden = !copyLink;
    previewBtn.hidden = !onPreview || !(/^\/shared\/app(?:\/|$)/u.test(path) || /\.(?:html?|tsx|jsx|css)$/iu.test(path));

    if (isImg && (!isSvg || !svgSourceMode)) {
      saveBtn.hidden = true;
      fileSubEl.textContent = `${formatBytes(stat?.size ?? 0)} · ${stat?.mediaType || 'image'}`;
      viewerBody.replaceChildren();
      const mediaBox = document.createElement('div');
      mediaBox.className = 'fe-media';
      const url = await os.blobUrl(path).catch(error => {
        if (!disposed && seq === opening) fileSubEl.textContent = 'File content unavailable. ' + (/** @type {Error | undefined} */ (error)?.message ?? error);
        return null;
      });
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
      msg.textContent = `Binary file (${formatBytes(stat?.size ?? 0)}). It cannot be shown here.`;
      const dl = document.createElement('a');
      dl.className = 'fe-download';
      dl.textContent = `Download ${path.split('/').pop()}`;
      dl.download = path.split('/').pop() || 'file';
      const url = await os.blobUrl(path).catch(error => {
        if (!disposed && seq === opening) fileSubEl.textContent = 'File content unavailable. ' + (/** @type {Error | undefined} */ (error)?.message ?? error);
        return null;
      });
      if (disposed || seq !== opening) return;
      if (url) dl.href = url;
      binBox.append(msg, dl);
      viewerBody.replaceChildren(binBox);
      syncWriteButtons();
      return;
    }

    // Text files were read above, with the editor
    const text = /** @type {NonNullable<typeof snap>} */ (snap).text;
    if (disposed || selectedPath !== path) return;
    baselineText = text ?? '';
    hasPrivateDraft = false;
    diffOpen = false;
    diffDrawer.hidden = true;
    saveBtn.hidden = false;
    fileSubEl.textContent = `${formatBytes(text?.length ?? 0)} · ${mediaTypeFor(path)}`;
    const edHost = document.createElement('div');
    edHost.className = 'fe-editor-host';
    viewerBody.replaceChildren(edHost);
    const { createCodeEditor } = /** @type {NonNullable<typeof editorModule>} */ (editorModule);
    editor = createCodeEditor(edHost, {
      value: text ?? '',
      language: path,
      label: `${canWrite() ? 'Edit' : 'View'} ${path}`,
      readOnly: !canWrite(),
      lineWrapping: true,
      onChange: () => {
        if (!dirty) {
          dirty = true;
          fileSubEl.textContent = `Unsaved edits (${keyLabel('Mod+S')} to save)`;
        }
        syncWriteButtons();
      },
      onSave: () => void saveCurrent(),
    });
    syncWriteButtons();
  };

  const readVirtualMount = async (/** @type {string} */ mountId) => {
    /** @type {Map<string, Loader>} */
    const nextVirtual = new Map();
    /** @type {TreeEntry[]} */
    const out = [];
    const seenDirs = new Set();
    /** @returns {void} */
    const addDir = (/** @type {string} */ p) => {
      if (!p || p === '/' || seenDirs.has(p)) return;
      const parent = parentDirOf(p);
      if (parent !== '/') addDir(parent);
      seenDirs.add(p);
      out.push({ path: p, kind: 'dir', size: 0 });
    };
    const addFile = (/** @type {string} */ p, /** @type {number | null | undefined} */ size, /** @type {Loader} */ loader) => {
      addDir(parentDirOf(p));
      nextVirtual.set(p, loader);
      out.push({ path: p, kind: 'file', size: size ?? 0 });
    };
    const dec = new TextDecoder();
    if (!session) return { entries: out, virtualFiles: nextVirtual };
    if (mountId === 'src') {
      let topic = 'source';
      /** @typedef {{ head?: string | null } | null | undefined} SourceSummary */
      let summary = /** @type {SourceSummary} */ (await session.query('source', { kind: 'summary' }).catch(() => null));
      if (!summary?.head) {
        const legacy = /** @type {SourceSummary} */ (await session.query('source/desktop', { kind: 'summary' }).catch(() => null));
        if (legacy?.head) {
          topic = 'source/desktop';
          summary = legacy;
        }
      }
      activeSrcTopic = topic;
      addFile('/.meta.json', 0, async () => JSON.stringify({ topic, ...(summary ?? {}) }, null, 2) + '\n');
      if (summary?.head) {
        const cRes = /** @type {{ commits?: { treeRef?: { hash?: string }, treeHash?: string }[] } | null} */ (await session.query(topic, { kind: 'commits', shas: [summary.head] }).catch(() => null));
        const treeHash = cRes?.commits?.[0]?.treeRef?.hash ?? cRes?.commits?.[0]?.treeHash;
        const content = session.content;
        /** @returns {Promise<void>} */
        const walk = async (/** @type {string} */ hash, /** @type {string} */ prefix) => {
          if (!hash || !content?.get) return;
          const bytes = await content.get(hash).catch(() => null);
          if (!bytes) return;
          let parsed = null;
          try { parsed = JSON.parse(dec.decode(bytes)); } catch { return; }
          if (!Array.isArray(parsed?.entries)) return;
          /** @type {[string, string][]} */
          const subdirs = [];
          for (const [name, mode, _sha, ref] of parsed.entries) {
            const p = `${prefix}/${name}`;
            if (mode === '40000' || mode === '040000') {
              if (ref?.hash) subdirs.push([ref.hash, p]);
            } else if (ref?.hash) {
              addFile(p, ref.bytes ?? 0, async () => dec.decode((await content.get(ref.hash)) ?? undefined));
            }
          }
          if (subdirs.length > 0) await Promise.all(subdirs.map(([h, p]) => walk(h, p)));
        };
        if (treeHash) await walk(treeHash, '');
      }
      return { entries: out, virtualFiles: nextVirtual };
    }
    if (mountId === 'db') {
      const schema = /** @type {{ objects?: ({ sql?: unknown, name?: unknown } | null)[], tables?: ({ name?: string } | null)[] } | null} */ (await session.query('db', { query: 'schema', arguments: {} }).catch(() => null));
      if (schema) {
        addFile('/schema.json', 0, async () => JSON.stringify(schema, null, 2) + '\n');
        const ddl = (schema.objects ?? [])
          .flatMap(o => o && typeof o.sql === 'string' && !String(o.name ?? '').startsWith('_rls_') ? [o.sql] : [])
          .map(sql => { const s = sql.trim(); return s.endsWith(';') ? s : `${s};`; }).join('\n\n');
        addFile('/schema.sql', ddl.length, async () => (ddl ? ddl + '\n' : '-- empty database\n'));
        for (const t of schema.tables ?? []) {
          if (!t?.name) continue;
          const q = '"' + String(t.name).replaceAll('"', '""') + '"';
          addFile(`/tables/${t.name}.jsonl`, 0, async () => {
            const r = /** @type {SqlAnswer} */ (await session.query('db', { query: 'sql', arguments: { sql: `SELECT * FROM ${q} LIMIT 1000`, params: [] } }));
            const cols = r?.columns ?? [];
            return (r?.rows ?? []).map(row => JSON.stringify(Object.fromEntries(cols.map((c, i) => [c, row[i] ?? null])))).join('\n') + '\n';
          });
        }
      }
      return { entries: out, virtualFiles: nextVirtual };
    }
    if (mountId === 'www') {
      const pub = /** @type {{ defaultBranch?: string, branches?: { name?: string, current?: { files?: ({ path?: string, size?: number } | null)[] } | null }[] } | null} */ (await session.query('$publications', { kind: 'branches' }).catch(() => null));
      addFile('/.meta.json', 0, async () => JSON.stringify(pub ?? {}, null, 2) + '\n');
      const cur = (pub?.branches ?? []).find(b => b.name === (pub?.defaultBranch ?? 'main'))?.current;
      for (const f of cur?.files ?? []) {
        if (!f?.path) continue;
        const rel = f.path.replace(/^\/+/u, '');
        const p = '/' + rel;
        addFile(p, f.size ?? 0, async () => {
          const url = new URL(rel, window.location.href).href;
          const res = await fetch(url);
          return res.ok ? await res.text() : `HTTP ${res.status}`;
        });
      }
      return { entries: out, virtualFiles: nextVirtual };
    }
    if (mountId === 'proc') {
      const procTopics = procMountTopics(session);
      const states = await Promise.all(procTopics.map(pt => session.query(pt, null).catch(() => null)));
      procTopics.forEach((pt, idx) => {
        const state = /** @type {{ procs?: import('@chronolog/wasm-os/shapes').ProcMap } | null | undefined} */ (states[idx]);
        const procs = state?.procs && typeof state.procs === 'object' ? state.procs : {};
        for (const [pid, proc] of Object.entries(procs)) {
          if (!proc || typeof proc !== 'object') continue;
          const summary = {
            pid,
            topic: pt,
            status: proc.status ?? null,
            step: proc.step ?? null,
            argv: proc.argv ?? [],
            cwd: proc.cwd ?? null,
            exitCode: proc.exitCode ?? null,
          };
          addFile(`/${pid}/status.json`, 0, async () => JSON.stringify(summary, null, 2) + '\n');
          if (typeof proc.stdout === 'string') {
            const stdout = followOutput(null, proc).text;
            addFile(`/${pid}/stdout.txt`, stdout.length, async () => stdout);
          }
        }
      });
      return { entries: out, virtualFiles: nextVirtual };
    }
    if (mountId === 'sys') {
      const topics = ['wm', 'db', 'os/desktop', 'os/journals', 'mail', 'sudo', 'source', '$publications'];
      const vals = await Promise.all(topics.map(t => session.query(t, null).catch(() => undefined)));
      topics.forEach((t, idx) => {
        const val = vals[idx];
        if (val === undefined) return;
        addFile(`/topics/${t}.json`, 0, async () => JSON.stringify(await session.query(t, null).catch(() => val), null, 2) + '\n');
      });
      return { entries: out, virtualFiles: nextVirtual };
    }
    return { entries: out, virtualFiles: nextVirtual };
  };

  const refreshTree = async ({ keepSelection = true } = {}) => {
    const sequence = ++refreshSequence;
    const targetMount = activeMount;
    refreshBtn.disabled = true;
    try {
      /** @type {{ entries: TreeEntry[], virtualFiles?: Map<string, Loader>, observed?: ObservedPaths }} */
      const read = targetMount === 'mnt'
        ? (session ? await readWorkspaceTree(session, os.vfsTopic) : { entries: await os.tree('/').walk(5), virtualFiles: undefined, observed: undefined })
        : await readVirtualMount(targetMount);
      if (disposed || sequence !== refreshSequence || activeMount !== targetMount) return;
      if (read.virtualFiles) virtualFiles = read.virtualFiles;
      else virtualFiles = new Map();
      if (read.observed) {
        treeComparison = workspaceComparison(observedTree, read.observed, treeComparison);
        observedTree = read.observed;
        overview.render(treeComparison, '');
      }
      entries = read.entries;
      renderCrumbs();
      renderTree();
      if (!dirty && (!keepSelection || !selectedPath || !entries.some(e => e.path === selectedPath))) {
        const pane = left.offsetParent === null ? null : left.parentElement;
        const beside = pane !== null && left.getBoundingClientRect().width < pane.getBoundingClientRect().width * .9;
        const preferred = !beside ? null : ['/shared/app/page.tsx', '/shared/notes.txt', '/shared/assets/logo.svg']
          .find(p => entries.some(e => e.path === p))
          ?? explorerEntries(entries).find(e => e.kind === 'file')?.path;
        if (preferred) await openFile(preferred);
        else {
          selectedPath = null;
          selectedHash = null;
          disposeEditor();
          filePathEl.textContent = 'No file selected';
          fileSubEl.textContent = '';
          viewerBody.replaceChildren();
        }
      } else if (selectedPath) {
        const currentEntry = entries.find(e => e.path === selectedPath);
        if (currentEntry && currentEntry.hash && selectedHash && currentEntry.hash !== selectedHash) {
          if (!dirty && !savingFile) {
            await openFile(selectedPath);
          } else if (dirty) {
            fileSubEl.textContent = 'Remote changes arrived · copy edits or click ↻ to check latest';
          }
        }
      }
    } catch (error) {
      if (!disposed && sequence === refreshSequence) overview.render(null, `File tree refresh failed. ${/** @type {Error} */ (error).message}`);
    } finally {
      if (!disposed && sequence === refreshSequence) {
        refreshBtn.disabled = false;
        syncWriteButtons();
      }
    }
  };

  const openCreateBar = (/** @type {string} */ mode) => {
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
      fileSubEl.textContent = `Create failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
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
  delBtn.onclick = async () => {
    if (!selectedPath || !fileRevision || !canWrite() || savingFile) return;
    if (!pendingDelete) {
      pendingDelete = true;
      delBtn.textContent = 'Confirm Delete';
      fileSubEl.textContent = `Click "Confirm Delete" again to remove ${selectedPath}`;
      return;
    }
    delBtn.disabled = true;
    const target = selectedPath, revision = fileRevision;
    try {
      await os.file(target).remove(revision);
      if (target !== selectedPath || revision !== fileRevision) return;
      dirty = false;
      selectedPath = null;
      pendingDelete = false;
      delBtn.textContent = 'Delete';
      await refreshTree({ keepSelection: false });
    } catch (err) {
      if (target !== selectedPath || revision !== fileRevision) return;
      pendingDelete = false;
      delBtn.textContent = 'Delete';
      fileSubEl.textContent = `Delete failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
    } finally {
      syncWriteButtons();
    }
  };

  const uploadFiles = async (/** @type {File[]} */ files) => {
    if (!files?.length || !canWrite()) return;
    const base = currentDir === '/' ? '' : currentDir;
    fileSubEl.textContent = `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`;
    await trackFiles(`Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`, async report => {
      let lastPath = null;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const safeName = String(f.name || 'upload.bin').replace(/[^A-Za-z0-9._-]/gu, '_');
        const dest = `${base}/${safeName}`.replace(/\/+/gu, '/');
        report(`Uploading ${safeName}…`, files.length > 1 ? { fraction: i / files.length } : undefined);
        await os.importFile(f, dest);
        lastPath = dest;
      }
      expanded.add(currentDir);
      await refreshTree({ keepSelection: true });
      if (lastPath) await openFile(lastPath);
    }).catch(error => { fileSubEl.textContent = `Upload failed: ${error?.message ?? error}`; });
  };

  uploadBtn.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = '';
    void uploadFiles(files);
  };
  root.addEventListener('dragover', ev => {
    if (activeMount === 'mnt' && ev.dataTransfer?.types?.includes('Files') && canWrite()) {
      ev.preventDefault();
      root.classList.add('fe-drop-active');
    }
  });
  root.addEventListener('dragleave', () => root.classList.remove('fe-drop-active'));
  root.addEventListener('drop', ev => {
    root.classList.remove('fe-drop-active');
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (activeMount === 'mnt' && files.length && canWrite()) {
      ev.preventDefault();
      void uploadFiles(files);
    }
  });
  filterInput.addEventListener('input', renderTree);

  syncWriteButtons();
  // Keep a file opened by the caller before the first tree read lands.
  void refreshTree({ keepSelection: true });
  const openMountAwarePath = async (/** @type {unknown} */ rawPath) => {
    const { path: clean, line, col } = parseFileLocation(String(rawPath ?? ''));
    const mountMatch = /^\/(src|db|www|proc|sys)(\/.*)?$/u.exec(clean);
    if (mountMatch) {
      const targetMount = mountMatch[1];
      const rel = mountMatch[2] && mountMatch[2] !== '/' ? mountMatch[2] : null;
      if (activeMount !== targetMount) {
        await switchMount(targetMount, { openTarget: rel });
      } else if (rel) {
        await openFile(rel);
      }
      if (line && editor) editor.goToLine(line, col ?? 1);
      return;
    }
    const mntPath = clean.startsWith('/mnt/') ? clean.slice(4) : clean;
    if (activeMount !== 'mnt') {
      await switchMount('mnt', { openTarget: mntPath });
    } else {
      await openFile(mntPath);
    }
    if (line && editor) editor.goToLine(line, col ?? 1);
  };
  return {
    refresh: () => refreshTree({ keepSelection: true }),
    openPath: openMountAwarePath,
    update(/** @type {unknown} */ _win, /** @type {{ vfsLastOpId?: string | null } | undefined} */ meta) {
      syncWriteButtons();
      const nextOpId = meta?.vfsLastOpId ?? null;
      if (nextOpId && nextOpId !== lastVfsOpId) {
        const hadPrev = lastVfsOpId !== null;
        lastVfsOpId = nextOpId;
        if (hadPrev && activeMount === 'mnt') void refreshTree({ keepSelection: true });
      }
    },
    destroy() {
      disposed = true;
      disposeEditor();
    },
  };
}
