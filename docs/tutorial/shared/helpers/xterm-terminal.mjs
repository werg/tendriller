// SPDX-License-Identifier: MIT
/**
 * Web-only terminal emulator built on `@xterm/xterm` + `@xterm/addon-fit`.
 *
 * Gives Tendriller pages real VT100 / xterm-256color / truecolor / alternate-screen TUI
 * rendering, ResizeObserver -> SIGWINCH notifications, raw keystream or line-buffered input,
 * persistent command history, and Tab completion — while keeping all rendering strictly in the
 * browser client (reducers only speak raw byte streams + cols/rows).
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import xtermCss from '@xterm/xterm/css/xterm.css';

const XTERM_STYLE_ID = 'tendriller-xterm-css';

function ensureXtermStyles(doc) {
  if (!doc?.head || doc.getElementById(XTERM_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = XTERM_STYLE_ID;
  style.textContent = `${xtermCss}\n.xt-wrap{display:grid;grid-template-rows:1fr auto auto;height:100%;min-height:0;background:#070a10;position:relative}.xt-wrap.xt-drop-active{outline:2px dashed #38bdf8;outline-offset:-3px}.xt-host{position:relative;min-height:0;overflow:hidden;padding:.3rem .4rem}.xt-sr-screen{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:pre-wrap;pointer-events:none}.xt-hint{padding:.2rem .7rem;font:11.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;color:#22d3ee;background:#0f172a;border-top:1px solid #27344a}.xt-input-row{display:flex;align-items:center;gap:.4rem;padding:.35rem .55rem;border-top:1px solid #27344a;background:#0c111b;font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}.xt-prompt{color:#34d399;white-space:nowrap;font-weight:600}.xt-input{flex:1;border:none;background:transparent;color:#f1f5f9;padding:.15rem .2rem;outline:none;font:inherit}`;
  doc.head.appendChild(style);
}

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_STRIP_RE, '');
}

/**
 * Mount a web-only `@xterm/xterm` terminal inside `container`.
 *
 * Options:
 * - `mode`: `'shell' | 'tui'`
 * - `rawKeys`: if true in `'tui'` mode, forward raw xterm keystrokes directly to `onRawData(data)`
 * - `historyKey`: localStorage key for `↑`/`↓` command history
 * - `prompt`: `() => string`
 * - `placeholder`: string
 * - `onSubmit`: `(line: string) => Promise<void> | void`
 * - `onRawData`: `(data: string) => Promise<void> | void`
 * - `onComplete`: `(prefix: string) => Promise<string[]>`
 * - `onInterrupt`: `() => Promise<void> | void`
 * - `onResize`: `({ cols, rows }) => void`
 */
export function createXtermTerminal(container, {
  mode = 'shell',
  rawKeys = false,
  historyKey = null,
  prompt = () => '$',
  placeholder = 'Type a command…',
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

  const inputRow = doc.createElement('form');
  inputRow.className = 'xt-input-row cterm-input-row';
  const promptEl = doc.createElement('span');
  promptEl.className = 'xt-prompt cterm-prompt';
  const input = doc.createElement('input');
  input.type = 'text';
  input.className = 'xt-input cterm-input';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = placeholder;
  inputRow.append(promptEl, input);

  host.appendChild(srScreen);
  wrap.append(host, hintEl, inputRow);
  container.replaceChildren(wrap);

  const term = new Terminal({
    convertEol: true,
    cursorBlink: true,
    fontSize: 12.5,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    scrollback: 2000,
    theme: {
      background: '#070a10',
      foreground: '#e2e8f0',
      cursor: '#f59e0b',
      black: '#0f172a',
      red: '#fb7185',
      green: '#34d399',
      yellow: '#f59e0b',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#f8fafc',
      brightBlack: '#64748b',
      brightRed: '#fda4af',
      brightGreen: '#6ee7b7',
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
        else { input.value += text.replace(/\r?\n/g, ' '); input.focus(); }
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
  let initializedFit = false;
  const doFit = () => {
    try {
      fitAddon.fit();
      if (!initializedFit) {
        initializedFit = true;
        lastCols = term.cols;
        lastRows = term.rows;
        return;
      }
      if (onResize && term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
        const nextCols = term.cols;
        const nextRows = term.rows;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          lastCols = nextCols;
          lastRows = nextRows;
          onResize({ cols: nextCols, rows: nextRows });
        }, 120);
      }
    } catch {}
  };
  requestAnimationFrame(doFit);
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(doFit) : null;
  ro?.observe(host);

  const syncPrompt = () => { promptEl.textContent = prompt(); };
  syncPrompt();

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

  // Forward direct typing into the xterm surface
  const dataSub = term.onData(data => {
    if (data === '\x03') {
      if (onInterrupt) void onInterrupt();
      return;
    }
    if (rawKeys && onRawData) {
      void onRawData(data);
      return;
    }
    // In line-buffered mode, typing directly in xterm feeds the synced command bar cleanly!
    if (data === '\r') {
      inputRow.requestSubmit();
    } else if (data === '\x7f' || data === '\b') {
      input.value = input.value.slice(0, -1);
      input.focus();
    } else if (data >= ' ' && !data.startsWith('\x1b')) {
      input.value += data;
      input.focus();
    }
  });

  const appendBlock = ({ command, text, error = false, meta = '', promptLabel = null } = {}) => {
    let added = '';
    if (command) {
      const pfx = promptLabel ?? prompt();
      const head = `\x1b[33m${pfx} ${command}\x1b[0m${meta ? `  \x1b[90m(${meta})\x1b[0m` : ''}\r\n`;
      term.write(head);
      added += `${pfx} ${command}${meta ? ` (${meta})` : ''}\n`;
    }
    if (text !== undefined && text !== null && text !== '') {
      const body = error ? `\x1b[31m${text}\x1b[0m\r\n` : `${text}\r\n`;
      term.write(body);
      added += `${text}\n`;
    }
    appendPlainDelta(added);
  };

  const setAnsiText = text => {
    const next = String(text ?? '');
    if (next === lastTuiText) return;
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
  };

  const submitLine = async line => {
    if (!line.trim() && mode === 'shell') return;
    hintEl.hidden = true;
    if (line.trim() && history[history.length - 1] !== line) {
      history = [...history.slice(-99), line];
      if (historyKey) { try { localStorage.setItem(historyKey, JSON.stringify(history)); } catch {} }
    }
    histIdx = history.length;
    draft = '';
    input.value = '';
    if (mode === 'shell' && line.trim() === 'clear') {
      clear();
      return;
    }
    input.disabled = true;
    try {
      await onSubmit?.(line);
    } catch (err) {
      appendBlock({ command: line, text: err?.message ?? String(err), error: true, meta: 'error' });
    } finally {
      input.disabled = false;
      syncPrompt();
      input.focus();
    }
  };

  inputRow.addEventListener('submit', event => {
    event.preventDefault();
    void submitLine(input.value);
  });

  input.addEventListener('keydown', async event => {
    if (event.key === 'ArrowUp') {
      if (!history.length) return;
      event.preventDefault();
      if (histIdx === history.length) draft = input.value;
      histIdx = Math.max(0, histIdx - 1);
      input.value = history[histIdx] ?? '';
    } else if (event.key === 'ArrowDown') {
      if (!history.length) return;
      event.preventDefault();
      histIdx = Math.min(history.length, histIdx + 1);
      input.value = histIdx === history.length ? draft : (history[histIdx] ?? '');
    } else if (event.key === 'l' && event.ctrlKey) {
      event.preventDefault();
      clear();
    } else if (event.key === 'c' && event.ctrlKey && !input.value) {
      event.preventDefault();
      if (onInterrupt) void onInterrupt();
    } else if (event.key === 'Tab' && onComplete) {
      event.preventDefault();
      const matches = await onComplete(input.value).catch(() => []);
      if (!matches.length) {
        hintEl.hidden = true;
      } else if (matches.length === 1) {
        const lastSpace = input.value.lastIndexOf(' ');
        input.value = (lastSpace >= 0 ? input.value.slice(0, lastSpace + 1) : '') + matches[0];
        hintEl.hidden = true;
      } else {
        hintEl.textContent = matches.join('   ');
        hintEl.hidden = false;
      }
    }
  });

  return {
    term,
    input,
    screen: srScreen,
    appendBlock,
    setAnsiText,
    write: data => { term.write(data); appendPlainDelta(String(data ?? '')); },
    clear,
    syncPrompt,
    fit: doFit,
    focus: () => (rawKeys ? term.focus() : input.focus()),
    destroy() {
      clearTimeout(resizeTimer);
      ro?.disconnect();
      wrap.removeEventListener('dragover', onDragOver);
      wrap.removeEventListener('dragleave', onDragLeave);
      wrap.removeEventListener('drop', onDrop);
      linkProvider?.dispose();
      dataSub.dispose();
      term.dispose();
    },
  };
}

export { createXtermTerminal as createTerminalWidget };
