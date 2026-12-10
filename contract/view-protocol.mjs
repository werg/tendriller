// SPDX-License-Identifier: MIT
/**
 * Pure portable codecs and validators for bidirectional Tendriller <-> chronolog-os protocols:
 * - `chronolog-view/v1`: declarative native HTML widget tree (metrics, tables, diffs, SVG, forms, buttons)
 * - `chronolog-ui/v1`: structured UI navigation & notification intents emitted by OS tools/agents
 * - `os.presence/v1`: ephemeral live human & agent presence signals over `session.signals`
 */

export const VIEW_PROTOCOL_FORMAT = 'chronolog-view/v1';
export const UI_INTENT_FORMAT = 'chronolog-ui/v1';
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

/** Deterministic pure-JS unified diff generator (LCS-based, bounded for browser/reducer safety). */
export function computeUnifiedDiff(beforeText = '', afterText = '', { path = 'file', context = 3 } = {}) {
  const a = String(beforeText).replace(/\r\n/gu, '\n').split('\n');
  const b = String(afterText).replace(/\r\n/gu, '\n').split('\n');
  if (a.length === 1 && a[0] === '' && b.length === 1 && b[0] === '') return '';
  const n = a.length;
  const m = b.length;
  // Cap DP table for huge files to stay fast in browser main thread
  if (n * m > 400_000) {
    const out = [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${n} +1,${m} @@`];
    for (const line of a.slice(0, 80)) out.push(`-${line}`);
    for (const line of b.slice(0, 80)) out.push(`+${line}`);
    return out.join('\n');
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i], aLine: i + 1, bLine: j + 1 });
      i += 1; j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: '-', line: a[i], aLine: i + 1, bLine: j + 1 });
      i += 1;
    } else {
      ops.push({ kind: '+', line: b[j], aLine: i + 1, bLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) { ops.push({ kind: '-', line: a[i], aLine: i + 1, bLine: j + 1 }); i += 1; }
  while (j < m) { ops.push({ kind: '+', line: b[j], aLine: i + 1, bLine: j + 1 }); j += 1; }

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
