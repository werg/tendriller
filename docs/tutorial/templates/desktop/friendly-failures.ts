// Failures in plain words across the Desktop: a terminal block, a toast, the status line and a
// progress note say what happened and what to try next, with the code kept small on its own
// line. The words come from the OS (@chronolog/wasm-os/friendly-errors: every code the OS can
// surface has an entry, checked by its test); this module only places them. Suggestions are
// real: a command close to an installed one, a wheel the image has, a package the page's
// registry offers.
//
//   friendlyBlock(block, context)   a terminal block with the explanation and suggestions added
//   friendlyError(error)            { title, next, code } for a thrown error or refusal
//   showFailure(error, { status })  a toast (desktop-design.ts) and the status line
//   friendlyTerminal(block, append, context)  append a terminal block, explained when it needs it
//   wheelhouseReader(run)           the image's wheel names, read once (`cat /pkg/wheels/wheelhouse.json`)

import { explainFailure, explainLimit, explainMissingCommand, explainMissingModule, wheelhouseNames, MISSING_COMMAND_FALLBACK } from '@chronolog/wasm-os/friendly-errors';
import type { TerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { ELECTRON_EXNREF_FLAG, engineSupport } from './engine-support.ts';

export { MISSING_COMMAND_FALLBACK };

/** The shell's own commands (chronolog-shell: shell.rs, coreutils.rs, and chronolog-tools), for "Did you mean". */
export const SHELL_BUILTINS = Object.freeze(['echo', 'printf', 'pwd', 'true', 'false', 'cat', 'ls', 'll', 'la', 'help', 'mkdir', 'rm', 'rmdir',
  'touch', 'cp', 'mv', 'head', 'tail', 'wc', 'grep', 'awk', 'sort', 'uniq', 'tr', 'cut', 'tee', 'find', 'stat', 'uname',
  'whoami', 'id', 'groups', 'who', 'mktemp', 'readlink', 'env', 'tar', 'gzip', 'gunzip', 'zcat', 'cmp', 'comm', 'realpath',
  'diff', 'patch', 'sha256sum', 'sha1sum', 'base64', 'sleep', 'basename', 'dirname', 'seq', 'rev', 'sed', 'date', 'which',
  'chmod', 'ln', 'file', 'dd', 'timeout', 'git', 'npm', 'npx', 'curl', 'wget', 'make', 'zip', 'unzip', 'pytest', 'node',
  'cd', 'export', 'kill', 'read', 'set', 'unset', 'source', 'xargs', 'chronolog', 'tendril']);

const DIM = '\x1b[2m', RED = '\x1b[31m', CYAN = '\x1b[36m', RESET = '\x1b[0m';

// Host/authority/session error codes that can wrap or prefix failures before reaching the terminal.
const EXTRA_CODES: Readonly<Record<string, { title: string; next: string; kind: string }>> = Object.freeze({
  CONTENT_RATE_LIMITED: { title: 'Sync paused briefly (upload rate limit).', next: 'Your app keeps running locally and will catch up automatically in a few seconds.', kind: 'unavailable' },
  // The page is starting new access keys (a reader's access ended, or one was removed): the write
  // waits and goes out under the new keys by itself. A pending state, never a failure
  EPOCH_EXPIRED: { title: 'Updating access keys…', next: 'Your changes are saved and go out in a moment.', kind: 'pending' },
  EPOCH_ROTATION_REQUIRED: { title: 'Updating access keys…', next: 'Your changes are saved and go out in a moment.', kind: 'pending' },
  INGRESS_RATE_LIMITED: { title: 'Sync paused briefly (write rate limit).', next: 'Your app keeps running locally and will catch up automatically in a few seconds.', kind: 'unavailable' },
  LOG_OWNER_UNREACHABLE: { title: 'The workspace worker did not answer in time.', next: 'Reload the page and try again.', kind: 'network' },
  LOG_OWNER_CLOSED: { title: 'The workspace connection closed.', next: 'Reload the page to reconnect.', kind: 'unavailable' },
  host_unavailable: { title: 'The workspace host could not be reached.', next: 'Check your connection and try again.', kind: 'network' },
  do_daily_quota_exceeded: { title: 'Daily page service quota reached.', next: 'Wait until UTC midnight or ask the page owner to check plan limits.', kind: 'unavailable' },
  'wm:job_already_running': { title: 'Another program is already running in this terminal.', next: 'Attaching to the running program, or open a new terminal to run a second one.', kind: 'conflict' },
  PROC_PREPARE_TIMEOUT: { title: 'Preparing terminal input timed out.', next: 'Downloading the process checkpoint or running the step took too long. Click Retry or Discard draft.', kind: 'network' },
  PROC_SEND_TIMEOUT: { title: 'Sending terminal input timed out.', next: 'Click Check receipt to verify whether the input landed without sending it twice.', kind: 'network' },
  fetch_response_too_large: { title: 'The downloaded response exceeded the 8 MiB single-request limit.', next: 'Try a smaller package or fetch a narrower URL.', kind: 'limit-size' },
  fetch_destination_blocked: { title: 'This network destination is blocked by the host relay.', next: 'Private network addresses and restricted endpoints cannot be fetched from the workspace.', kind: 'denied' },
  HTTP_NO_RESPONSE: { title: 'The network request did not complete.', next: 'Check the URL or your connection and try again.', kind: 'network' },
});

// Messages the Desktop itself throws (os-bridge, page.ts), with the OS's words where one applies.
export type TerminalBlock = NonNullable<Parameters<TerminalWidget['appendBlock']>[0]>;

/** What the OS can suggest from. */
export interface SuggestionContext {
  commands?: () => string[] | undefined;
  wheels?: () => string[] | Promise<string[]>;
  installable?: () => Record<string, string> | undefined;
  canInstall?: () => boolean;
}

/** A thrown error or a refusal, as far as it is read here. */
export interface Failure {
  code?: string;
  rejectionCode?: string;
  message?: string;
}

/** A failure in plain words. */
export interface FriendlyError {
  title: string;
  next: string;
  code?: string;
  kind?: string;
}

const PAGE_CODES: [RegExp, (match: RegExpExecArray) => string][] = [
  [/^vfs_write_rejected:(.+)$/u, match => match[1] ?? ''],
  [/^wm_refused$/u, () => 'wm:refused'],
];

const strip = (text: unknown): string => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
const MISSING_RE = /(?:^|\n)sh: ([^\n:]+): command not found/u;
const EXNREF_COMPILE_RE = /\b(?:exnref|try_table|throw_ref|wasm-eh)\b|invalid opcode 0x1f|unknown value type 0x69|exception handling/iu;
const WASM_COMPILE_RE = /WebAssembly\.CompileError|\bCompileError\b|wasi:compile/iu;

function isExnrefCompileError(text: string): boolean {
  if (EXNREF_COMPILE_RE.test(text)) return true;
  return !engineSupport.hasExnref && WASM_COMPILE_RE.test(text);
}

const EXNREF_FRIENDLY_ERROR: FriendlyError = Object.freeze({
  title: 'This program needs WebAssembly exception handling (exnref).',
  next: `Running in compatibility mode without exnref (used by Python, Lua, less and diff). Open in Chrome 137+, Electron 37+, Safari 18.4+ or Firefox 131+, or launch Electron with: ${ELECTRON_EXNREF_FLAG}`,
  code: 'wasm_exnref_unsupported',
  kind: 'unsupported',
});

/**
 * Whether a session's `syncError` is a transient pending state, not a failure: the page is updating
 * its access keys and the queued write goes out once it has (Chronolog keeps it and retries).
 */
export function pendingSync(syncError: unknown): boolean {
  return typeof syncError === 'string' && /^(?:EPOCH_EXPIRED|EPOCH_ROTATION_REQUIRED)\b/u.test(syncError);
}

/** Plain words for a thrown error, a refusal or a rejection code; null when there is nothing to add. */
export function friendlyError(error: unknown): FriendlyError | null {
  const failure = (typeof error === 'string' ? null : error) as Failure | null | undefined;
  let text = typeof error === 'string' ? error : failure?.code ?? failure?.rejectionCode ?? failure?.message ?? '';
  for (const [pattern, map] of PAGE_CODES) { const m = pattern.exec(String(text)); if (m) text = map(m); }
  if (text === 'wm:already_seated') return { title: "You're already playing in another tab.", next: 'Choose Resume to play here.', code: text, kind: 'conflict' };
  if (text === 'wm:seat_changed' || text === 'wm:seat_taken') return {
    title: 'Someone else joined first.', next: 'Open Players to see who plays, or keep watching.', code: text, kind: 'conflict',
  };
  // The process tree prefixes the runner's failure. Keep the complete code for reports.
  if (typeof text === 'string' && text.startsWith('proc:wasi:')) {
    const cause = explainFailure(text.slice(5));
    if (cause) return { title: cause.title, next: cause.next, code: text, kind: cause.kind };
  }
  const explained = explainFailure(
    typeof error === 'object' && error
      ? { ...error, code: text ?? undefined, ...(failure?.message != null ? { message: failure.message } : { message: undefined }) }
      : (text ?? undefined),
  );
  if (explained) return { title: explained.title, next: explained.next, code: explained.details ?? undefined, kind: explained.kind };
  // Extract known authority/host/session codes even inside multi-word error messages.
  const fullText = [text, typeof error === 'object' && failure?.message ? failure.message : ''].filter(Boolean).join(' ');
  if (isExnrefCompileError(fullText)) return EXNREF_FRIENDLY_ERROR;
  if (/handle_cross_request_promise_resolution|promise was created by a request that has since ended/iu.test(fullText)) {
    return {
      title: 'Workspace sync hiccuped.',
      next: 'Your personal desktop is unaffected; reconnect will retry automatically.',
      code: 'worker_request_interrupted',
      kind: 'network',
    };
  }
  for (const [code, entry] of Object.entries(EXTRA_CODES)) {
    if (new RegExp(`(?<![A-Za-z0-9_])${code}(?![A-Za-z0-9_])`, 'u').test(fullText)) {
      return { title: entry.title, next: entry.next, code, kind: entry.kind };
    }
  }
  // If `error.code` wasn't matched directly, also inspect `error.message` for embedded OS codes.
  if (typeof error === 'object' && error && typeof failure?.message === 'string' && failure.message !== text) {
    const fromMsg = explainFailure(failure.message);
    if (fromMsg) return { title: fromMsg.title, next: fromMsg.next, code: fromMsg.code, kind: fromMsg.kind };
  }
  return null;
}

// A rejected exec can roll back its sibling updates. Show the cause even when it came last.
export function procFailureReason(outcomes: readonly { outcome?: string; reason?: string | null }[] = []): string {
  const reasons = outcomes.filter(o => o.outcome !== 'accepted' && o.reason).map(o => o.reason);
  return reasons.find(reason => !String(reason).startsWith('ATOMIC_FACT_')) ?? reasons[0] ?? 'local_proc_refused';
}

// A thrown job failure goes straight to the terminal widget. Preserve both the explanation
// in the transcript and the original code for the progress indicator.
export function jobFailure(code: string) {
  const explanation = friendlyError(code);
  const message = explanation ? `${explanation.title} ${explanation.next}\n${code}` : code;
  return Object.assign(new Error(message), { code, outcome: 'rejected' });
}

function syncMissingSuggestions(text: string, context: SuggestionContext = {}) {
  const commands = context.commands?.() ?? [];
  const installable = context.installable?.() ?? {};
  const canInstall = context.canInstall?.() ?? true;
  const found = explainMissingCommand(text, { commands, wheels: [], installable, canInstall });
  if (!found) return null;
  return { command: found.command, suggestions: found.suggestions ?? [], fallback: found.fallback ?? MISSING_COMMAND_FALLBACK };
}

function formatCodeReplacement(block: TerminalBlock, text: string): TerminalBlock | null {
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
export async function friendlyBlock(block: TerminalBlock, context: SuggestionContext = {}): Promise<TerminalBlock> {
  if (!block || typeof block.text !== 'string') return block;
  const text = strip(block.text);
  const lines: string[] = [];
  const status = Number(/exited with status (\d+)/u.exec(text)?.[1] ?? NaN);
  const limit = explainLimit({ status: Number.isFinite(status) ? status : undefined, stderr: text });
  const missing = MISSING_RE.test(text);
  const moduleMissing = /ModuleNotFoundError: No module named/u.test(text);
  if (isExnrefCompileError(text)) lines.push(`${RED}${EXNREF_FRIENDLY_ERROR.title}${RESET} ${EXNREF_FRIENDLY_ERROR.next}`);
  else if (limit) lines.push(`${RED}${limit.title}${RESET} ${limit.next}`);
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
    if (found?.suggestions[0]) lines.push(`${CYAN}${found.title} ${found.suggestions[0].text}${RESET}`);
  } else {
    const replaced = formatCodeReplacement(block, text);
    if (replaced) return replaced;
  }
  if (!lines.length) return block;
  return { ...block, text: `${block.text.replace(/\n*$/u, '')}\n${lines.join('\n')}` };
}

export interface ShowFailureOptions {
  status?: HTMLElement | null;
  design?: Pick<typeof import('./desktop-design.ts'), 'toast'> | null;
}

/** Show a failure as a toast and on the status line, in plain words when the OS has them. */
export async function showFailure(error: unknown, { status = null, design = null }: ShowFailureOptions = {}): Promise<FriendlyError | null> {
  const friendly = friendlyError(error);
  const message = friendly ? `${friendly.title} ${friendly.next}` : ((error as Failure | null | undefined)?.message ?? String(error));
  if (status) {
    status.textContent = friendly ? friendly.title : message;
    status.title = friendly?.code ?? '';
  }
  const { toast } = design ?? await import('./desktop-design.ts');
  toast(message, { tone: 'danger' });
  return friendly;
}

/** Combined stdout + stderr text of a terminal block, stripped of ANSI escapes. */
const blockText = (block: TerminalBlock | null | undefined): string => strip([block?.text, block?.errorText].filter(s => typeof s === 'string' && s.length > 0).join('\n'));

/** Append a hint line to `block` on `errorText` when stderr carries the error, else `text`. */
const withHint = (block: TerminalBlock, extra: string): TerminalBlock => (typeof block.errorText === 'string' && block.errorText.length > 0 && !(typeof block.text === 'string' && MISSING_RE.test(strip(block.text)))
  ? { ...block, errorText: `${block.errorText.replace(/\n*$/u, '')}\n${extra}` }
  : { ...block, text: `${String(block.text ?? '').replace(/\n*$/u, '')}\n${extra}` });

/** Whether a terminal block may need words added (a cheap check before the async work). */
export const needsFriendly = (block: TerminalBlock | null | undefined): block is TerminalBlock & { text: string } =>
  (typeof block?.text === 'string' || typeof block?.errorText === 'string') && (Boolean(block.error) ||
    isExnrefCompileError(blockText(block)) ||
    /command not found|ModuleNotFoundError|CPU time limit exceeded|exited with status 152/u.test(blockText(block)));

/**
 * Append `block` with `append` (the terminal's own appendBlock):
 * - Time limits, error-code translations, and command-not-found typo/semantic hints are computed
 *   and attached SYNCHRONOUSLY right with the error block (zero Wasm or async delay).
 * - Only when a missing command has no synchronous suggestion (or on `ModuleNotFoundError`) does
 *   it check `wheelhouse.json` asynchronously, appending a `pip install` suggestion or a clean
 *   discovery fallback (`Run help or ls /pkg to see available commands.`).
 */
export function friendlyTerminal(block: TerminalBlock, append: (block: TerminalBlock) => unknown, context?: SuggestionContext) {
  if (!needsFriendly(block)) return append(block);
  const text = blockText(block);
  if (isExnrefCompileError(text)) {
    return append(withHint(block, `${RED}${EXNREF_FRIENDLY_ERROR.title}${RESET} ${EXNREF_FRIENDLY_ERROR.next}`));
  }
  const status = Number(/exited with status (\d+)/u.exec(text)?.[1] ?? NaN);
  const limit = explainLimit({ status: Number.isFinite(status) ? status : undefined, stderr: text });
  if (limit) {
    return append(withHint(block, `${RED}${limit.title}${RESET} ${limit.next}`));
  }
  const missing = MISSING_RE.test(text);
  if (missing) {
    const sync = syncMissingSuggestions(text, context);
    if (sync?.suggestions.length) {
      const hints = sync.suggestions.map(s => `${CYAN}${s.text}${RESET}`).join('\n');
      return append(withHint(block, hints));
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
      if (found?.suggestions[0]) append({ text: `${CYAN}${found.title} ${found.suggestions[0].text}${RESET}` });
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
export function wheelhouseReader(
  read: (command: string) => string | { ok?: boolean; stdout?: unknown } | null | undefined | Promise<string | { ok?: boolean; stdout?: unknown } | null | undefined>,
): () => Promise<string[]> {
  let names: Promise<string[]> | null = null;
  return () => (names ??= Promise.resolve()
    .then(() => read('cat /pkg/wheels/wheelhouse.json'))
    .then(res => {
      const raw = typeof res === 'string' ? res : (res?.ok && typeof res.stdout === 'string' ? res.stdout : null);
      return raw ? wheelhouseNames(JSON.parse(raw)) : [];
    })
    .catch(() => []));
}

/** A byte count in plain words: 512 B, 340 KB, 2.1 MB. */
export const formatBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
