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

import { sha256Hex } from './wasm-builder.mjs';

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
  await os.writeFiles(writes,{settle:true});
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
  await os.writeFiles(writes,{settle:true});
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
  // Byte order, as Cargo writes it, and the same in every browser locale (not localeCompare).
  const byCode = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const sorted = [...entries.values()].sort((a, b) => byCode(a.name, b.name) || byCode(a.version, b.version));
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
  await os.writeFiles(writes,{settle:true});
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
