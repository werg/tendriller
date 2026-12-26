import { addAbortListener } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WireContracts } from '@tendriller/core/contract';
import type { Workspace } from '@tendriller/tools/workspace';
import { digest, eligibleOwnerChat, readCheckpoint, saveCheckpoint } from './owner-chat-receipts.ts';

const issue = (code: string, message = code): Error & { code: string } =>
  Object.assign(Error(message), { code });
const phase = (value: string): void => {
  console.error('inbox-phase', new Date().toISOString(), value);
};

/** A slug and ID must not create parallel receipt sets for the same retained page. */
export async function resolveInbox(
  workspace: Pick<Workspace, 'page'>,
  pageRef: string,
  root: string,
): Promise<{ page: string; checkpoint: string }> {
  const page = await workspace.page(pageRef);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(page.id)) throw issue('INBOX_IDENTITY_UNAVAILABLE');
  return { page: page.id, checkpoint: join(root, page.id) };
}

/** One sync of the page log with its host; a failed or interrupted sync never lets a stale projection be read. */
async function catchUp(session: { caughtUp(): unknown }, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const subscription = addAbortListener(signal, () => stopped.reject(signal.reason));
  try {
    await Promise.race([
      Promise.resolve().then(() => session.caughtUp()).catch(() => { throw issue('INBOX_HOST_NOT_SYNCED'); }),
      stopped.promise,
    ]);
    signal.throwIfAborted();
  } finally {
    subscription[Symbol.dispose]();
  }
}

export interface ReadOwnerInboxOptions {
  workspace: Pick<Workspace, 'pageContext' | 'pageModule'>;
  page: string;
  mode?: string;
  checkpoint: string;
  waitMs?: number;
  deadline?: number;
  trace?: (phase: string) => unknown;
  signal?: AbortSignal;
  rescanMs?: number;
}

/** Reconcile only the explicitly selected, locally retained native page. */
export async function readOwnerInbox({
  workspace,
  page,
  mode,
  checkpoint,
  waitMs = 0,
  deadline = Date.now() + waitMs + 22_000,
  trace = () => {},
  signal: outerSignal,
  rescanMs = 5000,
}: ReadOwnerInboxOptions): Promise<{ initialized: true } | { new: string[] }> {
  if (mode === undefined || !['init', 'check', 'wait'].includes(mode)) throw issue('INBOX_ARGUMENT_INVALID');
  const previous = mode === 'init' ? null : readCheckpoint(join(checkpoint, 'checkpoint.json'));
  if (previous && (!/^[a-f0-9]{64}$/.test(previous.identity) || !Array.isArray(previous.seen)))
    throw issue('INBOX_CHECKPOINT_INVALID');
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(issue('INBOX_TIMEOUT')), Math.max(1, deadline - Date.now() - 1500));
  const signal = AbortSignal.any([stop.signal, ...(outerSignal ? [outerSignal] : [])]);
  let owned: { session: { caughtUp(): unknown; query(name: string, input: null): unknown; members(): unknown; changes(options: { signal: AbortSignal }): AsyncIterable<unknown> }; close(): unknown } | undefined;
  try {
    trace('opening');
    const context = await workspace.pageContext(page, { signal });
    // `info()` takes no signal; `request` is aborted with the rest.
    const info = await context.host.request('', { signal }) as Partial<Pick<WireContracts['agentPage'], 'id' | 'owner_account_id'>>;
    const app = context.page.applicationId;
    if (info.id !== context.page.id || !info.owner_account_id || !app) throw issue('INBOX_IDENTITY_UNAVAILABLE');
    const identity = digest([info.owner_account_id, info.id, app]);
    if (previous && previous.identity !== identity) throw issue('INBOX_IDENTITY_CHANGED');
    const module = await workspace.pageModule({ slug: context.page.slug });
    owned = await module.openPage(context);
    const session = owned.session;
    trace('host-catch-up');
    await catchUp(session, signal);
    const seen = new Set(previous?.seen ?? []);
    const sample = async (): Promise<string[]> => {
      signal.throwIfAborted();
      const [inbox, members] = await Promise.all([session.query('agentFeed', null), session.members()]);
      const { receipts } = eligibleOwnerChat(
        info,
        { ...(inbox as { value?: { messages?: unknown } }), applicationId: app },
        members,
      );
      return [...receipts].filter(receipt => !seen.has(receipt));
    };
    const stopAt = Math.min(Date.now() + waitMs, deadline - 12_000);
    let source = mode === 'check' ? 'retry' : 'initial';
    let fresh = await sample();
    if (mode === 'init') {
      saveCheckpoint(checkpoint, { identity, seen: fresh }, true);
      return { initialized: true };
    }
    if (!fresh.length && mode === 'wait' && Date.now() < stopAt) trace('listening');
    while (!fresh.length && mode === 'wait' && Date.now() < stopAt) {
      const probe = AbortSignal.timeout(Math.max(1, Math.min(rescanMs, stopAt - Date.now())));
      const watching = AbortSignal.any([signal, probe]);
      source = 'rescan';
      try {
        for await (const _ of session.changes({ signal: watching })) { source = 'watch'; break; }
        if (!watching.aborted && source !== 'watch') throw issue('INBOX_CHANGE_STREAM_ENDED');
      } catch (error: unknown) {
        signal.throwIfAborted();
        if (!probe.aborted) throw error;
      }
      fresh = await sample();
    }
    if (!fresh.length && mode === 'wait') {
      // An empty window is meaningful only after an authoritative retained read.
      await catchUp(session, signal);
      fresh = await sample();
      source = 'final';
    }
    trace(fresh.length ? source + '-match' : 'empty');
    return { new: fresh };
  } finally {
    try { await owned?.close(); } finally { clearTimeout(timer); }
  }
}

export function acknowledge(checkpoint: string, receipt: string | undefined): void {
  if (!/^[a-f0-9]{64}$/.test(receipt ?? '')) throw issue('INBOX_RECEIPT_INVALID');
  const state = readCheckpoint(join(checkpoint, 'checkpoint.json'));
  saveCheckpoint(checkpoint, { ...state, seen: [...new Set([...state.seen, receipt as string])] });
}

export function parseInboxArgs(args: readonly string[]): { page: string; mode: string; arg: string | undefined; waitMs: number } {
  const values = [...args];
  const page = values.shift();
  if (page === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(page)) throw issue('INBOX_ARGUMENT_INVALID');
  const [mode, arg, ...extra] = values;
  if (mode === undefined || !['init', 'check', 'wait', 'ack'].includes(mode) ||
      extra.length || (mode === 'wait' && (!/^\d{1,3}$/.test(arg ?? '') || Number(arg) < 1 || Number(arg) > 270)))
    throw issue('INBOX_ARGUMENT_INVALID');
  return { page, mode, arg, waitMs: mode === 'wait' ? Number(arg) * 1000 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const abort = new AbortController();
  const interrupt = (): void => abort.abort(issue('INBOX_INTERRUPTED'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const options = parseInboxArgs(process.argv.slice(2));
    const { openWorkspace } = await import('@tendriller/tools/workspace');
    const workspace = await openWorkspace({ root: process.cwd() });
    const target = await resolveInbox(workspace, options.page, join(process.cwd(), '.tendriller', 'owner-chat-inbox'));
    if (options.mode === 'ack') {
      acknowledge(target.checkpoint, options.arg);
      console.log('Checkpoint advanced.');
    } else {
      const limit = Number(process.env.TENDRIL_LISTENER_DEADLINE_EPOCH) * 1000;
      console.log(JSON.stringify(await readOwnerInbox({
        ...options,
        ...target,
        workspace,
        ...(limit > 0 ? { deadline: limit } : {}),
        signal: abort.signal,
        trace: phase,
      })));
    }
  } catch (error: unknown) {
    const code = typeof (error as { code?: unknown } | null | undefined)?.code === 'string'
      ? (error as { code: string }).code
      : '';
    phase(/^INBOX_[A-Z_]{1,60}$/.test(code) ? code : 'INBOX_UNAVAILABLE');
    process.exitCode = ['INBOX_IDENTITY_CHANGED', 'INBOX_OWNER_DEVICE_UNVERIFIED'].includes(code) ? 77 : 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
