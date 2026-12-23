// SPDX-License-Identifier: MIT
/**
 * Shared CAS-backed `chronolog/vfs` write planner (`writeTree` + CAS-ref `writeFile`).
 *
 * Portable across browsers, Workers, and Node (zero static `@chronolog/*` or `node:*` imports).
 *
 * Key properties:
 * - Uploads file payloads to CAS in bounded parallel pools (preferring `putBlobDag(session.cas)`
 *   when available — ~275x faster than per-blob `content.put` and works identically on public and
 *   private domains; falling back to `session.content.put` on public browser Worker proxies).
 * - Walks a directory trie top-down and emits disjoint `writeTree` (a content list whose text is
 *   `chronolog-file-list/v1`) commands ONLY on fresh directories with <= MAX_WRITE_TREE_FILES files, avoiding `chronolog/vfs`
 *   `prollyRange` O(N^2) scans on existing directories and staying comfortably under QuickJS's
 *   1,000,000 reducer fuel budget.
 * - Spills oversized flat directories (e.g. 1,049-file `lodash`), writes into existing directories,
 *   and individual large files (>= 24 KiB, including guarded writes with `expectedVersion` /
 *   `expectedPageRoot`) onto O(1) CAS-ref `writeFile { path, ref, size }` updates packed up to
 *   MAX_CAS_UPDATES_PER_FACT per Chronolog fact — zero base64 bloat, zero `writeFile`+`append`
 *   splitting, zero `vm:fuel_exhausted`.
 */

/** @import { SandboxReader } from './sandbox-tools-types.mjs' */
/**
 * A file to write.
 * @typedef {object} VfsWriteEntry
 * @property {string} path
 * @property {Uint8Array} [bytes]
 * @property {string} [text]
 * @property {number} [expectedVersion] write only over this version of the file
 * @property {string | null} [expectedPageRoot] write only over this content of the file
 * @property {string} [concurrency]
 * @property {string} [onConflict]
 */
/** @typedef {{ entry: VfsWriteEntry, path: string }} VfsPlacedEntry an entry at its normalized path */
/** @typedef {{ path: string, hash: string, ref: string, size: number, entry: VfsWriteEntry }} VfsUploadedFile */
/** @typedef {{ path: string, directFiles: VfsUploadedFile[], subdirs: Map<string, VfsDirNode>, totalFiles: number }} VfsDirNode */
/** @typedef {{ topic: string, command: 'writeTree', input: { command: 'writeTree', arguments: { path: string, tree: string } } }} VfsWriteTreeUpdate */
/**
 * @typedef {{ topic: string, command: 'writeFile', input: { command: 'writeFile', arguments: { path: string, ref: string, size: number,
 *   expectedVersion?: number, expectedPageRoot?: string | null, concurrency?: string, onConflict?: string } } }} VfsWriteFileUpdate
 */
/** @typedef {VfsWriteTreeUpdate | VfsWriteFileUpdate} VfsUpdate */
/** @typedef {{ update: VfsUpdate, hashes: string[], bytes: number, isTree: boolean, fileCount: number }} VfsPlannedUpdate */
/** @typedef {{ updates: VfsUpdate[], hashes: string[], fileCount: number }} VfsWriteFact one submission: its updates and the content they name */
/** @typedef {(bytes: Uint8Array) => Promise<string | { readonly hash?: string, readonly id?: string }>} VfsPutBlob */
/**
 * @typedef {object} VfsCasAdapter
 * @property {typeof import('@chronolog/peer-session/kernel').putBlobDag} putBlobDag
 * @property {typeof import('@chronolog/peer-session/kernel').readBlobDag} readBlobDag
 * @property {typeof import('@chronolog/peer-session/kernel').contentListNodes} contentListNodes
 */
/**
 * Stores the text of a list and the content list over it and `names` (the references the text
 * names), and answers the list's root hash.
 * @typedef {(text: Uint8Array, names: readonly string[]) => Promise<string>} VfsPutList
 */
/** @typedef {{ readonly putBlob: VfsPutBlob, readonly putList: VfsPutList }} VfsUploader
/**
 * @typedef {object} VfsCasWriteOptions
 * @property {VfsPutBlob} [putBlob]
 * @property {VfsPutList} [putList]
 * @property {string} [vfsTopic]
 * @property {Set<string> | null} [existingDirs]
 * @property {((dirPath: string) => boolean | Promise<boolean>) | null} [checkDirExists]
 * @property {number} [maxTreeFiles]
 * @property {number} [maxUpdatesPerFact]
 * @property {number} [maxContentIds]
 * @property {number} [maxFactBytes]
 * @property {number} [minCasSingleFileBytes]
 * @property {number} [concurrency]
 * @property {AbortSignal | null} [signal]
 */

export const DRIVE_FILE_LIST_FORMAT = 'chronolog-file-list/v1';

/**
 * Safe file count per `writeTree` update under Chronolog's `MAX_FACT_CONTENT <= 256` protocol
 * limit and native `chronolog:prolly` `spliceTree` host builtin (230 files + 1 list hash = 231 <= 240).
 */
export const MAX_WRITE_TREE_FILES = 230;

/**
 * Maximum CAS-ref `writeFile` updates packed into a single Chronolog fact (~20 KiB JSON wire size).
 * Each update executes in its own reducer invocation (own 1M fuel budget).
 */
export const MAX_CAS_UPDATES_PER_FACT = 200;

/**
 * Chronolog caps declared `fact.content` IDs at 256 per fact (`MAX_FACT_CONTENT`).
 * Leave safety margin for any auxiliary/manifest hashes.
 */
export const MAX_FACT_CONTENT_IDS = 240;

/** Single files at or above this byte size use CAS-ref `writeFile` instead of inline `writeFile`+`append`. */
export const MIN_CAS_SINGLE_FILE_BYTES = 24 * 1024;

const TEXT_ENCODER = new TextEncoder();
const ASCII_PATH_RE = /^[\x20-\x7e]+$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;

/** @type {VfsCasAdapter | null} */
let registeredCasAdapter = null;

/**
 * Register a fast CAS DAG adapter (`{ putBlobDag, readBlobDag, contentListNodes }`) from the session layer
 * without introducing any `@chronolog/*` import into `contract/`.
 * @param {VfsCasAdapter} adapter
 */
export function registerVfsCasAdapter(adapter) {
  if (adapter && typeof adapter.putBlobDag === 'function' && typeof adapter.readBlobDag === 'function' && typeof adapter.contentListNodes === 'function') {
    registeredCasAdapter = adapter;
  }
}

/**
 * The files a `writeTree` writes, from the content list `tree`: read from the session's CAS, or by
 * the page's owner (`list.read`) where the session has none. Null when it cannot be read.
 * @param {string | undefined} tree
 * @param {object | null | undefined} session
 * @returns {Promise<{ path: string, ref: string, size: number }[] | null>}
 */
export async function readDriveFileList(tree, session) {
  if (typeof tree !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(tree)) return null;
  const { cas, extensions } = /** @type {{ cas?: import('@chronolog/peer-session/kernel').ContentAddressedStore, extensions?: { call?: (name: string, args: readonly unknown[]) => Promise<unknown> } }} */ (session ?? {});
  try {
    /** @type {Uint8Array} */
    let bytes;
    if (cas) bytes = await readDriveListText(cas, tree);
    else if (typeof extensions?.call === 'function') bytes = /** @type {Uint8Array} */ (await extensions.call('list.read', [tree]));
    else return null;
    const list = /** @type {{ format?: string, files?: [string, string, number][] }} */ (JSON.parse(new TextDecoder().decode(bytes)));
    if (list?.format !== DRIVE_FILE_LIST_FORMAT || !Array.isArray(list.files)) return null;
    return list.files.map(([path, ref, size]) => ({ path, ref, size }));
  } catch { return null; }
}

/**
 * The text of the drive's content list `tree`, its nodes and text read from `cas`.
 * @param {import('@chronolog/peer-session/kernel').ContentAddressedStore} cas @param {string} tree
 */
export async function readDriveListText(cas, tree) {
  const [{ readContentList }, { readBlobDag, parseCasRef }] = await Promise.all([import('./source.mjs'), import('@chronolog/peer-session/kernel')]);
  const missing = (/** @type {string} */ hash) => Object.assign(new Error(`${hash} of the file list ${tree} is not here.`), { code: 'CONTENT_MISSING' });
  const { bytes } = await readContentList(tree, {
    nodes: hashes => Promise.all(hashes.map(async hash => {
      const node = await cas.get(hash, 'any');
      if (!node) throw missing(hash);
      return node;
    })),
    text: async ref => {
      const hash = parseCasRef(/** @type {string} */ (ref));
      const text = await readBlobDag(cas, hash, 'any');
      if (!text) throw missing(hash);
      return text;
    },
  });
  return bytes;
}

/** @param {unknown} raw */
function normalizePath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  /** @type {string[]} */
  const parts = [];
  for (const part of trimmed.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`;
}

/** @param {string} path */
function parentDirOf(path) {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

/** @param {VfsWriteEntry} entry */
function entryBytesOf(entry) {
  if (entry.bytes !== undefined) {
    return entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
  }
  return TEXT_ENCODER.encode(String(entry.text ?? ''));
}

/** @param {VfsWriteEntry} entry */
function approxByteLength(entry) {
  if (entry.bytes !== undefined) return entry.bytes.byteLength ?? entry.bytes.length ?? 0;
  return String(entry.text ?? '').length;
}

/** @param {Awaited<ReturnType<VfsPutBlob>>} res */
function normalizeCasHash(res) {
  const raw = typeof res === 'string' ? res : (res?.hash ?? res?.id ?? null);
  if (typeof raw !== 'string') throw new Error('Invalid CAS blob hash returned by uploader.');
  const clean = raw.startsWith('cas:sha256-') ? raw.slice('cas:sha256-'.length) : raw;
  if (!SHA256_HEX_RE.test(clean)) throw new Error(`Invalid CAS blob hash: ${raw}`);
  return clean.toLowerCase();
}

/** @template T, R @param {readonly T[]} items @param {number} concurrency @param {(item: T, index: number) => Promise<R>} worker @returns {Promise<R[]>} */
async function runPool(items, concurrency, worker) {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

/**
 * Partition normalized VFS write entries into `{ treeEntries, inlineEntries }`.
 * - Entries with explicit optimistic concurrency guards (`expectedVersion` / `expectedPageRoot`),
 *   non-ASCII paths, root-level paths (`/file.txt`), or file-vs-dir prefix conflicts stay out of
 *   `writeTree` (`inlineEntries`, though large files can still use CAS-ref `writeFile`).
 * - Duplicate unguarded paths keep the last entry (matching sequential `writeFile` overwrite semantics).
 * @param {readonly VfsWriteEntry[]} entries
 * @returns {{ treeEntries: VfsPlacedEntry[], inlineEntries: VfsWriteEntry[] }}
 */
export function partitionWriteTreeEntries(entries) {
  const guardedPaths = new Set();
  /** @type {{ entry: VfsWriteEntry, path: string | null, guarded: boolean }[]} */
  const ordered = [];
  for (const entry of entries) {
    const path = normalizePath(entry?.path);
    if (!path) {
      ordered.push({ entry, path: null, guarded: false });
      continue;
    }
    const guarded = entry.expectedVersion !== undefined || entry.expectedPageRoot !== undefined;
    if (guarded) guardedPaths.add(path);
    ordered.push({ entry, path, guarded });
  }

  const lastIndexByPath = new Map();
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    if (item.path && !guardedPaths.has(item.path)) lastIndexByPath.set(item.path, i);
  }

  const candidatePaths = new Set();
  /** @type {VfsPlacedEntry[]} */
  const candidates = [];
  /** @type {VfsWriteEntry[]} */
  const inlineEntries = [];

  for (let i = 0; i < ordered.length; i++) {
    const { entry, path } = ordered[i];
    if (!path || guardedPaths.has(path) || !ASCII_PATH_RE.test(path) || parentDirOf(path) === '/') {
      inlineEntries.push(entry);
      continue;
    }
    if (lastIndexByPath.get(path) !== i) continue;
    candidatePaths.add(path);
    candidates.push({ entry, path });
  }

  /** @type {VfsPlacedEntry[]} */
  const treeEntries = [];
  for (const item of candidates) {
    let dir = parentDirOf(item.path);
    let overlaps = false;
    while (dir && dir !== '/') {
      if (candidatePaths.has(dir)) { overlaps = true; break; }
      dir = parentDirOf(dir);
    }
    if (overlaps) inlineEntries.push(item.entry);
    else treeEntries.push(item);
  }
  return { treeEntries, inlineEntries };
}

/** @param {readonly VfsUploadedFile[]} uploadedItems */
function buildDirTrie(uploadedItems) {
  /** @type {VfsDirNode} */
  const root = { path: '/', directFiles: [], subdirs: new Map(), totalFiles: 0 };
  for (const item of uploadedItems) {
    const parts = item.path.split('/').filter(Boolean);
    let node = root;
    node.totalFiles++;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let child = node.subdirs.get(seg);
      if (!child) {
        child = {
          path: node.path === '/' ? `/${seg}` : `${node.path}/${seg}`,
          directFiles: [],
          subdirs: new Map(),
          totalFiles: 0,
        };
        node.subdirs.set(seg, child);
      }
      node = child;
      node.totalFiles++;
    }
    node.directFiles.push(item);
  }
  return root;
}

/** @param {VfsDirNode} node @param {VfsUploadedFile[]} [out] */
function collectSubtreeFiles(node, out = []) {
  for (const f of node.directFiles) out.push(f);
  const subdirs = [...node.subdirs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [, child] of subdirs) collectSubtreeFiles(child, out);
  return out;
}

/** @param {string} vfsTopic @param {VfsUploadedFile} item @param {VfsWriteEntry | null} [entry] @returns {VfsPlannedUpdate} */
function buildCasRefWriteFileUpdate(vfsTopic, item, entry = null) {
  const args = {
    path: item.path,
    ref: item.ref,
    size: item.size,
    ...(entry?.expectedVersion !== undefined ? { expectedVersion: entry.expectedVersion } : {}),
    ...(entry?.expectedPageRoot !== undefined ? { expectedPageRoot: entry.expectedPageRoot } : {}),
    ...(entry?.concurrency !== undefined ? { concurrency: entry.concurrency } : {}),
    ...(entry?.onConflict !== undefined ? { onConflict: entry.onConflict } : {}),
  };
  return {
    update: { topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: args } },
    hashes: [item.hash],
    bytes: item.path.length + 140,
    isTree: false,
    fileCount: 1,
  };
}

/**
 * Plan CAS-backed Chronolog VFS facts for any set of file writes.
 *
 * Returns `{ facts, inlineEntries }`, where each fact in `facts` has:
 * `{ updates, hashes, fileCount }` ready to pass to `session.submit({ domain, content: hashes, updates })`.
 * A `writeTree`'s `hashes` is its list's root: the list links the files.
 *
 * - Automatically handles bulk installs (including 1,000+ flat files like `lodash` and deep trees
 *   like `zod`), overwriting existing directories safely without `prollyRange` fuel exhaustion,
 *   and individual large files (`>= minCasSingleFileBytes`, even guarded with `expectedVersion` /
 *   `expectedPageRoot`).
 * @param {readonly VfsWriteEntry[]} entries
 * @param {VfsCasWriteOptions} [options]
 * @returns {Promise<{ facts: VfsWriteFact[], inlineEntries: VfsWriteEntry[] }>}
 */
export async function buildVfsCasWriteFacts(entries, {
  putBlob,
  putList,
  vfsTopic = 'vfs',
  existingDirs = null,
  checkDirExists = null,
  maxTreeFiles = MAX_WRITE_TREE_FILES,
  maxUpdatesPerFact = MAX_CAS_UPDATES_PER_FACT,
  maxContentIds = MAX_FACT_CONTENT_IDS,
  maxFactBytes = 48 * 1024,
  minCasSingleFileBytes = MIN_CAS_SINGLE_FILE_BYTES,
  concurrency = 16,
  signal = null,
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return { facts: [], inlineEntries: [] };
  if (typeof putBlob !== 'function' || typeof putList !== 'function') throw new TypeError('buildVfsCasWriteFacts requires putBlob(bytes) and putList(text, names).');

  const { treeEntries, inlineEntries: rawInline } = partitionWriteTreeEntries(entries);
  const totalTreeBytes = treeEntries.reduce((sum, { entry }) => sum + approxByteLength(entry), 0);
  const useBulkCas = treeEntries.length >= 6 || (treeEntries.length >= 4 && totalTreeBytes >= 48 * 1024);

  // Split remaining entries: individual large files (>= minCasSingleFileBytes) also benefit massively
  // from 1-fact CAS-ref `writeFile` instead of multi-fact 30 KiB inline `writeFile` + `append`.
  const bulkItems = useBulkCas ? treeEntries : [];
  const otherEntries = useBulkCas ? rawInline : entries;
  /** @type {VfsPlacedEntry[]} */
  const casSingleItems = [];
  /** @type {VfsWriteEntry[]} */
  const inlineEntries = [];
  for (const entry of otherEntries) {
    const path = normalizePath(entry?.path);
    const size = approxByteLength(entry);
    if (path && path !== '/' && size >= minCasSingleFileBytes) {
      casSingleItems.push({ entry, path });
    } else {
      inlineEntries.push(entry);
    }
  }

  if (bulkItems.length === 0 && casSingleItems.length === 0) {
    return { facts: [], inlineEntries };
  }

  // Upload all CAS-backed file blobs in parallel.
  const toUpload = [...bulkItems, ...casSingleItems];
  const uploadedAll = await runPool(toUpload, concurrency, async item => {
    signal?.throwIfAborted?.();
    const bytes = entryBytesOf(item.entry);
    const hash = normalizeCasHash(await putBlob(bytes));
    return { path: item.path, hash, ref: `cas:sha256-${hash}`, size: bytes.byteLength, entry: item.entry };
  });

  const uploadedBulk = uploadedAll.slice(0, bulkItems.length);
  const uploadedSingle = uploadedAll.slice(bulkItems.length);

  // Directory existence cache so we ONLY emit `writeTree` on confirmed-fresh directories (0 prollyRange scan!).
  /** @type {Map<string, boolean>} */
  const dirExistsCache = new Map();
  if (existingDirs instanceof Set) {
    for (const d of existingDirs) dirExistsCache.set(d, true);
  }
  const dirExists = async (/** @type {string} */ dirPath) => {
    const known = dirExistsCache.get(dirPath);
    if (known !== undefined) return known;
    if (typeof checkDirExists === 'function') {
      const exists = Boolean(await checkDirExists(dirPath));
      dirExistsCache.set(dirPath, exists);
      return exists;
    }
    return false;
  };

  /** @type {VfsPlannedUpdate[]} */
  const plannedUpdates = [];
  const cap = Math.max(1, Math.min(MAX_WRITE_TREE_FILES, Number(maxTreeFiles) || MAX_WRITE_TREE_FILES));

  /** @param {string} basePath @param {readonly VfsUploadedFile[]} fileItems */
  const emitWriteTree = async (basePath, fileItems) => {
    signal?.throwIfAborted?.();
    const prefix = `${basePath}/`;
    const sorted = [...fileItems].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const files = sorted.map(f => [f.path.slice(prefix.length), f.ref, f.size]);
    const listBytes = TEXT_ENCODER.encode(JSON.stringify({ format: DRIVE_FILE_LIST_FORMAT, files }));
    const listHash = normalizeCasHash(await putList(listBytes, sorted.map(f => f.ref)));
    plannedUpdates.push({
      update: {
        topic: vfsTopic,
        command: 'writeTree',
        input: { command: 'writeTree', arguments: { path: basePath, tree: `cas:sha256-${listHash}` } },
      },
      hashes: [listHash],
      bytes: basePath.length + 140,
      isTree: true,
      fileCount: sorted.length,
    });
  };

  if (uploadedBulk.length > 0) {
    const trie = buildDirTrie(uploadedBulk);
    /** @param {VfsDirNode} node @param {boolean} guaranteedFresh @returns {Promise<void>} */
    const visitNode = async (node, guaranteedFresh) => {
      if (node.path === '/') {
        const children = [...node.subdirs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [, child] of children) {
          await visitNode(child, false);
        }
        return;
      }

      const fresh = guaranteedFresh ? true : !(await dirExists(node.path));

      // Case 1: Entire subtree fits in a single fresh `writeTree` (0 prollyRange scan!).
      if (fresh && node.totalFiles <= cap) {
        const allFiles = collectSubtreeFiles(node);
        if (allFiles.length > 0) await emitWriteTree(node.path, allFiles);
        return;
      }

      // Case 2: Handle direct files in `node` first.
      if (node.directFiles.length > 0) {
        const directSorted = [...node.directFiles].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        if (fresh) {
          // Emit `writeTree` chunks of <= `cap` files (native `spliceTree` handles 1,000+ files
          // cleanly in O(log N + K), so `lodash` commits in 5 fast `writeTree` facts!).
          for (let i = 0; i < directSorted.length; i += cap) {
            await emitWriteTree(node.path, directSorted.slice(i, i + cap));
          }
        } else {
          // Directory already exists: O(1) CAS-ref `writeFile` avoids scanning unrelated existing siblings.
          for (const item of directSorted) {
            plannedUpdates.push(buildCasRefWriteFileUpdate(vfsTopic, item));
          }
        }
      }

      // Case 3: Recurse into child subdirectories.
      // If `node` itself was fresh, every child subdirectory is automatically fresh too (0 extra stat RPCs!).
      const children = [...node.subdirs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [, child] of children) {
        await visitNode(child, fresh);
      }
    };
    await visitNode(trie, false);
  }

  // Append individual large-file CAS-ref writes (preserving guards & original order).
  for (const item of uploadedSingle) {
    plannedUpdates.push(buildCasRefWriteFileUpdate(vfsTopic, item, item.entry));
  }

  // Pack planned updates into bounded Chronolog facts.
  /** @type {VfsWriteFact[]} */
  const facts = [];
  /** @type {VfsUpdate[]} */
  let curUpdates = [];
  /** @type {Set<string>} */
  let curHashes = new Set();
  let curBytes = 0;
  let curTreeCount = 0;
  let curFileCount = 0;
  const maxTreesPerFact = 8;

  const flushFact = () => {
    if (curUpdates.length === 0) return;
    facts.push({ updates: curUpdates, hashes: [...curHashes], fileCount: curFileCount });
    curUpdates = [];
    curHashes = new Set();
    curBytes = 0;
    curTreeCount = 0;
    curFileCount = 0;
  };

  for (const u of plannedUpdates) {
    let addedHashes = 0;
    for (const h of u.hashes) if (!curHashes.has(h)) addedHashes++;
    const wouldOverflow = curUpdates.length > 0 && (
      curUpdates.length >= maxUpdatesPerFact ||
      curHashes.size + addedHashes > maxContentIds ||
      curBytes + u.bytes > maxFactBytes ||
      (u.isTree && curTreeCount >= maxTreesPerFact)
    );
    if (wouldOverflow) flushFact();
    curUpdates.push(u.update);
    for (const h of u.hashes) curHashes.add(h);
    curBytes += u.bytes;
    if (u.isTree) curTreeCount++;
    curFileCount += u.fileCount;
  }
  flushFact();

  return { facts, inlineEntries };
}

/**
 * Back-compat wrapper returning `writeTree` batch descriptors for callers expecting
 * `{ path, treeRef, hashes, fileCount }[]` (prefer `buildVfsCasWriteFacts` for full hybrid planning).
 * @param {readonly (VfsWriteEntry | VfsPlacedEntry)[]} treeEntries
 * @param {VfsCasWriteOptions} [options]
 */
export async function buildVfsWriteTreeBatches(treeEntries, options = {}) {
  const { facts } = await buildVfsCasWriteFacts(
    treeEntries.map(t => ('entry' in t ? t.entry : t)),
    { ...options, maxUpdatesPerFact: 1 },
  );
  return facts.map(f => {
    const u = f.updates[0];
    if (u?.command === 'writeTree') {
      return {
        path: u.input.arguments.path,
        treeRef: u.input.arguments.tree,
        hashes: f.hashes,
        fileCount: f.fileCount,
      };
    }
    return {
      path: u?.input?.arguments?.path,
      update: u,
      hashes: f.hashes,
      fileCount: f.fileCount,
    };
  });
}

/**
 * Build the `{ putBlob, putList }` adapter of a Chronolog session or ephemeral branch.
 *
 * - Prefers `putBlobDag(session.cas, bytes, visibility)` when `session.cas` is available (~275x
 *   faster than per-blob `session.content.put` and supports BOTH public and private domains cleanly).
 * - Falls back to `session.content.put(bytes, { visibility: 'public' })` on public browser Worker
 *   proxies where `session.cas` is not directly exposed; the page's owner makes the lists
 *   (`list.put`).
 * - Returns `null` on private Worker proxies without `session.cas`, and on public ones without the
 *   owner's extensions, so callers safely fall back to guarded inline `writeFile` chunks.
 * @param {Partial<SandboxReader> | null | undefined} session
 * @param {{ domain?: string | null, putBlobDag?: VfsCasAdapter['putBlobDag'] | null }} [options]
 * @returns {Promise<VfsUploader | null>}
 */
export async function resolveVfsBlobUploader(session, { domain = null, putBlobDag = null } = {}) {
  const domainMeta = Array.isArray(session?.genesis?.domains)
    ? session.genesis.domains.find(d => d?.domain === domain)
    : null;
  const isPublic = domainMeta ? domainMeta?.privacy?.content === 'public' : false;
  const visibility = isPublic ? 'public' : 'private';

  const putDag = typeof putBlobDag === 'function' ? putBlobDag : registeredCasAdapter?.putBlobDag;
  const cas = session?.cas, content = session?.content;
  const listNodes = registeredCasAdapter?.contentListNodes;
  if (cas && typeof putDag === 'function' && typeof listNodes === 'function') {
    const putBlob = async (/** @type {Uint8Array} */ bytes) => putDag(cas, bytes, visibility);
    return {
      putBlob,
      async putList(text, names) {
        const { root, nodes } = listNodes(`cas:sha256-${normalizeCasHash(await putBlob(text))}`, names);
        for (const node of nodes) await cas.put(node.bytes, node.links, 'public');
        return root;
      },
    };
  }
  const call = /** @type {{ extensions?: { call?: (name: string, args: readonly unknown[]) => Promise<unknown> } } | null | undefined} */ (session)?.extensions;
  if (isPublic && typeof content?.put === 'function' && typeof call?.call === 'function') {
    return {
      putBlob: async bytes => content.put(bytes, { visibility: 'public' }),
      putList: async (text, names) => /** @type {string} */ (await call.call?.('list.put', [text, names])),
    };
  }
  return null;
}

/**
 * Build a fast, contention-free CAS blob reader `(hash) -> Promise<Uint8Array | null>`.
 * Prefers `readBlobDag(session.cas, hash, 'any')` when `session.cas` and a CAS adapter are present
 * (avoids `ContentClient` `#commitCache` contention under high concurrency), falling back to
 * `session.content.get(hash)`.
 * @param {Partial<SandboxReader> | null | undefined} session
 * @param {{ readBlobDag?: VfsCasAdapter['readBlobDag'] | null }} [options]
 * @returns {Promise<((hash: string) => Promise<Uint8Array | null>) | null>}
 */
export async function resolveVfsBlobReader(session, { readBlobDag = null } = {}) {
  const readDag = typeof readBlobDag === 'function' ? readBlobDag : registeredCasAdapter?.readBlobDag;
  const cas = session?.cas, content = session?.content;
  if (cas && typeof readDag === 'function') {
    return async hash => {
      try {
        const bytes = await readDag(cas, hash, 'any');
        if (bytes instanceof Uint8Array) return bytes;
      } catch {}
      if (typeof content?.get === 'function') {
        return content.get(hash).catch(() => null);
      }
      return null;
    };
  }
  if (typeof content?.get === 'function') {
    return async hash => content.get(hash).catch(() => null);
  }
  return null;
}
