// SPDX-License-Identifier: MIT
/**
 * Reusable owner/admin inline copy editor for Tendriller pages (`@tendriller/kit/helpers/inline-copy`).
 *
 * Tag any copy element in HTML with `data-copy="section.field"` (and optional `data-copy-raw="..."`).
 * Visitors see persisted copy overrides live from Chronolog (VFS or a dedicated topic), while
 * authorized owners/administrators (`canEdit() === true`) get an unobtrusive "Edit copy" toggle
 * that enables inline editing, per-field Restore/Remove, a before/after Diff drawer, and JSON
 * export to sync edits back into source code.
 *
 * Authority is always enforced in the Chronolog reducer (e.g. `/system/*` `vfs:admin_only` or
 * `copyTopicProgramSource({ role: 'administrator' })`), never merely by hiding UI controls.
 */

export const INLINE_COPY_FORMAT = 'tendriller-inline-copy/v1';
const COPY_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_COPY_KEYS = 256;
const MAX_COPY_VALUE_CHARS = 8192;
const STYLE_ID = 'tce-inline-copy-style';

export function escapeCopyHtml(/** @type {unknown} */ value) {
  return String(value ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

/**
 * @param {unknown} template
 * @param {CopyVars | null} [vars]
 */
export function substituteCopyVars(template, vars = {}) {
  let out = String(template ?? '');
  if (!vars || typeof vars !== 'object') return out;
  for (const [key, val] of Object.entries(vars)) {
    if (val !== undefined && val !== null) out = out.replaceAll(`{${key}}`, String(val));
  }
  return out;
}

/**
 * Render safe escaped HTML with `{var}` interpolation and lightweight inline Markdown
 * (`**bold**` and `` `code` ``). Never permits raw HTML tags from copy strings.
 *
 * @param {unknown} raw
 * @param {CopyVars | null} [vars]
 */
export function renderCopyHtml(raw, vars = {}) {
  return escapeCopyHtml(substituteCopyVars(raw, vars))
    .replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>')
    .replace(/`([^`]+)`/gu, '<code>$1</code>');
}

/** Copy overrides: each key's text. @typedef {Record<string, string>} CopyMap */
/** Values for the `{name}` placeholders of a copy string. @typedef {Readonly<Record<string, unknown>>} CopyVars */
/** @typedef {{ key: string, before: string, after: string, removed: boolean }} CopyDiff */

/**
 * Validate and normalize a `{ [key]: string }` copy override map into a clean null-prototype-free object.
 * @param {unknown} input
 * @param {{ maxKeys?: number, maxValueLength?: number }} [limits]
 * @returns {CopyMap}
 */
export function normalizeCopyMap(input, { maxKeys = MAX_COPY_KEYS, maxValueLength = MAX_COPY_VALUE_CHARS } = {}) {
  const out = /** @type {CopyMap} */ ({});
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(input)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!COPY_KEY_RE.test(key) || typeof value !== 'string') continue;
    if (value.length > maxValueLength) continue;
    if (count >= maxKeys) break;
    out[key] = value;
    count += 1;
  }
  return out;
}

/**
 * Compute ordered before/after diffs between captured defaults (`Map` or object) and current overrides.
 * @param {ReadonlyMap<string, string> | Readonly<CopyMap> | null | undefined} defaults
 * @param {unknown} overrides
 * @returns {CopyDiff[]}
 */
export function diffCopyMaps(defaults, overrides) {
  const base = defaults instanceof Map ? defaults : new Map(Object.entries(defaults ?? {}));
  const current = normalizeCopyMap(overrides);
  const diffs = /** @type {CopyDiff[]} */ ([]);
  for (const [key, after] of Object.entries(current)) {
    const before = base.get(key) ?? '';
    if (after === before) continue;
    diffs.push({ key, before, after, removed: !after.trim() });
  }
  return diffs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Extract lightweight inline Markdown (`**bold**`, `` `code` ``) from an existing DOM element.
 * @param {Node & Partial<Element> | null | undefined} el
 */
export function extractRawCopy(el) {
  if (!el) return '';
  const explicit = el.getAttribute?.('data-copy-raw');
  if (typeof explicit === 'string') return explicit;
  if (!el.childNodes || el.childNodes.length === 0) return String(el.textContent ?? '').trim();
  let out = '';
  const walk = (/** @type {Node} */ node) => {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(/** @type {Element} */ (node).tagName || '').toUpperCase();
    if (tag === 'STRONG' || tag === 'B') {
      out += '**';
      for (const child of node.childNodes) walk(child);
      out += '**';
    } else if (tag === 'CODE') {
      out += '`';
      out += node.textContent ?? '';
      out += '`';
    } else if (tag === 'BR') {
      out += '\n';
    } else {
      for (const child of node.childNodes) walk(child);
    }
  };
  for (const child of el.childNodes) walk(child);
  return out.replace(/\s+/gu, ' ').trim();
}

/**
 * Deterministic Chronolog ES Module reducer source for a standalone copy-overrides topic.
 * Enforces `ctx.can(role, tx.author)` (default `'administrator'`) on every write, while any
 * reader of the page can query the current copy map via `copy`.
 *
 * @param {{ role?: string, maxKeys?: number, maxValueLength?: number }} [options]
 */
export function copyTopicProgramSource({
  role = 'administrator',
  maxKeys = MAX_COPY_KEYS,
  maxValueLength = MAX_COPY_VALUE_CHARS,
} = {}) {
  return `
const KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_KEYS = ${Number(maxKeys) || MAX_COPY_KEYS};
const MAX_LEN = ${Number(maxValueLength) || MAX_COPY_VALUE_CHARS};
const REQUIRED_ROLE = ${JSON.stringify(String(role || 'administrator'))};

function validKey(key) {
  return typeof key === 'string' && KEY_RE.test(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (!ctx || typeof ctx.can !== 'function' || !ctx.can(REQUIRED_ROLE, tx.author)) {
      return { ok: false, code: 'copy:admin_only' };
    }
    const payload = tx.payload;
    if (!payload || typeof payload.command !== 'string' || !payload.arguments || typeof payload.arguments !== 'object') {
      return { ok: false, code: 'copy:invalid_command' };
    }
    const action = payload.command;
    const args = payload.arguments;
    const prev = state && state.entries && typeof state.entries === 'object' ? state.entries : {};
    const entries = { ...prev };
    const at = Number(tx.authorTimestampMs) || 0;

    if (action === 'setCopy') {
      if (!validKey(args.key)) return { ok: false, code: 'copy:invalid_key' };
      if (typeof args.value !== 'string' || args.value.length > MAX_LEN) return { ok: false, code: 'copy:invalid_value' };
      if (!Object.hasOwn(entries, args.key) && Object.keys(entries).length >= MAX_KEYS) {
        return { ok: false, code: 'copy:limit_reached' };
      }
      entries[args.key] = args.value;
      return { ok: true, state: { entries, updatedAtMs: at } };
    }

    if (action === 'setManyCopy') {
      if (!args.entries || typeof args.entries !== 'object' || Array.isArray(args.entries)) {
        return { ok: false, code: 'copy:invalid_input' };
      }
      for (const [k, v] of Object.entries(args.entries)) {
        if (!validKey(k)) return { ok: false, code: 'copy:invalid_key' };
        if (v === null) { delete entries[k]; continue; }
        if (typeof v !== 'string' || v.length > MAX_LEN) return { ok: false, code: 'copy:invalid_value' };
        if (!Object.hasOwn(entries, k) && Object.keys(entries).length >= MAX_KEYS) {
          return { ok: false, code: 'copy:limit_reached' };
        }
        entries[k] = v;
      }
      return { ok: true, state: { entries, updatedAtMs: at } };
    }

    if (action === 'resetCopy') {
      if (!validKey(args.key)) return { ok: false, code: 'copy:invalid_key' };
      delete entries[args.key];
      return { ok: true, state: { entries, updatedAtMs: at } };
    }

    if (action === 'resetAllCopy') {
      return { ok: true, state: { entries: {}, updatedAtMs: at } };
    }

    return { ok: false, code: 'copy:unknown_command' };
  },

  query(state, req) {
    const entries = state && state.entries && typeof state.entries === 'object' ? state.entries : {};
    const updatedAtMs = state && typeof state.updatedAtMs === 'number' ? state.updatedAtMs : 0;
    if (req && req.query === 'copy') return { entries, updatedAtMs };
    return { entries, updatedAtMs };
  },
};
export default applicationProgram;
`;
}

/**
 * The drive as copy storage uses it (a page's OS bridge).
 * @typedef {object} CopyFiles
 * @property {(path: string) => { readText(): Promise<string | null>, writeText?: (text: string, options?: { mediaType?: string }) => Promise<unknown> }} file
 * @property {(files: { path: string, text: string, mediaType: string }[]) => Promise<unknown>} [writeFiles]
 */
/**
 * Where `mountInlineCopy` keeps overrides.
 * @typedef {object} CopyStorage
 * @property {() => Promise<unknown>} load
 * @property {(entries: CopyMap) => Promise<unknown>} save
 * @property {(key: string, value: string) => Promise<unknown>} [set]
 * @property {(key: string) => Promise<unknown>} [reset]
 * @property {() => Promise<unknown>} [resetAll]
 */
/** @typedef {{ query(topic: string, input?: unknown): Promise<unknown>, command(name: string, input: unknown, options?: { operationId?: string }): Promise<{ materialized?: () => Promise<{ outcome?: string, rejectionCode?: string | null }> } | null | undefined> }} CopySession */

/**
 * Storage adapter backed by an admin-only Chronolog OS VFS JSON file (default `/system/welcome-copy.json`).
 * `/system/*` is cryptographically restricted to page administrators (`vfs:admin_only`), while all
 * visitors can read the latest copy live from the shared VFS. `load` answers `{}` for a file that
 * is absent or not copy JSON, and rejects when the file cannot be read, so no write replaces
 * overrides it never saw.
 *
 * @param {CopyFiles} os
 * @param {string} [path]
 */
export function vfsCopyStorage(os, path = '/system/welcome-copy.json') {
  const filePath = String(path || '/system/welcome-copy.json');
  async function load() {
    // A missing file reads as null. A failed read throws, or the next save would drop the other overrides.
    const text = await os.file(filePath).readText();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return normalizeCopyMap(parsed?.entries ?? parsed);
    } catch {
      return {};
    }
  }
  async function save(/** @type {unknown} */ entries) {
    const clean = normalizeCopyMap(entries);
    const body = JSON.stringify({ format: INLINE_COPY_FORMAT, entries: clean }, null, 2) + '\n';
    const file = os.file(filePath);
    if (typeof file.writeText === 'function') {
      await file.writeText(body, { mediaType: 'application/json' });
      return clean;
    }
    if (typeof os.writeFiles === 'function') {
      await os.writeFiles([{ path: filePath, text: body, mediaType: 'application/json' }]);
      return clean;
    }
    throw new TypeError('VFS bridge does not expose file.writeText or writeFiles');
  }
  return Object.freeze({
    path: filePath,
    load,
    save,
    async set(/** @type {string} */ key, /** @type {string} */ value) {
      const current = await load();
      current[key] = value;
      return save(current);
    },
    async reset(/** @type {string} */ key) {
      const current = await load();
      delete current[key];
      return save(current);
    },
    async resetAll() {
      return save({});
    },
  });
}

/**
 * Storage adapter backed by a dedicated Chronolog topic running `copyTopicProgramSource(...)`.
 *
 * @param {CopySession} session
 * @param {{ query?: string, setCommand?: string, resetCommand?: string, resetAllCommand?: string }} [names]
 */
export function topicCopyStorage(session, {
  query = 'copy',
  setCommand = 'setCopy',
  resetCommand = 'resetCopy',
  resetAllCommand = 'resetAllCopy',
} = {}) {
  const runCmd = async (/** @type {string} */ command, /** @type {object} */ args) => {
    const op = await session.command(command, args, { operationId: `copy.${crypto.randomUUID()}` });
    const done = await op?.materialized?.();
    if (done && done.outcome !== 'accepted') {
      throw Object.assign(new Error(done.rejectionCode || 'Copy edit refused.'), { code: done.rejectionCode });
    }
    return done;
  };
  return Object.freeze({
    async load() {
      const res = /** @type {{ entries?: unknown } | null} */ (await session.query(query, {}));
      return normalizeCopyMap(res?.entries ?? res);
    },
    async set(/** @type {string} */ key, /** @type {string} */ value) {
      await runCmd(setCommand, { key, value });
    },
    async reset(/** @type {string} */ key) {
      await runCmd(resetCommand, { key });
    },
    async resetAll() {
      await runCmd(resetAllCommand, {});
    },
    async save(/** @type {unknown} */ entries) {
      await runCmd('setManyCopy', { entries: normalizeCopyMap(entries) });
    },
  });
}

const INLINE_COPY_CSS = `
.tce-editing [data-copy]{cursor:text !important;border-radius:4px;transition:outline-color .12s,background-color .12s}
.tce-editing [data-copy]:hover{outline:1.5px dashed #df5f32;outline-offset:3px}
.tce-editing [data-copy]:focus{outline:2px solid #df5f32;outline-offset:4px;background:rgba(223,95,50,.12)}
.tce-editing [data-copy][data-copy-dirty="1"]{outline:1.5px solid #25a370;outline-offset:3px;background:rgba(37,163,112,.11)}
.tce-editing [data-copy][data-copy-removed="1"]{display:inline-block !important;min-width:10rem;min-height:1.4em;padding:2px 8px;outline:1.5px dashed rgba(244,124,124,.7);background:rgba(244,124,124,.10);border-radius:6px;vertical-align:middle}
.tce-editing [data-copy][data-copy-removed="1"]:empty::before{content:"Removed — click to edit or restore";color:#d96b6b;font:500 12px/1.4 system-ui,sans-serif;font-style:italic;pointer-events:none}
:not(.tce-editing) [data-copy][data-copy-removed="1"]{display:none !important}
.tce-ctrl-wrap{display:inline-flex;align-items:center;gap:6px}
.tce-ctrl-wrap[hidden]{display:none !important}
.tce-ctrl-btn{appearance:none;display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border:1px solid var(--deck-line-strong,rgba(255,255,255,.2));border-radius:8px;background:var(--deck-surface-2,#1a2721);color:var(--deck-ink,#ecf3ef);font:600 12.5px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap}
.tce-ctrl-btn:hover{border-color:var(--mint,#5ed4a1)}
.tce-ctrl-btn[aria-pressed="true"]{background:#df5f32;border-color:#f59876;color:#fff}
.tce-ctrl-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:rgba(37,163,112,.25);color:#8be4ba;font:700 11px/1 system-ui,sans-serif}
.tce-float-pill{position:fixed;right:16px;bottom:56px;z-index:2147482900;padding:6px 8px;border-radius:10px;background:rgba(18,28,23,.94);border:1px solid rgba(255,255,255,.16);box-shadow:0 8px 24px rgba(0,0,0,.35)}
.tce-field-bar{position:fixed;z-index:2147483000;display:inline-flex;align-items:center;gap:6px;padding:4px 7px;border-radius:9px;background:rgba(20,33,27,.96);color:#f6f1e3;border:1px solid rgba(255,244,218,.22);box-shadow:0 8px 24px rgba(0,0,0,.45);font:500 11.5px/1 system-ui,-apple-system,sans-serif;pointer-events:auto;user-select:none}
.tce-field-bar[hidden]{display:none !important}
.tce-field-bar .tce-key{font:600 11px/1 ui-monospace,monospace;color:#9be6be;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tce-field-bar button{appearance:none;border:1px solid rgba(255,248,232,.22);background:rgba(255,248,232,.10);color:#fff9ec;border-radius:6px;padding:4px 8px;font:650 11px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap}
.tce-field-bar button:hover{background:rgba(255,248,232,.20)}
.tce-field-bar button.tce-del{background:rgba(220,68,68,.24);border-color:rgba(244,124,124,.55);color:#ffd4d4}
.tce-field-bar button.tce-del:hover{background:rgba(220,68,68,.42)}
.tce-field-bar button[hidden]{display:none !important}
.tce-drawer{position:fixed;right:16px;bottom:56px;z-index:2147483001;width:min(440px,calc(100vw - 32px));max-height:min(70vh,560px);display:flex;flex-direction:column;border-radius:12px;background:#131f1a;color:#ebf2ee;border:1px solid rgba(255,255,255,.16);box-shadow:0 16px 40px rgba(0,0,0,.5);font:13px/1.45 system-ui,-apple-system,sans-serif;overflow:hidden}
.tce-drawer[hidden]{display:none !important}
.tce-drawer-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.1);background:#182721}
.tce-drawer-head strong{font-size:13.5px;flex:1}
.tce-drawer-body{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px;flex:1}
.tce-drawer-foot{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid rgba(255,255,255,.1);background:#182721}
.tce-diff-card{padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09)}
.tce-diff-top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:5px}
.tce-diff-top code{font:600 11.5px/1.2 ui-monospace,monospace;color:#9be6be}
.tce-diff-old{font-size:12px;color:#d8a39b;text-decoration:line-through;white-space:pre-wrap;word-break:break-word;margin-bottom:3px}
.tce-diff-new{font-size:12px;color:#b8f0d0;white-space:pre-wrap;word-break:break-word}
`;

function ensureStyles(/** @type {Document} */ doc) {
  if (!doc?.head || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = INLINE_COPY_CSS;
  doc.head.append(style);
}

/**
 * Mount the owner/admin inline copy editor onto `root`.
 *
 * - Every `[data-copy="..."]` descendant inside `root` has its default raw text captured on mount
 *   and updated live whenever `refresh()` loads persisted overrides from `storage`.
 * - When `canEdit()` is true, renders an "Edit copy" toggle (inside `buttonHost` if supplied, else
 *   a floating bottom-right pill) plus a Changes diff drawer and per-field Restore / Remove toolbar.
 * @param {Element | null | undefined} root
 * @param {object} [options]
 * @param {() => unknown} [options.canEdit]
 * @param {CopyStorage | null} [options.storage] required
 * @param {CopyVars | (() => CopyVars | null | undefined) | null} [options.vars]
 * @param {Element | null} [options.buttonHost]
 * @param {(message: string, tone: 'ok' | 'warn' | 'info') => unknown} [options.onStatus]
 * @param {((payload: { format: string, exportedAt: string, overrides: CopyMap, diffs: CopyDiff[] }) => unknown) | null} [options.onExport]
 * @param {string} [options.label]
 */
export function mountInlineCopy(root, {
  canEdit = () => false,
  storage,
  vars = {},
  buttonHost = null,
  onStatus = () => {},
  onExport = null,
  label = 'Edit copy',
} = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') {
    throw new TypeError('mountInlineCopy requires a DOM root element');
  }
  if (!storage || typeof storage.load !== 'function') {
    throw new TypeError('mountInlineCopy requires a storage adapter with load()');
  }
  const page = root, store = storage;
  const doc = root.ownerDocument ?? globalThis.document;
  ensureStyles(doc);

  const stop = new AbortController();
  const defaults = /** @type {Map<string, string>} */ (new Map());
  let overrides = /** @type {CopyMap} */ ({});
  let editing = false;
  let focusedEl = /** @type {HTMLElement | null} */ (null);
  let preFocusRaw = '';
  const inflight = /** @type {Set<string>} */ (new Set());

  const resolveVars = () => (typeof vars === 'function' ? (vars() ?? {}) : (vars ?? {}));
  const copyElements = () => /** @type {HTMLElement[]} */ ([...page.querySelectorAll('[data-copy]')]);

  function captureDefaults() {
    for (const el of copyElements()) {
      const key = el.getAttribute('data-copy');
      if (!key || !COPY_KEY_RE.test(key)) continue;
      if (!defaults.has(key)) {
        const raw = extractRawCopy(el);
        defaults.set(key, raw);
        if (!el.hasAttribute('data-copy-raw')) el.setAttribute('data-copy-raw', raw);
      }
    }
  }

  function applyOne(/** @type {HTMLElement} */ el, /** @type {string} */ key) {
    if (el === doc.activeElement || inflight.has(key)) return;
    const base = defaults.get(key) ?? '';
    const hasOverride = Object.hasOwn(overrides, key) && overrides[key] !== base;
    const raw = hasOverride ? overrides[key] : base;
    const removed = !raw.trim();
    el.setAttribute('data-copy-raw', raw);
    if (hasOverride) el.setAttribute('data-copy-dirty', '1');
    else el.removeAttribute('data-copy-dirty');
    if (removed) el.setAttribute('data-copy-removed', '1');
    else el.removeAttribute('data-copy-removed');
    el.innerHTML = removed ? '' : renderCopyHtml(raw, resolveVars());
  }

  function applyAll() {
    captureDefaults();
    for (const el of copyElements()) {
      const key = el.getAttribute('data-copy');
      if (key && COPY_KEY_RE.test(key)) applyOne(el, key);
    }
    updateControls();
    positionFieldBar();
  }

  // --- Controls (Edit copy + Changes button) ---
  const ctrlWrap = doc.createElement('div');
  ctrlWrap.className = buttonHost ? 'tce-ctrl-wrap' : 'tce-ctrl-wrap tce-float-pill';
  ctrlWrap.hidden = true;

  const toggleBtn = doc.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'tce-ctrl-btn';
  toggleBtn.setAttribute('aria-pressed', 'false');
  toggleBtn.dataset.inlineCopyToggle = '1';
  toggleBtn.textContent = label;

  const diffBtn = doc.createElement('button');
  diffBtn.type = 'button';
  diffBtn.className = 'tce-ctrl-btn';
  diffBtn.hidden = true;
  diffBtn.dataset.inlineCopyDiff = '1';
  const diffLabel = doc.createElement('span');
  diffLabel.textContent = 'Changes';
  const diffCount = doc.createElement('span');
  diffCount.className = 'tce-ctrl-badge';
  diffCount.textContent = '0';
  diffBtn.append(diffLabel, diffCount);

  ctrlWrap.append(toggleBtn, diffBtn);
  if (buttonHost) buttonHost.append(ctrlWrap);
  else (doc.body ?? page).append(ctrlWrap);

  // --- Floating per-field bar ---
  const fieldBar = doc.createElement('div');
  fieldBar.className = 'tce-field-bar';
  fieldBar.hidden = true;
  const fieldKey = doc.createElement('span');
  fieldKey.className = 'tce-key';
  const fieldRestore = doc.createElement('button');
  fieldRestore.type = 'button';
  fieldRestore.textContent = 'Restore';
  const fieldRemove = doc.createElement('button');
  fieldRemove.type = 'button';
  fieldRemove.className = 'tce-del';
  fieldRemove.textContent = 'Remove';
  fieldBar.append(fieldKey, fieldRestore, fieldRemove);
  (doc.body ?? page).append(fieldBar);

  // --- Diff drawer ---
  const drawer = doc.createElement('aside');
  drawer.className = 'tce-drawer';
  drawer.setAttribute('aria-label', 'Copy edits');
  drawer.hidden = true;
  (doc.body ?? page).append(drawer);

  function positionFieldBar() {
    if (!editing || !focusedEl || !focusedEl.isConnected) {
      fieldBar.hidden = true;
      return;
    }
    const key = focusedEl.getAttribute('data-copy') ?? '';
    const base = defaults.get(key) ?? '';
    const current = Object.hasOwn(overrides, key) ? overrides[key] : base;
    fieldKey.textContent = key;
    fieldRestore.hidden = current === base;
    fieldRemove.hidden = !current.trim();
    fieldBar.hidden = false;
    const rect = focusedEl.getBoundingClientRect?.();
    if (!rect || (!rect.width && !rect.height)) return;
    const top = Math.max(8, rect.top - 36);
    const left = Math.max(8, Math.min(rect.left, (globalThis.innerWidth ?? 1200) - 280));
    fieldBar.style.top = `${Math.round(top)}px`;
    fieldBar.style.left = `${Math.round(left)}px`;
  }

  function buildExportPayload() {
    const diffs = diffCopyMaps(defaults, overrides);
    return {
      format: INLINE_COPY_FORMAT,
      exportedAt: new Date().toISOString(),
      overrides: normalizeCopyMap(overrides),
      diffs,
    };
  }

  function renderDrawer() {
    const diffs = diffCopyMaps(defaults, overrides);
    drawer.replaceChildren();
    const head = doc.createElement('div');
    head.className = 'tce-drawer-head';
    const title = doc.createElement('strong');
    title.textContent = `Copy overrides (${diffs.length})`;
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tce-ctrl-btn';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => { drawer.hidden = true; });
    head.append(title, closeBtn);

    const body = doc.createElement('div');
    body.className = 'tce-drawer-body';
    if (!diffs.length) {
      const empty = doc.createElement('p');
      empty.style.margin = '4px 0';
      empty.textContent = 'Click any highlighted text to edit inline. Supports **bold** and `code`. Edits save live for all visitors.';
      body.append(empty);
    } else {
      for (const item of diffs) {
        const card = doc.createElement('div');
        card.className = 'tce-diff-card';
        const top = doc.createElement('div');
        top.className = 'tce-diff-top';
        const code = doc.createElement('code');
        code.textContent = item.key;
        const undo = doc.createElement('button');
        undo.type = 'button';
        undo.className = 'tce-ctrl-btn';
        undo.textContent = 'Restore';
        undo.addEventListener('click', () => void resetKey(item.key));
        top.append(code, undo);
        const oldEl = doc.createElement('div');
        oldEl.className = 'tce-diff-old';
        oldEl.textContent = item.before || '(empty)';
        const newEl = doc.createElement('div');
        newEl.className = 'tce-diff-new';
        newEl.textContent = item.removed ? '(removed)' : item.after;
        card.append(top, oldEl, newEl);
        body.append(card);
      }
    }

    const foot = doc.createElement('div');
    foot.className = 'tce-drawer-foot';
    const exportBtn = doc.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'tce-ctrl-btn';
    exportBtn.textContent = 'Export JSON';
    exportBtn.disabled = diffs.length === 0;
    exportBtn.addEventListener('click', async () => {
      const payload = buildExportPayload();
      if (onExport) {
        await onExport(payload);
        return;
      }
      const text = JSON.stringify(payload, null, 2);
      try {
        await globalThis.navigator?.clipboard?.writeText(text);
        onStatus('Copied copy-overrides JSON to clipboard', 'ok');
      } catch {
        onStatus('Ready to export copy JSON', 'info');
      }
    });
    const resetAllBtn = doc.createElement('button');
    resetAllBtn.type = 'button';
    resetAllBtn.className = 'tce-ctrl-btn';
    resetAllBtn.textContent = 'Reset all';
    resetAllBtn.disabled = diffs.length === 0;
    resetAllBtn.addEventListener('click', () => void resetAll());
    foot.append(exportBtn, resetAllBtn);

    drawer.append(head, body, foot);
  }

  function updateControls() {
    const allowed = Boolean(canEdit());
    ctrlWrap.hidden = !allowed;
    if (!allowed && editing) setEditing(false);
    const diffs = diffCopyMaps(defaults, overrides);
    diffCount.textContent = String(diffs.length);
    diffBtn.hidden = !editing && diffs.length === 0;
    toggleBtn.textContent = editing ? 'Done editing' : label;
    toggleBtn.setAttribute('aria-pressed', String(editing));
    if (!drawer.hidden) renderDrawer();
  }

  async function commitKey(/** @type {string} */ key, /** @type {unknown} */ rawValue) {
    if (!canEdit() || !COPY_KEY_RE.test(key)) return;
    const base = defaults.get(key) ?? '';
    const nextValue = String(rawValue ?? '').replace(/\r\n/gu, '\n').trim();
    const prevValue = Object.hasOwn(overrides, key) ? overrides[key] : base;
    if (nextValue === prevValue) {
      for (const el of copyElements()) if (el.getAttribute('data-copy') === key) applyOne(el, key);
      return;
    }
    inflight.add(key);
    const prevOverrides = { ...overrides };
    if (nextValue === base) delete overrides[key];
    else overrides[key] = nextValue;
    try {
      if (nextValue === base) {
        if (typeof store.reset === 'function') await store.reset(key);
        else await store.save(overrides);
      } else if (typeof store.set === 'function') {
        await store.set(key, nextValue);
      } else {
        await store.save(overrides);
      }
      onStatus(nextValue === base ? `Restored ${key}` : `Saved ${key}`, 'ok');
    } catch (error) {
      overrides = prevOverrides;
      onStatus(/** @type {Error | null} */ (error)?.message ?? 'Could not save copy edit', 'warn');
    } finally {
      inflight.delete(key);
      applyAll();
    }
  }

  async function resetKey(/** @type {string} */ key) {
    await commitKey(key, defaults.get(key) ?? '');
  }

  async function resetAll() {
    if (!canEdit()) return;
    const prev = { ...overrides };
    overrides = {};
    try {
      if (typeof store.resetAll === 'function') await store.resetAll();
      else await store.save({});
      onStatus('Restored all default copy', 'ok');
    } catch (error) {
      overrides = prev;
      onStatus(/** @type {Error | null} */ (error)?.message ?? 'Could not reset copy', 'warn');
    } finally {
      applyAll();
    }
  }

  /** @returns {boolean} whether it is editing now */
  function setEditing(/** @type {unknown} */ next) {
    const enabled = Boolean(next) && Boolean(canEdit());
    if (enabled === editing) return editing;
    editing = enabled;
    page.classList.toggle('tce-editing', editing);
    for (const el of copyElements()) {
      if (editing) {
        el.setAttribute('contenteditable', 'plaintext-only');
        // Browsers without plaintext-only support fall back to contenteditable="true"
        if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true');
        el.setAttribute('spellcheck', 'true');
      } else {
        el.removeAttribute('contenteditable');
        el.removeAttribute('spellcheck');
      }
    }
    if (!editing) {
      focusedEl = null;
      fieldBar.hidden = true;
      drawer.hidden = true;
    }
    applyAll();
    return editing;
  }

  // --- DOM Event Handlers ---
  toggleBtn.addEventListener('click', () => setEditing(!editing), { signal: stop.signal });
  diffBtn.addEventListener('click', () => {
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) renderDrawer();
  }, { signal: stop.signal });

  fieldBar.addEventListener('mousedown', ev => ev.preventDefault(), { signal: stop.signal });
  fieldRestore.addEventListener('click', () => {
    const target = focusedEl;
    if (!target) return;
    const key = target.getAttribute('data-copy');
    target.blur?.();
    if (key) void resetKey(key);
  }, { signal: stop.signal });
  fieldRemove.addEventListener('click', () => {
    const target = focusedEl;
    if (!target) return;
    const key = target.getAttribute('data-copy');
    target.blur?.();
    if (key) void commitKey(key, '');
  }, { signal: stop.signal });

  // Prevent clicking buttons/links while editing copy inside them (so users can edit card titles/buttons cleanly).
  page.addEventListener('click', ev => {
    if (!editing) return;
    const target = ev.target instanceof Element ? ev.target.closest('[data-copy]') : null;
    if (!target || !page.contains(target)) return;
    const interactive = target.closest('button, a');
    if (interactive && page.contains(interactive) && !interactive.closest('.tce-ctrl-wrap, .tce-field-bar, .tce-drawer')) {
      ev.preventDefault();
      ev.stopPropagation();
      /** @type {HTMLElement} */ (target).focus?.();
    }
  }, { capture: true, signal: stop.signal });

  page.addEventListener('focusin', ev => {
    if (!editing) return;
    const target = ev.target instanceof Element ? ev.target.closest('[data-copy]') : null;
    if (!target || !page.contains(target)) return;
    focusedEl = /** @type {HTMLElement} */ (target);
    preFocusRaw = target.getAttribute('data-copy-raw') ?? extractRawCopy(target);
    target.textContent = preFocusRaw;
    positionFieldBar();
  }, { signal: stop.signal });

  page.addEventListener('focusout', ev => {
    if (!editing) return;
    const target = ev.target instanceof Element ? ev.target.closest('[data-copy]') : null;
    if (!target || !page.contains(target)) return;
    const key = target.getAttribute('data-copy');
    const edited = target.textContent ?? '';
    if (focusedEl === target) {
      focusedEl = null;
      fieldBar.hidden = true;
    }
    if (key) void commitKey(key, edited);
  }, { signal: stop.signal });

  page.addEventListener('keydown', event => {
    const ev = /** @type {KeyboardEvent} */ (event);
    if (!editing) return;
    const target = ev.target instanceof Element ? ev.target.closest('[data-copy]') : null;
    if (!target || !page.contains(target)) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      target.textContent = preFocusRaw;
      /** @type {HTMLElement} */ (target).blur?.();
    } else if (ev.key === 'Enter' && !ev.shiftKey && /^(?:H[1-6]|SPAN|STRONG|SMALL|BUTTON|A)$/u.test(target.tagName)) {
      ev.preventDefault();
      /** @type {HTMLElement} */ (target).blur?.();
    }
  }, { signal: stop.signal });

  globalThis.addEventListener?.('scroll', positionFieldBar, { capture: true, passive: true, signal: stop.signal });
  globalThis.addEventListener?.('resize', positionFieldBar, { passive: true, signal: stop.signal });

  captureDefaults();
  updateControls();

  async function refresh() {
    try {
      const loaded = await store.load();
      overrides = normalizeCopyMap(loaded);
    } catch { /* Keep previous copy if unavailable */ }
    applyAll();
    return overrides;
  }

  return Object.freeze({
    refresh,
    syncRole: updateControls,
    setEditing,
    isEditing: () => editing,
    getOverrides: () => ({ ...overrides }),
    getDefaults: () => Object.fromEntries(defaults),
    exportDiffs: buildExportPayload,
    destroy() {
      setEditing(false);
      stop.abort();
      ctrlWrap.remove();
      fieldBar.remove();
      drawer.remove();
    },
  });
}
