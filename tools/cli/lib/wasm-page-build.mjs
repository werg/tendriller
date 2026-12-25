// The compiler's log is separate from the page. Its throwaway identity has no page credentials.
// Each build gets a fresh in-memory fork of the warm OS, including an empty VFS.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importWasmOsModule } from './wasm-os-runtime.mjs';

export const WASM_PAGE_PROTOCOL = 'tendriller-page-build/v3-wasm';
/** An SDK file set, from a bundle, a mirror directory or the served import map (`served`: the host supplies its chunks).
 * @typedef {{ files: Map<string, Uint8Array>, imports: Record<string, string>, treeRoot?: string, served?: boolean }} SdkRuntime */
/** One in-log compile: `page/…` sources, the SDK they may import and `configuration.json`.
 * @typedef {{ files: Map<string, Uint8Array>, runtime: SdkRuntime, configuration?: unknown, signal?: AbortSignal }} CompileInputs */
/** @typedef {Awaited<ReturnType<typeof import('@chronolog/peer-session/log-service').LogApplicationSession.open>>} CompilerLog */

const error = (/** @type {string} */ message) => Object.assign(Error(message), { code: 'wasm_page_build_failed' });
const sha = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** What the page build leaves in the `os/build` topic's state.
 * @typedef {{ exitCode: number, stdout: string, stderr?: string }} CompilerResult
 * @typedef {{ command: string, arguments: { path: string, base64?: unknown, casRef?: unknown, tree?: unknown } }} CompilerWrite */

/**
 * Locate `@tendriller/kit/helpers/native-jets` without requiring a local `dist/` build:
 * workspace `shared/`, workspace/SEA/CLI `@tendriller/kit`, then the sibling repo source checkout.
 * @param {{ workspaceRoot?: string | null, seaDir?: string | null, fromUrl?: string }} [options]
 * @returns {string | null}
 */
export function resolveNativeJetsModule({
  workspaceRoot = null,
  seaDir = process.env.TENDRIL_SEA_RUNTIME_DIR ?? null,
  fromUrl = import.meta.url,
} = {}) {
  const spec = '@tendriller/kit/helpers/native-jets';
  if (workspaceRoot) {
    const local = join(workspaceRoot, 'shared', 'helpers', 'native-jets.mjs');
    if (existsSync(local)) return local;
  }
  const anchors = [
    ...(workspaceRoot ? [join(workspaceRoot, 'package.json')] : []),
    ...(seaDir ? [join(seaDir, 'package.json')] : []),
    fromUrl,
  ];
  for (const anchor of anchors) {
    try { return createRequire(anchor).resolve(spec); } catch { /* try next candidate */ }
  }
  const repoSource = resolve(dirname(fileURLToPath(fromUrl)), '../../../docs/tutorial/shared/helpers/native-jets.mjs');
  if (existsSync(repoSource)) return repoSource;
  return null;
}

/**
 * Load optional native WASI jets when enabled and available. Never throws when `@tendriller/kit`
 * or the optional native addon is absent (for example in an unbuilt source checkout).
 * @param {{ workspaceRoot?: string | null, seaDir?: string | null, fromUrl?: string, env?: NodeJS.ProcessEnv, resolve?: typeof resolveNativeJetsModule }} [options]
 */
export async function loadNativeJets({
  workspaceRoot = null,
  seaDir = process.env.TENDRIL_SEA_RUNTIME_DIR ?? null,
  fromUrl = import.meta.url,
  env = process.env,
  resolve: resolveModule = resolveNativeJetsModule,
} = {}) {
  if (env.CHRONOLOG_WASI_JET === '0' || env.CHRONOLOG_WASI_JET === 'false' || env.CHRONOLOG_JETS === '0') return undefined;
  const target = resolveModule({ workspaceRoot, seaDir, fromUrl });
  if (!target) return undefined;
  try {
    const mod = await import(pathToFileURL(target).href);
    return typeof mod?.nativeJets === 'function' ? await mod.nativeJets(env) : undefined;
  } catch {
    return undefined;
  }
}

async function startBuilder(/** @type {string | undefined} */ root, /** @type {string | undefined} */ workspaceRoot) {
  const os = (/** @type {string} */ file) => importWasmOsModule(file, { root, workspaceRoot });
  const [
    { LogApplicationSession, LogService, createLog, createLogIdentity, MemoryBytesStore, seedStandardModules },
    { createOs }, { readStarterPackageBytes }, { putBlobDag },
  ] = await Promise.all([import('@chronolog/peer-session/log-service'), os('os.mjs'), os('packages.mjs'), import('@chronolog/peer-session/kernel')]);
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: [
    { domain: 'build', isDefaultDomain: true, topics: ['os/build', 'vfs'] },
  ] });
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(),
    // The kit's jets are typed against the Chronolog OS checkout's own install of peer-session
    jetRegistry: /** @type {Parameters<typeof import('@chronolog/peer-session').LogApplicationSession.open>[0]['jetRegistry']} */ (/** @type {unknown} */ (
      await loadNativeJets({ workspaceRoot })
    )),
    syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: false } });
  try {
    await app.sync();
    const imports = await seedStandardModules(app.cas);
    const binding = await app.session.bindTopic({ domain: 'build', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 } });
    if (!binding.ok) throw error('Could not bind build VFS.');
    await app.sync();
    const tool = readStarterPackageBytes('tendril-build');
    if (!tool) throw error('Missing tendril-build.wasm in the bundled @chronolog/wasm-os runtime.');
    const ref = 'cas:sha256-' + (await putBlobDag(app.cas, tool, 'public')).hash;
    await createOs(app, { name: 'build', domain: 'build', packages: { 'tendril-build': ref } });
    return { app, ref, tool };
  } catch (cause) {
    await app.close();
    throw cause;
  }
}

// Verify the emitted module graph. The Oxc CLI accepts unresolved imports. Dedicated Workers
// have no document import map and a module below the root needs a different relative SDK URL.
async function linkModules(/** @type {Map<string, Uint8Array>} */ built, /** @type {SdkRuntime} */ runtime) {
  const [{ parse }, { kitImportProblem }] = await Promise.all([import('acorn'), import('@tendriller/core/sandbox-build')]);
  for (const [path, bytes] of built) {
    if (!/\.m?js$/u.test(path)) continue;
    let code = dec.decode(bytes);
    const problem = await kitImportProblem(path, code, runtime.imports['@tendriller/kit']);
    if (problem) throw error(problem);
    const dir = posix.dirname(path);
    /** @type {[number, number, string][]} */
    const edits = [];
    /** @typedef {{ type?: string, source?: { value?: unknown, start: number, end: number } | null }} SyntaxNode */
    /** @type {(SyntaxNode | null | undefined)[]} acorn nodes of every kind, read by `type` */
    const stack = [parse(code, { ecmaVersion: 'latest', sourceType: 'module' })];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'ImportExpression' || node.type === 'ImportDeclaration' ||
          node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
        const source = /** @type {NonNullable<SyntaxNode['source']>} an import or re-export from a module has one */ (node.source);
        const spec = source.value;
        if (typeof spec !== 'string') {
          // Allow relative self-hosted worker engine loads like `import(new URL('../' + ..., import.meta.url).href)`.
          if (node.type === 'ImportExpression') continue;
          throw error('Dynamic import needs a literal path in ' + path);
        }
        const mapped = Object.hasOwn(runtime.imports, spec) ? runtime.imports[spec] : spec;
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
      for (const value of Object.values(node)) if (value && typeof value === 'object') stack.push(/** @type {SyntaxNode} */ (value));
    }
    if (edits.length) {
      const parts = [];
      let cursor = 0;
      for (const [a, b, replacement] of edits.sort((a, b) => a[0] - b[0])) {
        parts.push(code.slice(cursor, a), replacement);
        cursor = b;
      }
      built.set(path, enc.encode(parts.join('') + code.slice(cursor)));
    }
  }
}

/** @param {{ app: CompilerLog, ref: string }} builder @param {CompileInputs} inputs */
async function compile({ app, ref }, { files, runtime, configuration, signal }) {
  const { putBlobDag } = await import('@chronolog/peer-session/kernel');
  const branch = await app.branch({ domain: 'build', follow: false });
  try {
    // Canonical CBOR can reorder keys on derivation replay.
    const config = JSON.stringify(configuration, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
    const inputs = [...files, /** @type {const} */ (['config.json', enc.encode(config)]),
      /** @type {const} every SDK set carries its map */ (['importmap.json', /** @type {Uint8Array} */ (runtime.files.get('importmap.json'))])];
    const MAX_INLINE_FILE_BYTES = 32 * 1024;
    const MAX_BATCH_BYTES = 36 * 1024;
    const MAX_BATCH_FILES = 16;
    /** @type {{ topic: string, input: object }[]} */
    let batch = [];
    let batchBytes = 0;
    const flushBatch = async () => {
      if (!batch.length) return;
      signal?.throwIfAborted();
      const staged = await branch.submit({ updates: batch });
      if (!staged.accepted) throw error('Could not stage build input. ' + staged.outcomes.find((/** @type {{ reason?: string | null }} */ item) => item.reason)?.reason);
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
    const outcome = /** @type {{ result?: { result?: CompilerResult, unsaved?: readonly CompilerWrite[] }, applies?: readonly { topic?: string, commands?: readonly CompilerWrite[] }[], reason?: string } | undefined} */ (run.outcomes?.[0]);
    const result = outcome?.result?.result;
    if (!run.accepted || result?.exitCode !== 0) throw error(result?.stderr || outcome?.reason || 'Compiler refused the page.');
    const report = JSON.parse(result.stdout);
    if (report.ok !== true || report.protocol !== WASM_PAGE_PROTOCOL) throw error('Unexpected compiler report.');
    /** @type {Map<string, Uint8Array>} */
    const built = new Map();
    const recordBuiltFile = (/** @type {string} */ path, /** @type {Uint8Array} */ bytes) => {
      if (path === '.tendril-build-cache.json') return;
      if (path.split('/').some(part => !part || part === '.' || part === '..') ||
          /^(?:_tendril|_publications|runtime)(?:\/|$)|^~/u.test(path) || runtime.files.has(path) || built.has(path)) {
        throw error('Invalid output path ' + path);
      }
      const file = report.files[path];
      if (file?.bytes !== bytes.length || file.sha256 !== sha(bytes)) throw error('Invalid compiler output ' + path);
      built.set(path, bytes);
    };
    /** @type {{ path: string, hash: string }[]} */
    const casRefFiles = [];
    /** @type {{ prefix: string, hash: string }[]} */
    const writeTrees = [];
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
      const exportBatch = async (/** @type {string[]} */ hashes) => {
        for (let i = 0; i < hashes.length; i += 32) {
          const nodes = await /** @type {NonNullable<typeof branch.exportCas>} domain branches export */ (branch.exportCas)(hashes.slice(i, i + 32), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192 });
          if (nodes?.length) await mem.putManyVerified(nodes);
        }
      };
      await exportBatch([...new Set([...writeTrees.map(t => t.hash), ...casRefFiles.map(f => f.hash)])]);
      /** @type {{ path: string, hash: string }[]} */
      const treeFiles = [];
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

export function createWasmPageExecutor(root = process.env.TENDRIL_SANDBOX_ROOT, /** @type {string | undefined} */ workspaceRoot = undefined) {
  /** @type {ReturnType<typeof startBuilder> | undefined} */
  let builder;
  const open = () => builder ??= startBuilder(root, workspaceRoot).catch(cause => { builder = undefined; throw cause; });
  return {
    async compiler() {
      const { ref, tool } = await open();
      return { ref, bytes: tool.slice() };
    },
    async build(/** @type {CompileInputs} */ inputs) {
      return compile(await open(), inputs);
    },
    async close() {
      const previous = builder;
      builder = undefined;
      if (previous) await (await previous).app.close();
    },
  };
}
