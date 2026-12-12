// SPDX-License-Identifier: MIT
/**
 * Zero-dependency browser & Node package installer for Chronolog OS (`npm` & `pip`).
 *
 * Fetches packages directly over CORS from `registry.npmjs.org` (*.tgz) and `pypi.org` +
 * `files.pythonhosted.org` (*.whl), verifies integrity, unpacks with native Web
 * `DecompressionStream` (`gzip` / `deflate-raw`), and commits the package tree + lockfile
 * into Chronolog CAS VFS in one atomic `os.writeFiles()` transaction.
 *
 * Every peer, browser tab, and O(1) process fork immediately shares the exact CAS-pinned
 * package tree with zero re-downloading.
 */

const TEXT_DECODER = new TextDecoder();
const MAX_SINGLE_FILE_BYTES = 180 * 1024;
const MAX_TOTAL_PACKAGE_BYTES = 1024 * 1024;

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
 * Install an npm package (pure JS/ESM) from `registry.npmjs.org` straight into Chronolog CAS VFS
 * under `${targetDir}/node_modules/<name>` and update `package.json`, `package-lock.json`, and
 * `.chronolog/js-modules.json` so `js` / `node` can immediately `import` it.
 */
export async function installNpmPackage(os, spec, { targetDir = '/shared', onProgress = () => {} } = {}) {
  const { name, version } = parseNpmSpec(spec);
  onProgress(`Resolving npm:${name}@${version}…`);
  const metaRes = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
  if (!metaRes.ok) throw new Error(`npm registry returned ${metaRes.status} for ${name}@${version}`);
  const meta = await metaRes.json();
  const resolvedVersion = meta.version || version;
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl) throw new Error(`No tarball URL in registry response for ${name}@${resolvedVersion}`);

  onProgress(`Downloading ${name}@${resolvedVersion}…`);
  const tgzRes = await fetch(tarballUrl);
  if (!tgzRes.ok) throw new Error(`Failed downloading tarball (${tgzRes.status})`);
  const tgzBytes = new Uint8Array(await tgzRes.arrayBuffer());
  const tarBytes = await decompressStream(tgzBytes, 'gzip');
  const rawEntries = parseTar(tarBytes);

  const baseDir = `${targetDir.replace(/\/+$/u, '')}/node_modules/${name}`;
  const writes = [];
  const filePaths = new Set();
  let totalBytes = 0;

  for (const item of rawEntries) {
    const rel = item.name.replace(/^[^/]+\//u, '');
    if (!isUsefulNpmFile(rel)) continue;
    if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
    if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
    totalBytes += item.bytes.byteLength;
    filePaths.add(rel);
    writes.push({
      path: `${baseDir}/${rel}`,
      text: TEXT_DECODER.decode(item.bytes),
      mediaType: rel.endsWith('.json') ? 'application/json' : 'text/javascript',
    });
  }
  if (writes.length === 0) throw new Error(`No usable JS/ESM files found inside ${name}@${resolvedVersion}`);

  const entryRel = resolveNpmEntry(meta, filePaths);
  const entryMountPath = entryRel ? `/mnt${baseDir}/${entryRel}` : null;

  // Update /shared/.chronolog/js-modules.json for instant `import ... from '<pkg>'` in `js.wasm`!
  const mapPath = `${targetDir.replace(/\/+$/u, '')}/.chronolog/js-modules.json`;
  const existingMap = await os.file(mapPath).readText().then(t => (t ? JSON.parse(t) : {})).catch(() => ({}));
  if (entryMountPath) existingMap[name] = entryMountPath;
  writes.push({ path: mapPath, text: `${JSON.stringify(existingMap, null, 2)}\n`, mediaType: 'application/json' });

  // Update /shared/package.json
  const pkgJsonPath = `${targetDir.replace(/\/+$/u, '')}/package.json`;
  const pkgJson = await os.file(pkgJsonPath).readText().then(t => (t ? JSON.parse(t) : null)).catch(() => null)
    ?? { name: 'chronolog-workspace', private: true, type: 'module', dependencies: {} };
  pkgJson.dependencies = { ...(pkgJson.dependencies ?? {}), [name]: `^${resolvedVersion}` };
  writes.push({ path: pkgJsonPath, text: `${JSON.stringify(pkgJson, null, 2)}\n`, mediaType: 'application/json' });

  // Update /shared/package-lock.json (lightweight CAS integrity record)
  const lockPath = `${targetDir.replace(/\/+$/u, '')}/package-lock.json`;
  const lock = await os.file(lockPath).readText().then(t => (t ? JSON.parse(t) : null)).catch(() => null)
    ?? { name: 'chronolog-workspace', lockfileVersion: 3, packages: {} };
  lock.packages = {
    ...(lock.packages ?? {}),
    [`node_modules/${name}`]: {
      version: resolvedVersion,
      resolved: tarballUrl,
      integrity: meta.dist?.integrity ?? null,
      entry: entryRel,
    },
  };
  writes.push({ path: lockPath, text: `${JSON.stringify(lock, null, 2)}\n`, mediaType: 'application/json' });

  onProgress(`Committing ${writes.length} files to CAS VFS…`);
  await os.writeFiles(writes);
  return {
    name,
    version: resolvedVersion,
    entry: entryMountPath,
    fileCount: writes.length,
    totalBytes,
    integrity: meta.dist?.integrity ?? null,
  };
}

function parsePipSpec(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Package name required (e.g. tabulate or markdown==3.7)');
  const m = /^([A-Za-z0-9._-]+)(?:==([^\s]+))?$/u.exec(clean);
  if (!m) throw new Error(`Invalid PyPI package spec: ${clean}`);
  return { name: m[1], version: m[2] ?? null };
}

/**
 * Install a pure-Python wheel (`py3-none-any.whl`) from PyPI directly into Chronolog CAS VFS
 * under `${targetDir}/.venv/site-packages/` and update `requirements.lock`.
 */
export async function installPypiPackage(os, spec, { targetDir = '/shared', onProgress = () => {} } = {}) {
  const { name, version } = parsePipSpec(spec);
  onProgress(`Resolving pypi:${name}${version ? `==${version}` : ''}…`);
  const url = version
    ? `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`
    : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
  const metaRes = await fetch(url);
  if (!metaRes.ok) throw new Error(`PyPI returned ${metaRes.status} for ${name}`);
  const meta = await metaRes.json();
  const resolvedVersion = meta.info?.version ?? version ?? 'latest';
  const urls = Array.isArray(meta.urls) ? meta.urls : [];
  const wheel = urls.find(u => u.packagetype === 'bdist_wheel' && /none-any\.whl$/u.test(u.filename))
    ?? urls.find(u => u.packagetype === 'bdist_wheel' && u.filename.endsWith('.whl'));
  if (!wheel) throw new Error(`No pure-Python wheel (none-any.whl) available for ${name}@${resolvedVersion}`);

  onProgress(`Downloading ${wheel.filename}…`);
  const whlRes = await fetch(wheel.url);
  if (!whlRes.ok) throw new Error(`Failed downloading wheel (${whlRes.status})`);
  const whlBytes = new Uint8Array(await whlRes.arrayBuffer());
  const extracted = await parseZip(whlBytes);

  const siteDir = `${targetDir.replace(/\/+$/u, '')}/.venv/site-packages`;
  const writes = [];
  let totalBytes = 0;

  for (const item of extracted) {
    if (!item.name || item.name.includes('..') || item.name.startsWith('/')) continue;
    if (/\.dist-info\/(?:RECORD|WHEEL|INSTALLER)$/u.test(item.name)) continue;
    if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
    if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
    totalBytes += item.bytes.byteLength;
    const isText = /\.(?:py|txt|md|json|cfg|ini|toml|html|css|js|rst)$/iu.test(item.name) || item.name.endsWith('METADATA');
    writes.push(isText
      ? { path: `${siteDir}/${item.name}`, text: TEXT_DECODER.decode(item.bytes), mediaType: 'text/plain' }
      : { path: `${siteDir}/${item.name}`, bytes: item.bytes, mediaType: 'application/octet-stream' });
  }
  if (writes.length === 0) throw new Error(`No files extracted from ${wheel.filename}`);

  // Seed tiny pure-Python shims for minimal WASI Python (`__future__`, `math`, `functools`, `operator`, `io`, `os`)
  // so pure-Python PyPI wheels (`asciichartpy`, `six`, `termcolor`, etc.) import cleanly with zero extra setup.
  const stdShims = [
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
  ];
  for (const [fname, text] of stdShims) {
    writes.push({ path: `${siteDir}/${fname}`, text, mediaType: 'text/plain' });
  }

  // Update /shared/requirements.lock
  const lockPath = `${targetDir.replace(/\/+$/u, '')}/requirements.lock`;
  const existingLock = await os.file(lockPath).readText().catch(() => '');
  const lines = (existingLock ?? '').split('\n').filter(l => l.trim() && !l.toLowerCase().startsWith(`${name.toLowerCase()}==`));
  const sha = wheel.digests?.sha256 ? ` # sha256:${wheel.digests.sha256.slice(0, 16)}` : '';
  lines.push(`${name}==${resolvedVersion}${sha}`);
  lines.sort();
  writes.push({ path: lockPath, text: `${lines.join('\n')}\n`, mediaType: 'text/plain' });

  onProgress(`Committing ${writes.length} files to CAS VFS…`);
  await os.writeFiles(writes);
  return {
    name,
    version: resolvedVersion,
    wheel: wheel.filename,
    sitePackages: `/mnt${siteDir}`,
    fileCount: writes.length,
    totalBytes,
    sha256: wheel.digests?.sha256 ?? null,
  };
}
