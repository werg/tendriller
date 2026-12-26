import { mkdir, readFile, writeFile, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import type { Flags } from './args.ts';

/** A saved Desktop: a page's URL, a local project, or a workspace's page. */
export interface DesktopTarget {
  url?: string;
  project?: string;
  workspace?: string;
  page?: string;
}

/** `contexts.json`. */
export interface Contexts {
  current?: string | null;
  targets: Record<string, DesktopTarget>;
}

export function desktopHome(): string {
  return resolve(process.env.TENDRIL_DESKTOP_HOME || join(homedir(), '.local', 'share', 'tendriller', 'desktop'));
}

function nameOf(name: string | undefined): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u.test(name ?? '')) throw Error('Expected a Desktop name using letters, numbers, - or _.');
  return name as string;
}

/** A JSON file, or undefined without one. */
async function read(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return undefined;
}

async function save(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + crypto.randomUUID();
  await writeFile(tmp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(tmp, path);
}

const contextFile = () => join(desktopHome(), 'contexts.json');
const projectDir = (name: string | undefined) => join(desktopHome(), 'projects', nameOf(name));

export function desktopUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw Error('Use an HTTPS Desktop page without credentials, query or fragment.');
  }
  return url.href;
}

export async function contextCommand([action = 'list', name]: string[], flags: Flags) {
  const file = contextFile();
  const config = ((await read(file)) as Contexts | undefined) ?? { current: null, targets: {} };
  const targets = new Map(Object.entries(config.targets));
  if (action === 'list') {
    return {
      current: config.current,
      contexts: Array.from(targets, ([entryName, t]) => ({
        name: entryName,
        ...(t.url ? { origin: new URL(t.url).origin } : t),
      })),
    };
  }
  if (action !== 'clear') nameOf(name);
  if (action === 'add') {
    const validName = nameOf(name);
    if (targets.has(validName) && !flags.force) throw Error('Context already exists. Pass --force to replace it.');
    if ([flags.url, flags.workspace, flags.project].filter(Boolean).length !== 1 || (flags.page && !flags.workspace)) {
      throw Error('Supply --url, --project or --workspace with optional --page.');
    }
    targets.set(
      validName,
      flags.url
        ? { url: desktopUrl(flags.url) }
        : flags.project
          ? { project: nameOf(flags.project) }
          : { workspace: resolve(flags.workspace as string), page: flags.page },
    );
    if (flags.use) config.current = validName;
  } else if (action === 'clear') {
    config.current = null;
  } else if (!name || !targets.has(name)) {
    throw Error('Unknown Desktop context. Run tendril context list.');
  } else if (action === 'use') {
    config.current = name;
  } else if (action === 'remove') {
    if (config.current === name) throw Error('Clear or switch the active context before removing it.');
    targets.delete(name);
  } else {
    throw Error('Use context add, list, use, clear or remove.');
  }
  await save(file, { ...config, targets: Object.fromEntries(targets) });
  return { current: config.current, action, name };
}

export async function listDesktopContexts() {
  const config = ((await read(contextFile())) as Contexts | undefined) ?? { current: null, targets: {} };
  return {
    current: config.current ?? null,
    targets: Object.entries(config.targets ?? {}).map(([name, target]) => ({ name, ...target })),
  };
}

/** Resolve either a direct HTTPS room URL or a saved URL-backed Desktop context name, or null. */
export async function resolvePublicUrlTarget(ref: unknown) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (/^https:\/\//iu.test(trimmed)) {
    const url = desktopUrl(trimmed);
    return { key: url, name: new URL(url).hostname.split('.')[0] || url, url };
  }
  const config = (await read(contextFile())) as Partial<Contexts> | undefined;
  const targetUrl = config?.targets && Object.hasOwn(config.targets, trimmed) ? config.targets[trimmed]?.url : undefined;
  if (typeof targetUrl === 'string') {
    const url = desktopUrl(targetUrl);
    return { key: trimmed, name: trimmed, url };
  }
  return null;
}

export async function desktopTarget(flags: Flags): Promise<void> {
  const explicit = flags.url || flags.page || flags.workspace || flags.project;
  if (flags.context && explicit) throw Error('Choose a context or an explicit Desktop target.');
  if (flags.project && (flags.url || flags.page || flags.workspace)) throw Error('Use --project by itself.');
  if (!explicit) {
    const config = (await read(contextFile())) as Contexts | undefined;
    const name = flags.context ?? process.env.TENDRIL_CONTEXT ?? (process.env.TENDRIL_WORKSPACE ? null : config?.current);
    if (name != null) {
      const validName = nameOf(name);
      if (!config || !Object.hasOwn(config.targets, validName)) throw Error('Unknown Desktop context. Run tendril context list.');
      Object.assign(flags, config.targets[validName], { context: validName });
    }
  }
  if (flags.project) Object.assign(flags, { workspace: join(projectDir(flags.project), 'application'), page: 'desktop' });
}

export async function stopRequested(directory: string, pid: number): Promise<boolean> {
  return (await read(join(directory, 'stop'))) === pid;
}

function alive(value: unknown): boolean {
  const pid = value as number;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

// Stop requests go to a project-private file. Never signal an arbitrary PID
// from stale metadata, or stop a standing agent attached to another workspace.
export async function lifecycle(
  cmd: string,
  name: string | undefined,
  flags: Flags,
  signal?: AbortSignal,
) {
  const dir = projectDir(name);
  const path = (file: string) => join(dir, file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path('command.lock');
  try { await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw Error('Another lifecycle command holds ' + lock + '. Check the owner before removing a stale lock.');
  }
  try {
    let pid = await read(path('pid'));
    if (cmd === 'down') {
      if (alive(pid)) {
        await save(path('stop'), pid);
        while (alive(pid)) await sleep(200, undefined, { signal });
      }
      return { project: name, running: false, directory: dir };
    }
    const saved = (await read(path('desktop.json'))) as { port?: number } | undefined;
    const port = Number(flags.port ?? saved?.port ?? 8798);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || (saved && port !== saved.port)) {
      throw Error('Invalid port or different port from the saved Desktop.');
    }
    const reused = alive(pid);
    if (!reused) {
      const host = fileURLToPath(new URL('../../../scripts/bench/desktop-host.ts', import.meta.url));
      if (!existsSync(host)) throw Error('Starting a local host requires the Tendriller development checkout with built Desktop assets.');
      await rm(path('stop'), { force: true });
      await rm(path('ready.json'), { force: true });
      if (!flags.json) console.error((saved ? 'Restoring ' : 'Provisioning ') + name + ' · ' + path('host.log'));
      const log = await open(path('host.log'), 'a', 0o600);
      try {
        const env = { ...process.env };
        delete env.TENDRIL_WORKSPACE;
        delete env.TENDRIL_CONTEXT;
        const child = spawn(process.execPath, [host, '--state-dir', dir, '--port', String(port), '--local-terminal'], {
          detached: true,
          env,
          stdio: ['ignore', log.fd, log.fd],
          cwd: resolve(dirname(host), '../..'),
        });
        await once(child, 'spawn');
        pid = child.pid;
        child.unref();
        await save(path('pid'), pid);
      } finally { await log.close(); }
    }
    while (alive(pid)) {
      const ready = (await read(path('ready.json'))) as { pid?: number; port?: number } | undefined;
      if (ready && ready.pid === pid) {
        const held = ready.port;
        if (held !== port) throw Error('Desktop is already running on port ' + held);
        return { project: name, running: true, reused, ...ready };
      }
      await sleep(250, undefined, { signal });
    }
    throw Error('Local Desktop stopped during startup. Check ' + path('host.log'));
  } finally { await rm(lock, { force: true }); }
}

// A benchmark writes real commands and files. Only target an explicitly
// named managed local project, never a URL or the user's default context.
export async function desktopBench(name: string | undefined, flags: Flags, signal?: AbortSignal): Promise<void> {
  const dir = projectDir(name);
  if (flags.workspace) throw Error('Use bench NAME with a managed local project.');
  const ready = (await read(join(dir, 'ready.json'))) as { pid?: number } | undefined;
  if (!ready || !alive(ready.pid) || ready.pid !== (await read(join(dir, 'pid')))) {
    throw Error('Start the test project first with tendril up ' + name);
  }
  const script = fileURLToPath(new URL('../../../scripts/bench/desktop-native.ts', import.meta.url));
  if (!existsSync(script)) throw Error('The benchmark requires the Tendriller development checkout.');
  const peers = Number(flags.peers ?? 16);
  const args = [
    '--import', join(dir, 'local-network.mjs'), script,
    '--workspace', join(dir, 'application'),
    '--transport', flags.transport ?? 'p2p',
    '--scenario', flags.scenario ?? 'all',
    '--peers', String(peers),
    '--workers', flags.workers ?? String(Math.min(4, peers)),
    '--runs', flags.runs ?? '1',
  ];
  if (flags.out) args.push('--out', resolve(flags.out));
  if (flags.budget) args.push('--budget', resolve(flags.budget));
  const child = spawn(process.execPath, args, { stdio: ['ignore', flags.json ? 'inherit' : 'ignore', 'inherit'], signal });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error('Desktop benchmark failed. Check the last sample and project host.log.');
}
