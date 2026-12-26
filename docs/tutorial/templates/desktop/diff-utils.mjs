// SPDX-License-Identifier: MIT
/**
 * Pure UX utilities shared across Files, Live Preview, Terminal, and Time Travel:
 * - Compact line-by-line unified diff (`diffLines`)
 * - `path:line:col` parsing (`parseFileLocation`)
 * - Compiler/Oxc build error location extraction (`extractBuildErrorLocation`)
 * - Bash-style longest common prefix (`longestCommonPrefix`)
 */

/** @typedef {{ type: 'ctx' | 'add' | 'del', text: string, oldLine: number | null, newLine: number | null }} DiffRow */

/**
 * Compute a unified line diff between `beforeText` and `afterText`.
 * Uses exact LCS up to `maxLines` per side (with a fast prefix/suffix trim so large files with
 * small edits still diff accurately and instantaneously).
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ context?: number, maxLines?: number }} [options]
 */
export function diffLines(beforeText, afterText, { context = 3, maxLines = 450 } = {}) {
  const a = String(beforeText ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const b = String(afterText ?? '').replace(/\r\n?/gu, '\n').split('\n');
  if (a.length === 1 && a[0] === '' && b.length === 1 && b[0] === '') {
    return { rows: /** @type {DiffRow[]} */ ([]), added: 0, removed: 0, truncated: false };
  }

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < (a.length - prefix)
    && suffix < (b.length - prefix)
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  /** @type {DiffRow[]} */
  const full = [];
  for (let i = 0; i < prefix; i++) {
    full.push({ type: 'ctx', text: a[i], oldLine: i + 1, newLine: i + 1 });
  }

  let truncated = false;
  if (aMid.length === 0 && bMid.length === 0) {
    // Identical
  } else if (aMid.length <= maxLines && bMid.length <= maxLines) {
    const m = aMid.length, n = bMid.length;
    const width = n + 1;
    const dp = new Uint16Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * width, nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j--) {
        dp[row + j] = aMid[i] === bMid[j]
          ? dp[nextRow + j + 1] + 1
          : Math.max(dp[nextRow + j], dp[row + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        full.push({ type: 'ctx', text: aMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++; j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        full.push({ type: 'del', text: aMid[i], oldLine: prefix + i + 1, newLine: null });
        i++;
      } else {
        full.push({ type: 'add', text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) { full.push({ type: 'del', text: aMid[i], oldLine: prefix + i + 1, newLine: null }); i++; }
    while (j < n) { full.push({ type: 'add', text: bMid[j], oldLine: null, newLine: prefix + j + 1 }); j++; }
  } else {
    truncated = true;
    for (let i = 0; i < aMid.length; i++) full.push({ type: 'del', text: aMid[i], oldLine: prefix + i + 1, newLine: null });
    for (let j = 0; j < bMid.length; j++) full.push({ type: 'add', text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
  }

  for (let i = 0; i < suffix; i++) {
    const oldIdx = a.length - suffix + i;
    const newIdx = b.length - suffix + i;
    full.push({ type: 'ctx', text: a[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  let added = 0, removed = 0;
  /** @type {boolean[]} */
  const keep = new Array(full.length).fill(false);
  for (let i = 0; i < full.length; i++) {
    if (full[i].type === 'add') added++;
    else if (full[i].type === 'del') removed++;
    if (full[i].type !== 'ctx') {
      const from = Math.max(0, i - context);
      const to = Math.min(full.length - 1, i + context);
      for (let k = from; k <= to; k++) keep[k] = true;
    }
  }
  const rows = full.filter((_, idx) => keep[idx]);
  return { rows, added, removed, truncated };
}

/**
 * Parse a file path with optional `:line` or `:line:col` suffix.
 * @param {string} raw
 * @returns {{ path: string, line: number | null, col: number | null }}
 */
export function parseFileLocation(raw) {
  const trimmed = String(raw ?? '').trim();
  const match = /^(.+?):(\d+)(?::(\d+))?$/u.exec(trimmed);
  if (!match) return { path: trimmed, line: null, col: null };
  const line = Number(match[2]);
  const col = match[3] ? Number(match[3]) : null;
  return {
    path: match[1],
    line: Number.isInteger(line) && line >= 1 ? line : null,
    col: col !== null && Number.isInteger(col) && col >= 1 ? col : null,
  };
}

/**
 * Extract the first actionable file/line location from a compiler/Oxc/esbuild error message.
 * @param {string | null | undefined} detail
 * @param {string} [defaultDir]
 * @returns {{ path: string, line: number, col: number } | null}
 */
export function extractBuildErrorLocation(detail, defaultDir = '/shared/app') {
  const text = String(detail ?? '');
  if (!text) return null;
  const base = String(defaultDir || '/shared/app').replace(/\/+$/u, '');
  // Match absolute VFS paths (/mnt/shared/..., /shared/..., /src/...) or relative filenames with :line(:col)
  const patterns = [
    /(?:\/mnt)?(\/(?:src|shared|home)\/[A-Za-z0-9._/@-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/u,
    /(?:^|[\s([,])((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:tsx?|jsx?|mjs|cjs|html|css|json)):(\d+)(?::(\d+))?/mu,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const rawPath = m[1];
    const line = Number(m[2]);
    const col = m[3] ? Number(m[3]) : 1;
    if (!Number.isInteger(line) || line < 1) continue;
    const path = rawPath.startsWith('/') ? rawPath : `${base}/${rawPath.replace(/^\.\//u, '')}`;
    return { path, line, col: Number.isInteger(col) && col >= 1 ? col : 1 };
  }
  return null;
}

/**
 * Compute the longest common prefix across non-empty completion strings (for bash-style Tab completion).
 * @param {readonly string[]} items
 * @returns {string}
 */
export function longestCommonPrefix(items) {
  if (!items || items.length === 0) return '';
  let prefix = String(items[0]);
  for (let i = 1; i < items.length; i++) {
    const s = String(items[i]);
    let k = 0;
    const max = Math.min(prefix.length, s.length);
    while (k < max && prefix.charCodeAt(k) === s.charCodeAt(k)) k++;
    prefix = prefix.slice(0, k);
    if (!prefix) break;
  }
  return prefix;
}
