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

import { explainFailure, explainLimit, explainMissingCommand, explainMissingModule, wheelhouseNames } from '@chronolog/wasm-os/friendly-errors';

/** The shell's own commands (chronolog-shell: shell.rs, coreutils.rs, and chronolog-tools), for "Did you mean". */
export const SHELL_BUILTINS = Object.freeze(['echo', 'printf', 'pwd', 'true', 'false', 'cat', 'ls', 'll', 'la', 'mkdir', 'rm', 'rmdir',
  'touch', 'cp', 'mv', 'head', 'tail', 'wc', 'grep', 'awk', 'sort', 'uniq', 'tr', 'cut', 'tee', 'find', 'stat', 'uname',
  'whoami', 'id', 'groups', 'who', 'mktemp', 'readlink', 'env', 'tar', 'gzip', 'gunzip', 'zcat', 'cmp', 'comm', 'realpath',
  'diff', 'patch', 'sha256sum', 'sha1sum', 'base64', 'sleep', 'basename', 'dirname', 'seq', 'rev', 'sed', 'date', 'which',
  'chmod', 'ln', 'file', 'dd', 'timeout', 'git', 'npm', 'npx', 'curl', 'wget', 'make', 'zip', 'unzip', 'pytest', 'node',
  'cd', 'export', 'kill', 'read', 'set', 'unset', 'source', 'xargs', 'chronolog']);

const DIM = '\x1b[2m', RED = '\x1b[31m', CYAN = '\x1b[36m', RESET = '\x1b[0m';
// Messages the Desktop itself throws (os-bridge, page.mjs), with the OS's words where one applies.
const PAGE_CODES = [
  [/^vfs_write_rejected:(.+)$/u, match => match[1]],
  [/^wm_refused$/u, () => 'wm:refused'],
];

const strip = text => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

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
  return explained ? { title: explained.title, next: explained.next, code: explained.details, kind: explained.kind } : null;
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
  const missing = /sh: [^\n:]+: command not found/u.test(text);
  const moduleMissing = /ModuleNotFoundError: No module named/u.test(text);
  if (limit) lines.push(`${RED}${limit.title}${RESET} ${limit.next}`);
  else if (missing) {
    const [commands, wheels, installable, canInstall] = await Promise.all([
      context.commands?.() ?? [], Promise.resolve(context.wheels?.() ?? []).catch(() => []), context.installable?.() ?? {}, context.canInstall?.() ?? true]);
    const found = explainMissingCommand(text, { commands, wheels, installable, canInstall });
    if (found?.suggestions.length) lines.push(...found.suggestions.map(s => `${CYAN}${s.text}${RESET}`));
  } else if (moduleMissing) {
    const wheels = await Promise.resolve(context.wheels?.() ?? []).catch(() => []);
    const found = explainMissingModule(text, { wheels });
    if (found) lines.push(`${CYAN}${found.title} ${found.suggestions[0].text}${RESET}`);
  } else if (block.error) {
    const explained = explainFailure(text);
    // A program's own error output stays as it is; only an OS refusal (a code alone) is replaced.
    if (explained && /^\s*[\w:/.-]+\s*$/u.test(text)) {
      return { ...block, text: `${RED}${explained.title}${RESET} ${explained.next}\n${DIM}${explained.details}${RESET}` };
    }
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
 * Append `block` with `append` (the terminal's own appendBlock): always prints the command's own
 * output immediately so slow wheelhouse lookups never stall or reorder terminal prompts, then
 * appends any async "Did you mean" / `pip install` hints underneath once ready. Pure OS refusal
 * codes and limit explanations are applied synchronously before appending.
 */
export function friendlyTerminal(block, append, context) {
  if (!needsFriendly(block)) return append(block);
  const text = strip(block.text);
  const status = Number(/exited with status (\d+)/u.exec(text)?.[1] ?? NaN);
  const limit = explainLimit({ status: Number.isFinite(status) ? status : undefined, stderr: text });
  if (limit) {
    return append({ ...block, text: `${block.text.replace(/\n*$/u, '')}\n${RED}${limit.title}${RESET} ${limit.next}` });
  }
  const missing = /sh: [^\n:]+: command not found/u.test(text);
  const moduleMissing = /ModuleNotFoundError: No module named/u.test(text);
  if (!missing && !moduleMissing) {
    if (block.error) {
      const explained = explainFailure(text);
      if (explained && /^\s*[\w:/.-]+\s*$/u.test(text)) {
        return append({ ...block, text: `${RED}${explained.title}${RESET} ${explained.next}\n${DIM}${explained.details}${RESET}` });
      }
    }
    return append(block);
  }
  // Never withhold the shell's own error text waiting for async wheelhouse resolution.
  append(block);
  const baseLen = block.text.replace(/\n*$/u, '').length;
  return friendlyBlock(block, context).then(enriched => {
    if (!enriched || enriched === block || typeof enriched.text !== 'string') return;
    const hint = enriched.text.slice(baseLen).replace(/^\n+/u, '');
    if (hint) append({ text: hint });
  }, () => {});
}

/** The image's wheel names, read once with `run(cmd)` (an ephemeral OS run); [] when it has none. */
export function wheelhouseReader(run) {
  let names = null;
  return () => (names ??= Promise.resolve(run('cat /pkg/wheels/wheelhouse.json'))
    .then(res => (res?.ok && res.stdout ? wheelhouseNames(JSON.parse(res.stdout)) : []))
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
