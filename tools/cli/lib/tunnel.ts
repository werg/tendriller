// General-purpose E2EE local webapp tunnel CLI (`tendril tunnel start|list` and `tendril hub tunnel`).
// Works on ANY Tendril page (home-lab dashboards, ComfyUI/Jupyter, personal tools, OR coding-agent
// `npm run dev` servers inside a Project Hub).
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { hostname as osHostname } from 'node:os';
import { assertLoopbackTarget, normalizeTunnelId, sanitizeTunnelPath, serveLocalTunnel, watchTunnels } from '@tendriller/core/tunnel';
import { attachPage } from './agent.ts';
import type { Flags } from './args.ts';
import { acquireLease, ensureAgentRunning, releaseLease, touchLease } from './session-leases.ts';
import { maybePrintTerminalQr } from './terminal-qr.ts';
import type { Workspace } from './workspace.ts';

const fail = (code: string, message: string, exit = 64) => Object.assign(Error(message), { code, exit });

/** A page's owner session serves the tunnel's signals. */
const tunnelSession = (session: unknown) => session as Parameters<typeof serveLocalTunnel>[0];

function spawnManagedCommand(cmd: string, { cwd, signal }: { cwd?: string; signal?: AbortSignal } = {}) {
  const useGroup = process.platform !== 'win32';
  const child = spawn(cmd, {
    cwd: cwd || process.cwd(),
    shell: true,
    detached: useGroup,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const killTree = (sig: NodeJS.Signals) => {
    if (useGroup && child.pid) {
      try { process.kill(-child.pid, sig); return; } catch {}
    }
    try { child.kill(sig); } catch {}
  };
  const stopChild = () => {
    killTree('SIGTERM');
    const hard = setTimeout(() => killTree('SIGKILL'), 3000);
    hard.unref?.();
  };
  signal?.addEventListener('abort', stopChild, { once: true });
  child.stdout.resume();
  return { child, stop: stopChild };
}

async function attachTunnelPage(workspace: Workspace, slug: string, signal?: AbortSignal) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    signal?.throwIfAborted();
    try { return await attachPage(workspace, slug, { signal }); }
    catch (error) {
      if ((error as { code?: string }).code !== 'OWNER_UNREACHABLE' || Date.now() >= deadline) throw error;
      await pause(250, undefined, { signal });
    }
  }
}

export interface StartLocalTunnelOptions {
  tunnelId?: string;
  port?: number;
  host?: string;
  title?: string;
  basePath?: string;
  allowReaders?: boolean;
  cmd?: string | null;
  cwd?: string;
  handle?: string | null;
  sessionId?: string | null;
  machineId?: string | null;
  noAutoAgent?: boolean;
  qr?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: Record<string, unknown>) => void;
}

/**
 * Start a live E2EE local tunnel attached to ANY Tendril page (`slug`).
 * Optionally spawns a local dev server (`cmd`) and tears it down cleanly on abort.
 */
export async function startLocalTunnelForPage(
  workspace: Workspace,
  slug: string,
  {
    tunnelId = 'dev',
    port,
    host = '127.0.0.1',
    title,
    basePath = '/',
    allowReaders = false,
    cmd = null,
    cwd = process.cwd(),
    handle = null,
    sessionId = null,
    machineId = null,
    noAutoAgent = false,
    qr = false,
    signal,
    onEvent,
  }: StartLocalTunnelOptions = {},
) {
  const id = normalizeTunnelId(tunnelId);
  const target = assertLoopbackTarget({ host, port });
  const cleanPath = sanitizeTunnelPath(basePath);
  const page = await workspace.page(slug);
  const leaseId = `tunnel:${randomUUID()}`;
  await acquireLease(workspace, { sessionId: leaseId, slug, pid: process.pid });
  let renewal: Promise<unknown> = Promise.resolve();
  const heartbeat = setInterval(() => {
    renewal = renewal.then(() => touchLease(workspace, leaseId))
      .catch((error: Error) => onEvent?.({ tunnel: 'lease_error', tunnelId: id, error: error.message }));
  }, 15_000);
  heartbeat.unref();
  let owned: Awaited<ReturnType<typeof attachPage>> | undefined;
  let managed: ReturnType<typeof spawnManagedCommand> | null | undefined;
  let served: ReturnType<typeof serveLocalTunnel> | undefined;
  try {
    if (!noAutoAgent) await ensureAgentRunning(workspace, { signal });
    owned = await attachTunnelPage(workspace, slug, signal);
    managed = cmd ? spawnManagedCommand(cmd, { cwd, signal }) : null;
    managed?.child.stderr.on('data', (chunk: Buffer) => {
      onEvent?.({ tunnel: 'cmd_stderr', tunnelId: id, text: chunk.toString('utf8').trim().slice(0, 500) });
    });
    managed?.child.on('error', error => onEvent?.({ tunnel: 'cmd_error', tunnelId: id, error: error.message }));
    managed?.child.on('exit', (code, sig) => {
      onEvent?.({ tunnel: 'cmd_exit', tunnelId: id, code, signal: sig });
    });
    served = serveLocalTunnel(tunnelSession(owned.session), {
      tunnelId: id,
      port: target.port,
      host: target.host,
      title: title || `${id} (:${target.port})`,
      basePath: cleanPath,
      allowReaders: Boolean(allowReaders),
      ...(owned.rtc ? { peers: owned.rtc } : {}),
      handle,
      sessionId,
      machineId,
      hostname: osHostname(),
      signal,
      onRequest: info => onEvent?.({ tunnel: 'request', tunnelId: id, ...info }),
    });
    onEvent?.({
      tunnel: 'started',
      page: slug,
      pageUrl: page.page_url ?? null,
      tunnelId: id,
      title: title || `${id} (:${target.port})`,
      target: target.httpOrigin,
      basePath: cleanPath,
      allowReaders: Boolean(allowReaders),
      ...(managed?.child?.pid ? { cmdPid: managed.child.pid } : {}),
    });
    maybePrintTerminalQr(page.open_url ?? page.page_url, {
      explicit: Boolean(qr),
      label: `Tunnel ${id} (${target.httpOrigin})`,
      workspaceDir: workspace.root,
    });
    await served.done;
    return { tunnel: 'stopped', page: slug, tunnelId: id };
  } finally {
    try { await served?.close?.(); } catch {}
    try { managed?.stop?.(); } catch {}
    try { await owned?.detach(); } catch {}
    clearInterval(heartbeat);
    await renewal;
    await releaseLease(workspace, leaseId);
  }
}

/** List currently online tunnels announced via ephemeral signals on a Tendril page. */
export async function listTunnelsForPage(
  workspace: Workspace,
  slug: string,
  { waitMs = 3000, noAutoAgent = false, signal }: { waitMs?: number; noAutoAgent?: boolean; signal?: AbortSignal } = {},
) {
  if (!noAutoAgent) await ensureAgentRunning(workspace, { signal });
  const owned = await attachTunnelPage(workspace, slug, signal);
  try {
    const watcher = watchTunnels(tunnelSession(owned.session), { signal });
    try {
      await pause(waitMs, undefined, { signal });
      return { page: slug, tunnels: watcher.list() };
    } finally {
      watcher.close();
    }
  } finally {
    await owned.detach();
  }
}

/** Top-level `tendril tunnel start|list` CLI command handler. */
export async function tunnelCommand(
  workspace: Workspace,
  args: string[],
  flags: Flags,
  { signal, emit }: { signal?: AbortSignal; emit?: (event: unknown) => Promise<unknown> | void } = {},
) {
  const [sub, slugArg] = args;
  const slug = slugArg ?? flags.page;
  if (sub === 'list') {
    if (!slug) throw fail('page_required', 'Use: tendril tunnel list <slug>');
    return listTunnelsForPage(workspace, slug, { noAutoAgent: Boolean(flags['no-auto-agent']), signal });
  }
  if (sub === 'start') {
    if (!slug) throw fail('page_required', 'Use: tendril tunnel start <slug> --port <port> [--name dev] [--title T] [--cmd "npm run dev"]');
    if (flags.port === undefined) throw fail('port_required', 'Supply --port <1..65535> for the local loopback server to tunnel.');
    return startLocalTunnelForPage(workspace, slug, {
      tunnelId: flags.name ?? 'dev',
      port: Number(flags.port),
      host: flags.host ?? '127.0.0.1',
      title: flags.title,
      basePath: flags.path ?? '/',
      allowReaders: Boolean(flags['allow-readers']),
      cmd: flags.cmd ?? null,
      handle: flags.handle ?? null,
      noAutoAgent: Boolean(flags['no-auto-agent']),
      qr: Boolean(flags.qr),
      signal,
      onEvent: ev => { void (emit?.(ev) as Promise<unknown> | undefined)?.catch?.(() => {}); },
    });
  }
  throw fail('tunnel_action_unknown', 'Use: tendril tunnel start <slug> --port <port> [--name ID] [--title T] [--host 127.0.0.1] [--path /] [--cmd CMD] [--allow-readers] | list <slug>');
}
