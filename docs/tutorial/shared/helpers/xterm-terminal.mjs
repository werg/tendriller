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
import { createOutputAnnouncer, createScreenAnnouncer } from './terminal-announcer.mjs';
import { createPredictiveEcho, predictTerminalInput } from './predictive-echo.mjs';
import { followsLink, refocusAfterCommand } from './terminal-focus.mjs';
import xtermCss from '@xterm/xterm/css/xterm.css';

const XTERM_STYLE_ID = 'tendriller-xterm-css';

const DARK_XTERM_THEME = {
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
};

const LIGHT_XTERM_THEME = {
  background: '#fcfaf3',
  foreground: '#17251f',
  cursor: '#165c43',
  cursorAccent: '#fcfaf3',
  selectionBackground: 'rgba(22, 92, 67, 0.2)',
  black: '#17251f',
  red: '#c2410c',
  green: '#165c43',
  yellow: '#9a5b00',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#475569',
  brightBlack: '#64748b',
  brightRed: '#dc2626',
  brightGreen: '#15803d',
  brightYellow: '#b45309',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#0f172a',
};

/** @param {Document | null | undefined} doc */
function isLightMode(doc) {
  return doc?.documentElement?.dataset?.theme === 'light';
}

/** @param {Document | null | undefined} doc */
function ensureXtermStyles(doc) {
  if (!doc?.head || doc.getElementById(XTERM_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = XTERM_STYLE_ID;
  style.textContent = `${xtermCss}
.xt-wrap{--xt-bg:${DARK_XTERM_THEME.background};display:flex;flex-direction:column;height:100%;min-height:0;background:var(--xt-bg);position:relative;cursor:text}
:root[data-theme=light] .xt-wrap{--xt-bg:${LIGHT_XTERM_THEME.background}}
.xt-wrap.xt-drop-active{outline:2px dashed #6ed39f;outline-offset:-3px}
:root[data-theme=light] .xt-wrap.xt-drop-active{outline-color:#165c43}
/* FitAddon reads the entire computed host size, including border-box padding. */
.xt-host{position:relative;flex:1;min-height:0;overflow:hidden;margin:10px 12px}
.xt-host .xterm{height:100%}
.xt-host .xterm-viewport{background-color:var(--xt-bg);scrollbar-width:thin;scrollbar-color:rgba(110,211,159,.28) transparent}
:root[data-theme=light] .xt-host .xterm-viewport{scrollbar-color:rgba(22,92,67,.28) transparent}
.xt-sr-screen{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:pre-wrap;pointer-events:none}
.xt-key{position:absolute;top:6px;right:10px;z-index:3;pointer-events:none;padding:3px 7px;border-radius:5px;font:600 12px/1.3 ui-monospace,monospace;color:#08100d;background:#9ce7be}
.xt-hint{padding:.28rem .75rem;font:11.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;color:#6ed39f;background:#0d1914;border-top:1px solid rgba(110,211,159,.16)}
:root[data-theme=light] .xt-hint{color:#165c43;background:#f2ece0;border-top-color:rgba(22,92,67,.18)}`;
  doc.head.appendChild(style);
}

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;

/** @param {string | null | undefined} text */
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_STRIP_RE, '');
}

/** A line of the terminal's buffer. @typedef {{ translateToString(trimRight?: boolean): string }} TerminalLine */
/**
 * The part of the xterm terminal behind a widget that callers use. The kit bundles xterm, so its
 * types are not named here.
 * @typedef {object} TerminalSurface
 * @property {number} cols
 * @property {number} rows
 * @property {(data: string, callback?: () => void) => void} write
 * @property {(data: string, wasUserInput?: boolean) => void} input
 * @property {() => void} focus
 * @property {{ readonly active: { readonly type: 'normal' | 'alternate', readonly baseY: number, readonly viewportY: number, readonly cursorX: number, readonly cursorY: number, getLine(y: number): TerminalLine | undefined } }} buffer
 * @property {{ readonly applicationCursorKeysMode: boolean }} modes
 */
/** @typedef {{ cols: number, rows: number }} TerminalSize */
/**
 * A mounted terminal.
 * @typedef {object} TerminalWidget
 * @property {HTMLDivElement} el
 * @property {TerminalSurface} terminal
 * @property {(block?: { command?: string | null, text?: string | null, errorText?: string, error?: boolean, meta?: string, promptLabel?: string | null }) => void} appendBlock
 * @property {(text: string | null | undefined, options?: { force?: boolean, historical?: boolean, dropped?: number }) => void} setAnsiText `dropped`: how much went from the start of the text shown before
 * @property {(data: string | null | undefined) => boolean} predictRawInput
 * @property {(data: string) => void} feedbackRawInput
 * @property {() => void} clear
 * @property {(command: string) => Promise<void>} runCommand
 * @property {() => string} takeTyped What was typed or pasted while a command ran, which then is no longer run here
 * @property {() => void} focus
 * @property {() => void} fit
 * @property {() => TerminalSize} getSize
 * @property {() => string} getPlainText
 * @property {() => void} destroy
 */

/**
 * Mount a web-only `@xterm/xterm` terminal inside `container`.
 * @param {Element} container
 * @param {object} [options]
 * @param {string} [options.mode] `shell` (default) edits a command line in place, else the program draws.
 * @param {boolean} [options.rawKeys] Keys go to `onRawData` as typed.
 * @param {string | null} [options.historyKey] Where the command history is kept (localStorage).
 * @param {() => string | number} [options.prompt]
 * @param {(line: string) => unknown} [options.onSubmit]
 * @param {((data: string) => unknown) | null} [options.onRawData]
 * @param {((prefix: string) => Promise<string[] | null | undefined>) | null} [options.onComplete]
 * @param {(() => unknown) | null} [options.onInterrupt]
 * @param {((size: TerminalSize) => unknown) | null} [options.onResize]
 * @param {((path: string) => unknown) | null} [options.onOpenPath]
 * @param {((url: string) => unknown) | null} [options.onOpenUrl]
 * @param {((files: File[]) => unknown) | null} [options.onDropFiles]
 * @param {number} [options.predictMinCol]
 * @param {boolean} [options.predictStyled]
 * @param {string} [options.frameLayout] `grid`, `stream` or `transcript`.
 * @param {(() => { cols?: number, rows?: number } | null | undefined) | null} [options.getSharedGrid] The program's tty size, which a viewer must not change.
 * @param {(() => import('./predictive-echo.mjs').EchoTty | null | undefined) | null} [options.getLineTty] The guest's line discipline, for local echo.
 * @returns {TerminalWidget}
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
  onOpenUrl = null,
  onDropFiles = null,
  predictMinCol = 0,
  predictStyled = false,
  frameLayout = 'grid',
  getSharedGrid = null,
  getLineTty = null,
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
  const predictor = createPredictiveEcho({ styled: predictStyled });
  const MAX_SR_CHARS = 16_384;

  // Inline xterm shell line-buffer state (used when mode === 'shell' && !rawKeys)
  const isInlineShell = mode === 'shell' && !rawKeys;
  let lineBuf = '';
  let cursor = 0;
  let busy = false;
  let promptActive = false;
  /** @type {{ query: string, matchIdx: number, savedLine: string, savedCursor: number } | null} */
  let reverseSearch = null;
  /** What was typed while a command ran, key by key: the prompt or the program it opened gets it. @type {string[]} */
  let ahead = [];

  const wrap = doc.createElement('div');
  wrap.className = 'xt-wrap cterm';

  const host = doc.createElement('div');
  host.className = 'xt-host';

  // Mirror plain text in an accessible screen region so screen readers & automated tests
  // can inspect rendered terminal text even when xterm draws on <canvas>.
  const srScreen = doc.createElement('pre');
  srScreen.className = 'xt-sr-screen cterm-screen';
  // The screen is read on request; new output is spoken through srLog, line by line.
  srScreen.setAttribute('aria-label', 'Terminal screen');
  const srLog = doc.createElement('div');
  srLog.className = 'xt-sr-screen';
  srLog.setAttribute('role', 'log');
  srLog.setAttribute('aria-live', 'polite');
  srLog.setAttribute('aria-label', 'Terminal output');
  const sayOutput = createOutputAnnouncer(srLog, doc);
  // Full-screen programs (nano, Pi): only the message line, the cursor's line and new text
  const sayScreen = createScreenAnnouncer(srLog, doc);

  const hintEl = doc.createElement('div');
  hintEl.className = 'xt-hint cterm-hint';
  hintEl.hidden = true;

  host.append(srScreen, srLog);
  wrap.append(host, hintEl);
  container.replaceChildren(wrap);

  // Echo the key outside the transcript. A request to interrupt does not imply
  // SIGINT was enabled, delivered or acted on by the guest.
  const keyEl = doc.createElement('span');
  keyEl.className = 'xt-key';
  keyEl.hidden = true;
  if (getLineTty) wrap.append(keyEl);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let keyTimer;
  const feedbackRawInput = (/** @type {string} */ data) => {
    if (!getLineTty || !rawKeys) return;
    const label = data === '\x03' ? 'Ctrl+C' : data === '\x04' ? 'Ctrl+D' :
      data === '\r' || data === '\n' ? 'Enter' : '';
    if (!label) return;
    predictor.markLineBoundary();
    keyEl.textContent = label;
    keyEl.hidden = false;
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => { keyEl.hidden = true; }, 540);
  };

  const term = new Terminal({
    convertEol: !rawKeys,
    cursorBlink: true,
    cursorStyle: isInlineShell ? 'bar' : 'block',
    cursorWidth: 2,
    fontSize: 13,
    lineHeight: 1.4,
    fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    scrollback: rawKeys ? 0 : 2000,
    theme: isLightMode(doc) ? LIGHT_XTERM_THEME : DARK_XTERM_THEME,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(host);

  const syncTheme = () => {
    term.options.theme = isLightMode(doc) ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
  };
  /** @type {MutationObserver | null} */
  let themeObserver = null;
  if (typeof MutationObserver !== 'undefined' && doc?.documentElement) {
    themeObserver = new MutationObserver(syncTheme);
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  wrap.addEventListener('pointerdown', () => term.focus());

  const formatAnsiPrompt = () => (isLightMode(doc)
    ? `\x1b[1;38;2;22;92;67m${prompt()}\x1b[0m `
    : `\x1b[1;38;2;110;211;159m${prompt()}\x1b[0m `);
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
    // A pasted command may have several lines: each before the last fills its rows
    const place = (/** @type {string} */ text) => {
      const lines = text.split('\n'), last = /** @type {string} */ (lines.pop());
      return { above: lines.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / cols)), 0), length: last.length };
    };
    const end = place(pfxText + lineBuf), at = place(pfxText + lineBuf.slice(0, cursor));
    const endRow = end.above + Math.floor(Math.max(0, end.length - 1) / cols);
    const targetRow = at.above + Math.floor(at.length / cols);
    const targetCol = at.length % cols;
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

  const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  /** @type {ReturnType<typeof setInterval> | null} */
  let runningTimer = null;
  let runningVisible = false;
  let runningInterrupting = false;
  let runningFrame = 0;
  let runningLabel = '';

  const clearRunningLine = () => {
    if (runningTimer !== null) {
      clearInterval(runningTimer);
      runningTimer = null;
    }
    runningInterrupting = false;
    if (runningVisible) {
      runningVisible = false;
      term.write('\r\x1b[2K');
    }
  };

  const paintRunningLine = () => {
    const status = `${SPINNER_FRAMES[0]} running ${runningLabel}… (Ctrl+C to stop)`;
    // The end of what waits, on the one row this line has
    const typed = [...ahead.join('').replace(/[\r\n]/gu, ' ⏎ ')].slice(-Math.max(0, term.cols - status.length - 3)).join('');
    const frame = SPINNER_FRAMES[runningFrame % SPINNER_FRAMES.length];
    runningFrame += 1;
    runningVisible = true;
    term.write(runningInterrupting
      ? `\r\x1b[2K\x1b[33m^C stopping ${runningLabel}…\x1b[0m`
      : `\r\x1b[2K\x1b[2m${frame} running ${runningLabel}… (Ctrl+C to stop)\x1b[0m${typed && `  ${typed}`}`);
  };

  /** Keeps a key for later; the keys that edit a line edit what waits of it. */
  const typeAhead = (/** @type {string} */ data) => {
    if (data === '\x7f' || data === '\b') { if (ahead.length && ahead.at(-1) !== '\r') ahead.pop(); }
    else if (data === '\x15') ahead = ahead.slice(0, ahead.lastIndexOf('\r') + 1);
    else if (data === '\r' || (!data.startsWith('\x1b') && data >= ' ')) ahead.push(data);
    if (runningVisible) paintRunningLine();
  };
  const takeTyped = () => { const typed = ahead.join(''); ahead = []; return typed; };

  const startRunningLine = (/** @type {string} */ cmd) => {
    if (!isInlineShell) return;
    clearRunningLine();
    const prog = String(cmd ?? '').trim().split(/\s+/u)[0] || 'command';
    runningLabel = prog.length > 32 ? `${prog.slice(0, 31)}…` : prog;
    runningFrame = 0;
    runningInterrupting = false;
    paintRunningLine();
    runningTimer = setInterval(paintRunningLine, 120);
  };

  const triggerInterrupt = () => {
    ahead = [];
    if (isInlineShell && busy && !runningInterrupting) {
      runningInterrupting = true;
      paintRunningLine();
    }
    if (onInterrupt) void onInterrupt();
  };

  // File paths (including `/src/...` and `:line:col`) and HTTP(S) URLs open with Ctrl/Cmd+click or tap
  const LINK_RE = /(?:https?:\/\/[^\s"'<>()]+|\/(?:mnt\/)?(?:shared|home|src)\/[A-Za-z0-9._/@-]+(?::\d+(?::\d+)?)?)/gu;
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
          hover() { wrap.title = `${/Mac/u.test(navigator.platform) ? '⌘' : 'Ctrl+'}click to open`; },
          leave() { wrap.removeAttribute('title'); },
          activate(/** @type {MouseEvent} */ event, /** @type {string} */ linkText) {
            if (!followsLink(event, { touch: Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches) })) return;
            if (/^https?:\/\//u.test(linkText)) {
              if (onOpenUrl && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/iu.test(linkText)) {
                void onOpenUrl(linkText);
              } else {
                window.open(linkText, '_blank', 'noopener,noreferrer');
              }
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

  const insertInlineText = (/** @type {string} */ text) => {
    const clean = String(text ?? '').replace(/\r\n?/gu, '\n');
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
    // Paste is the browser's own: xterm leaves the key alone and the browser fires a paste event
    // (below), so Firefox and Safari need no clipboard permission prompt.
    const isPaste = ((ev.ctrlKey && ev.shiftKey) || ev.metaKey) && ev.key.toLowerCase() === 'v';
    if (isPaste) return false;
    return true;
  });
  // Capture Ctrl+C while a shell command is running even if focus is on a child element
  // inside the terminal wrapper or before xterm translates the key to `\x03`.
  const onKeyDown = (/** @type {KeyboardEvent} */ ev) => {
    if (!busy || rawKeys || !onInterrupt) return;
    if (!ev.ctrlKey || ev.shiftKey || ev.metaKey || ev.altKey || ev.key.toLowerCase() !== 'c') return;
    if (term.hasSelection() || String(doc.defaultView?.getSelection?.() ?? '')) return;
    ev.preventDefault();
    ev.stopPropagation();
    triggerInterrupt();
  };
  wrap.addEventListener('keydown', onKeyDown, true);
  // Any paste (keys, the context menu, a phone's Paste) arrives as one event with its text.
  const onPaste = (/** @type {ClipboardEvent} */ ev) => {
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (!text) return;
    if (rawKeys && onRawData) void onRawData(text);
    // Several lines are one command, which runs on Enter and not before
    else if (isInlineShell) (busy ? typeAhead : insertInlineText)(text.replace(/\r\n?/gu, '\n').replace(/^\n+|\n+$/gu, ''));
  };
  wrap.addEventListener('paste', onPaste, true);

  // Drag-and-drop file upload straight into VFS
  const onDragOver = (/** @type {DragEvent} */ ev) => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.add('xt-drop-active');
  };
  const onDragLeave = () => wrap.classList.remove('xt-drop-active');
  const onDrop = (/** @type {DragEvent} */ ev) => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.remove('xt-drop-active');
    const dropped = Array.from(ev.dataTransfer?.files ?? []);
    if (dropped.length) void onDropFiles(dropped);
  };
  wrap.addEventListener('dragover', onDragOver);
  wrap.addEventListener('dragleave', onDragLeave);
  wrap.addEventListener('drop', onDrop);

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let resizeTimer;
  let lastCols = 0;
  let lastRows = 0;
  const doFit = () => {
    try {
      const prevCols = term.cols;
      const prevRows = term.rows;
      const width = wrap.clientWidth || host.clientWidth || 0;
      const targetFontSize = width > 0 && width < 480 ? 11 : (width > 0 && width < 640 ? 12 : 13);
      if (term.options.fontSize !== targetFontSize) {
        term.options.fontSize = targetFontSize;
      }
      // Cursor addresses belong to the program's tty. A viewer changing
      // pane size must not reflow those bytes or resize another user's tty.
      if (getSharedGrid) {
        // Both sizes are checked to be integers before use
        const grid = /** @type {TerminalSize} */ (getSharedGrid());
        if (!Number.isInteger(grid?.cols) || !Number.isInteger(grid.rows) ||
            grid.cols < 2 || grid.rows < 1 || grid.cols > 512 || grid.rows > 512) return;
        if (grid.cols !== prevCols || grid.rows !== prevRows) term.resize(grid.cols, grid.rows);
        // Open on `host`, the terminal has its element and screen
        const element = /** @type {HTMLElement} */ (term.element);
        const screen = /** @type {HTMLElement} */ (element.querySelector('.xterm-screen'));
        const w = screen.offsetWidth, h = screen.offsetHeight;
        if (w && h && host.clientWidth && host.clientHeight) {
          const scale = Math.min(host.clientWidth / w, host.clientHeight / h);
          Object.assign(element.style, {
            width: w + 'px', height: h + 'px', transformOrigin:'top left',
            transform:'translateX(' + ((host.clientWidth - w * scale) / 2) + 'px) scale(' + scale + ')',
          });
        }
      } else fitAddon.fit();
      if (rawKeys && (lastTuiText || predictor.lineEcho) && (term.cols !== prevCols || term.rows !== prevRows)) {
        if (predictor.lineEcho) {
          // A layout change is not a guest acknowledgement. Retain the pending
          // canonical echo and cursor without adding bytes to the transcript.
          term.write('\x1bc' + lastTuiText + predictor.lineEcho);
        } else {
          const snapshot = lastTuiText;
          lastTuiText = '';
          setAnsiText(snapshot, { force: true });
        }
      }
      // A split can return to the original dimensions before the debounce fires.
      clearTimeout(resizeTimer);
      if (!getSharedGrid && onResize && term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
        const nextCols = term.cols;
        const nextRows = term.rows;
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

  const setPlainFull = (/** @type {string} */ text) => {
    plainLog = text;
    const tail = text.length > MAX_SR_CHARS * 2 ? text.slice(-MAX_SR_CHARS * 2) : text;
    plainMirror = stripAnsi(tail);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
  };

  // A program on the alternate screen (nano, Pi, less) redraws in place: speak what changed on
  // the rendered screen. Otherwise speak the new output lines.
  const speakAfterWrite = (/** @type {string} */ delta) => {
    const buffer = term.buffer?.active;
    if (buffer?.type === 'alternate') {
      /** @type {string[]} */
      const rows = [];
      for (let i = 0; i < term.rows; i++) rows.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '');
      sayScreen(rows, buffer.cursorY);
    } else if (delta) sayOutput(delta);
  };

  const appendPlainDelta = (/** @type {string} */ delta, { speak = true } = {}) => {
    if (!delta) return;
    plainLog += delta;
    plainMirror += stripAnsi(delta);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
    if (speak) sayOutput(delta);
  };

  /** @type {TerminalWidget['appendBlock']} */
  const appendBlock = ({ command, text, errorText = '', error = false, meta = '', promptLabel = null } = {}) => {
    clearRunningLine();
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
    const red = (/** @type {string} */ said) => `\x1b[38;2;240;123;77m${said}\x1b[0m`;
    const shown = text ?? '';
    if (shown !== '' || errorText) {
      term.write(`${error && shown ? red(shown) : shown}${errorText ? red(errorText) : ''}\r\n`);
      added += `${shown}${errorText}\n`;
    }
    appendPlainDelta(added);
    if (wasPrompt && !busy) redrawInlinePrompt();
  };

  /**
   * Mosh-style 0ms local echo prediction for raw TUI apps (pi).
   * Paints printable ASCII inserts (`ICH`), Backspace (`DCH`), and horizontal cursor moves
   * synchronously on the xterm buffer BEFORE the Worker Wasm preview resolves, then reconciles
   * atomically via DEC Mode 2026 synchronized output on the next authoritative frame.
   */
  const predictRawInput = (/** @type {string | null | undefined} */ data) => {
    if (!rawKeys || !data || typeof data !== 'string') return false;
    const predicted = predictTerminalInput(predictor,term,data,{getLineTty,predictMinCol});
    if (!predicted) return false;
    term.write(predicted.displayBytes);
    return true;
  };

  /**
   * Clip a single ANSI-styled row to at most `maxCols` visible columns while preserving
   * CSI/SGR escape sequences, preventing wide desktop TTY frames (e.g. Pi Agent's
   * 80-col status bar) from soft-wrapping onto two lines in narrower split/mobile panes.
   */
  const clipAnsiLine = (/** @type {string} */ line, /** @type {number} */ maxCols) => {
    if (!maxCols || maxCols < 1 || !line) return line;
    const escRe = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;
    let out = '';
    let vis = 0;
    let idx = 0;
    let clipped = false;
    let hasSgr = false;
    let m;
    while ((m = escRe.exec(line)) !== null) {
      if (m.index > idx && vis < maxCols) {
        const plain = line.slice(idx, m.index);
        const take = Math.min(plain.length, maxCols - vis);
        out += plain.slice(0, take);
        vis += take;
        if (take < plain.length) clipped = true;
      } else if (m.index > idx) {
        clipped = true;
      }
      const seq = m[0];
      // Preserve cursor-move sequences at end of frame, clamped to viewport cols/rows
      const cup = /^\x1b\[(\d+);(\d+)H$/u.exec(seq);
      if (cup) {
        const r = Math.min(Math.max(1, Number(cup[1])), term.rows || 24);
        const c = Math.min(Math.max(1, Number(cup[2])), maxCols);
        out += `\x1b[${r};${c}H`;
      } else {
        if (seq.startsWith('\x1b[') && seq.endsWith('m')) hasSgr = seq !== '\x1b[0m' && seq !== '\x1b[m';
        out += seq;
      }
      idx = m.index + seq.length;
    }
    if (idx < line.length) {
      if (vis < maxCols) {
        const plain = line.slice(idx);
        const take = Math.min(plain.length, maxCols - vis);
        out += plain.slice(0, take);
        if (take < plain.length) clipped = true;
      } else {
        clipped = true;
      }
    }
    if (clipped && hasSgr) out += '\x1b[0m';
    return out;
  };

  // A transcript frame has a title, single-style message rows, status and
  // a final input line. Project the guest frame locally, including for readers
  // of historical checkpoints. Editors keep their absolute grid coordinates.
  const fitTranscript = (/** @type {string[]} */ lines) => {
    const {cols, rows} = term;
    if (lines.length < 4 || rows < 2 || cols < 2) return lines;
    const prompt = /** @type {string} */ (lines.at(-1)); // four or more
    const cursor = /\x1b\[(\d+);(\d+)H(?=\x1b\[\?25h$)/u.exec(prompt);
    if (!cursor || Number(cursor[1]) !== lines.length) return lines;
    // Reverse video needs actual spaces (erase-to-end ignores inversion).
    const bar = (/** @type {string} */ line) => line.replace(/^(\x1b\[[\d;]*m)([^\x1b]*)\x1b\[0m$/u, (_,style,label) =>
      style + label.padEnd(cols) + '\x1b[0m');
    const messages = lines.slice(1,-2);
    while (messages.at(-1) === '') messages.pop();
    /** @type {string[]} */
    const visible = [];
    for (const row of messages) {
      const match = /^(\x1b\[[\d;]*m)([^\x1b]*)\x1b\[0m$/u.exec(row);
      if (!match) { visible.push(row); continue; }
      // Map the guest's dark-screen foreground to the current theme.
      const style = match[1] === '\x1b[38;2;238;243;239m' ? '\x1b[39m' : match[1];
      const text = Array.from(match[2]);
      let start = 0;
      do {
        let end = start + cols;
        if (end < text.length) {
          const space = text.lastIndexOf(' ', end-1);
          if (space > start + cols/2) end = space+1;
        }
        visible.push(style + text.slice(start,end).join('') + '\x1b[0m');
        start = end;
      } while (start < text.length);
    }
    const result = rows > 2 ? [bar(lines[0])] : [];
    const capacity = rows - result.length - 2;
    result.push(...visible.slice(Math.max(0,visible.length-capacity)));
    while (result.length < rows-2) result.push('');
    // Pan long input horizontally while keeping the styled prompt visible.
    let input = prompt.slice(0,cursor.index);
    let col = Number(cursor[2]);
    const start = input.lastIndexOf('\x1b[0m') + 4;
    if (col > cols && start >= 4) {
      input = input.slice(0,start) + Array.from(input.slice(start)).slice(col-cols).join('');
      col = cols;
    }
    result.push(bar(/** @type {string} */ (lines.at(-2))), input + '\x1b[' + rows + ';' + col + 'H\x1b[?25h');
    return result;
  };

  const setAnsiText = (/** @type {string | null | undefined} */ text, { force = false, historical = false, dropped = 0 } = {}) => {
    const next = String(text ?? '');
    if (dropped) lastTuiText = lastTuiText.slice(dropped);
    if (next === lastTuiText && !force && !predictor.hasUnreconciledEcho) return;
    // Foreground jobs emit a VT stream. A clear followed by cursor-addressed
    // writes is not a CRLF-delimited frame. Let xterm interpret the stream,
    // including after a resize. Rebuild if local echo moved the cursor or
    // inserted bytes that the authoritative stream has yet to account for.
    const stream = rawKeys && frameLayout === 'stream';
    // Scrubbing is a display change. Comparing a saved frame with unsent
    // typing would count a false mismatch and suppress subsequent echoes.
    if (historical) predictor.clear();
    const { extendsStream, matched, replay } = historical && stream
      ? { replay: true }
      : predictor.reconcileStream(lastTuiText, next, { isStream: stream });
    if (rawKeys && !stream) {
      // Full-screen TUI apps (like pi) redraw entire frames starting with `\x1b[?25l\x1b[2J\x1b[H`
      // or `\x1b[2J\x1b[H`. Always paint only the latest complete frame inside alternate-screen
      // mode wrapped in DEC Mode 2026 Synchronized Output so frames paint atomically with zero flash.
      const marker = '\x1b[?25l\x1b[2J\x1b[H';
      let frameIdx = next.lastIndexOf(marker);
      if (frameIdx < 0) frameIdx = next.lastIndexOf('\x1b[2J\x1b[H');
      if (frameIdx >= 0) {
        let frame = next.slice(frameIdx);
        const prefix = frame.startsWith(marker) ? marker : '\x1b[2J\x1b[H';
        let bodyLines = frame.slice(prefix.length).split('\r\n');
        if (frameLayout === 'transcript') bodyLines = fitTranscript(bodyLines);
        // Never allow a taller remote peer's TTY frame to scroll Line 1 off a shorter viewport:
        // preserve the top (term.rows - 2) content rows plus the 2-row status/command footer.
        if (term.rows >= 4 && bodyLines.length > term.rows) {
          const topRows = bodyLines.slice(0, term.rows - 2);
          const footerRows = bodyLines.slice(-2);
          bodyLines = [...topRows, ...footerRows];
        }
        // Clip lines wider than `term.cols` so wide status/header bars never soft-wrap on narrow panes or phones.
        if (term.cols >= 12 || frameLayout === 'transcript') {
          bodyLines = bodyLines.map(row => clipAnsiLine(row, term.cols));
        }
        frame = `${prefix}${bodyLines.join('\r\n')}`;
        term.write(`\x1b[?2026h\x1b[?1049h${frame}\x1b[?2026l`, () => speakAfterWrite(''));
        setPlainFull(frame);
        lastTuiText = next;
        return;
      }
    }
    if (!replay && (lastTuiText || matched) && (stream ? extendsStream : next.startsWith(lastTuiText))) {
      const delta = next.slice(lastTuiText.length);
      if (delta) {
        term.write(delta.slice(matched), () => speakAfterWrite(delta));
        appendPlainDelta(delta, { speak: false });
      }
    } else {
      // Queue RIS (\x1bc) inside xterm's write buffer so full repaints never race with earlier writes.
      term.write('\x1bc' + next, () => speakAfterWrite(''));
      setPlainFull(next);
    }
    lastTuiText = next;
  };

  const clear = () => {
    clearRunningLine();
    predictor.clear();
    term.clear();
    term.reset();
    lastTuiText = '';
    setPlainFull('');
    hintEl.hidden = true;
    promptActive = false;
    if (isInlineShell && !busy) redrawInlinePrompt();
  };

  const submitLine = async (/** @type {string | null | undefined} */ rawLine, { echoed = false } = {}) => {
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
    term.focus();
    if (isInlineShell) startRunningLine(line);
    try {
      await onSubmit?.(line);
    } catch (err) {
      appendBlock({ command: line, text: /** @type {{ message?: string } | null | undefined} */ (err)?.message ?? String(err), error: true, meta: 'error' });
    } finally {
      clearRunningLine();
      busy = false;
      if (isInlineShell) redrawInlinePrompt();
      // The person may have moved on while it ran (the taskbar, the palette): leave the caret there
      if (refocusAfterCommand(doc?.activeElement, wrap, doc?.body)) term.focus();
      while (ahead.length && !busy) onKey(/** @type {string} */ (ahead.shift()));
    }
  };

  const handleTabComplete = async () => {
    if (!onComplete || busy) return;
    const prefix = lineBuf.slice(0, cursor);
    const items = await onComplete(prefix).catch(() => /** @type {string[]} */ ([]));
    if (!items?.length) {
      hintEl.hidden = true;
      return;
    }
    const lastSpace = prefix.lastIndexOf(' ');
    const token = prefix.slice(lastSpace + 1);
    if (items.length === 1) {
      const suffix = items[0].endsWith('/') ? '' : ' ';
      const next = (lastSpace >= 0 ? `${prefix.slice(0, lastSpace + 1)}${items[0]}` : items[0]) + suffix;
      lineBuf = next + lineBuf.slice(cursor);
      cursor = next.length;
      hintEl.hidden = true;
      redrawInlinePrompt();
      return;
    }
    // Extend to the longest common prefix across candidates (bash/zsh style)
    let common = items[0];
    for (let i = 1; i < items.length; i++) {
      let k = 0;
      const max = Math.min(common.length, items[i].length);
      while (k < max && common.charCodeAt(k) === items[i].charCodeAt(k)) k++;
      common = common.slice(0, k);
      if (!common) break;
    }
    if (common.length > token.length) {
      const next = lastSpace >= 0 ? `${prefix.slice(0, lastSpace + 1)}${common}` : common;
      lineBuf = next + lineBuf.slice(cursor);
      cursor = next.length;
      redrawInlinePrompt();
    }
    hintEl.textContent = items.join('   ');
    hintEl.hidden = false;
  };

  const findReverseMatch = (/** @type {string} */ query, /** @type {number} */ startIdx) => {
    const q = query.toLowerCase();
    for (let i = Math.min(startIdx, history.length - 1); i >= 0; i--) {
      if (!q || String(history[i]).toLowerCase().includes(q)) return i;
    }
    return -1;
  };

  const drawReverseSearch = () => {
    if (!reverseSearch) return;
    const matched = reverseSearch.matchIdx >= 0 ? String(history[reverseSearch.matchIdx] ?? '') : '';
    const label = reverseSearch.matchIdx >= 0 ? 'reverse-i-search' : 'failed reverse-i-search';
    promptActive = true;
    term.write(`${rewindToPromptStart()}\x1b[2m(${label})\`${reverseSearch.query}\`: \x1b[0m${matched}`);
    promptCursorRowOffset = 0;
  };

  // Native xterm key handling
  const onKey = (/** @type {string} */ data) => {
    if (rawKeys && onRawData) {
      if (data === '\x03' && onInterrupt) { void onInterrupt(); return; }
      void onRawData(data);
      return;
    }
    if (!isInlineShell || busy) {
      if (data === '\x03' && onInterrupt) triggerInterrupt();
      else if (isInlineShell) typeAhead(data);
      return;
    }
    if (reverseSearch) {
      if (data === '\x12') { // Ctrl+R: cycle to older match
        const nextIdx = findReverseMatch(reverseSearch.query, reverseSearch.matchIdx - 1);
        if (nextIdx >= 0) reverseSearch.matchIdx = nextIdx;
        drawReverseSearch();
        return;
      }
      if (data === '\x03' || data === '\x07' || data === '\x1b') { // Ctrl+C / Ctrl+G / Esc cancels
        lineBuf = reverseSearch.savedLine;
        cursor = reverseSearch.savedCursor;
        reverseSearch = null;
        redrawInlinePrompt();
        return;
      }
      if (data === '\r') { // Enter runs the matched command immediately
        const cmd = reverseSearch.matchIdx >= 0 ? String(history[reverseSearch.matchIdx] ?? '') : reverseSearch.savedLine;
        reverseSearch = null;
        lineBuf = cmd;
        cursor = cmd.length;
        void submitLine(lineBuf, { echoed: false });
        return;
      }
      if (data === '\t' || data === '\x1b[C' || data === '\x1b[D' || data === '\x05' || data === '\x01') {
        const cmd = reverseSearch.matchIdx >= 0 ? String(history[reverseSearch.matchIdx] ?? '') : reverseSearch.savedLine;
        reverseSearch = null;
        lineBuf = cmd;
        cursor = data === '\x01' ? 0 : cmd.length;
        redrawInlinePrompt();
        return;
      }
      if (data === '\x7f' || data === '\b') {
        reverseSearch.query = reverseSearch.query.slice(0, -1);
        reverseSearch.matchIdx = findReverseMatch(reverseSearch.query, history.length - 1);
        drawReverseSearch();
        return;
      }
      if (!data.startsWith('\x1b') && data >= ' ') {
        reverseSearch.query += data;
        reverseSearch.matchIdx = findReverseMatch(reverseSearch.query, history.length - 1);
        drawReverseSearch();
        return;
      }
      return;
    }
    if (data === '\x12') { // Ctrl+R enters reverse history search
      reverseSearch = {
        query: '',
        matchIdx: history.length - 1,
        savedLine: lineBuf,
        savedCursor: cursor,
      };
      drawReverseSearch();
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
  };
  const dataSub = term.onData(onKey);

  // The command line as typed, for live presence ("Calm Otter is typing: ls"): after each key,
  // a bubbling `terminal-line` event with the line (helpers run after the handler above)
  if (isInlineShell) term.onData(() => wrap.dispatchEvent(new CustomEvent('terminal-line', { bubbles: true, detail: { line: lineBuf } })));

  if (isInlineShell) {
    // Draw initial prompt right after any synchronous banner appendBlock() runs
    queueMicrotask(() => { if (!promptActive && !busy) redrawInlinePrompt(); });
  }

  return {
    el: wrap,
    terminal: term,
    appendBlock,
    setAnsiText,
    predictRawInput,
    feedbackRawInput,
    clear,
    runCommand: (/** @type {string} */ cmd) => submitLine(cmd, { echoed: false }),
    /** What was typed while the command still ran, once: for the program that takes the keyboard over */
    takeTyped,
    focus: () => term.focus(),
    fit: doFit,
    getSize: () => ({ cols: term.cols, rows: term.rows }),
    getPlainText: () => plainMirror,
    destroy() {
      clearRunningLine();
      clearTimeout(resizeTimer);
      clearTimeout(keyTimer);
      ro?.disconnect();
      themeObserver?.disconnect();
      linkProvider?.dispose?.();
      dataSub.dispose();
      wrap.removeEventListener('dragover', onDragOver);
      wrap.removeEventListener('dragleave', onDragLeave);
      wrap.removeEventListener('drop', onDrop);
      wrap.removeEventListener('keydown', onKeyDown, true);
      wrap.removeEventListener('paste', onPaste, true);
      term.dispose();
    },
  };
}

export { createXtermTerminal as createTerminalWidget };
