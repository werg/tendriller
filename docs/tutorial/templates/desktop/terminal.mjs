/**
 * Zero-dependency ANSI/VT100 Terminal UI component for Tendriller & Chronolog OS.
 *
 * Supports:
 * - ANSI SGR color & style codes (16 standard/bright colors, bold, dim, italic, underline, reset)
 * - Screen clear (`\x1b[2J`, `\x1b[H`)
 * - Command history (`ArrowUp`, `ArrowDown`, persisted in localStorage)
 * - Tab completion against `chronolog/vfs` (`readdir`) + installed `/pkg/*` commands (<2 ms)
 * - Keyboard shortcuts: `Ctrl+L` (clear), `Ctrl+C` (interrupt / SIGINT)
 * - Two modes:
 *   1. `shell`: runs commands on `os/<name>` (auto-ephemeral reads, `attest: 'deferred'` writes,
 *      or isolated `session.branch({ domain: 'os' })` local mode with Publish/Reset).
 *   2. `tui`: attaches directly to a live Asyncify `chronolog/proc-tree` PID (`tui-repl.wasm`),
 *      streaming `stdout` / `stdoutDelta`, sending `deliver(stdin, step: true)`, and emitting
 *      `resize(cols, rows, step: true)` (`SIGWINCH`)!
 */

const ANSI_COLORS = {
  30: '#1e293b', 31: '#f87171', 32: '#34d399', 33: '#fbbf24',
  34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#e2e8f0',
  90: '#94a3b8', 91: '#fca5a5', 92: '#6ee7b7', 93: '#fde047',
  94: '#93c5fd', 95: '#d8b4fe', 96: '#67e8f9', 97: '#f8fafc',
};

const ANSI_RE = /\x1b\[([0-9;]*)([A-Za-z])/gu;

/** Parse an ANSI string into styled spans, handling `\x1b[2J` clear-screen resets cleanly. */
export function renderAnsiToFragment(text) {
  let raw = String(text ?? '');
  const clearIdx = raw.lastIndexOf('\x1b[2J');
  if (clearIdx >= 0) {
    raw = raw.slice(clearIdx + 4).replace(/^\x1b\[H/u, '');
  }
  raw = raw.replace(/\r\n/gu, '\n');

  const frag = document.createDocumentFragment();
  let color = null;
  let bold = false;
  let dim = false;
  let underline = false;
  let last = 0;

  const pushText = slice => {
    if (!slice) return;
    if (!color && !bold && !dim && !underline) {
      frag.append(document.createTextNode(slice));
      return;
    }
    const span = document.createElement('span');
    if (color) span.style.color = color;
    if (bold) span.style.fontWeight = '700';
    if (dim) span.style.opacity = '0.68';
    if (underline) span.style.textDecoration = 'underline';
    span.textContent = slice;
    frag.append(span);
  };

  for (const match of raw.matchAll(ANSI_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) pushText(raw.slice(last, idx));
    last = idx + match[0].length;
    const code = match[2];
    if (code === 'm') {
      const nums = (match[1] || '0').split(';').map(n => Number(n || 0));
      for (const n of nums) {
        if (n === 0) { color = null; bold = false; dim = false; underline = false; }
        else if (n === 1) bold = true;
        else if (n === 2) dim = true;
        else if (n === 4) underline = true;
        else if (n === 22) { bold = false; dim = false; }
        else if (n === 24) underline = false;
        else if (n === 39) color = null;
        else if (ANSI_COLORS[n]) color = ANSI_COLORS[n];
      }
    }
  }
  if (last < raw.length) pushText(raw.slice(last));
  return frag;
}

const BUILTIN_COMMANDS = [
  'ls', 'cat', 'echo', 'printf', 'pwd', 'cd', 'mkdir', 'rm', 'cp', 'mv', 'touch',
  'head', 'tail', 'wc', 'sort', 'uniq', 'grep', 'sed', 'awk', 'cut', 'tr', 'find',
  'xargs', 'patch', 'tar', 'git', 'chronolog', 'clear', 'help',
];

/**
 * Autocomplete the current token against built-ins, installed `/pkg/*`, and `vfs` `readdir`.
 */
export async function completeTerminalInput({ text, cwd, view, packages = [] }) {
  const parts = text.split(/\s+/u);
  const token = parts[parts.length - 1] ?? '';
  if (parts.length <= 1 && !token.includes('/')) {
    const pool = [...new Set([...BUILTIN_COMMANDS, ...packages])].sort();
    const hits = pool.filter(c => c.startsWith(token));
    if (hits.length === 1) return { completed: hits[0] + ' ', matches: hits };
    return { completed: null, matches: hits.slice(0, 12) };
  }
  const slash = token.lastIndexOf('/');
  const dirPart = slash >= 0 ? token.slice(0, slash + 1) : '';
  const prefix = slash >= 0 ? token.slice(slash + 1) : token;
  const baseMnt = dirPart.startsWith('/mnt')
    ? dirPart
    : dirPart.startsWith('/') ? `/mnt${dirPart}` : `${cwd.replace(/\/+$/u, '')}/${dirPart}`;
  const vfsDir = baseMnt.replace(/^\/mnt/u, '').replace(/\/+$/u, '') || '/';
  let entries = [];
  try {
    const list = await view.query('vfs', { query: 'readdir', arguments: { path: vfsDir } });
    if (Array.isArray(list)) entries = list;
  } catch {}
  const names = entries
    .map(e => {
      const name = String(e.path ?? '').split('/').pop() ?? '';
      return e.kind === 'dir' ? `${name}/` : name;
    })
    .filter(n => n.startsWith(prefix))
    .sort();
  if (names.length === 1) {
    const before = text.slice(0, text.length - token.length);
    return { completed: `${before}${dirPart}${names[0]}`, matches: names };
  }
  return { completed: null, matches: names.slice(0, 12) };
}

/**
 * Mount a full interactive ANSI Terminal inside `container`.
 *
 * Options:
 * - `mode`: `'shell'` | `'tui'`
 * - `prompt`: `() => string`
 * - `historyKey`: localStorage key for command history
 * - `onSubmit(line)`: async handler for a submitted line
 * - `onInterrupt()`: optional `Ctrl+C` handler
 * - `onComplete(text)`: optional Tab-completion handler
 */
export function createTerminalWidget(container, {
  mode = 'shell',
  prompt = () => '$',
  historyKey = 'chronolog-term-history',
  placeholder = 'Type a command (Tab to complete, ↑/↓ history, Ctrl+L clear)…',
  onSubmit,
  onInterrupt = null,
  onComplete = null,
} = {}) {
  let history = [];
  try { history = JSON.parse(localStorage.getItem(historyKey) || '[]'); } catch {}
  let histIdx = history.length;

  const root = document.createElement('div');
  root.className = 'cterm';

  const screen = document.createElement('div');
  screen.className = 'cterm-screen';

  const hint = document.createElement('div');
  hint.className = 'cterm-hint';
  hint.hidden = true;

  const form = document.createElement('form');
  form.className = 'cterm-input-row';

  const promptEl = document.createElement('span');
  promptEl.className = 'cterm-prompt';
  promptEl.textContent = prompt();

  const input = document.createElement('input');
  input.className = 'cterm-input';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = placeholder;

  form.append(promptEl, input);
  root.append(screen, hint, form);
  container.replaceChildren(root);

  const scrollBottom = () => { screen.scrollTop = screen.scrollHeight; };

  const setAnsiText = text => {
    screen.replaceChildren();
    const pre = document.createElement('pre');
    pre.className = 'cterm-pre';
    pre.append(renderAnsiToFragment(text));
    screen.append(pre);
    scrollBottom();
  };

  const appendBlock = ({ header = null, text = '', error = false, meta = null }) => {
    const block = document.createElement('div');
    block.className = 'cterm-block';
    if (header) {
      const h = document.createElement('div');
      h.className = 'cterm-line-head';
      const cmdSpan = document.createElement('span');
      cmdSpan.className = 'cterm-cmd';
      cmdSpan.textContent = header;
      h.append(cmdSpan);
      if (meta) {
        const m = document.createElement('span');
        m.className = 'cterm-meta';
        m.textContent = meta;
        h.append(m);
      }
      block.append(h);
    }
    if (text) {
      const pre = document.createElement('pre');
      pre.className = error ? 'cterm-pre err' : 'cterm-pre';
      pre.append(renderAnsiToFragment(text));
      block.append(pre);
    }
    screen.append(block);
    scrollBottom();
  };

  const clear = () => { screen.replaceChildren(); };
  const refreshPrompt = () => { promptEl.textContent = prompt(); };

  input.addEventListener('keydown', async event => {
    if (event.key === 'ArrowUp') {
      if (history.length === 0) return;
      event.preventDefault();
      histIdx = Math.max(0, histIdx - 1);
      input.value = history[histIdx] ?? '';
      return;
    }
    if (event.key === 'ArrowDown') {
      if (history.length === 0) return;
      event.preventDefault();
      histIdx = Math.min(history.length, histIdx + 1);
      input.value = history[histIdx] ?? '';
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      clear();
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      input.value = '';
      hint.hidden = true;
      if (onInterrupt) await onInterrupt();
      return;
    }
    if (event.key === 'Tab' && onComplete) {
      event.preventDefault();
      const res = await onComplete(input.value);
      if (res?.completed) {
        input.value = res.completed;
        hint.hidden = true;
      } else if (res?.matches?.length) {
        hint.textContent = res.matches.join('  ');
        hint.hidden = false;
      } else {
        hint.hidden = true;
      }
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const line = input.value;
    if (!line.trim() && mode === 'shell') return;
    input.value = '';
    hint.hidden = true;
    if (line.trim() && history[history.length - 1] !== line) {
      history.push(line);
      history = history.slice(-100);
      try { localStorage.setItem(historyKey, JSON.stringify(history)); } catch {}
    }
    histIdx = history.length;
    if (line.trim() === 'clear' && mode === 'shell') {
      clear();
      return;
    }
    if (onSubmit) await onSubmit(line);
    refreshPrompt();
  });

  screen.addEventListener('click', () => {
    if (!window.getSelection()?.toString()) input.focus();
  });

  return {
    root,
    screen,
    input,
    setAnsiText,
    appendBlock,
    clear,
    refreshPrompt,
    focus: () => input.focus(),
  };
}
