import { copyFile, shellEditor } from './terminal-files.ts';
import { desktopUrl } from './desktop-project.ts';
import { createInterface } from 'node:readline';
import type { Interface as ReadlineInterface } from 'node:readline';
import { recoveryStore } from './terminal-pending.ts';
import { stripVTControlCharacters } from 'node:util';
import { runOnOs } from '@chronolog/wasm-os/browser';
import { followOutput } from '@chronolog/wasm-os/run-output';
import type { FollowedOutput } from '@chronolog/wasm-os/run-output';
import { foregroundArgv, isProcessTreeTopic, processTreeRoot, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { deliveryTracker, observeReceipt, receiptState, topicWake } from './terminal-delivery.ts';
import type { DeliveryOperation, Receipt, ReceiptReader } from './terminal-delivery.ts';
import { commandJob } from './terminal-job.ts';
import { askInTerminal, networkFlag, osTopicOf, runWithNetwork } from './os-network.ts';
import type { DesktopWindow, PendingExit, Process, TerminalSession } from './terminal-job.ts';
import type { Flags } from './args.ts';
import { asksForRoot, ROOT_VOTE_ENV } from '@tendriller/core/tool-discovery';
import { tendrilOnDevice } from '@tendriller/core/tendril-device';
import type { OpenLogPageOptions, openLogPage as OpenLogPageFn } from '@tendriller/core/log-page';
import type { createLocalDispatcher as CreateLocalDispatcherFn } from '../../../scripts/local-desktop-network.ts';

const topic = 'os/desktop';

export interface RunResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  cwd?: string;
}

const update = (topic: string, command: string, args: unknown) => ({ topic, command, input: { command, arguments: args } });
const clean = (value: unknown): string => stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
const output = (stream: NodeJS.WriteStream, text: string | undefined): void => {
  if (text) stream.write(stream.isTTY ? clean(text.replaceAll('\r\n', '\n')) : text);
};

export async function openDesktopUrl(
  url: string,
  { signal, local, readOnly }: { signal?: AbortSignal; local?: string | boolean; readOnly?: boolean } = {},
) {
  const base = new URL(desktopUrl(url));
  const [{ openLogPage }, { pageSession }, { tendrilExtensions }, { MemoryBytesStore, createBuiltinRuntime, sqliteProvider }] = await Promise.all([
    import('@tendriller/core/log-page'),
    import('@tendriller/core/page-session'),
    import('@tendriller/core/log-tendril'),
    import('@chronolog/peer-session/log-service'),
  ]);
  const options: { -readonly [K in 'signals' | 'fetch']?: NonNullable<OpenLogPageOptions>[K] } = { signals: globalThis.WebSocket };
  let dispatcher: Awaited<ReturnType<typeof CreateLocalDispatcherFn>> | undefined;
  if (local) {
    if (!base.hostname.endsWith('.pages.localhost')) throw Error('--local is limited to loopback Desktop fixtures.');
    const fixture = new URL('../../../scripts/local-desktop-network.ts', import.meta.url);
    const { createLocalDispatcher, localSocket } = await import(fixture.href) as typeof import('../../../scripts/local-desktop-network.ts');
    dispatcher = createLocalDispatcher();
    options.fetch = (input: string | URL | Request, init?: RequestInit) =>
      fetch(input, { ...init, dispatcher, redirect: 'error' } as RequestInit);
    options.signals = localSocket(dispatcher) as unknown as typeof options.signals;
  }
  let app: Awaited<ReturnType<typeof OpenLogPageFn>>['app'] | undefined;
  const close = async (): Promise<void> => {
    try { await app?.close(); } finally { await dispatcher?.close(); }
  };
  try {
    ({ app } = await openLogPage({
      base: base.href,
      signal,
      store: new MemoryBytesStore(),
      builtins: createBuiltinRuntime({ providers: [sqliteProvider()] }),
      topicAffinity: { mode: 'focused', always: ['wm', 'vfs', 'os/desktop', 'os/journals', 'agent/message', 'agent/chat'] },
      derive: 'submitters',
      prefetch: false,
      peers: false,
      ...options,
    }));
    await app.caughtUp();
    if (!readOnly && typeof app.presence?.start === 'function') {
      await Promise.resolve(app.presence.start()).catch(() => {});
    }
  } catch (error) { await close(); throw error; }
  // The page's own commands, run here beside the log this process opened
  const opened = app, { methods, access } = tendrilExtensions(opened, { pageId: base.hostname.split('.')[0], label: 'visitor', envKit: async () => (await import('./page-env-kit.ts')).localPageEnvKit(opened, { app: opened, convert: true }) });
  const wrapped = pageSession(app, { extensions: {
    call: async (name: string, args: unknown = []) => {
      const method = Object.hasOwn(methods, name) && !(readOnly && access[name as keyof typeof access] === 'write') ? methods[name as keyof typeof methods] : undefined;
      if (!method) throw Object.assign(Error(`A page opened by its address does not serve ${name}. Use a page of the workspace.`), { code: 'EXTENSION_UNKNOWN' });
      return method(...(args as Parameters<typeof method>));
    },
    subscribe: () => () => {},
  } });
  return { session: wrapped, app, url: base.href, detach: async () => { try { if (!readOnly) await app.sync(); } finally { await close(); } } };
}

// Qualify PIDs in per-tree listings so logs and inspect never guess which
// process the user meant. The root and child identifiers cannot contain '/'.
function processAddress(value: string) {
  if (!value?.includes('/')) return { topic: processTreeTopic(value), pid: value };
  const [root, pid, ...extra] = value.split('/');
  if (!root || !pid || extra.length) throw Error('Expected ROOT/PID. Run tendril ps --all.');
  return { topic: processTreeTopic(root), pid };
}

function processName(topic: string | undefined, pid: string): string {
  const root = processTreeRoot(topic);
  return root && pid && root !== pid ? root + '/' + pid : pid;
}

async function processList(session: TerminalSession): Promise<[DesktopWindow[], Process[]]> {
  const view = await session.readView();
  try {
    const all = await desktopWindows(view);
    const topics = new Set(all.map(w => w.procTopic).filter((t): t is string => Boolean(t)));
    for (const topic of view.topics) if (isProcessTreeTopic(topic)) topics.add(topic);
    const trees = await Promise.all([...topics].map(async topic => {
      const processes = await view.query(topic, { query: 'tree', arguments: {} }) as Process[];
      return processes.map(p => ({ ...p, pid: processName(topic, p.pid) }));
    }));
    return [all.filter(w => w.kind === 'terminal').map(w => ({ ...w, pid: processName(w.procTopic, w.pid) })), trees.flat()];
  } finally { await view.release(); }
}

async function desktopWindows(session: Pick<TerminalSession, 'query'>): Promise<DesktopWindow[]> {
  // The window list, bare or under `value`.
  const wm = await session.query('wm', { query: 'wm', arguments: {} }) as { list?: DesktopWindow[]; value?: { list?: DesktopWindow[] } } | null;
  const list = (wm?.value ?? wm)?.list;
  if (!Array.isArray(list)) throw Error('This page is not a Chronolog Desktop. Select one with --page.');
  return list;
}

async function windows(session: TerminalSession): Promise<DesktopWindow[]> {
  return (await desktopWindows(session)).filter(w => w.kind === 'terminal');
}

async function change(session: TerminalSession, command: string, args: unknown): Promise<void> {
  const op = await session.submit({ operationId: 'terminal.' + crypto.randomUUID(), updates: [update('wm', command, args)] });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Error(done.rejectionCode ?? 'Window change refused.');
}

/** `tendril` in a line runs with this device's rights. Nobody is asked here, so a script can't do what needs a yes. */
const tendrilHere = (session: TerminalSession) => tendrilOnDevice({ call: (method, args) => session.extensions.call(method, args), ask: () => false });

// Keep the ordinary OS runner and its blob readback. The native attachment
// scopes receipt IDs. Only interactive lines also belong to a window journal.
export async function runLine(
  session: TerminalSession,
  options: { cwd: string; cmd?: string; argv?: string[]; stdin?: Buffer | null; operationId?: string; name?: string },
  /** The window journal that records an interactive line. */
  stream?: string,
  tracking?: NonNullable<Parameters<typeof deliveryTracker>[0]> & { onResult?: (result: RunResult) => void },
) {
  const tracker = tracking && deliveryTracker(tracking);
  const operationId = options.operationId ?? (stream || 'exec.') + crypto.randomUUID();
  const tendril = tendrilHere(session);
  try {
    const run = await runOnOs(session as unknown as Parameters<typeof runOnOs>[0], {
      name: 'desktop', ...options, operationId, writes: ['mail', 'sudo'],
      ...(asksForRoot(options.cmd, options.argv) ? { env: { ...ROOT_VOTE_ENV } } : {}),
      ...(stream ? { also: [update('os/journals', 'record', { stream })] } : {}),
      outside: request => tendril.outside(request, options.cmd),
    });
    const result = run.result as RunResult | null | undefined;
    if (!result || !Number.isInteger(result.exitCode)) throw Error(run.code ?? 'Missing OS result.');
    tracker?.settled('accepted');
    tracking?.onResult?.(result);
    if (!run.stored) return { operationId, ...result, ...(tracker ? { delivery: tracker.unstored() } : {}) };
    // A page's agent owns what was written, and sends it. A guest sends it before its replica goes
    const held = session.scopeOperationId !== undefined && (tracking?.wait === 'local' || (stream && tracking?.wait !== 'observed'));
    if (!held) {
      await (session.caughtUp?.() ?? session.sync());
      tracker?.synced();
    }
    if (!tracker) return { operationId, ...result };
    const operation = await session.operations.get(run.operationId) as DeliveryOperation | null | undefined;
    if (!operation) throw Error('This device no longer knows the operation.');
    const receipt = tracking?.wait === 'observed'
      ? await session.query('os/' + (options.name ?? 'desktop'), { query: 'result', operationId: session.scopeOperationId?.(run.operationId) ?? run.operationId }) as Receipt | null : null;
    return { operationId, ...result, delivery: await tracker.finish(operation, receipt) };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(Error(message + ' (operation ' + operationId + '). Check the receipt before retrying.', { cause: error }), { operation: { operationId } });
  }
}

/** `tendril exec|cp|inspect|logs|ps|shell` against one Desktop. Resolves the exit code. */
export async function terminalCommand(
  session: TerminalSession,
  cmd: string,
  args: string[],
  flags: Flags & Partial<{ url: string; context: string }>,
  { signal, reader, attachMs, readerSetupMs, job = commandJob, input = process.stdin, out = process.stdout, err = process.stderr }: {
    signal?: AbortSignal;
    reader?: ReceiptReader;
    attachMs?: number;
    readerSetupMs?: number;
    job?: typeof commandJob;
    input?: NodeJS.ReadStream;
    out?: NodeJS.WriteStream;
    err?: NodeJS.WriteStream;
  } = {},
): Promise<number> {
  let cwd = flags.cwd ?? '/mnt/shared';
  const json = (value: unknown) => out.write(JSON.stringify(value, null, flags.pretty ? 2 : 0) + '\n');
  const print = (result: RunResult): number => {
    if (flags.json) json(result);
    else { output(out, result.stdout); output(err, result.stderr); }
    // A result was checked to have an exit code.
    return result.exitCode as number;
  };
  if (flags.timings && attachMs !== undefined) err.write('Writer attached in ' + attachMs + ' ms' +
      (readerSetupMs !== undefined ? ' · reader ready in another ' + readerSetupMs + ' ms' : '') + '\n');
  if (cmd === 'exec' && !flags.tty) {
    let stdin: Buffer | null = null;
    if (flags.stdin) {
      const chunks: Buffer[] = [];
      for await (const chunk of input) { signal?.throwIfAborted(); chunks.push(Buffer.from(chunk)); }
      stdin = Buffer.concat(chunks);
    }
    // Any page's OS, not a Desktop's alone
    const name = (await osTopicOf(session))?.slice(3) ?? 'desktop';
    // A command that uses the network is a job of its own, fetched for from here; others run as they always do
    const online = flags.wait || flags.timings || flags.operation !== undefined ? null : await runWithNetwork(session, {
      name, cwd, signal, network: networkFlag(flags.network),
      ...(args.length ? { argv: args } : { cmd: flags.command }),
      ...(stdin ? { stdin: stdin.toString('utf8') } : {}),
      ask: input.isTTY && err.isTTY && !flags.json ? askInTerminal(input, err) : null,
      tendril: request => tendrilHere(session).service(request, flags.command),
      ...(flags.json ? {} : { onOutput: (text: string) => { output(out, text); } }),
    });
    if (online) {
      if (flags.json) json({ pid: online.pid, exitCode: online.exitCode, stdout: online.output, stderr: '', network: online.network, ...(online.refused.length ? { refused: online.refused } : {}) });
      if (online.refused.length) err.write('Not allowed: ' + online.refused.map(clean).join(', ') + '. Use --network any, or name the sites.\n');
      return online.exitCode;
    }
    const operationId = flags.operation ?? 'exec.' + crypto.randomUUID();
    const tracking = flags.wait || flags.json || flags.timings ? {
      signal,
      reader,
      attachMs,
      readerSetupMs,
      wait: flags.wait,
      progress: flags.timings ? (detail: string, ms: number) => err.write(operationId + ' · ' + ms + ' ms · ' + detail + '\n') : null,
    } : undefined;
    return print(await runLine(session, {
      name,
      cwd,
      stdin,
      operationId,
      ...(args.length ? { argv: args } : { cmd: flags.command }),
    }, undefined, tracking));
  }
  if (cmd === 'cp') {
    const copied = await copyFile(session, args, flags);
    if (flags.json) json(copied);
    else err.write('Copied ' + copied.bytes + ' bytes · SHA-256 ' + copied.sha256 + '\n');
    return 0;
  }
  if (cmd === 'inspect' && flags.operation) {
    const op = await session.operations.get(flags.operation);
    if (!op) throw Error('Unknown operation on this device. Check the context and original ID.');
    const info = await op.inspect();
    const delivery: ReturnType<typeof receiptState> & { observed?: boolean } = receiptState(info);
    if (reader) {
      const expected = await session.query(topic, { query: 'result', operationId: info.operationId }) as Receipt | null;
      if (!expected || expected.factId !== info.opId || expected.operationId !== info.operationId) throw Error('The original OS receipt is unavailable. Do not resend the command.');
      await observeReceipt(reader, expected, signal);
      delivery.observed = true;
    }
    json({ operationId: flags.operation, ...delivery });
    return 0;
  }
  if (cmd === 'logs' || cmd === 'inspect' && args.length) {
    const target = args[0];
    if (!target) throw Error('Expected ROOT/PID. Run tendril ps --all.');
    const address = processAddress(target);
    const leaveInterest = await session.interests?.join?.(address.topic);
    const wake = flags.follow ? topicWake(session, address.topic, signal) : undefined;
    try {
      let seen: FollowedOutput | null = null;
      for (;;) {
        signal?.throwIfAborted();
        const p = await session.query(address.topic, { query: 'get', arguments: { pid: address.pid } }) as Process | null;
        if (!p) throw Error('Unknown job. Run tendril ps --all for process IDs.');
        const { pid, status, step, exitCode, waitReason, fuelUsed, tty, parentPid } = p, maxFuel = p.halt?.maxFuel;
        if (cmd === 'inspect') { json({ pid, status, step, exitCode, waitReason, fuelUsed, maxFuel, tty, parentPid }); return 0; }
        const shown = seen?.text.length ?? 0;
        seen = followOutput(seen, p);
        const { text, added, restart: reset, missing, dropped } = seen;
        if (added || reset) {
          // `missing`: the page did not keep what came before this.
          if (flags.json) json({ pid, step, reset, ...(missing ? { missing } : {}), stdout: added });
          else output(out, reset ? text : text.slice(shown - dropped));
        }
        if (!wake || ['exited', 'killed'].includes(status)) return 0;
        await wake.wait(500);
      }
    } finally { wake?.close(); leaveInterest?.(); }
  }
  if (cmd === 'inspect') {
    const [terminals, tree] = await processList(session);
    json({
      applicationId: session.applicationId,
      context: flags.context,
      project: flags.project,
      page: flags.page,
      guest: flags.url !== undefined,
      terminals: terminals.length,
      liveJobs: tree.filter(p => !['exited', 'killed'].includes(p.status)).length,
    });
    return 0;
  }
  if (cmd === 'ps') {
    const [terminals, tree] = await processList(session);
    const processes = tree.filter(p => flags.all || !['exited', 'killed'].includes(p.status))
      .map(({ pid, status, step, exitCode, waitReason }) => ({ pid, status, step, exitCode, waitReason }));
    const rows = terminals.map(({ id, title, pid }) => ({ id, title, pid: processes.find(p => p.pid === pid)?.pid ?? null }));
    if (flags.json) json({ terminals: rows, processes });
    else {
      out.write('WINDOW\tJOB\tTITLE\n');
      for (const w of rows) out.write([w.id, w.pid ?? '-', w.title].map(clean).join('\t') + '\n');
      out.write('PID\tSTATUS\tWAIT\n');
      for (const p of processes) out.write([p.pid, p.status, p.waitReason ?? '-'].map(clean).join('\t') + '\n');
    }
    return 0;
  }
  if (flags.close !== undefined) {
    const win = (await windows(session)).find(w => w.id === flags.close);
    if (!win) throw Error('Unknown terminal. Run tendril ps to list windows.');
    if (win.pid) {
      const current = await session.query(win.procTopic ?? processTreeTopic(win.pid), { query: 'get', arguments: { pid: win.pid } }) as Process | null;
      if (current && !['exited', 'killed'].includes(current.status)) throw Error('Job still running. Rejoin it with shell --attach ' + clean(win.id));
    }
    await change(session, 'closeWindow', { id: win.id, order: win.order });
    return 0;
  }
  const tty = Boolean(input.isTTY && out.isTTY);
  if (flags.tty && !tty) throw Error('Interactive mode needs a terminal. For a pipeline use exec --stdin.');
  const jobs = tty ? await session.query(topic, { query: 'jobs' }) as string[] : [];
  if (flags.tty && !jobs.includes((args[0] ?? '').replace(/^\/pkg\//u, ''))) throw Error('Not a foreground job. Use exec without -it, or tendril shell.');
  const editing = tty && !flags.tty ? await shellEditor(session, flags, () => cwd, jobs) : null;
  const id = flags.attach ?? 'cli-' + crypto.randomUUID().slice(0, 12);
  if (flags.attach === undefined) await change(session, 'openWindow', { id, title: 'Terminal · CLI', kind: 'terminal' });
  const win = (await windows(session)).find(w => w.id === id);
  if (!win) throw Error('Unknown terminal ' + clean(id) + '. Run tendril ps to list windows.');
  const stream = 'sh:' + win.order + ':' + id + ':';
  let keep = flags.keep || flags.attach !== undefined, status = 0;
  if (tty) err.write('Shared terminal ' + clean(id) + ' · input is visible to the room · exit to leave\n');
  let rl: (ReadlineInterface & { closed?: boolean }) | undefined;
  let pending: Promise<void> | null | undefined;
  let failure: Error | undefined;
  let editingLine = false, cancelledQueue = false;
  const target = flags.context ? ' --context ' + flags.context : flags.project ? ' --project ' + flags.project :
    (flags.workspace ? ' --workspace ' + JSON.stringify(flags.workspace) : '') + (flags.page ? ' --page ' + flags.page : '');
  const resume = (windowId: string) => 'tendril shell' + target + ' --attach ' + windowId;
  const inspect = (operationId: string) => 'tendril inspect' + target + ' --operation ' + operationId;
  const recovery = tty && !flags.tty && !flags.url && flags.history !== 'off' ? recoveryStore(session) : null;
  if (recovery) {
    try {
      for (const row of await recovery.list())
        err.write(clean('Unconfirmed foreground operation for ' + row.id + ' · ' + inspect(row.operationId) + ' · ' + row.file) + '\n');
    } catch (e: unknown) { err.write('Could not read foreground recovery records. ' + clean(e instanceof Error ? e.message : String(e)) + '\n'); }
  }
  function prompt(prefix = ''): void {
    if (!tty || !rl || rl.closed) return;
    editingLine = true;
    rl.setPrompt((pending ? '[pending] ' : prefix) + clean(flags.context || flags.project || flags.page || 'shared') + ':' + clean(cwd) + '$ ');
    rl.prompt(Boolean(prefix));
  }
  async function fence(): Promise<void> {
    await pending;
    if (failure) throw failure;
    signal?.throwIfAborted();
  }
  function watch({ operationId, done, record }: { operationId: string; done: Promise<unknown>; record: { file: string; remove(): void } }): void {
    err.write('Pending ' + clean(operationId) + ' · type ahead while the workspace confirms.\n');
    const interrupt: PromiseWithResolvers<never> = Promise.withResolvers();
    const abort = () => interrupt.reject(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    pending = Promise.race([done, interrupt.promise]).then(() => {
      status = 0;
      pending = null;
      keep = flags.keep || flags.attach !== undefined;
      let message = 'Exit confirmed locally · publication unconfirmed';
      try { record.remove(); } catch { message += ' · recovery file remains at ' + record.file; }
      // Let readline redraw wrapped input and preserve its editing cursor.
      if (editingLine && !rl?.closed) prompt('[' + clean(message) + '] ');
      else err.write(clean(message) + '\n');
    }, (error: unknown) => {
      keep = true;
      const reason = error instanceof Error ? error.message : undefined;
      failure = Object.assign(Error(clean('Foreground exit unconfirmed. ' + (reason ?? 'Interrupted.') + ' No queued commands ran. Check ' +
        inspect(operationId) + ' before rejoining with ' + resume(id) + '. Recovery file ' + record.file), { cause: error }), { operation: { operationId } });
      if (editingLine && !rl?.closed) out.write('\n');
      rl?.close();
    }).finally(() => signal?.removeEventListener('abort', abort));
  }
  const foreground = async (argv: string[] | null, allowHistory = true): Promise<boolean> => {
    keep = true;
    const opening = setTimeout(() => err.write('Opening ' + clean(argv?.[0] ?? win.pid) + ' in ' + clean(id) + '… Ctrl+] detaches after startup.\n'), 350);
    let handoff: Parameters<typeof watch>[0] | undefined;
    const onPending = recovery && allowHistory && !flags.wait ? (request: PendingExit) => {
      try {
        const record = recovery.record(request);
        handoff = { operationId: request.operationId, done: request.done, record };
        request.done.catch(() => {});
        return true;
      } catch {
        return false;
      }
    } : undefined;
    const result = await job({ session, win, argv, cwd, input, out, signal, onPending, onReady: () => clearTimeout(opening) })
      .finally(() => clearTimeout(opening));
    if (result.detached) { err.write('Detached. Resume with ' + clean(resume(id)) + '\n'); return false; }
    if (result.pending) {
      watch(handoff as Parameters<typeof watch>[0]);
      return true;
    }
    status = result.exitCode as number;
    keep = flags.keep || flags.attach !== undefined;
    return true;
  };
  if (flags.attach !== undefined) {
    const rows = await session.query('os/journals', { stream }) as { command: { cmd: string }; result: { stdout: string; stderr: string; cwd?: string } }[];
    for (const row of rows) {
      if (tty) output(out, '$ ' + row.command.cmd + '\n' + row.result.stdout + row.result.stderr);
      cwd = row.result.cwd ?? cwd;
    }
    if (win.pid && !await foreground(null)) return 0;
  }
  const editor = () => createInterface({ ...editing?.options(), input, output: tty ? out : undefined, terminal: tty, crlfDelay: Infinity, signal });
  try {
    if (flags.tty) { await foreground(args); return status; }
    let finished = false;
    while (!finished && !signal?.aborted) {
      rl = editor();
      if (failure) throw failure;
      // Enter and Ctrl-C may arrive together before the iterator resumes.
      rl.on('line', () => { editingLine = false; });
      rl.on('SIGINT', () => {
        if (pending && !editingLine) {
          cancelledQueue = true;
          err.write('Queued commands cancelled. Waiting for the foreground operation before leaving.\n');
          rl?.close();
          return;
        }
        rl?.write(null, { ctrl: true, name: 'u' }); out.write('^C\n'); prompt();
      });
      prompt();
      finished = true;
      for await (const line of rl) {
        await fence();
        if (cancelledQueue || line.trim() === 'exit') return 0;
        try { await editing?.record(line); }
        catch (error: unknown) { err.write('Could not save local history. ' + clean(error instanceof Error ? error.message : String(error)) + '\n'); }
        const argv = tty && foregroundArgv(line);
        if (argv && argv[0] && jobs.includes(argv[0].replace(/^\/pkg\//u, ''))) {
          rl.close();
          if (!await foreground(argv, !/^\s/u.test(line))) return 0;
          finished = false;
          break;
        }
        if (line.trim()) {
          const report = (result: RunResult) => {
            cwd = result.cwd ?? cwd;
            status = print(result);
          };
          const tracking = flags.timings || flags.wait ? {
            reader,
            signal,
            wait: flags.wait,
            onResult: report,
            progress: (detail: string, ms: number) => err.write(ms + ' ms · ' + detail + '\n'),
          } : undefined;
          const result = await runLine(session, { cmd: line, cwd }, stream, tracking);
          if (!tracking) report(result);
        }
        prompt();
      }
    }
    await fence();
    return status;
  } finally {
    rl?.close();
    if (!keep && !signal?.aborted) await change(session, 'closeWindow', { id, order: win.order });
  }
}
