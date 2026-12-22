// SPDX-License-Identifier: MIT
/**
 * Nix-style Content-Addressed Shared Package Store (`chronolog-pkg-store/v1`).
 *
 * Portable across browsers, Workers, and Node (zero `@chronolog/*` or `node:*` imports).
 *
 * Maps `<ecosystem>:<name>@<version>` (+ optional SRI integrity digest) to an immutable
 * `chronolog-file-list/v1` CAS tree root (`treeRef`) + metadata (`fileCount`, `totalBytes`,
 * `main`, `exports`, `bin`). When the verified `treeRef` already exists in CAS (e.g. from
 * another page, fork, teammate, or earlier install), package installation reduces to a single
 * CAS-linked `vfs` `writeTree` fact (~20–30 ms, 0 network bytes, 0 duplicate blobs).
 */

import { buildVfsCasWriteFacts, resolveVfsBlobUploader } from './vfs-write-tree.mjs';

/** @import { SandboxSession } from './sandbox-tools-types.mjs' */
/** @import { VfsWriteEntry } from './vfs-write-tree.mjs' */
/**
 * A package of the store: its identity and the CAS tree its files are linked from.
 * @typedef {object} PkgStoreEntry
 * @property {'chronolog-pkg-store/v1'} format
 * @property {string} ecosystem
 * @property {string} name
 * @property {string} version
 * @property {string} integrity
 * @property {string} treeRef
 * @property {string[]} hashes the blobs of its files
 * @property {number} fileCount
 * @property {number} totalBytes
 * @property {string | null} main
 * @property {unknown} exports the manifest's `exports`, as written
 * @property {unknown} bin the manifest's `bin`, as written
 * @property {string} storePath
 * @property {number} storedAtMs
 */
/** @typedef {Partial<PkgStoreEntry> & Pick<PkgStoreEntry, 'name' | 'version'>} PkgStoreMeta what an installer knows of a package */
/** @typedef {Pick<Storage, 'getItem' | 'setItem'>} PkgStoreStorage */
/**
 * What the store uses of an OS bridge.
 * @typedef {object} PkgStoreOs
 * @property {(path: string) => { readText?: () => Promise<string | null | undefined> }} [file]
 * @property {(files: { path: string, text: string }[]) => Promise<unknown>} [writeFiles]
 */
/**
 * @typedef {object} PkgStoreOptions
 * @property {Partial<SandboxSession> | null} [session]
 * @property {PkgStoreOs | null} [os]
 * @property {string | null} [domain]
 * @property {string} [vfsTopic]
 * @property {PkgStoreStorage | null} [storage]
 * @property {((hash: string) => boolean | Promise<boolean>) | null} [hasCasHash]
 */

export const PKG_STORE_FORMAT = 'chronolog-pkg-store/v1';
export const PKG_STORE_INDEX_PATH = '/pkg/store/index.json';
export const PKG_STORE_STORAGE_KEY = 'tendriller:pkg-store:v1';

const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;

/** @type {Map<string, PkgStoreEntry>} */
const memoryIndex = new Map();

/** @param {string} ecosystem @param {string} name @param {string} version @param {string} [integrity] */
export function pkgStoreKey(ecosystem, name, version, integrity = '') {
  const eco = String(ecosystem || 'npm').trim().toLowerCase();
  const pkg = String(name || '').trim();
  const ver = String(version || '').trim();
  const sri = String(integrity || '').trim();
  return sri ? `${eco}:${pkg}@${ver}#${sri}` : `${eco}:${pkg}@${ver}`;
}

/** @param {string} ecosystem @param {string} name @param {string} version @param {string} treeRef */
export function pkgStoreDirName(ecosystem, name, version, treeRef) {
  const hash = String(treeRef || '').replace(/^cas:sha256-/u, '').slice(0, 16) || '0000000000000000';
  const safe = `${ecosystem}-${name}-${version}`.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 80);
  return `/pkg/store/${hash}-${safe}`;
}

/** A stored entry, checked; null when it names no package or tree. @param {unknown} value @returns {PkgStoreEntry | null} */
export function normalizePkgStoreEntry(value) {
  if (!value || typeof value !== 'object') return null;
  const raw = /** @type {{ [K in keyof PkgStoreEntry]?: unknown }} */ (value);
  const ecosystem = String(raw.ecosystem || 'npm').trim().toLowerCase();
  const name = String(raw.name || '').trim();
  const version = String(raw.version || '').trim();
  const treeRef = typeof raw.treeRef === 'string' && CAS_REF_RE.test(raw.treeRef) ? raw.treeRef : null;
  if (!name || !version || !treeRef) return null;
  const hashes = Array.isArray(raw.hashes)
    ? raw.hashes.filter(h => typeof h === 'string' && /^[0-9a-f]{64}$/iu.test(h)).map(h => h.toLowerCase())
    : [];
  return {
    format: PKG_STORE_FORMAT,
    ecosystem,
    name,
    version,
    integrity: typeof raw.integrity === 'string' ? raw.integrity : '',
    treeRef,
    hashes,
    fileCount: typeof raw.fileCount === 'number' && Number.isSafeInteger(raw.fileCount) ? raw.fileCount : 0,
    totalBytes: typeof raw.totalBytes === 'number' && Number.isSafeInteger(raw.totalBytes) ? raw.totalBytes : 0,
    main: typeof raw.main === 'string' ? raw.main : null,
    exports: raw.exports ?? null,
    bin: raw.bin ?? null,
    storePath: typeof raw.storePath === 'string' ? raw.storePath : pkgStoreDirName(ecosystem, name, version, treeRef),
    storedAtMs: typeof raw.storedAtMs === 'number' && Number.isFinite(raw.storedAtMs) ? raw.storedAtMs : Date.now(),
  };
}

/** @param {PkgStoreStorage | null} storage @returns {Record<string, PkgStoreEntry>} */
function readBrowserStorage(storage) {
  const backing = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
  if (!backing || typeof backing.getItem !== 'function') return {};
  try {
    const raw = backing.getItem(PKG_STORE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {Record<string, PkgStoreEntry>} entriesObj @param {PkgStoreStorage | null} storage */
function writeBrowserStorage(entriesObj, storage) {
  const backing = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
  if (!backing || typeof backing.setItem !== 'function') return;
  try {
    // Cap persisted browser cache to 256 most recent entries.
    const keys = Object.keys(entriesObj);
    if (keys.length > 256) {
      keys.sort((a, b) => (entriesObj[b]?.storedAtMs ?? 0) - (entriesObj[a]?.storedAtMs ?? 0));
      /** @type {Record<string, PkgStoreEntry>} */
      const trimmed = {};
      for (const k of keys.slice(0, 256)) trimmed[k] = entriesObj[k];
      backing.setItem(PKG_STORE_STORAGE_KEY, JSON.stringify(trimmed));
    } else {
      backing.setItem(PKG_STORE_STORAGE_KEY, JSON.stringify(entriesObj));
    }
  } catch {}
}

/**
 * Create a Nix-style Shared CAS Package Store bound to an OS bridge / Chronolog session.
 *
 * - `lookup(ecosystem, name, version, integrity)` checks memory, browser/local shared storage,
 *   and the page's `/pkg/store/index.json`, then verifies the CAS tree root is locally held
 *   before returning a cache hit.
 * - `record(entry)` persists verified CAS tree roots into memory, shared storage, and optionally
 *   `/pkg/store/index.json` on the page VFS.
 * - `linkToTarget(entry, destPath)` links a cached CAS tree directly into `destPath` via a
 *   single `vfs` `writeTree` fact (0 network fetches, 0 tar extraction, 0 duplicate blobs).
 * @param {PkgStoreOptions} [options]
 */
export function createSharedPkgStore({
  session = null,
  os = null,
  domain = null,
  vfsTopic = 'vfs',
  storage = null,
  hasCasHash = null,
} = {}) {
  const checkCasHeld = async (/** @type {string} */ hash) => {
    const clean = String(hash || '').replace(/^cas:sha256-/u, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(clean)) return false;
    if (typeof hasCasHash === 'function') {
      try { return Boolean(await hasCasHash(clean)); } catch { return false; }
    }
    if (typeof session?.cas?.hasSync === 'function') {
      try { return Boolean(session.cas.hasSync(clean, 'any')); } catch { return false; }
    }
    if (typeof session?.content?.has === 'function') {
      try { return Boolean(await session.content.has(clean)); } catch { return false; }
    }
    return false;
  };

  let vfsIndexLoaded = false;
  const loadVfsIndex = async () => {
    if (vfsIndexLoaded || !os?.file) return;
    vfsIndexLoaded = true;
    try {
      const text = await os.file(PKG_STORE_INDEX_PATH).readText?.();
      if (!text) return;
      const parsed = JSON.parse(text);
      const entries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      for (const [k, v] of Object.entries(entries)) {
        const norm = normalizePkgStoreEntry(v);
        if (norm) memoryIndex.set(k, norm);
      }
    } catch {}
  };

  return {
    /** @param {string} ecosystem @param {string} name @param {string} version @param {string} [integrity] @returns {Promise<PkgStoreEntry | null>} */
    async lookup(ecosystem, name, version, integrity = '') {
      const exactKey = pkgStoreKey(ecosystem, name, version, integrity);
      const looseKey = pkgStoreKey(ecosystem, name, version, '');
      await loadVfsIndex();

      let candidate = memoryIndex.get(exactKey) ?? (!integrity ? memoryIndex.get(looseKey) : null);
      if (!candidate) {
        const stored = readBrowserStorage(storage);
        const raw = stored[exactKey] ?? (!integrity ? stored[looseKey] : null);
        candidate = normalizePkgStoreEntry(raw);
        if (candidate) memoryIndex.set(exactKey, candidate);
      }
      if (!candidate) return null;
      if (integrity && candidate.integrity && candidate.integrity !== integrity) return null;

      // Fail-closed: verify the CAS file-list root is actually held locally before claiming a hit.
      const treeHash = candidate.treeRef.slice('cas:sha256-'.length);
      if (!(await checkCasHeld(treeHash))) return null;
      return candidate;
    },

    /** @param {PkgStoreMeta} rawEntry @param {{ persistVfs?: boolean }} [options] @returns {Promise<PkgStoreEntry | null>} */
    async record(rawEntry, { persistVfs = false } = {}) {
      const entry = normalizePkgStoreEntry(rawEntry);
      if (!entry) return null;
      const exactKey = pkgStoreKey(entry.ecosystem, entry.name, entry.version, entry.integrity);
      const looseKey = pkgStoreKey(entry.ecosystem, entry.name, entry.version, '');
      memoryIndex.set(exactKey, entry);
      memoryIndex.set(looseKey, entry);

      const stored = readBrowserStorage(storage);
      stored[exactKey] = entry;
      stored[looseKey] = entry;
      writeBrowserStorage(stored, storage);

      if (persistVfs && os?.writeFiles) {
        try {
          /** @type {Record<string, PkgStoreEntry>} */
          const all = {};
          for (const [k, v] of memoryIndex.entries()) all[k] = v;
          await os.writeFiles([{
            path: PKG_STORE_INDEX_PATH,
            text: JSON.stringify({ format: PKG_STORE_FORMAT, entries: all }, null, 2) + '\n',
          }]);
        } catch {}
      }
      return entry;
    },

    /**
     * Build a canonical CAS `writeTree` root from freshly extracted package files and record it
     * into the shared package store (so subsequent installs across pages/forks link in 1 fact!).
     * @param {PkgStoreMeta} meta
     * @param {readonly VfsWriteEntry[]} fileEntries
     * @param {{ persistVfs?: boolean, signal?: AbortSignal | null }} [options]
     * @returns {Promise<PkgStoreEntry | null>}
     */
    async recordFromFiles(meta, fileEntries, { persistVfs = false, signal = null } = {}) {
      if (!session || !Array.isArray(fileEntries) || fileEntries.length === 0) return null;
      const targetDomain = domain ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain ?? session?.genesis?.domains?.[0]?.domain;
      const putBlob = await resolveVfsBlobUploader(session, { domain: targetDomain });
      if (!putBlob) return null;
      const { facts } = await buildVfsCasWriteFacts(fileEntries, {
        putBlob,
        vfsTopic,
        checkDirExists: async () => false,
        signal,
      });
      // Only cache packages represented by a single clean `writeTree` root (`<= 80` files or native splice).
      if (facts.length !== 1 || facts[0].updates.length !== 1 || facts[0].updates[0].command !== 'writeTree') {
        return null;
      }
      const treeRef = facts[0].updates[0].input.arguments.tree;
      const treeHash = treeRef.slice('cas:sha256-'.length);
      const hashes = facts[0].hashes.filter(h => h !== treeHash);
      return this.record({
        ...meta,
        treeRef,
        hashes,
        fileCount: fileEntries.length,
      }, { persistVfs });
    },

    /**
     * Link a cached CAS package tree directly into `destPath` in 1 single `vfs` `writeTree` fact.
     * Returns `{ linked: true, fileCount, treeRef }` on success or `{ linked: false }` if the
     * session does not support direct `writeTree` linking (caller falls back cleanly).
     * @param {PkgStoreEntry} entry
     * @param {string} destPath
     * @param {{ signal?: AbortSignal | null }} [options]
     * @returns {Promise<{ linked: true, fileCount: number, treeRef: string } | { linked: false, reason?: string | null }>}
     */
    async linkToTarget(entry, destPath, { signal = null } = {}) {
      const norm = normalizePkgStoreEntry(entry);
      if (!norm || typeof session?.submit !== 'function') return { linked: false };
      const cleanDest = String(destPath || '').replace(/\/+$/u, '');
      if (!cleanDest || cleanDest === '/') return { linked: false };
      const targetDomain = domain ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain ?? session?.genesis?.domains?.[0]?.domain;
      if (!targetDomain) return { linked: false };

      const treeHash = norm.treeRef.slice('cas:sha256-'.length);
      if (!(await checkCasHeld(treeHash))) return { linked: false };

      // Respect Chronolog's MAX_FACT_CONTENT <= 256 limit; if a cached tree has <= 240 blobs
      // (or native host `spliceTree` is available), link in 1 single `writeTree` fact!
      const hashes = [...new Set([...norm.hashes, treeHash])];
      if (hashes.length > 240) return { linked: false };

      const op = await session.submit({
        domain: targetDomain,
        operationId: `pkg.link.${globalThis.crypto.randomUUID()}`,
        content: hashes,
        updates: [{
          topic: vfsTopic,
          command: 'writeTree',
          input: { command: 'writeTree', arguments: { path: cleanDest, tree: norm.treeRef } },
        }],
        ...(signal ? { signal } : {}),
      });
      const mat = await op.materialized();
      if (mat?.outcome !== 'accepted') return { linked: false, reason: mat?.rejectionCode };
      return { linked: true, fileCount: norm.fileCount, treeRef: norm.treeRef };
    },

    list() {
      return [...memoryIndex.values()];
    },

    clearMemory() {
      memoryIndex.clear();
    },
  };
}
