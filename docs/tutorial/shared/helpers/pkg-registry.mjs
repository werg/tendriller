// SPDX-License-Identifier: MIT
/**
 * Zero-dependency browser & Node multi-ecosystem package installer for Chronolog OS
 * (`npm`, `pip`, and `cargo` / crates.io) following Nix Fixed-Output Derivation (FOD) semantics.
 *
 * Fetches packages over CORS from:
 * - `registry.npmjs.org` (*.tgz) -> `/shared/node_modules/<name>` + `package.json` + `package-lock.json` + `.chronolog/js-modules.json`
 * - `pypi.org` + `files.pythonhosted.org` (*.whl) -> `/shared/.venv/site-packages/` + `requirements.lock` (SHA-256 verified)
 * - `raw.githubusercontent.com/rust-lang/crates.io-index` + `static.crates.io` (*.crate) ->
 *   `/shared/vendor/<name>-<ver>/` + `Cargo.toml` + `Cargo.lock` + `.cargo/config.toml` (SHA-256 verified)
 *
 * Every peer, browser tab, connected builder, and O(1) process fork immediately shares
 * the exact CAS-pinned package tree offline with zero re-downloading.
 */

import { verifyRelease } from '@chronolog/wasm-os/release-trust';

import { sha256Hex, stageOutputs } from './wasm-builder.mjs';

const TEXT_DECODER = new TextDecoder();
const MAX_SINGLE_FILE_BYTES = 180 * 1024;
const MAX_TOTAL_PACKAGE_BYTES = 1536 * 1024;

async function decompressStream(bytes, format) {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const writeDone = writer.write(bytes).then(() => writer.close());
  const chunks = [];
  const reader = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writeDone;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Minimal POSIX USTAR tar reader (handles prefix + PAX/longlink names). */
export function parseTar(bytes) {
  const files = [];
  let offset = 0;
  let nextLongName = null;
  const readStr = (start, len) => {
    let end = start;
    const max = Math.min(bytes.length, start + len);
    while (end < max && bytes[end] !== 0) end++;
    return TEXT_DECODER.decode(bytes.subarray(start, end));
  };
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { empty = false; break; }
    }
    if (empty) break;
    const rawName = readStr(offset, 100);
    const sizeStr = readStr(offset + 124, 12).trim();
    const size = parseInt(sizeStr || '0', 8) || 0;
    const typeFlag = header[156];
    const prefix = readStr(offset + 345, 155);
    const dataStart = offset + 512;
    const dataEnd = Math.min(bytes.length, dataStart + size);
    const data = bytes.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === 76 /* 'L' GNU LongLink */) {
      nextLongName = TEXT_DECODER.decode(data).replace(/\0+$/u, '');
      continue;
    }
    if (typeFlag === 120 /* 'x' PAX header */) {
      const pax = TEXT_DECODER.decode(data);
      const m = /\d+\s+path=([^\n]+)\n/u.exec(pax);
      if (m) nextLongName = m[1];
      continue;
    }
    const name = nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextLongName = null;
    if (typeFlag === 0 || typeFlag === 48 /* '0' regular file */) {
      files.push({ name: name.replace(/^\.\//u, ''), bytes: data });
    }
  }
  return files;
}

/** Minimal ZIP reader (Central Directory + Stored/Deflate via native `DecompressionStream`). */
export async function parseZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP/wheel archive (missing EOCD)');
  const totalEntries = dv.getUint16(eocd + 10, true);
  let cdOff = dv.getUint32(eocd + 16, true);
  const files = [];

  for (let idx = 0; idx < totalEntries && cdOff + 46 <= bytes.length; idx++) {
    if (dv.getUint32(cdOff, true) !== 0x02014b50) break;
    const method = dv.getUint16(cdOff + 10, true);
    const compSize = dv.getUint32(cdOff + 20, true);
    const nameLen = dv.getUint16(cdOff + 28, true);
    const extraLen = dv.getUint16(cdOff + 30, true);
    const commentLen = dv.getUint16(cdOff + 32, true);
    const localOff = dv.getUint32(cdOff + 42, true);
    const name = TEXT_DECODER.decode(bytes.subarray(cdOff + 46, cdOff + 46 + nameLen));
    cdOff += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;

    if (localOff + 30 > bytes.length || dv.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = await decompressStream(raw, 'deflate-raw');
    else continue;
    files.push({ name, bytes: data });
  }
  return files;
}

// ── 1. npm (JS / ESM) with bounded transitive dependency resolution ────────

function parseNpmSpec(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Package name required (e.g. marked or zod@3.24.2)');
  if (clean.startsWith('@')) {
    const at = clean.indexOf('@', 1);
    return at > 0 ? { name: clean.slice(0, at), version: clean.slice(at + 1) } : { name: clean, version: 'latest' };
  }
  const at = clean.indexOf('@');
  return at > 0 ? { name: clean.slice(0, at), version: clean.slice(at + 1) } : { name: clean, version: 'latest' };
}

function normalizeNpmRange(range) {
  const s = String(range ?? '').trim();
  if (!s || s === '*' || s === 'latest') return 'latest';
  // npm registry accepts exact versions cleanly; strip simple ^ or ~ prefixes for direct metadata lookup
  const exact = /^[~^]?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/u.exec(s);
  return exact ? exact[1] : 'latest';
}

function resolveNpmEntry(pkgJson, filePaths) {
  const pickExport = exp => {
    if (!exp) return null;
    if (typeof exp === 'string') return exp;
    if (typeof exp === 'object') {
      return pickExport(exp.import) || pickExport(exp.module) || pickExport(exp.default) || pickExport(exp.browser) || pickExport(exp.require);
    }
    return null;
  };
  const candidates = [];
  if (pkgJson?.exports) {
    const rootExp = typeof pkgJson.exports === 'string' || !('.' in pkgJson.exports)
      ? pkgJson.exports
      : pkgJson.exports['.'];
    const p = pickExport(rootExp);
    if (p) candidates.push(p);
  }
  if (typeof pkgJson?.module === 'string') candidates.push(pkgJson.module);
  if (typeof pkgJson?.main === 'string') candidates.push(pkgJson.main);
  candidates.push('index.mjs', 'index.js', 'dist/index.mjs', 'dist/index.js');

  for (const cand of candidates) {
    const norm = cand.replace(/^\.\//u, '');
    if (filePaths.has(norm)) return norm;
    if (filePaths.has(`${norm}.mjs`)) return `${norm}.mjs`;
    if (filePaths.has(`${norm}.js`)) return `${norm}.js`;
  }
  for (const p of filePaths) {
    if (/\.(?:mjs|js)$/u.test(p) && !p.includes('test')) return p;
  }
  return null;
}

function isUsefulNpmFile(rel) {
  if (!rel || rel.includes('..') || rel.startsWith('/')) return false;
  if (/\.(?:map|d\.ts|d\.mts|d\.cts|png|jpg|gif|woff2?|ttf|eot|pdf|zip|umd\.js|min\.js|cjs)$/iu.test(rel)) return false;
  if (/^(?:test|tests|__tests__|docs|examples|benchmark|benchmarks)\//iu.test(rel)) return false;
  return /\.(?:m?js|json)$/iu.test(rel);
}

/**
 * Install an npm package (and its bounded transitive JS/ESM dependencies) from `registry.npmjs.org`
 * straight into Chronolog CAS VFS under `${targetDir}/node_modules/<name>` and update
 * `package.json`, `package-lock.json`, and `.chronolog/js-modules.json`.
 */
export async function installNpmPackage(os, spec, {
  targetDir = '/shared',
  maxDepth = 3,
  maxPackages = 12,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const rootTarget = targetDir.replace(/\/+$/u, '');
  const rootParsed = parseNpmSpec(spec);
  const mapPath = `${rootTarget}/.chronolog/js-modules.json`;
  const pkgJsonPath = `${rootTarget}/package.json`;
  const lockPath = `${rootTarget}/package-lock.json`;

  const [mapBase, pkgBase, lockBase] = await Promise.all(
    [mapPath,pkgJsonPath,lockPath].map(path => os.file(path).readSnapshot()));
  const existingMap = mapBase.text === null ? {} : JSON.parse(mapBase.text);
  const pkgJson = (pkgBase.text === null ? null : JSON.parse(pkgBase.text))
    ?? { name: 'chronolog-workspace', private: true, type: 'module', dependencies: {} };
  const lock = (lockBase.text === null ? null : JSON.parse(lockBase.text))
    ?? { name: 'chronolog-workspace', lockfileVersion: 3, packages: {} };

  const writes = [];
  const visited = new Set();
  const queue = [{ name: rootParsed.name, version: rootParsed.version, depth: 0, direct: true }];
  const installed = [];
  let totalBytes = 0;

  while (queue.length > 0 && installed.length < maxPackages) {
    const next = queue.shift();
    if (!next || visited.has(next.name)) continue;
    visited.add(next.name);
    if (!next.direct && lock.packages?.[`node_modules/${next.name}`]) continue;

    const lookupVer = normalizeNpmRange(next.version);
    onProgress(`Resolving npm:${next.name}@${lookupVer}…`);
    let metaRes = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(next.name)}/${encodeURIComponent(lookupVer)}`);
    if (!metaRes.ok && lookupVer !== 'latest') {
      metaRes = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(next.name)}/latest`);
    }
    if (!metaRes.ok) {
      if (next.direct) throw new Error(`npm registry returned ${metaRes.status} for ${next.name}@${next.version}`);
      continue;
    }
    const meta = await metaRes.json();
    const resolvedVersion = meta.version || lookupVer;
    const tarballUrl = meta.dist?.tarball;
    if (!tarballUrl) {
      if (next.direct) throw new Error(`No tarball URL in registry response for ${next.name}@${resolvedVersion}`);
      continue;
    }

    onProgress(`Downloading ${next.name}@${resolvedVersion}…`);
    const tgzRes = await fetchImpl(tarballUrl);
    if (!tgzRes.ok) {
      if (next.direct) throw new Error(`Failed downloading tarball (${tgzRes.status})`);
      continue;
    }
    const tgzBytes = new Uint8Array(await tgzRes.arrayBuffer());
    const tarBytes = await decompressStream(tgzBytes, 'gzip');
    const rawEntries = parseTar(tarBytes);

    const baseDir = `${rootTarget}/node_modules/${next.name}`;
    const filePaths = new Set();
    let pkgBytes = 0;
    let pkgFiles = 0;

    for (const item of rawEntries) {
      const rel = item.name.replace(/^[^/]+\//u, '');
      if (!isUsefulNpmFile(rel)) continue;
      if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
      if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
      totalBytes += item.bytes.byteLength;
      pkgBytes += item.bytes.byteLength;
      pkgFiles++;
      filePaths.add(rel);
      writes.push({
        path: `${baseDir}/${rel}`,
        text: TEXT_DECODER.decode(item.bytes),
        mediaType: rel.endsWith('.json') ? 'application/json' : 'text/javascript',
      });
    }
    if (pkgFiles === 0 && next.direct) {
      throw new Error(`No usable JS/ESM files found inside ${next.name}@${resolvedVersion}`);
    }

    const entryRel = resolveNpmEntry(meta, filePaths);
    const entryMountPath = entryRel ? `/mnt${baseDir}/${entryRel}` : null;
    if (entryMountPath) existingMap[next.name] = entryMountPath;
    if (next.direct) {
      pkgJson.dependencies = { ...(pkgJson.dependencies ?? {}), [next.name]: `^${resolvedVersion}` };
    }
    lock.packages = {
      ...(lock.packages ?? {}),
      [`node_modules/${next.name}`]: {
        version: resolvedVersion,
        resolved: tarballUrl,
        integrity: meta.dist?.integrity ?? null,
        entry: entryRel,
      },
    };
    installed.push({
      name: next.name,
      version: resolvedVersion,
      entry: entryMountPath,
      bytes: pkgBytes,
      integrity: meta.dist?.integrity ?? null,
      direct: next.direct,
    });

    if (next.depth < maxDepth && meta.dependencies && typeof meta.dependencies === 'object') {
      for (const [depName, depRange] of Object.entries(meta.dependencies)) {
        if (!visited.has(depName)) {
          queue.push({ name: depName, version: String(depRange), depth: next.depth + 1, direct: false });
        }
      }
    }
  }

  writes.push({ ...mapBase, path: mapPath, text: `${JSON.stringify(existingMap, null, 2)}\n`, mediaType: 'application/json' });
  writes.push({ ...pkgBase, path: pkgJsonPath, text: `${JSON.stringify(pkgJson, null, 2)}\n`, mediaType: 'application/json' });
  writes.push({ ...lockBase, path: lockPath, text: `${JSON.stringify(lock, null, 2)}\n`, mediaType: 'application/json' });

  onProgress(`Committing ${writes.length} files (${installed.length} pkg) to CAS VFS…`);
  await os.writeFiles(writes,{push:true});
  const primary = installed[0];
  return {
    name: primary.name,
    version: primary.version,
    entry: primary.entry,
    fileCount: writes.length,
    totalBytes,
    integrity: primary.integrity,
    transitive: installed.slice(1).map(p => `${p.name}@${p.version}`),
  };
}

/** Install all dependencies declared in `${targetDir}/package.json`. */
export async function installNpmFromManifest(os, { targetDir = '/shared', onProgress = () => {}, fetchImpl = globalThis.fetch } = {}) {
  const pkgPath = `${targetDir.replace(/\/+$/u, '')}/package.json`;
  const text = await os.file(pkgPath).readText();
  if (!text) throw new Error(`No ${pkgPath} found. Run \`npm install <pkg>\` first.`);
  const parsed = JSON.parse(text);
  const deps = Object.entries(parsed.dependencies ?? {});
  if (deps.length === 0) return { installed: [], message: 'No dependencies declared in package.json.' };
  const results = [];
  for (const [name, ver] of deps) {
    results.push(await installNpmPackage(os, `${name}@${normalizeNpmRange(ver)}`, { targetDir, onProgress, fetchImpl }));
  }
  return { installed: results };
}

// ── 2. PyPI (pure-Python wheels) with SHA-256 verification & transitive deps ──

function parsePipSpec(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Package name required (e.g. tabulate or markdown==3.7)');
  const m = /^([A-Za-z0-9._-]+)(?:==([^\s;]+))?/u.exec(clean);
  if (!m) throw new Error(`Invalid PyPI package spec: ${clean}`);
  return { name: m[1], version: m[2] ?? null };
}

function parseUnconditionalRequiresDist(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    // Skip optional extras or platform-gated markers
    if (s.includes('extra ==') || s.includes('extra==') || s.includes('sys_platform') || s.includes('platform_system')) continue;
    const base = s.split(';')[0].trim();
    const m = /^([A-Za-z0-9._-]+)/u.exec(base);
    if (m) out.push(m[1]);
  }
  return out;
}

const PY_STD_SHIMS = Object.freeze([
  ['__future__.py', 'division = print_function = absolute_import = unicode_literals = annotations = with_statement = generators = nested_scopes = None\n'],
  ['math.py', [
    'pi = 3.141592653589793',
    'e = 2.718281828459045',
    'inf = float("inf")',
    'nan = float("nan")',
    'def isnan(x): return x != x',
    'def isinf(x): return x == inf or x == -inf',
    'def isfinite(x): return not isnan(x) and not isinf(x)',
    'def floor(x): i = int(x); return i - 1 if x < i else i',
    'def ceil(x): i = int(x); return i + 1 if x > i else i',
    'def fabs(x): return float(-x if x < 0 else x)',
    'def sqrt(x): return x ** 0.5',
    'def pow(x, y): return float(x) ** float(y)',
    'def trunc(x): return int(x)',
    '',
  ].join('\n')],
  ['functools.py', 'from _functools import *\ndef wraps(fn):\n    def dec(f): return f\n    return dec\n'],
  ['operator.py', 'from _operator import *\n'],
  ['io.py', 'from _io import *\n'],
  ['os.py', 'import posix as _p\nfrom posix import *\nenviron = getattr(_p, "environ", {})\nsep = "/"\nlinesep = "\\n"\ndef getenv(k, d=None): return environ.get(k, d)\n'],
]);

/**
 * Install a pure-Python wheel (`py3-none-any.whl`) and bounded unconditional transitive
 * pure-Python wheels from PyPI into Chronolog CAS VFS under `${targetDir}/.venv/site-packages/`
 * with SHA-256 verification and `requirements.lock` pinning.
 */
export async function installPypiPackage(os, spec, {
  targetDir = '/shared',
  maxDepth = 2,
  maxPackages = 8,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const rootTarget = targetDir.replace(/\/+$/u, '');
  const siteDir = `${rootTarget}/.venv/site-packages`;
  const lockPath = `${rootTarget}/requirements.lock`;
  const lockBase = await os.file(lockPath).readSnapshot();
  const existingLock = lockBase.text;
  const lockEntries = new Map();
  for (const line of (existingLock ?? '').split('\n')) {
    const clean = line.trim();
    const m = /^([A-Za-z0-9._-]+)==([^\s#]+)/u.exec(clean);
    if (m) lockEntries.set(m[1].toLowerCase(), clean);
  }

  const rootParsed = parsePipSpec(spec);
  const writes = [];
  const visited = new Set();
  const queue = [{ ...rootParsed, depth: 0, direct: true }];
  const installed = [];
  let totalBytes = 0;

  while (queue.length > 0 && installed.length < maxPackages) {
    const next = queue.shift();
    if (!next) continue;
    const key = next.name.toLowerCase().replace(/_/gu, '-');
    if (visited.has(key)) continue;
    visited.add(key);
    if (!next.direct && lockEntries.has(key)) continue;

    onProgress(`Resolving pypi:${next.name}${next.version ? `==${next.version}` : ''}…`);
    const url = next.version
      ? `https://pypi.org/pypi/${encodeURIComponent(next.name)}/${encodeURIComponent(next.version)}/json`
      : `https://pypi.org/pypi/${encodeURIComponent(next.name)}/json`;
    const metaRes = await fetchImpl(url);
    if (!metaRes.ok) {
      if (next.direct) throw new Error(`PyPI returned ${metaRes.status} for ${next.name}`);
      continue;
    }
    const meta = await metaRes.json();
    const resolvedVersion = meta.info?.version ?? next.version ?? 'latest';
    const urls = Array.isArray(meta.urls) ? meta.urls : [];
    const wheel = urls.find(u => u.packagetype === 'bdist_wheel' && /none-any\.whl$/u.test(u.filename))
      ?? urls.find(u => u.packagetype === 'bdist_wheel' && u.filename.endsWith('.whl'));
    if (!wheel) {
      if (next.direct) throw new Error(`No pure-Python wheel (none-any.whl) available for ${next.name}@${resolvedVersion}`);
      continue;
    }

    onProgress(`Downloading & verifying ${wheel.filename}…`);
    const whlRes = await fetchImpl(wheel.url);
    if (!whlRes.ok) {
      if (next.direct) throw new Error(`Failed downloading wheel (${whlRes.status})`);
      continue;
    }
    const whlBytes = new Uint8Array(await whlRes.arrayBuffer());
    const actualSha = await sha256Hex(whlBytes);
    const expectedSha = wheel.digests?.sha256?.toLowerCase() ?? null;
    if (expectedSha && actualSha !== expectedSha) {
      throw new Error(`PyPI SHA-256 mismatch for ${wheel.filename}: expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}`);
    }

    const extracted = await parseZip(whlBytes);
    let pkgFiles = 0;
    for (const item of extracted) {
      if (!item.name || item.name.includes('..') || item.name.startsWith('/')) continue;
      if (/\.dist-info\/(?:RECORD|WHEEL|INSTALLER)$/u.test(item.name)) continue;
      if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
      if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
      totalBytes += item.bytes.byteLength;
      pkgFiles++;
      const isText = /\.(?:py|txt|md|json|cfg|ini|toml|html|css|js|rst)$/iu.test(item.name) || item.name.endsWith('METADATA');
      writes.push(isText
        ? { path: `${siteDir}/${item.name}`, text: TEXT_DECODER.decode(item.bytes), mediaType: 'text/plain' }
        : { path: `${siteDir}/${item.name}`, bytes: item.bytes, mediaType: 'application/octet-stream' });
    }
    if (pkgFiles === 0 && next.direct) throw new Error(`No files extracted from ${wheel.filename}`);

    lockEntries.set(key, `${next.name}==${resolvedVersion} # sha256:${actualSha.slice(0, 16)}`);
    installed.push({ name: next.name, version: resolvedVersion, wheel: wheel.filename, sha256: actualSha, direct: next.direct });

    if (next.depth < maxDepth) {
      for (const dep of parseUnconditionalRequiresDist(meta.info?.requires_dist)) {
        const depKey = dep.toLowerCase().replace(/_/gu, '-');
        if (!visited.has(depKey)) queue.push({ name: dep, version: null, depth: next.depth + 1, direct: false });
      }
    }
  }

  for (const [fname, text] of PY_STD_SHIMS) {
    writes.push({ path: `${siteDir}/${fname}`, text, mediaType: 'text/plain' });
  }
  const sortedLock = [...lockEntries.values()].sort();
  writes.push({ ...lockBase, path: lockPath, text: `${sortedLock.join('\n')}\n`, mediaType: 'text/plain' });

  onProgress(`Committing ${writes.length} files (${installed.length} wheel) to CAS VFS…`);
  await os.writeFiles(writes,{push:true});
  const primary = installed[0];
  return {
    name: primary.name,
    version: primary.version,
    wheel: primary.wheel,
    sitePackages: `/mnt${siteDir}`,
    fileCount: writes.length,
    totalBytes,
    sha256: primary.sha256,
    transitive: installed.slice(1).map(p => `${p.name}==${p.version}`),
  };
}

/** Install all packages listed in a `requirements.txt` / `requirements.lock` file on VFS. */
export async function installPypiFromRequirements(os, reqPath = '/shared/requirements.txt', {
  targetDir = '/shared',
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanPath = reqPath.startsWith('/mnt/') ? reqPath.slice(4) : reqPath;
  const text = await os.file(cleanPath).readText();
  if (!text) throw new Error(`Requirements file not found: ${cleanPath}`);
  const specs = text
    .split('\n')
    .map(l => l.split('#')[0].trim())
    .filter(l => l && !l.startsWith('-'));
  if (specs.length === 0) return { installed: [] };
  const installed = [];
  for (const spec of specs) {
    installed.push(await installPypiPackage(os, spec, { targetDir, onProgress, fetchImpl }));
  }
  return { installed };
}

// ── 3. Rust / Cargo (crates.io FOD vendoring into /shared/vendor) ──────────

export function cratesIndexPath(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/u.test(lower)) throw new Error(`Invalid Cargo crate name: ${name}`);
  if (lower.length === 1) return `1/${lower}`;
  if (lower.length === 2) return `2/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

function parseCargoSpec(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Crate name required (e.g. itoa, ryu@1.0.20, or fastrand)');
  const at = clean.indexOf('@');
  const name = (at > 0 ? clean.slice(0, at) : clean).trim();
  const version = at > 0 ? clean.slice(at + 1).trim() : null;
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(name)) throw new Error(`Invalid Cargo crate spec: ${clean}`);
  return { name, version };
}

async function resolveCrateIndexEntry(name, version, fetchImpl) {
  const idxPath = cratesIndexPath(name);
  const ghUrl = `https://raw.githubusercontent.com/rust-lang/crates.io-index/master/${idxPath}`;
  const res = await fetchImpl(ghUrl).catch(() => null);
  if (res && res.ok) {
    const lines = (await res.text())
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    const active = lines.filter(e => !e.yanked);
    const picked = version
      ? (active.find(e => e.vers === version) ?? lines.find(e => e.vers === version))
      : (active.filter(e => !e.vers.includes('-')).at(-1) ?? active.at(-1) ?? lines.at(-1));
    if (picked) {
      return {
        name: picked.name,
        version: picked.vers,
        cksum: picked.cksum ?? null,
        deps: Array.isArray(picked.deps) ? picked.deps : [],
      };
    }
  }
  // Fallback to crates.io REST API
  const apiRes = await fetchImpl(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`);
  if (!apiRes.ok) throw new Error(`crates.io returned ${apiRes.status} for ${name}`);
  const data = await apiRes.json();
  const versions = Array.isArray(data.versions) ? data.versions : [];
  const picked = version
    ? versions.find(v => v.num === version)
    : (versions.find(v => !v.yanked && !String(v.num).includes('-')) ?? versions[0]);
  if (!picked) throw new Error(`No matching version found for crate ${name}`);
  return {
    name: data.crate?.name ?? name,
    version: picked.num,
    cksum: picked.checksum ?? null,
    deps: [],
  };
}

function upsertCargoTomlDep(tomlText, name, version) {
  const base = tomlText && tomlText.trim()
    ? tomlText
    : [
        '[package]',
        'name = "chronolog-sandbox-app"',
        'version = "0.1.0"',
        'edition = "2021"',
        '',
        '[lib]',
        'crate-type = ["cdylib"]',
        '',
        '[dependencies]',
        '',
      ].join('\n');
  const depLine = `${name} = "${version}"`;
  const existingRe = new RegExp(`^${name.replace(/[-]/gu, '[-]')}\\s*=.*$`, 'mu');
  if (existingRe.test(base)) return base.replace(existingRe, depLine);
  if (/^\[dependencies\]/mu.test(base)) {
    return base.replace(/^\[dependencies\]\s*$/mu, `[dependencies]\n${depLine}`);
  }
  return `${base.trimEnd()}\n\n[dependencies]\n${depLine}\n`;
}

function buildCargoLock(entries) {
  const sorted = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const blocks = [
    '# This file is automatically @generated by Chronolog Cargo FOD vendorer.',
    'version = 3',
    '',
  ];
  for (const e of sorted) {
    blocks.push('[[package]]');
    blocks.push(`name = ${JSON.stringify(e.name)}`);
    blocks.push(`version = ${JSON.stringify(e.version)}`);
    blocks.push('source = "registry+https://github.com/rust-lang/crates.io-index"');
    if (e.cksum) blocks.push(`checksum = ${JSON.stringify(e.cksum)}`);
    if (e.deps?.length) {
      blocks.push('dependencies = [');
      for (const d of [...new Set(e.deps)].sort()) blocks.push(` ${JSON.stringify(d)},`);
      blocks.push(']');
    }
    blocks.push('');
  }
  return blocks.join('\n');
}

function parseCargoLockPackages(lockText) {
  const map = new Map();
  if (!lockText) return map;
  const parts = lockText.split('[[package]]').slice(1);
  for (const part of parts) {
    const name = /name\s*=\s*"([^"]+)"/u.exec(part)?.[1];
    const version = /version\s*=\s*"([^"]+)"/u.exec(part)?.[1];
    const cksum = /checksum\s*=\s*"([^"]+)"/u.exec(part)?.[1] ?? null;
    if (name && version) map.set(`${name}@${version}`, { name, version, cksum, deps: [] });
  }
  return map;
}

const VENDORED_CARGO_CONFIG = [
  '# Offline Nix/CAS vendored crates configuration (generated by Chronolog OS)',
  '[source.crates-io]',
  'replace-with = "vendored-sources"',
  '',
  '[source.vendored-sources]',
  'directory = "vendor"',
  '',
  '[build]',
  'target = "wasm32-wasip1"',
  '',
].join('\n');

/**
 * Fetch and vendor a Rust crate (plus bounded normal transitive dependencies) from crates.io
 * into `${targetDir}/vendor/<name>-<version>/`, verifying exact SHA-256 checksums (Nix FOD),
 * and updating `Cargo.toml`, `Cargo.lock`, and `.cargo/config.toml` inside shared CAS VFS.
 */
export async function installCargoCrate(os, spec, {
  targetDir = '/shared',
  maxDepth = 3,
  maxPackages = 12,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const rootTarget = targetDir.replace(/\/+$/u, '');
  const rootParsed = parseCargoSpec(spec);
  const cargoTomlPath = `${rootTarget}/Cargo.toml`;
  const cargoLockPath = `${rootTarget}/Cargo.lock`;
  const cargoConfigPath = `${rootTarget}/.cargo/config.toml`;

  const tomlBase = await os.file(cargoTomlPath).readSnapshot();
  const lockBase = await os.file(cargoLockPath).readSnapshot();
  let cargoToml = tomlBase.text ?? '';
  const existingLock = lockBase.text ?? '';
  const lockMap = parseCargoLockPackages(existingLock);

  const writes = [];
  const visited = new Set();
  const queue = [{ ...rootParsed, depth: 0, direct: true }];
  const installed = [];
  let totalBytes = 0;

  while (queue.length > 0 && installed.length < maxPackages) {
    const next = queue.shift();
    if (!next) continue;
    const key = next.name.toLowerCase();
    if (visited.has(key)) continue;
    visited.add(key);

    onProgress(`Resolving crate:${next.name}${next.version ? `@${next.version}` : ''}…`);
    const resolved = await resolveCrateIndexEntry(next.name, next.version, fetchImpl);
    const lockKey = `${resolved.name}@${resolved.version}`;
    if (!next.direct && lockMap.has(lockKey)) continue;

    const dlUrl = `https://static.crates.io/crates/${encodeURIComponent(resolved.name)}/${encodeURIComponent(resolved.name)}-${encodeURIComponent(resolved.version)}.crate`;
    onProgress(`Downloading & SHA-256 verifying ${resolved.name}-${resolved.version}.crate…`);
    const dlRes = await fetchImpl(dlUrl);
    if (!dlRes.ok) {
      if (next.direct) throw new Error(`Failed downloading ${resolved.name}@${resolved.version} (${dlRes.status})`);
      continue;
    }
    const gzBytes = new Uint8Array(await dlRes.arrayBuffer());
    const actualSha = await sha256Hex(gzBytes);
    if (resolved.cksum && actualSha !== resolved.cksum.toLowerCase()) {
      throw new Error(`Crate SHA-256 mismatch for ${resolved.name}@${resolved.version}: expected ${resolved.cksum.slice(0, 12)}, got ${actualSha.slice(0, 12)}`);
    }

    const tarBytes = await decompressStream(gzBytes, 'gzip');
    const rawEntries = parseTar(tarBytes);
    const crateDir = `${rootTarget}/vendor/${resolved.name}-${resolved.version}`;
    let crateFiles = 0;

    for (const item of rawEntries) {
      const rel = item.name.replace(/^[^/]+\//u, '');
      if (!rel || rel.includes('..') || rel.startsWith('/')) continue;
      if (/\.(?:png|jpg|gif|pdf|zip|wasm|bin|o|a)$/iu.test(rel)) continue;
      if (/^(?:benches|tests|examples)\//iu.test(rel)) continue;
      if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
      if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
      totalBytes += item.bytes.byteLength;
      crateFiles++;
      writes.push({
        path: `${crateDir}/${rel}`,
        text: TEXT_DECODER.decode(item.bytes),
        mediaType: rel.endsWith('.rs') ? 'text/plain' : 'text/plain',
      });
    }
    if (crateFiles === 0 && next.direct) {
      throw new Error(`No source files extracted from ${resolved.name}@${resolved.version}`);
    }
    writes.push({
      path: `${crateDir}/.cargo-checksum.json`,
      text: `${JSON.stringify({ files: {}, package: actualSha })}\n`,
      mediaType: 'application/json',
    });

    const normalDeps = (resolved.deps ?? [])
      .filter(d => (!d.kind || d.kind === 'normal') && !d.optional && !d.target)
      .map(d => d.package || d.name);

    lockMap.set(lockKey, { name: resolved.name, version: resolved.version, cksum: actualSha, deps: normalDeps });
    if (next.direct) {
      cargoToml = upsertCargoTomlDep(cargoToml, resolved.name, resolved.version);
    }
    installed.push({
      name: resolved.name,
      version: resolved.version,
      sha256: actualSha,
      vendorDir: `/mnt${crateDir}`,
      direct: next.direct,
    });

    if (next.depth < maxDepth) {
      for (const depName of normalDeps) {
        if (!visited.has(depName.toLowerCase())) {
          queue.push({ name: depName, version: null, depth: next.depth + 1, direct: false });
        }
      }
    }
  }

  writes.push({ ...tomlBase, path: cargoTomlPath, text: cargoToml, mediaType: 'text/plain' });
  writes.push({ ...lockBase, path: cargoLockPath, text: buildCargoLock(lockMap), mediaType: 'text/plain' });
  writes.push({ path: cargoConfigPath, text: VENDORED_CARGO_CONFIG, mediaType: 'text/plain' });

  onProgress(`Committing ${writes.length} files (${installed.length} crates) to CAS VFS…`);
  await os.writeFiles(writes,{push:true});
  const primary = installed[0];
  return {
    name: primary.name,
    version: primary.version,
    sha256: primary.sha256,
    vendorDir: primary.vendorDir,
    fileCount: writes.length,
    totalBytes,
    transitive: installed.slice(1).map(p => `${p.name}@${p.version}`),
  };
}

/** Vendor all crates declared under `[dependencies]` in `${targetDir}/Cargo.toml`. */
export async function installCargoFromManifest(os, {
  targetDir = '/shared',
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const tomlPath = `${targetDir.replace(/\/+$/u, '')}/Cargo.toml`;
  const text = await os.file(tomlPath).readText();
  if (!text) throw new Error(`No ${tomlPath} found. Run \`cargo add <crate>\` first.`);
  const section = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/u.exec(text)?.[1] ?? '';
  const specs = [];
  for (const line of section.split('\n')) {
    const clean = line.split('#')[0].trim();
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*"([^"]+)"/u.exec(clean);
    if (m) {
      const ver = /^[~^=]?(\d+\.\d+\.\d+)$/u.exec(m[2])?.[1] ?? null;
      specs.push(ver ? `${m[1]}@${ver}` : m[1]);
    }
  }
  if (specs.length === 0) return { installed: [] };
  const installed = [];
  for (const s of specs) {
    installed.push(await installCargoCrate(os, s, { targetDir, onProgress, fetchImpl }));
  }
  return { installed };
}

// ── 4. `chronolog/registry` releases and the kit's pinned catalog ──
//
// Which binaries this workspace installs:
// - a catalog entry whose bytes the kit pins by SHA-256 (`casRef`): trusted as the kit is, the
//   bytes are checked against that digest;
// - a release from a `chronolog/registry` log: only if Chronolog OS's `verifyRelease` accepts it under
//   the workspace's `releaseTrust` (listed publisher keys, unrevoked, a quorum of listed builders who
//   rebuilt the same recipe);
// - anything else: no binary; a recipe is exported to build locally.

export { verifyRelease };

/** The workspace's release trust: `/shared/chronolog.env.json` `releaseTrust`, else nothing trusted. */
export async function readEnvReleaseTrust(os) {
  const none = { publishers: [], builders: [], quorum: 1 };
  const text = await os?.file?.('/shared/chronolog.env.json')?.readText?.().catch(() => null);
  if (!text) return none;
  try {
    const trust = JSON.parse(text)?.releaseTrust;
    const keys = value => (Array.isArray(value) ? value.map(k => String(k).trim().toLowerCase()).filter(Boolean) : []);
    const quorum = Number.isSafeInteger(trust?.quorum) && trust.quorum >= 0 ? trust.quorum : 1;
    return { publishers: keys(trust?.publishers), builders: keys(trust?.builders), quorum };
  } catch {
    return none;
  }
}

const PINNED_REF = /^cas:sha256-[0-9a-f]{64}$/u;

/**
 * Whether `info` (a catalog entry, or a settled `chronolog/registry` release with `pkgRef`) may be
 * installed as a binary under `trust` ({ publishers, builders, quorum }). Returns
 * `{ allowed, reason, builders? }`.
 */
export function packageTrust(info, trust = { publishers: [], builders: [], quorum: 1 }) {
  if (!info) return { allowed: false, reason: 'release-missing' };
  if (info.installed) return { allowed: true, reason: 'installed' };
  if (typeof info.pkgRef === 'string') {
    const verdict = verifyRelease(info, trust);
    return { allowed: verdict.ok, reason: verdict.ok ? 'release-verified' : verdict.reason, builders: verdict.builders };
  }
  if (typeof info.casRef === 'string' && PINNED_REF.test(info.casRef)) return { allowed: true, reason: 'kit-pinned' };
  return { allowed: false, reason: 'unpinned' };
}

/**
 * The kit's catalog, built by `nix build .#wasi.*` (`packages/wasi-ports/registry-manifest.json`).
 * An entry with a `casRef` pins its bytes by SHA-256; they are served from the edge CAS cache
 * (`/_tendril/cas/sha256-<outputSha256>`) and checked against that digest. Entries without one
 * have no binary yet: installing them exports a recipe.
 */

export const REGISTRY_CATALOG = Object.freeze([
  { name: 'cmark', version: '0.31.2', category: 'Text', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 163_057, publisher: 'chronolog-official', nixpkgsAttr: 'cmark', description: 'Convert CommonMark Markdown to HTML (pkgsCross.wasi32)', sample: "echo '# Hello Chronolog' | cmark", drvHash: '7237f53c376ed7a47b851400bd858c31ecb9c0accd9d982f968db1f15b32b85a', outputSha256: '9206db4bd92b0897418c5c619d6da0ec69559e8c84fdd3458eaad47e2751f7a1', casRef: 'cas:sha256-9206db4bd92b0897418c5c619d6da0ec69559e8c84fdd3458eaad47e2751f7a1' },
  { name: 'xxd', version: '9.2.1252', category: 'Data', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 39_263, publisher: 'chronolog-official', nixpkgsAttr: 'xxd', description: 'Create and reverse hexadecimal dumps of binary data (pkgsCross.wasi32)', sample: "echo 'Hello Chronolog' | xxd", drvHash: '80ea272f0bba04d7d76bb90b45b8fa3e1445975b6194edf5929ff88fabe7a7fc', outputSha256: '1d0ed554782d215593e1483f1d089239d7f3dad1f9b8d6035d2669db393d9d0c', casRef: 'cas:sha256-1d0ed554782d215593e1483f1d089239d7f3dad1f9b8d6035d2669db393d9d0c' },
  { name: 'brotli', version: '1.2.1', category: 'Compression', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 789_804, publisher: 'chronolog-official', nixpkgsAttr: 'brotli', description: 'Compress and decompress files with Brotli (pkgsCross.wasi32)', sample: "echo 'Chronolog CAS' | brotli | brotli -d", drvHash: 'c2a6effb5e354d79f9c3d2c396419a611250ccbd852c8f1289d57fa51fc43541', outputSha256: '7cc24c054564aec58e58b794fd474a1de289ed60598e95c890adf41e9f295dbb', casRef: 'cas:sha256-7cc24c054564aec58e58b794fd474a1de289ed60598e95c890adf41e9f295dbb' },
  { name: 'resvg', version: '0.1.0', category: 'Graphics', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 2_051_416, publisher: 'chronolog-official', nixpkgsAttr: 'resvg', description: 'Deterministic SVG → PNG rasterizer in pure Rust WASI', sample: 'resvg --version', drvHash: '2d91a4311f1107b4f15e91db1d72657c3ef62aa49e065521ef4c040840e80095', outputSha256: '69d28e820ce4abc84b139053cafacf5b0025d065f22bc3829bac9556cee01b47', casRef: 'cas:sha256-69d28e820ce4abc84b139053cafacf5b0025d065f22bc3829bac9556cee01b47' },
  { name: 'wcc', version: '0.1.0', category: 'Development', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 348_158, publisher: 'chronolog-official', nixpkgsAttr: 'wcc', description: 'Self-hosted C99 → WebAssembly compiler + wcc.lib.zip sysroot', sample: 'wcc --help', drvHash: 'e97a0493a5121eb20b00df818f034f376ce0da1eaa6292402169d3d0d3dd8dd2', outputSha256: '606e6bf8329cdaf027cec26035f66e94e27cbfe1316fc84dabb6a0d990722448', casRef: 'cas:sha256-606e6bf8329cdaf027cec26035f66e94e27cbfe1316fc84dabb6a0d990722448' },
  { name: 'wasm-tools', version: '0.1.0', category: 'Development', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 1_110_893, publisher: 'chronolog-official', nixpkgsAttr: 'wasm-tools', description: 'Compile WAT, print WebAssembly modules and validate binaries', sample: 'wasm-tools --version', drvHash: 'cf45b358c39328d0530ce5c28f95099674c2b9fcaf5105df51dd427bd7c3609b', outputSha256: 'c160ee9a8ab5281e957004aeba4e22289c6322d3c2bc942037795a138eb58856', casRef: 'cas:sha256-c160ee9a8ab5281e957004aeba4e22289c6322d3c2bc942037795a138eb58856' },
  { name: 'jq', version: '0.1.0', category: 'Data', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 853_148, publisher: 'chronolog-official', nixpkgsAttr: 'jq', description: 'Filter and transform JSON using jq expressions with jaq', sample: "echo '{\"n\":6}' | jq '.n * 7'", drvHash: 'f07703e02328630e49e1f9e56b56cca0d0de584f18c765c4f2d3b8fdf87c1ca6', outputSha256: 'af77299c27c796aca9f887b181f9495a5af8f6942ab46751ee8877a0db94a0af', casRef: 'cas:sha256-af77299c27c796aca9f887b181f9495a5af8f6942ab46751ee8877a0db94a0af' },
  { name: 'rg', version: '0.1.0', category: 'Search', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 482_745, publisher: 'chronolog-official', nixpkgsAttr: 'rg', description: 'Fast line-oriented recursive regex search with .gitignore support', sample: 'rg Wasm /mnt/shared', drvHash: '4e585eec885fd4d5d1b9bb5b1208ea5f5f0338f8d7160fab40edb8cc7b52397f', outputSha256: 'e2ce3e86d8e04c3fe284036d1881fb8f0d76f394a621a44033b56c75f4b4f4de', casRef: 'cas:sha256-e2ce3e86d8e04c3fe284036d1881fb8f0d76f394a621a44033b56c75f4b4f4de' },
  { name: 'fd', version: '0.1.0', category: 'Search', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 464_289, publisher: 'chronolog-official', nixpkgsAttr: 'fd', description: 'Find files and directories by name, type, or extension', sample: 'fd . /mnt/shared', drvHash: '27bf9207e61d1b8afc09db0afa6a8b2e62b8e834aed95859a105216be8ee45e0', outputSha256: 'dab9e438a87347dcc5475d5c2cb889a33f5564ae6137722c7dee61cc22e81a8d', casRef: 'cas:sha256-dab9e438a87347dcc5475d5c2cb889a33f5564ae6137722c7dee61cc22e81a8d' },
  { name: 'js', version: '0.1.0', category: 'Languages', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 735_067, publisher: 'chronolog-official', nixpkgsAttr: 'c-tools', description: 'QuickJS-NG ES2024 JavaScript runtime + npm ESM resolver', sample: "js -e 'console.log(6 * 7)'", drvHash: '44b398d32b45b57b1613c833267fd9e8e05851b61ce64471c0980a32394228a3', outputSha256: '253a37bbbb00223f683b373d97e167996ea611e03d6475d2876ef9e7eb044607', casRef: 'cas:sha256-253a37bbbb00223f683b373d97e167996ea611e03d6475d2876ef9e7eb044607' },
  { name: 'py', version: '0.1.0', category: 'Languages', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 8_154_375, publisher: 'chronolog-official', nixpkgsAttr: 'default', description: 'RustPython 3.12 WASI runtime + PyPI wheel site-packages', sample: "py -c 'print(sum(range(10)))'", drvHash: '8f18851b8be2f5daa759485bb11d535214587c374ed0b74eee08ed07e2916ab1', outputSha256: 'a1106ba036e5edae1a48ca9729f32fa060cd74af9a40db3f080736866583a8ce', casRef: 'cas:sha256-a1106ba036e5edae1a48ca9729f32fa060cd74af9a40db3f080736866583a8ce' },
  { name: 'sqlite3', version: '3.55.0', category: 'Data', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 982_684, publisher: 'chronolog-official', nixpkgsAttr: 'c-tools', description: 'SQLite3 CLI + FTS5/JSON1 over CAS VFS', sample: 'sqlite3 :memory: "SELECT 6*7"', drvHash: '29b8bf5a6c57ee3d8431e8239b3eb9c6e25260a52477c837b5c67c067ead2747', outputSha256: '900c199391a4e60fff6c7496dd8cb616cb0ed909fec26312ee3b1098a44a005a', casRef: 'cas:sha256-900c199391a4e60fff6c7496dd8cb616cb0ed909fec26312ee3b1098a44a005a' },
  { name: 'tendril-build', version: '0.1.0', category: 'Development', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 2_079_722, publisher: 'chronolog-official', nixpkgsAttr: 'tendril-build', description: 'Check, transpile and bundle JS/TS/JSX with Oxc Wasm', sample: 'tendril-build --help', drvHash: '19f3fa6f74c1c77496face879d6e2156b6e8aabdb97d8a81e72fed0ea8a69266', outputSha256: 'dfff0bdd282175beddd180b5e5051cc341783c9b7a8005bdcc16427bce459bd5', casRef: 'cas:sha256-dfff0bdd282175beddd180b5e5051cc341783c9b7a8005bdcc16427bce459bd5' },
  { name: 'tree-sitter', version: '0.25.0', category: 'Development', abi: 'wasi-proc-v3', tier: 'A', sizeBytes: 4_379_028, publisher: 'chronolog-official', nixpkgsAttr: 'c-tools', description: 'Parse and query source code using Tree-sitter grammars', sample: "echo 'fn main() {}' | tree-sitter check --lang rs", drvHash: '3f7e9b5a61c194fd3e2fac31e0c401f2e20600ad0e42680dcc0e31ff58854b98', outputSha256: 'b684460f1a4f857aff608a3e29c141947833d7bf9c60bf066d34d28e80b54f62', casRef: 'cas:sha256-b684460f1a4f857aff608a3e29c141947833d7bf9c60bf066d34d28e80b54f62' },
  { name: 'typst', version: '0.13.1', category: 'Graphics', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 6_800_000, publisher: 'chronolog-official', nixpkgsAttr: 'typst', description: 'Modern markup-based typesetting engine (PDF/SVG/PNG)', sample: 'typst --version', drvHash: 'drv-typst-0.13.1', outputSha256: 'wasi-typst-0.13.1' },
  { name: 'biome', version: '1.9.4', category: 'Development', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 5_200_000, publisher: 'chronolog-official', nixpkgsAttr: 'biome', description: 'Fast JS/TS/JSON/CSS formatter & linter (WASI)', sample: 'biome --version', drvHash: 'drv-biome-1.9.4', outputSha256: 'wasi-biome-1.9.4' },
  { name: 'ruff', version: '0.11.0', category: 'Development', abi: 'wasi-proc-v3', tier: 'B', sizeBytes: 6_400_000, publisher: 'chronolog-official', nixpkgsAttr: 'ruff', description: 'Ultra-fast Python linter & formatter (WASI)', sample: 'ruff --version', drvHash: 'drv-ruff-0.11.0', outputSha256: 'wasi-ruff-0.11.0' },
]);

export function searchRegistryPackages(query = '', {
  catalog = REGISTRY_CATALOG,
  registryEntries = [],
  category = 'All',
  installedPackages = {},
} = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/u).filter(Boolean) : [];
  const cat = String(category ?? 'All');
  const merged = new Map();
  for (const item of catalog) merged.set(item.name.toLowerCase(), item);
  for (const live of Array.isArray(registryEntries) ? registryEntries : []) {
    if (live?.name) merged.set(String(live.name).toLowerCase(), { ...merged.get(String(live.name).toLowerCase()), ...live });
  }
  // Dynamically surface any workspace-installed `/pkg/*` packages not already in the static catalog.
  for (const [name, entry] of Object.entries(installedPackages ?? {})) {
    const key = name.toLowerCase();
    if (!merged.has(key)) {
      const ref = typeof entry === 'string' ? entry : (entry?.ref ?? entry?.descriptorRef ?? entry?.hash ?? null);
      merged.set(key, {
        name,
        version: 'workspace',
        category: 'Workspace',
        abi: 'wasi-proc-v3',
        tier: 'A',
        sizeBytes: entry?.bytes ?? null,
        publisher: 'workspace-local',
        description: entry?.description ?? 'Installed /pkg/* wasm32-wasip1 binary pinned on this OS log',
        sample: `${name} --help`,
        casRef: ref,
      });
    }
  }
  const results = [];
  for (const item of merged.values()) {
    if (cat !== 'All' && item.category !== cat) continue;
    const installedEntry = installedPackages?.[item.name] ?? null;
    const installed = Boolean(installedEntry);
    const haystack = `${item.name} ${item.category} ${item.description} ${item.nixpkgsAttr ?? ''} ${item.publisher ?? ''} ${item.abi ?? ''}`.toLowerCase();
    let score = 1;
    if (terms.length > 0) {
      let matched = true;
      score = 0;
      for (const term of terms) {
        if (!haystack.includes(term)) { matched = false; break; }
        if (item.name.toLowerCase() === term) score += 100;
        else if (item.name.toLowerCase().startsWith(term)) score += 40;
        else if ((item.nixpkgsAttr ?? '').toLowerCase().includes(term)) score += 20;
        else score += 10;
      }
      if (!matched) continue;
    }
    const ref = typeof installedEntry === 'string'
      ? installedEntry
      : (installedEntry?.ref ?? installedEntry?.descriptorRef ?? installedEntry?.hash ?? item.casRef ?? null);
    results.push({ ...item, installed, installedLocally: installed, installedRef: ref, score });
  }
  results.sort((a, b) => (b.score - a.score) || Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
  return results;
}

export function getRegistryPackageInfo(name, { catalog = REGISTRY_CATALOG, installedPackages = {} } = {}) {
  const clean = String(name ?? '').trim().toLowerCase().replace(/^\/pkg\//u, '');
  const found = catalog.find(item => item.name.toLowerCase() === clean || (item.nixpkgsAttr ?? '').toLowerCase() === clean);
  const installedEntry = installedPackages?.[found?.name ?? clean] ?? null;
  if (!found && !installedEntry) return null;
  const base = found ?? {
    name: clean,
    version: 'pinned',
    category: 'Workspace',
    abi: 'wasi-proc-v3',
    tier: 'A',
    sizeBytes: null,
    publisher: 'workspace-local',
    description: 'Workspace-installed /pkg/* wasm32-wasip1 tool',
    sample: `${clean} --help`,
  };
  return {
    ...base,
    installed: Boolean(installedEntry),
    installedLocally: Boolean(installedEntry),
    installedRef: typeof installedEntry === 'string'
      ? installedEntry
      : (installedEntry?.ref ?? installedEntry?.descriptorRef ?? installedEntry?.hash ?? null),
  };
}

/** Save a port recipe in the workspace. It never schedules a host command. */
export async function exportNixpkgsPort(os, rawAttr) {
  const clean = String(rawAttr ?? '').trim().replace(/^nixpkgs#/u, '').replace(/^wasi\./u, '');
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,43}$/u.test(clean)) {
    throw new Error(`Invalid nixpkgs attribute "${rawAttr}". Example: pkg port nixpkgs#cmark`);
  }
  const name = clean.toLowerCase();
  const drv = {
    format: 'tendriller/port-recipe/v1',
    name,
    title: `${name} (nixpkgs#wasi.${clean})`,
    kind: 'wasi-cli',
    language: 'nix',
    nixpkgsAttr: clean,
    flakeTarget: `.#wasi.${clean}`,
    abi: 'wasi-proc-v3',
  };
  const drvText = `${JSON.stringify(drv, null, 2)}\n`;
  const drvHash = await sha256Hex(new TextEncoder().encode(drvText));
  const drvPath = `/shared/builds/${drvHash}/${name}.drv.json`;
  const changed = await stageOutputs(os,[{path:drvPath,text:drvText,mediaType:'application/json'}]);
  return { drv, drvHash, drvPath, reused:changed === 0 };
}

/**
 * Install a package into `/pkg/<name>`. Already pinned in the OS log: returns at once. A binary the
 * kit pins by digest is fetched from the edge cache and checked; anything without a trusted binary
 * (`packageTrust`) gets a Nix WASI recipe exported instead. Releases from a `chronolog/registry`
 * log install through Chronolog OS's `installFromRegistry(..., { trust })`.
 */
export async function installRegistryPackage(os, name, {
  installedPackages = {},
  trust = null,
  casBaseUrl = '/_tendril/cas',
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
} = {}) {
  const info = getRegistryPackageInfo(name, { installedPackages });
  if (!info) throw new Error(`Package "${name}" not found in chronolog/registry. Try \`pkg search ${name}\` or \`pkg port nixpkgs#${name}\`.`);
  const verdict = packageTrust(info, trust ?? await readEnvReleaseTrust(os));
  if (info.installed) {
    return { status: 'installed', name: info.name, ref: info.installedRef, verdict };
  }
  // A binary the kit pins by digest: fetch it from the edge cache and check it.
  if (verdict.allowed && typeof info.casRef === 'string' && PINNED_REF.test(info.casRef)) {
    const hex = info.casRef.slice('cas:sha256-'.length);
    onProgress(`Fetching immutable CAS chunk ${info.casRef.slice(0, 22)}…`);
    const resp = await fetchImpl(`${casBaseUrl.replace(/\/+$/u, '')}/sha256-${hex}`);
    if (resp.ok) {
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const actual = await sha256Hex(bytes);
      if (actual !== hex) throw new Error(`CAS digest mismatch for ${info.name}: expected ${hex}, got ${actual}`);
      if (typeof os.installPackage === 'function') {
        await os.installPackage(info.name, { bytes, ref: info.casRef, abi: info.abi });
      } else {
        await os.file(`/shared/packages/wasi/${info.name}.wasm`).writeBytes(bytes);
      }
      return { status: 'installed', name: info.name, ref: info.casRef, bytes: bytes.byteLength, verdict };
    }
  }
  // Export a recipe when no binary is available.
  onProgress(`Exporting Nixpkgs WASI port .#wasi.${info.nixpkgsAttr || info.name}…`);
  const savedPort = await exportNixpkgsPort(os, info.nixpkgsAttr || info.name);
  return { status: 'exported', name: info.name, drvHash: savedPort.drvHash, drvPath: savedPort.drvPath, verdict };
}
