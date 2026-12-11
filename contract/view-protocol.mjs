// SPDX-License-Identifier: MIT
/**
 * Pure portable codecs and validators for bidirectional Tendriller <-> chronolog-os protocols:
 * - `chronolog-view/v1`: declarative native HTML widget tree (metrics, tables, diffs, SVG, forms, buttons)
 * - `os.presence/v1`: ephemeral live human & agent presence signals over `session.signals`
 */

export const VIEW_PROTOCOL_FORMAT = 'chronolog-view/v1';
export const PRESENCE_SIGNAL_FORMAT = 'os.presence/v1';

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

/**
 * Deterministic pure-JS unified diff generator (LCS-based, bounded for browser/reducer safety).
 * Common leading and trailing lines are matched first, so the LCS table covers only the changed
 * middle. A middle too large for the table is shown whole (every old line removed, every new line
 * added): the diff is longer than a minimal one but never leaves out a change.
 */
export function computeUnifiedDiff(beforeText = '', afterText = '', { path = 'file', context = 3 } = {}) {
  const a = String(beforeText).replace(/\r\n/gu, '\n').split('\n');
  const b = String(afterText).replace(/\r\n/gu, '\n').split('\n');
  if (a.length === 1 && a[0] === '' && b.length === 1 && b[0] === '') return '';
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;
  const ops = [];
  for (let k = 0; k < prefix; k += 1) ops.push({ kind: ' ', line: a[k], aLine: k + 1, bLine: k + 1 });
  const aEnd = n - suffix;
  const bEnd = m - suffix;
  let i = prefix;
  let j = prefix;
  // Cap the DP table so huge rewrites stay fast on a browser main thread
  if ((aEnd - prefix) * (bEnd - prefix) > 400_000) {
    while (i < aEnd) { ops.push({ kind: '-', line: a[i], aLine: i + 1, bLine: j + 1 }); i += 1; }
    while (j < bEnd) { ops.push({ kind: '+', line: b[j], aLine: i + 1, bLine: j + 1 }); j += 1; }
  } else {
    const rows = aEnd - prefix;
    const cols = bEnd - prefix;
    const dp = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
    for (let r = rows - 1; r >= 0; r -= 1) {
      for (let c = cols - 1; c >= 0; c -= 1) {
        dp[r][c] = a[prefix + r] === b[prefix + c] ? dp[r + 1][c + 1] + 1 : Math.max(dp[r + 1][c], dp[r][c + 1]);
      }
    }
    while (i < aEnd && j < bEnd) {
      const r = i - prefix;
      const c = j - prefix;
      if (a[i] === b[j]) {
        ops.push({ kind: ' ', line: a[i], aLine: i + 1, bLine: j + 1 });
        i += 1; j += 1;
      } else if (dp[r + 1][c] >= dp[r][c + 1]) {
        ops.push({ kind: '-', line: a[i], aLine: i + 1, bLine: j + 1 });
        i += 1;
      } else {
        ops.push({ kind: '+', line: b[j], aLine: i + 1, bLine: j + 1 });
        j += 1;
      }
    }
    while (i < aEnd) { ops.push({ kind: '-', line: a[i], aLine: i + 1, bLine: j + 1 }); i += 1; }
    while (j < bEnd) { ops.push({ kind: '+', line: b[j], aLine: i + 1, bLine: j + 1 }); j += 1; }
  }
  for (let k = 0; k < suffix; k += 1) ops.push({ kind: ' ', line: a[aEnd + k], aLine: aEnd + k + 1, bLine: bEnd + k + 1 });

  const changedIdx = [];
  ops.forEach((op, idx) => { if (op.kind !== ' ') changedIdx.push(idx); });
  if (changedIdx.length === 0) return '';

  const out = [`--- a/${path}`, `+++ b/${path}`];
  let hunkStart = Math.max(0, changedIdx[0] - context);
  let hunkEnd = Math.min(ops.length - 1, changedIdx[0] + context);
  const emitHunk = (start, end) => {
    const slice = ops.slice(start, end + 1);
    const aStart = slice[0]?.aLine ?? 1;
    const bStart = slice[0]?.bLine ?? 1;
    const aCount = slice.filter(o => o.kind !== '+').length;
    const bCount = slice.filter(o => o.kind !== '-').length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.kind}${op.line}`);
  };
  for (let k = 1; k < changedIdx.length; k += 1) {
    const nextStart = Math.max(0, changedIdx[k] - context);
    const nextEnd = Math.min(ops.length - 1, changedIdx[k] + context);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      emitHunk(hunkStart, hunkEnd);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  emitHunk(hunkStart, hunkEnd);
  return out.join('\n');
}

/** Build a normalized `os.presence/v1` signal payload. */
export function makePresenceSignal({ from, label, kind = 'human', phase = 'idle', path = null, summary = '', branchId = null }) {
  return {
    format: PRESENCE_SIGNAL_FORMAT,
    from: String(from || '').slice(0, 64),
    label: String(label || from || 'peer').slice(0, 48),
    kind: kind === 'agent' ? 'agent' : 'human',
    phase: String(phase || 'idle').slice(0, 32),
    path: typeof path === 'string' && path ? path.slice(0, 256) : null,
    summary: String(summary || '').slice(0, 200),
    branchId: typeof branchId === 'string' && branchId ? branchId.slice(0, 64) : null,
    at: Date.now(),
  };
}
