// SPDX-License-Identifier: MIT
// Shell terminal & live process table window mounters extracted from Chronolog Desktop's page.mjs.
import type { WindowStatus } from './process-draft.ts';
import { launchUpdates } from '@chronolog/wasm-os/jobs';
import { processLiveStatus } from '@chronolog/wasm-os/proc-coprocessor';
import { followOutput, outputLength } from '@chronolog/wasm-os/run-output';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import { shouldFocusJob } from './startup.ts';
import { savesData } from '@tendriller/kit/helpers/demand';
import { writerWait } from '@tendriller/kit/helpers/process-scheduler';
import { launchSharedTerminalJob } from './terminal-launcher.ts';
import { toast } from './desktop-design.ts';
import { displayTitle } from './desktop-icons.ts';
import { buildEnv, compileNote, pipNote, readBranchBytes } from './build-note.ts';
import { registerTerminal } from './key-bar.ts';
import { SHELL_BUILTINS, friendlyTerminal, jobFailure } from './friendly-failures.ts';
import { keyName } from './trust-ui.ts';
import { procWindowKind, unlistedNote, unlistedRunning, windowlessRow, windowlessRunning } from './window-close.ts';
import type { RunningEntry } from './window-close.ts';
import type { DesktopContext, DesktopOs, DesktopWindow, WindowController } from './page.ts';
import { OS_BROWSER_ENV, parseBrowserLaunchCommand } from './browser-launch.ts';
import { extractOpenUrls, plainText, type ProgramResumeHint, type ProgramStatusSummary } from '@tendriller/kit/helpers/terminal-osc';
import { programs } from '@tendriller/kit/helpers/terminal-who';
import {
  EMPTY_PROGRAM_STATUS,
  acknowledgeTerminalStatus,
  notifyTerminalProcessExit,
  programStatusChrome,
} from './program-chrome.ts';

export type { DesktopContext, DesktopWindow, ProcRecord, DesktopOs };
/** Who is asking: this device's keys, and how a key is named. */
export type Asker = {
  pid?: string; me?: readonly (string | null | undefined)[]; who?: (key: unknown) => string;
  /** The account this device signs for, how an account is shown, and whether the job is in a private copy. */
  account?: string | null; accountName?: (account: string) => string; local?: boolean;
};

/** What a command's block in the terminal says: its output, then its errors in red, or why it was refused. */
export const answerBlock = (res: { accepted?: boolean; stdout?: string; stderr?: string; reason?: string | null }) => res.accepted
  ? { text: res.stdout || (res.stderr ? '' : '(ok)'), errorText: res.stderr }
  : { text: res.reason ?? 'refused', error: true };

/** The site that a waiting program has asked and that has not answered yet: '' where it has a request and the site is not to be read, null for none. */
function siteWaitedFor(proc: ProcRecord | null | undefined): string | null {
  if (proc?.status !== 'waiting') return null;
  // Programs open one or more `/dev/http` exchanges while waiting for answers (`n === 0` = unanswered).
  const streamed = (proc as { exchanges?: readonly { url: string; n: number }[] }).exchanges?.find(exchange => exchange.n === 0);
  if (streamed) {
    try { return new URL(streamed.url).host; } catch { return ''; }
  }
  const req = (proc as { frame?: { request?: { url?: string } } }).frame?.request;
  if (req) {
    try { return new URL(req.url ?? '').host; } catch { return ''; }
  }
  return null;
}

/** Whether the network is another person's to allow. */
const someoneElsesProgram = (proc: ProcRecord | null | undefined, me: Asker['me'] = []): boolean => {
  const mine = new Set(me.filter(Boolean));
  const owner = processLiveStatus(proc).owner;
  return Boolean(owner && mine.size > 0 && !mine.has(owner) && (!proc?.ownerKey || !mine.has(proc.ownerKey)));
};

/**
 * Human-readable status line for a foreground job running in a terminal window.
 * Surfaces HTTP egress waits (with origin and whether another peer owns the prompt)
 * and cooperative multi-quantum compute progress across all effectful WASI tools.
 */
export function describeRunningJob(proc: ProcRecord | null | undefined, asker: Asker = {}): string {
  const wait = writerWait(proc, asker.account, asker.accountName, { local: asker.local ?? false });
  const line = runningLine(proc, asker);
  if (!wait) return line;
  // Nothing of it runs, so no line that says it does
  return wait.blocked ? `${programOf(proc, asker.pid)} · ${wait.text}` : `${line} ${wait.text}`;
}

const programOf = (proc: ProcRecord | null | undefined, pid = ''): string => (Array.isArray(proc?.argv) && proc.argv[0]
  ? (String(proc.argv[0]).split('/').pop() as string) // split answers at least one
  : String(pid || 'program').split('-')[0] || 'program').slice(0, 32);

function runningLine(proc: ProcRecord | null | undefined, { pid = '', me = [], who = keyName }: Asker): string {
  const rawProg = Array.isArray(proc?.argv) && proc.argv[0]
    ? (String(proc.argv[0]).split('/').pop() as string) // split answers at least one
    : String(pid || 'program').split('-')[0] || 'program';
  const prog = rawProg.slice(0, 32);
  const live = processLiveStatus(proc);
  const site = siteWaitedFor(proc);
  if (site !== null) {
    const host = site || 'the network';
    return someoneElsesProgram(proc, me)
      ? `${prog} · waiting for ${who(live.owner)} to allow network access (${host})…`
      : `${prog} · waiting for network access (${host})…`;
  }
  if (live.state === 'yielded') {
    return `${prog} is running (step ${live.step ?? 1})…`;
  }
  if (live.state === 'waiting-pipe') {
    return `${prog} is waiting on input…`;
  }
  return `${prog} is running in this terminal.`;
}

const NON_INTERACTIVE_JOB_PROGS = new Set(['npm', 'pip', 'pip3', 'curl', 'wget', 'git-https', 'pytest', 'cargo']);

/** What this terminal takes besides the shell's own commands, and shell words that are no program of anybody's. */
const TERMINAL_COMMANDS = ['py', 'python', 'python3', 'js', 'jq', 'sqlite3', 'rg', 'fd', 'tree-sitter', 'wasm-tools', 'wcc', 'oxc', 'ast',
  'pkg', 'pip', 'cargo', 'serve', 'browser', 'open', 'xdg-open', 'clear', 'fg', 'test', '[', ':', 'exit'];

/**
 * The commands that are the OS's and this page's, for `classifyEffectCommand`: on an image whose shell is a job, a name
 * that is none of them is a program somebody installed for themselves, and runs on the terminal.
 */
export function knownShellCommands(snapshot: { os?: { packages?: Readonly<Record<string, unknown>> } | null; jobs?: readonly string[] | null; wm?: { apps?: Readonly<Record<string, unknown>> } | null }): Set<string> {
  return new Set([
    ...SHELL_BUILTINS, ...TERMINAL_COMMANDS,
    ...Object.keys(snapshot.os?.packages ?? {}), ...(snapshot.jobs ?? []), ...Object.keys(snapshot.wm?.apps ?? {}),
  ]);
}

/**
 * `sqlite3` and `sqlite3 <file>` open its prompt. With SQL or options it answers once, through the
 * command that also writes `/db`, so it runs as an ordinary command.
 */
export function sqliteOnce<E extends { program?: string | null; argv?: readonly string[] | null; mode: string; effects: readonly string[] }>(effect: E): E {
  const args = effect.program === 'sqlite3' ? effect.argv?.slice(1) ?? [] : [];
  return args.length > 1 || args[0]?.startsWith('-') ? ({ ...effect, mode: 'oneshot', effects: [] } as E) : effect;
}

/**
 * What an ended program printed, for the shell's transcript, or '' for one that drew a whole screen
 * (an editor): that is gone with its view, as in any terminal.
 */
export function printedText(proc: ProcRecord): string {
  const text = followOutput(null, proc).text.replace(/\r?\n$/u, '');
  return /\x1b\[(?:\?(?:47|1047|1049)[hl]|[\d;]*[Hf]|2J)/u.test(text) ? '' : text;
}

// `$((…))` is arithmetic, with no command substitution inside
const ARITHMETIC = /\$\(\((?:[^()$]|\$(?!\()|\((?:[^()$]|\$(?!\())*\))*\)\)/gu;

/**
 * `classifyEffectCommand` for a typed line. The scanner reads what stands in `$((…))` as commands
 * (`echo $((6*7))` would run a program `6*7` on the terminal, with no receipt), so arithmetic is
 * taken out of what it scans. What then runs is the line as typed.
 */
export function classifyShellLine<E extends { argv?: readonly string[] | null }>(
  classify: (line: string) => E, line: string, parse: (line: string) => string[] | null,
): E {
  const scanned = line.replace(ARITHMETIC, '0');
  const effect = classify(scanned);
  if (scanned === line || !effect.argv) return effect;
  const whole = effect.argv.length === 3 && effect.argv[0] === 'sh' && effect.argv[2] === scanned;
  return { ...effect, argv: (whole ? null : parse(line)) ?? ['sh', '-c', line] };
}

/**
 * Diagnose a foreground job that has made no observable progress for `elapsedMs`.
 * Returns `null` for healthy or interactive-stdin processes, or an actionable plain-English
 * notice `{ message, action }` so stalled network/compute jobs never leave a blank silent terminal.
 */
export function diagnoseStalledJob(proc: ProcRecord | null | undefined, { pid = '', elapsedMs = 0, me = [], who = keyName, account, accountName, local = false }: Asker & { elapsedMs?: number } = {}) {
  const wait = writerWait(proc, account, accountName, { local });
  if (wait?.blocked) {
    return elapsedMs < 15_000 ? null
      : { message: `Still waiting · ${Math.round(elapsedMs / 1000)}s. ${wait.text} Click Back to shell to keep working, or Stop.`, action: 'stop' };
  }
  const live = processLiveStatus(proc);
  const rawProg = Array.isArray(proc?.argv) && proc.argv[0]
    ? (String(proc.argv[0]).split('/').pop() as string) // split answers at least one
    : String(pid || 'program').split('-')[0] || 'program';
  const prog = rawProg.slice(0, 32);
  const sec = Math.max(1, Math.round(elapsedMs / 1000));
  const site = siteWaitedFor(proc);
  if (site !== null && elapsedMs >= 15_000) {
    const host = site || 'the network';
    return someoneElsesProgram(proc, me)
      ? { message: `Still waiting for ${who(live.owner)} to allow network access (${host}) · ${sec}s. Click Back to shell to keep working.`, action: 'stop' }
      : { message: `Still waiting for network access (${host}) · ${sec}s. Check for a permission dialog, click Retry network, or Stop.`, action: 'retry-network' };
  }
  if (live.state === 'yielded' && elapsedMs >= 20_000) {
    return { message: `${prog} hasn't advanced for ${sec}s (step ${live.step ?? 1}). It may be waiting on sync or a large extraction. Click Stop or Back to shell.`, action: 'stop' };
  }
  if (NON_INTERACTIVE_JOB_PROGS.has(prog) && live.state !== 'waiting-input' && live.state !== 'exited' && live.state !== 'killed' && elapsedMs >= 15_000 && !(proc?.stdout?.length)) {
    return { message: `${prog} is taking longer than expected (${sec}s) with no output yet. Click Stop to cancel or Back to shell.`, action: 'stop' };
  }
  return null;
}

/** POSIX-safe single-quoted shell argument. */
export function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/gu, `'\\''`)}'`;
}

/** Validate an OSC 7577 `cwd` path before offering or running `cd`. */
export function validResumeCwd(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || !trimmed.startsWith('/')) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return null;
  if (trimmed.split('/').some(seg => seg === '..')) return null;
  return trimmed;
}

/** Format an OSC 7577 resume hint into a safely shell-quoted command line. */
export function formatResumeCommand(hint: ProgramResumeHint): string {
  return hint.argv.map(shellQuoteArg).join(' ');
}

/**
 * The program a resume hint starts, named as the command names it: `/tmp/nvim` is another program than
 * the `nvim` that `PATH` finds, and must not be offered under that name.
 */
export function resumeProgramLabel(hint: ProgramResumeHint): string {
  const name = plainText(hint.argv[0] ?? '', 1024) || 'program';
  return name.length <= 48 ? name : `${name.slice(0, 23)}…${name.slice(-24)}`;
}

export type ShellWindowContext = Pick<
  DesktopContext,
  | 'OS_TOPIC' | 'activity' | 'admissionCache' | 'allWindows' | 'backgroundError' | 'buildClaims'
  | 'bytesToBase64' | 'canWrite' | 'classifyEffectCommand' | 'command' | 'configuration'
  | 'createTerminalWidget' | 'desktopTrust' | 'ensureLocalSandboxBranch' | 'focusAnyWindow'
  | 'foregroundArgv' | 'getLive' | 'getOs' | 'getPrefetchProcess' | 'getSession'
  | 'getShellWarmer' | 'getSnapshot' | 'loadPkgRegistry' | 'localJob' | 'localWindows'
  | 'mountTuiBody' | 'normalizeMountPath' | 'nudgeEgress' | 'openBrowserUrl' | 'openFileInWorkspace' | 'procOf'
  | 'previewLaunch' | 'processTreeTopic' | 'progress' | 'reportError' | 'roomProcessPermissions'
  | 'aheadTrials' | 'scheduleShellWarm' | 'startProcApp'
  | 'submitLocalProcBatch' | 'submitShared' | 'syncWindows'
  | 'terminalJobUpdates' | 'wheelNames' | 'myAccount' | 'accountName'
> & Partial<Pick<DesktopContext, 'onProgramStatus'>>;

/** Serialize local-fork `/tmp` read-modify-write runs per `(origin, forkId)` so concurrent commands never clobber `/tmp`. */
const localTmpChains = new Map<string, Promise<unknown>>();
function serializeLocalTmp<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = localTmpChains.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  const cleanup = () => { if (localTmpChains.get(key) === settled) localTmpChains.delete(key); };
  const settled = next.then(cleanup, cleanup);
  localTmpChains.set(key, settled);
  return next;
}

/**
 * Create the Desktop shell terminal window body mounter (`mountShellBody`).
 * Handles shared journal synchronization, local private sandbox branches, foreground TTY jobs,
 * npm/cargo registry helpers, touch keybar integration, and compile provenance notes.
 */
export function createShellWindowMounter(ctx: ShellWindowContext) {
  return function mountShellBody(win: DesktopWindow, body: HTMLElement, onSyncStatus: (status: WindowStatus) => unknown) {
    const {
      OS_TOPIC,
      activity,
      admissionCache,
      aheadTrials,
      allWindows,
      backgroundError,
      buildClaims,
      bytesToBase64,
      canWrite,
      classifyEffectCommand,
      command,
      configuration,
      createTerminalWidget,
      desktopTrust,
      ensureLocalSandboxBranch,
      focusAnyWindow,
      foregroundArgv,
      getLive,
      getOs,
      getPrefetchProcess,
      getSession,
      getShellWarmer,
      getSnapshot,
      loadPkgRegistry,
      localJob,
      localWindows,
      mountTuiBody,
      normalizeMountPath,
      nudgeEgress,
      openBrowserUrl,
      openFileInWorkspace,
      procOf,
      previewLaunch,
      processTreeTopic,
      progress,
      reportError,
      roomProcessPermissions,
      scheduleShellWarm,
      startProcApp,
      submitLocalProcBatch,
      submitShared,
      syncWindows,
      terminalJobUpdates,
      wheelNames,
      myAccount,
      accountName,
      onProgramStatus,
    } = ctx;

    let cwd = '/mnt/shared';
    let draftTimer: ReturnType<typeof setTimeout> | undefined;
    const branch = win.isLocal ? ensureLocalSandboxBranch(win.forkId ?? null) : null;
    // The bridge types its branch by the log's submit; the private one takes less
    const osBranch = (branch as unknown) as NonNullable<Parameters<DesktopOs['run']>[1]>['branch'];
    // Worker-owned `/tmp` root (scoped to logId/fork, verified against branch CAS, cleared on reset/forkClose).
    const localTmpKey = win.isLocal ? `fork:${win.forkId ?? 'main'}` : null;
    let cachedLocalTmp: string | null = null;
    let osPersistTmpUnsupported = false;
    const jobBaseTmp = new Map<string, string | null>();
    const readLocalTmp = async (): Promise<string | null> => {
      if (!win.isLocal || !branch) return null;
      try {
        const res = await branch.tmp?.get?.();
        cachedLocalTmp = typeof res?.tmpRoot === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(res.tmpRoot) ? res.tmpRoot : null;
      } catch { /* older Worker without sandbox.tmpGet keeps in-memory cachedLocalTmp */ }
      return cachedLocalTmp;
    };
    const saveLocalTmp = async (next: string | null | undefined, baseTmpRoot?: string | null): Promise<void> => {
      if (!win.isLocal || !branch) return;
      const valid = typeof next === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(next) ? next : null;
      try {
        const res = await branch.tmp?.set?.(valid, baseTmpRoot);
        if (res && typeof res.tmpRoot !== 'undefined') cachedLocalTmp = res.tmpRoot;
        else cachedLocalTmp = valid;
      } catch {
        if (baseTmpRoot === undefined || cachedLocalTmp === baseTmpRoot) cachedLocalTmp = valid;
      }
    };
    if (win.isLocal) void readLocalTmp();
    // Warm chronolog-shell.wasm, the OS image root and the run-lane Worker while the user reads or types.
    scheduleShellWarm(branch);
    // Each run already has a signed operation ID and a bounded result in the
    // OS fold. Scope that stream to this window incarnation. Never execute
    // incoming commands, copy drafts into the log or echo our own result twice.
    const stream = `sh:${win.order}:${win.id}:`;
    let pending: string | null = null;
    let displayed = new Set<string>();
    const plain = (value: unknown) => String(value ?? '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
      .replace(/\r\n/gu, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '');

    function receive() {
      if (win.isLocal) return;
      const rows = getSnapshot().journals?.find(s => s.id === stream)?.rows ?? [];
      const lastRow = rows[rows.length - 1];
      if (lastRow) cwd = lastRow.result.cwd;
      const retained = new Set<string>();
      for (const { operationId, command: rowCmd, user, result } of rows) {
        retained.add(operationId);
        // A run that installs packages is written again under an ID made from its first
        if ((pending && operationId.startsWith(pending)) || displayed.has(operationId)) continue;
        const line = `[${plain(user)}] shared:${plain(rowCmd.cwd)}$ ${plain(rowCmd.cmd)}`;
        const out = plain(result.stdout);
        const err = plain(result.stderr);
        term.appendBlock({ text: line + '\n' + out + (out || err || result.exitCode ? '' : '(ok)'), errorText: err || (out || !result.exitCode ? '' : 'exit ' + result.exitCode) });
      }
      displayed = retained;
      trustStrip?.update();
    }

    async function runShell(cmd: string, options: NonNullable<Parameters<DesktopOs['run']>[1]>) {
      getShellWarmer()?.abort?.();
      const os = getOs();
      if (win.isLocal && localTmpKey) {
        return serializeLocalTmp(localTmpKey, async () => {
          if (osPersistTmpUnsupported) {
            return os.run(cmd, { ...options, branch: osBranch });
          }
          const baseTmp = await readLocalTmp();
          let res: Awaited<ReturnType<DesktopOs['run']>>;
          try {
            res = await os.run(cmd, {
              ...options,
              branch: osBranch,
              persistTmp: true,
              ...(baseTmp ? { tmpRoot: baseTmp } : {}),
            });
          } catch (error) {
            if (baseTmp && /MissingDependency|CONTENT_MISSING|BRANCH_EXPORT_MISSING/u.test(String((error as Error)?.message ?? error))) {
              await saveLocalTmp(null, baseTmp);
              res = await os.run(cmd, { ...options, branch: osBranch, persistTmp: true });
            } else {
              throw error;
            }
          }
          if (res.accepted) {
            if ('tmpRoot' in res) await saveLocalTmp(typeof res.tmpRoot === 'string' ? res.tmpRoot : null, baseTmp);
            return res;
          }
          const reason = String(res.reason ?? '');
          if (/os:invalid_exec/u.test(reason)) {
            // Older pinned os-topic that rejects `persistTmp`/`tmpRoot`: fall back cleanly
            osPersistTmpUnsupported = true;
            return os.run(cmd, { ...options, branch: osBranch });
          }
          if (baseTmp && /invalid_tmp_root|invalid_input/u.test(reason)) {
            // Stale /tmp root: drop it and retry once cleanly
            await saveLocalTmp(null, baseTmp);
            const retry = await os.run(cmd, { ...options, branch: osBranch, persistTmp: true });
            if (retry.accepted && 'tmpRoot' in retry) {
              await saveLocalTmp(typeof retry.tmpRoot === 'string' ? retry.tmpRoot : null, null);
            }
            return retry;
          }
          return res;
        });
      }
      const operationId = stream + crypto.randomUUID();
      pending = operationId;
      desktopTrust.submitted(operationId);
      try {
        const res = await os.run(cmd, { ...options, operationId, also: [{ topic: 'os/journals', command: 'record', input: { command: 'record', arguments: { stream } } }] });
        if (res.accepted) {
          displayed.add(res.operationId ?? operationId);
          cwd = res.cwd;
        } else if (res.reason === 'journal:directory_changed') {
          (res as { reason?: string | null }).reason = 'Someone changed directories. Check the prompt and run the command again.';
        }
        void getLive().refresh().catch(reportError);
        return res;
      } finally {
        pending = null;
      }
    }

    const quickBar = document.createElement('div');
    quickBar.className = 'shell-quickbar';
    const quickLabel = document.createElement('span');
    quickLabel.textContent = 'Try:';
    quickBar.append(quickLabel);

    // Opt-in trust-gated OSC 7577 Program Resume Banner (never auto-executes).
    const resumeBar = document.createElement('div');
    resumeBar.className = 'shell-resume-bar';
    resumeBar.setAttribute('role', 'region');
    resumeBar.setAttribute('aria-label', 'Resume exited program');
    resumeBar.hidden = true;
    const resumeCopy = document.createElement('span');
    resumeCopy.className = 'shell-resume-copy';
    const resumeTitle = document.createElement('strong');
    const resumeCmdEl = document.createElement('code');
    resumeCmdEl.className = 'shell-resume-cmd';
    resumeCopy.append(resumeTitle, resumeCmdEl);
    const resumeActions = document.createElement('span');
    resumeActions.className = 'shell-resume-actions';
    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'os-btn sm primary';
    resumeBtn.textContent = 'Resume';
    const dismissResumeBtn = document.createElement('button');
    dismissResumeBtn.type = 'button';
    dismissResumeBtn.className = 'os-btn sm ghost';
    dismissResumeBtn.textContent = 'Dismiss';
    resumeActions.append(resumeBtn, dismissResumeBtn);
    resumeBar.append(resumeCopy, resumeActions);

    let termRef: ReturnType<typeof createTerminalWidget> | null = null;
    let activeResumeHint: ProgramResumeHint | null = null;
    let inlineResumeHint: ProgramResumeHint | null = null;
    let resumingProgram = false;
    const jobResumeHints = new Map<string, ProgramResumeHint>();
    const clearResumeBanner = (): void => {
      activeResumeHint = null;
      resumeBar.hidden = true;
      resumeBtn.disabled = false;
    };
    const showResumeBanner = (hint: ProgramResumeHint): void => {
      if (!hint.argv.length) return;
      if (!win.isLocal && !canWrite()) return;
      const prog = resumeProgramLabel(hint);
      const formatted = formatResumeCommand(hint);
      const targetCwd = validResumeCwd(hint.cwd);
      activeResumeHint = hint;
      resumeTitle.textContent = `Resume ${prog}`;
      resumeCmdEl.textContent = targetCwd && targetCwd !== cwd ? `${formatted}  (in ${targetCwd})` : formatted;
      resumeCmdEl.title = resumeCmdEl.textContent;
      resumeBtn.textContent = `Resume ${prog}`;
      resumeBtn.disabled = false;
      resumeBar.hidden = false;
    };
    dismissResumeBtn.onclick = () => {
      clearResumeBanner();
      termRef?.focus();
    };
    resumeBtn.onclick = () => {
      const hint = activeResumeHint;
      if (!hint || resumingProgram || !termRef) return;
      if (!win.isLocal && !canWrite()) { clearResumeBanner(); return; }
      resumingProgram = true;
      clearResumeBanner();
      const activeTerm = termRef;
      void (async () => {
        try {
          const targetCwd = validResumeCwd(hint.cwd);
          if (targetCwd && targetCwd !== cwd) {
            await activeTerm.runCommand(`cd ${shellQuoteArg(targetCwd)}`);
            const matchedCwd = cwd === targetCwd || cwd === `/mnt${targetCwd}` || `/mnt${cwd}` === targetCwd;
            if (!matchedCwd) return;
          }
          await activeTerm.runCommand(formatResumeCommand(hint));
        } finally {
          resumingProgram = false;
        }
      })();
    };

    const termHost = document.createElement('div');
    termHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    // A terminal program (nano, sqlite3, bc) runs as a foreground job: a process on this
    // window's tty. Its view replaces the shell until it exits or you detach.
    const jobHost = document.createElement('div');
    jobHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    jobHost.hidden = true;
    body.replaceChildren(quickBar, resumeBar, termHost, jobHost);

    // Unified OSC 7501 Program Status Chrome for this terminal window (both inline commands & foreground jobs).
    let destroyed = false;
    const statusChrome = programStatusChrome(body, {
      onAcknowledge: () => {
        if (destroyed) return;
        acknowledgeTerminalStatus(termRef);
        job?.view.acknowledgeStatus?.();
        onProgramStatus?.(win.id, EMPTY_PROGRAM_STATUS);
      },
    });
    const handleProgramStatus = (summary: ProgramStatusSummary): void => {
      if (destroyed) return;
      statusChrome.update(summary);
      onProgramStatus?.(win.id, summary);
    };

    // The latest result's badge and "Who ran what", read only while shown (trust-ui.mjs)
    const trustStrip = win.isLocal ? null : desktopTrust.shellStrip(body, {
      windowId: win.id,
      visible: () => !document.hidden,
      rows: () => getSnapshot().journals?.find(s => s.id === stream)?.rows ?? [],
    });
    // Ctrl-C while a command runs aborts it: a one-shot run stops at once on the Worker's run lane,
    // and nothing is signed or recorded.
    let running: AbortController | null = null;
    let cachedJsModules: { ver: string; text: string | null } | null = null;
    const term = createTerminalWidget(termHost, {
      mode: 'shell',
      program: {
        memory: programs.of(`shell:${win.id}`),
        speaks: () => false,
        send: () => {},
        status: handleProgramStatus,
        resume: (hint: ProgramResumeHint) => { if (!destroyed) inlineResumeHint = hint; },
      },
      onInterrupt: () => running?.abort(),
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      prompt: () => `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
      onOpenPath: (path: string) => void openFileInWorkspace(path),
      onOpenUrl: (url: string) => {
        void openBrowserUrl(url);
      },
      onDropFiles: (files: File[]) => activity.track('Upload', async report => {
        const os = getOs();
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (!f) continue;
          const safe = f.name.replace(/[^A-Za-z0-9._-]/gu, '_');
          const dest = `/shared/assets/${safe}`;
          report(`Uploading ${safe}…`, files.length > 1 ? { fraction: i / files.length } : undefined);
          if (branch) {
            const base64 = bytesToBase64(new Uint8Array(await f.arrayBuffer()));
            const result = await branch.submit({ updates: [command('vfs', 'writeFile', { path: dest, base64, mediaType: f.type })] });
            if (!result.accepted) throw new Error(result.outcomes?.[0]?.reason ?? 'File import refused.');
          } else await os.importFile(f, dest);
          term.appendBlock({ text: `\x1b[32m✓ Uploaded ${f.name} -> /mnt${dest} (${f.size} B)\x1b[0m` });
        }
        await getLive().refresh();
      }, { detail: `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…` }),
      onComplete: async (prefix: string) => {
        const snapshot = getSnapshot();
        const os = getOs();
        const lastSpace = prefix.lastIndexOf(' ');
        const token = prefix.slice(lastSpace + 1);
        const isFirstWord = lastSpace < 0;
        const candidates = new Set<string>();
        if (isFirstWord && !token.includes('/')) {
          for (const c of ['ls', 'll', 'la', 'cat', 'echo', 'mkdir', 'pwd', 'cd', 'git', 'chronolog', 'npm', 'npx', 'pip', 'pytest', 'node', 'js', 'py', 'python', 'python3', 'curl', 'wget', 'make', 'zip', 'unzip', 'chmod', 'ln', 'file', 'dd', 'timeout', 'jq', 'sqlite3', 'rg', 'fd', 'tree-sitter', 'wasm-tools', 'wcc', 'oxc', 'ast', 'pkg', 'browser', 'open', 'xdg-open', 'clear', 'help']) candidates.add(c);
          for (const name of Object.keys(snapshot.os?.packages ?? {})) candidates.add(name);
          for (const name of snapshot.jobs ?? []) candidates.add(name);
        }
        try {
          const slashIdx = token.lastIndexOf('/');
          const dirPrefix = slashIdx >= 0 ? token.slice(0, slashIdx + 1) : '';
          const leafPrefix = slashIdx >= 0 ? token.slice(slashIdx + 1) : token;
          const resolvedDir = dirPrefix ? normalizeMountPath(cwd, dirPrefix) : cwd;
          const vfsPath = resolvedDir.startsWith('/mnt') ? (resolvedDir.slice(4) || '/') : resolvedDir;
          const entries: { name?: string; path: string; kind?: string }[] = branch
            ? (await branch.query('vfs', { query: 'readdir', arguments: { path: vfsPath } })) as { path: string; kind?: string }[]
            : await os.tree(vfsPath).list();
          for (const entry of entries) {
            const name = entry.name ?? (entry.path.split('/').pop() as string);
            if (!name || !name.startsWith(leafPrefix)) continue;
            candidates.add(`${dirPrefix}${name}${entry.kind === 'dir' ? '/' : ''}`);
          }
        } catch (error) {
          // A missing directory prefix while typing Tab completions is normal, not a background fault.
          if (!/not found|enoent|no such/iu.test(String((error as Error | undefined)?.message ?? error))) {
            backgroundError(error, 'Reading terminal completions');
          }
        }
        return [...candidates].filter(c => c.startsWith(token)).sort().slice(0, 16);
      },
      // A line that names a program's prompt and rests starts it ahead
      onDraft: line => {
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => void startJobAhead(line).catch(error => console.warn('Starting ahead', error)), 300);
      },
      onSubmit: (raw: string) => progress('Terminal', async report => {
        clearTimeout(draftTimer);
        clearResumeBanner();
        inlineResumeHint = null;
        statusChrome.acknowledge();
        const snapshot = getSnapshot();
        const os = getOs();
        const live = getLive();
        const cmd = raw.trim();
        const prog = cmd.split(/\s+/u)[0] || 'command';
        report(win.isLocal ? `Running ${prog}…` : `Running ${prog} in the shared shell…`);
        const beforePrompt = `${win.isLocal ? 'local' : 'shared'}:${cwd}$`;
        const say = (text: string) => term.appendBlock({ command: raw, text, promptLabel: beforePrompt });
        const stop = running = new AbortController();
        try {
          const availableJobs = snapshot.jobs ?? [];
          const effect: Pick<ReturnType<DesktopContext['classifyEffectCommand']>, 'mode' | 'program' | 'argv'> & { effects: readonly string[]; terminal?: true } = classifyEffectCommand
            ? sqliteOnce(classifyShellLine(line => classifyEffectCommand(line, availableJobs, { commands: knownShellCommands(snapshot) }), cmd, foregroundArgv))
            : (() => {
              const a = foregroundArgv(cmd);
              const p = a?.[0]?.replace(/^\/pkg\//u, '') ?? null;
              return a && availableJobs.includes(p as string) ? { mode: 'job', effects: ['tty'], program: p, argv: a } : { mode: 'oneshot', effects: [], program: p, argv: a };
            })();
          if (/^help(?:\s+--?\w+)?$/u.test(cmd)) {
            const pkgs = Object.keys(snapshot.os?.packages ?? {}).sort();
            const jobs = [...(snapshot.jobs ?? [])].sort();
            const lines = [
              '\x1b[1mChronolog OS terminal\x1b[0m (Wasm POSIX sandbox)',
              '  Files:     ls, ll, la, cd, pwd, cat, head, tail, mkdir, touch, cp, mv, rm, find, stat, file, chmod, ln',
              '  Text:      echo, printf, grep, rg, awk, sed, jq, sort, uniq, wc, cut, tr, diff, patch, tee, xargs',
              '  Browser:   browser [url], open <url|path>, xdg-open <url|path> ($BROWSER launches Desktop Browser)',
              '  Packages:  npm install <pkg>, pip install <pkg>, cargo add <crate>',
              ...(pkgs.length ? [`  Installed: ${pkgs.join(', ')}`] : []),
              ...(jobs.length ? [`  Terminal:  ${jobs.join(', ')} (foreground jobs · fg to reattach)`] : []),
              '  Shortcuts: clear, fg, Tab to complete, Ctrl+R history search, Ctrl+C copy/stop, Ctrl+V paste',
              '  Tip:       run `ls /pkg` for installed binaries or `<cmd> --help` for usage.',
            ];
            term.appendBlock({ command: cmd, text: lines.join('\n'), meta: 'help', promptLabel: beforePrompt });
            return;
          }
          if (cmd === 'fg') {
            const pid = jobPid();
            if (!pid || !jobRunning(pid)) return say('No job is running in this terminal.');
            detached.delete(pid);
            focusJobPid = pid;
            return followJob();
          }
          const launch = parseBrowserLaunchCommand(cmd);
          if (launch) {
            if (launch.kind === 'browser') {
              void openBrowserUrl(launch.url);
              term.appendBlock({
                command: raw,
                text: launch.url ? `Opened ${launch.url} in Browser.` : 'Opened Browser.',
                meta: 'browser',
                promptLabel: beforePrompt,
              });
            } else {
              const targetPath = normalizeMountPath(cwd, launch.path);
              void openFileInWorkspace(targetPath);
              term.appendBlock({
                command: raw,
                text: `Opened ${targetPath} in Files.`,
                meta: 'open',
                promptLabel: beforePrompt,
              });
            }
            return;
          }
          // Fast, SRI-verified browser-to-CAS `npm install` (uses chunked `writeTree` so large packages
          // like `lodash` with 1,000+ files install in ~1s without hitting WASI `applyFrom` reducer fuel limits).
          // Offline subcommands (`npm --help`, `npm init`, `npm run`, `npm test`, `npm ls`, `npx`) stay on native WASI.
          const npmBare = /^npm\s+(?:i|install)$/u.exec(cmd);
          if (npmBare) {
            if (win.isLocal) {
              term.appendBlock({ command: cmd, text: 'Run `npm install` in a Shared terminal so packages are committed to `/mnt/shared/node_modules`.', meta: 'npm', promptLabel: beforePrompt });
              return;
            }
            try {
              const { installNpmFromManifest } = await loadPkgRegistry();
              const out = await installNpmFromManifest(os, { onProgress: msg => report(msg) });
              const text = out.installed.length
                ? out.installed.map(i => `\x1b[32m+ ${i.name}@${i.version}\x1b[0m (${i.fileCount} files)`).join('\n')
                : (out.message || 'Up to date.');
              await live.refresh();
              term.appendBlock({ command: cmd, text, meta: 'npm -> CAS VFS', promptLabel: beforePrompt });
            } catch (err) {
              term.appendBlock({ command: cmd, text: `\x1b[31mnpm ERR!\x1b[0m ${(err as Error | undefined)?.message ?? err}`, error: true, meta: 'npm', promptLabel: beforePrompt });
            }
            return;
          }
          const serveResidentMatch = /^serve\s+(?:--port\s+(\d+)|-p\s+(\d+))\s+--resident\s+([A-Za-z0-9._-]+)$/u.exec(cmd);
          if (serveResidentMatch) {
            const port = Number(serveResidentMatch[1] || serveResidentMatch[2]);
            const pid = serveResidentMatch[3];
            const { registerVirtualPort } = await import('@tendriller/kit/helpers/source-preview');
            const entry = await registerVirtualPort(os, { port, mode: 'resident', pid });
            term.appendBlock({
              command: cmd,
              text: `\x1b[32mBound stateful resident process "${entry.pid}" to virtual http://localhost:${entry.port}\x1b[0m\nHTTP/WS requests in Live Preview now stream directly into the live resident process (zero cold restart per request).`,
              meta: `resident:${entry.port}`,
              promptLabel: beforePrompt,
            });
            return;
          }
          const serveMatch = /^serve\s+(?:--port\s+(\d+)|-p\s+(\d+))(?:\s+(.+))?$/u.exec(cmd);
          if (serveMatch) {
            const port = Number(serveMatch[1] || serveMatch[2]);
            const targetArg = (serveMatch[3] || '/shared/app').trim();
            const isHandler = /\.(?:mjs|js|py)$/iu.test(targetArg);
            const { registerVirtualPort } = await import('@tendriller/kit/helpers/source-preview');
            const entry = await registerVirtualPort(os, {
              port,
              appDir: isHandler ? (targetArg.slice(0, targetArg.lastIndexOf('/')) || '/shared/app') : targetArg,
              handlerPath: isHandler ? targetArg : '',
              apiPrefix: isHandler ? '/' : '/api',
            });
            term.appendBlock({
              command: cmd,
              text: `\x1b[32mServing ${entry.handlerPath || entry.appDir} on virtual http://localhost:${entry.port}\x1b[0m\nOpen Live Preview — fetch('http://localhost:${entry.port}/...') and ws://localhost:${entry.port} route directly here with zero laptop required.`,
              meta: `localhost:${entry.port}`,
              promptLabel: beforePrompt,
            });
            return;
          }
          if (cmd === 'ports') {
            const { listVirtualPorts } = await import('@tendriller/kit/helpers/source-preview');
            const ports = await listVirtualPorts(os);
            const text = ports.length === 0
              ? 'No virtual loopback ports registered. Start one with: serve --port 3000 /shared/app'
              : ports.map(p => `localhost:${p.port}  ->  ${p.handlerPath || p.appDir} (${p.apiPrefix})`).join('\n');
            term.appendBlock({ command: cmd, text, meta: 'virtual ports', promptLabel: beforePrompt });
            return;
          }
          const npmMatch = /^npm\s+(?:i|install|add)\s+(.+)$/u.exec(cmd);
          if (npmMatch && !/\s(?:--help|-h)\b/u.test(cmd)) {
            if (win.isLocal) {
              term.appendBlock({ command: cmd, text: `Run \`${cmd}\` in a Shared terminal so packages are committed to \`/mnt/shared/node_modules\`.`, meta: 'npm', promptLabel: beforePrompt });
              return;
            }
            const specs = (npmMatch[1] ?? '').split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
            if (specs.length === 0) {
              term.appendBlock({ command: cmd, text: 'Usage: npm install <package> [package2 ...]', error: true, meta: 'npm', promptLabel: beforePrompt });
              return;
            }
            const [{ installNpmPackage }, { createSharedPkgStore }] = await Promise.all([
              loadPkgRegistry(),
              import('@tendriller/core/pkg-store'),
            ]);
            const pkgStore = createSharedPkgStore({ session: typeof getSession === 'function' ? getSession() : null, os });
            const lines = [];
            let failed = false;
            for (const spec of specs) {
              try {
                const info = await installNpmPackage(os, spec, { pkgStore, onProgress: msg => report(msg) });
                const extra = info.transitive?.length ? ` (+${info.transitive.length} deps)` : '';
                lines.push(`\x1b[32m+ ${info.name}@${info.version}${extra}\x1b[0m (${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KiB -> /mnt/shared/node_modules/${info.name})`);
                lines.push(`  Try: node -e "import * as m from '${info.name}'; console.log(Object.keys(m))"`);
              } catch (err) {
                failed = true;
                lines.push(`\x1b[31mnpm ERR!\x1b[0m ${spec}: ${(err as Error | undefined)?.message ?? err}`);
              }
            }
            await live.refresh();
            term.appendBlock({ command: cmd, text: lines.join('\n'), error: failed, meta: 'npm -> CAS VFS', promptLabel: beforePrompt });
            return;
          }
          if (effect.mode === 'job' && effect.argv) {
            const program = effect.program || (effect.argv[0]?.split('/').pop() ?? '');
            const needsHttp = effect.effects?.includes('http');
            // Pure network commands (`curl`, `wget`, `git-https`, `pip`, `npm`) require a Shared terminal
            // so network approvals and receipts are recorded in the log; interactive interpreters (`python`)
            // declare optional `'http'` alongside `'tty'` and must run locally in Private mode too.
            const httpOnly = needsHttp && !effect.effects?.includes('tty');
            if (win.isLocal && httpOnly) {
              term.appendBlock({
                command: raw,
                text: `Network commands (${program}) run in a Shared terminal so approvals and responses are recorded in the workspace log.\nOpen a Shared terminal to run: ${cmd}`,
                meta: 'network',
                promptLabel: beforePrompt,
              });
              return;
            }
            report(needsHttp && !win.isLocal
              ? `Starting ${program} (network approval if needed)…`
              : (win.isLocal ? `Starting ${program}…` : `Starting ${program} in the shared terminal…`));
            return await startJob(effect.argv, raw, beforePrompt, { signal: stop.signal });
          }
          const named = Object.hasOwn(snapshot.wm?.apps ?? {}, cmd) ? snapshot.wm.apps[cmd] as { kind?: string; by?: string } : null;
          // One that a member registered is opened as an app: else they could take over what others type
          if (named?.kind === 'tui' && named.by === undefined) {
            const existing = allWindows().find(w => w.isLocal === win.isLocal && w.appName === cmd && w.kind === 'tui');
            if (existing) return focusAnyWindow(existing);
            // A failure is told once (a refusal of the log by its tray, anything else here)
            const launched = await startProcApp(cmd, {
              kind: 'tui', tty: { cols: 72, rows: 16, raw: true },
              args: [cmd], forceLocal: win.isLocal, forceShared: !win.isLocal,
            }, report).catch(error => { reportError(error); return null; });
            if (!launched) say('Could not start this terminal app.');
            return;
          }
          // `cargo fetch`/`cargo add` use the browser FOD bridge into shared CAS VFS.
          const cargoFetch = /^cargo\s+(?:fetch|vendor)$/u.exec(cmd);
          if (cargoFetch) {
            if (win.isLocal) {
              term.appendBlock({ command: cmd, text: `Run \`${cmd}\` in a Shared terminal so crates are committed to shared CAS VFS.`, meta: 'cargo', promptLabel: beforePrompt });
              return;
            }
            try {
              const { installCargoFromManifest } = await loadPkgRegistry();
              const out = await installCargoFromManifest(os);
              const text = out.installed.map(i => `\x1b[32m+ crate ${i.name}@${i.version}\x1b[0m (sha256:${i.sha256.slice(0, 12)} -> ${i.vendorDir})`).join('\n') || 'No [dependencies] in /shared/Cargo.toml.';
              await live.refresh();
              term.appendBlock({ command: cmd, text, meta: 'cargo FOD -> CAS VFS', promptLabel: beforePrompt });
            } catch (err) {
              term.appendBlock({ command: cmd, text: `\x1b[31mcargo ERR!\x1b[0m ${(err as Error | undefined)?.message ?? err}`, error: true, meta: 'cargo', promptLabel: beforePrompt });
            }
            return;
          }
          const cargoAddMatch = /^cargo\s+add\s+(.+)$/u.exec(cmd);
          if (cargoAddMatch) {
            if (win.isLocal) {
              term.appendBlock({ command: cmd, text: `Run \`${cmd}\` in a Shared terminal so crates are committed to shared CAS VFS.`, meta: 'cargo', promptLabel: beforePrompt });
              return;
            }
            const specs = (cargoAddMatch[1] ?? '').split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
            if (specs.length === 0) {
              term.appendBlock({ command: cmd, text: 'Usage: cargo add <crate[@version]> [crate2 ...]', error: true, meta: 'cargo', promptLabel: beforePrompt });
              return;
            }
            const [{ installCargoCrate, cargoAddLines }, { createSharedPkgStore }] = await Promise.all([
              loadPkgRegistry(),
              import('@tendriller/core/pkg-store'),
            ]);
            const pkgStore = createSharedPkgStore({ session: typeof getSession === 'function' ? getSession() : null, os });
            const lines = [];
            let failed = false;
            for (const spec of specs) {
              try {
                const info = await installCargoCrate(os, spec, { pkgStore, onProgress: msg => report(msg) });
                // The line says which check ran (the index's checksum, the store's entry, or none)
                lines.push(...cargoAddLines(info));
              } catch (err) {
                failed = true;
                lines.push(`\x1b[31mcargo ERR!\x1b[0m ${spec}: ${(err as Error | undefined)?.message ?? err}`);
              }
            }
            await live.refresh();
            term.appendBlock({ command: cmd, text: lines.join('\n'), error: failed, meta: 'cargo FOD -> CAS VFS', promptLabel: beforePrompt });
            return;
          }
          // Common interactive aliases (`ll`, `la`, `node` -> `/pkg/js`); `python`, `python3` and `py`
          // are the image's CPython, which finds what pip installed in `/mnt/shared/.venv` by itself.
          let execCmd = cmd === 'cd' ? 'cd /mnt/shared' : cmd;
          if (/^ll(?:\s|$)/u.test(execCmd)) execCmd = `ls -la${execCmd.slice(2)}`;
          else if (/^la(?:\s|$)/u.test(execCmd)) execCmd = `ls -a${execCmd.slice(2)}`;
          else if (/^node(?:\s|$)/u.test(execCmd)) execCmd = `js${execCmd.slice(4)}`;
          // TERM: what this window draws with; `clear`, `tput` and curses programs ask
          const extraEnv: Record<string, string> = { TERM: 'xterm-256color', BROWSER: OS_BROWSER_ENV, ...buildEnv(cmd) };
          // Only read js-modules.json when the line has `js` or `node` as a word (`A=1 node x`, `$(node x)`; not `cat index.js`).
          if (/(?:^|[\s;&|("'`])(?:\/pkg\/)?(?:js|node)(?:[\s;&|)"'`]|$)/u.test(cmd)) {
            const vfsVer = snapshot.vfsLastOpId ?? '';
            let mapText: string | null | undefined;
            if (!win.isLocal && cachedJsModules && cachedJsModules.ver === vfsVer) {
              mapText = cachedJsModules.text;
            } else {
              mapText = await os.file('/shared/.chronolog/js-modules.json').readText().catch(() => null);
              if (!win.isLocal && vfsVer) cachedJsModules = { ver: vfsVer, text: mapText ?? null };
            }
            if (mapText && mapText.trim().startsWith('{')) extraEnv.CHRONOLOG_JS_MODULES = mapText.trim();
          }
          stop.signal.throwIfAborted();
          const envOpt = Object.keys(extraEnv).length ? extraEnv : null;
          // A compile's note: how long it took in this browser and the sha256 of what it made (build-note.mjs).
          const runCwd = cwd;
          const started = performance.now();
          const noteBuild = (res: Parameters<typeof compileNote>[0]['result']) => void compileNote({
            line: cmd, cwd: runCwd, ms: performance.now() - started, result: res,
            readBytes: win.isLocal
              ? path => readBranchBytes((branch as unknown) as Parameters<typeof readBranchBytes>[0], path) // a private window has one
              : path => os.file(path).readBytes(),
            claims: buildClaims,
            onBuild: build => desktopTrust.onBuild(build),
          }).then(text => text && term.appendBlock({ text, meta: 'build' })).catch(reportError);

          // A script runs at once, which is faster, until it asks the person something: then it is a job
          const terminal = effect.terminal && effect.argv ? effect.argv : null;
          const res = await runShell(execCmd, { cwd, env: envOpt, signal: stop.signal, terminal });
          if (terminal && !res.accepted && res.reason === 'os:needs_terminal') return await startJob(terminal, raw, beforePrompt, { signal: stop.signal });
          const extracted = res.accepted && typeof res.stdout === 'string' ? extractOpenUrls(res.stdout) : null;
          const displayRes = extracted && extracted.urls.length > 0
            ? {
              ...res,
              stdout: extracted.text.trim()
                ? extracted.text
                : `Opened ${extracted.urls.join(', ')} in Browser.`,
            }
            : res;
          if (extracted && extracted.urls.length > 0) {
            for (let i = 0; i < Math.min(extracted.urls.length, 3); i++) {
              const targetUrl = extracted.urls[i];
              if (targetUrl) void openBrowserUrl(targetUrl, { newTab: i > 0 });
            }
          }
          if (win.isLocal) {
            if (res.cwd) cwd = res.cwd;
            term.appendBlock({
              command: cmd,
              ...answerBlock(displayRes),
              meta: 'private',
              promptLabel: beforePrompt,
            });
            noteBuild(res);
            return;
          }
          if (res.cwd) cwd = res.cwd;

          term.appendBlock({
            command: cmd,
            ...answerBlock(displayRes),
            meta: res.accepted ? 'shared' : 'refused',
            promptLabel: beforePrompt,
          });
          noteBuild(res);
        } catch (error) {
          if (!stop.signal.aborted) throw error;
          return say('^C Stopped. Nothing was recorded.');
        } finally {
          if (running === stop) running = null;
          if (!job && !destroyed) {
            term.terminal.write('', () => {
              if (destroyed || job) return;
              notifyTerminalProcessExit(term);
              if (inlineResumeHint) {
                const nextHint = inlineResumeHint;
                inlineResumeHint = null;
                showResumeBanner(nextHint);
              }
            });
          }
        }
      }),
    });
    termRef = term;
    registerTerminal(term); // the touch key bar (key-bar.mjs)
    // Failures in plain words, with real suggestions (friendly-failures.mjs).
    const appendPlain = term.appendBlock;
    term.appendBlock = (block: Parameters<typeof appendPlain>[0]) => friendlyTerminal(block as NonNullable<typeof block>, appendPlain, { // every caller passes one
      commands: () => {
        const snapshot = getSnapshot();
        return [...new Set([...SHELL_BUILTINS, ...Object.keys(snapshot.os?.packages ?? {}), ...(snapshot.jobs ?? [])])];
      },
      wheels: wheelNames, canInstall: () => canWrite(),
    });
    // Every window is opened with a title
    const title = win.title as string;
    const starterCmds = title.includes('QuickJS')
      ? ['js -e "console.log(6 * 7)"', 'npm install marked', 'node -e "import { marked } from \'marked\'; console.log(marked(\'# Hi\'))"']
      : title.includes('Python')
        ? ['py -c "print([x*x for x in range(6)])"', 'pip install asciichartpy', 'py -c "import asciichartpy as a; print(a.plot([1,4,2,7,5,9], {\'height\':4}))"']
        : win.isLocal
          ? ['ls /mnt/shared', 'python3 -c "print(2**100)"', 'nano /mnt/shared/notes.txt', 'sqlite3 --version', 'rg Wasm /mnt/shared', 'help']
          : ['ls /mnt/shared', 'python3 -c "print(2**100)"', 'nano /mnt/shared/notes.txt', 'rg Wasm /mnt/shared', 'npm install marked', 'help'];
    for (const cmd of starterCmds) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.textContent = cmd;
      chip.onclick = () => void term.runCommand(cmd);
      quickBar.append(chip);
    }
    term.appendBlock({
      text: win.banner
        ? win.banner
        : win.isLocal
          ? '\x1b[36mLocal terminal · saved in this browser only; nobody else sees it.\x1b[0m'
          : '\x1b[33mShared terminal · everyone on this page sees the commands, their output and the folder. What you type stays yours until you press Enter.\x1b[0m',
    });

    // In a private fork: what the shared terminal had printed by then, and the folder it was in
    for (const { command: row, user, result } of win.earlier ?? []) {
      const out = plain(result.stdout), err = plain(result.stderr);
      term.appendBlock({ text: `[${plain(user)}] shared:${plain(row.cwd)}$ ${plain(row.cmd)}\n${out}`, errorText: err });
      cwd = result.cwd;
    }

    // The window's foreground job is its `pid`: a shared window records it, so every peer sees the
    // same screen, and either kind of window can fork it while it waits.
    /** The foreground job on screen. */
    type Job = {
      pid: string;
      view: ReturnType<DesktopContext['mountTuiBody']>;
      updateJobLabel: (proc: ProcRecord | null | undefined) => void;
      stallTimer: ReturnType<typeof setInterval>;
    };
    let job: Job | null = null;
    let jobPidHere: string | null = win.pid ?? null;
    let procTopic = win.procTopic;
    // A peer can start a job in this same window. Only transfer the keyboard
    // for a local launch while the initiating shell still owns it.
    let focusJobPid: string | null = null;
    const detached = new Set<string>();
    const jobPid = () => jobPidHere;
    const jobProc = (pid: string | null | undefined) => pid ? procOf({ isLocal: win.isLocal, forkId: win.forkId, pid, procTopic }) : null;
    const jobRunning = (pid: string) => { const p = jobProc(pid); return Boolean(p && p.status !== 'exited' && p.status !== 'killed'); };
    const reportedExited = new Set(jobPidHere && jobProc(jobPidHere) && !jobRunning(jobPidHere) ? [jobPidHere] : []);
    const startedLocally = new Set<string>();

    function closeJobView() {
      if (!job) return;
      if (job.stallTimer) clearInterval(job.stallTimer);
      const returnFocus = jobHost.contains(document.activeElement);
      job.view.destroy();
      onSyncStatus(null);
      job = null;
      jobHost.hidden = true;
      jobHost.replaceChildren();
      quickBar.hidden = termHost.hidden = false;
      term.fit();
      if (returnFocus) term.focus();
    }

    function openJobView(pid: string) {
      closeJobView();
      if (!win.isLocal) {
        const curProc = jobProc(pid);
        if (curProc) getPrefetchProcess()?.(curProc, { priority: 'high' });
      }
      const bar = document.createElement('div');
      bar.className = 'shell-quickbar';
      const label = document.createElement('span');
      label.title = pid;
      const stallBanner = document.createElement('div');
      stallBanner.className = 'shell-quickbar';
      stallBanner.hidden = true;
      const stallText = document.createElement('span');
      const retryNetBtn = document.createElement('button');
      retryNetBtn.type = 'button';
      retryNetBtn.textContent = 'Retry network';
      retryNetBtn.hidden = true;
      retryNetBtn.onclick = () => {
        const res = nudgeEgress?.();
        toast(res?.activeCount ? 'Checking pending network request…' : 'Refreshing workspace network gateway…');
        void getLive?.()?.refresh?.();
      };
      stallBanner.append(stallText, retryNetBtn);
      let lastProgressSig = '';
      let lastProgressAt = Date.now();
      const myIds = () => {
        const activeSession = getSession?.();
        // A process is owned by a principal (`identity.id`)
        return [(activeSession?.identity as { id?: string } | undefined)?.id, activeSession?.publicKeyHex].filter(Boolean) as string[];
      };
      const asAccount = () => ({ account: myAccount(), accountName, local: Boolean(win.isLocal) });
      const progressSigOf = (proc: ProcRecord | null | undefined) => {
        const exchanges = (proc as { exchanges?: readonly { id?: number; n?: number; got?: number }[] } | null | undefined)?.exchanges;
        const exSig = Array.isArray(exchanges) ? exchanges.map(e => `${e.id ?? ''}:${e.n ?? 0}:${e.got ?? 0}`).join(',') : '';
        return `${proc?.step ?? -1}:${proc?.status ?? ''}:${proc?.waitReason ?? ''}:${outputLength(proc)}:${exSig}`;
      };
      const checkJobHealth = (proc: ProcRecord | null | undefined) => {
        const sig = progressSigOf(proc);
        if (sig !== lastProgressSig) {
          lastProgressSig = sig;
          lastProgressAt = Date.now();
          stallBanner.hidden = true;
          retryNetBtn.hidden = true;
          return;
        }
        const diag = diagnoseStalledJob(proc, { pid, elapsedMs: Date.now() - lastProgressAt, me: myIds(), ...asAccount() });
        if (!diag) {
          stallBanner.hidden = true;
          retryNetBtn.hidden = true;
          return;
        }
        stallText.textContent = diag.message;
        retryNetBtn.hidden = diag.action !== 'retry-network';
        stallBanner.hidden = false;
      };
      const updateJobLabel = (proc: ProcRecord | null | undefined) => {
        label.textContent = describeRunningJob(proc, { pid, me: myIds(), ...asAccount() });
        label.title = `${pid} · ${label.textContent}`;
        checkJobHealth(proc);
      };
      updateJobLabel(jobProc(pid));
      const detach = document.createElement('button');
      detach.type = 'button';
      detach.textContent = 'Back to shell';
      detach.title = 'The program keeps running. Type fg to return to it.';
      detach.onclick = async () => {
        try { await job?.view.flush({ requireSaved: true }); } catch (error) { reportError(error); return; }
        if (job?.pid !== pid) return;
        detached.add(pid);
        closeJobView();
        term.appendBlock({ text: `[${pid}] keeps running. Type fg to return to it.`, meta: 'job' });
      };
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.textContent = 'Stop';
      stop.onclick = async () => {
        try {
          job?.view.discard();
          if (job?.pid !== pid) return;
          if (win.isLocal) await localJob.kill(pid, procTopic, win.forkId ?? null);
          else {
            const tree = procTopic as string; // a running job has its tree
            try {
              await submitShared([command(tree, 'signal', { pid, signal: 'SIGKILL' })]);
            } catch (err) {
              if (!/kill_denied/iu.test(String((err as Error | undefined)?.message ?? err))) throw err;
              // Another peer started this job: send cooperative Ctrl+C (`SIGINT`) and inform the user.
              await submitShared([command(tree, 'stdin', { pid, data: '\x03' })]).catch(() => {});
              toast('Sent Ctrl+C to this shared program (only its starter or an admin can force-stop it). Click Back to shell to return to your prompt.');
            }
          }
          if (!win.isLocal) await getLive().refresh();
        } catch (error) { reportError(error); }
      };
      bar.append(label, detach, stop);
      const inner = document.createElement('div');
      inner.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
      jobHost.replaceChildren(bar, stallBanner, inner);
      const transfer = shouldFocusJob(focusJobPid, pid, termHost.contains(document.activeElement));
      if (focusJobPid === pid) focusJobPid = null;
      clearResumeBanner();
      quickBar.hidden = termHost.hidden = true;
      jobHost.hidden = false;
      const proc = jobProc(pid);
      const view = mountTuiBody({
        id: win.id, isLocal: win.isLocal, forkId: win.forkId, pid, procTopic: procTopic as string, kind: 'tui', job: true, // a running job has its tree
        appName: proc?.argv?.[0] ?? null, title: win.title,
      }, inner, {
        onSyncStatus,
        onProgramStatus: handleProgramStatus,
        onProgramResume: (hint: ProgramResumeHint) => { jobResumeHints.set(pid, hint); },
      });
      const stallTimer = setInterval(() => {
        if (job?.pid !== pid) return;
        checkJobHealth(jobProc(pid));
      }, 5000);
      job = { pid, view, updateJobLabel, stallTimer };
      view.fit?.();
      if (transfer) {
        view.focusFromShell();
        view.type(term.takeTyped());
      }
    }

    // The first output of a job this window started: `desktop.job.output` on the Performance timeline
    const outputSeen = new Set<string>();
    function markFirstOutput(pid: string | null) {
      if (!pid || outputSeen.has(pid) || !startedLocally.has(pid)) return;
      const proc = jobProc(pid);
      if (typeof proc?.stdout !== 'string' || !proc.stdout) return;
      outputSeen.add(pid);
      performance.mark('desktop.job.output', { detail: { program: String(proc.argv?.[0] ?? '').slice(0, 64), local: win.isLocal } });
    }

    function followJob() {
      const pid = jobPid();
      markFirstOutput(pid);
      if (pid && jobRunning(pid) && !detached.has(pid)) {
        if (job?.pid !== pid) openJobView(pid);
        const shown = job as Job; // openJobView sets it
        shown.updateJobLabel(jobProc(pid));
        shown.view.update?.();
        return;
      }
      if (job) {
        const proc = jobProc(job.pid);
        const ended = job.pid;
        const resumeHint = jobResumeHints.get(ended) ?? null;
        jobResumeHints.delete(ended);
        // Clear stale working/blocked states while allowing sticky done/error statuses to survive until seen.
        job.view.onProcessExit?.();
        closeJobView();
        if (proc && !jobRunning(ended)) {
          reportedExited.add(ended);
          if (win.isLocal && proc.status === 'exited') {
            const baseTmp = jobBaseTmp.get(ended);
            jobBaseTmp.delete(ended);
            // Only update `/tmp` when the proc-tree reducer actually reports `tmpRoot` (release >= 25)
            if ('tmpRoot' in (proc as object)) {
              const rawTmp = (proc as { tmpRoot?: unknown }).tmpRoot;
              const nextTmp = typeof rawTmp === 'string' ? rawTmp : null;
              void saveLocalTmp(nextTmp, baseTmp);
            }
          }
          // Its view goes, and with it what it printed, its last words with the end itself
          const out = printedText(proc);
          if (out) term.appendBlock({ text: out, error: Boolean(proc.exitCode), meta: 'job' });
          term.appendBlock({
            text: proc.status === 'killed' ? `[${ended}] stopped` : `[${ended}] exited with status ${proc.exitCode ?? 0}`,
            error: Boolean(proc.exitCode), meta: 'job',
          });
          const built = pipNote(proc.argv, proc); // the wheels pip built from source, with their sha256
          if (built) term.appendBlock({ text: built, meta: 'build' });
          if (resumeHint) showResumeBanner(resumeHint);
        } else if (resumeHint && !detached.has(ended)) {
          showResumeBanner(resumeHint);
        }
        return;
      }
      if (!pid || reportedExited.has(pid)) return;
      const proc = jobProc(pid);
      if (!proc || jobRunning(pid)) return;
      reportedExited.add(pid);
      if (win.isLocal && proc.status === 'exited') {
        const baseTmp = jobBaseTmp.get(pid);
        jobBaseTmp.delete(pid);
        if ('tmpRoot' in (proc as object)) {
          const rawTmp = (proc as { tmpRoot?: unknown }).tmpRoot;
          const nextTmp = typeof rawTmp === 'string' ? rawTmp : null;
          void saveLocalTmp(nextTmp, baseTmp);
        }
      }
      // A foreground job that exited in its initial step (e.g. `python -c ...`) never mounted an xterm view:
      // surface its stdout and non-zero exit status directly in the shell transcript on every peer.
      const rawOut = printedText(proc);
      const extractedOut = rawOut ? extractOpenUrls(rawOut) : null;
      if (extractedOut && extractedOut.urls.length > 0 && startedLocally.has(pid)) {
        for (let i = 0; i < Math.min(extractedOut.urls.length, 3); i++) {
          const targetUrl = extractedOut.urls[i];
          if (targetUrl) void openBrowserUrl(targetUrl, { newTab: i > 0 });
        }
      }
      const out = extractedOut && extractedOut.urls.length > 0
        ? (extractedOut.text.trim() ? extractedOut.text : `Opened ${extractedOut.urls.join(', ')} in Browser.`)
        : rawOut;
      const cmdLabel = !startedLocally.has(pid) && Array.isArray(proc.argv) ? proc.argv.join(' ') : undefined;
      if (out) {
        term.appendBlock({ ...(cmdLabel ? { command: cmdLabel } : {}), text: out, meta: 'job' });
      }
      if (proc.exitCode || !out) {
        term.appendBlock({
          ...(!out && cmdLabel ? { command: cmdLabel } : {}),
          text: proc.status === 'killed' ? `[${pid}] stopped` : `[${pid}] exited with status ${proc.exitCode ?? 0}`,
          error: Boolean(proc.exitCode),
          meta: 'job',
        });
      }
      const built = pipNote(proc.argv, proc);
      if (built) term.appendBlock({ text: built, meta: 'build' });
    }

    /** The terminal size of a job started here. */
    function jobTty() {
      const size = term.getSize();
      // Reserve ~2 rows for the foreground job's quickbar so xterm's initial fit matches tty.rows
      // and avoids an immediate resize commit racing the user's first keystrokes.
      const quickbarRows = size.rows && size.rows >= 10 ? 2 : 0;
      return { cols: Math.min(512, Math.max(20, size.cols || 80)), rows: Math.min(512, Math.max(5, (size.rows || 24) - quickbarRows)) };
    }

    /** All that a start ahead of `argv` here depends on. */
    function aheadKey(argv: readonly string[], tty: { cols: number; rows: number }) {
      const program = argv[0] ?? '';
      const snapshot = getSnapshot();
      return JSON.stringify([win.isLocal ? ['private', win.forkId ?? null, cachedLocalTmp] : ['shared'], argv, tty, cwd,
        snapshot.jobDescriptors?.[program] ?? snapshot.os?.packages?.[program]?.job ?? null]);
    }

    /** Start the program that `line` opens a prompt of, with what `startJob` would launch it with. */
    async function startJobAhead(line: string) {
      if (!classifyEffectCommand || document.hidden || savesData() || (!win.isLocal && !canWrite())) return;
      const effect = sqliteOnce(classifyEffectCommand(line.trim(), getSnapshot().jobs ?? []));
      if (effect.mode !== 'job' || effect.argv?.length !== 1 || !effect.effects.includes('tty')) return;
      const argv = [...effect.argv], tty = jobTty(), dir = cwd;
      const aheadTmp = win.isLocal && !osPersistTmpUnsupported ? await readLocalTmp() : null;
      await aheadTrials(aheadKey(argv, tty), async () => {
        const pid = `ahead-${crypto.randomUUID()}`;
        const procTopic = processTreeTopic(pid);
        const permissions = win.isLocal ? undefined
          // Set with the session, before any shared window mounts
          : roomProcessPermissions(await (admissionCache as NonNullable<typeof admissionCache>).guests());
        // The launch, tried and never sent: it finds what this computed
        await previewLaunch(win, launchUpdates({ name: OS_TOPIC.slice('os/'.length), argv, pid, tty, cwd: dir, procs: procTopic,
          ...(win.isLocal && !osPersistTmpUnsupported ? { persistTmp: true, ...(aheadTmp ? { tmpRoot: aheadTmp } : {}) } : {}),
          ...(permissions && { permissions }) }), { topic: procTopic, pid });
      });
    }

    // `os/<name> exec` picks the program's job build and the account's environment and spawns it
    // in the same operation; a shared window also records the job so peers attach to it.
    async function startJob(argv: string[], raw: string, promptLabel: string, { signal }: { signal?: AbortSignal } = {}) {
      if (jobPidHere && jobRunning(jobPidHere)) {
        detached.delete(jobPidHere);
        focusJobPid = jobPidHere;
        followJob();
        return;
      }
      const pid = `${(argv[0]?.split('/').pop() ?? '').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16) || 'job'}-${crypto.randomUUID()}`;
      const tty = jobTty();
      // `pip` is a job too: it waits for the owner's approval of each origin it fetches from.
      const jobSpec = { topic: OS_TOPIC, procTopic: processTreeTopic(pid), pid, argv, cwd, tty };
      focusJobPid = pid;
      startedLocally.add(pid);
      programs.launched(pid);
      term.appendBlock({ command: raw, text: '', meta: 'job', promptLabel });
      const starting = performance.now();
      if (win.isLocal) {
        const launchLocal = async () => {
          if (osPersistTmpUnsupported) {
            try { await submitLocalProcBatch(terminalJobUpdates(jobSpec), { signal }, win.forkId ?? null); return; }
            catch (error) {
              const failed = error as Error & { outcome?: string };
              if (failed?.outcome === 'rejected') throw jobFailure(failed.message);
              throw error;
            }
          }
          const baseTmp = await readLocalTmp();
          jobBaseTmp.set(pid, baseTmp);
          const localSpec = { ...jobSpec, persistTmp: true, ...(baseTmp ? { tmpRoot: baseTmp } : {}) };
          try { await submitLocalProcBatch(terminalJobUpdates(localSpec), { signal }, win.forkId ?? null); }
          catch (error) {
            const failed = error as Error & { outcome?: string };
            const msg = String(failed?.message ?? error ?? '');
            if (/os:invalid_exec|proc:invalid_staged_write/u.test(msg)) {
              osPersistTmpUnsupported = true;
              jobBaseTmp.delete(pid);
              try { await submitLocalProcBatch(terminalJobUpdates(jobSpec), { signal }, win.forkId ?? null); return; }
              catch (retryErr) {
                const rf = retryErr as Error & { outcome?: string };
                if (rf?.outcome === 'rejected') throw jobFailure(rf.message);
                throw retryErr;
              }
            }
            if (baseTmp && /invalid_tmp_root|invalid_input|invalid_initial_root|MissingDependency|CONTENT_MISSING|BRANCH_EXPORT_MISSING/u.test(msg)) {
              await saveLocalTmp(null, baseTmp);
              jobBaseTmp.set(pid, null);
              try { await submitLocalProcBatch(terminalJobUpdates({ ...jobSpec, persistTmp: true }), { signal }, win.forkId ?? null); return; }
              catch (retryErr) {
                const rf = retryErr as Error & { outcome?: string };
                if (rf?.outcome === 'rejected') throw jobFailure(rf.message);
                throw retryErr;
              }
            }
            jobBaseTmp.delete(pid);
            if (failed?.outcome === 'rejected') throw jobFailure(failed.message);
            throw error;
          }
        };
        await (localTmpKey ? serializeLocalTmp(localTmpKey, launchLocal) : launchLocal());
        jobPidHere = pid;
        procTopic = jobSpec.procTopic;
        const local = localWindows.get(win.id);
        if (local) localWindows.set(win.id, { ...local, pid, procTopic, appName: (argv[0] ?? '').slice(0, 64) });
        syncWindows();
      } else {
        const result = await launchSharedTerminalJob({
          session: getSession(),
          win,
          osTopic: OS_TOPIC,
          processTreeTopic,
          pid,
          argv,
          cwd,
          tty,
          expectedPid: jobPidHere ?? null,
          // Set with the session, before any shared window mounts
          getGuests: () => (admissionCache as NonNullable<typeof admissionCache>).guests(),
          roomProcessPermissions,
          terminalJobUpdates,
          jobFailure,
          signal,
        });
        if (result.status === 'started') {
          if (result.pid) { startedLocally.add(result.pid); programs.launched(result.pid); }
          jobPidHere = result.pid ?? null;
          procTopic = result.procTopic;
        }
        await getLive().refresh();
      }
      performance.measure('desktop.job.start', {
        start: starting,
        detail: { program: String(argv[0]).slice(0, 64), local: win.isLocal },
      });
      followJob();
    }
    followJob();

    return {
      focus: () => (job ? null : term.focus()),
      runCommand: (cmd: string) => void term.runCommand(cmd),
      note: (text: string) => term.appendBlock({ text: `\x1b[36m${text}\x1b[0m` }),
      acknowledgeStatus: () => {
        statusChrome.acknowledge();
        acknowledgeTerminalStatus(term);
        job?.view.acknowledgeStatus?.();
      },
      update(next: DesktopWindow | undefined) {
        if (next && (next.pid !== jobPidHere || next.procTopic !== procTopic)) {
          const hadLive = Boolean(job && jobPidHere && jobRunning(jobPidHere));
          job?.view.onProcessExit?.();
          closeJobView();
          jobPidHere = next.pid ?? null;
          procTopic = next.procTopic;
          if (hadLive && jobPidHere) {
            toast(`Terminal attached to ${jobPidHere}.`);
          }
        }
        receive();
        followJob();
      },
      fit: () => job?.view.fit?.(),
      flush: (options: Parameters<NonNullable<WindowController['flush']>>[0]) => job?.view.flush(options) ?? Promise.resolve(),
      destroy() {
        destroyed = true;
        clearTimeout(draftTimer);
        statusChrome.destroy();
        onProgramStatus?.(win.id, EMPTY_PROGRAM_STATUS);
        job?.view.destroy();
        term.destroy();
      },
    };
  };
}

export type ProcsWindowContext = Pick<
  DesktopContext,
  | 'allWindows' | 'command' | 'forkProcWindow' | 'getLive' | 'localJob' | 'localProcesses'
  | 'openRunningWindow' | 'procRunning' | 'reportError' | 'runningIndex' | 'setShowAll'
  | 'sharedProcesses' | 'showingAll' | 'submitShared' | 'unlistedCount' | 'myAccount' | 'accountName'
>;

/** Create the Desktop Processes table window body mounter (`mountProcsBody`). */
export function createProcsWindowMounter(ctx: ProcsWindowContext) {
  return function mountProcsBody(body: HTMLElement) {
    const {
      allWindows,
      command,
      forkProcWindow,
      getLive,
      localJob,
      localProcesses,
      openRunningWindow,
      procRunning,
      reportError,
      runningIndex,
      setShowAll,
      sharedProcesses,
      showingAll,
      submitShared,
      unlistedCount,
      myAccount,
      accountName,
    } = ctx;
    /** What a process waits for, as a person reads it: `writer` is a device of an account. */
    const waitingFor = (p: ProcRecord & { waitsFor?: readonly string[] }) => String(p.waitReason) !== 'writer'
      ? String(p.waitReason ?? '—')
      : (p.waitsFor ?? []).map(account => account === myAccount() ? 'your device' : `${accountName(account)}'s device`).join(', ') || 'another device';
    // End a process no window shows: the signal closeWindowAndProcess sends, and the index forgets
    // it in the same fact. A denial is told as any refusal. One that ended unseen has nothing to
    // signal: then the index forgets it alone.
    const denied = (code: string | null | undefined) => /denied|permission|unauthori[sz]ed/iu.test(code ?? '');
    async function endWindowless(entry: RunningEntry) {
      const forget = command('wm', 'processEnded', { pid: entry.pid, procTopic: entry.procTopic });
      try {
        await submitShared([command(entry.procTopic, 'signal', { pid: entry.pid, signal: 'SIGKILL' }), forget], { expected: code => !denied(code) });
      } catch (error) {
        if (denied((error as Error).message)) throw error;
        await submitShared([forget]);
      }
      await getLive().refresh();
      await recount();
    }
    const sharedListed = () => sharedProcesses().map(p => ({ ...p, isLocal: false }));
    // Show all read every tree: the count of processes the full index dropped goes down to what
    // is really running there (domain.mjs recountUnlisted), so the note goes once they end
    async function recount() {
      const from = unlistedCount();
      if (!showingAll() || !from) return;
      const count = unlistedRunning(sharedListed(), allWindows(), runningIndex(), procRunning);
      if (count >= from) return;
      await submitShared([command('wm', 'recountUnlisted', { from, count })], { expected: code => /wm:unlisted_changed/u.test(code ?? '') })
        .catch(error => { if (!/wm:unlisted_changed/u.test(error.message)) throw error; });
    }

    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const table = document.createElement('table');
    table.className = 'proc-table';
    table.innerHTML = '<thead><tr><th>Process</th><th>Where</th><th>Status</th><th>Step</th><th>Waiting for</th><th>Window</th><th>Actions</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody') as HTMLTableSectionElement; // in the markup above
    const ended = document.createElement('p');
    ended.className = 'cterm-meta';
    // The processes the full running index dropped: Show all reads every tree to list them
    const unlisted = document.createElement('p');
    unlisted.className = 'cterm-meta proc-unlisted';
    const unlistedText = document.createElement('span');
    const showAll = document.createElement('button');
    showAll.type = 'button';
    showAll.textContent = 'Show all';
    showAll.title = 'Read every shared process tree to list them all';
    showAll.onclick = () => void setShowAll(true).then(recount).catch(reportError);
    unlisted.append(unlistedText, ' · ', showAll);
    pad.append(table, unlisted, ended);
    body.replaceChildren(pad);
    return {
      update() {
        const all = [
          ...sharedProcesses().map(p => ({ ...p, isLocal: false })),
          ...localProcesses().map(p => ({ ...p, isLocal: true })),
        ];
        // Ended processes keep their history for forks, but are no longer running. The snapshot holds
        // only the trees open windows show: once its last window closes, an ended process leaves this
        // table and this count, though its record stays in the log (desktop-store.test.mjs). A running
        // one stays, listed from the room's running index without reading its tree (windowlessRunning).
        const procs = all.filter(procRunning);
        const done = all.length - procs.length;
        ended.textContent = done ? `${done} ended ${done === 1 ? 'process is' : 'processes are'} not listed.` : '';
        ended.hidden = !done;
        const note = showingAll() ? '' : unlistedNote(unlistedCount());
        unlistedText.textContent = note;
        unlisted.hidden = !note;
        const windows = allWindows();
        const indexed = runningIndex() as RunningEntry[];
        const rows = procs.map(p => {
          const tr = document.createElement('tr');
          const shown = windows.find(w => w.pid === p.pid && w.procTopic === p.procTopic && w.isLocal === p.isLocal);
          for (const val of [
            String(p.pid ?? ''), p.isLocal ? 'Local' : 'Shared', String(p.status ?? ''), String(p.step ?? 0),
            waitingFor(p), shown ? displayTitle(shown) : 'None',
          ]) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          }
          const cell = document.createElement('td');
          tr.appendChild(cell);
          if (['waiting', 'suspended', 'running'].includes(String(p.status))) {
            const forkBtn = document.createElement('button');
            forkBtn.type = 'button';
            forkBtn.textContent = 'Fork';
            const kind = procWindowKind(p);
            forkBtn.onclick = () => void forkProcWindow({ pid: p.pid, procTopic: p.procTopic, kind, isLocal: p.isLocal });
            const killBtn = document.createElement('button');
            killBtn.type = 'button';
            killBtn.textContent = 'End';
            killBtn.title = 'Stop this process now';
            if (!p.isLocal && !shown) {
              // A shared process no window shows (its tree read for another window, or by Show all):
              // open a window on it, or end it and take it off the index in one fact
              const entry = indexed.find(e => e.pid === p.pid && e.procTopic === p.procTopic) ??
                { pid: p.pid, procTopic: p.procTopic, kind, title: String(p.argv?.[0] ?? p.pid) };
              const openBtn = document.createElement('button');
              openBtn.type = 'button';
              openBtn.textContent = 'Open window';
              openBtn.title = 'Show this process in a window again';
              openBtn.onclick = () => void openRunningWindow(entry).catch(reportError);
              killBtn.onclick = () => void endWindowless(entry).catch(reportError);
              cell.append(openBtn, ' ', forkBtn, ' ', killBtn);
              return tr;
            }
            killBtn.onclick = () => void (p.isLocal ? localJob.kill(p.pid, p.procTopic) : submitShared([command(p.procTopic, 'signal', { pid: p.pid, signal: 'SIGKILL', step: true })])).then(() => (p.isLocal ? null : getLive().refresh()));
            cell.append(forkBtn, ' ', killBtn);
          }
          return tr;
        });
        for (const entry of windowlessRunning(indexed, windows, all)) {
          const { cells } = windowlessRow(entry);
          const tr = document.createElement('tr');
          tr.dataset.windowless = '';
          tr.dataset.pid = entry.pid;
          for (const val of cells) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          }
          const cell = document.createElement('td');
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.textContent = 'Open window';
          openBtn.title = 'Show this process in a window again';
          openBtn.onclick = () => void openRunningWindow(entry).catch(reportError);
          const killBtn = document.createElement('button');
          killBtn.type = 'button';
          killBtn.textContent = 'End';
          killBtn.title = 'Stop this process now';
          killBtn.onclick = () => void endWindowless(entry).catch(reportError);
          cell.append(openBtn, ' ', killBtn);
          tr.appendChild(cell);
          rows.push(tr);
        }
        if (rows.length === 0) {
          const emptyTr = document.createElement('tr');
          const emptyTd = document.createElement('td');
          emptyTd.colSpan = 7;
          emptyTd.className = 'cterm-meta';
          emptyTd.style.textAlign = 'center';
          emptyTd.style.padding = '1.25rem .75rem';
          emptyTd.textContent = 'No running processes — open a Terminal or app to start one.';
          emptyTr.appendChild(emptyTd);
          rows.push(emptyTr);
        }
        tbody.replaceChildren(...rows);
      },
      // Show all lasts while this window is open: closed, the Desktop reads only what windows show
      destroy() { void setShowAll(false, { refresh: false }); },
    };
  };
}
