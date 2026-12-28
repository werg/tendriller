'use strict';
// Self-contained Node.js SEA launcher for `tendril`, `git-remote-tendril`, and `tendril-preview`.
// Hydrates the embedded Brotli-compressed runtime archive once into a content-addressed cache directory
// (pure Node built-ins, zero external `tar` or `npm` required), wires an ESM fallback resolver
// so workspaces without `node_modules` can import `@tendriller/*` and `@chronolog/*`, and
// dispatches multi-call entrypoints plus internal `esbuild-wasm` child service invocations.

const crypto = require('node:crypto');
const fs = require('node:fs');
const moduleApi = require('node:module');
const os = require('node:os');
const path = require('node:path');
const sea = require('node:sea');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

// 1. Fast-path: `esbuild-wasm` spawns `process.execPath <cache>/node_modules/esbuild-wasm/bin/esbuild --service=...`.
// Run that script directly in-process so `@chronolog/pack`'s pinned esbuild-wasm works inside SEA.
/**
 * The esbuild-wasm service script to run in-process, or null: only the one inside this binary's own
 * hydrated runtime (named by the parent through TENDRIL_SEA_RUNTIME_DIR). Any other path ending in
 * esbuild-wasm/bin/esbuild is not run.
 */
function esbuildServiceScript(argv, env) {
  const runtimeDir = env.TENDRIL_SEA_RUNTIME_DIR;
  if (!runtimeDir) return null;
  for (const idx of [1, 2]) {
    const candidate = argv[idx];
    if (typeof candidate !== 'string' || !/(?:^|[/\\])esbuild-wasm[/\\]bin[/\\]esbuild$/u.test(candidate)) continue;
    try {
      const real = fs.realpathSync(candidate);
      const expected = path.join(fs.realpathSync(runtimeDir), 'node_modules', 'esbuild-wasm', 'bin', 'esbuild');
      return real === expected ? { script: real, rest: argv.slice(idx + 1) } : null;
    } catch {
      return null;
    }
  }
  return null;
}

function maybeRunEsbuildService() {
  const service = esbuildServiceScript(process.argv, process.env);
  if (service === null) return false;
  process.argv = [process.execPath, service.script, ...service.rest];
  moduleApi.createRequire(service.script)(service.script);
  return true;
}

if (require.main === module || sea.isSea()) {
  if (maybeRunEsbuildService()) {
    // Handed off to esbuild-wasm service child; do not run CLI.
  } else {
    main().catch(error => {
      process.stderr.write(`tendril-sea: ${error?.stack || error?.message || String(error)}\n`);
      process.exitCode = Number.isInteger(error?.exit) ? error.exit : 1;
    });
  }
}

module.exports = { esbuildServiceScript, privateDirectory, ensurePrivateDirectory, extractRuntime };

function defaultCacheRoot() {
  if (process.env.TENDRIL_SEA_CACHE_DIR) return path.resolve(process.env.TENDRIL_SEA_CACHE_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'tendriller', 'sea');
  }
  if (process.env.XDG_CACHE_HOME) return path.join(process.env.XDG_CACHE_HOME, 'tendriller', 'sea');
  const home = os.homedir();
  if (home) return path.join(home, '.cache', 'tendriller', 'sea');
  return null;
}

/**
 * A directory only this user can write: a real directory (no symlink) owned by the current uid,
 * with no group or other write bit. The runtime executes code from the cache, so a cache another
 * local user could have planted or can change is never used (POSIX; Windows profile directories
 * are per-user already).
 */
function privateDirectory(dir) {
  if (typeof process.getuid !== 'function') return true;
  let st;
  try { st = fs.lstatSync(dir); } catch { return false; }
  return st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid() && (st.mode & 0o022) === 0;
}

function ensurePrivateDirectory(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (['EPERM', 'EACCES', 'EROFS'].includes(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? '')) return false;
    throw error;
  }
  return privateDirectory(dir);
}

/** Pure-JS extractor of the runtime, a Brotli-compressed POSIX ustar (zero external `tar` binary). */
function extractRuntime(packed, destination) {
  const tar = zlib.brotliDecompressSync(packed, { maxOutputLength: 256 * 1024 * 1024 });
  const root = path.resolve(destination);
  fs.mkdirSync(root, { recursive: true });
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;
    const text = (start, end) => header.subarray(start, end).toString('utf8').replace(/\0.*$/su, '');
    const sizeRaw = text(124, 136).trim();
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    const modeRaw = text(100, 108).trim();
    const mode = modeRaw ? parseInt(modeRaw, 8) & 0o777 : 0o644;
    const typeFlag = text(156, 157);
    const prefix = text(345, 500);
    const rawName = paxPath || [prefix, text(0, 100)].filter(Boolean).join('/');
    paxPath = null;
    offset += 512;
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x' || typeFlag === 'g') {
      const pax = data.toString('utf8');
      for (const line of pax.split('\n')) {
        const eq = line.indexOf(' path=');
        if (eq >= 0) paxPath = line.slice(eq + 6);
      }
      continue;
    }
    if (typeFlag === 'L') {
      paxPath = data.toString('utf8').replace(/\0.*$/su, '');
      continue;
    }
    const normalized = rawName.replace(/^\.\/+/u, '').replace(/^\/+/u, '');
    if (!normalized || normalized.split('/').includes('..')) continue;
    const target = path.resolve(root, normalized);
    if (!target.startsWith(root + path.sep) && target !== root) {
      throw new Error(`Refusing unsafe archive entry: ${rawName}`);
    }
    if (typeFlag === '5') {
      fs.mkdirSync(target, { recursive: true });
    } else if (typeFlag === '' || typeFlag === '0') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, { mode: mode || 0o644 });
    }
  }
}

function hydrateRuntime() {
  if (!sea.isSea()) {
    throw new Error('launcher.cjs must be executed as a Node.js Single Executable Application.');
  }
  const packed = Buffer.from(sea.getRawAsset('runtime.tar.br'));
  const digest = crypto.createHash('sha256').update(packed).digest('hex');
  let cacheRoot = defaultCacheRoot();
  if (cacheRoot !== null && !ensurePrivateDirectory(cacheRoot)) {
    process.stderr.write(`tendril-sea: ignoring cache ${cacheRoot} (not a directory only this user can write)\n`);
    cacheRoot = null;
  }
  if (cacheRoot === null) {
    // No private cache: extract into a fresh 0700 directory of this run (mkdtemp), never a shared path.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tendriller-sea-'));
    process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    extractRuntime(packed, dir);
    return { cacheDir: dir, digest };
  }
  const targetDir = path.join(cacheRoot, `rt-${digest.slice(0, 16)}`);
  const readyFile = path.join(targetDir, '.ready');
  const ready = () => {
    try {
      return privateDirectory(targetDir) && fs.readFileSync(readyFile, 'utf8').trim() === digest;
    } catch {
      return false;
    }
  };
  if (ready()) return { cacheDir: targetDir, digest };

  const stageDir = fs.mkdtempSync(path.join(cacheRoot, `.stage-${digest.slice(0, 12)}-`));
  try {
    extractRuntime(packed, stageDir);
    fs.writeFileSync(path.join(stageDir, '.ready'), `${digest}\n`, { mode: 0o644 });
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (error) {
      if (ready()) {
        // Another concurrent invocation won the race.
        fs.rmSync(stageDir, { recursive: true, force: true });
      } else if (fs.existsSync(targetDir)) {
        // A partial or foreign directory under our own private cache root: replace it.
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.renameSync(stageDir, targetDir);
      } else {
        throw error;
      }
    }
  } catch (error) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
  return { cacheDir: targetDir, digest };
}

function ensureMultiCallBinDir(cacheDir) {
  const binDir = path.join(cacheDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const linkOrWrap = (name, extraEnv = '') => {
    if (process.platform === 'win32') {
      const cmdPath = path.join(binDir, `${name}.cmd`);
      const setEnv = extraEnv ? `set ${extraEnv}\r\n` : '';
      const body = `@echo off\r\n${setEnv}"${process.execPath}" %*\r\n`;
      if (!fs.existsSync(cmdPath) || fs.readFileSync(cmdPath, 'utf8') !== body) {
        fs.writeFileSync(cmdPath, body);
      }
      return;
    }
    const linkPath = path.join(binDir, name);
    try {
      const existing = fs.readlinkSync(linkPath);
      if (existing !== process.execPath) {
        fs.unlinkSync(linkPath);
        fs.symlinkSync(process.execPath, linkPath);
      }
    } catch {
      try { fs.unlinkSync(linkPath); } catch {}
      try { fs.symlinkSync(process.execPath, linkPath); } catch {
        const prefix = extraEnv ? `${extraEnv} ` : '';
        fs.writeFileSync(linkPath, `#!/bin/sh\n${prefix}exec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
      }
    }
  };
  linkOrWrap('git-remote-tendril', 'TENDRIL_SEA_ENTRY=git-remote-tendril');
  // `esbuild-wasm` spawns literal `"node"` to run `esbuild-wasm/bin/esbuild`; expose our SEA
  // binary as `node` inside this process's PATH so zero host Node installation is required.
  linkOrWrap('node');
  return binDir;
}

function registerFallbackResolver(cacheDir) {
  if (typeof moduleApi.register !== 'function') return;
  const fallbackParent = pathToFileURL(path.join(cacheDir, 'package.json')).href;
  const hookSource = `
    const FALLBACK = ${JSON.stringify(fallbackParent)};
    export async function resolve(specifier, context, nextResolve) {
      try {
        return await nextResolve(specifier, context);
      } catch (err) {
        if ((err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') &&
            !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:') && !specifier.startsWith('node:')) {
          return nextResolve(specifier, { ...context, parentURL: FALLBACK });
        }
        throw err;
      }
    }
  `;
  moduleApi.register(`data:text/javascript;base64,${Buffer.from(hookSource, 'utf8').toString('base64')}`);
}

async function main() {
  // Honor sandbox/corporate proxy env vars automatically in the standalone SEA binary.
  if (process.env.NODE_USE_ENV_PROXY === undefined &&
      (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)) {
    process.env.NODE_USE_ENV_PROXY = '1';
  }
  const { cacheDir } = hydrateRuntime();
  const binDir = ensureMultiCallBinDir(cacheDir);
  process.env.TENDRIL_SEA = '1';
  process.env.TENDRIL_SEA_RUNTIME_DIR = cacheDir;
  process.env.TENDRIL_SEA_BIN_DIR = binDir;
  process.env.PATH = [binDir, process.env.PATH].filter(Boolean).join(path.delimiter);
  process.env.NODE_PATH = [path.join(cacheDir, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  /** @type {any} */ (moduleApi.Module)._initPaths();
  registerFallbackResolver(cacheDir);

  const invoked = (process.env.TENDRIL_SEA_ENTRY || path.basename(process.argv[1] || process.argv[0])).replace(/\.exe$/iu, '').toLowerCase();
  delete process.env.TENDRIL_SEA_ENTRY;

  let entryRel = 'node_modules/@tendriller/tools/bin/tendril.mjs';
  if (invoked === 'git-remote-tendril') entryRel = 'node_modules/@tendriller/tools/bin/git-remote-tendril.mjs';

  const entryPath = path.join(cacheDir, entryRel);
  // In Node SEA, argv is `[resolvedExecPath, invokedPath, ...userArgs]`.
  const userArgs = process.argv.slice(2);
  process.argv = [process.execPath, entryPath, ...userArgs];

  await import(pathToFileURL(entryPath).href);
}
