// Terminal output for screen readers (used by xterm-terminal.mjs).
/** @typedef {(callback: () => void, delay: number) => unknown} Schedule `setTimeout`, or a test's. */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z])/gu;

/**
 * New terminal output for screen readers: appended to a polite `role=log` region as lines,
 * at most every 300 ms, so a reader speaks each new line once instead of re-reading the screen.
 * A burst of more than 12 lines is spoken as its first 10 and a count. Keeps the last 30 entries.
 * @param {Element} log
 * @param {Document} [doc]
 * @param {{ delay?: number, schedule?: Schedule }} [options]
 * @returns {(text: string | null | undefined) => void} Takes each new piece of output.
 */
export function createOutputAnnouncer(log, doc = log.ownerDocument, { delay = 300, schedule = setTimeout } = {}) {
  let pending = '';
  /** @type {unknown} */
  let timer = null;
  const flush = () => {
    timer = null;
    const lines = pending.replace(/\r/gu, '').split('\n').map(line => line.trimEnd()).filter(Boolean);
    pending = '';
    if (!lines.length) return;
    const said = lines.length > 12 ? [...lines.slice(0, 10), `… and ${lines.length - 10} more lines`] : lines;
    const entry = doc.createElement('p');
    entry.textContent = said.join('\n');
    log.append(entry);
    while (log.children.length > 30) log.firstElementChild?.remove();
  };
  return text => {
    pending += String(text ?? '').replace(ANSI, '');
    timer ??= schedule(flush, delay);
  };
}

const plainRow = (/** @type {string | null | undefined} */ row) => String(row ?? '').replace(ANSI, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, '').trimEnd();
// Rows that are only spaces, box drawing or block characters say nothing.
const silent = (/** @type {string} */ row) => !/[\p{L}\p{N}\p{P}\p{S}]/u.test(row.replace(/[─-▟]/gu, ''));

/**
 * What changed between two screens of a full-screen terminal program (nano, Pi, NetHack), as
 * short phrases to speak, instead of the whole screen. `prev`/`next`: rows of plain text;
 * `cursor`/`prevCursor`: the cursor's row. `footer`: how many bottom rows are status and help
 * lines (nano: a message line and two help lines).
 *  - A new screen (most rows changed): its title row, the cursor's row and its message line
 *    (the first footer row), if any.
 *  - The title row and the topmost changed footer row when they change (nano's "[ Wrote 3 lines ]",
 *    "File Name to Write:"); not the help rows below it.
 *  - The cursor's row when the cursor moves to another row (arrow keys, Enter).
 *  - Rows that were blank and now have text, when the cursor neither moved nor its row
 *    changed (program output, not editing); at most four.
 * @param {readonly string[] | null | undefined} prev
 * @param {readonly string[]} next
 * @param {{ cursor?: number | null, prevCursor?: number | null, footer?: number }} [options]
 * @returns {string[]}
 */
export function screenChanges(prev, next, { cursor = null, prevCursor = null, footer = 3 } = {}) {
  const rows = next.map(plainRow);
  const before = (prev ?? []).map(plainRow);
  const height = rows.length;
  const footStart = Math.max(1, height - footer);
  const changed = rows.map((row, i) => row !== (before[i] ?? ''));
  const count = changed.filter(Boolean).length;
  /** @type {string[]} */
  const spoken = [];
  const say = (/** @type {string | undefined} */ row) => { const text = row?.trim(); if (text && !silent(text) && !spoken.includes(text)) spoken.push(text); };
  if (!count && cursor === prevCursor) return [];
  if (!before.length || count > height * .6) {
    say(rows[0]);
    if (cursor != null && cursor > 0 && cursor < footStart) say(rows[cursor]);
    say(rows[footStart]);
    return spoken;
  }
  if (changed[0]) say(rows[0]);
  const foot = rows.findIndex((row, i) => i >= footStart && changed[i] && !silent(row));
  if (foot >= 0) say(rows[foot]);
  const moved = cursor != null && cursor !== prevCursor;
  // `moved` says there is a cursor
  if (moved && /** @type {number} */ (cursor) < height) say(rows[/** @type {number} */ (cursor)]);
  const editing = moved || (cursor != null && changed[cursor]);
  if (!editing) {
    rows.forEach((row, i) => {
      if (i > 0 && i < footStart && changed[i] && silent(before[i] ?? '') && spoken.length < 6) say(row);
    });
  }
  return spoken;
}

/**
 * Speak a full-screen program's changes (screenChanges) into `log`, at most every `delay` ms:
 * the latest screen is compared with the last one spoken. Returns `(rows, cursorRow) => void`.
 * @param {Element} log
 * @param {Document} [doc]
 * @param {{ delay?: number, schedule?: Schedule, footer?: number }} [options]
 * @returns {(rows: readonly string[], cursor?: number | null) => void}
 */
export function createScreenAnnouncer(log, doc = log.ownerDocument, { delay = 350, schedule = setTimeout, footer = 3 } = {}) {
  /** @type {readonly string[] | null} */
  let spokenRows = null;
  /** @type {number | null} */
  let spokenCursor = null;
  /** @type {{ rows: readonly string[], cursor: number | null } | null} */
  let latest = null;
  /** @type {unknown} */
  let timer = null;
  const flush = () => {
    timer = null;
    // Scheduled only once a screen is in
    const { rows, cursor } = /** @type {NonNullable<typeof latest>} */ (latest);
    const phrases = screenChanges(spokenRows, rows, { cursor, prevCursor: spokenCursor, footer });
    spokenRows = rows;
    spokenCursor = cursor;
    if (!phrases.length) return;
    const entry = doc.createElement('p');
    entry.textContent = phrases.join('\n');
    log.append(entry);
    while (log.children.length > 30) log.firstElementChild?.remove();
  };
  return (rows, cursor = null) => {
    latest = { rows, cursor };
    timer ??= schedule(flush, delay);
  };
}
