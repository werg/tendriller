// SPDX-License-Identifier: MIT
/**
 * Zero-dependency browser & Node multi-ecosystem package installer for Chronolog OS
 * (`npm` and `cargo` / crates.io) following Nix Fixed-Output Derivation (FOD) semantics.
 * (`pip` is the image's own pip, which runs in the OS: @chronolog/wasm-os chronolog_pip.)
 *
 * Fetches packages over CORS from:
 * - `registry.npmjs.org` (*.tgz) -> `/shared/node_modules/<name>` + `package.json` + `package-lock.json` + `.chronolog/js-modules.json`
 * - `raw.githubusercontent.com/rust-lang/crates.io-index` + `static.crates.io` (*.crate) ->
 *   `/shared/vendor/<name>-<ver>/` + `Cargo.toml` + `Cargo.lock` + `.cargo/config.toml` (SHA-256 verified)
 *
 * Every peer, browser tab, connected builder, and O(1) process fork immediately shares
 * the exact CAS-pinned package tree offline with zero re-downloading.
 */

import { sha256Hex } from './wasm-builder.mjs';

const TEXT_DECODER = new TextDecoder();
const MAX_SINGLE_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_PACKAGE_BYTES = 8 * 1024 * 1024;

function bytesToBase64(/** @type {Uint8Array} */ bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return globalThis.btoa(binary);
}

async function verifyNpmIntegrity(/** @type {Uint8Array<ArrayBuffer>} */ bytes, /** @type {unknown} */ integrity) {
  if (typeof integrity !== 'string' || !integrity.trim() || !globalThis.crypto?.subtle) return;
  for (const token of integrity.trim().split(/\s+/u)) {
    const alg = token.startsWith('sha512-') ? 'SHA-512' : token.startsWith('sha256-') ? 'SHA-256' : null;
    if (!alg) continue;
    const expected = token.slice(token.indexOf('-') + 1);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest(alg, bytes));
    if (bytesToBase64(digest) !== expected) {
      throw new Error('NPM_INTEGRITY_MISMATCH: downloaded tarball does not match registry integrity digest');
    }
    return;
  }
}

/** @param {Uint8Array} bytes @param {CompressionFormat} format */
async function decompressStream(bytes, format) {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const writeDone = writer.write(/** @type {Uint8Array<ArrayBuffer>} never shared memory */ (bytes)).then(() => writer.close());
  const chunks = /** @type {Uint8Array[]} */ ([]);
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

/** A file of an archive. @typedef {{ name: string, bytes: Uint8Array }} ArchiveFile */

/**
 * Minimal POSIX USTAR tar reader (handles prefix + PAX/longlink names).
 * @param {Uint8Array} bytes
 */
export function parseTar(bytes) {
  const files = /** @type {ArchiveFile[]} */ ([]);
  let offset = 0;
  let nextLongName = /** @type {string | null} */ (null);
  const readStr = (/** @type {number} */ start, /** @type {number} */ len) => {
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

/**
 * Minimal ZIP reader (Central Directory + Stored/Deflate via native `DecompressionStream`).
 * @param {Uint8Array} bytes
 */
export async function parseZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP/wheel archive (missing EOCD)');
  const totalEntries = dv.getUint16(eocd + 10, true);
  let cdOff = dv.getUint32(eocd + 16, true);
  const files = /** @type {ArchiveFile[]} */ ([]);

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

function parseNpmSpec(/** @type {unknown} */ raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Package name required (e.g. marked or zod@3.24.2)');
  if (clean.startsWith('@')) {
    const at = clean.indexOf('@', 1);
    return at > 0 ? { name: clean.slice(0, at), version: clean.slice(at + 1) } : { name: clean, version: 'latest' };
  }
  const at = clean.indexOf('@');
  return at > 0 ? { name: clean.slice(0, at), version: clean.slice(at + 1) } : { name: clean, version: 'latest' };
}

function normalizeNpmRange(/** @type {unknown} */ range) {
  const s = String(range ?? '').trim();
  if (!s || s === '*' || s === 'latest') return 'latest';
  // npm registry accepts exact versions cleanly; strip simple ^ or ~ prefixes for direct metadata lookup
  const exact = /^[~^]?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/u.exec(s);
  return exact ? exact[1] : 'latest';
}

/** What a registry's version document says, as far as an install reads it. @typedef {{ version?: string, dist?: { tarball?: string, integrity?: string }, exports?: unknown, module?: unknown, main?: unknown, dependencies?: Record<string, unknown> }} NpmMeta */

/** @param {NpmMeta | null | undefined} pkgJson @param {ReadonlySet<string>} filePaths */
function resolveNpmEntry(pkgJson, filePaths) {
  /** @param {unknown} exp @returns {string | null} */
  const pickExport = exp => {
    if (!exp) return null;
    if (typeof exp === 'string') return exp;
    if (typeof exp === 'object') {
      const by = /** @type {Record<string, unknown>} */ (exp);
      return pickExport(by.import) || pickExport(by.module) || pickExport(by.default) || pickExport(by.browser) || pickExport(by.require);
    }
    return null;
  };
  const candidates = /** @type {string[]} */ ([]);
  if (pkgJson?.exports) {
    const rootExp = typeof pkgJson.exports === 'string' || !('.' in /** @type {object} */ (pkgJson.exports))
      ? pkgJson.exports
      : /** @type {Record<string, unknown>} */ (pkgJson.exports)['.'];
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

function isUsefulNpmFile(/** @type {string} */ rel) {
  if (!rel || rel.includes('..') || rel.startsWith('/')) return false;
  if (/\.(?:map|d\.ts|d\.mts|d\.cts|png|jpg|gif|woff2?|ttf|eot|pdf|zip|umd\.js|min\.js|cjs)$/iu.test(rel)) return false;
  if (/^(?:test|tests|__tests__|docs|examples|benchmark|benchmarks)\//iu.test(rel)) return false;
  return /\.(?:m?js|json)$/iu.test(rel);
}

/** A page's OS handle, as far as an install writes. @typedef {Pick<ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>, 'file' | 'writeFiles'>} InstallOs */
/** The local package store (`createSharedPkgStore`); each method is used when it is there. @typedef {Partial<ReturnType<typeof import('@tendriller/core/pkg-store').createSharedPkgStore>>} PkgStore */
/** @typedef {{ path: string, text: string, mediaType: string }} InstallWrite */
/** @typedef {(url: string, init?: RequestInit) => Promise<Response>} FetchPackage */
/** @typedef {{ name: string, version: string, depth: number, direct: boolean }} NpmRequest */
/** @typedef {{ name: string, version: string, entry: string | null, bytes: number, integrity: string | null, direct: boolean }} NpmInstalled */
/** @typedef {{ name: string, version: string, entry: string | null, fileCount: number, totalBytes: number, integrity: string | null, transitive: string[] }} NpmInstall */

/**
 * Install an npm package (and its bounded transitive JS/ESM dependencies) from `registry.npmjs.org`
 * straight into Chronolog CAS VFS under `${targetDir}/node_modules/<name>` and update
 * `package.json`, `package-lock.json`, and `.chronolog/js-modules.json`.
 * @param {InstallOs} os
 * @param {string} spec `name` or `name@version`
 * @param {{ targetDir?: string, maxDepth?: number, maxPackages?: number, onProgress?: (message: string) => unknown, fetchImpl?: FetchPackage, pkgStore?: PkgStore | null }} [options]
 * @returns {Promise<NpmInstall>}
 */
export async function installNpmPackage(os, spec, {
  targetDir = '/shared',
  maxDepth = 3,
  maxPackages = 12,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  pkgStore = null,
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

  const writes = /** @type {InstallWrite[]} */ ([]);
  const visited = /** @type {Set<string>} */ (new Set());
  const queue = /** @type {NpmRequest[]} */ ([{ name: rootParsed.name, version: rootParsed.version, depth: 0, direct: true }]);
  const installed = /** @type {NpmInstalled[]} */ ([]);
  let totalBytes = 0;

  const fetchNpm = (/** @type {string} */ url) => fetchImpl(url, { credentials: 'omit' });
  const resolveOnePackage = async (/** @type {NpmRequest} */ next) => {
    const lookupVer = normalizeNpmRange(next.version);
    onProgress(`Resolving npm:${next.name}@${lookupVer}…`);
    let metaRes = await fetchNpm(`https://registry.npmjs.org/${encodeURIComponent(next.name)}/${encodeURIComponent(lookupVer)}`);
    if (!metaRes.ok && lookupVer !== 'latest') {
      metaRes = await fetchNpm(`https://registry.npmjs.org/${encodeURIComponent(next.name)}/latest`);
    }
    if (!metaRes.ok) {
      if (next.direct) throw new Error(`npm registry returned ${metaRes.status} for ${next.name}@${next.version}`);
      return null;
    }
    const meta = /** @type {NpmMeta} */ (await metaRes.json());
    const resolvedVersion = meta.version || lookupVer;
    const tarballUrl = meta.dist?.tarball;
    const integrity = meta.dist?.integrity ?? '';
    if (!tarballUrl) {
      if (next.direct) throw new Error(`No tarball URL in registry response for ${next.name}@${resolvedVersion}`);
      return null;
    }
    if (pkgStore && typeof pkgStore.lookup === 'function') {
      const cached = await pkgStore.lookup('npm', next.name, resolvedVersion, integrity).catch(() => null);
      if (cached) {
        const baseDir = `${rootTarget}/node_modules/${next.name}`;
        const linked = await pkgStore.linkToTarget?.(cached, baseDir).catch(() => null);
        if (linked?.linked) {
          onProgress(`Linked ${next.name}@${resolvedVersion} from CAS store (${cached.fileCount} files, 0 B fetched)`);
          return { next, meta, resolvedVersion, tarballUrl, rawEntries: null, cachedHit: cached };
        }
      }
    }
    onProgress(`Downloading ${next.name}@${resolvedVersion}…`);
    const tgzRes = await fetchNpm(tarballUrl);
    if (!tgzRes.ok) {
      if (next.direct) throw new Error(`Failed downloading tarball (${tgzRes.status})`);
      return null;
    }
    const tgzBytes = new Uint8Array(await tgzRes.arrayBuffer());
    await verifyNpmIntegrity(tgzBytes, integrity);
    const tarBytes = await decompressStream(tgzBytes, 'gzip');
    const rawEntries = parseTar(tarBytes);
    return { next, meta, resolvedVersion, tarballUrl, rawEntries, cachedHit: null };
  };

  while (queue.length > 0 && installed.length < maxPackages) {
    const wave = /** @type {NpmRequest[]} */ ([]);
    while (queue.length > 0 && wave.length < 4 && installed.length + wave.length < maxPackages) {
      const candidate = queue.shift();
      if (!candidate || visited.has(candidate.name)) continue;
      visited.add(candidate.name);
      if (!candidate.direct && lock.packages?.[`node_modules/${candidate.name}`]) continue;
      wave.push(candidate);
    }
    if (wave.length === 0) break;

    const fetched = await Promise.all(wave.map(resolveOnePackage));
    for (const itemRes of fetched) {
      if (!itemRes) continue;
      const { next, meta, resolvedVersion, tarballUrl, rawEntries, cachedHit } = itemRes;
      const baseDir = `${rootTarget}/node_modules/${next.name}`;
      const filePaths = /** @type {Set<string>} */ (new Set());
      let pkgBytes = 0;
      let pkgFiles = 0;

      const pkgWrites = /** @type {InstallWrite[]} */ ([]);
      if (cachedHit) {
        pkgBytes = cachedHit.totalBytes ?? 0;
        pkgFiles = cachedHit.fileCount ?? 0;
        totalBytes += pkgBytes;
      } else {
        for (const item of /** @type {ArchiveFile[]} a package the store did not link was downloaded */ (rawEntries)) {
          const rel = item.name.replace(/^[^/]+\//u, '');
          if (!isUsefulNpmFile(rel)) continue;
          if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
          if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
          totalBytes += item.bytes.byteLength;
          pkgBytes += item.bytes.byteLength;
          pkgFiles++;
          filePaths.add(rel);
          const entryObj = {
            path: `${baseDir}/${rel}`,
            text: TEXT_DECODER.decode(item.bytes),
            mediaType: rel.endsWith('.json') ? 'application/json' : 'text/javascript',
          };
          writes.push(entryObj);
          pkgWrites.push(entryObj);
        }
        if (pkgFiles === 0 && next.direct) {
          throw new Error(`No usable JS/ESM files found inside ${next.name}@${resolvedVersion}`);
        }
        if (pkgStore && typeof pkgStore.recordFromFiles === 'function' && pkgWrites.length > 0) {
          await pkgStore.recordFromFiles({
            ecosystem: 'npm',
            name: next.name,
            version: resolvedVersion,
            integrity: meta.dist?.integrity ?? '',
            totalBytes: pkgBytes,
            main: resolveNpmEntry(meta, filePaths),
          }, pkgWrites).catch(() => {});
        }
      }

      const entryRel = cachedHit?.main ?? resolveNpmEntry(meta, filePaths);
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

/**
 * Install all dependencies declared in `${targetDir}/package.json`.
 * @param {InstallOs} os
 * @param {{ targetDir?: string, onProgress?: (message: string) => unknown, fetchImpl?: FetchPackage }} [options]
 * @returns {Promise<{ installed: NpmInstall[], message?: string }>}
 */
export async function installNpmFromManifest(os, { targetDir = '/shared', onProgress = () => {}, fetchImpl = globalThis.fetch } = {}) {
  const pkgPath = `${targetDir.replace(/\/+$/u, '')}/package.json`;
  const text = await os.file(pkgPath).readText();
  if (!text) throw new Error(`No ${pkgPath} found. Run \`npm install <pkg>\` first.`);
  const parsed = JSON.parse(text);
  const deps = Object.entries(parsed.dependencies ?? {});
  if (deps.length === 0) return { installed: [], message: 'No dependencies declared in package.json.' };
  const results = /** @type {NpmInstall[]} */ ([]);
  for (const [name, ver] of deps) {
    results.push(await installNpmPackage(os, `${name}@${normalizeNpmRange(ver)}`, { targetDir, onProgress, fetchImpl }));
  }
  return { installed: results };
}

// ── 2. Rust / Cargo (crates.io FOD vendoring into /shared/vendor) ──────────

export function cratesIndexPath(/** @type {string} */ name) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/u.test(lower)) throw new Error(`Invalid Cargo crate name: ${name}`);
  if (lower.length === 1) return `1/${lower}`;
  if (lower.length === 2) return `2/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

function parseCargoSpec(/** @type {unknown} */ raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Crate name required (e.g. itoa, ryu@1.0.20, or fastrand)');
  const at = clean.indexOf('@');
  const name = (at > 0 ? clean.slice(0, at) : clean).trim();
  const version = at > 0 ? clean.slice(at + 1).trim() : null;
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(name)) throw new Error(`Invalid Cargo crate spec: ${clean}`);
  return { name, version };
}

/** A line of the crates.io index. @typedef {{ name: string, vers: string, cksum?: string, yanked?: boolean, deps?: CrateDependency[] }} CrateIndexLine */
/** @typedef {{ name: string, package?: string, kind?: string, optional?: boolean, target?: string }} CrateDependency */
/** A crate's version as resolved. @typedef {{ name: string, version: string, cksum: string | null, deps: CrateDependency[] }} CrateResolved */
/** A `Cargo.lock` package. @typedef {{ name: string, version: string, cksum: string | null, deps: string[] }} LockedCrate */

/** @param {string} name @param {string | null} version @param {FetchPackage} fetchImpl @returns {Promise<CrateResolved>} */
async function resolveCrateIndexEntry(name, version, fetchImpl) {
  const idxPath = cratesIndexPath(name);
  const ghUrl = `https://raw.githubusercontent.com/rust-lang/crates.io-index/master/${idxPath}`;
  const res = await fetchImpl(ghUrl).catch(() => null);
  if (res && res.ok) {
    const lines = (await res.text())
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => { try { return /** @type {CrateIndexLine} */ (JSON.parse(l)); } catch { return null; } })
      .filter(line => line !== null);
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
  const data = /** @type {{ crate?: { name?: string }, versions?: { num: string, checksum?: string, yanked?: boolean }[] }} */ (await apiRes.json());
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

function upsertCargoTomlDep(/** @type {string} */ tomlText, /** @type {string} */ name, /** @type {string} */ version) {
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

function buildCargoLock(/** @type {ReadonlyMap<string, LockedCrate>} */ entries) {
  // Byte order, as Cargo writes it, and the same in every browser locale (not localeCompare).
  const byCode = (/** @type {string} */ x, /** @type {string} */ y) => (x < y ? -1 : x > y ? 1 : 0);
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

function parseCargoLockPackages(/** @type {string} */ lockText) {
  const map = /** @type {Map<string, LockedCrate>} */ (new Map());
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

/** How a crate's download was checked. @typedef {'none' | 'store' | 'index'} CrateVerification */
/** @typedef {{ name: string, version: string, sha256: string, vendorDir: string, direct: boolean, verification: CrateVerification }} CrateInstalled */
/** @typedef {{ name: string, version: string, sha256: string, vendorDir: string, fileCount: number, totalBytes: number, transitive: string[], verification: CrateVerification, transitiveVerification: CrateVerification[] }} CrateInstall */

/**
 * Fetch and vendor a Rust crate (plus bounded normal transitive dependencies) from crates.io
 * into `${targetDir}/vendor/<name>-<version>/`, verifying exact SHA-256 checksums (Nix FOD),
 * and updating `Cargo.toml`, `Cargo.lock`, and `.cargo/config.toml` inside shared CAS VFS.
 * @param {InstallOs} os
 * @param {string} spec `name` or `name@version`
 * @param {{ targetDir?: string, maxDepth?: number, maxPackages?: number, onProgress?: (message: string) => unknown, fetchImpl?: FetchPackage, pkgStore?: PkgStore | null }} [options]
 * @returns {Promise<CrateInstall>}
 */
export async function installCargoCrate(os, spec, {
  targetDir = '/shared',
  maxDepth = 3,
  maxPackages = 12,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  pkgStore = null,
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

  const writes = /** @type {InstallWrite[]} */ ([]);
  const visited = /** @type {Set<string>} */ (new Set());
  const queue = /** @type {{ name: string, version: string | null, depth: number, direct: boolean }[]} */ ([{ ...rootParsed, depth: 0, direct: true }]);
  const installed = /** @type {CrateInstalled[]} */ ([]);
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

    const crateDir = `${rootTarget}/vendor/${resolved.name}-${resolved.version}`;
    const crateIntegrity = resolved.cksum ? `sha256-${resolved.cksum.toLowerCase()}` : '';
    let crateFiles = 0;
    let actualSha = resolved.cksum ? resolved.cksum.toLowerCase() : '';
    let linkedFromStore = false;

    if (pkgStore && typeof pkgStore.lookup === 'function') {
      const cached = await pkgStore.lookup('cargo', resolved.name, resolved.version, crateIntegrity).catch(() => null);
      if (cached) {
        const linked = await pkgStore.linkToTarget?.(cached, crateDir).catch(() => null);
        if (linked?.linked) {
          onProgress(`Linked crate ${resolved.name}@${resolved.version} from CAS store (${cached.fileCount} files, 0 B fetched)`);
          crateFiles = cached.fileCount ?? 0;
          totalBytes += cached.totalBytes ?? 0;
          linkedFromStore = true;
        }
      }
    }

    if (!linkedFromStore) {
      const dlUrl = `https://static.crates.io/crates/${encodeURIComponent(resolved.name)}/${encodeURIComponent(resolved.name)}-${encodeURIComponent(resolved.version)}.crate`;
      onProgress(`Downloading & SHA-256 verifying ${resolved.name}-${resolved.version}.crate…`);
      const dlRes = await fetchImpl(dlUrl);
      if (!dlRes.ok) {
        if (next.direct) throw new Error(`Failed downloading ${resolved.name}@${resolved.version} (${dlRes.status})`);
        continue;
      }
      const gzBytes = new Uint8Array(await dlRes.arrayBuffer());
      actualSha = await sha256Hex(gzBytes);
      if (resolved.cksum && actualSha !== resolved.cksum.toLowerCase()) {
        throw new Error(`Crate SHA-256 mismatch for ${resolved.name}@${resolved.version}: expected ${resolved.cksum.slice(0, 12)}, got ${actualSha.slice(0, 12)}`);
      }

      const tarBytes = await decompressStream(gzBytes, 'gzip');
      const rawEntries = parseTar(tarBytes);
      const crateWrites = /** @type {InstallWrite[]} */ ([]);
      let crateBytes = 0;

      for (const item of rawEntries) {
        const rel = item.name.replace(/^[^/]+\//u, '');
        if (!rel || rel.includes('..') || rel.startsWith('/')) continue;
        if (/\.(?:png|jpg|gif|pdf|zip|wasm|bin|o|a)$/iu.test(rel)) continue;
        if (/^(?:benches|tests|examples)\//iu.test(rel)) continue;
        if (item.bytes.byteLength > MAX_SINGLE_FILE_BYTES) continue;
        if (totalBytes + item.bytes.byteLength > MAX_TOTAL_PACKAGE_BYTES) break;
        totalBytes += item.bytes.byteLength;
        crateBytes += item.bytes.byteLength;
        crateFiles++;
        const entryObj = {
          path: `${crateDir}/${rel}`,
          text: TEXT_DECODER.decode(item.bytes),
          mediaType: 'text/plain',
        };
        writes.push(entryObj);
        crateWrites.push(entryObj);
      }
      if (crateFiles === 0 && next.direct) {
        throw new Error(`No source files extracted from ${resolved.name}@${resolved.version}`);
      }
      const checksumEntry = {
        path: `${crateDir}/.cargo-checksum.json`,
        text: `${JSON.stringify({ files: {}, package: actualSha })}\n`,
        mediaType: 'application/json',
      };
      writes.push(checksumEntry);
      crateWrites.push(checksumEntry);
      if (pkgStore && typeof pkgStore.recordFromFiles === 'function' && crateWrites.length > 0) {
        await pkgStore.recordFromFiles({
          ecosystem: 'cargo',
          name: resolved.name,
          version: resolved.version,
          integrity: `sha256-${actualSha}`,
          totalBytes: crateBytes,
        }, crateWrites).catch(() => {});
      }
    }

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
      // What was compared with the index's checksum: a download (a mismatch threw above), a store
      // entry keyed by it, or nothing when the index names none
      verification: /** @type {CrateVerification} */ (!resolved.cksum ? 'none' : linkedFromStore ? 'store' : 'index'),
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
    verification: primary.verification,
    transitiveVerification: installed.slice(1).map(p => p.verification),
  };
}

/**
 * What a `cargo add` line says was checked of the crate it vendored: exactly the check that ran.
 * `verification` is `installCargoCrate`'s: `index` (its SHA-256, computed from the download, equals the
 * index's checksum), `store` (linked from the local package store, whose entry for that checksum was
 * keyed by the SHA-256 computed when it was first fetched) or `none` (the index names no checksum, so
 * nothing was compared: "not verified"). Dependencies are counted by how each was known.
 * @param {{ sha256?: string, verification?: string, transitiveVerification?: string[] }} info
 * @returns {string}
 */
export function cargoCheckText({ sha256 = '', verification = 'none', transitiveVerification = [] } = {}) {
  const sha = String(sha256).slice(0, 12);
  const own = verification === 'index' ? `SHA-256 ${sha} verified against the index`
    : verification === 'store' ? `SHA-256 ${sha}, from the local store (checked when first fetched)`
      : 'index has no checksum: not verified';
  const count = (/** @type {string} */ how) => transitiveVerification.filter(v => (how === 'none' ? v !== 'index' && v !== 'store' : v === how)).length;
  const deps = /** @type {Array<[number, string]>} */ ([[count('index'), 'verified against the index'], [count('store'), 'from the local store (checked when first fetched)'],
    [count('none'), 'not verified: the index has no checksum']]).filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
  return deps.length ? `${own}; deps: ${deps.join(', ')}` : own;
}

/**
 * The lines `cargo add` prints for one crate it vendored (`installCargoCrate`'s result).
 * @param {{ name: string, version: string, vendorDir: string, sha256?: string, transitive?: string[], verification?: string, transitiveVerification?: string[] }} info
 * @returns {string[]}
 */
export function cargoAddLines(info) {
  const extra = info.transitive?.length ? ` (+${info.transitive.length} deps)` : '';
  return [
    `\x1b[32m+ ${info.name}@${info.version}${extra}\x1b[0m (${cargoCheckText(info)} -> ${info.vendorDir})`,
    '  Updated /mnt/shared/Cargo.toml, Cargo.lock & .cargo/config.toml (offline Nix/Cargo ready)',
  ];
}

/**
 * Vendor all crates declared under `[dependencies]` in `${targetDir}/Cargo.toml`.
 * @param {InstallOs} os
 * @param {{ targetDir?: string, onProgress?: (message: string) => unknown, fetchImpl?: FetchPackage }} [options]
 * @returns {Promise<{ installed: CrateInstall[] }>}
 */
export async function installCargoFromManifest(os, {
  targetDir = '/shared',
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const tomlPath = `${targetDir.replace(/\/+$/u, '')}/Cargo.toml`;
  const text = await os.file(tomlPath).readText();
  if (!text) throw new Error(`No ${tomlPath} found. Run \`cargo add <crate>\` first.`);
  const section = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/u.exec(text)?.[1] ?? '';
  const specs = /** @type {string[]} */ ([]);
  for (const line of section.split('\n')) {
    const clean = line.split('#')[0].trim();
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*"([^"]+)"/u.exec(clean);
    if (m) {
      const ver = /^[~^=]?(\d+\.\d+\.\d+)$/u.exec(m[2])?.[1] ?? null;
      specs.push(ver ? `${m[1]}@${ver}` : m[1]);
    }
  }
  if (specs.length === 0) return { installed: [] };
  const installed = /** @type {CrateInstall[]} */ ([]);
  for (const s of specs) {
    installed.push(await installCargoCrate(os, s, { targetDir, onProgress, fetchImpl }));
  }
  return { installed };
}
