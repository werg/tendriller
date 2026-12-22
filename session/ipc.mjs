// Cross-platform Shared Local Access IPC (W2). Exclusivity is Chronolog's SQLite owner fence.
// Supports:
//  1. Linux/macOS Unix domain sockets (auto-hashed short path under $XDG_RUNTIME_DIR/tmpdir if > 100 bytes)
//  2. Windows native named pipes (\\.\pipe\tendriller-<sha256(canonicalPath)>)
//  3. Restricted container loopback TCP fallback (127.0.0.1:0 + 0600 descriptor + 256-bit constant-time bearer token)
import { createServer, createConnection } from 'node:net';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** @typedef {import('node:net').Socket} Socket */
/** @typedef {import('node:net').Server} Server */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/**
 * What `endpoint.json` records: a socket or pipe address, or a loopback port with its token.
 * @typedef {{ readonly version: 1, readonly pid?: number } & (
 *   | { readonly transport: 'unix-socket' | 'windows-named-pipe', readonly address: string, readonly host?: undefined, readonly port?: undefined, readonly token?: undefined }
 *   | { readonly transport: 'loopback-tcp', readonly host: '127.0.0.1', readonly port: number, readonly token: string, readonly address?: undefined }
 * )} LocalIpcDescriptor
 */
/**
 * @typedef {object} LocalIpcListener
 * @property {Server} server
 * @property {Readonly<LocalIpcDescriptor>} descriptor
 * @property {(presented: unknown) => boolean} verifyLoopbackToken
 * @property {() => Promise<void>} close
 */

const fail = (/** @type {string} */ code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const sha256 = (/** @type {string} */ value) => createHash('sha256').update(value).digest('hex');

export function isWindows() {
  return process.platform === 'win32';
}

/** @param {string} root */
export function resolveUnixSocketPath(root) {
  const canonical = resolve(root);
  const direct = join(canonical, 'owner.sock');
  if (Buffer.byteLength(direct) <= 100) return direct;
  const runtimeBase = process.env.XDG_RUNTIME_DIR || tmpdir();
  return join(runtimeBase, `td-${sha256(canonical).slice(0, 24)}.sock`);
}

/** @param {string} root */
export function resolveWindowsPipePath(root) {
  return `\\\\.\\pipe\\tendriller-${sha256(resolve(root)).slice(0, 32)}`;
}

/**
 * @param {string} root
 * @param {string} name
 * @param {unknown} data
 */
export async function writePrivateJsonAtomic(root, name, data) {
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

/**
 * The JSON of one of this user's private files, or null when there is none.
 * @param {string} root
 * @param {string} name
 * @param {number} [maxBytes]
 * @returns {Promise<unknown>}
 */
export async function readPrivateJson(root, name, maxBytes = 131_072) {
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
    if (/** @type {Caught} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {string} path
 * @param {boolean} [create]
 */
export async function ensurePrivateDirectory(path, create = false) {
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
 * @param {string} root
 * @param {(socket: Socket) => void} onConnection
 * @param {{ readonly preferredTransport?: 'auto' | 'loopback-tcp', readonly fence?: { readonly held: boolean } }} [options]
 *   `fence`: the held Chronolog `openExclusiveSqliteFence` owner fence; listening without it throws `OWNER_FENCE_REQUIRED`.
 * @returns {Promise<Readonly<LocalIpcListener>>}
 */
export async function listenLocalIpc(root, onConnection, { preferredTransport = 'auto', fence } = {}) {
  // Only the holder of the exclusive SQLite owner fence may bind (and replace a stale socket).
  if (!fence?.held) throw fail('OWNER_FENCE_REQUIRED', 'Hold the exclusive owner fence (openExclusiveSqliteFence) before listening.');
  const transportOrder = preferredTransport === 'loopback-tcp'
    ? ['loopback-tcp']
    : isWindows()
      ? ['windows-named-pipe', 'loopback-tcp']
      : ['unix-socket', 'loopback-tcp'];

  let lastError;
  for (const kind of transportOrder) {
    let /** @type {Server} */ server, /** @type {string | undefined} */ boundAddress;
    const cleanup = async () => {
      if (server?.listening) await new Promise((/** @type {(value: void) => void} */ done) => server.close(() => done()));
      if (boundAddress) await unlink(boundAddress).catch(() => {});
    };
    if (kind === 'unix-socket') {
      const address = resolveUnixSocketPath(root);
      try {
        const st = await lstat(address).catch(() => null);
        if (st?.isSocket() && fence.held) await unlink(address).catch(() => {});
        server = createServer(onConnection);
        await new Promise((/** @type {(value: void) => void} */ resolvePromise, reject) => {
          server.once('error', reject);
          server.listen(address, () => { server.removeListener('error', reject); resolvePromise(); });
        });
        boundAddress = address;
        await chmod(address, 0o600);
        const descriptor = Object.freeze({ version: 1, transport: 'unix-socket', address, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server,
          descriptor,
          verifyLoopbackToken: () => true,
          async close() {
            await new Promise((/** @type {(value: void) => void} */ done) => server.close(() => done()));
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
        server = createServer(onConnection);
        await new Promise((/** @type {(value: void) => void} */ resolvePromise, reject) => {
          server.once('error', reject);
          server.listen(address, () => { server.removeListener('error', reject); resolvePromise(); });
        });
        const descriptor = Object.freeze({ version: 1, transport: 'windows-named-pipe', address, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server,
          descriptor,
          verifyLoopbackToken: () => true,
          async close() {
            await new Promise((/** @type {(value: void) => void} */ done) => server.close(() => done()));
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
        server = createServer(onConnection);
        await new Promise((/** @type {(value: void) => void} */ resolvePromise, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolvePromise(); });
        });
        const info = server.address();
        const port = typeof info === 'object' && info ? info.port : 0;
        const descriptor = Object.freeze({ version: 1, transport: 'loopback-tcp', host: '127.0.0.1', port, token: loopbackToken, pid: process.pid });
        await writePrivateJsonAtomic(root, 'endpoint.json', descriptor);
        return Object.freeze({
          server,
          descriptor,
          verifyLoopbackToken(presented) {
            if (typeof presented !== 'string' || !/^[a-f0-9]{64}$/u.test(presented)) return false;
            return timingSafeEqual(expectedBuf, Buffer.from(presented, 'hex'));
          },
          async close() {
            await new Promise((/** @type {(value: void) => void} */ done) => server.close(() => done()));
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

/**
 * Connect to the active local IPC endpoint recorded in `endpoint.json`.
 * @param {string} root
 * @returns {Promise<{ readonly socket: Socket, readonly descriptor: LocalIpcDescriptor }>}
 */
export async function connectLocalIpc(root) {
  const canonical = await ensurePrivateDirectory(root, false);
  const descriptor = /** @type {LocalIpcDescriptor | null} */ (await readPrivateJson(canonical, 'endpoint.json'));
  if (!descriptor) throw fail('OWNER_UNREACHABLE', 'No local IPC endpoint is recorded; start the agent program first.');
  const socket = descriptor.transport === 'loopback-tcp'
    ? createConnection({ host: '127.0.0.1', port: descriptor.port })
    : createConnection(descriptor.address);
  return { socket, descriptor };
}
