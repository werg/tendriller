// The compiler's log is separate from the page. Its throwaway identity has no page credentials.
// Each build gets a fresh in-memory fork of the warm OS, including an empty VFS.
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import type { createLogIdentity, LogApplicationSession as LogServiceSession } from '@chronolog/peer-session/log-service';
import type * as WasmOsPackages from '@chronolog/wasm-os/packages';
import type { KeptBuilder } from './page-builder-cache.ts';
import { importWasmOsModule } from './wasm-os-runtime.ts';

export const WASM_PAGE_PROTOCOL = 'tendriller-page-build/v3-wasm';

/** An SDK file set, from a bundle, a mirror directory or the served import map (`served`: the host supplies its chunks). */
export interface SdkRuntime {
  files: Map<string, Uint8Array>;
  imports: Record<string, string>;
  treeRoot?: string;
  served?: boolean;
}

/** One in-log compile: `page/…` sources, the SDK they may import and `configuration.json`. */
export interface CompileInputs {
  files: Map<string, Uint8Array>;
  runtime: SdkRuntime;
  configuration?: unknown;
  signal?: AbortSignal;
}

export type CompilerLog = Awaited<ReturnType<typeof LogServiceSession.open>>;

/** What the page build leaves in the `os/build` topic's state. */
interface CompilerResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

interface CompilerWrite {
  command: string;
  arguments: { path: string; base64?: unknown; casRef?: unknown; tree?: unknown };
}

interface SyntaxNode {
  type?: string;
  source?: { value?: unknown; start: number; end: number } | null;
}

const error = (message: string) => Object.assign(Error(message), { code: 'wasm_page_build_failed' });
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** The compiler's own log is on no host and carries nothing: anybody may sign it. */
const builderIdentity = (create: typeof createLogIdentity) => create({ signingSeed: seed('sign', 32), wrapSeed: seed('wrap', 64) });
const seed = (use: string, length: 32 | 64): Uint8Array =>
  new Uint8Array(createHash(length === 32 ? 'sha256' : 'sha512').update('tendriller-page-builder/' + use).digest());
const DERIVE = { policy: { mode: 'execute' } } as const;

interface Builder { readonly app: CompilerLog; readonly ref: string; readonly tool: Uint8Array; readonly kept?: Promise<void> }

async function startBuilder(root: string | undefined, workspaceRoot: string | undefined): Promise<Builder> {
  const [{ readStarterPackageBytes }, cache] = await Promise.all([
    importWasmOsModule('packages.mjs', { root, workspaceRoot }) as Promise<typeof WasmOsPackages>, import('./page-builder-cache.ts'), import('@chronolog/peer-session/log-service')]);
  const tool = readStarterPackageBytes('tendril-build');
  if (!tool) throw error('Missing tendril-build.wasm in the bundled @chronolog/wasm-os runtime.');
  const key = await cache.builderKey(tool, { root, workspaceRoot });
  const kept = key === null ? null : await cache.readKeptBuilder(key);
  if (kept !== null) {
    try { return { app: await openKept(kept), ref: kept.ref, tool }; } catch { await cache.dropKeptBuilder(key!); }
  }
  const made = await makeBuilder(tool, { root, workspaceRoot });
  return { ...made, tool, ...(key === null ? {} : { kept: made.ready().then(ready => cache.keepBuilder(key, ready)).catch(() => {}) }) };
}

async function openKept({ genesis, entries }: KeptBuilder): Promise<CompilerLog> {
  const { LogApplicationSession, MemoryBytesStore, createLogIdentity } = await import('@chronolog/peer-session/log-service');
  const store = new MemoryBytesStore();
  for (const { key, value } of entries) await store.put(key, value);
  const app = await LogApplicationSession.open({ genesis, identity: builderIdentity(createLogIdentity), host: null, store, syncIntervalMs: 0, derive: DERIVE });
  const bindings = app.session.authority?.latest().registers.bindings;
  if (bindings?.has('vfs') && bindings.has('os/build')) return app;
  await app.close();
  throw error('The kept builder is not whole.');
}

async function makeBuilder(tool: Uint8Array, at: { root: string | undefined; workspaceRoot: string | undefined }) {
  const [
    { LogApplicationSession, LogService, createLog, createLogIdentity, MemoryBytesStore, seedStandardModules },
    { createOs }, { putBlobDag },
  ] = await Promise.all([import('@chronolog/peer-session/log-service'), importWasmOsModule('os.mjs', at), import('@chronolog/peer-session/kernel')]);
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = builderIdentity(createLogIdentity), store = new MemoryBytesStore();
  const genesis = await createLog(host, { creator: identity });
  const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0, derive: DERIVE });
  try {
    await app.sync();
    const imports = await seedStandardModules(app.cas);
    const vfsModule = imports['chronolog/vfs'];
    if (!vfsModule) throw error('Missing chronolog/vfs module.');
    const binding = await app.session.bindTopic({ topic: 'vfs', module: vfsModule, imports, config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 } });
    if (!binding.ok) throw error('Could not bind build VFS.');
    await app.sync();
    const ref = 'cas:sha256-' + (await putBlobDag(app.cas, tool, 'public')).hash;
    await createOs(app, { name: 'build', packages: { 'tendril-build': ref } });
    return {
      app, ref,
      /** All of it, with the compiler in the form it runs. A log keeps that form of what runs on itself, not on a branch. */
      ready: async (): Promise<KeptBuilder> => {
        await (await app.submit({ updates: [{ topic: 'os/build', command: 'run', input: { command: { argv: ['tendril-build', '--help'] } } }] })).materialized();
        await app.session.flush();
        return { genesis, ref, entries: await store.entries() };
      },
    };
  } catch (cause) {
    await app.close();
    throw cause;
  }
}

// Verify the emitted module graph. The Oxc CLI accepts unresolved imports. Dedicated Workers
// have no document import map and a module below the root needs a different relative SDK URL.
async function linkModules(built: Map<string, Uint8Array>, runtime: SdkRuntime): Promise<void> {
  const [{ parse }, { kitImportProblem }] = await Promise.all([import('acorn'), import('@tendriller/core/sandbox-build')]);
  for (const [path, bytes] of built) {
    if (!/\.m?js$/u.test(path)) continue;
    const code = dec.decode(bytes);
    const problem = await kitImportProblem(path, code, runtime.imports['@tendriller/kit']);
    if (problem) throw error(problem);
    const dir = posix.dirname(path);
    const edits: [number, number, string][] = [];
    // acorn nodes of every kind, read by `type`
    const stack: (SyntaxNode | null | undefined)[] = [parse(code, { ecmaVersion: 'latest', sourceType: 'module' })];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'ImportExpression' || node.type === 'ImportDeclaration' ||
          node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
        const source = node.source as NonNullable<SyntaxNode['source']>;
        const spec = source.value;
        if (typeof spec !== 'string') {
          // Allow relative self-hosted worker engine loads like `import(new URL('../' + ..., import.meta.url).href)`.
          if (node.type === 'ImportExpression') continue;
          throw error('Dynamic import needs a literal path in ' + path);
        }
        const mapped = Object.hasOwn(runtime.imports, spec) ? (runtime.imports[spec] ?? spec) : spec;
        // Served chunks are absolute URLs from the host's fixed SDK map. A Worker
        // resolves them without a document import map or a host-side bundler.
        if (runtime.served && Object.values(runtime.imports).includes(mapped)) {
          if (spec !== mapped) edits.push([source.start, source.end, JSON.stringify(mapped)]);
          continue;
        }
        // Emscripten output loads Node's own modules only where it runs in Node
        if (node.type === 'ImportExpression' && isBuiltin(spec)) continue;
        const sdk = mapped.startsWith('./runtime/') && runtime.files.has(mapped.slice(2));
        const local = /^\.{1,2}\//u.test(mapped) && built.has(posix.join(dir, mapped));
        if (!sdk && !local) throw error('Missing module ' + spec + ' imported by ' + path);
        if (sdk) {
          const rel = posix.relative(dir, mapped.slice(2));
          edits.push([source.start, source.end, JSON.stringify(rel.startsWith('.') ? rel : './' + rel)]);
        }
      }
      for (const value of Object.values(node)) if (value && typeof value === 'object') stack.push(value as SyntaxNode);
    }
    if (edits.length) {
      const parts: string[] = [];
      let cursor = 0;
      for (const [a, b, replacement] of edits.sort((a, b) => a[0] - b[0])) {
        parts.push(code.slice(cursor, a), replacement);
        cursor = b;
      }
      built.set(path, enc.encode(parts.join('') + code.slice(cursor)));
    }
  }
}

async function compile({ app, ref }: { app: CompilerLog; ref: string }, { files, runtime, configuration, signal }: CompileInputs) {
  const { putBlobDag } = await import('@chronolog/peer-session/kernel');
  const branch = await app.branch({ follow: false });
  try {
    // Canonical CBOR can reorder keys on derivation replay.
    const config = JSON.stringify(configuration, (_, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, (v as Record<string, unknown>)[key]])) : v);
    const inputs: (readonly [string, Uint8Array])[] = [
      ...files,
      ['config.json', enc.encode(config)] as const,
      // every SDK set carries its map
      ['importmap.json', runtime.files.get('importmap.json') as Uint8Array] as const,
    ];
    const MAX_INLINE_FILE_BYTES = 32 * 1024;
    const MAX_BATCH_BYTES = 36 * 1024;
    const MAX_BATCH_FILES = 16;
    let batch: { topic: string; input: object }[] = [];
    let batchBytes = 0;
    const flushBatch = async () => {
      if (!batch.length) return;
      signal?.throwIfAborted();
      const staged = await branch.submit({ updates: batch });
      if (!staged.accepted) throw error('Could not stage build input. ' + staged.outcomes.find((item: { reason?: string | null }) => item.reason)?.reason);
      batch = [];
      batchBytes = 0;
    };
    for (const [path, rawBytes] of inputs) {
      signal?.throwIfAborted();
      const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      if (bytes.byteLength > MAX_INLINE_FILE_BYTES) {
        // Stage large source/asset files by CAS reference so arbitrary multi-MB pages never hit per-fact byte caps.
        const { hash } = await putBlobDag(app.cas, bytes, 'public');
        batch.push({
          topic: 'vfs',
          input: { command: 'writeFile', arguments: { path: '/' + path, casRef: 'cas:sha256-' + hash } },
        });
        batchBytes += 128;
      } else {
        if (batch.length >= MAX_BATCH_FILES || (batch.length > 0 && batchBytes + bytes.byteLength > MAX_BATCH_BYTES)) {
          await flushBatch();
        }
        batch.push({
          topic: 'vfs',
          input: {
            command: 'writeFile',
            arguments: {
              path: '/' + path,
              base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
            },
          },
        });
        batchBytes += bytes.byteLength;
      }
      if (batch.length >= MAX_BATCH_FILES || batchBytes >= MAX_BATCH_BYTES) {
        await flushBatch();
      }
    }
    await flushBatch();
    signal?.throwIfAborted();
    // Read the compiler's write set directly. No second VFS fold or per-file read RPC.
    const argv = ['tendril-build', 'page', '/mnt/page', '--out', '/mnt/dist', '--minify',
      '--config', '/mnt/config.json', '--importmap', '/mnt/importmap.json'];
    const run = await branch.submit({ updates: [{ topic: 'os/build', command: 'run', input: { command: { argv } } }] });
    const outcome = run.outcomes?.[0] as {
      result?: { result?: CompilerResult; unsaved?: readonly CompilerWrite[] };
      applies?: readonly { topic?: string; commands?: readonly CompilerWrite[] }[];
      reason?: string;
    } | undefined;
    const result = outcome?.result?.result;
    if (!run.accepted || result?.exitCode !== 0) throw error(result?.stderr || outcome?.reason || 'Compiler refused the page.');
    const report = JSON.parse(result.stdout) as { ok?: boolean; protocol?: string; files: Record<string, { bytes?: number; sha256?: string }> };
    if (report.ok !== true || report.protocol !== WASM_PAGE_PROTOCOL) throw error('Unexpected compiler report.');
    const built = new Map<string, Uint8Array>();
    const recordBuiltFile = (path: string, bytes: Uint8Array): void => {
      if (path === '.tendril-build-cache.json') return;
      if (path.split('/').some(part => !part || part === '.' || part === '..') ||
          /^(?:_tendril|_publications|runtime)(?:\/|$)|^~/u.test(path) || runtime.files.has(path) || built.has(path)) {
        throw error('Invalid output path ' + path);
      }
      const file = report.files[path];
      if (file?.bytes !== bytes.length || file.sha256 !== sha(bytes)) throw error('Invalid compiler output ' + path);
      built.set(path, bytes);
    };
    const casRefFiles: { path: string; hash: string }[] = [];
    const writeTrees: { prefix: string; hash: string }[] = [];
    const writes = outcome?.result?.unsaved ?? (outcome?.applies ?? []).flatMap(a => a.commands ?? []);
    for (const { command, arguments: args } of writes) {
      if (command === 'mkdir') continue;
      if (command === 'writeTree' && (args.path === '/dist' || args.path?.startsWith('/dist/')) && typeof args.tree === 'string' && args.tree.startsWith('cas:sha256-')) {
        writeTrees.push({ prefix: args.path === '/dist' ? '' : args.path.slice(6), hash: args.tree.slice(11) });
        continue;
      }
      if (command !== 'writeFile' || !args.path.startsWith('/dist/')) throw error('Unexpected compiler write.');
      const path = args.path.slice(6);
      if (path === '.tendril-build-cache.json') continue;
      if (typeof args.base64 === 'string') {
        recordBuiltFile(path, Buffer.from(args.base64, 'base64'));
      } else if (typeof args.casRef === 'string' && args.casRef.startsWith('cas:sha256-')) {
        casRefFiles.push({ path, hash: args.casRef.slice(11) });
      } else {
        throw error('Unexpected compiler write payload for ' + path);
      }
    }
    if (writeTrees.length > 0 || casRefFiles.length > 0) {
      const [{ ContentAddressedStore, MemoryBytesStore, readBlobDag }, { readDriveFileList }] = await Promise.all([import('@chronolog/peer-session/kernel'), import('@tendriller/core/sandbox-build')]);
      const mem = new ContentAddressedStore({ store: new MemoryBytesStore() });
      const exportBatch = async (hashes: string[]): Promise<void> => {
        for (let i = 0; i < hashes.length; i += 32) {
          const nodes = await (branch.exportCas as NonNullable<typeof branch.exportCas>)(hashes.slice(i, i + 32), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192 });
          if (nodes?.length) await mem.putManyVerified(nodes);
        }
      };
      await exportBatch([...new Set([...writeTrees.map(t => t.hash), ...casRefFiles.map(f => f.hash)])]);
      const treeFiles: { path: string; hash: string }[] = [];
      for (const { prefix, hash } of writeTrees) {
        const list = await readDriveFileList(`cas:sha256-${hash}`, { cas: mem });
        if (!list) throw error('Missing compiler output list ' + hash);
        for (const { path: rel, ref } of list) {
          treeFiles.push({ path: prefix ? `${prefix}/${rel}` : rel, hash: ref.slice(11) });
        }
      }
      if (treeFiles.length > 0) await exportBatch([...new Set(treeFiles.map(f => f.hash))]);
      for (const { path, hash } of [...casRefFiles, ...treeFiles]) {
        const bytes = await readBlobDag(mem, hash, 'public');
        if (!bytes) throw error('Missing compiler output ' + path);
        recordBuiltFile(path, bytes);
      }
    }
    if (built.size !== Object.keys(report.files).length || !['index.html', 'worker.mjs', 'page.mjs', 'configuration.json'].every(p => built.has(p))) {
      throw error('Incomplete page or Worker output.');
    }
    await linkModules(built, runtime);
    for (const [path, bytes] of runtime.files) built.set(path, bytes);
    return { built, protocol: WASM_PAGE_PROTOCOL, runtimeRoot: runtime.treeRoot, compilerRef: ref };
  } finally {
    await branch.close();
  }
}

export function createWasmPageExecutor(root = process.env.TENDRIL_SANDBOX_ROOT, workspaceRoot: string | undefined = undefined) {
  let builder: ReturnType<typeof startBuilder> | undefined;
  const open = () => builder ??= startBuilder(root, workspaceRoot).catch(cause => { builder = undefined; throw cause; });
  return {
    async compiler() {
      const { ref, tool } = await open();
      return { ref, bytes: tool.slice() };
    },
    async build(inputs: CompileInputs) {
      return compile(await open(), inputs);
    },
    /** Starts the compiler ahead of its first build: that takes longer than building a small page. */
    async warm(): Promise<void> {
      const { app, kept } = await open();
      if (kept) return kept; // which ran it
      const branch = await app.branch({ follow: false });
      try { await branch.submit({ updates: [{ topic: 'os/build', command: 'run', input: { command: { argv: ['tendril-build', '--help'] } } }] }); }
      finally { await branch.close(); }
    },
    async close() {
      const previous = builder;
      builder = undefined;
      if (!previous) return;
      const { app, kept } = await previous;
      await kept;
      await app.close();
    },
  };
}
