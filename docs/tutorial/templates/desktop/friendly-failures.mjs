// Failures in plain words across the Desktop: a terminal block, a toast, the status line and a
// progress note say what happened and what to try next, with the code kept small on its own
// line. The words come from the OS (@chronolog/wasm-os/friendly-errors: every code the OS can
// surface has an entry, checked by its test); this module only places them. Suggestions are
// real: a command close to an installed one, a wheel the image has, a package the page's
// registry offers.
//
//   friendlyBlock(block, context)   a terminal block with the explanation and suggestions added
//   friendlyError(error)            { title, next, code } for a thrown error or refusal
//   showFailure(error, { status })  a toast (desktop-design.mjs) and the status line
//   friendlyTerminal(block, append, context)  append a terminal block, explained when it needs it
//   wheelhouseReader(run)           the image's wheel names, read once (`cat /pkg/wheels/wheelhouse.json`)

import * as osFriendly from '@chronolog/wasm-os/friendly-errors';
const { explainFailure, explainLimit, explainMissingCommand, explainMissingModule, wheelhouseNames } = osFriendly;

/** The shell's own commands (chronolog-shell: shell.rs, coreutils.rs, and chronolog-tools), for "Did you mean". */
export const SHELL_BUILTINS = Object.freeze(['echo', 'printf', 'pwd', 'true', 'false', 'cat', 'ls', 'll', 'la', 'help', 'mkdir', 'rm', 'rmdir',
  'touch', 'cp', 'mv', 'head', 'tail', 'wc', 'grep', 'awk', 'sort', 'uniq', 'tr', 'cut', 'tee', 'find', 'stat', 'uname',
  'whoami', 'id', 'groups', 'who', 'mktemp', 'readlink', 'env', 'tar', 'gzip', 'gunzip', 'zcat', 'cmp', 'comm', 'realpath',
  'diff', 'patch', 'sha256sum', 'sha1sum', 'base64', 'sleep', 'basename', 'dirname', 'seq', 'rev', 'sed', 'date', 'which',
  'chmod', 'ln', 'file', 'dd', 'timeout', 'git', 'npm', 'npx', 'curl', 'wget', 'make', 'zip', 'unzip', 'pytest', 'node',
  'cd', 'export', 'kill', 'read', 'set', 'unset', 'source', 'xargs', 'chronolog']);

const DIM = '\x1b[2m', RED = '\x1b[31m', CYAN = '\x1b[36m', RESET = '\x1b[0m';
export const MISSING_COMMAND_FALLBACK = osFriendly.MISSING_COMMAND_FALLBACK ?? 'Run help or ls /pkg to see available commands.';

// Host/authority/session error codes that can wrap or prefix failures before reaching the terminal.
const EXTRA_CODES = Object.freeze({
  AUTHORITY_UNAUTHORIZED: { title: 'You do not have permission to make this change here.', next: 'Open a private terminal to work on your own copy, or ask the owner or an admin of this page.', kind: 'denied' },
  GUEST_RATE_LIMITED: { title: 'Too many shared writes in a short time.', next: 'Wait a moment and try again, or use a private terminal.', kind: 'unavailable' },
  LOG_OWNER_UNREACHABLE: { title: 'The workspace worker did not answer in time.', next: 'Reload the page and try again.', kind: 'network' },
  LOG_OWNER_CLOSED: { title: 'The workspace connection closed.', next: 'Reload the page to reconnect.', kind: 'unavailable' },
  host_unavailable: { title: 'The workspace host could not be reached.', next: 'Check your connection and try again.', kind: 'network' },
  do_daily_quota_exceeded: { title: 'Daily page service quota reached.', next: 'Wait until UTC midnight or ask the page owner to check plan limits.', kind: 'unavailable' },
  'wm:job_already_running': { title: 'Another program is already running in this terminal.', next: 'Attaching to the running program, or open a new terminal to run a second one.', kind: 'conflict' },
});

// Semantic UNIX-to-sandbox command hints (mirrors upstream `@chronolog/wasm-os/friendly-errors`
// `COMMON_COMMAND_HINTS` so Desktop works consistently before and after a wasm-os bump).
const FALLBACK_COMMAND_HINTS = osFriendly.COMMON_COMMAND_HINTS ?? Object.freeze({
  ll: { requires: ['ls'], text: 'Use ls -la to list all files in long format.', run: 'ls -la' },
  la: { requires: ['ls'], text: 'Use ls -a to list all files including hidden ones.', run: 'ls -a' },
  l: { requires: ['ls'], text: 'Use ls to list files.', run: 'ls' },
  dir: { requires: ['ls'], text: 'Use ls to list files.', run: 'ls' },
  vi: { requires: ['nano'], text: 'Use nano <file> to edit in the terminal, or open File Explorer.', run: 'nano', fallbackText: 'Open File Explorer to edit files.' },
  vim: { requires: ['nano'], text: 'Use nano <file> to edit in the terminal, or open File Explorer.', run: 'nano', fallbackText: 'Open File Explorer to edit files.' },
  nvim: { requires: ['nano'], text: 'Use nano <file> to edit in the terminal, or open File Explorer.', run: 'nano', fallbackText: 'Open File Explorer to edit files.' },
  emacs: { requires: ['nano'], text: 'Use nano <file> to edit in the terminal, or open File Explorer.', run: 'nano', fallbackText: 'Open File Explorer to edit files.' },
  code: { requires: ['nano'], text: 'Use nano <file> to edit in the terminal, or open File Explorer.', fallbackText: 'Open File Explorer to edit files.' },
  apt: { packageManager: true },
  'apt-get': { packageManager: true },
  brew: { packageManager: true },
  dnf: { packageManager: true },
  yum: { packageManager: true },
  apk: { packageManager: true },
  pacman: { packageManager: true },
  ps: { text: 'Open Process Manager from the dock to inspect running processes.' },
  top: { text: 'Open Process Manager from the dock to inspect running processes.' },
  htop: { text: 'Open Process Manager from the dock to inspect running processes.' },
  sudo: { text: 'Commands already run in your sandbox without root — run the command without sudo.' },
  su: { text: 'Commands already run in your sandbox without root — run the command without su.' },
  man: { text: 'Try <cmd> --help, or run help to list available commands.', requires: ['help'], run: 'help', fallbackText: 'Try <cmd> --help or ls /pkg to see available commands.' },
  info: { text: 'Try <cmd> --help, or run help to list available commands.', requires: ['help'], run: 'help', fallbackText: 'Try <cmd> --help or ls /pkg to see available commands.' },
});

function localCommandHint(command, commands) {
  if (!command || !Object.hasOwn(FALLBACK_COMMAND_HINTS, command)) return null;
  const spec = FALLBACK_COMMAND_HINTS[command];
  const installed = new Set(commands);
  if (spec.packageManager) {
    const tools = [];
    if (installed.has('npm')) tools.push('npm install <pkg>');
    if (installed.has('pip') || installed.has('pip3')) tools.push('pip install <pkg>');
    if (installed.has('cargo')) tools.push('cargo add <crate>');
    if (tools.length) {
      const list = tools.length === 1 ? tools[0] : `${tools.slice(0, -1).join(', ')} or ${tools.at(-1)}`;
      return { kind: 'hint', text: `This sandbox runs WebAssembly packages: try ${list}.` };
    }
    return { kind: 'hint', text: 'This sandbox runs WebAssembly packages; run ls /pkg to see what is installed.' };
  }
  const hasRequired = !spec.requires || spec.requires.every(name => installed.has(name));
  if (hasRequired) return { kind: 'hint', text: spec.text, ...(spec.run ? { run: spec.run } : {}) };
  if (spec.fallbackText) return { kind: 'hint', text: spec.fallbackText };
  return null;
}

// Messages the Desktop itself throws (os-bridge, page.mjs), with the OS's words where one applies.
const PAGE_CODES = [
  [/^vfs_write_rejected:(.+)$/u, match => match[1]],
  [/^wm_refused$/u, () => 'wm:refused'],
];

const strip = text => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
const MISSING_RE = /(?:^|\n)sh: ([^\n:]+): command not found/u;

/** Plain words for a thrown error, a refusal or a rejection code; null when there is nothing to add. */
export function friendlyError(error) {
  let text = typeof error === 'string' ? error : error?.code ?? error?.rejectionCode ?? error?.message ?? '';
  for (const [pattern, map] of PAGE_CODES) { const m = pattern.exec(String(text)); if (m) text = map(m); }
  if (text === 'wm:already_seated') return { title: 'You already have a seat.', next: 'Choose Resume to play here.', code: text, kind: 'conflict' };
  if (text === 'wm:seat_changed' || text === 'wm:seat_taken') return {
    title: 'The seat selection changed.', next: 'Open Players and choose an available seat.', code: text, kind: 'conflict',
  };
  // The process tree prefixes the runner's failure. Keep the complete code for reports.
  if (typeof text === 'string' && text.startsWith('proc:wasi:')) {
    const cause = explainFailure(text.slice(5));
    if (cause) return { title: cause.title, next: cause.next, code: text, kind: cause.kind };
  }
  const explained = explainFailure(typeof error === 'object' && error ? { ...error, code: text } : text);
  if (explained) return { title: explained.title, next: explained.next, code: explained.details, kind: explained.kind };
  // Extract known authority/host/session codes even inside multi-word error messages.
  const fullText = [text, typeof error === 'object' && error?.message ? error.message : ''].filter(Boolean).join(' ');
  for (const [code, entry] of Object.entries(EXTRA_CODES)) {
    if (new RegExp(`(?<![A-Za-z0-9_])${code}(?![A-Za-z0-9_])`, 'u').test(fullText)) {
      return { title: entry.title, next: entry.next, code, kind: entry.kind };
    }
  }
  // If `error.code` wasn't matched directly, also inspect `error.message` for embedded OS codes.
  if (typeof error === 'object' && error && typeof error.message === 'string' && error.message !== text) {
    const fromMsg = explainFailure(error.message);
    if (fromMsg) return { title: fromMsg.title, next: fromMsg.next, code: fromMsg.code, kind: fromMsg.kind };
  }
  return null;
}

// A rejected exec can roll back its sibling updates. Show the cause even when it came last.
export function procFailureReason(outcomes = []) {
  const reasons = outcomes.filter(o => o.outcome !== 'accepted' && o.reason).map(o => o.reason);
  return reasons.find(reason => !String(reason).startsWith('ATOMIC_FACT_')) ?? reasons[0] ?? 'local_proc_refused';
}

// A thrown job failure goes straight to the terminal widget. Preserve both the explanation
// in the transcript and the original code for the progress indicator.
export function jobFailure(code) {
  const explanation = friendlyError(code);
  const message = explanation ? `${explanation.title} ${explanation.next}\n${code}` : code;
  return Object.assign(new Error(message), { code, outcome: 'rejected' });
}

function syncMissingSuggestions(text, context = {}) {
  const commands = context.commands?.() ?? [];
  const installable = context.installable?.() ?? {};
  const canInstall = context.canInstall?.() ?? true;
  const found = explainMissingCommand(text, { commands, wheels: [], installable, canInstall });
  if (!found) return null;
  let suggestions = found.suggestions ?? [];
  if (!osFriendly.COMMON_COMMAND_HINTS) {
    const hint = localCommandHint(found.command, commands);
    if (hint) {
      suggestions = [hint, ...suggestions.filter(s => s.kind !== 'typo')];
    }
  }
  return { command: found.command, suggestions, fallback: found.fallback ?? MISSING_COMMAND_FALLBACK };
}

function formatCodeReplacement(block, text) {
  if (!block.error) return null;
  // Keep multi-line program stdout/stderr intact unless the block itself is a runtime/refusal error.
  const isErrorMeta = block.meta === 'error' || block.meta === 'refused';
  if (text.includes('\n') && !isErrorMeta) return null;
  const explained = friendlyError(text);
  if (!explained) return null;
  const detail = /^\s*[\w:/.-]+\s*$/u.test(text) ? explained.code : text.trim();
  return { ...block, text: `${RED}${explained.title}${RESET} ${explained.next}\n${DIM}${detail}${RESET}` };
}

/**
 * A terminal block with plain words added: a refusal's explanation, a time or memory limit, and
 * suggestions for a missing command or Python module. `context`: `commands()` installed command
 * names, `wheels()` the wheelhouse's distribution names (may be async), `installable()` name ->
 * install command, `canInstall()`. Returns the same block when there is nothing to add.
 */
export async function friendlyBlock(block, context = {}) {
  if (!block || typeof block.text !== 'string') return block;
  const text = strip(block.text);
  const lines = [];
  const status = Number(/exited with status (\d+)/u.exec(text)?.[1] ?? NaN);
  const limit = explainLimit({ status: Number.isFinite(status) ? status : undefined, stderr: text });
  const missing = MISSING_RE.test(text);
  const moduleMissing = /ModuleNotFoundError: No module named/u.test(text);
  if (limit) lines.push(`${RED}${limit.title}${RESET} ${limit.next}`);
  else if (missing) {
    const sync = syncMissingSuggestions(text, context);
    if (sync?.suggestions.length) {
      lines.push(...sync.suggestions.map(s => `${CYAN}${s.text}${RESET}`));
    } else if (sync) {
      const wheels = await Promise.resolve(context.wheels?.() ?? []).catch(() => []);
      const asyncFound = explainMissingCommand(text, { commands: [], wheels, installable: {}, canInstall: context.canInstall?.() ?? true });
      const pipOnly = (asyncFound?.suggestions ?? []).filter(s => s.kind === 'pip');
      if (pipOnly.length) lines.push(...pipOnly.map(s => `${CYAN}${s.text}${RESET}`));
    }
  } else if (moduleMissing) {
    const wheels = await Promise.resolve(context.wheels?.() ?? []).catch(() => []);
    const found = explainMissingModule(text, { wheels });
    if (found) lines.push(`${CYAN}${found.title} ${found.suggestions[0].text}${RESET}`);
  } else {
    const replaced = formatCodeReplacement(block, text);
    if (replaced) return replaced;
  }
  if (!lines.length) return block;
  return { ...block, text: `${block.text.replace(/\n*$/u, '')}\n${lines.join('\n')}` };
}

/** Show a failure as a toast and on the status line, in plain words when the OS has them. */
export async function showFailure(error, { status = null, design = null } = {}) {
  const friendly = friendlyError(error);
  const message = friendly ? `${friendly.title} ${friendly.next}` : (error?.message ?? String(error));
  if (status) {
    status.textContent = friendly ? friendly.title : message;
    status.title = friendly?.code ?? '';
  }
  const { toast } = design ?? await import('./desktop-design.mjs');
  toast(message, { tone: 'danger' });
  return friendly;
}

/** Whether a terminal block may need words added (a cheap check before the async work). */
export const needsFriendly = block => typeof block?.text === 'string' && (Boolean(block.error) ||
  /command not found|ModuleNotFoundError|CPU time limit exceeded|exited with status 152/u.test(block.text));

/**
 * Append `block` with `append` (the terminal's own appendBlock):
 * - Time limits, error-code translations, and command-not-found typo/semantic hints are computed
 *   and attached SYNCHRONOUSLY right with the error block (zero Wasm or async delay).
 * - Only when a missing command has no synchronous suggestion (or on `ModuleNotFoundError`) does
 *   it check `wheelhouse.json` asynchronously, appending a `pip install` suggestion or a clean
 *   discovery fallback (`Run help or ls /pkg to see available commands.`).
 */
export function friendlyTerminal(block, append, context) {
  if (!needsFriendly(block)) return append(block);
  const text = strip(block.text);
  const status = Number(/exited with status (\d+)/u.exec(text)?.[1] ?? NaN);
  const limit = explainLimit({ status: Number.isFinite(status) ? status : undefined, stderr: text });
  if (limit) {
    return append({ ...block, text: `${block.text.replace(/\n*$/u, '')}\n${RED}${limit.title}${RESET} ${limit.next}` });
  }
  const missing = MISSING_RE.test(text);
  if (missing) {
    const sync = syncMissingSuggestions(text, context);
    if (sync?.suggestions.length) {
      const hints = sync.suggestions.map(s => `${CYAN}${s.text}${RESET}`).join('\n');
      return append({ ...block, text: `${block.text.replace(/\n*$/u, '')}\n${hints}` });
    }
    // Nothing synchronous matched: print the shell line immediately, then check wheels lazily.
    append(block);
    return Promise.resolve(context?.wheels?.() ?? []).then(wheels => {
      const found = explainMissingCommand(text, { commands: [], wheels, installable: {}, canInstall: context?.canInstall?.() ?? true });
      const pip = (found?.suggestions ?? []).filter(s => s.kind === 'pip');
      if (pip.length) {
        append({ text: pip.map(s => `${CYAN}${s.text}${RESET}`).join('\n') });
      } else {
        append({ text: `${CYAN}${sync?.fallback ?? MISSING_COMMAND_FALLBACK}${RESET}` });
      }
    }, () => {
      append({ text: `${CYAN}${sync?.fallback ?? MISSING_COMMAND_FALLBACK}${RESET}` });
    });
  }
  const moduleMissing = /ModuleNotFoundError: No module named/u.test(text);
  if (moduleMissing) {
    append(block);
    return Promise.resolve(context?.wheels?.() ?? []).then(wheels => {
      const found = explainMissingModule(text, { wheels });
      if (found) append({ text: `${CYAN}${found.title} ${found.suggestions[0].text}${RESET}` });
    }, () => {});
  }
  const replaced = formatCodeReplacement(block, text);
  if (replaced) return append(replaced);
  return append(block);
}

/**
 * The image's wheel names, read once: accepts either a direct text reader
 * `() => os.file('/pkg/wheels/wheelhouse.json').readText()` (zero Wasm spawn) or a legacy
 * shell runner `(cmd) => os.run(cmd)` returning `{ ok, stdout }`. Returns `[]` when unavailable.
 */
export function wheelhouseReader(read) {
  let names = null;
  return () => (names ??= Promise.resolve()
    .then(() => read('cat /pkg/wheels/wheelhouse.json'))
    .then(res => {
      const raw = typeof res === 'string' ? res : (res?.ok && typeof res.stdout === 'string' ? res.stdout : null);
      return raw ? wheelhouseNames(JSON.parse(raw)) : [];
    })
    .catch(() => []));
}

/** A byte count in plain words: 512 B, 340 KB, 2.1 MB. */
export const formatBytes = n => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);

/**
 * Real progress for cold content: what this device received since the start (content from peers
 * and the log service, and checkpoints), read from the page Worker's `lazy.counters`. Each call of
 * the returned function resolves to the bytes received so far, or null when none (or unknown).
 */
export function receivedSince(read) {
  let base = null;
  return async () => {
    const counts = await Promise.resolve().then(read).catch(() => null);
    if (!counts) return null;
    const total = (Number(counts.nodeBytes) || 0) + (Number(counts.checkpointBytes) || 0);
    base ??= total;
    return total > base ? total - base : null;
  };
}
