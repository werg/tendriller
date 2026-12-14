// Terminal output for screen readers (used by xterm-terminal.mjs).
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z])/gu;

/**
 * New terminal output for screen readers: appended to a polite `role=log` region as lines,
 * at most every 300 ms, so a reader speaks each new line once instead of re-reading the screen.
 * A burst of more than 12 lines is spoken as its first 10 and a count. Keeps the last 30 entries.
 */
export function createOutputAnnouncer(log, doc = log.ownerDocument, { delay = 300, schedule = setTimeout } = {}) {
  let pending = '';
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
    while (log.children.length > 30) log.firstElementChild.remove();
  };
  return text => {
    pending += String(text ?? '').replace(ANSI, '');
    timer ??= schedule(flush, delay);
  };
}
