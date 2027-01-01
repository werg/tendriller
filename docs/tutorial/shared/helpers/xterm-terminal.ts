// SPDX-License-Identifier: MIT
/**
 * Web-only terminal emulator built on `@xterm/xterm` + `@xterm/addon-fit`.
 *
 * Renders an authentic inline prompt and blinking cursor directly inside xterm.js (no bolted-on
 * HTML form bar), with full inline line editing, history (Up/Down), Tab completion, Ctrl+L/C/U/W,
 * clickable VFS/URL links, drag-and-drop file upload, ResizeObserver -> SIGWINCH notifications,
 * and raw VT100/ANSI keystream forwarding for Asyncify WASI TUI apps.
 *
 * Full-screen and agent programs get what a Linux terminal gives them: mouse tracking (Shift+drag,
 * Option on a Mac, still selects), bracketed paste, focus reports, hyperlinks, synchronized output,
 * Unicode 11 widths, scrollback in the normal screen and the kitty keyboard protocol. With the
 * `program` option also window titles, progress, notifications, the clipboard (asked for first,
 * never read) and answers to queries. A shared program's output is replayed by every viewer, so
 * those act on new output only and one browser answers (terminal-who.ts).
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import xtermCss from '@xterm/xterm/css/xterm.css';
import { createOutputAnnouncer, createScreenAnnouncer } from './terminal-announcer.ts';
import { createPredictiveEcho, predictTerminalInput, type EchoTty } from './predictive-echo.ts';
import { followsLink, refocusAfterCommand } from './terminal-focus.ts';
import { kittyKey } from './terminal-kitty.ts';
import { createNoteLimiter, extractOpenUrls, isIdleMotion, linkVerdict, plainText, sanitizePaste, synchronizedFrame, unscaled, type ProgramNote, type ProgramStatusSummary } from './terminal-osc.ts';
export { extractOpenUrls };
import { attachProgramProtocols, type ProgramHooks } from './terminal-program.ts';
import { freshChars, leaveProgram, type ProgramMemory } from './terminal-who.ts';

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

function isLightMode(doc: Document | null | undefined): boolean {
  return doc?.documentElement?.dataset?.theme === 'light';
}

function ensureXtermStyles(doc: Document | null | undefined): void {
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
:root[data-theme=light] .xt-hint{color:#165c43;background:#f2ece0;border-top-color:rgba(22,92,67,.18)}
.xt-latest,.xt-ask button{cursor:pointer;border:1px solid rgba(110,211,159,.4);border-radius:6px;font:600 12px/1.3 ui-monospace,monospace;color:#eef3ef;background:#12241c;padding:4px 9px}
.xt-latest{position:absolute;right:14px;bottom:10px;z-index:2}
.xt-ask{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;font:12.5px/1.4 ui-sans-serif,system-ui,sans-serif;color:#eef3ef;background:#0d1914;border-top:1px solid rgba(110,211,159,.3);cursor:default}
.xt-ask span{flex:1;min-width:14em;overflow-wrap:anywhere}
.xt-ask button:disabled{opacity:.5;cursor:default}
.xt-latest[hidden],.xt-ask[hidden]{display:none}
:root[data-theme=light] :is(.xt-latest,.xt-ask button){color:#17251f;background:#fcfaf3;border-color:rgba(22,92,67,.35)}
:root[data-theme=light] .xt-ask{color:#17251f;background:#f2ece0;border-top-color:rgba(22,92,67,.3)}`;
  doc.head.appendChild(style);
}

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;

function stripAnsi(text: string | null | undefined): string {
  return String(text ?? '').replace(ANSI_STRIP_RE, '');
}

/** A line of the terminal's buffer. */
export interface TerminalLine {
  translateToString(trimRight?: boolean): string;
}

/**
 * The part of the xterm terminal behind a widget that callers use. The kit bundles xterm, so its
 * types are not named here.
 */
export interface TerminalSurface {
  cols: number;
  rows: number;
  write(data: string, callback?: () => void): void;
  input(data: string, wasUserInput?: boolean): void;
  focus(): void;
  readonly buffer: {
    readonly active: {
      readonly type: 'normal' | 'alternate';
      readonly baseY: number;
      readonly viewportY: number;
      readonly cursorX: number;
      readonly cursorY: number;
      getLine(y: number): TerminalLine | undefined;
    };
  };
  readonly modes: { readonly applicationCursorKeysMode: boolean };
}

/** A program's view (terminal-program.ts `ProgramHooks`, without the clipboard, which is here). */
export interface TerminalProgram extends Omit<ProgramHooks, 'clipboard' | 'notify'> {
  /** What this browser remembers of it (terminal-who.ts `createProgramStore`). */
  memory: ProgramMemory;
  /** At most one each two seconds; `others`: how many more it stands for. */
  notify?(note: ProgramNote, others: number): void;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** A mounted terminal. */
export interface TerminalWidget {
  el: HTMLDivElement;
  terminal: TerminalSurface;
  appendBlock(block?: {
    command?: string | null;
    text?: string | null;
    errorText?: string;
    error?: boolean;
    meta?: string;
    promptLabel?: string | null;
  }): void;
  /**
   * `dropped`: how much went from the start of the text shown before. `position`: the length of the
   * program's whole output in bytes, which tells what is new (needed for `program`).
   */
  setAnsiText(text: string | null | undefined, options?: { force?: boolean; historical?: boolean; dropped?: number; position?: number }): void;
  predictRawInput(data: string | null | undefined): boolean;
  feedbackRawInput(data: string): void;
  clear(): void;
  runCommand(command: string): Promise<void>;
  /** What was typed or pasted while a command ran, which then is no longer run here. */
  takeTyped(): string;
  focus(): void;
  fit(): void;
  getSize(): TerminalSize;
  getPlainText(): string;
  getProgramStatus(): ProgramStatusSummary;
  acknowledgeStatus(): void;
  onProcessExit(): void;
  destroy(): void;
}

export interface XtermTerminalOptions {
  /** `shell` (default) edits a command line in place, else the program draws. */
  mode?: string;
  /** Keys go to `onRawData` as typed. */
  rawKeys?: boolean;
  /** Where the command history is kept (localStorage). */
  historyKey?: string | null;
  prompt?: () => string | number;
  onSubmit?: (line: string) => unknown;
  /** The line being edited, when it changed. It stays in this browser. */
  onDraft?: ((line: string) => unknown) | null;
  onRawData?: ((data: string) => unknown) | null;
  onComplete?: ((prefix: string) => Promise<string[] | null | undefined>) | null;
  onInterrupt?: (() => unknown) | null;
  onResize?: ((size: TerminalSize) => unknown) | null;
  onOpenPath?: ((path: string) => unknown) | null;
  onOpenUrl?: ((url: string) => unknown) | null;
  onDropFiles?: ((files: File[]) => unknown) | null;
  predictMinCol?: number;
  predictStyled?: boolean;
  /** `grid`, `stream` or `transcript`. */
  frameLayout?: string;
  /** The program's tty size, which a viewer must not change. */
  getSharedGrid?: (() => { cols?: number; rows?: number } | null | undefined) | null;
  /** The guest's line discipline, for local echo. */
  getLineTty?: (() => EchoTty | null | undefined) | null;
  /** The program shown, for titles, notifications, the clipboard and answers. */
  program?: TerminalProgram | null;
}

/**
 * Mount a web-only `@xterm/xterm` terminal inside `container`.
 */
export function createXtermTerminal(
  container: Element,
  {
    mode = 'shell',
    rawKeys = false,
    historyKey = null,
    prompt = () => '$',
    onSubmit,
    onDraft = null,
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
    program = null,
  }: XtermTerminalOptions = {},
): TerminalWidget {
  const doc = container.ownerDocument ?? document;
  ensureXtermStyles(doc);

  const loadHistory = (): string[] => {
    if (!historyKey) return [];
    try { return JSON.parse(localStorage.getItem(historyKey) ?? '[]') as string[]; } catch { return []; }
  };
  let history: string[] = loadHistory();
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
  let draftTold = '';
  let busy = false;
  let promptActive = false;
  let reverseSearch: { query: string; matchIdx: number; savedLine: string; savedCursor: number } | null = null;
  /** What was typed while a command ran, key by key: the prompt or the program it opened gets it. */
  let ahead: string[] = [];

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
  let keyTimer: ReturnType<typeof setTimeout> | undefined;
  const feedbackRawInput = (data: string): void => {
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
    // A program that draws in the normal screen (an agent's conversation) keeps what scrolls away;
    // one that paints whole frames has none. The alternate screen never has any.
    scrollback: !rawKeys ? 2000 : frameLayout === 'stream' ? 5000 : 0,
    macOptionClickForcesSelection: true,
    // `term.unicode`
    allowProposedApi: true,
    theme: isLightMode(doc) ? LIGHT_XTERM_THEME : DARK_XTERM_THEME,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.open(host);
  const mac = /Mac|iP(?:hone|ad|od)/u.test(globalThis.navigator?.platform ?? '');
  const openKey = mac ? '⌘' : 'Ctrl+';

  // One question at a time, under the terminal; it takes no focus
  const askEl = doc.createElement('div');
  askEl.className = 'xt-ask';
  askEl.setAttribute('role', 'alertdialog');
  askEl.hidden = true;
  wrap.append(askEl);
  const closeAsk = (): void => { askEl.hidden = true; askEl.replaceChildren(); };
  const ask = (question: string, answers: [string, () => void][]): void => {
    const said = doc.createElement('span');
    said.textContent = question;
    askEl.replaceChildren(said, ...answers.map(([label, run], index) => {
      const choice = doc.createElement('button');
      choice.type = 'button';
      choice.textContent = label;
      // A question that appears under a click about to land must not take it as a yes
      if (index === 0) {
        choice.disabled = true;
        setTimeout(() => { choice.disabled = false; }, 500);
      }
      choice.onclick = () => { closeAsk(); run(); };
      return choice;
    }));
    askEl.hidden = false;
    askEl.setAttribute('aria-label', question);
  };

  // OSC 52: writing asks once per program; what it asks to read is never answered
  let copyText = '';
    const copy = (): void => {
    const failed = (): void => ask('The program’s text is not on your clipboard yet.', [['Copy', copy], ['Not now', () => {}]]);
    if (!navigator.clipboard?.writeText) failed();
    else void navigator.clipboard.writeText(copyText).catch(failed);
  };
  const clipboard = (text: string): void => {
    if (!program || program.memory.clipboard === 'refused') return;
    copyText = text;
    if (program.memory.clipboard === 'allowed') { copy(); return; }
    if (!askEl.hidden) return;
    const preview = plainText(text, 60);
    ask(`This program wants to copy to your clipboard: “${preview}”${[...text].length > [...preview].length ? '…' : ''}`, [
      ['Allow', () => { program.memory.clipboard = 'allowed'; copy(); }],
      ['Not now', () => { program.memory.clipboard = 'refused'; }],
    ]);
  };

  const notes = createNoteLimiter((note, others) => program?.notify?.(note, others));
  const protocols = attachProgramProtocols(term, program && {
    speaks: () => program.speaks(),
    send: data => program.send(data),
    title: title => program.title?.(title),
    progress: percent => program.progress?.(percent),
    status: summary => program.status?.(summary),
    resume: hint => program.resume?.(hint),
    notify: note => notes(note),
    bell: () => program.bell?.(),
    clipboard,
    openUrl: onOpenUrl ? (url: string) => { void onOpenUrl(url); } : undefined,
  });

  // While the program takes the mouse, the hint says how to select
  const mouseHint = `${mac ? 'Option' : 'Shift'}+drag selects text`;
  const restingTitle = (): void => {
    if (term.modes.mouseTrackingMode !== 'none') wrap.title = mouseHint;
    else wrap.removeAttribute('title');
  };

  // Where the reader scrolled up, output leaves them there; this goes back down
  const latest = doc.createElement('button');
  latest.type = 'button';
  latest.className = 'xt-latest';
  latest.textContent = '↓ Latest';
  latest.hidden = true;
  latest.onclick = () => { term.scrollToBottom(); term.focus(); };
  host.append(latest);
  const scrolled = (): void => { latest.hidden = term.buffer.active.viewportY >= term.buffer.active.baseY; };
  let tracking: string = 'none';
  const scrollSubs = [term.onScroll(scrolled), term.onWriteParsed(() => {
    scrolled();
    if (tracking === term.modes.mouseTrackingMode) return;
    tracking = term.modes.mouseTrackingMode;
    restingTitle();
  })];

  // A shared grid is drawn with a CSS scale, which xterm does not know of: give it the pointer
  // where it would be unscaled
  let gridScale = 1;
  const moved = new WeakSet<Event>();
  const unscale = (event: MouseEvent): void => {
    if (gridScale === 1 || moved.has(event)) return;
    const screen = term.element?.querySelector('.xterm-screen');
    if (!screen) return;
    moved.add(event);
    const rect = screen.getBoundingClientRect();
    Object.defineProperties(event, {
      clientX: { value: unscaled(event.clientX, rect.left, gridScale), configurable: true },
      clientY: { value: unscaled(event.clientY, rect.top, gridScale), configurable: true },
    });
  };
  const MOUSE = ['mousedown', 'mousemove', 'mouseup', 'click', 'contextmenu', 'wheel'] as const;
  let dragging = false;
  const onGridMouse = (event: Event): void => {
    if (event.type === 'mousedown') dragging = true;
    unscale(event as MouseEvent);
  };
  // A drag goes on outside the terminal
  const onDrag = (event: MouseEvent): void => {
    if (!dragging) return;
    unscale(event);
    if (event.type === 'mouseup') dragging = false;
  };
  if (getSharedGrid) {
    for (const type of MOUSE) host.addEventListener(type, onGridMouse, true);
    doc.addEventListener('mousemove', onDrag, true);
    doc.addEventListener('mouseup', onDrag, true);
  }

  const syncTheme = (): void => {
    term.options.theme = isLightMode(doc) ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
  };
  let themeObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined' && doc?.documentElement) {
    themeObserver = new MutationObserver(syncTheme);
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  wrap.addEventListener('pointerdown', ev => {
    if ((ev.target as Element | null)?.closest?.('button, .xt-ask, .xt-hint')) return;
    term.focus();
  });

  const formatAnsiPrompt = (): string => (isLightMode(doc)
    ? `\x1b[1;38;2;22;92;67m${prompt()}\x1b[0m `
    : `\x1b[1;38;2;110;211;159m${prompt()}\x1b[0m `);
  let promptCursorRowOffset = 0;

  const rewindToPromptStart = (): string => {
    const up = promptCursorRowOffset > 0 ? `\x1b[${promptCursorRowOffset}A` : '';
    promptCursorRowOffset = 0;
    return `${up}\r\x1b[J`;
  };

  const redrawInlinePrompt = (): void => {
    if (!isInlineShell || busy) return;
    promptActive = true;
    if (lineBuf !== draftTold) {
      draftTold = lineBuf;
      onDraft?.(lineBuf);
    }
    const pfxText = `${prompt()} `;
    const pfx = formatAnsiPrompt();
    const cols = Math.max(term.cols || 80, 1);
    // A pasted command may have several lines: each before the last fills its rows
    const place = (text: string) => {
      const lines = text.split('\n');
      const last = lines.pop() as string;
      return { above: lines.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / cols)), 0), length: last.length };
    };
    const end = place(pfxText + lineBuf);
    const at = place(pfxText + lineBuf.slice(0, cursor));
    const endRow = end.above + Math.floor(Math.max(0, end.length - 1) / cols);
    const targetRow = at.above + Math.floor(at.length / cols);
    const targetCol = at.length % cols;
    const up = endRow > targetRow ? `\x1b[${endRow - targetRow}A` : '';
    const moveCursor = cursor < lineBuf.length ? `${up}\x1b[${targetCol + 1}G` : '';
    term.write(`${rewindToPromptStart()}${pfx}${lineBuf}${moveCursor}`);
    promptCursorRowOffset = cursor < lineBuf.length ? targetRow : endRow;
  };

  const clearInlinePrompt = (): void => {
    if (!isInlineShell || !promptActive) return;
    promptActive = false;
    term.write(rewindToPromptStart());
  };

  const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let runningTimer: ReturnType<typeof setInterval> | null = null;
  let runningVisible = false;
  let runningInterrupting = false;
  let runningFrame = 0;
  let runningLabel = '';

  const clearRunningLine = (): void => {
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

  const paintRunningLine = (): void => {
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
  const typeAhead = (data: string): void => {
    if (data === '\x7f' || data === '\b') { if (ahead.length && ahead.at(-1) !== '\r') ahead.pop(); }
    else if (data === '\x15') ahead = ahead.slice(0, ahead.lastIndexOf('\r') + 1);
    else if (data === '\r' || (!data.startsWith('\x1b') && data >= ' ')) ahead.push(data);
    if (runningVisible) paintRunningLine();
  };
  const takeTyped = (): string => { const typed = ahead.join(''); ahead = []; return typed; };

  const startRunningLine = (cmd: string): void => {
    if (!isInlineShell) return;
    clearRunningLine();
    const prog = String(cmd ?? '').trim().split(/\s+/u)[0] || 'command';
    runningLabel = prog.length > 32 ? `${prog.slice(0, 31)}…` : prog;
    runningFrame = 0;
    runningInterrupting = false;
    paintRunningLine();
    runningTimer = setInterval(paintRunningLine, 120);
  };

  const triggerInterrupt = (): void => {
    ahead = [];
    if (isInlineShell && busy && !runningInterrupting) {
      runningInterrupting = true;
      paintRunningLine();
    }
    if (onInterrupt) void onInterrupt();
  };

  const clicked = (event: MouseEvent): boolean =>
    followsLink(event, { touch: Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches) });

  /** The text under a hyperlink: the whole address where it is written out across wrapped rows. */
  const linkShown = (uri: string, { start, end }: { start: { x: number; y: number }; end: { x: number; y: number } }): string | null => {
    const buffer = term.buffer.active;
    const line = buffer.getLine(start.y - 1);
    if (!line) return null;
    const shown = line.translateToString(false, start.x - 1, end.x);
    if (shown === uri) return shown;
    let first = start.y - 1;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;
    let logical = buffer.getLine(first)?.translateToString(false) ?? '';
    for (let y = first + 1; buffer.getLine(y)?.isWrapped; y++) logical += buffer.getLine(y)?.translateToString(false) ?? '';
    const from = (start.y - 1 - first) * term.cols + start.x - 1;
    const at = logical.lastIndexOf(uri, from);
    return at >= 0 && from + shown.length <= at + uri.length ? uri : shown;
  };

  // Hyperlinks a program names (OSC 8): http(s) only, the address shown, and asked first where the
  // text says something else
  term.options.linkHandler = {
    hover(_event, uri) { wrap.title = `${plainText(uri, 300)}\n${openKey}click to open`; },
    leave: restingTitle,
    activate(event, uri, range) {
      if (!clicked(event)) return;
      const verdict = linkVerdict(uri, linkShown(uri, range));
      if (verdict.kind === 'refuse') return;
      const open = (): void => {
        if (onOpenUrl) void onOpenUrl(verdict.url);
        else window.open(verdict.url, '_blank', 'noopener,noreferrer');
      };
      if (verdict.kind === 'open') open();
      else {
        ask(`This link goes to ${verdict.host}, which its text does not say: ${plainText(verdict.url, 200)}`, [['Open', open], ['Cancel', () => {}]]);
      }
    },
  };

  // File paths (including `/src/...` and `:line:col`) and HTTP(S) URLs open with Ctrl/Cmd+click or tap
  const LINK_RE = /(?:https?:\/\/[^\s"'<>()]+|\/(?:mnt\/)?(?:shared|home|src)\/[A-Za-z0-9._/@-]+(?::\d+(?::\d+)?)?)/gu;
  const linkProvider = typeof term.registerLinkProvider === 'function' ? term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const line = term.buffer.active.getLine(lineNumber - 1);
      if (!line) { callback(undefined); return; }
      const text = line.translateToString(true);
      const links: NonNullable<Parameters<typeof callback>[0]> = [];
      LINK_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LINK_RE.exec(text)) !== null) {
        const value = match[0];
        const startX = match.index + 1;
        const endX = startX + value.length - 1;
        links.push({
          text: value,
          range: { start: { x: startX, y: lineNumber }, end: { x: endX, y: lineNumber } },
          hover() { wrap.title = `${openKey}click to open`; },
          leave: restingTitle,
          activate(event: MouseEvent, linkText: string) {
            if (!clicked(event)) return;
            if (/^https?:\/\//u.test(linkText)) {
              if (onOpenUrl) {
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

  const insertInlineText = (text: string): void => {
    const clean = String(text ?? '').replace(/\r\n?/gu, '\n');
    if (!clean) return;
    lineBuf = lineBuf.slice(0, cursor) + clean + lineBuf.slice(cursor);
    cursor += clean.length;
    redrawInlinePrompt();
  };

  // The keys the program asked to tell apart (Shift+Enter): false where one was sent here. A tty
  // back in line mode gets the usual codes, whatever a program that ended left behind.
  const kitty = (ev: KeyboardEvent): boolean => {
    if (!rawKeys || getLineTty?.()?.raw === false) return true;
    const sequence = kittyKey(ev, protocols.kittyFlags(), { mac });
    if (sequence === null) return true;
    ev.preventDefault();
    term.input(sequence, true);
    return false;
  };

  // Clipboard Copy (Ctrl+C when text selected, Ctrl+Shift+C / Cmd+C) & Paste (Ctrl+V in inline shell, Ctrl+Shift+V / Cmd+V)
  term.attachCustomKeyEventHandler(ev => {
    if (ev.type !== 'keydown') return ev.type !== 'keyup' || kitty(ev);
    const keyLower = ev.key.toLowerCase();
    const isExplicitCopy = ((ev.ctrlKey && ev.shiftKey) || ev.metaKey) && keyLower === 'c';
    const isPlainCtrlCopy = ev.ctrlKey && !ev.shiftKey && !ev.metaKey && !ev.altKey && keyLower === 'c' && term.hasSelection();
    if ((isExplicitCopy || isPlainCtrlCopy) && term.hasSelection()) {
      const sel = term.getSelection();
      if (sel && navigator.clipboard?.writeText) void navigator.clipboard.writeText(sel).catch(() => {});
      if (isPlainCtrlCopy) term.clearSelection();
      return false;
    }
    // Paste is the browser's own: xterm leaves the key alone and the browser fires a paste event
    // (below), so Firefox and Safari need no clipboard permission prompt.
    const isExplicitPaste = ((ev.ctrlKey && ev.shiftKey) || ev.metaKey) && keyLower === 'v';
    const isInlineCtrlPaste = isInlineShell && !rawKeys && ev.ctrlKey && !ev.shiftKey && !ev.metaKey && !ev.altKey && keyLower === 'v';
    if (isExplicitPaste || isInlineCtrlPaste) return false;
    // The browser's own developer tools
    if (ev.ctrlKey && ev.shiftKey && /^[ij]$/iu.test(ev.key)) return false;
    return kitty(ev);
  });
  // Capture Ctrl+C while a shell command is running even if focus is on a child element
  // inside the terminal wrapper or before xterm translates the key to `\x03`.
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (!busy || rawKeys || !onInterrupt) return;
    if (!ev.ctrlKey || ev.shiftKey || ev.metaKey || ev.altKey || ev.key.toLowerCase() !== 'c') return;
    if (term.hasSelection() || String(doc.defaultView?.getSelection?.() ?? '')) return;
    ev.preventDefault();
    ev.stopPropagation();
    triggerInterrupt();
  };
  wrap.addEventListener('keydown', onKeyDown, true);
  // Any paste (keys, the context menu, a phone's Paste) arrives as one event with its text.
  const onPaste = (ev: ClipboardEvent): void => {
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (!text) return;
    // As the program asked for it (bracketed paste), in one call
    if (rawKeys && onRawData) term.paste(sanitizePaste(text));
    // Several lines are one command, which runs on Enter and not before
    else if (isInlineShell) (busy ? typeAhead : insertInlineText)(text.replace(/\r\n?/gu, '\n').replace(/^\n+|\n+$/gu, ''));
  };
  wrap.addEventListener('paste', onPaste, true);

  // Drag-and-drop file upload straight into VFS
  const onDragOver = (ev: DragEvent): void => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.add('xt-drop-active');
  };
  const onDragLeave = (): void => wrap.classList.remove('xt-drop-active');
  const onDrop = (ev: DragEvent): void => {
    if (!onDropFiles) return;
    ev.preventDefault();
    wrap.classList.remove('xt-drop-active');
    const dropped = Array.from(ev.dataTransfer?.files ?? []);
    if (dropped.length) void onDropFiles(dropped);
  };
  wrap.addEventListener('dragover', onDragOver);
  wrap.addEventListener('dragleave', onDragLeave);
  wrap.addEventListener('drop', onDrop);

  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastCols = 0;
  let lastRows = 0;
  const doFit = (): void => {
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
        const grid = getSharedGrid() as TerminalSize | null | undefined;
        if (!grid || !Number.isInteger(grid.cols) || !Number.isInteger(grid.rows) ||
            grid.cols < 2 || grid.rows < 1 || grid.cols > 512 || grid.rows > 512) return;
        if (grid.cols !== prevCols || grid.rows !== prevRows) term.resize(grid.cols, grid.rows);
        // Open on `host`, the terminal has its element and screen
        const element = term.element as HTMLElement;
        const screen = element.querySelector('.xterm-screen') as HTMLElement;
        const w = screen.offsetWidth, h = screen.offsetHeight;
        if (w && h && host.clientWidth && host.clientHeight) {
          const scale = Math.min(host.clientWidth / w, host.clientHeight / h);
          gridScale = scale;
          Object.assign(element.style, {
            width: w + 'px', height: h + 'px', transformOrigin: 'top left',
            transform: 'translateX(' + ((host.clientWidth - w * scale) / 2) + 'px) scale(' + scale + ')',
          });
        }
      } else fitAddon.fit();
      if (rawKeys && (lastTuiText || predictor.lineEcho) && (term.cols !== prevCols || term.rows !== prevRows)) {
        if (predictor.lineEcho) {
          // A layout change is not a guest acknowledgement. Retain the pending
          // canonical echo and cursor without adding bytes to the transcript.
          repaint(lastTuiText + predictor.lineEcho);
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
  let fitRaf = 0;
  const scheduleFit = (): void => {
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(() => { fitRaf = 0; doFit(); });
  };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleFit) : null;
  ro?.observe(host);

  /** Clear and write the output again; a reader who scrolled up stays there. */
  const repaint = (output: string, { fresh = 0, past = false }: { fresh?: number; past?: boolean } = {}): void => {
    const buffer = term.buffer.active;
    const up = buffer.baseY - buffer.viewportY;
    protocols.write('\x1bc' + output, {
      fresh, past,
      done: () => {
        if (up > 0) term.scrollToLine(Math.max(0, term.buffer.active.baseY - up));
        speakAfterWrite('');
      },
    });
  };

  const setPlainFull = (text: string): void => {
    plainLog = text;
    const tail = text.length > MAX_SR_CHARS * 2 ? text.slice(-MAX_SR_CHARS * 2) : text;
    plainMirror = stripAnsi(tail);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
  };

  // A program on the alternate screen (nano, Pi, less) redraws in place: speak what changed on
  // the rendered screen. Otherwise speak the new output lines.
  const speakAfterWrite = (delta: string): void => {
    const buffer = term.buffer?.active;
    if (buffer?.type === 'alternate') {
      const rows: string[] = [];
      for (let i = 0; i < term.rows; i++) rows.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '');
      sayScreen(rows, buffer.cursorY);
    } else if (delta) sayOutput(delta);
  };

  const appendPlainDelta = (delta: string, { speak = true }: { speak?: boolean } = {}): void => {
    if (!delta) return;
    plainLog += delta;
    plainMirror += stripAnsi(delta);
    if (plainMirror.length > MAX_SR_CHARS) plainMirror = plainMirror.slice(-MAX_SR_CHARS);
    srScreen.textContent = plainMirror;
    if (speak) sayOutput(delta);
  };

  const appendBlock: TerminalWidget['appendBlock'] = ({ command, text, errorText = '', error = false, meta = '', promptLabel = null } = {}) => {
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
    const red = (said: string): string => `\x1b[38;2;240;123;77m${said}\x1b[0m`;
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
  const predictRawInput = (data: string | null | undefined): boolean => {
    if (!rawKeys || !data || typeof data !== 'string') return false;
    const predicted = predictTerminalInput(predictor, term, data, { getLineTty, predictMinCol });
    if (!predicted) return false;
    term.write(predicted.displayBytes);
    return true;
  };

  /**
   * Clip a single ANSI-styled row to at most `maxCols` visible columns while preserving
   * CSI/SGR escape sequences, preventing wide desktop TTY frames (e.g. Pi Agent's
   * 80-col status bar) from soft-wrapping onto two lines in narrower split/mobile panes.
   */
  const clipAnsiLine = (line: string, maxCols: number): string => {
    if (!maxCols || maxCols < 1 || !line) return line;
    const escRe = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;
    let out = '';
    let vis = 0;
    let idx = 0;
    let clipped = false;
    let hasSgr = false;
    let m: RegExpExecArray | null;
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
  const fitTranscript = (lines: string[]): string[] => {
    const { cols, rows } = term;
    if (lines.length < 4 || rows < 2 || cols < 2) return lines;
    const promptLine = lines.at(-1) as string; // four or more
    const cursorMatch = /\x1b\[(\d+);(\d+)H(?=\x1b\[\?25h$)/u.exec(promptLine);
    if (!cursorMatch || Number(cursorMatch[1]) !== lines.length) return lines;
    // Reverse video needs actual spaces (erase-to-end ignores inversion).
    const bar = (line: string): string => line.replace(/^(\x1b\[[\d;]*m)([^\x1b]*)\x1b\[0m$/u, (_, style: string, label: string) =>
      style + label.padEnd(cols) + '\x1b[0m');
    const messages = lines.slice(1, -2);
    while (messages.at(-1) === '') messages.pop();
    const visible: string[] = [];
    for (const row of messages) {
      const match = /^(\x1b\[[\d;]*m)([^\x1b]*)\x1b\[0m$/u.exec(row);
      if (!match) { visible.push(row); continue; }
      // Map the guest's dark-screen foreground to the current theme.
      const style = match[1] === '\x1b[38;2;238;243;239m' ? '\x1b[39m' : match[1];
      const text = Array.from(match[2] ?? '');
      let start = 0;
      do {
        let end = start + cols;
        if (end < text.length) {
          const space = text.lastIndexOf(' ', end - 1);
          if (space > start + cols / 2) end = space + 1;
        }
        visible.push(style + text.slice(start, end).join('') + '\x1b[0m');
        start = end;
      } while (start < text.length);
    }
    const result = rows > 2 ? [bar(lines[0] ?? '')] : [];
    const capacity = rows - result.length - 2;
    result.push(...visible.slice(Math.max(0, visible.length - capacity)));
    while (result.length < rows - 2) result.push('');
    // Pan long input horizontally while keeping the styled prompt visible.
    let input = promptLine.slice(0, cursorMatch.index);
    let col = Number(cursorMatch[2]);
    const start = input.lastIndexOf('\x1b[0m') + 4;
    if (col > cols && start >= 4) {
      input = input.slice(0, start) + Array.from(input.slice(start)).slice(col - cols).join('');
      col = cols;
    }
    result.push(bar(lines.at(-2) as string), input + '\x1b[' + rows + ';' + col + 'H\x1b[?25h');
    return result;
  };

  const setAnsiText = (
    text: string | null | undefined,
    { force = false, historical = false, dropped = 0, position }: { force?: boolean; historical?: boolean; dropped?: number; position?: number } = {},
  ): void => {
    const next = String(text ?? '');
    if (dropped) lastTuiText = lastTuiText.slice(dropped);
    if (next === lastTuiText && !force && !predictor.hasUnreconciledEcho) return;
    // How much of the end of this was never acted on. A past step is only looked at.
    const fresh = program && !historical && position !== undefined ? freshChars(program.memory, next, position) : 0;
    // Foreground jobs emit a VT stream. A clear followed by cursor-addressed
    // writes is not a CRLF-delimited frame. Let xterm interpret the stream,
    // including after a resize. Rebuild if local echo moved the cursor or
    // inserted bytes that the authoritative stream has yet to account for.
    const stream = rawKeys && frameLayout === 'stream';
    // Scrubbing is a display change. Comparing a saved frame with unsent
    // typing would count a false mismatch and suppress subsequent echoes.
    if (historical) predictor.clear();
    const { extendsStream, matched, replay } = historical && stream
      ? { extendsStream: false, matched: 0, replay: true }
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
        const painted = synchronizedFrame(frame, next);
        // What the frame adds after the output counts with it
        const tail = painted.length - painted.indexOf(frame) - frame.length;
        protocols.write(painted, { fresh: fresh ? Math.min(fresh, frame.length) + tail : 0, past: historical, done: () => speakAfterWrite('') });
        setPlainFull(frame);
        lastTuiText = next;
        return;
      }
    }
    if (!replay && (lastTuiText || matched) && (stream ? extendsStream : next.startsWith(lastTuiText))) {
      const delta = next.slice(lastTuiText.length);
      if (delta) {
        protocols.write(delta.slice(matched), { fresh, past: historical, done: () => speakAfterWrite(delta) });
        appendPlainDelta(delta, { speak: false });
      }
    } else {
      // Queue RIS (\x1bc) inside xterm's write buffer so full repaints never race with earlier writes.
      repaint(next, { fresh: Math.min(fresh, next.length), past: historical });
      setPlainFull(next);
    }
    lastTuiText = next;
  };

  const clear = (): void => {
    clearRunningLine();
    predictor.clear();
    term.clear();
    term.reset();
    protocols.reset();
    closeAsk();
    lastTuiText = '';
    setPlainFull('');
    hintEl.hidden = true;
    promptActive = false;
    if (isInlineShell && !busy) redrawInlinePrompt();
  };

  const submitLine = async (rawLine: string | null | undefined, { echoed = false }: { echoed?: boolean } = {}): Promise<void> => {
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
      appendBlock({ command: line, text: (err as { message?: string } | null | undefined)?.message ?? String(err), error: true, meta: 'error' });
    } finally {
      clearRunningLine();
      busy = false;
      if (isInlineShell) redrawInlinePrompt();
      // The person may have moved on while it ran (the taskbar, the palette): leave the caret there
      if (refocusAfterCommand(doc?.activeElement, wrap, doc?.body)) term.focus();
      while (ahead.length && !busy) onKey(ahead.shift() as string);
    }
  };

  const handleTabComplete = async (): Promise<void> => {
    if (!onComplete || busy) return;
    const prefix = lineBuf.slice(0, cursor);
    const items = await onComplete(prefix).catch(() => [] as string[]);
    if (!items?.length) {
      hintEl.hidden = true;
      return;
    }
    const lastSpace = prefix.lastIndexOf(' ');
    const token = prefix.slice(lastSpace + 1);
    if (items.length === 1) {
      const only = items[0] ?? '';
      const suffix = only.endsWith('/') ? '' : ' ';
      const next = (lastSpace >= 0 ? `${prefix.slice(0, lastSpace + 1)}${only}` : only) + suffix;
      lineBuf = next + lineBuf.slice(cursor);
      cursor = next.length;
      hintEl.hidden = true;
      redrawInlinePrompt();
      return;
    }
    // Extend to the longest common prefix across candidates (bash/zsh style)
    let common = items[0] ?? '';
    for (let i = 1; i < items.length; i++) {
      const candidate = items[i] ?? '';
      let k = 0;
      const max = Math.min(common.length, candidate.length);
      while (k < max && common.charCodeAt(k) === candidate.charCodeAt(k)) k++;
      common = common.slice(0, k);
      if (!common) break;
    }
    if (common.length > token.length) {
      const next = lastSpace >= 0 ? `${prefix.slice(0, lastSpace + 1)}${common}` : common;
      lineBuf = next + lineBuf.slice(cursor);
      cursor = next.length;
      redrawInlinePrompt();
    }
    hintEl.replaceChildren(...items.map(item => {
      const chip = doc.createElement('button');
      chip.type = 'button';
      chip.textContent = item;
      chip.style.cssText = 'background:none;border:none;color:inherit;font:inherit;cursor:pointer;padding:0 .35rem;border-radius:3px';
      chip.onclick = () => {
        const suffix = item.endsWith('/') ? '' : ' ';
        const curPrefix = lineBuf.slice(0, cursor);
        const space = curPrefix.lastIndexOf(' ');
        const next = (space >= 0 ? `${curPrefix.slice(0, space + 1)}${item}` : item) + suffix;
        lineBuf = next + lineBuf.slice(cursor);
        cursor = next.length;
        hintEl.hidden = true;
        redrawInlinePrompt();
        term.focus();
      };
      return chip;
    }));
    hintEl.hidden = false;
  };

  const findReverseMatch = (query: string, startIdx: number): number => {
    const q = query.toLowerCase();
    for (let i = Math.min(startIdx, history.length - 1); i >= 0; i--) {
      if (!q || String(history[i]).toLowerCase().includes(q)) return i;
    }
    return -1;
  };

  const drawReverseSearch = (): void => {
    if (!reverseSearch) return;
    const matched = reverseSearch.matchIdx >= 0 ? String(history[reverseSearch.matchIdx] ?? '') : '';
    const label = reverseSearch.matchIdx >= 0 ? 'reverse-i-search' : 'failed reverse-i-search';
    promptActive = true;
    term.write(`${rewindToPromptStart()}\x1b[2m(${label})\`${reverseSearch.query}\`: \x1b[0m${matched}`);
    promptCursorRowOffset = 0;
  };

  // Native xterm key handling
  const onKey = (data: string): void => {
    if (rawKeys && onRawData) {
      // Each viewer's pointer crossing the terminal would otherwise write into a shared program
      if (isIdleMotion(data) && !wrap.contains(doc.activeElement)) return;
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
    if (!hintEl.hidden) hintEl.hidden = true;
    if (data === '\x1b') return;
    if (data === '\x1b[1;5D' || data === '\x1b[1;3D' || data === '\x1bb') { // Ctrl+Left / Alt+Left / Alt+B (word back)
      const before = lineBuf.slice(0, cursor);
      const match = before.match(/(\S+\s*|\s+)$/u);
      if (match) { cursor -= match[0].length; redrawInlinePrompt(); }
      return;
    }
    if (data === '\x1b[1;5C' || data === '\x1b[1;3C' || data === '\x1bf') { // Ctrl+Right / Alt+Right / Alt+F (word forward)
      const after = lineBuf.slice(cursor);
      const match = after.match(/^(\s*\S+|\s+)/u);
      if (match) { cursor += match[0].length; redrawInlinePrompt(); }
      return;
    }
    if (data === '\x1b\x7f' || data === '\x1b\b') { // Alt+Backspace (delete previous word)
      const before = lineBuf.slice(0, cursor).replace(/\S+\s*$/u, '');
      lineBuf = before + lineBuf.slice(cursor);
      cursor = before.length;
      redrawInlinePrompt();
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
  // Answers to the program's queries go their own way: they are not typing
  const dataSub = term.onData(data => { if (protocols.typed(data)) onKey(data); });
  // The old mouse encodings come as bytes; only those that are plain text go in
  const binarySub = term.onBinary(data => { if (rawKeys && /^[\x00-\x7f]*$/u.test(data)) onKey(data); });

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
    runCommand: (cmd: string) => submitLine(cmd, { echoed: false }),
    /** What was typed while the command still ran, once: for the program that takes the keyboard over */
    takeTyped,
    focus: () => term.focus(),
    fit: doFit,
    getSize: () => ({ cols: term.cols, rows: term.rows }),
    getPlainText: () => plainMirror,
    getProgramStatus: () => protocols.statusSummary(),
    acknowledgeStatus: () => protocols.acknowledgeStatus(),
    onProcessExit: () => protocols.onProcessExit(),
    destroy() {
      if (program) leaveProgram(program.memory);
      clearRunningLine();
      clearTimeout(resizeTimer);
      clearTimeout(keyTimer);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      ro?.disconnect();
      themeObserver?.disconnect();
      linkProvider?.dispose?.();
      dataSub.dispose();
      binarySub.dispose();
      for (const sub of scrollSubs) sub.dispose();
      protocols.dispose();
      doc.removeEventListener('mousemove', onDrag, true);
      doc.removeEventListener('mouseup', onDrag, true);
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
