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

import { buildVfsCasWriteFacts, resolveVfsBlobUploader } from './vfs-write-tree.ts';
import type { SandboxSession } from './sandbox-tools-types.d.mts';
import type { VfsWriteEntry } from './vfs-write-tree.ts';

/** A package of the store: its identity and the CAS tree its files are linked from. */
export interface PkgStoreEntry {
  format: 'chronolog-pkg-store/v1';
  ecosystem: string;
  name: string;
  version: string;
  integrity: string;
  /** The content list its files are written from: it links them all. */
  treeRef: string;
  fileCount: number;
  totalBytes: number;
  main: string | null;
  /** The manifest's `exports`, as written. */
  exports: unknown;
  /** The manifest's `bin`, as written. */
  bin: unknown;
  storePath: string;
  storedAtMs: number;
}

/** What an installer knows of a package. */
export type PkgStoreMeta = Partial<PkgStoreEntry> & Pick<PkgStoreEntry, 'name' | 'version'>;
export type PkgStoreStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** What the store uses of an OS bridge. */
export interface PkgStoreOs {
  file?(path: string): { readText?: () => Promise<string | null | undefined> };
  writeFiles?(files: { path: string; text: string }[]): Promise<unknown>;
}

export interface PkgStoreOptions {
  session?: Partial<SandboxSession> | null;
  os?: PkgStoreOs | null;
  domain?: string | null;
  vfsTopic?: string;
  storage?: PkgStoreStorage | null;
  hasCasHash?: ((hash: string) => boolean | Promise<boolean>) | null;
}

export const PKG_STORE_FORMAT = 'chronolog-pkg-store/v1' as const;
export const PKG_STORE_INDEX_PATH = '/pkg/store/index.json';
export const PKG_STORE_STORAGE_KEY = 'tendriller:pkg-store:v1';

const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;

const memoryIndex = new Map<string, PkgStoreEntry>();

export function pkgStoreKey(ecosystem: string, name: string, version: string, integrity = ''): string {
  const eco = String(ecosystem || 'npm').trim().toLowerCase();
  const pkg = String(name || '').trim();
  const ver = String(version || '').trim();
  const sri = String(integrity || '').trim();
  return sri ? `${eco}:${pkg}@${ver}#${sri}` : `${eco}:${pkg}@${ver}`;
}

export function pkgStoreDirName(ecosystem: string, name: string, version: string, treeRef: string): string {
  const hash = String(treeRef || '').replace(/^cas:sha256-/u, '').slice(0, 16) || '0000000000000000';
  const safe = `${ecosystem}-${name}-${version}`.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 80);
  return `/pkg/store/${hash}-${safe}`;
}

/** A stored entry, checked; null when it names no package or tree. */
export function normalizePkgStoreEntry(value: unknown): PkgStoreEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { [K in keyof PkgStoreEntry]?: unknown };
  const ecosystem = String(raw.ecosystem || 'npm').trim().toLowerCase();
  const name = String(raw.name || '').trim();
  const version = String(raw.version || '').trim();
  const treeRef = typeof raw.treeRef === 'string' && CAS_REF_RE.test(raw.treeRef) ? raw.treeRef : null;
  if (!name || !version || !treeRef) return null;
  return {
    format: PKG_STORE_FORMAT,
    ecosystem,
    name,
    version,
    integrity: typeof raw.integrity === 'string' ? raw.integrity : '',
    treeRef,
    fileCount: typeof raw.fileCount === 'number' && Number.isSafeInteger(raw.fileCount) ? raw.fileCount : 0,
    totalBytes: typeof raw.totalBytes === 'number' && Number.isSafeInteger(raw.totalBytes) ? raw.totalBytes : 0,
    main: typeof raw.main === 'string' ? raw.main : null,
    exports: raw.exports ?? null,
    bin: raw.bin ?? null,
    storePath: typeof raw.storePath === 'string' ? raw.storePath : pkgStoreDirName(ecosystem, name, version, treeRef),
    storedAtMs: typeof raw.storedAtMs === 'number' && Number.isFinite(raw.storedAtMs) ? raw.storedAtMs : Date.now(),
  };
}

function readBrowserStorage(storage: PkgStoreStorage | null): Record<string, PkgStoreEntry> {
  const backing = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
  if (!backing || typeof backing.getItem !== 'function') return {};
  try {
    const raw = backing.getItem(PKG_STORE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, PkgStoreEntry>) : {};
  } catch {
    return {};
  }
}

function writeBrowserStorage(entriesObj: Record<string, PkgStoreEntry>, storage: PkgStoreStorage | null): void {
  const backing = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
  if (!backing || typeof backing.setItem !== 'function') return;
  try {
    // Cap persisted browser cache to 256 most recent entries.
    const keys = Object.keys(entriesObj);
    if (keys.length > 256) {
      keys.sort((a, b) => (entriesObj[b]?.storedAtMs ?? 0) - (entriesObj[a]?.storedAtMs ?? 0));
      const trimmed: Record<string, PkgStoreEntry> = {};
      for (const k of keys.slice(0, 256)) {
        const entry = entriesObj[k];
        if (entry !== undefined) trimmed[k] = entry;
      }
      backing.setItem(PKG_STORE_STORAGE_KEY, JSON.stringify(trimmed));
    } else {
      backing.setItem(PKG_STORE_STORAGE_KEY, JSON.stringify(entriesObj));
    }
  } catch { /* ignore */ }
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
 */
export function createSharedPkgStore({
  session = null,
  os = null,
  domain = null,
  vfsTopic = 'vfs',
  storage = null,
  hasCasHash = null,
}: PkgStoreOptions = {}) {
  const checkCasHeld = async (hash: string): Promise<boolean> => {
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
  const loadVfsIndex = async (): Promise<void> => {
    if (vfsIndexLoaded || !os?.file) return;
    vfsIndexLoaded = true;
    try {
      const text = await os.file(PKG_STORE_INDEX_PATH).readText?.();
      if (!text) return;
      const parsed = JSON.parse(text) as { entries?: Record<string, unknown> } | null;
      const entries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      for (const [k, v] of Object.entries(entries)) {
        const norm = normalizePkgStoreEntry(v);
        if (norm) memoryIndex.set(k, norm);
      }
    } catch { /* ignore */ }
  };

  return {
    async lookup(ecosystem: string, name: string, version: string, integrity = ''): Promise<PkgStoreEntry | null> {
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

    async record(rawEntry: PkgStoreMeta, { persistVfs = false }: { persistVfs?: boolean } = {}): Promise<PkgStoreEntry | null> {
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
          const all: Record<string, PkgStoreEntry> = {};
          for (const [k, v] of memoryIndex.entries()) all[k] = v;
          await os.writeFiles([{
            path: PKG_STORE_INDEX_PATH,
            text: JSON.stringify({ format: PKG_STORE_FORMAT, entries: all }, null, 2) + '\n',
          }]);
        } catch { /* ignore */ }
      }
      return entry;
    },

    /**
     * Build a canonical CAS `writeTree` root from freshly extracted package files and record it
     * into the shared package store (so subsequent installs across pages/forks link in 1 fact!).
     */
    async recordFromFiles(
      meta: PkgStoreMeta,
      fileEntries: readonly VfsWriteEntry[],
      { persistVfs = false, signal = null }: { persistVfs?: boolean; signal?: AbortSignal | null } = {},
    ): Promise<PkgStoreEntry | null> {
      if (!session || !Array.isArray(fileEntries) || fileEntries.length === 0) return null;
      const targetDomain = domain ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain ?? session?.genesis?.domains?.[0]?.domain;
      const uploader = await resolveVfsBlobUploader(session, { domain: targetDomain });
      if (!uploader) return null;
      const { facts } = await buildVfsCasWriteFacts(fileEntries, {
        ...uploader,
        vfsTopic,
        checkDirExists: async () => false,
        signal,
      });
      // Only cache packages represented by a single clean `writeTree` root (`<= 80` files or native splice).
      const onlyFact = facts.length === 1 ? facts[0] : undefined;
      const onlyUpdate = onlyFact && onlyFact.updates.length === 1 ? onlyFact.updates[0] : undefined;
      if (!onlyUpdate || onlyUpdate.command !== 'writeTree') {
        return null;
      }
      const treeRef = (onlyUpdate.input as { arguments: { tree: string } }).arguments.tree;
      return this.record({
        ...meta,
        treeRef,
        fileCount: fileEntries.length,
      }, { persistVfs });
    },

    /**
     * Link a cached CAS package tree directly into `destPath` in 1 single `vfs` `writeTree` fact.
     * Returns `{ linked: true, fileCount, treeRef }` on success or `{ linked: false }` if the
     * session does not support direct `writeTree` linking (caller falls back cleanly).
     */
    async linkToTarget(
      entry: PkgStoreEntry,
      destPath: string,
      { signal = null }: { signal?: AbortSignal | null } = {},
    ): Promise<{ linked: true; fileCount: number; treeRef: string } | { linked: false; reason?: string | null }> {
      const norm = normalizePkgStoreEntry(entry);
      if (!norm || typeof session?.submit !== 'function') return { linked: false };
      const cleanDest = String(destPath || '').replace(/\/+$/u, '');
      if (!cleanDest || cleanDest === '/') return { linked: false };
      const targetDomain = domain ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain ?? session?.genesis?.domains?.[0]?.domain;
      if (!targetDomain) return { linked: false };

      const treeHash = norm.treeRef.slice('cas:sha256-'.length);
      if (!(await checkCasHeld(treeHash))) return { linked: false };

      const op = await session.submit({
        domain: targetDomain,
        operationId: `pkg.link.${globalThis.crypto.randomUUID()}`,
        content: [treeHash],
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

    list(): PkgStoreEntry[] {
      return [...memoryIndex.values()];
    },

    clearMemory(): void {
      memoryIndex.clear();
    },
  };
}
