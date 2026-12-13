// SPDX-License-Identifier: MIT
/**
 * Pure portable codecs and validators for bidirectional Tendriller <-> chronolog-os protocols:
 * - `chronolog-view/v1`: declarative native HTML widget tree (metrics, tables, diffs, SVG, forms, buttons)
 */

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

export function isChronologView(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.format === VIEW_PROTOCOL_FORMAT &&
    value.root &&
    typeof value.root === 'object' &&
    VIEW_NODE_TYPES.has(value.root.type),
  );
}

/** Validate a `chronolog-view/v1` payload within safe rendering bounds. */
export function validateChronologView(doc) {
  if (!isChronologView(doc)) {
    return { ok: false, error: `Expected object with format="${VIEW_PROTOCOL_FORMAT}" and valid root node` };
  }
  let count = 0;
  const checkNode = (node, depth) => {
    if (!node || typeof node !== 'object') return 'Node must be an object';
    if (depth > MAX_VIEW_DEPTH) return 'View tree exceeds maximum nesting depth';
    if (++count > MAX_VIEW_NODES) return 'View tree exceeds maximum node count';
    if (typeof node.type !== 'string' || !VIEW_NODE_TYPES.has(node.type)) {
      return `Unsupported view node type: ${String(node.type)}`;
    }
    for (const key of ['text', 'title', 'code', 'markdown', 'svg', 'diff', 'label']) {
      if (node[key] !== undefined && typeof node[key] === 'string' && node[key].length > MAX_STRING_BYTES) {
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

/** Extract a `chronolog-view/v1` JSON object from tool stdout or a `proc.frame`. */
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

