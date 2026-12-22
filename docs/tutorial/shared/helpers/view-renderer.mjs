// SPDX-License-Identifier: MIT
/**
 * Safe, zero-dependency native HTML renderer for `chronolog-view/v1`.
 *
 * Lets Wasm tools, shell pipelines, proc-tree apps, and coding agents emit rich, accessible
 * native HTML dashboards (metrics, sortable tables, colored unified diffs, forms, SVG charts,
 * markdown, code blocks, and action buttons) without painting Canvas pixels.
 */

import { renderMarkdown as renderFullMarkdown, MARKDOWN_STYLE } from './markdown.mjs';
import { useStyle } from '../ui/foundation.mjs';

const STYLE_ID = 'chronolog-view-v1-styles';

// Every colour is a --ds-* token (installed by useStyle), so a view matches the page around it in light and dark.
const DEFAULT_CSS = `
.cview { display: flex; flex-direction: column; gap: .6rem; color: var(--ds-ink); font: 13px/1.5 var(--ds-font); }
.cview-stack { display: flex; flex-direction: column; gap: .5rem; min-width: 0; }
.cview-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; min-width: 0; }
.cview-card { background: var(--ds-surface); border: 1px solid var(--ds-line); border-radius: var(--ds-r); box-shadow: var(--ds-shadow-sm); padding: .7rem .8rem; display: flex; flex-direction: column; gap: .45rem; }
.cview-card .cview-card { background: var(--ds-surface-2); border-color: transparent; box-shadow: none; }
.cview-card-title { font-weight: 650; font-size: 13.5px; color: var(--ds-ink); margin: 0; }
.cview-heading { margin: 0; font-weight: 650; letter-spacing: -.01em; color: var(--ds-ink); }
.cview-text { margin: 0; color: var(--ds-ink); white-space: pre-wrap; }
.cview-text.muted { color: var(--ds-muted); font-size: 12px; }
.cview-badge { display: inline-flex; align-items: center; padding: .1rem .5rem; border-radius: 999px; font: 500 11.5px/1.35 var(--ds-font); background: var(--ds-surface-2); color: var(--ds-muted); }
.cview-badge.ok { background: var(--ds-ok-soft); color: var(--ds-ok); }
.cview-badge.warn { background: var(--ds-warn-soft); color: var(--ds-warn); }
.cview-badge.error { background: var(--ds-danger-soft); color: var(--ds-danger); }
.cview-badge.info { background: var(--ds-info-soft); color: var(--ds-info); }
.cview-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: .45rem; }
.cview-metric { background: var(--ds-surface-2); border-radius: var(--ds-r-sm); padding: .5rem .65rem; display: flex; flex-direction: column; gap: .12rem; }
.cview-metric-label { font-size: 12px; color: var(--ds-muted); }
.cview-metric-value { font: 650 17px/1.2 var(--ds-font); font-variant-numeric: tabular-nums; letter-spacing: -.01em; color: var(--ds-ink); }
.cview-metric-delta { font: 500 11.5px/1.2 var(--ds-font); font-variant-numeric: tabular-nums; color: var(--ds-ok); }
.cview-table-wrap { overflow: auto; border: 1px solid var(--ds-line); border-radius: var(--ds-r-sm); }
.cview-table { width: 100%; border-collapse: collapse; font: 12px/1.45 var(--ds-mono); }
.cview-table th, .cview-table td { text-align: left; padding: .4rem .6rem; border-bottom: 1px solid var(--ds-line); white-space: nowrap; }
.cview-table th { background: var(--ds-surface-2); color: var(--ds-muted); font: 600 12px/1.45 var(--ds-font); cursor: pointer; user-select: none; }
.cview-table th:hover { color: var(--ds-ink); }
.cview-table tr:last-child td { border-bottom: none; }
.cview-code, .cview-diff { margin: 0; padding: .6rem .7rem; background: var(--ds-surface-2); color: var(--ds-ink); border-radius: var(--ds-r-sm); overflow: auto; font: 12px/1.5 var(--ds-mono); }
.cview-diff-line { display: block; white-space: pre; }
.cview-diff-add { background: var(--ds-ok-soft); color: var(--ds-ok); }
.cview-diff-del { background: var(--ds-danger-soft); color: var(--ds-danger); }
.cview-diff-hunk { color: var(--ds-info); }
.cview-diff-meta { color: var(--ds-muted); font-weight: 600; }
.cview-svg { background: var(--ds-surface-2); border-radius: var(--ds-r-sm); padding: .4rem; overflow: auto; }
.cview-svg svg { display: block; max-width: 100%; height: auto; }
.cview-form { display: flex; flex-wrap: wrap; align-items: end; gap: .45rem; }
.cview-field { display: flex; flex-direction: column; gap: .18rem; min-width: 120px; }
.cview-field label { font-size: 12px; color: var(--ds-muted); }
.cview-divider { border: 0; border-top: 1px solid var(--ds-line); margin: .2rem 0; width: 100%; }
.cview-progress { height: 6px; border-radius: 999px; background: var(--ds-surface-3); overflow: hidden; }
.cview-progress-bar { height: 100%; background: var(--ds-accent); border-radius: inherit; transition: width .15s; }
.cview-list { margin: 0; padding-left: 1.15rem; display: grid; gap: .2rem; }
`;

function ensureStyles(/** @type {Document} */ doc) {
  if (!doc?.head) return;
  useStyle(STYLE_ID, `${DEFAULT_CSS}\n${MARKDOWN_STYLE}`, doc);
}

const SAFE_SVG_TAGS = new Set([
  'svg', 'g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan', 'title', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath',
]);
const svgCache = /** @type {Map<string, Node>} */ (new Map());
const MAX_SVG_CACHE = 32;

/** Sanitize an SVG string into safe DOM nodes (no scripts, foreignObject, or event handlers). */
function parseSafeSvg(/** @type {unknown} */ svgText, /** @type {Document} */ doc) {
  if (typeof DOMParser === 'undefined') return null;
  const raw = String(svgText);
  const canCache = typeof document !== 'undefined' && doc === document;
  if (canCache) {
    const hit = svgCache.get(raw);
    if (hit) {
      svgCache.delete(raw);
      svgCache.set(raw, hit);
      return hit.cloneNode(true);
    }
  }
  const parsed = new DOMParser().parseFromString(raw, 'image/svg+xml');
  const root = parsed.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) return null;
  const clean = (/** @type {Element} */ el) => {
    const tag = el.tagName.toLowerCase();
    if (!SAFE_SVG_TAGS.has(tag)) return null;
    const out = doc.createElementNS('http://www.w3.org/2000/svg', el.tagName);
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) continue;
      if ((name === 'href' || name === 'xlink:href') && /^\s*(javascript|data):/iu.test(attr.value)) continue;
      out.setAttribute(attr.name, attr.value);
    }
    for (const child of [...el.childNodes]) {
      if (child.nodeType === 3) {
        out.appendChild(doc.createTextNode(child.textContent ?? ''));
      } else if (child.nodeType === 1) {
        const cleaned = clean(/** @type {Element} */ (child));
        if (cleaned) out.appendChild(cleaned);
      }
    }
    return out;
  };
  const cleaned = clean(root);
  if (canCache && cleaned) {
    if (svgCache.size >= MAX_SVG_CACHE) svgCache.delete(/** @type {string} the cache is full, so it has a first */ (svgCache.keys().next().value));
    svgCache.set(raw, cleaned.cloneNode(true));
  }
  return cleaned;
}

function renderSimpleMarkdown(/** @type {unknown} */ text, /** @type {Document} */ doc) {
  const wrap = doc.createElement('div');
  wrap.className = 'cview-stack';
  if (typeof document !== 'undefined' && doc === document) {
    wrap.appendChild(renderFullMarkdown(String(text ?? '')));
    return wrap;
  }
  const p = doc.createElement('p');
  p.className = 'cview-text';
  p.textContent = String(text ?? '');
  wrap.appendChild(p);
  return wrap;
}

/**
 * A node of a `chronolog-view/v1` document. A program wrote it, so each field is read as text,
 * a number or a list whatever it holds.
 * @typedef {object} ViewNode
 * @property {string} type
 * @property {readonly ViewNode[]} [children]
 * @property {unknown} [title]
 * @property {unknown} [level]
 * @property {unknown} [text]
 * @property {string} [tone]
 * @property {unknown} [label]
 * @property {readonly (string | { label?: unknown, value?: unknown, delta?: unknown, text?: unknown })[]} [items]
 * @property {readonly (string | { key?: string, label?: unknown })[]} [columns]
 * @property {readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[]} [rows]
 * @property {unknown} [diff]
 * @property {unknown} [code]
 * @property {unknown} [markdown]
 * @property {unknown} [svg]
 * @property {string} [variant]
 * @property {unknown} [action]
 * @property {Readonly<Record<string, unknown>>} [payload]
 * @property {boolean} [disabled]
 * @property {readonly ViewField[]} [fields]
 * @property {unknown} [submitLabel]
 * @property {unknown} [value]
 */
/** @typedef {{ name?: unknown, label?: unknown, kind?: string, value?: unknown, placeholder?: unknown, options?: readonly (string | { value?: unknown, label?: unknown })[] }} ViewField */
/** @typedef {{ format: 'chronolog-view/v1', root: ViewNode }} ViewDocument */
/** A button or a form of the view was used. @typedef {{ action: string, values?: Record<string, string>, payload: Readonly<Record<string, unknown>> }} ViewAction */
/** @typedef {((action: ViewAction) => unknown) | null} ViewActionHandler */
/** @typedef {Map<string, { sortCol: number, sortAsc: boolean }>} TableSorts */

/**
 * @param {ViewNode | null | undefined} node
 * @param {{ doc: Document, onAction: ViewActionHandler, tableSorts: TableSorts }} options
 * @returns {Node}
 */
function renderNode(node, { doc, onAction, tableSorts }) {
  if (!node || typeof node !== 'object') return doc.createTextNode('');
  const type = node.type;

  if (type === 'stack' || type === 'row') {
    const el = doc.createElement('div');
    el.className = type === 'stack' ? 'cview-stack' : 'cview-row';
    for (const child of node.children ?? []) el.appendChild(renderNode(child, { doc, onAction, tableSorts }));
    return el;
  }

  if (type === 'card') {
    const el = doc.createElement('section');
    el.className = 'cview-card';
    if (node.title) {
      const h = doc.createElement('h4');
      h.className = 'cview-card-title';
      h.textContent = String(node.title);
      el.appendChild(h);
    }
    for (const child of node.children ?? []) el.appendChild(renderNode(child, { doc, onAction, tableSorts }));
    return el;
  }

  if (type === 'heading') {
    const level = Math.max(2, Math.min(5, Number(node.level) || 3));
    const el = doc.createElement(`h${level}`);
    el.className = 'cview-heading';
    el.textContent = String(node.text ?? '');
    return el;
  }

  if (type === 'text') {
    const el = doc.createElement('p');
    el.className = `cview-text${node.tone === 'muted' ? ' muted' : ''}`;
    el.textContent = String(node.text ?? '');
    return el;
  }

  if (type === 'badge') {
    const el = doc.createElement('span');
    const tone = ['ok', 'warn', 'error', 'info'].includes(/** @type {string} */ (node.tone)) ? ` ${node.tone}` : '';
    el.className = `cview-badge${tone}`;
    el.textContent = String(node.text ?? node.label ?? '');
    return el;
  }

  if (type === 'metrics') {
    const el = doc.createElement('div');
    el.className = 'cview-metrics';
    for (const item of /** @type {readonly { label?: unknown, value?: unknown, delta?: unknown }[]} */ (node.items ?? [])) {
      const box = doc.createElement('div');
      box.className = 'cview-metric';
      const lbl = doc.createElement('span');
      lbl.className = 'cview-metric-label';
      lbl.textContent = String(item.label ?? '');
      const val = doc.createElement('span');
      val.className = 'cview-metric-value';
      val.textContent = String(item.value ?? '');
      box.append(lbl, val);
      if (item.delta !== undefined && item.delta !== null && item.delta !== '') {
        const d = doc.createElement('span');
        d.className = 'cview-metric-delta';
        d.textContent = String(item.delta);
        box.appendChild(d);
      }
      el.appendChild(box);
    }
    return el;
  }

  if (type === 'table') {
    const wrap = doc.createElement('div');
    wrap.className = 'cview-table-wrap';
    const table = doc.createElement('table');
    table.className = 'cview-table';
    const cols = Array.isArray(node.columns) ? node.columns : [];
    const rows = Array.isArray(node.rows) ? [...node.rows] : [];
    const tableKey = cols.map(c => (typeof c === 'string' ? c : String(c?.key ?? c?.label ?? ''))).join('|');
    const savedSort = tableSorts?.get(tableKey);
    let sortCol = savedSort && savedSort.sortCol < cols.length ? savedSort.sortCol : -1;
    let sortAsc = savedSort ? savedSort.sortAsc : true;

    const thead = doc.createElement('thead');
    const trHead = doc.createElement('tr');
    const tbody = doc.createElement('tbody');

    const drawRows = () => {
      const sorted = [...rows];
      if (sortCol >= 0) {
        const colDef = cols[sortCol];
        const key = typeof colDef === 'string' ? colDef : colDef?.key;
        sorted.sort((ra, rb) => {
          const va = Array.isArray(ra) ? ra[sortCol] : /** @type {Readonly<Record<string, unknown>>} */ (ra)?.[/** @type {string} */ (key)];
          const vb = Array.isArray(rb) ? rb[sortCol] : /** @type {Readonly<Record<string, unknown>>} */ (rb)?.[/** @type {string} */ (key)];
          const na = Number(va), nb = Number(vb);
          const cmp = Number.isFinite(na) && Number.isFinite(nb) && String(va).trim() !== '' && String(vb).trim() !== ''
            ? na - nb
            : String(va ?? '').localeCompare(String(vb ?? ''));
          return sortAsc ? cmp : -cmp;
        });
      }
      tbody.replaceChildren(...sorted.map(r => {
        const tr = doc.createElement('tr');
        cols.forEach((col, idx) => {
          const td = doc.createElement('td');
          const key = typeof col === 'string' ? col : col?.key;
          const v = Array.isArray(r) ? r[idx] : /** @type {Readonly<Record<string, unknown>>} */ (r)?.[/** @type {string} */ (key)];
          td.textContent = v === undefined || v === null ? '' : String(v);
          tr.appendChild(td);
        });
        return tr;
      }));
    };

    cols.forEach((col, idx) => {
      const th = doc.createElement('th');
      th.textContent = typeof col === 'string' ? col : String(col?.label ?? col?.key ?? '');
      th.onclick = () => {
        if (sortCol === idx) sortAsc = !sortAsc;
        else { sortCol = idx; sortAsc = true; }
        tableSorts?.set(tableKey, { sortCol, sortAsc });
        drawRows();
      };
      trHead.appendChild(th);
    });
    thead.appendChild(trHead);
    table.append(thead, tbody);
    drawRows();
    wrap.appendChild(table);
    return wrap;
  }

  if (type === 'diff') {
    const pre = doc.createElement('pre');
    pre.className = 'cview-diff';
    const text = String(node.diff ?? node.text ?? '');
    for (const line of text.split('\n')) {
      const span = doc.createElement('span');
      let cls = 'cview-diff-line';
      if (line.startsWith('+++') || line.startsWith('---')) cls += ' cview-diff-meta';
      else if (line.startsWith('@@')) cls += ' cview-diff-hunk';
      else if (line.startsWith('+')) cls += ' cview-diff-add';
      else if (line.startsWith('-')) cls += ' cview-diff-del';
      span.className = cls;
      span.textContent = line;
      pre.appendChild(span);
    }
    return pre;
  }

  if (type === 'code') {
    const pre = doc.createElement('pre');
    pre.className = 'cview-code';
    pre.textContent = String(node.code ?? node.text ?? '');
    return pre;
  }

  if (type === 'markdown') {
    return renderSimpleMarkdown(node.markdown ?? node.text ?? '', doc);
  }

  if (type === 'svg') {
    const wrap = doc.createElement('div');
    wrap.className = 'cview-svg';
    const safe = parseSafeSvg(node.svg ?? '', doc);
    if (safe) wrap.appendChild(safe);
    else wrap.textContent = '(invalid SVG)';
    return wrap;
  }

  if (type === 'button') {
    const btn = doc.createElement('button');
    btn.type = 'button';
    if (node.variant === 'primary') btn.className = 'primary';
    if (node.action) btn.dataset.viewAction = String(node.action);
    btn.textContent = String(node.label ?? node.action ?? 'Run');
    btn.disabled = Boolean(node.disabled);
    btn.onclick = () => {
      if (onAction && node.action) void onAction({ action: String(node.action), payload: node.payload ?? {} });
    };
    return btn;
  }

  if (type === 'form') {
    const form = doc.createElement('form');
    form.className = 'cview-form';
    const controls = /** @type {Map<string, HTMLInputElement | HTMLSelectElement>} */ (new Map());
    for (const field of node.fields ?? []) {
      const wrap = doc.createElement('div');
      wrap.className = 'cview-field';
      const lbl = doc.createElement('label');
      lbl.textContent = String(field.label ?? field.name ?? '');
      let input;
      if (field.kind === 'select') {
        input = doc.createElement('select');
        for (const opt of field.options ?? []) {
          const o = doc.createElement('option');
          o.value = typeof opt === 'string' ? opt : String(opt.value ?? '');
          o.textContent = typeof opt === 'string' ? opt : String(opt.label ?? opt.value ?? '');
          if (String(field.value ?? '') === o.value) o.selected = true;
          input.appendChild(o);
        }
      } else {
        input = doc.createElement('input');
        input.type = field.kind === 'number' ? 'number' : 'text';
        input.placeholder = String(field.placeholder ?? '');
        input.value = field.value !== undefined && field.value !== null ? String(field.value) : '';
      }
      input.name = String(field.name ?? '');
      controls.set(input.name, input);
      wrap.append(lbl, input);
      form.appendChild(wrap);
    }
    const submit = doc.createElement('button');
    submit.type = 'submit';
    submit.className = 'primary';
    submit.textContent = String(node.submitLabel ?? 'Submit');
    form.appendChild(submit);
    form.onsubmit = event => {
      event.preventDefault();
      const values = /** @type {Record<string, string>} */ ({});
      for (const [k, ctrl] of controls.entries()) values[k] = ctrl.value;
      if (onAction && node.action) void onAction({ action: String(node.action), values, payload: { ...(node.payload ?? {}), ...values } });
    };
    return form;
  }

  if (type === 'progress') {
    const outer = doc.createElement('div');
    outer.className = 'cview-progress';
    const inner = doc.createElement('div');
    inner.className = 'cview-progress-bar';
    const pct = Math.max(0, Math.min(100, Number(node.value) || 0));
    inner.style.width = `${pct}%`;
    outer.appendChild(inner);
    return outer;
  }

  if (type === 'list') {
    const ul = doc.createElement('ul');
    ul.className = 'cview-list';
    for (const item of node.items ?? []) {
      const li = doc.createElement('li');
      li.textContent = typeof item === 'string' ? item : String(item?.text ?? '');
      ul.appendChild(li);
    }
    return ul;
  }

  if (type === 'divider') {
    const hr = doc.createElement('hr');
    hr.className = 'cview-divider';
    return hr;
  }

  return doc.createTextNode('');
}

/**
 * Mount a reactive `chronolog-view/v1` renderer inside `container`.
 * Returns `{ update(viewDoc), destroy() }`.
 *
 * @param {HTMLElement} container
 * @param {{ onAction?: ViewActionHandler }} [options]
 */
export function createChronologView(container, { onAction = null } = {}) {
  const doc = container.ownerDocument ?? document;
  ensureStyles(doc);
  const rootEl = doc.createElement('div');
  rootEl.className = 'cview';
  container.replaceChildren(rootEl);
  const tableSorts = /** @type {TableSorts} */ (new Map());
  let lastDocRef = /** @type {unknown} */ (null);
  let lastDocJson = /** @type {string | null} */ (null);

  return {
    el: rootEl,
    update(/** @type {unknown} */ input) {
      const viewDoc = /** @type {Partial<ViewDocument> | null | undefined} */ (input);
      if (!viewDoc || viewDoc.format !== 'chronolog-view/v1' || !viewDoc.root) {
        if (lastDocJson !== '') {
          lastDocRef = null;
          lastDocJson = '';
          rootEl.replaceChildren();
        }
        return;
      }
      if (viewDoc === lastDocRef) return;
      let serialized = null;
      try { serialized = JSON.stringify(viewDoc); } catch {}
      if (serialized !== null && serialized === lastDocJson) {
        lastDocRef = viewDoc;
        return;
      }
      lastDocRef = viewDoc;
      lastDocJson = serialized;
      const prevScrollTop = container.scrollTop;
      const active = doc.activeElement;
      const focused = /** @type {Partial<HTMLInputElement> & Element | null} */ (active);
      const activeName = focused && rootEl.contains(focused) && focused.getAttribute?.('name')
        ? {
            name: /** @type {string} */ (focused.getAttribute('name')),
            value: 'value' in focused ? focused.value ?? null : null,
            selStart: focused.selectionStart ?? null,
            selEnd: focused.selectionEnd ?? null,
          }
        : null;
      const rendered = renderNode(viewDoc.root, { doc, onAction, tableSorts });
      rootEl.replaceChildren(rendered);
      if (activeName) {
        const target = /** @type {HTMLInputElement | null} */ (rootEl.querySelector(`[name="${CSS?.escape ? CSS.escape(activeName.name) : activeName.name}"]`));
        if (target && typeof target.focus === 'function') {
          if (activeName.value !== null && 'value' in target && !target.value) target.value = activeName.value;
          target.focus({ preventScroll: true });
          if (activeName.selStart !== null && typeof target.setSelectionRange === 'function') {
            try { target.setSelectionRange(activeName.selStart, activeName.selEnd ?? activeName.selStart); } catch {}
          }
        }
      }
      container.scrollTop = prevScrollTop;
    },
    destroy() {
      lastDocRef = null;
      lastDocJson = null;
      tableSorts.clear();
      rootEl.replaceChildren();
    },
  };
}
