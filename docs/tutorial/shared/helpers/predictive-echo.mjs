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

// Shared by the browser and the native client. A paste may contain edits.
// If an erase reaches already-published text, send the whole chunk to the
// guest. Never consume a prefix of a chunk that needs guest interpretation.
/** What of a guest TTY's modes decides local echo. @typedef {{ echo?: boolean, raw?: boolean, blockingStdin?: boolean }} EchoTty */
/** An edit of the line to draw at once: erase `remove` characters, then write `append`. @typedef {{ remove: number, append: string }} LineEdit */

/**
 * @param {EchoTty | null | undefined} tty
 * @param {unknown} data
 * @param {number} editableChars how many characters of the line are this echo's to erase
 * @returns {LineEdit | null}
 */
export function localLineEdit(tty, data, editableChars) {
  if (tty?.echo !== true || tty.raw || tty.blockingStdin === false ||
      typeof data !== 'string' || !/^[\x20-\x7f]+$/u.test(data)) return null;
  if (!data.includes('\x7f')) return { remove: 0, append: data };
  let remove = 0, append = '';
  for (const key of data) {
    if (key !== '\x7f') append += key;
    else if (append) append = append.slice(0, -1);
    else if (++remove > editableChars) return null;
  }
  return { remove, append };
}

/** @typedef {ReturnType<typeof createPredictiveEcho>} PredictiveEcho */

/** @param {{ styled?: boolean, maxMismatches?: number }} [options] */
export function createPredictiveEcho({ styled = false, maxMismatches = 2 } = {}) {
  let lineEcho = '';
  let editableChars = 0;
  let waitingForLine = false;
  let hasUnreconciledEcho = false;
  let consecutiveMismatches = 0;

  function isSuppressed() {
    return consecutiveMismatches >= maxMismatches;
  }

  function predictLine(/** @type {string} */ data, /** @type {{ tty?: EchoTty | null, isAlternate?: boolean }} */ { tty = null, isAlternate = false } = {}) {
    if (waitingForLine || isAlternate || isSuppressed()) return null;
    const edit = localLineEdit(tty, data, editableChars);
    if (!edit) return null;
    editableChars += edit.append.length - edit.remove;
    // Keep the exact echo sequence for comparison with the guest stream.
    const rawBytes = data.replaceAll('\x7f', '\b \b');
    const displayBytes = styled && edit.append
      ? '\b \b'.repeat(edit.remove) + PREDICT_STYLE_ON + edit.append + PREDICT_STYLE_OFF
      : rawBytes;
    lineEcho += rawBytes;
    hasUnreconciledEcho = true;
    return { rawBytes, displayBytes };
  }

  function predictGrid(/** @type {unknown} */ data, /** @type {{ cx?: number, cy?: number, cols?: number, rows?: number, predictMinCol?: number }} */ { cx = 0, cy = 0, cols = 80, rows = 24, predictMinCol = 0 } = {}) {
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

  function reconcileStream(/** @type {unknown} */ prevText, /** @type {unknown} */ nextText, { isStream = true } = {}) {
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
    if (pendingRaw && isStream) {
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


// Both xterm front ends use the same cursor limits and display sequences.
// offset accounts for edits already drawn on a native terminal while its
// headless buffer still describes the last authoritative frame.
/**
 * @param {PredictiveEcho} predictor
 * @param {{ buffer?: { active?: { type?: string, cursorX?: number, cursorY?: number } }, cols?: number, rows?: number }} term an xterm.js terminal, or its headless one
 * @param {string} data
 * @param {{ getLineTty?: (() => EchoTty | null | undefined) | null, predictMinCol?: number, offset?: number }} [options]
 */
export function predictTerminalInput(predictor, term, data, {getLineTty, predictMinCol=0, offset=0}={}) {
  const buf=term.buffer?.active;
  if (!buf) return null;
  if (getLineTty) return predictor.predictLine(data,{tty:getLineTty(),isAlternate:buf.type==='alternate'});
  const edit=predictor.predictGrid(data,{
    cx:(buf.cursorX??0)+offset,cy:buf.cursorY??0,cols:term.cols||80,rows:term.rows||24,predictMinCol,
  });
  if (!edit) return null;
  const delta=data==='\x1b[C'?1:PRINTABLE_ASCII_RE.test(data)?data.length:-1;
  return {...edit,delta};
}
