'use strict';
// Self-contained Node.js SEA launcher for `tendril`, `git-remote-tendril`, and `tendril-preview`.
// Hydrates the embedded gzipped runtime archive once into a content-addressed cache directory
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
function maybeRunEsbuildService() {
  for (const idx of [1, 2]) {
    const candidate = process.argv[idx];
    if (typeof candidate === 'string' && /(?:^|[/\\])esbuild-wasm[/\\]bin[/\\]esbuild$/u.test(candidate) && fs.existsSync(candidate)) {
      const rest = process.argv.slice(idx + 1);
      process.argv = [process.execPath, candidate, ...rest];
      moduleApi.createRequire(candidate)(candidate);
      return true;
    }
  }
  return false;
}

if (maybeRunEsbuildService()) {
  // Handed off to esbuild-wasm service child; do not run CLI.
} else {
  main().catch(error => {
    process.stderr.write(`tendril-sea: ${error?.stack || error?.message || String(error)}\n`);
    process.exitCode = Number.isInteger(error?.exit) ? error.exit : 1;
  });
}

function defaultCacheRoot() {
  if (process.env.TENDRIL_SEA_CACHE_DIR) return path.resolve(process.env.TENDRIL_SEA_CACHE_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'tendriller', 'sea');
  }
  if (process.env.XDG_CACHE_HOME) return path.join(process.env.XDG_CACHE_HOME, 'tendriller', 'sea');
  const home = os.homedir();
  if (home) return path.join(home, '.cache', 'tendriller', 'sea');
  return path.join(os.tmpdir(), 'tendriller-sea');
}

/** Pure-JS POSIX ustar tar.gz extractor (zero external `tar` binary). */
function extractTarGz(gzBytes, destination) {
  const tar = zlib.gunzipSync(gzBytes, { maxOutputLength: 256 * 1024 * 1024 });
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
  const gzBytes = Buffer.from(sea.getRawAsset('runtime.tgz'));
  const digest = crypto.createHash('sha256').update(gzBytes).digest('hex');
  const cacheRoot = defaultCacheRoot();
  const targetDir = path.join(cacheRoot, `rt-${digest.slice(0, 16)}`);
  const readyFile = path.join(targetDir, '.ready');

  try {
    if (fs.readFileSync(readyFile, 'utf8').trim() === digest) {
      return { cacheDir: targetDir, digest };
    }
  } catch { /* not hydrated yet */ }

  fs.mkdirSync(cacheRoot, { recursive: true });
  const stageDir = path.join(cacheRoot, `.stage-${digest.slice(0, 12)}-${process.pid}-${Date.now()}`);
  try {
    extractTarGz(gzBytes, stageDir);
    fs.writeFileSync(path.join(stageDir, '.ready'), `${digest}\n`, { mode: 0o644 });
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (error) {
      // Another concurrent invocation won the race.
      if (fs.existsSync(readyFile) && fs.readFileSync(readyFile, 'utf8').trim() === digest) {
        fs.rmSync(stageDir, { recursive: true, force: true });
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
  const { cacheDir } = hydrateRuntime();
  const binDir = ensureMultiCallBinDir(cacheDir);
  process.env.TENDRIL_SEA = '1';
  process.env.TENDRIL_SEA_RUNTIME_DIR = cacheDir;
  process.env.TENDRIL_SEA_BIN_DIR = binDir;
  process.env.PATH = [binDir, process.env.PATH].filter(Boolean).join(path.delimiter);
  process.env.NODE_PATH = [path.join(cacheDir, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  moduleApi.Module._initPaths();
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
