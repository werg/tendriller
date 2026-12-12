// SPDX-License-Identifier: MIT
/**
 * Web-only terminal emulator built on `@xterm/xterm` + `@xterm/addon-fit`.
 *
 * Renders an authentic inline prompt and blinking cursor directly inside xterm.js (no bolted-on
 * HTML form bar), with full inline line editing, history (Up/Down), Tab completion, Ctrl+L/C/U/W,
 * clickable VFS/URL links, drag-and-drop file upload, ResizeObserver -> SIGWINCH notifications,
 * and raw VT100/ANSI keystream forwarding for Asyncify WASI TUI apps.
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import xtermCss from '@xterm/xterm/css/xterm.css';

const XTERM_STYLE_ID = 'tendriller-xterm-css';

function ensureXtermStyles(doc) {
  if (!doc?.head || doc.getElementById(XTERM_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = XTERM_STYLE_ID;
  style.textContent = `${xtermCss}
.xt-wrap{display:flex;flex-direction:column;height:100%;min-height:0;background:#08100d;position:relative;cursor:text}
.xt-wrap.xt-drop-active{outline:2px dashed #6ed39f;outline-offset:-3px}
.xt-host{position:relative;flex:1;min-height:0;overflow:hidden;padding:10px 12px}
.xt-host .xterm{height:100%}
.xt-host .xterm-viewport{scrollbar-width:thin;scrollbar-color:rgba(110,211,159,.28) transparent}
.xt-sr-screen{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:pre-wrap;pointer-events:none}
.xt-hint{padding:.28rem .75rem;font:11.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;color:#6ed39f;background:#0d1914;border-top:1px solid rgba(110,211,159,.16)}`;
  doc.head.appendChild(style);
}

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_STRIP_RE, '');
}

/**
 * Mount a web-only `@xterm/xterm` terminal inside `container`.
 */
export function createXtermTerminal(container, {
  mode = 'shell',
  rawKeys = false,
  historyKey = null,
  prompt = () => '$',
  onSubmit,
  onRawData = null,
  onComplete = null,
  onInterrupt = null,
  onResize = null,
  onOpenPath = null,
  onDropFiles = null,
} = {}) {
  const doc = container.ownerDocument ?? document;
  ensureXtermStyles(doc);

  const loadHistory = () => {
    if (!historyKey) return [];
    try { return JSON.parse(localStorage.getItem(historyKey) ?? '[]'); } catch { return []; }
  };
  let history = loadHistory();
  let histIdx = history.length;
  let draft = '';
  let plainLog = '';
  let plainMirror = '';
  let lastTuiText = '';
  const MAX_SR_CHARS = 16_384;

  // Inline xterm shell line-buffer state (used when mode === 'shell' && !rawKeys)
  const isInlineShell = mode === 'shell' && !rawKeys;
  let lineBuf = '';
  let cursor = 0;
  let busy = false;
  let promptActive = false;

  const wrap = doc.createElement('div');
  wrap.className = 'xt-wrap cterm';

  const host = doc.createElement('div');
  host.className = 'xt-host';

  // Mirror plain text in an accessible screen region so screen readers & automated tests
  // can inspect rendered terminal text even when xterm draws on <canvas>.
  const srScreen = doc.createElement('pre');
  srScreen.className = 'xt-sr-screen cterm-screen';
  srScreen.setAttribute('aria-live', 'polite');

  const hintEl = doc.createElement('div');
  hintEl.className = 'xt-hint cterm-hint';
  hintEl.hidden = true;

  host.appendChild(srScreen);
  wrap.append(host, hintEl);
  container.replaceChildren(wrap);

  const term = new Terminal({
    convertEol: !rawKeys,
    cursorBlink: true,
    cursorStyle: isInlineShell ? 'bar' : 'block',
    cursorWidth: 2,
    fontSize: 13,
    lineHeight: 1.4,
    fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    scrollback: rawKeys ? 0 : 2000,
    theme: {
      background: '#08100d',
      foreground: '#eef3ef',
      cursor: '#6ed39f',
      cursorAccent: '#08100d',
      selectionBackground: 'rgba(110, 211, 159, 0.28)',
      black: '#0c1612',
      red: '#f07b4d',
      green: '#6ed39f',
      yellow: '#f3b544',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#38bdf8',
      white: '#f3efe4',
      brightBlack: '#6e867a',
      brightRed: '#fda4af',
      brightGreen: '#86efac',
      brightYellow: '#fcd34d',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#ffffff',
    },
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(host);

  wrap.addEventListener('pointerdown', () => term.focus());

  const formatAnsiPrompt = () => `\x1b[1;38;2;110;211;159m${prompt()}\x1b[0m `;
  let promptCursorRowOffset = 0;

  const rewindToPromptStart = () => {
    const up = promptCursorRowOffset > 0 ? `\x1b[${promptCursorRowOffset}A` : '';
    promptCursorRowOffset = 0;
    return `${up}\r\x1b[J`;
  };

  const redrawInlinePrompt = () => {
    if (!isInlineShell || busy) return;
    promptActive = true;
    const pfxText = `${prompt()} `;
    const pfx = formatAnsiPrompt();
    const cols = Math.max(term.cols || 80, 1);
    const totalCols = pfxText.length + lineBuf.length;
    const cursorCols = pfxText.length + cursor;
    const endRow = Math.floor(Math.max(0, totalCols - 1) / cols);
    const targetRow = Math.floor(cursorCols / cols);
    const targetCol = cursorCols % cols;
    const up = endRow > targetRow ? `\x1b[${endRow - targetRow}A` : '';
    const moveCursor = cursor < lineBuf.length ? `${up}\x1b[${targetCol + 1}G` : '';
    term.write(`${rewindToPromptStart()}${pfx}${lineBuf}${moveCursor}`);
    promptCursorRowOffset = cursor < lineBuf.length ? targetRow : endRow;
  };

  const clearInlinePrompt = () => {
    if (!isInlineShell || !promptActive) return;
    promptActive = false;
    term.write(rewindToPromptStart());
  };

  // Clickable file paths (`/shared/...`, `/home/...`, `/mnt/...`) and HTTP(S) URLs
  const LINK_RE = /(?:https?:\/\/[^\s"'<>()]+|\/(?:mnt\/)?(?:shared|home)\/[A-Za-z0-9._/@-]+)/gu;
  const linkProvider = typeof term.registerLinkProvider === 'function' ? term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const line = term.buffer.active.getLine(lineNumber - 1);
      if (!line) { callback(undefined); return; }
      const text = line.translateToString(true);
      const links = [];
      LINK_RE.lastIndex = 0;
      let match;
      while ((match = LINK_RE.exec(text)) !== null) {
        const value = match[0];
        const startX = match.index + 1;
        const endX = startX + value.length - 1;
        links.push({
          text: value,
          range: { start: { x: startX, y: lineNumber }, end: { x: endX, y: lineNumber } },
          activate(_event, linkText) {
            if (/^https?:\/\//u.test(linkText)) {
              window.open(linkText, '_blank', 'noopener,noreferrer');
            } else if (onOpenPath) {
              const normalized = linkText.startsWith('/mnt/') ? linkText.slice(4) : linkText;
              void onOpenPath(normalized);
            }
          },
        });
      }
      callback(links.length ? links : undefined);
    },
  }) : null;

  const insertInlineText = text => {
    const clean = String(text ?? '').replace(/[\r\n]+/gu, ' ');
    if (!clean) return;
    lineBuf = lineBuf.slice(0, cursor) + clean + lineBuf.slice(cursor);
    cursor += clean.length;
    redrawInlinePrompt();
  };

  // Clipboard Copy (Ctrl+Shift+C / Cmd+C when text selected) & Paste (Ctrl+Shift+V / Cmd+V)
  term.attachCustomKeyEventHandler(ev => {
    if (ev.type !== 'keydown') return true;
    const isCopy = ((ev.ctrlKey && ev.shiftKey) || ev.metaKey) && ev.key.toLowerCase() === 'c';
    if (isCopy && term.hasSelection()) {
      const sel = term.getSelection();
      if (sel && navigator.clipboard?.writeText) void navigator.clipboard.writeText(sel).catch(() => {});
      return false;
    }
    const isPaste = ((ev.ctrlKey && ev.shiftKey) || ev.metaKey) && ev.key.toLowerCase() === 'v';
    if (isPaste && navigator.clipboard?.readText) {
      ev.preventDefault();
      void navigator.clipboard.readText().then(text => {
        if (!text) return;
        if (rawKeys && onRawData) void onRawData(text);
        else if (isInlineShell && !busy) insertInlineText(text);
      }).catch(() => {});
      return false;
    }
    return true;
  });

  // Drag-and-drop file upload straight into VFS
  const onDragOver = ev => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.add('xt-drop-active');
  };
  const onDragLeave = () => wrap.classList.remove('xt-drop-active');
  const onDrop = ev => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.remove('xt-drop-active');
    const dropped = Array.from(ev.dataTransfer?.files ?? []);
    if (dropped.length) void onDropFiles(dropped);
  };
  wrap.addEventListener('dragover', onDragOver);
  wrap.addEventListener('dragleave', onDragLeave);
  wrap.addEventListener('drop', onDrop);

  let resizeTimer = null;
  let lastCols = 0;
  let lastRows = 0;
  const doFit = () => {
    try {
      const prevCols = term.cols;
      const prevRows = term.rows;
      fitAddon.fit();
      if (rawKeys && lastTuiText && (term.cols !== prevCols || term.rows !== prevRows)) {
        const snapshot = lastTuiText;
        lastTuiText = '';
        setAnsiText(snapshot);
      }
      if (onResize && term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
        const nextCols = term.cols;
        const nextRows = term.rows;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          lastCols = nextCols;
          lastRows = nextRows;
          onResize({ cols: nextCols, rows: nextRows });
        }, 90);
      }
    } catch {}
  };
  requestAnimationFrame(doFit);
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(doFit) : null;
  ro?.observe(host);

  const setPlainFull = text => {
    plainLog = text;
    const tail = text.length > MAX_SR_CHARS * 2 ? text.slice(-MAX_SR_CHARS * 2) : text;
    plainMirror = stripAnsi(tail);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
  };

  const appendPlainDelta = delta => {
    if (!delta) return;
    plainLog += delta;
    plainMirror += stripAnsi(delta);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
  };

  const appendBlock = ({ command, text, error = false, meta = '', promptLabel = null } = {}) => {
    const wasPrompt = promptActive;
    if (wasPrompt) clearInlinePrompt();
    let added = '';
    if (command) {
      const pfx = promptLabel ?? prompt();
      // For inline shell commands submitted from the prompt, the command line is already echoed above;
      // show a subtle dim metadata pill only if meta is provided.
      if (!isInlineShell) {
        const head = `\x1b[1;38;2;110;211;159m${pfx}\x1b[0m ${command}${meta ? `  \x1b[90m(${meta})\x1b[0m` : ''}\r\n`;
        term.write(head);
      }
      added += `${pfx} ${command}${meta ? ` (${meta})` : ''}\n`;
    }
    if (text !== undefined && text !== null && text !== '') {
      const body = error ? `\x1b[38;2;240;123;77m${text}\x1b[0m\r\n` : `${text}\r\n`;
      term.write(body);
      added += `${text}\n`;
    }
    appendPlainDelta(added);
    if (wasPrompt && !busy) redrawInlinePrompt();
  };

  const setAnsiText = text => {
    const next = String(text ?? '');
    if (next === lastTuiText) return;
    if (rawKeys) {
      // Full-screen TUI apps (like kilo) redraw entire frames starting with `\x1b[?25l\x1b[2J\x1b[H`
      // or `\x1b[2J\x1b[H`. Always paint only the latest complete frame inside alternate-screen
      // mode so stale frames never accumulate or jerk the viewport/scrollbar.
      const marker = '\x1b[?25l\x1b[2J\x1b[H';
      let frameIdx = next.lastIndexOf(marker);
      if (frameIdx < 0) frameIdx = next.lastIndexOf('\x1b[2J\x1b[H');
      if (frameIdx >= 0) {
        let frame = next.slice(frameIdx);
        // Never allow a taller remote peer's TTY frame to scroll Line 1 off a shorter viewport:
        // preserve the top (term.rows - 2) content rows plus the 2-row status/command footer.
        if (term.rows >= 4) {
          const prefix = frame.startsWith(marker) ? marker : '\x1b[2J\x1b[H';
          const bodyLines = frame.slice(prefix.length).split('\r\n');
          if (bodyLines.length > term.rows) {
            const topRows = bodyLines.slice(0, term.rows - 2);
            const footerRows = bodyLines.slice(-2);
            frame = `${prefix}${[...topRows, ...footerRows].join('\r\n')}`;
          }
        }
        term.write(`\x1b[?1049h${frame}`);
        setPlainFull(frame);
        lastTuiText = next;
        return;
      }
    }
    if (lastTuiText && next.startsWith(lastTuiText)) {
      const delta = next.slice(lastTuiText.length);
      if (delta) {
        term.write(delta);
        appendPlainDelta(delta);
      }
    } else {
      term.reset();
      if (next) term.write(next);
      setPlainFull(next);
    }
    lastTuiText = next;
  };

  const clear = () => {
    term.clear();
    term.reset();
    lastTuiText = '';
    setPlainFull('');
    hintEl.hidden = true;
    promptActive = false;
    if (isInlineShell && !busy) redrawInlinePrompt();
  };

  const submitLine = async (rawLine, { echoed = false } = {}) => {
    const line = String(rawLine ?? '');
    if (!line.trim() && mode === 'shell') {
      if (isInlineShell) {
        term.write('\r\n');
        promptActive = false;
        redrawInlinePrompt();
      }
      return;
    }
    hintEl.hidden = true;
    if (line.trim() && history[history.length - 1] !== line) {
      history = [...history.slice(-99), line];
      if (historyKey) { try { localStorage.setItem(historyKey, JSON.stringify(history)); } catch {} }
    }
    histIdx = history.length;
    draft = '';
    lineBuf = '';
    cursor = 0;

    if (isInlineShell) {
      if (!echoed) {
        clearInlinePrompt();
        term.write(`${formatAnsiPrompt()}${line}`);
      }
      term.write('\r\n');
      promptActive = false;
      promptCursorRowOffset = 0;
    }

    if (mode === 'shell' && line.trim() === 'clear') {
      clear();
      return;
    }

    busy = true;
    try {
      await onSubmit?.(line);
    } catch (err) {
      appendBlock({ command: line, text: err?.message ?? String(err), error: true, meta: 'error' });
    } finally {
      busy = false;
      if (isInlineShell) redrawInlinePrompt();
      term.focus();
    }
  };

  const handleTabComplete = async () => {
    if (!onComplete || busy) return;
    const prefix = lineBuf.slice(0, cursor);
    const items = await onComplete(prefix).catch(() => []);
    if (!items?.length) {
      hintEl.hidden = true;
      return;
    }
    if (items.length === 1) {
      const lastSpace = prefix.lastIndexOf(' ');
      const next = (lastSpace >= 0 ? `${prefix.slice(0, lastSpace + 1)}${items[0]}` : items[0]) + ' ';
      lineBuf = next + lineBuf.slice(cursor);
      cursor = next.length;
      hintEl.hidden = true;
      redrawInlinePrompt();
      return;
    }
    hintEl.textContent = items.join('   ');
    hintEl.hidden = false;
  };

  // Native xterm key handling
  const dataSub = term.onData(data => {
    if (rawKeys && onRawData) {
      if (data === '\x03' && onInterrupt) { void onInterrupt(); return; }
      void onRawData(data);
      return;
    }
    if (!isInlineShell || busy) {
      if (data === '\x03' && onInterrupt) void onInterrupt();
      return;
    }
    if (data === '\x03') {
      // Ctrl+C cancels current line cleanly
      term.write('^C\r\n');
      lineBuf = '';
      cursor = 0;
      hintEl.hidden = true;
      promptActive = false;
      if (onInterrupt) void onInterrupt();
      redrawInlinePrompt();
      return;
    }
    if (data === '\x0c') {
      // Ctrl+L clears screen
      clear();
      return;
    }
    if (data === '\r') {
      void submitLine(lineBuf, { echoed: true });
      return;
    }
    if (data === '\t') {
      void handleTabComplete();
      return;
    }
    if (data === '\x7f' || data === '\b') {
      if (cursor > 0) {
        lineBuf = lineBuf.slice(0, cursor - 1) + lineBuf.slice(cursor);
        cursor -= 1;
        redrawInlinePrompt();
      }
      return;
    }
    if (data === '\x1b[3~') {
      // Delete key
      if (cursor < lineBuf.length) {
        lineBuf = lineBuf.slice(0, cursor) + lineBuf.slice(cursor + 1);
        redrawInlinePrompt();
      }
      return;
    }
    if (data === '\x1b[D') { // Left
      if (cursor > 0) { cursor -= 1; redrawInlinePrompt(); }
      return;
    }
    if (data === '\x1b[C') { // Right
      if (cursor < lineBuf.length) { cursor += 1; redrawInlinePrompt(); }
      return;
    }
    if (data === '\x1b[H' || data === '\x01') { // Home / Ctrl+A
      cursor = 0; redrawInlinePrompt();
      return;
    }
    if (data === '\x1b[F' || data === '\x05') { // End / Ctrl+E
      cursor = lineBuf.length; redrawInlinePrompt();
      return;
    }
    if (data === '\x15') { // Ctrl+U
      lineBuf = lineBuf.slice(cursor); cursor = 0; redrawInlinePrompt();
      return;
    }
    if (data === '\x0b') { // Ctrl+K
      lineBuf = lineBuf.slice(0, cursor); redrawInlinePrompt();
      return;
    }
    if (data === '\x17') { // Ctrl+W (delete previous word)
      const before = lineBuf.slice(0, cursor).replace(/\S+\s*$/u, '');
      lineBuf = before + lineBuf.slice(cursor);
      cursor = before.length;
      redrawInlinePrompt();
      return;
    }
    if (data === '\x1b[A') { // Up history
      if (!history.length) return;
      if (histIdx === history.length) draft = lineBuf;
      histIdx = Math.max(0, histIdx - 1);
      lineBuf = history[histIdx] ?? '';
      cursor = lineBuf.length;
      redrawInlinePrompt();
      return;
    }
    if (data === '\x1b[B') { // Down history
      if (!history.length) return;
      histIdx = Math.min(history.length, histIdx + 1);
      lineBuf = histIdx === history.length ? draft : (history[histIdx] ?? '');
      cursor = lineBuf.length;
      redrawInlinePrompt();
      return;
    }
    if (!data.startsWith('\x1b') && data >= ' ') {
      insertInlineText(data);
    }
  });

  if (isInlineShell) {
    // Draw initial prompt right after any synchronous banner appendBlock() runs
    queueMicrotask(() => { if (!promptActive && !busy) redrawInlinePrompt(); });
  }

  return {
    el: wrap,
    terminal: term,
    appendBlock,
    setAnsiText,
    clear,
    runCommand: cmd => submitLine(cmd, { echoed: false }),
    focus: () => term.focus(),
    fit: doFit,
    getSize: () => ({ cols: term.cols, rows: term.rows }),
    getPlainText: () => plainMirror,
    destroy() {
      clearTimeout(resizeTimer);
      ro?.disconnect();
      linkProvider?.dispose?.();
      dataSub.dispose();
      wrap.removeEventListener('dragover', onDragOver);
      wrap.removeEventListener('dragleave', onDragLeave);
      wrap.removeEventListener('drop', onDrop);
      term.dispose();
    },
  };
}

export { createXtermTerminal as createTerminalWidget };
