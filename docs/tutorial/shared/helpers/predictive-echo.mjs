// SPDX-License-Identifier: MIT
/**
 * Mosh-style 0ms local predictive echo engine for Chronolog OS browser terminals.
 *
 * Predicts printable ASCII input and Backspace synchronously before the Worker Wasm
 * transition or signed log round-trip settles, then reconciles cleanly against the
 * authoritative guest stream. Automatically suppresses prediction when:
 * - the TTY is non-echo (passwords) or raw (handled separately via grid mode),
 * - the alternate screen buffer is active,
 * - a line-committing key (Enter / Ctrl+C / Ctrl+D) is awaiting guest confirmation, or
 * - consecutive predictions diverged from guest output (adaptive mismatch backoff,
 *   resetting automatically on the next guest newline).
 */

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/u;
export const PREDICT_STYLE_ON = '\x1b[2;4m';
export const PREDICT_STYLE_OFF = '\x1b[22;24m';

export function createPredictiveEcho({ styled = false, maxMismatches = 2 } = {}) {
  let lineEcho = '';
  let editableChars = 0;
  let waitingForLine = false;
  let hasUnreconciledEcho = false;
  let consecutiveMismatches = 0;

  function isSuppressed() {
    return consecutiveMismatches >= maxMismatches;
  }

  function predictLine(data, { tty = null, isAlternate = false } = {}) {
    if (!data || typeof data !== 'string') return null;
    if (!tty?.echo || tty.raw || waitingForLine || isAlternate || isSuppressed()) return null;
    let rawBytes;
    let displayBytes;
    if (PRINTABLE_ASCII_RE.test(data)) {
      rawBytes = data;
      displayBytes = styled ? `${PREDICT_STYLE_ON}${data}${PREDICT_STYLE_OFF}` : data;
      editableChars += data.length;
    } else if (data === '\x7f' && editableChars > 0) {
      rawBytes = '\b \b';
      displayBytes = '\b \b';
      editableChars--;
    } else {
      return null;
    }
    lineEcho += rawBytes;
    hasUnreconciledEcho = true;
    return { rawBytes, displayBytes };
  }

  function predictGrid(data, { cx = 0, cy = 0, cols = 80, rows = 24, predictMinCol = 0 } = {}) {
    if (!data || typeof data !== 'string' || isSuppressed()) return null;
    if (rows >= 4 && cy >= rows - 2 && predictMinCol === 0) return null;
    if (PRINTABLE_ASCII_RE.test(data)) {
      if (cx + data.length >= cols) return null;
      hasUnreconciledEcho = true;
      const body = styled ? `${PREDICT_STYLE_ON}${data}${PREDICT_STYLE_OFF}` : data;
      return { displayBytes: `\x1b[${data.length}@${body}` };
    }
    if (data === '\x7f' || data === '\b') {
      if (cx <= predictMinCol) return null;
      hasUnreconciledEcho = true;
      return { displayBytes: '\b\x1b[P' };
    }
    if (data === '\x1b[D') {
      if (cx <= predictMinCol) return null;
      hasUnreconciledEcho = true;
      return { displayBytes: '\x1b[D' };
    }
    if (data === '\x1b[C') {
      if (cx + 1 >= cols) return null;
      hasUnreconciledEcho = true;
      return { displayBytes: '\x1b[C' };
    }
    return null;
  }

  function markLineBoundary() {
    waitingForLine = true;
    editableChars = 0;
  }

  function reconcileStream(prevText, nextText, { isStream = true } = {}) {
    const prev = String(prevText ?? '');
    const next = String(nextText ?? '');
    const hadPending = hasUnreconciledEcho;
    const pendingRaw = lineEcho;
    const extendsStream = isStream && next.startsWith(prev);
    const matched = extendsStream && pendingRaw && next.startsWith(pendingRaw, prev.length)
      ? pendingRaw.length
      : 0;
    // When styled prediction was painted, a matched echo still needs a crisp unstyled overwrite.
    const replay = isStream && hadPending && (!matched || styled);
    if (hadPending && isStream) {
      if (matched > 0) {
        consecutiveMismatches = 0;
      } else {
        consecutiveMismatches += 1;
      }
    } else if (extendsStream && next.slice(prev.length).includes('\n')) {
      // Guest emitted a fresh line/prompt: lift any prior mismatch backoff.
      consecutiveMismatches = 0;
    }
    if (!matched || next.length !== prev.length + matched) editableChars = 0;
    lineEcho = '';
    waitingForLine = false;
    hasUnreconciledEcho = false;
    return {
      extendsStream,
      matched: styled ? 0 : matched,
      replay,
      confirmed: hadPending ? matched > 0 : null,
      suppressed: isSuppressed(),
    };
  }

  function clear() {
    lineEcho = '';
    editableChars = 0;
    waitingForLine = false;
    hasUnreconciledEcho = false;
    consecutiveMismatches = 0;
  }

  return {
    predictLine,
    predictGrid,
    markLineBoundary,
    reconcileStream,
    clear,
    get lineEcho() { return lineEcho; },
    get hasUnreconciledEcho() { return hasUnreconciledEcho; },
    get suppressed() { return isSuppressed(); },
    get consecutiveMismatches() { return consecutiveMismatches; },
  };
}
