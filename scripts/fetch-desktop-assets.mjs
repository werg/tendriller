#!/usr/bin/env node
// Fetch the externalized Desktop game/app JSON packs (docs/tutorial/templates/desktop-assets/)
// from their pinned GitHub Release archive, verifying both the archive SHA-256 and every extracted
// file's SHA-256 against docs/tutorial/templates/desktop/desktop-assets-index.json.
//
//   node scripts/fetch-desktop-assets.mjs [--archive <path or https URL>] [--verify] [--force]
//
// Cached under $TENDRILLER_DESKTOP_ASSETS_CACHE (else $XDG_CACHE_HOME/tendriller/desktop-assets,
// else ~/.cache/tendriller/desktop-assets), so repeated checkouts or CI runs avoid the network.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
export const DESKTOP_ASSETS_FORMAT = 'tendriller-desktop-assets/v1';
const INDEX_REL = 'docs/tutorial/templates/desktop/desktop-assets-index.json';
const ASSETS_REL = 'docs/tutorial/templates/desktop-assets';
const STAMP = '.desktop-assets-fetched';
const HEX64 = /^[0-9a-f]{64}$/u;

const sha256 = (/** @type {Uint8Array | Buffer} */ bytes) => createHash('sha256').update(bytes).digest('hex');

/** @typedef {{ format: string, archive: { name: string, url: string, sha256: string, bytes: number }, files: Record<string, string> }} DesktopAssetsIndex */

/** @param {string} [root] @returns {DesktopAssetsIndex} */
export function readDesktopAssetsIndex(root = DEFAULT_ROOT) {
  const path = join(root, INDEX_REL);
  if (!existsSync(path)) throw new Error(`DESKTOP_ASSETS_INDEX_MISSING:${path}`);
  const index = JSON.parse(readFileSync(path, 'utf8'));
  const archive = index?.archive;
  if (index?.format !== DESKTOP_ASSETS_FORMAT || !index.files || typeof index.files !== 'object' ||
      typeof archive?.name !== 'string' || typeof archive?.url !== 'string' || !HEX64.test(archive?.sha256 ?? '')) {
    throw new Error(`DESKTOP_ASSETS_INDEX_INVALID:${path}`);
  }
  for (const [name, digest] of Object.entries(index.files)) {
    if (!/^[a-z0-9._-]+\.json$/u.test(name) || !HEX64.test(String(digest))) {
      throw new Error(`DESKTOP_ASSETS_INDEX_INVALID:${name}`);
    }
  }
  return index;
}

/** @param {Buffer} tarBytes @returns {Map<string, Buffer>} */
function readUstar(tarBytes) {
  const files = new Map();
  for (let off = 0; off + 512 <= tarBytes.length;) {
    const h = tarBytes.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    const str = (/** @type {number} */ a, /** @type {number} */ b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//u, '');
    const type = str(156, 157);
    off += 512;
    if (off + size > tarBytes.length) throw new Error(`DESKTOP_ASSETS_TAR_TRUNCATED:${name}`);
    if (type === '' || type === '0') files.set(name, tarBytes.subarray(off, off + size));
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

function cacheDir() {
  if (process.env.TENDRILLER_DESKTOP_ASSETS_CACHE) return resolve(process.env.TENDRILLER_DESKTOP_ASSETS_CACHE);
  const xdg = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(xdg, 'tendriller', 'desktop-assets');
}

/** @param {string} root @param {DesktopAssetsIndex} index @param {boolean} verify */
function isUpToDate(root, index, verify) {
  const dir = join(root, ASSETS_REL);
  if (!existsSync(dir)) return false;
  const stampPath = join(dir, STAMP);
  if (!verify && existsSync(stampPath)) {
    try {
      const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
      if (stamp?.sha256 === index.archive.sha256 && Object.keys(index.files).every(name => existsSync(join(dir, name)))) return true;
    } catch {}
  }
  for (const [name, expected] of Object.entries(index.files)) {
    const filePath = join(dir, name);
    if (!existsSync(filePath)) return false;
    if (sha256(readFileSync(filePath)) !== expected) return false;
  }
  return true;
}

/**
 * Ensure `docs/tutorial/templates/desktop-assets/` holds all verified JSON packs from the index.
 * @param {{ root?: string, archive?: string, verify?: boolean, force?: boolean }} [options]
 */
export async function ensureDesktopAssets({ root = DEFAULT_ROOT, archive, verify = false, force = false } = {}) {
  const index = readDesktopAssetsIndex(root);
  if (!force && isUpToDate(root, index, verify)) {
    return { fetched: false, count: Object.keys(index.files).length, sha256: index.archive.sha256 };
  }

  const cache = cacheDir();
  const cachedPath = join(cache, index.archive.name);
  let bytes;
  if (archive && !/^https?:\/\//u.test(archive)) {
    bytes = readFileSync(resolve(archive));
  } else if (!archive && existsSync(cachedPath) && sha256(readFileSync(cachedPath)) === index.archive.sha256) {
    bytes = readFileSync(cachedPath);
  } else {
    const url = archive ?? index.archive.url;
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`DESKTOP_ASSETS_FETCH_FAILED:${response.status}:${url}`);
    bytes = Buffer.from(await response.arrayBuffer());
    const actual = sha256(bytes);
    if (actual !== index.archive.sha256) {
      throw new Error(`DESKTOP_ASSETS_SHA256_MISMATCH:expected=${index.archive.sha256}:actual=${actual}`);
    }
    mkdirSync(cache, { recursive: true });
    const tmp = `${cachedPath}.tmp.${process.pid}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, cachedPath);
  }

  const actualArchive = sha256(bytes);
  if (actualArchive !== index.archive.sha256) {
    throw new Error(`DESKTOP_ASSETS_SHA256_MISMATCH:expected=${index.archive.sha256}:actual=${actualArchive}`);
  }

  const tarBytes = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
  const entries = readUstar(tarBytes);
  const expectedNames = Object.keys(index.files).sort();
  for (const name of expectedNames) {
    const fileBytes = entries.get(name);
    if (!fileBytes) throw new Error(`DESKTOP_ASSETS_MISSING_ENTRY:${name}`);
    const digest = sha256(fileBytes);
    if (digest !== index.files[name]) {
      throw new Error(`DESKTOP_ASSETS_FILE_MISMATCH:${name}:expected=${index.files[name]}:actual=${digest}`);
    }
  }

  const dir = join(root, ASSETS_REL);
  const stage = `${dir}.fetch-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    for (const name of expectedNames) writeFileSync(join(stage, name), entries.get(name));
    writeFileSync(join(stage, STAMP), JSON.stringify({ sha256: index.archive.sha256, count: expectedNames.length }) + '\n');
    // Move verified files into place cleanly
    mkdirSync(dir, { recursive: true });
    for (const existing of readdirSync(dir)) {
      if (existing.endsWith('.json') && !Object.hasOwn(index.files, existing)) rmSync(join(dir, existing), { force: true });
    }
    for (const name of expectedNames) renameSync(join(stage, name), join(dir, name));
    renameSync(join(stage, STAMP), join(dir, STAMP));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { fetched: true, count: expectedNames.length, sha256: index.archive.sha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      archive: { type: 'string' },
      verify: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });
  const result = await ensureDesktopAssets({ archive: values.archive, verify: values.verify, force: values.force });
  console.log(`desktop-assets: ${result.count} files (${result.fetched ? 'unpacked' : 'up to date'}, sha256=${result.sha256.slice(0, 12)})`);
}
