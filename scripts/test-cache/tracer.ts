// Records what a test file's processes actually depend on, for the test-result cache.
//
// Loaded with `--import` through NODE_OPTIONS (scripts/test-cache/run.ts sets it), so it runs
// in every test-file process, every worker thread and every Node process they start. It is
// active only where TENDRILLER_TEST_TRACE_DIR is set and the process belongs to a test file: the
// file process itself (the test runner marks it with NODE_TEST_CONTEXT; its argv[1] is the test
// file), or a descendant that inherited TENDRILLER_TEST_TRACE_OWNER.
//
// Each process (or thread) appends JSON lines to its own file in the trace directory as it goes,
// so a process that is killed still leaves what it read. It records:
//   start   owner, pid, thread, the spawn ID its parent gave it
//   f       a file it loaded as a module or read through fs (with size and mtime at that time)
//   d       a directory it listed (digest of the names and kinds it saw)
//   p       a path whose existence or kind it checked (stat, exists, access, realpath)
//   r       a tree it copied or listed recursively
//   g       a glob it expanded
//   x       esbuild inputs (resolution context is added when the trace is read)
//   w       a write inside the repository (outside the temporary directory)
//   s       a child process or worker it started, by spawn ID; the child must leave a trace with
//           that ID, or the test cannot be cached
//   u       a reason the test can never be cached (network beyond loopback, a shell or
//           non-Node child, an esbuild build that failed or watched, a tracer error)
// Nothing here changes what the test sees: every wrapper calls the original with the same
// arguments and returns its result; a failure inside the tracer marks the test uncacheable.
import fs from 'node:fs';
import module from 'node:module';
import childProcess, { type SpawnOptions } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';
import { TRACER_VERSION } from './tracer-version.ts';

const ENV = { dir: 'TENDRILLER_TEST_TRACE_DIR', root: 'TENDRILLER_TEST_TRACE_ROOT', owner: 'TENDRILLER_TEST_TRACE_OWNER', spawn: 'TENDRILLER_TEST_TRACE_SPAWN' } as const;
const ESBUILD = Symbol.for('tendriller.test-cache.esbuild');
const TRACER_URL = import.meta.url;

interface TraceableFunction extends Function {
  __tendrillerTrace?: boolean;
}

interface EsbuildOptions {
  absWorkingDir?: string;
  tsconfig?: string;
  nodePaths?: string[];
  metafile?: boolean;
}

interface EsbuildResult {
  metafile?: { inputs?: Record<string, unknown> };
}

interface EsbuildApi {
  __tendrillerTrace?: boolean;
  build?: (options?: EsbuildOptions) => Promise<EsbuildResult>;
  buildSync?: (options?: EsbuildOptions) => EsbuildResult;
  context?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

interface InternalSpawnOptions extends SpawnOptions {
  envPairs?: string[];
  file: string;
  args: string[];
}

const traceDir = process.env[ENV.dir];
const root = process.env[ENV.root];
const inheritedOwner = process.env[ENV.owner];
const testFile = !inheritedOwner && process.env.NODE_TEST_CONTEXT && workerThreads.isMainThread ? process.argv[1] : undefined;
if (traceDir && root && (inheritedOwner || testFile)) activate(traceDir, root, inheritedOwner, testFile);

function activate(traceDir: string, root: string, inheritedOwner: string | undefined, testFile: string | undefined): void {
  const original = {
    openSync: fs.openSync, writeSync: fs.writeSync, statSync: fs.statSync, readdirSync: fs.readdirSync,
    realpathSync: fs.realpathSync,
  };
  const owner = inheritedOwner ?? relative(root, resolve(testFile ?? '')).split(sep).join('/');
  const spawnId = process.env[ENV.spawn] ?? null;
  // The children of this process get their own spawn IDs.
  delete process.env[ENV.spawn];
  process.env[ENV.owner] = owner;
  const real = (path: string): string => { try { return original.realpathSync(path); } catch { return path; } };
  const ignored = [real(tmpdir()), real(traceDir), '/proc', '/sys', '/dev'];
  const nodePrefix = dirname(dirname(process.execPath));
  ignored.push(join(nodePrefix, 'lib/node_modules/npm'), join(nodePrefix, 'lib/node_modules/corepack'), join(nodePrefix, 'include/node'));
  const under = (path: string, base: string): boolean => path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
  const isIgnored = (path: string): boolean => path === process.execPath || ignored.some(base => under(path, base));
  const insideRoot = (path: string): boolean => under(path, root);

  const fd = original.openSync(join(traceDir, `${process.pid}-${workerThreads.threadId}-${randomUUID()}.jsonl`), 'a');
  const write = (record: Record<string, unknown>): void => { try { original.writeSync(fd, JSON.stringify(record) + '\n'); } catch {} };
  const seen = new Set<string>();
  const once = (key: string, record: Record<string, unknown>): void => { if (seen.has(key)) return; seen.add(key); write(record); };
  write({ t: 'start', v: TRACER_VERSION, owner, pid: process.pid, ppid: process.ppid, thread: workerThreads.threadId, spawn: spawnId, argv: process.argv.slice(1, 3) });
  const uncacheable = (reason: string): void => once('u:' + reason, { t: 'u', reason });
  const guard = (fn: () => void): void => {
    try { fn(); } catch (error) { uncacheable(`tracer error: ${error instanceof Error ? error.message : String(error)}`); }
  };

  const toPath = (value: unknown): string | null => {
    if (typeof value === 'string') return resolve(value);
    if (value instanceof URL) return value.protocol === 'file:' ? fileURLToPath(value) : null;
    if (Buffer.isBuffer(value)) return resolve(value.toString());
    return null; // a file descriptor: its open was recorded
  };
  const statOf = (path: string): { size: number; mtime: number; kind: 'file' | 'dir' | 'other' } | null => {
    try {
      const stat = original.statSync(path);
      return { size: stat.size, mtime: stat.mtimeMs, kind: stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other' };
    } catch { return null; }
  };
  const read = (value: unknown): void => guard(() => {
    const path = toPath(value);
    if (!path || isIgnored(path) || seen.has('f:' + path)) return;
    const stat = statOf(path);
    if (stat?.kind === 'dir') return probe(path);
    once('f:' + path, { t: 'f', p: path, size: stat?.size ?? null, mtime: stat?.mtime ?? null });
  });
  const probe = (value: unknown): void => guard(() => {
    const path = toPath(value);
    if (path && !isIgnored(path)) once('p:' + path, { t: 'p', p: path });
  });
  const tree = (value: unknown): void => guard(() => {
    const path = toPath(value);
    if (path && !isIgnored(path)) once('r:' + path, { t: 'r', p: path });
  });
  const listing = (value: unknown): void => guard(() => {
    const path = toPath(value);
    if (!path || isIgnored(path)) return;
    once('d:' + path, { t: 'd', p: path });
  });
  const wrote = (value: unknown): void => guard(() => {
    const path = toPath(value);
    if (path && insideRoot(path) && !isIgnored(path)) once('w:' + path, { t: 'w', p: path });
  });
  const isWriteFlag = (flags: unknown): boolean => typeof flags === 'number'
    ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0
    : typeof flags === 'string' && /[wa+]/.test(flags);
  const opened = (path: unknown, flags: unknown): void => { if (isWriteFlag(flags)) wrote(path); else read(path); };

  // fs: every reading, listing, probing and writing entry point, sync, callback and promise.
  const wrap = (object: Record<string, unknown>, name: string, before: (...args: unknown[]) => void): void => {
    const fn = object[name] as TraceableFunction | undefined;
    if (typeof fn !== 'function' || fn.__tendrillerTrace) return;
    const wrapped: TraceableFunction = function (this: unknown, ...args: unknown[]) { before(...args); return fn.apply(this, args); };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(fn));
    wrapped.__tendrillerTrace = true;
    object[name] = wrapped;
  };
  const listingWrap = (object: Record<string, unknown>, name: string): void => wrap(object, name, (path, options) => {
    if (options && typeof options === 'object' && 'recursive' in options && options.recursive) tree(path); else listing(path);
  });
  for (const object of [fs as unknown as Record<string, unknown>, fs.promises as unknown as Record<string, unknown>]) {
    for (const name of ['readFile', 'readFileSync']) wrap(object, name, read);
    for (const name of ['open', 'openSync']) wrap(object, name, (path, flags) => opened(path, flags));
    for (const name of ['readdir', 'readdirSync']) listingWrap(object, name);
    for (const name of ['opendir', 'opendirSync']) wrap(object, name, listing);
    for (const name of ['stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync', 'exists', 'existsSync',
      'realpath', 'realpathSync', 'readlink', 'readlinkSync', 'statfs', 'statfsSync']) wrap(object, name, probe);
    for (const name of ['copyFile', 'copyFileSync']) wrap(object, name, (from, to) => { read(from); wrote(to); });
    for (const name of ['cp', 'cpSync']) wrap(object, name, (from, to) => { tree(from); wrote(to); });
    for (const name of ['glob', 'globSync']) wrap(object, name, (pattern, options) => guard(() => {
      const opts = typeof options === 'object' && options ? (options as { cwd?: unknown }) : {};
      if (Object.keys(opts).some(key => key !== 'cwd') || typeof pattern !== 'string') return uncacheable('fs glob with options the cache cannot repeat');
      const cwd = opts.cwd ? toPath(opts.cwd) : process.cwd();
      once(`g:${cwd}:${pattern}`, { t: 'g', pattern, cwd });
    }));
    for (const name of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'mkdir', 'mkdirSync', 'rm', 'rmSync',
      'rmdir', 'rmdirSync', 'unlink', 'unlinkSync', 'truncate', 'truncateSync', 'mkdtemp', 'mkdtempSync',
      'utimes', 'utimesSync', 'chmod', 'chmodSync']) wrap(object, name, wrote);
    for (const name of ['rename', 'renameSync', 'symlink', 'symlinkSync', 'link', 'linkSync']) wrap(object, name, (a, b) => { wrote(a); wrote(b); });
  }
  const fsRecord = fs as unknown as Record<string, unknown>;
  wrap(fsRecord, 'createReadStream', read);
  wrap(fsRecord, 'createWriteStream', wrote);
  wrap(fsRecord, 'watch', () => uncacheable('watches the file system'));
  wrap(fsRecord, 'watchFile', () => uncacheable('watches the file system'));

  // Modules: every file a module is loaded from, and for package imports the package.json files
  // and node_modules directories that decided the resolution.
  if (typeof module.registerHooks === 'function') {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        guard(() => {
          if (!result.url?.startsWith('file:')) return;
          const bare = !/^(\.|\/|file:|node:|data:)/.test(specifier) && !isAbsolute(specifier);
          if (!bare) return;
          const path = fileURLToPath(result.url);
          const parent = context.parentURL?.startsWith('file:') ? dirname(fileURLToPath(context.parentURL)) : process.cwd();
          if (specifier.startsWith('#')) return packageFiles(parent);
          const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
          // Every node_modules/<name> nearer than the one used must stay absent.
          for (let dir = parent; ; dir = dirname(dir)) {
            const candidate = join(dir, 'node_modules', name);
            probe(candidate);
            if (under(path, real(candidate)) || under(path, candidate) || dirname(dir) === dir || !insideRoot(dir)) break;
          }
          packageFiles(dirname(path));
        });
        return result;
      },
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        guard(() => {
          if (!url.startsWith('file:')) return;
          const path = fileURLToPath(url);
          read(path);
          // A .js or extension-less file is interpreted by its nearest package.json's "type".
          if (!/\.(mjs|cjs|ts|mts|cts|json|node|wasm)$/.test(path)) packageFiles(dirname(path));
          if (/[/\\]node_modules[/\\]esbuild[/\\]lib[/\\]main\.js$/.test(path) && result.format === 'commonjs' && result.source != null) {
            result.source = String(result.source) + `\n;module.exports = globalThis[Symbol.for('tendriller.test-cache.esbuild')]?.(module.exports) ?? module.exports;\n`;
          }
        });
        return result;
      },
    });
  } else {
    uncacheable('this Node has no module.registerHooks, so module loads cannot be traced');
  }
  function packageFiles(dir: string): void {
    for (let current = dir; ; current = dirname(current)) {
      const path = join(current, 'package.json');
      if (statOf(path)?.kind === 'file') { read(path); break; }
      probe(path);
      if (dirname(current) === current || !insideRoot(current)) break;
    }
  }

  // esbuild: its service binary reads the files itself, so each build reports them through a
  // metafile (requested if the caller did not ask for one, and removed again before returning).
  let esbuildWrapped = false;
  // esbuild defines its exports as getters that cannot be replaced, so the wrapped API is a copy.
  (globalThis as Record<symbol, unknown>)[ESBUILD] = (orig: EsbuildApi | undefined): EsbuildApi | undefined => {
    let api = orig;
    guard(() => {
      if (!orig || orig.__tendrillerTrace) return;
      api = {};
      for (const name of Object.getOwnPropertyNames(orig)) {
        const descriptor = Object.getOwnPropertyDescriptor(orig, name);
        Object.defineProperty(api, name, { value: orig[name], enumerable: descriptor?.enumerable ?? false, writable: true, configurable: true });
      }
      const recordResult = (result: EsbuildResult, options?: EsbuildOptions): void => {
        const cwd = options?.absWorkingDir ?? process.cwd();
        const files: string[] = [];
        for (const input of Object.keys(result?.metafile?.inputs ?? {})) {
          if (/^[\w-]+:/.test(input) || input === '<stdin>') continue; // a plugin namespace: its code is traced
          files.push(resolve(cwd, input));
        }
        if (typeof options?.tsconfig === 'string') files.push(resolve(cwd, options.tsconfig));
        if (options?.nodePaths?.length) uncacheable('esbuild nodePaths');
        for (const path of files) read(path);
        write({ t: 'x', files: files.filter(path => !isIgnored(path)) });
      };
      const withMetafile = (options?: EsbuildOptions): EsbuildOptions => ({ ...options, metafile: true });
      const strip = (result: EsbuildResult, options?: EsbuildOptions): EsbuildResult => { if (result && !options?.metafile) delete result.metafile; return result; };
      const { build, buildSync, context } = api;
      if (typeof build === 'function') api.build = async (options?: EsbuildOptions): Promise<EsbuildResult> => {
        let result: EsbuildResult;
        try { result = await build(withMetafile(options)); } catch (error) { uncacheable('an esbuild build failed (its inputs are unknown)'); throw error; }
        recordResult(result, options);
        return strip(result, options);
      };
      if (typeof buildSync === 'function') api.buildSync = (options?: EsbuildOptions): EsbuildResult => {
        let result: EsbuildResult;
        try { result = buildSync(withMetafile(options)); } catch (error) { uncacheable('an esbuild build failed (its inputs are unknown)'); throw error; }
        recordResult(result, options);
        return strip(result, options);
      };
      if (typeof context === 'function') api.context = (...args: unknown[]): unknown => { uncacheable('an esbuild context (incremental or watch build)'); return context(...args); };
      Object.defineProperty(api, '__tendrillerTrace', { value: true });
      esbuildWrapped = true;
    });
    return api;
  };
  const isEsbuildService = (file: string): boolean => /[/\\](?:esbuild|@esbuild[/\\][^/\\]+)[/\\]bin[/\\]esbuild(?:\.exe)?$/.test(file);

  // Child processes: a Node child (directly, or through a script's shebang, which keeps the
  // process) inherits the tracer through NODE_OPTIONS and leaves a trace under its spawn ID.
  const nodeOptions = (value: string | undefined): string => {
    const flag = `--import=${TRACER_URL}`;
    return value?.includes(flag) ? value : [value, flag].filter(Boolean).join(' ');
  };
  // A child whose environment names another trace directory is a separate traced run (the
  // runner's own tests start one): it keeps its environment, and this test cannot be followed.
  const childEnv = (env: NodeJS.ProcessEnv | undefined, id: string): NodeJS.ProcessEnv => {
    if (env?.[ENV.dir] && env[ENV.dir] !== traceDir) {
      uncacheable('starts its own traced test run');
      return env;
    }
    return { ...env, [ENV.dir]: traceDir, [ENV.root]: root, [ENV.owner]: owner, [ENV.spawn]: id, NODE_OPTIONS: nodeOptions(env?.NODE_OPTIONS) };
  };
  const isShell = (file: string): boolean => /^(?:.*[/\\])?(?:sh|bash|dash|zsh|ksh|fish|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)$/.test(file);
  const spawned = (file: string, args?: string[]): string | null => {
    if (isEsbuildService(file) && esbuildWrapped) return null;
    if (isShell(file)) uncacheable(`runs a shell (${[file, ...(args ?? [])].join(' ').slice(0, 160)})`);
    const id = randomUUID();
    write({ t: 's', id, cmd: [file, ...(args ?? []).slice(0, 8)].join(' ').slice(0, 200) });
    return id;
  };
  const cpPrototype = (childProcess.ChildProcess as unknown as { prototype: { spawn(options: InternalSpawnOptions): unknown } }).prototype;
  const spawnMethod = cpPrototype.spawn;
  cpPrototype.spawn = function (options: InternalSpawnOptions): unknown {
    guard(() => {
      const id = spawned(options.file, options.args?.slice(1));
      if (!id) return;
      const env = Object.fromEntries((options.envPairs ?? []).map(pair => { const at = pair.indexOf('='); return [pair.slice(0, at), pair.slice(at + 1)]; }));
      options.envPairs = Object.entries(childEnv(env, id)).map(([key, value]) => `${key}=${value}`);
    });
    return spawnMethod.call(this, options);
  };
  // The synchronous forms do not go through ChildProcess.
  const cpRecord = childProcess as unknown as Record<string, Function>;
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const fn = cpRecord[name];
    cpRecord[name] = function (this: unknown, file: unknown, args?: unknown, options?: unknown): unknown {
      let callArgs: unknown[] = [file, args, options];
      guard(() => {
        const shell = name === 'execSync';
        const argList = !shell && Array.isArray(args) ? (args as string[]) : [];
        const rawOpts = shell ? (args && typeof args === 'object' ? args : {}) : (Array.isArray(args) ? options : args) ?? {};
        const opts = rawOpts as { shell?: unknown; env?: NodeJS.ProcessEnv };
        if (shell || opts.shell) uncacheable(`runs a shell (${String(file).slice(0, 160)})`);
        const id = spawned(String(file), argList);
        const env = childEnv(opts.env ?? process.env, id ?? randomUUID());
        const nextOptions = { ...opts, env };
        callArgs = shell ? [file, nextOptions] : Array.isArray(args) ? [file, args, nextOptions] : [file, nextOptions];
      });
      return fn.apply(this, callArgs);
    };
  }
  // Worker threads: the tracer runs in each one (NODE_OPTIONS), and each gets its own spawn ID.
  const Worker = workerThreads.Worker;
  workerThreads.Worker = class TracedWorker extends Worker {
    constructor(filename: string | URL, options: workerThreads.WorkerOptions = {}) {
      let next = options;
      guard(() => {
        if (options.env === workerThreads.SHARE_ENV) return uncacheable('a worker thread sharing the parent environment');
        const id = spawned(`worker ${String(filename).slice(0, 160)}`, []);
        next = { ...options, env: childEnv((options.env as NodeJS.ProcessEnv | undefined) ?? process.env, id ?? randomUUID()) };
      });
      super(filename, next);
    }
  };

  // Network: anything beyond loopback makes a test uncacheable.
  const loopback = (host: string | null | undefined): boolean => host == null || host === '' || host === 'localhost' || host.endsWith('.localhost') ||
    /^127\./.test(host) || host === '::1' || host === '0.0.0.0' || host === '::' || /^::ffff:127\./.test(host);
  const connectMethod = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
    guard(() => {
      let options: { path?: unknown; host?: string; port?: unknown } = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { path?: unknown; host?: string; port?: unknown };
      if (typeof options !== 'object' || options === null) {
        options = typeof args[0] === 'number' || /^\d+$/.test(String(args[0]))
          ? { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined }
          : { path: args[0] };
      }
      if (!options.path && !loopback(options.host)) uncacheable(`connects to ${options.host}:${options.port}`);
    });
    return Reflect.apply(connectMethod, this, args) as net.Socket;
  };
  const dgramProto = dgram.Socket.prototype as unknown as Record<string, Function>;
  for (const name of ['send', 'connect']) {
    const method = dgramProto[name];
    dgramProto[name] = function (this: unknown, ...args: unknown[]): unknown {
      guard(() => {
        const host = args.find((value, index) => index > 0 && typeof value === 'string') as string | undefined;
        if (host && !loopback(host)) uncacheable(`sends UDP to ${host}`);
      });
      return method.apply(this, args);
    };
  }
  for (const object of [dns as unknown as Record<string, unknown>, dns.promises as unknown as Record<string, unknown>]) {
    for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveTxt', 'resolveSrv', 'resolveMx', 'resolveNs']) {
      wrap(object, name, host => { if (typeof host === 'string' && !loopback(host)) uncacheable(`resolves ${host}`); });
    }
  }
  module.syncBuiltinESMExports();
}

export { ENV as TRACE_ENV, TRACER_URL };
