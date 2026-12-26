// Cross-platform Shared Local Access IPC (W2). Exclusivity is Chronolog's SQLite owner fence.
// Supports:
//  1. Linux/macOS Unix domain sockets (auto-hashed short path under $XDG_RUNTIME_DIR/tmpdir if > 100 bytes)
//  2. Windows native named pipes (\\.\pipe\tendriller-<sha256(canonicalPath)>)
//  3. Restricted container loopback TCP fallback (127.0.0.1:0 + 0600 descriptor + 256-bit constant-time bearer token)
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Caught } from './log-primitives.ts';

export type { Socket, Server };

/** What `endpoint.json` records: a socket or pipe address, or a loopback port with its token. */
export type LocalIpcDescriptor = { readonly version: 1; readonly pid?: number } & (
  | { readonly transport: 'unix-socket' | 'windows-named-pipe'; readonly address: string; readonly host?: undefined; readonly port?: undefined; readonly token?: undefined }
  | { readonly transport: 'loopback-tcp'; readonly host: '127.0.0.1'; readonly port: number; readonly token: string; readonly address?: undefined }
);

export interface LocalIpcListener {
  readonly server: Server;
  readonly descriptor: Readonly<LocalIpcDescriptor>;
  readonly verifyLoopbackToken: (presented: unknown) => boolean;
  readonly close: () => Promise<void>;
}

export interface ListenLocalIpcOptions {
  readonly preferredTransport?: 'auto' | 'loopback-tcp';
  /** The held Chronolog `openExclusiveSqliteFence` owner fence; listening without it throws `OWNER_FENCE_REQUIRED`. */
  readonly fence?: { readonly held: boolean };
}

const fail = (code: string, message: string = code, extra: Record<string, unknown> = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...extra });
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export function isWindows(): boolean {
  return process.platform === 'win32';
}

export function resolveUnixSocketPath(root: string): string {
  const canonical = resolve(root);
  const direct = join(canonical, 'owner.sock');
  if (Buffer.byteLength(direct) <= 100) return direct;
  const runtimeBase = process.env.XDG_RUNTIME_DIR || tmpdir();
  return join(runtimeBase, `td-${sha256(canonical).slice(0, 24)}.sock`);
}

export function resolveWindowsPipePath(root: string): string {
  return `\\\\.\\pipe\\tendriller-${sha256(resolve(root)).slice(0, 32)}`;
}

export async function writePrivateJsonAtomic(root: string, name: string, data: unknown): Promise<void> {
  const temporary = join(root, `.pending-${randomUUID()}.json`);
  const target = join(root, name);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(data));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    if (!isWindows()) {
      const parent = await open(root, 'r');
      try { await parent.sync(); } catch {} finally { await parent.close(); }
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** The JSON of one of this user's private files, or null when there is none. */
export async function readPrivateJson(root: string, name: string, maxBytes: number = 131_072): Promise<unknown> {
  const path = join(root, name);
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw fail('IPC_PRIVATE_PATH_INVALID', `Expected regular file: ${path}`);
    if (!isWindows() && ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== 0o600)) {
      throw fail('IPC_PRIVATE_PATH_INVALID', `Expected private 0600 file owned by current user: ${path}`);
    }
    if (stat.size > maxBytes) throw fail('IPC_METADATA_LIMIT', `Metadata exceeds limit: ${path}`);
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as Caught)?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function ensurePrivateDirectory(path: string, create: boolean = false): Promise<string> {
  const canonical = resolve(path);
  if (create) await mkdir(canonical, { recursive: true, mode: 0o700 });
  const stat = await lstat(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw fail('SUPERVISOR_PRIVATE_PATH_REQUIRED', `Expected directory: ${canonical}`);
  }
  if (!isWindows() && ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== 0o700)) {
    throw fail('SUPERVISOR_PRIVATE_PATH_REQUIRED', `Use an owned directory with mode 700: ${canonical}`);
  }
  return canonical;
}

/**
 * Listen on the best available cross-platform local IPC transport:
 * Unix domain socket (Linux/macOS), Windows named pipe (win32), or loopback TCP with 256-bit token fallback.
 */
export async function listenLocalIpc(
  root: string,
  onConnection: (socket: Socket) => void,
  { preferredTransport = 'auto', fence }: ListenLocalIpcOptions = {},
): Promise<Readonly<LocalIpcListener>> {
  // Only the holder of the exclusive SQLite owner fence may bind (and replace a stale socket).
  if (!fence?.held) throw fail('OWNER_FENCE_REQUIRED', 'Hold the exclusive owner fence (openExclusiveSqliteFence) before listening.');
  const transportOrder = preferredTransport === 'loopback-tcp'
    ? ['loopback-tcp'] as const
    : isWindows()
      ? ['windows-named-pipe', 'loopback-tcp'] as const
      : ['unix-socket', 'loopback-tcp'] as const;

  let lastError: unknown;
  for (const kind of transportOrder) {
    let server: Server | undefined;
    let boundAddress: string | undefined;
    const cleanup = async (): Promise<void> => {
      if (server?.listening) {
        const current = server;
        await new Promise<void>(done => current.close(() => done()));
      }
      if (boundAddress) await unlink(boundAddress).catch(() => {});
    };
    if (kind === 'unix-socket') {
      const address = resolveUnixSocketPath(root);
      try {
        const st = await lstat(address).catch(() => null);
        if (st?.isSocket() && fence.held) await unlink(address).catch(() => {});
        const created = server = createServer(onConnection);
        await new Promise<void>((resolvePromise, reject) => {
          created.once('error', reject);
          created.listen(address, () => { created.removeListener('error', reject); resolvePromise(); });
        });
        boundAddress = address;
        await chmod(address, 0o600);
        const descriptor: Readonly<LocalIpcDescriptor> = Object.freeze({ version: 1, transport: 'unix-socket', address, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server: created,
          descriptor,
          verifyLoopbackToken: () => true,
          async close() {
            await new Promise<void>(done => created.close(() => done()));
            await unlink(address).catch(() => {});
            await unlink(join(root, 'endpoint.json')).catch(() => {});
          },
        });
      } catch (error) {
        await cleanup();
        lastError = error;
      }
    } else if (kind === 'windows-named-pipe') {
      const address = resolveWindowsPipePath(root);
      try {
        const created = server = createServer(onConnection);
        await new Promise<void>((resolvePromise, reject) => {
          created.once('error', reject);
          created.listen(address, () => { created.removeListener('error', reject); resolvePromise(); });
        });
        const descriptor: Readonly<LocalIpcDescriptor> = Object.freeze({ version: 1, transport: 'windows-named-pipe', address, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server: created,
          descriptor,
          verifyLoopbackToken: () => true,
          async close() {
            await new Promise<void>(done => created.close(() => done()));
            await unlink(join(root, 'endpoint.json')).catch(() => {});
          },
        });
      } catch (error) {
        await cleanup();
        lastError = error;
      }
    } else if (kind === 'loopback-tcp') {
      try {
        const loopbackToken = randomBytes(32).toString('hex');
        const expectedBuf = Buffer.from(loopbackToken, 'hex');
        const created = server = createServer(onConnection);
        await new Promise<void>((resolvePromise, reject) => {
          created.once('error', reject);
          created.listen(0, '127.0.0.1', () => { created.removeListener('error', reject); resolvePromise(); });
        });
        const info = created.address();
        const port = typeof info === 'object' && info ? info.port : 0;
        const descriptor: Readonly<LocalIpcDescriptor> = Object.freeze({ version: 1, transport: 'loopback-tcp', host: '127.0.0.1', port, token: loopbackToken, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server: created,
          descriptor,
          verifyLoopbackToken(presented: unknown): boolean {
            if (typeof presented !== 'string' || !/^[a-f0-9]{64}$/u.test(presented)) return false;
            return timingSafeEqual(expectedBuf, Buffer.from(presented, 'hex'));
          },
          async close() {
            await new Promise<void>(done => created.close(() => done()));
            await unlink(join(root, 'endpoint.json')).catch(() => {});
          },
        });
      } catch (error) {
        await cleanup();
        lastError = error;
      }
    }
  }
  throw lastError ?? fail('IPC_LISTEN_FAILED', 'Unable to bind any supported local IPC transport.');
}

/** Connect to the active local IPC endpoint recorded in `endpoint.json`. */
export async function connectLocalIpc(root: string): Promise<{ readonly socket: Socket; readonly descriptor: LocalIpcDescriptor }> {
  const canonical = await ensurePrivateDirectory(root, false);
  const descriptor = (await readPrivateJson(canonical, 'endpoint.json')) as LocalIpcDescriptor | null;
  if (!descriptor) throw fail('OWNER_UNREACHABLE', 'No local IPC endpoint is recorded; start the agent program first.');
  const socket = descriptor.transport === 'loopback-tcp'
    ? createConnection({ host: '127.0.0.1', port: descriptor.port })
    : createConnection(descriptor.address);
  return { socket, descriptor };
}
