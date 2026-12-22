// SPDX-License-Identifier: MIT
/**
 * Pure portable codecs and validators for bidirectional Tendriller <-> chronolog-os protocols:
 * - `chronolog-view/v1`: declarative native HTML widget tree (metrics, tables, diffs, SVG, forms, buttons)
 */

/**
 * A widget of a view. Fields other than `type` depend on it; the renderer checks each one it reads.
 * @typedef {{ readonly type: string, readonly children?: readonly ViewNode[], readonly [field: string]: unknown }} ViewNode
 */
/** @typedef {{ readonly format: 'chronolog-view/v1', readonly root: ViewNode, readonly [field: string]: unknown }} ChronologView */

export const VIEW_PROTOCOL_FORMAT = 'chronolog-view/v1';

export const VIEW_NODE_TYPES = Object.freeze(new Set([
  'stack',
  'row',
  'card',
  'heading',
  'text',
  'badge',
  'metrics',
  'table',
  'diff',
  'code',
  'markdown',
  'svg',
  'form',
  'button',
  'divider',
  'progress',
  'list',
]));

const MAX_VIEW_DEPTH = 16;
const MAX_VIEW_NODES = 400;
const MAX_STRING_BYTES = 128 * 1024;

/** Whether `value` is a view with a known root widget (its children are not checked). @param {unknown} value @returns {value is ChronologView} */
export function isChronologView(value) {
  if (!value || typeof value !== 'object') return false;
  const { format, root } = /** @type {{ format?: unknown, root?: { type?: unknown } | null }} */ (value);
  return Boolean(
    format === VIEW_PROTOCOL_FORMAT &&
    root &&
    typeof root === 'object' &&
    VIEW_NODE_TYPES.has(/** @type {string} */ (root.type)),
  );
}

/** Validate a `chronolog-view/v1` payload within safe rendering bounds. @param {unknown} doc @returns {{ ok: true, nodeCount: number } | { ok: false, error: string }} */
export function validateChronologView(doc) {
  if (!isChronologView(doc)) {
    return { ok: false, error: `Expected object with format="${VIEW_PROTOCOL_FORMAT}" and valid root node` };
  }
  let count = 0;
  /** @param {unknown} value @param {number} depth @returns {string | null} */
  const checkNode = (value, depth) => {
    if (!value || typeof value !== 'object') return 'Node must be an object';
    const node = /** @type {{ readonly [field: string]: unknown }} */ (value);
    if (depth > MAX_VIEW_DEPTH) return 'View tree exceeds maximum nesting depth';
    if (++count > MAX_VIEW_NODES) return 'View tree exceeds maximum node count';
    if (typeof node.type !== 'string' || !VIEW_NODE_TYPES.has(node.type)) {
      return `Unsupported view node type: ${String(node.type)}`;
    }
    for (const key of ['text', 'title', 'code', 'markdown', 'svg', 'diff', 'label']) {
      const text = node[key];
      if (typeof text === 'string' && text.length > MAX_STRING_BYTES) {
        return `Field "${key}" exceeds maximum string size`;
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const err = checkNode(child, depth + 1);
        if (err) return err;
      }
    }
    return null;
  };
  const err = checkNode(doc.root, 0);
  return err ? { ok: false, error: err } : { ok: true, nodeCount: count };
}

/** Extract a `chronolog-view/v1` JSON object from tool stdout or a `proc.frame`. @param {unknown} raw @returns {ChronologView | null} */
export function parseChronologViewFromOutput(raw) {
  if (isChronologView(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isChronologView(parsed)) return parsed;
    } catch {}
  }
  // Also support fenced or last-line JSON emission after normal CLI logs
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.includes(VIEW_PROTOCOL_FORMAT)) continue;
    try {
      const parsed = JSON.parse(line);
      if (isChronologView(parsed)) return parsed;
    } catch {}
  }
  return null;
}

