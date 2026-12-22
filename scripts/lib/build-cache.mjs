// A content-keyed cache for esbuild builds: a hit writes back the exact bytes an earlier build
// produced from identical inputs.
//
// The key is the build's options (absolute paths made repository-relative; each plugin replaced
// by the key its caller declares for it), the esbuild version and the caller's name. Each stored
// build records its real inputs: every file in esbuild's metafile, the files that decided
// resolution (directory listings, package.json and tsconfig.json up to the root), the build
// scripts that define its plugins, and any extra inputs the caller names. A build is reused only
// when every one of them still hashes the same. Builds with a plugin that has no declared key,
// with `write: false`, or with a function option are never cached.
//
//   .cache/build/esbuild/<key>/<entry>.json   { inputs, outputs: [{ path, sha256 }], metafile, data }
//   .cache/build/esbuild/<key>/blobs/<sha256> output bytes
//
// TENDRILLER_BUILD_CACHE=0 turns it off; TENDRILLER_BUILD_CACHE_DIR moves it. CI's build-audit
// job rebuilds from scratch and compares every output digest with the cached build's.
import { build as esbuildBuild, version as esbuildVersion } from 'esbuild';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonical } from '../test-cache/store.mjs';
import { absolutePath, digestInputs, inputContext, resolutionContext, storedPath, validateInputs } from '../test-cache/inputs.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const VERSION = 2;

export function buildCacheEnabled(env = process.env) {
  return env.TENDRILLER_BUILD_CACHE !== '0' && env.TENDRILLER_BUILD_CACHE !== 'false';
}

/**
 * `createBuildCache({ root, scripts })` returns `{ build(options, extra), stats }`.
 * `extra`: { name, pluginKeys: { [plugin.name]: string }, inputs: () => paths, outputs: () => paths,
 *            data: () => json, replay: data => void } — side effects a plugin has beyond esbuild's
 * outputs (files it copies, callbacks it makes) are declared through inputs/outputs/data/replay.
 */
export function createBuildCache(/** @type {{ root?: string, scripts?: string[], enabled?: boolean, dir?: string, keep?: number }} */ { root, scripts = [], enabled = buildCacheEnabled(), dir = resolve(root, process.env.TENDRILLER_BUILD_CACHE_DIR || '.cache/build'), keep = 2 } = {}) {
  const stats = { hits: 0, misses: 0, uncached: 0 };
  const base = join(dir, 'esbuild');
  const relativize = value => {
    if (typeof value === 'string') return value.startsWith(root + '/') || value === root ? '<root>' + value.slice(root.length) : value;
    if (Array.isArray(value)) return value.map(relativize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, relativize(item)]));
    return value;
  };
  function keyOf(options, extra) {
    let cacheable = true;
    const plugins = (options.plugins ?? []).map(plugin => {
      const key = extra.pluginKeys?.[plugin.name];
      if (typeof key !== 'string') cacheable = false;
      return [plugin.name, key];
    });
    const rest = { ...options, plugins };
    const hasFunction = value => typeof value === 'function' || (value && typeof value === 'object' && Object.values(value).some(hasFunction));
    if (options.write === false || options.watch || hasFunction(rest)) cacheable = false;
    if (!cacheable) return null;
    return sha256(canonical(relativize({ version: VERSION, name: extra.name ?? null, esbuild: esbuildVersion, cwd: options.absWorkingDir ?? process.cwd(), options: rest })));
  }

  async function build(options, extra = {}) {
    const key = enabled ? keyOf(options, extra) : null;
    if (!key) {
      if (enabled) stats.uncached += 1;
      return esbuildBuild(options);
    }
    const keyDir = join(base, key);
    const ctx = inputContext(root);
    for (const entry of entries(keyDir)) {
      if (!validateInputs(ctx, entry.inputs).valid) continue;
      const blobs = entry.outputs.map(output => join(keyDir, 'blobs', output.sha256));
      if (!blobs.every(existsSync)) continue;
      entry.outputs.forEach((output, index) => {
        const path = absolutePath(root, output.path);
        const bytes = readFileSync(blobs[index]);
        mkdirSync(dirname(path), { recursive: true });
        if (!existsSync(path) || sha256(readFileSync(path)) !== output.sha256) writeFileSync(path, bytes);
        // esbuild marks an output that starts with a hashbang executable.
        if ((statSync(path).mode & 0o777) !== output.mode) chmodSync(path, output.mode);
      });
      const now = new Date();
      utimesSync(join(keyDir, `${entry.digest}.json`), now, now);
      extra.replay?.(entry.data);
      stats.hits += 1;
      return { errors: [], warnings: [], ...(options.metafile ? { metafile: entry.metafile } : {}) };
    }
    const result = await esbuildBuild({ ...options, metafile: true });
    const cwd = options.absWorkingDir ?? process.cwd();
    const bundled = Object.keys(result.metafile.inputs).filter(input => !/^[\w-]+:/.test(input) && input !== '<stdin>').map(input => resolve(cwd, input));
    if (typeof options.tsconfig === 'string') bundled.push(resolve(cwd, options.tsconfig));
    const context = resolutionContext(root, bundled);
    const inputs = digestInputs(ctx, {
      files: [...new Set([...bundled, ...context.files, ...scripts, ...(extra.inputs?.() ?? [])])],
      dirs: context.dirs, probes: context.probes,
    });
    const outputPaths = [...new Set([...Object.keys(result.metafile.outputs).map(output => resolve(cwd, output)), ...(extra.outputs?.() ?? [])])].sort();
    mkdirSync(join(keyDir, 'blobs'), { recursive: true });
    const outputs = outputPaths.map(path => {
      const bytes = readFileSync(path);
      const digest = sha256(bytes);
      const blob = join(keyDir, 'blobs', digest);
      if (!existsSync(blob)) atomicWrite(blob, bytes);
      return { path: storedPath(root, path), sha256: digest, mode: statSync(path).mode & 0o777 };
    });
    const entry = { version: VERSION, inputs, outputs, metafile: options.metafile ? result.metafile : null, data: extra.data?.() ?? null };
    entry.digest = sha256(canonical({ inputs, outputs, data: entry.data }));
    atomicWrite(join(keyDir, `${entry.digest}.json`), JSON.stringify(entry));
    prune(keyDir, keep);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.updated'), new Date().toISOString() + '\n');
    stats.misses += 1;
    if (!options.metafile) delete result.metafile;
    return result;
  }
  return { build, stats, summary: () => `build cache: ${stats.hits} reused, ${stats.misses} built and stored, ${stats.uncached} not cacheable${enabled ? '' : ' (off)'}` };
}

function entries(keyDir) {
  let names = [];
  try { names = readdirSync(keyDir).filter(name => name.endsWith('.json')); } catch { return []; }
  return names.map(name => {
    try {
      const entry = JSON.parse(readFileSync(join(keyDir, name), 'utf8'));
      return entry.version === VERSION && `${entry.digest}.json` === name ? { ...entry, mtime: statSync(join(keyDir, name)).mtimeMs } : null;
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
}

/** Keep the `keep` most recently used entries of a key and the blobs they reference. */
function prune(keyDir, keep) {
  const all = entries(keyDir);
  for (const entry of all.slice(keep)) rmSync(join(keyDir, `${entry.digest}.json`), { force: true });
  const used = new Set(all.slice(0, keep).flatMap(entry => entry.outputs.map(output => output.sha256)));
  for (const blob of readdirSync(join(keyDir, 'blobs'))) if (!used.has(blob)) rmSync(join(keyDir, 'blobs', blob), { force: true });
}

function atomicWrite(path, bytes) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
}
