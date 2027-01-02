import { selectedApplication } from "./application";
// Immutable signed code publication storage and serving.
import type { Tendril } from "./tendril";
import { addActivity } from "./activity";
import { HttpError, json } from "./http";
import { sha256Hex } from "./ids";
import runtimeRelease from "./runtime-release.json";
import { WAICT_HEADER } from "../../contract/waict.ts";
import { waictPolicy } from "./waict";
import type { Principal } from "./access";
import { holdingPage, injectRuntime, type BranchRuntimeInfo, type PublicationManifest } from "./inject";
import { appleTouchIcon, iconRasterRequest, rasterFavicon } from "./icon-raster";
import { allPageBases, extractAuthoredBranding } from "./page-icon";
import { MAX_FILES_PER_VERSION } from "./limits";
import { isDocumentType, isHtmlType, servedFileType } from "./mime";
import { APART, notVerifiable, VERIFIED_FILE, verifiedDocument, verifiedPolicy } from "./verified-page";
import { BOOT_HINTS_PATH, bootLinks, parseBootHints, runtimeBoot, type BootHints } from "./boot-hints";
import { viewerParanoiaNotice } from "./paranoid";
import { assetResponse, etagMatches, immutableObject, type CacheContext } from "./immutable-cache";
import type { Env } from "./env";
import { brandAssets, brandImgSrc, brandMark } from "./brand";
import { icon, renderShell } from "./accounts/ui";
import { advanceTableMemo, tableMemo } from "./table-memo";
import { broadcastSummary, publicBroadcastKeys, recordPageVersion } from "./broadcasts";
import { cachedAccountEntitlements } from "./billing/entitlements";
import type { ServerTiming } from "./server-timing";
import { DEFAULT_VERSION_RETENTION } from "./billing/plans";
import { DEFAULT_BRANCH, branchesOf, canReadBranch, defaultBranchOf, resolveBranchDelivery, type LogBranchState } from "./branch-delivery";
import { logBranchState, pageLogId } from "./log-service";
import { firstLogRead } from "./log-edge";
import { knownPageBuiltins, pageBuiltins } from "./log-builtins";
import { sharedStaticOrigin } from "./urls";
import { adoptableSharedFiles, isServicePrincipal, releaseSharedFile, sharedFileKey, sharedFilesStored, storedFileImmutable, storedFileObject, takeHeldSharedFiles, takeSharedFiles, type FilePrincipal, type SharedFile } from "./shared-files";

function scanContent(body: ArrayBuffer): number {
  const text = new TextDecoder().decode(body.slice(0, 1024 * 1024));
  let score = 0;
  if (/<input\b[^>]*type\s*=\s*["']?password\b/i.test(text)) score += 5;
  if (/<form\b[^>]*action\s*=\s*["']?https?:\/\//i.test(text)) score += 4;
  if (/(?:github|google|microsoft|paypal|bank|openai)[\s\S]{0,100}(?:sign\s*in|log\s*in|password|verify\s+account)/i.test(text)) score += 4;
  if (/(?:coinhive|cryptonight|cryptominer|stratum\+tcp)/i.test(text)) score += 5;
  return score;
}

export interface VersionFile {
  path: string;
  hash: string;
  type: string;
  size: number;
}

export interface Pointers {
  current: number | null;
  latest: number | null;
}

export function pointers(t: Tendril): Pointers {
  const z = (n: number) => (n > 0 ? n : null);
  return { current: z(t.db.get("current", 0)), latest: z(t.db.get("latest", 0)) };
}


const QUOTA_BYTES = 'quota-bytes';
const DELETE_STORED_FILE = 'DELETE FROM stored_files WHERE hash = ? RETURNING size, quota_exempt';

/** The bytes of the page's own stored files that count against its storage. */
export function storedBytes(t: Tendril): number {
  return tableMemo(t, 'stored_files', QUOTA_BYTES, () =>
    t.db.one<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM stored_files WHERE quota_exempt = 0")?.n ?? 0);
}

/**
 * One write to `stored_files` that keeps `storedBytes` exact without summing the table again (once
 * for each file of a release read the whole table for each): `added` is what an insert counts, and a
 * delete returns the rows it removed (`RETURNING size, quota_exempt`). Any other write to the table
 * makes the next `storedBytes` sum it anew.
 */
export function writeStoredFile(t: Tendril, query: string, args: readonly unknown[], added = 0): void {
  const before = t.db.generation('stored_files');
  const removed = t.db.all<{ size: number; quota_exempt: number }>(query, ...args);
  advanceTableMemo<number>(t, 'stored_files', QUOTA_BYTES, before, 1,
    used => removed.reduce((left, row) => left - (row.quota_exempt ? 0 : row.size), used + added));
}

/** Serialize external storage effects for one content hash, across writers and GC. */
async function contentOperation<T>(t: Tendril, hash: string, operation: () => Promise<T>): Promise<T> {
  const previous = t.contentOperations.get(hash) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  t.contentOperations.set(hash, current);
  try { return await current; }
  finally { if (t.contentOperations.get(hash) === current) t.contentOperations.delete(hash); }
}

/**
 * `contentOperation` for several hashes at once: runs after the operations under way on any of
 * them, and the next on any of them runs after it. Queued at once for all, so it never waits on
 * one that waits on it.
 */
async function contentOperations<T>(t: Tendril, hashes: readonly string[], operation: () => Promise<T>): Promise<T> {
  const unique = [...new Set(hashes)];
  const previous = unique.map(hash => (t.contentOperations.get(hash) ?? Promise.resolve()).catch(() => {}));
  const current = Promise.all(previous).then(operation);
  for (const hash of unique) t.contentOperations.set(hash, current);
  try { return await current; }
  finally { for (const hash of unique) if (t.contentOperations.get(hash) === current) t.contentOperations.delete(hash); }
}

/** Called in the transaction that creates a durable reference to content. */
export function assertStoredContent(t: Tendril, files: Iterable<Pick<VersionFile, 'hash' | 'size'>>): void {
  for (const file of files) {
    const stored = t.db.one<{ size: number; status: string }>('SELECT size,status FROM stored_files WHERE hash=?', file.hash);
    if (!stored || stored.status !== 'ready' || stored.size !== file.size)
      throw new HttpError(409, 'content_unavailable', 'File content changed during preparation; upload the publication again');
  }
}

/** Reserve deletion synchronously; references cannot be added while R2 is awaited. Returns freed bytes. */
export async function deleteUnreferencedContent(t: Tendril, hash: string, olderThan?: number): Promise<number> {
  return contentOperation(t, hash, async () => {
    const file = t.transaction(() => {
      const stored = t.db.one<{ size: number; created_at: number; status: string; quota_exempt: number }>(
        'SELECT size,created_at,status,quota_exempt FROM stored_files WHERE hash=?',
        hash,
      );
      if (!stored || stored.status !== 'ready' || (olderThan !== undefined && stored.created_at >= olderThan)) return null;
      if (t.db.one('SELECT 1 AS present FROM version_files WHERE hash=? LIMIT 1', hash)) return null;
      writeStoredFile(t, "UPDATE stored_files SET status='deleting' WHERE hash=?", [hash]);
      return stored;
    });
    if (!file) return 0;
    // On failure the reservation remains. Another upload or a later GC pass can
    // recover it without allowing a publication to refer to uncertain bytes. The host's copy
    // goes when no other page refers to it.
    await releaseSharedFile(t.env, t.tid, hash);
    writeStoredFile(t, "DELETE FROM stored_files WHERE hash=? AND status='deleting' RETURNING size, quota_exempt", [hash]);
    if (!file.quota_exempt) await t.releaseGlobalBytes(file.size);
    return file.size;
  });
}

/** Remove the boot hints of a pruned host version. */
function cleanupPrunedVersionMeta(t: Tendril, prunedVersion: number): void {
  t.db.del(bootHintsKey(prunedVersion));
}

const bootHintsKey = (version: number) => `boot_hints:${version}`;

/** All host version numbers currently live on the default branch or any named branch. */
export function activeBranchVersions(t: Tendril): Set<number> {
  const active = new Set<number>();
  const cur = t.db.get<number>('current', 0);
  if (cur > 0) active.add(cur);
  for (const row of t.db.all<{ version: number }>('SELECT version FROM branch_versions')) {
    if (row.version > 0) active.add(row.version);
  }
  return active;
}

/**
 * Evict non-current host publication versions beyond `retentionCap` (keeping every active branch
 * head and optional `keepVersion`), and immediately garbage-collect unreferenced blobs.
 */
export async function enforceVersionRetention(
  t: Tendril,
  retentionCap?: number | null,
): Promise<{ prunedVersions: number[]; freedBytes: number }> {
  let cap = retentionCap;
  if (cap === undefined) {
    const owner = t.db.get<string | null>("owner_account", null);
    const ent = owner ? await cachedAccountEntitlements(t.env, owner).catch(() => null) : null;
    cap = ent?.quotas.versionRetention ?? DEFAULT_VERSION_RETENTION;
  }
  if (cap === null || cap < 1) return { prunedVersions: [], freedBytes: 0 };
  const prunedHashes = new Set<string>();
  const prunedVersions: number[] = [];
  t.transaction(() => {
    const protectedVersions = activeBranchVersions(t);
    const stale = t.db.all<{ version: number }>("SELECT version FROM versions ORDER BY version DESC")
      .filter(row => !protectedVersions.has(row.version))
      .slice(Math.max(0, cap - protectedVersions.size));
    for (const old of stale) {
      prunedVersions.push(old.version);
      for (const row of t.db.all<{ hash: string }>("SELECT DISTINCT hash FROM version_files WHERE version = ?", old.version)) {
        prunedHashes.add(row.hash);
      }
      t.db.run("DELETE FROM version_files WHERE version = ?", old.version);
      t.db.run("DELETE FROM versions WHERE version = ?", old.version);
      t.db.run("DELETE FROM trusted_versions WHERE version = ?", old.version);
      cleanupPrunedVersionMeta(t, old.version);
    }
  });
  let freedBytes = 0;
  for (const hash of prunedHashes) {
    freedBytes += await deleteUnreferencedContent(t, hash).catch(() => 0);
  }
  return { prunedVersions, freedBytes };
}

/**
 * Evict the oldest non-current host publication version and immediately garbage-collect
 * any content-addressed blobs that are no longer referenced. Never touches any active branch head.
 */
export async function pruneOldestNonCurrentVersion(t: Tendril): Promise<{ prunedVersion: number | null; freedBytes: number }> {
  const active = activeBranchVersions(t);
  const pruned = t.transaction(() => {
    const oldest = t.db.all<{ version: number }>(
      "SELECT version FROM versions ORDER BY version ASC",
    ).find(row => !active.has(row.version)) ?? null;
    if (!oldest) return null;
    const hashes = t.db.all<{ hash: string }>(
      "SELECT DISTINCT hash FROM version_files WHERE version = ?",
      oldest.version,
    ).map((r) => r.hash);
    t.db.run("DELETE FROM version_files WHERE version = ?", oldest.version);
    t.db.run("DELETE FROM versions WHERE version = ?", oldest.version);
    t.db.run("DELETE FROM trusted_versions WHERE version = ?", oldest.version);
    cleanupPrunedVersionMeta(t, oldest.version);
    return { version: oldest.version, hashes };
  });
  if (!pruned) return { prunedVersion: null, freedBytes: 0 };
  let freedBytes = 0;
  for (const hash of pruned.hashes) {
    freedBytes += await deleteUnreferencedContent(t, hash);
  }
  return { prunedVersion: pruned.version, freedBytes };
}

/**
 * Stores the bytes content-addressed: the host's one copy (shared-files.ts) and this page's
 * reference to it, for `principal` (who sent them). The bytes are written whether or not the host
 * held them already (the same bytes, checked against the hash), so an upload takes as long and does
 * as much either way: it tells no one whether another page held them. Prunes the oldest non-current
 * versions under storage pressure. Many files are stored together (`storeObjects`).
 */
export async function storeContents(
  t: Tendril,
  files: readonly { readonly body: ArrayBuffer; readonly type: string }[],
  options?: { pageLimit?: number | null; principal?: FilePrincipal; rewrite?: boolean },
): Promise<Array<{ hash: string; size: number }>> {
  const rewrite = options?.rewrite ?? true;
  const objects = await Promise.all(files.map(async ({ body, type }) => ({
    hash: await sha256Hex(body), size: body.byteLength, riskScore: () => scanContent(body), rewrite,
    put: (key: string) => t.env.FILES.put(key, body, { httpMetadata: { contentType: type } }).then(() => undefined),
  })));
  await storeObjects(t, objects, options);
  return objects.map(({ hash, size }) => ({ hash, size }));
}

/** `storeContents` of one file. */
export async function storeContent(
  t: Tendril,
  body: ArrayBuffer,
  type: string,
  options?: { pageLimit?: number | null; principal?: FilePrincipal },
): Promise<{ hash: string; size: number }> {
  return (await storeContents(t, [{ body, type }], options))[0]!;
}

/**
 * Store a file another page already holds under its content hash (a fork's publication copy):
 * this page refers to the host's copy, or, for a source that kept its own copy from before files
 * were shared, R2 streams that object to the host's copy, so the bytes never pass through a base64
 * or JSON round trip and are never buffered whole. The source's screening score is carried over;
 * the content hash and size were verified when the source stored it.
 */
export async function copyContent(
  t: Tendril,
  from: { sourceId: string; hash: string; size: number; type: string; riskScore: number },
  options?: { pageLimit?: number | null },
): Promise<{ hash: string; size: number }> {
  await storeObjects(t, [{ hash: from.hash, size: from.size, riskScore: () => from.riskScore,
    put: async key => {
      const object = await storedFileObject(t.env, from.sourceId, from.hash);
      if (!object) throw new HttpError(409, 'fork_asset_missing', 'A source publication file is no longer retained; publish the source again or fork from a connected peer.');
      if (object.size !== from.size) { await object.body.cancel(); throw new HttpError(500, 'fork_asset_corrupt', 'A source publication file has the wrong size'); }
      await t.env.FILES.put(key, object.body, { httpMetadata: { contentType: from.type } });
    } }], options);
  return { hash: from.hash, size: from.size };
}

/**
 * Of `hashes` (publication files this page is about to publish), take those the page does not hold
 * from the host's copies that `principal` may take without sending them (public files, and those
 * its own references hold: shared-files.ts), as storing them would; returns the rest, which the
 * publisher sends. A file only another account's private page holds is among the rest, as if the
 * host did not hold it.
 */
export async function takeHeldContent(t: Tendril, hashes: readonly string[], options: { pageLimit?: number | null; principal: FilePrincipal }): Promise<string[]> {
  const lacking = [...new Set(hashes)].filter(hash => !storedReady(t, hash));
  const held = lacking.length === 0 ? new Map<string, SharedFile>() : await adoptableSharedFiles(t.env, lacking, options.principal);
  const taken = held.size === 0 ? new Set<string>() : await takeHeldFiles(t, [...held.values()], options);
  return lacking.filter(hash => !taken.has(hash));
}

/**
 * Store `files` (host copies `principal` may adopt) without their bytes, as `storeObjects` stores
 * files with theirs: under every file's content lock at once, each file reserved in this page's
 * storage, the new bytes in the account's storage with one reservation, and every reference taken
 * in one D1 batch per `IN_CHUNK` files. A file the host
 * no longer holds (deleted meanwhile) is not taken and is undone alone; the publisher sends it.
 * Any other failure undoes them all. Under storage pressure the oldest non-current version is
 * pruned and the whole set is tried again. Returns the hashes taken.
 */
async function takeHeldFiles(t: Tendril, files: readonly SharedFile[], options: { pageLimit?: number | null; principal: FilePrincipal }): Promise<Set<string>> {
  const pageLimit = await resolvePageLimit(t, options);
  const hashes = files.map(file => file.hash);
  for (;;) {
    try {
      return await contentOperations(t, hashes, async () => {
        const reserved: Array<SharedFile & { quotaExempt: boolean }> = [];
        let globalBytes = 0;
        let referenced: string[] = [];
        const principalExempt = isServicePrincipal(options.principal);
        try {
          for (const file of files) {
            const quotaExempt = principalExempt || Boolean(file.serviceManaged);
            if (t.reserveStoredFile(file.hash, file.size, file.riskScore, pageLimit, { quotaExempt })) {
              reserved.push({ ...file, quotaExempt });
            }
          }
          const bytes = reserved.reduce((sum, file) => sum + (file.quotaExempt ? 0 : file.size), 0);
          if (bytes > 0) {
            await t.reserveGlobalBytes(bytes);
            globalBytes = bytes;
          }
          const { states, mismatched } = await takeHeldSharedFiles(t.env, t.tid, files, options.principal);
          referenced = [...states].filter(([, state]) => state !== 'absent').map(([hash]) => hash);
          if (mismatched.length > 0) throw new HttpError(422, 'digest_size_mismatch', 'Stored content has a different size');
          const taken = new Set<string>();
          for (const file of files) {
            let state = states.get(file.hash);
            // A host copy still being written: taken once its bytes are there, as `storeObjects` does
            if (state === 'writing') {
              if (await retryPublicationStorage(() => t.env.FILES.head(sharedFileKey(file.hash)))) {
                await sharedFilesStored(t.env, [file.hash]);
                state = 'ready';
              } else {
                await releaseSharedFile(t.env, t.tid, file.hash);
                referenced = referenced.filter(hash => hash !== file.hash);
              }
            }
            if (state === 'ready') taken.add(file.hash);
          }
          for (const hash of taken) writeStoredFile(t, "UPDATE stored_files SET status='ready' WHERE hash=?", [hash]);
          // What was not taken is undone alone: its row and its bytes
          const undone = reserved.filter(file => !taken.has(file.hash));
          for (const file of undone) writeStoredFile(t, DELETE_STORED_FILE, [file.hash]);
          const freed = undone.reduce((sum, file) => sum + (file.quotaExempt ? 0 : file.size), 0);
          if (freed > 0) await t.releaseGlobalBytes(freed);
          return taken;
        } catch (err) {
          for (const file of reserved) writeStoredFile(t, DELETE_STORED_FILE, [file.hash]);
          // The host's copy goes with the last reference
          for (const hash of referenced) {
            if (!reserved.some(file => file.hash === hash)) continue;
            try { await releaseSharedFile(t.env, t.tid, hash); } catch { /* the shared-file sweep can retry */ }
          }
          if (globalBytes > 0) await t.releaseGlobalBytes(globalBytes);
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 413 && (err.code === "quota" || err.code === "quota_exceeded")) {
        const { prunedVersion } = await pruneOldestNonCurrentVersion(t);
        if (prunedVersion !== null) continue;
      }
      throw err;
    }
  }
}

/** The page's storage limit `options` give, or its owner's plan's. */
async function resolvePageLimit(t: Tendril, options?: { pageLimit?: number | null }): Promise<number | undefined> {
  const pageLimit = options && 'pageLimit' in options
    ? options.pageLimit
    : await (() => {
        const owner = t.db.get<string | null>("owner_account", null);
        return owner
          ? cachedAccountEntitlements(t.env, owner).then(e => e.quotas.pageStorageBytes, () => undefined)
          : Promise.resolve(undefined);
      })();
  return pageLimit ?? undefined;
}

function storedReady(t: Tendril, hash: string): boolean {
  return t.db.one<{ status: string }>('SELECT status FROM stored_files WHERE hash=?', hash)?.status === 'ready';
}

/** R2 writes one store keeps in flight (Cloudflare Workers' 6 simultaneous outgoing connections). */
const STORE_CONCURRENCY = 6;

/** A file to store: its content hash and size, its screening score, and how to write its bytes under a key. */
interface StoredObject {
  readonly hash: string;
  readonly size: number;
  readonly riskScore: () => number;
  readonly put: (key: string) => Promise<void>;
  /** Write the bytes even when the host holds them (an upload: the same steps either way). */
  readonly rewrite?: boolean;
}

/**
 * Store `input` together, as one file at a time would, under every file's content lock at once:
 * each file reserved in this page's storage, the new bytes in the account's storage with one
 * reservation, every reference to the host's copy taken in one D1 batch per `IN_CHUNK` files
 * (a copy being deleted is asked for again shortly), each file's bytes written to R2
 * (`STORE_CONCURRENCY` at a time), and the written copies marked ready in one D1 call per chunk.
 * One file at a time cost three D1 round trips each: a release upload of 20 files took a second.
 * Any failure undoes them all. Under storage pressure the oldest non-current version is pruned and
 * the whole set is tried again.
 */
async function storeObjects(t: Tendril, input: readonly StoredObject[], options?: { pageLimit?: number | null; principal?: FilePrincipal }): Promise<void> {
  const files = [...new Map(input.map(file => [file.hash, file])).values()];
  if (files.length === 0) return;
  const pageLimit = await resolvePageLimit(t, options);
  const principal = options?.principal ?? null;
  const quotaExempt = isServicePrincipal(principal);
  for (;;) {
    try {
      await contentOperations(t, files.map(file => file.hash), async () => {
        const scored = files.map(file => ({ file, riskScore: file.riskScore() }));
        const reserved = new Set<string>();
        const referenced = new Set<string>();
        let globalBytes = 0;
        try {
          for (const { file, riskScore } of scored) {
            if (t.reserveStoredFile(file.hash, file.size, riskScore, pageLimit, { quotaExempt })) reserved.add(file.hash);
          }
          const bytes = quotaExempt ? 0 : files.filter(file => reserved.has(file.hash)).reduce((sum, file) => sum + file.size, 0);
          if (bytes > 0) {
            await t.reserveGlobalBytes(bytes);
            globalBytes = bytes;
          }
          const states = new Map<string, 'ready' | 'writing'>();
          let asking = scored.map(({ file, riskScore }) => ({ hash: file.hash, size: file.size, riskScore }));
          for (let attempt = 0; asking.length > 0; attempt++) {
            if (attempt === 5) throw new HttpError(503, 'storage_unavailable', 'File storage is temporarily unavailable. Retry the same publication.');
            if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
            const taken = await takeSharedFiles(t.env, t.tid, asking, { principal, now: t.now() });
            for (const [hash, state] of taken.states) if (state !== 'busy') { states.set(hash, state); referenced.add(hash); }
            if (taken.mismatched.length > 0) throw new HttpError(422, 'digest_size_mismatch', 'Stored content has a different size');
            asking = asking.filter(file => taken.states.get(file.hash) === 'busy');
          }
          // An upload writes its bytes whether the host held them or not (the same steps either way)
          const writing = files.filter(file => states.get(file.hash) === 'writing' || file.rewrite);
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(STORE_CONCURRENCY, writing.length) }, async () => {
            for (let file; (file = writing[next++]);) {
              const key = sharedFileKey(file.hash);
              if (states.get(file.hash) === 'ready') {
                await retryPublicationStorage(() => file.put(key));
              } else {
                const head = await retryPublicationStorage(() => t.env.FILES.head(key));
                if (!head) await retryPublicationStorage(() => file.put(key));
              }
            }
          }));
          await sharedFilesStored(t.env, writing.map(file => file.hash));
          for (const file of files) writeStoredFile(t, "UPDATE stored_files SET status='ready' WHERE hash=?", [file.hash]);
        } catch (err) {
          for (const hash of reserved) writeStoredFile(t, DELETE_STORED_FILE, [hash]);
          // The host's copy goes with the last reference (a copy this call wrote included)
          for (const hash of reserved) {
            if (!referenced.has(hash)) continue;
            try { await releaseSharedFile(t.env, t.tid, hash); } catch { /* the shared-file sweep can retry */ }
          }
          if (globalBytes > 0) await t.releaseGlobalBytes(globalBytes);
          throw err;
        }
      });
      return;
    } catch (err) {
      if (err instanceof HttpError && err.status === 413 && (err.code === "quota" || err.code === "quota_exceeded")) {
        const { prunedVersion } = await pruneOldestNonCurrentVersion(t);
        if (prunedVersion !== null) continue;
      }
      throw err;
    }
  }
}

async function retryPublicationStorage<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (!/\(10001\)\s*$/.test(String(error))) throw error;
      if (attempt === 3) throw new HttpError(503, 'storage_unavailable', 'File storage is temporarily unavailable. Retry the same publication.');
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

export function versionFiles(t: Tendril, version: number): VersionFile[] {
  return t.db.all<VersionFile>("SELECT path, hash, type, size FROM version_files WHERE version = ? ORDER BY path", version);
}

export function versionFile(t: Tendril, version: number, path: string): VersionFile | null {
  return publicationIndex(t, version)?.files.get(path) ?? null;
}

interface PublicationIndex {
  branch: string;
  riskScore: number;
  entry: string;
  runtime: { id: string; version: string; features: PublicationManifest["runtime"]["features"] };
  files: ReadonlyMap<string, VersionFile>;
  assets: PublicationManifest["assets"];
  /** The build's first-visit boot hints for the entry document (boot-hints.ts), if it wrote any. */
  boot: BootHints | null;
  /** A verified page's (verified-page.ts). */
  verified: boolean;
}

/**
 * One retained version's row and file map, read once per live object. Versions
 * and their file lists are immutable once committed; pruning deletes rows, which
 * discards this memo through its declared table dependencies.
 */
function publicationIndex(t: Tendril, version: number): PublicationIndex | null {
  if (!(version > 0)) return null;
  return t.db.cached(`files:publication:${version}`, () => {
    const row = t.db.one<{ branch: string | null; risk_score: number; entry: string; runtime_id: string; runtime_version: string; runtime_features: string }>(
      "SELECT branch, risk_score, entry, runtime_id, runtime_version, runtime_features FROM versions WHERE version = ?", version);
    if (!row) return null;
    const list = versionFiles(t, version);
    return Object.freeze({
      branch: row.branch || "main",
      riskScore: row.risk_score ?? 0,
      entry: row.entry ?? "index.html",
      runtime: Object.freeze({ id: row.runtime_id, version: row.runtime_version, features: JSON.parse(row.runtime_features) }),
      files: new Map(list.map(file => [file.path, Object.freeze(file)])),
      assets: Object.freeze(list.map(file => Object.freeze({ path: file.path, sha256: file.hash, type: file.type, size: file.size }))) as PublicationManifest["assets"],
      boot: t.db.get<BootHints | null>(bootHintsKey(version), null),
      verified: list.some(file => file.path === VERIFIED_FILE),
    });
  }, ["versions", "version_files"]);
}

/**
 * Creates version latest+1 from a complete signed file map and selects it atomically when its
 * branch is the page's default (`isDefault`; the `main` branch when the caller does not say, as
 * before the page has a log: afterwards the log's `default` route names it).
 */
export async function createVersion(t: Tendril, files: Map<string, VersionFile>, message: string | null, by: string | null,
  options: {
    entry: string;
    branch?: string;
    isDefault?: boolean;
    beforeCommit: () => Promise<void>;
    commit: (version: number) => void;
    /** Optional in-memory entry HTML / boot hints text already verified by an internal caller (avoids R2 re-reads). */
    entryHtml?: string;
    bootHintsJson?: string;
    versionRetention?: number | null;
  }): Promise<number> {
  const entry = options.entry;
  const branch = options.branch ?? DEFAULT_BRANCH;
  if (!files.has(entry) || !isHtmlType(files.get(entry)!.type)) throw new HttpError(400, "bad_publication", "The publication requires its declared HTML entry");
  const refused = files.has(VERIFIED_FILE) ? notVerifiable(files.keys(), entry) : null;
  if (refused) throw new HttpError(400, "not_verifiable", refused);
  if (files.size > MAX_FILES_PER_VERSION) throw new HttpError(413, "too_many_files", `At most ${MAX_FILES_PER_VERSION} files per version`);
  let riskScore = 0;
  const riskFlags: string[] = [];
  for (const file of files.values()) {
    const scan = t.db.one<{ risk_score: number }>("SELECT risk_score FROM stored_files WHERE hash = ?", file.hash);
    if (scan) riskScore += scan.risk_score;
    if (/\.(?:exe|dll|apk|dmg|msi|bat|scr)$/i.test(file.path) && file.size > 256 * 1024) {
      riskScore += 5;
      riskFlags.push("large_executable");
    }
  }
  if (riskScore >= 5) riskFlags.push("static_screening");
  const owner = t.db.get<string | null>("owner_account", null);
  const [account, ent] = await Promise.all([
    riskScore >= 5 && owner ? t.env.ACCOUNTS.prepare("SELECT created_at FROM accounts WHERE id = ?").bind(owner).first<{ created_at: number }>() : Promise.resolve(null),
    options.versionRetention !== undefined ? Promise.resolve(null) : (owner ? cachedAccountEntitlements(t.env, owner).catch(() => null) : Promise.resolve(null)),
  ]);
  const retentionCap = options.versionRetention !== undefined ? options.versionRetention : (ent?.quotas.versionRetention ?? DEFAULT_VERSION_RETENTION);
  const shouldHold = riskScore >= 5 && !!account && account.created_at > t.now() - 7 * 24 * 60 * 60_000;
  if (shouldHold) {
    await t.hold("High static screening score on young account");
  }
  await options.beforeCommit();
  // Both files read together: a release's save waits for this
  const entryFile = files.get(entry), hintsFile = files.get(BOOT_HINTS_PATH);
  const textOf = async (file: VersionFile | undefined, given: string | undefined, max: number, part?: R2GetOptions): Promise<string | null> => given ?? (file && t.env.FILES && (part || file.size <= max)
    ? await storedFileObject(t.env, t.tid, file.hash, part).then(obj => obj?.text() ?? null).catch(() => null) : null);
  const [entryText, hintsText] = await Promise.all([
    textOf(entryFile, options.entryHtml, 65536, { range: { offset: 0, length: 65536 } }),
    textOf(hintsFile, options.bootHintsJson, 16 * 1024),
  ]);
  // Extract authored <link rel="icon"> and <meta name="theme-color"> from entry HTML once at publish time
  // so manifest.webmanifest, /dashboard, and icon rasterization share one canonical SSOT.
  let authoredBranding: ReturnType<typeof extractAuthoredBranding> | null = null;
  try {
    if (entryText !== null) authoredBranding = extractAuthoredBranding(entryText.slice(0, 65536), files, allPageBases(t));
  } catch { /* non-fatal; falls back to meta/generated icon */ }
  // The build's boot hints, validated against this version's files once (boot-hints.ts).
  let bootHints: BootHints | null = null;
  try {
    if (hintsFile && hintsFile.size <= 16 * 1024 && hintsText !== null) {
      const served = new Map([...files.values()].map(file => [file.path, { ...file, type: servedFileType(file.path, file.type) }]));
      bootHints = parseBootHints(hintsText, served, entry);
    }
  } catch { /* Non-fatal: the document loads without boot hints. */ }
  const publishedAt = t.now();
  const prunedHashes = new Set<string>();
  const n = t.transaction(() => {
    assertStoredContent(t, files.values());
    const next = t.db.get<number>("latest", 0) + 1;
    t.db.run("INSERT INTO versions (version, created_at, runtime_id, runtime_version, runtime_features, message, by, risk_score, risk_flags, branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      next, publishedAt, runtimeRelease.id, runtimeRelease.version, JSON.stringify(runtimeRelease.features), message, by, riskScore, JSON.stringify(riskFlags), branch);
    for (const f of files.values()) {
      t.db.run("INSERT INTO version_files (version, path, hash, type, size) VALUES (?, ?, ?, ?, ?)", next, f.path, f.hash, servedFileType(f.path, f.type), f.size);

    }
    t.db.run("UPDATE versions SET entry=? WHERE version=?", entry, next);
    if (bootHints) t.db.set(bootHintsKey(next), bootHints);
    t.db.set("latest", next);
    const isDefaultBranch = options.isDefault ?? branch === DEFAULT_BRANCH;
    if (isDefaultBranch) {
      t.db.set("current", next);
      if (authoredBranding) {
        if (authoredBranding.icon) t.db.set("authored_icon", authoredBranding.icon);
        else t.db.del("authored_icon");
        if (authoredBranding.themeColor) t.db.set("authored_theme_color", authoredBranding.themeColor);
        else t.db.del("authored_theme_color");
      }
    }
    options.commit(next);
    addActivity(t, {
      kind: "version",
      summary: `Version ${next}${isDefaultBranch ? "" : ` (${branch})`} pushed (${files.size} file${files.size === 1 ? "" : "s"})${message ? `: ${message}` : ""}`,
      by,
      source: "server",
    });
    if (retentionCap !== null && retentionCap >= 1) {
      const protectedVersions = activeBranchVersions(t);
      protectedVersions.add(next);
      const stale = t.db.all<{ version: number }>("SELECT version FROM versions ORDER BY version DESC")
        .filter(row => !protectedVersions.has(row.version))
        .slice(Math.max(0, retentionCap - protectedVersions.size));
      for (const old of stale) {
        for (const row of t.db.all<{ hash: string }>("SELECT DISTINCT hash FROM version_files WHERE version = ?", old.version)) {
          prunedHashes.add(row.hash);
        }
        t.db.run("DELETE FROM version_files WHERE version = ?", old.version);
        t.db.run("DELETE FROM versions WHERE version = ?", old.version);
        t.db.run("DELETE FROM trusted_versions WHERE version = ?", old.version);
        cleanupPrunedVersionMeta(t, old.version);
      }
    }
    return next;
  });
  // Immediately garbage-collect blobs that belonged only to pruned versions so
  // old JS bundles never linger in R2 or eat into account/page storage quotas.
  for (const hash of prunedHashes) {
    await deleteUnreferencedContent(t, hash).catch(() => {});
  }
  t.afterCommit(() => recordPageVersion(t.env, t.tid, n, runtimeRelease.id, runtimeRelease.version, publishedAt));
  return n;
}

/**
 * Only a verified signed publication transaction selects the current code version, the default
 * branch's (optionally for a named branch: its served release, or the selected version when that
 * one was published on it before the page had a log).
 */
export function servedVersion(t: Tendril, branch?: string): number {
  const current = t.db.get<number>('current', 0);
  if (branch === undefined) return current;
  const row = t.db.one<{ version: number }>('SELECT version FROM branch_versions WHERE branch = ?', branch);
  if (row && row.version > 0) return row.version;
  return current > 0 && publicationIndex(t, current)?.branch === branch ? current : 0;
}

/** Who reads a branch (`all`, `members` or `restricted`): `all` when it has no policy. */
function branchReadMode(source: LogBranchState, branch: string): string {
  const policy = branchesOf(source).branches[branch]?.policy as { read?: { mode?: string } } | undefined;
  return policy?.read?.mode ?? 'all';
}

/**
 * A pinned `_publications/<n>/<path>` request resolved to its immutable file, or `document` when
 * the full page path must answer it (HTML injection, directory index, owner review, archived page).
 */
export function pinnedPublicationFile(t: Tendril, version: number, path: string, role: string, finalized = false,
  control?: LogBranchState | null, principal?: Principal):
  { file: VersionFile; finalized: boolean; branchPublic: boolean } | { document: true } | { missing: true } | { restricted: true } | { branchForbidden: true } {
  const index = Number.isSafeInteger(version) ? publicationIndex(t, version) : null;
  if (!index) return { missing: true };
  if (control && principal) {
    const access = canReadBranch(t, control, principal, index.branch);
    if (!access.allowed) return access.hidden ? { missing: true } : { branchForbidden: true };
  }
  if (index.riskScore >= 5) return role === "owner" ? { document: true } : { restricted: true };
  const file = path === "" || path.endsWith("/") ? null : index.files.get(path) ?? null;
  if (!file || isHtmlType(file.type) || (isDocumentType(file.type) && verifiedPage(t, control))) return path === "" || path.endsWith("/") || file ? { document: true } : { missing: true };
  const branchPublic = t.db.get<boolean>('open_readers', false) && (!control || branchReadMode(control, index.branch) === 'all');
  return { file, finalized, branchPublic };
}

/**
 * A version's pinned files for one authorized principal, resolved in bulk: the Worker keeps it
 * briefly and answers each file request of a visit with `resolvePinnedFile` (the same rules as
 * `pinnedPublicationFile`) instead of one page-object check per file. `null` when the version
 * has too many files for one grant (each file is then checked on its own).
 */
export type PinnedGrant = { missing: true } | { restricted: true } | { branchForbidden: true } | { document: true } | { files: Record<string, VersionFile>; finalized: boolean; branchPublic: boolean };
export const MAX_PINNED_GRANT_FILES = 4_000;

export function pinnedPublicationGrant(t: Tendril, version: number, role: string, finalized = false,
  control?: LogBranchState | null, principal?: Principal): PinnedGrant | null {
  const index = Number.isSafeInteger(version) ? publicationIndex(t, version) : null;
  if (!index) return { missing: true };
  if (control && principal) {
    const access = canReadBranch(t, control, principal, index.branch);
    if (!access.allowed) return access.hidden ? { missing: true } : { branchForbidden: true };
  }
  if (index.riskScore >= 5) return role === "owner" ? { document: true } : { restricted: true };
  if (index.files.size > MAX_PINNED_GRANT_FILES) return null;
  const files: Record<string, VersionFile> = {};
  for (const [path, file] of index.files) files[path] = file;
  // Which of them can run scripts depends on what the page is now, so each is asked for by itself
  if ([...index.files.values()].some(file => !isHtmlType(file.type) && isDocumentType(file.type)) && verifiedPage(t, control)) return null;
  const branchPublic = t.db.get<boolean>('open_readers', false) && (!control || branchReadMode(control, index.branch) === 'all');
  return { files, finalized, branchPublic };
}

/** One path under a `PinnedGrant`: `pinnedPublicationFile`'s answer for it. */
export function resolvePinnedFile(grant: PinnedGrant, path: string):
  { file: VersionFile; finalized: boolean; branchPublic: boolean } | { document: true } | { missing: true } | { restricted: true } | { branchForbidden: true } {
  if (!("files" in grant)) return grant;
  if (path === "" || path.endsWith("/")) return { document: true };
  const file = Object.hasOwn(grant.files, path) ? grant.files[path]! : null;
  if (!file) return { missing: true };
  // An HTML file, like a directory, is answered by the full page path.
  return isHtmlType(file.type) ? { document: true } : { file, finalized: grant.finalized, branchPublic: grant.branchPublic === true };
}

export function listVersions(t: Tendril) {
  const rows = t.db.all(
    "SELECT v.version, v.created_at, v.message, v.by, (SELECT COUNT(*) FROM version_files f WHERE f.version = v.version) AS files FROM versions v ORDER BY v.version DESC",
  );
  return rows.map((r) => {
    const out: Record<string, unknown> = { version: r.version, created_at: r.created_at, message: r.message ?? null, files: r.files };
    if (r.by) out.by = r.by;
    return out;
  });
}

/** The actual immutable URLs used by this publication, including its runtime. */
export function publicationManifest(t: Tendril, version: number, base: string): PublicationManifest {
  if (version > 0) {
    const index = publicationIndex(t, version);
    if (!index) throw new HttpError(404, "publication_not_found", "The publication is no longer retained");
    return { id: String(version), base: `${base}_publications/${version}/`, entry: index.entry, assets: index.assets as PublicationManifest["assets"],
      runtime: { ...index.runtime, base: `/_tendril/runtime/${index.runtime.id}/` } };
  }
  return { id: "0", base, entry: "index.html", assets: [],
    runtime: { id: runtimeRelease.id, version: runtimeRelease.version, features: runtimeRelease.features as PublicationManifest["runtime"]["features"], base: `/_tendril/runtime/${runtimeRelease.id}/` } };
}

/** Injected documents keyed by their complete input tag; bounded per live object. */
const injectedHtml = new WeakMap<Tendril, Map<string, string>>();
const MAX_INJECTED_DOCUMENTS = 8;
const MAX_INJECTED_BYTES = 2 * 1024 * 1024;

function rememberInjected(t: Tendril, tag: string, html: string): void {
  if (html.length > MAX_INJECTED_BYTES) return;
  let map = injectedHtml.get(t);
  if (!map) injectedHtml.set(t, map = new Map());
  if (!map.has(tag) && map.size >= MAX_INJECTED_DOCUMENTS) map.delete(map.keys().next().value!);
  map.set(tag, html);
}

/** Whether what this page shows people now is verified. */
function verifiedPage(t: Tendril, control?: LogBranchState | null): boolean {
  return publicationIndex(t, servedVersion(t, defaultBranchOf(control ?? null)))?.verified === true;
}

/** Build runtime branch metadata for `window.__TENDRIL__.branch`. */
function buildBranchInfo(
  t: Tendril,
  control: LogBranchState | null,
  principal: Principal | undefined,
  base: string,
  activeBranch: string,
): BranchRuntimeInfo {
  const defBranch = defaultBranchOf(control);
  let readable: string[];
  let isPersonal = false;
  if (control) {
    const { branches } = branchesOf(control);
    isPersonal = (branches[activeBranch]?.policy as { kind?: string } | undefined)?.kind === "personal";
    readable = Object.keys(branches).filter(name =>
      (!principal || canReadBranch(t, control, principal, name).allowed)
      && (servedVersion(t, name) > 0 || name === activeBranch),
    );
    if (!readable.includes(activeBranch)) readable.unshift(activeBranch);
  } else {
    readable = [activeBranch];
  }
  return { id: activeBranch, base: `${base}~${activeBranch}/`, defaultBranch: defBranch, isPersonal, readable };
}

/** Serve exact published bytes and their pinned runtime. */
export async function servePageFile(t: Tendril, req: Request, base: string, rest: string,
  role: "owner" | "guest" | "display", accountId: string | null, linkId: string | null = null, timing?: ServerTiming,
  principal?: Principal): Promise<Response> {
  const application = selectedApplication(t);
  // The page log's branch rules: its releases, routes and read policies
  const control = await logBranchState(t);

  // Explicit branch bare path `P~<branch>` (missing trailing slash) -> 302 redirect to `P~<branch>/`.
  const bareBranch = /^~([a-z0-9][a-z0-9_-]{0,47})$/.exec(rest);
  if (bareBranch) {
    const branch = bareBranch[1]!;
    if (principal) {
      const access = canReadBranch(t, control, principal, branch);
      if (!access.allowed) {
        throw new HttpError(access.hidden ? 404 : 403, access.hidden ? "not_found" : "branch_forbidden",
          access.hidden ? "Not found" : "You do not have access to this branch");
      }
    }
    const reqUrl = new URL(req.url);
    return new Response(null, { status: 302, headers: { Location: `${base}~${branch}/${reqUrl.search}`, "Cache-Control": "private, no-store" } });
  }

  const explicitBranch = /^~([a-z0-9][a-z0-9_-]{0,47})\/(.*)$/.exec(rest);
  const pinned = !explicitBranch ? /^_publications\/([1-9][0-9]*)\/(.*)$/.exec(rest) : null;
  let activeBranch = defaultBranchOf(control);
  let personalized = false;
  let version = 0;

  if (explicitBranch) {
    activeBranch = explicitBranch[1]!;
    rest = explicitBranch[2]!;
    const decision = resolveBranchDelivery(t, control, principal ?? null, activeBranch);
    if (!decision.allowed) {
      throw new HttpError(decision.status, decision.code, decision.message);
    }
    version = servedVersion(t, activeBranch);
    if (version === 0 && control && !branchesOf(control).branches[activeBranch] && activeBranch !== decision.defaultBranch) {
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" } });
    }
  } else if (pinned) {
    version = Number(pinned[1]);
  } else {
    const decision = resolveBranchDelivery(t, control, principal ?? null, null);
    if (!decision.allowed) {
      throw new HttpError(decision.status, decision.code, decision.message);
    }
    activeBranch = decision.branch;
    personalized = decision.personalized;
    version = servedVersion(t, activeBranch);
  }

  const index = Number.isSafeInteger(version) ? publicationIndex(t, version) : null;
  if (pinned) {
    if (!index) throw new HttpError(404, "publication_not_found", "The publication is no longer retained");
    activeBranch = index.branch;
    const decision = resolveBranchDelivery(t, control, principal ?? null, activeBranch);
    if (!decision.allowed) {
      throw new HttpError(decision.status, decision.code, decision.message);
    }
    rest = pinned[2]!;
  }
  const risk = index?.riskScore ?? 0;
  if (risk >= 5 && role !== "owner") {
    throw new HttpError(403, 'publication_restricted', 'This publication requires owner review');
  }
  if (risk >= 5 && role === "owner" && accountId &&
    !t.db.one("SELECT 1 AS x FROM trusted_versions WHERE account_id = ? AND version = ?", accountId, version)) {
    const html = renderShell({
      title: "Review this version",
      brand: brandMark(brandAssets(), base),
      nav: `<a class="nav-link" href="${base}_tendril/manage">Page settings</a>`,
      footer: "",
      themeToggle: false,
      body: `<section class="card danger"><span class="eyebrow" style="color:var(--danger)">${icon("shield")} Security review</span><h1>Review this page before opening it</h1><p class="lead">This version asks for passwords, sends data elsewhere, or contains another risky pattern. Tendriller never asks for passwords. Continue only if you trust the agent that made it.</p><form method="post" action="${base}_tendril/trust-version"><input type="hidden" name="version" value="${version}"><div class="actions"><button type="submit">Continue to page</button><a class="button secondary" href="${base}_tendril/manage">Page settings</a></div></form></section>`,
    });
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; img-src 'self'${brandImgSrc()}; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'` } });
  }

  const defaultEntry = index?.entry ?? "index.html";
  let path = rest === "" ? defaultEntry : rest;
  let file = index?.files.get(path) ?? null;
  if (!file && index && (rest === "" || rest.endsWith("/"))) {
    path = (rest === "" ? "" : rest) + "index.html";
    file = index.files.get(path) ?? null;
  }
  const pinnedCache = `private, max-age=${PROVISIONAL_ASSET_MAX_AGE_S}`;
  const headers = new Headers({ "Cache-Control": pinned ? pinnedCache : "private, no-cache", "X-Tendril-Version": String(version), "X-Tendril-Publication": String(version), "X-Tendril-Branch": activeBranch, "X-Content-Type-Options": "nosniff" });
  const branding = () => ({ name: t.db.get("name", "Tendril"), shortName: t.db.get<string | null>("short_name", null),
    themeColor: t.db.get<string | null>("theme_color", null), icon: t.db.get<string | null>("icon", null) });

  const linkView = linkId ? t.db.get<string | null>(`link_view:${linkId}`, null) : null;
  const forkInfo = buildBranchInfo(t, control, principal, base, activeBranch);

  if (!file) {
    if (rest === "") {
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.delete("X-Tendril-Publication");
      headers.set("Cache-Control", "no-store");
      const html = injectRuntime(holdingPage(t.db.get("name", "Tendril")), { id: t.tid, base, version, application, branch: forkInfo, documentPath: null, features: t.features(), publication: null, viewerRole: role, ...(linkView ? { defaultView: linkView } : {}), branding: branding() });
      return new Response(html, { headers });
    }
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" } });
  }

  const rawPinnedAsset = pinned !== null && (req.headers.get("x-tendril-raw-asset") === "1" || new URL(req.url).searchParams.get("raw") === "1");
  headers.set("Content-Type", rawPinnedAsset ? "application/octet-stream" : file.type);
  if (isDocumentType(file.type) && !index!.verified && verifiedPage(t, control)) headers.set("Content-Security-Policy", APART);
  if (!isHtmlType(file.type) || rawPinnedAsset) {
    if (rawPinnedAsset) {
      headers.set("Content-Disposition", "attachment");
      headers.set("Content-Security-Policy", "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    }
    headers.set("ETag", `"${file.hash}"`);
    if (etagMatches(req.headers.get("If-None-Match"), headers.get("ETag")!)) return new Response(null, { status: 304, headers });
    // Admission, publication retention, risk review, and file membership have all
    // been checked. Cache only verified source bytes.
    const obj = await readStored(t, file, req, timing);
    if (!obj) return new Response("File content missing", { status: 500 });
    headers.set("Content-Length", String(file.size));
    return assetResponse(req, new Response(obj.body, { headers }));
  }

  // The authored publication is immutable; its injected resident addresses are
  // current host configuration. Reloading may refresh them without changing
  // the publication or adding a discovery poll to a running application.
  // Every injected input is metadata, so a revalidation is answered before any
  // byte read, and an unchanged document is rendered once per live object.
  headers.set("Cache-Control", "private, no-cache");
  if (personalized) headers.append("Vary", "Cookie");
  const metaStart = Date.now();
  // Only a navigation of the signed-in viewer's own document carries their paranoid notice; the
  // offline copy the service worker saves (a non-navigation fetch) never does.
  const navigation = req.headers.get("Sec-Fetch-Mode") === "navigate" && role !== "display";
  const [broadcastKeys, bcSummary, appleIcon, paranoia] = await Promise.all([
    publicBroadcastKeys(t.env).then(r => r.keys).catch(() => []),
    broadcastSummary(t.env).catch(() => ({ latestSeq: 0, activeCount: 0, criticalCount: 0 })),
    appleTouchIcon(t, base, new URL(base, req.url).href, { background: true }).catch(() => null),
    navigation ? viewerParanoiaNotice(t, accountId).catch(() => null) : null,
  ]);
  timing?.add("meta", Date.now() - metaStart);
  const pubManifest = publicationManifest(t, version, base);
  // The build's boot hints apply to the document they were computed for (the entry).
  const boot = index?.boot && index.boot.document === path ? index.boot : null;
  // Encrypted shells and declarative pages point their Worker at `/_tendril/sdk/kit-page-worker.mjs`
  // (always served from `runtimeRelease.id`) with `wasm: []` in `tendriller-boot.json`. Preload and
  // precompile that exact shared `quickjs-ng.wasm` from the document (103 Early Hints + `prestart.ts`)
  // so even already-published pages hand the Worker an already-compiled WebAssembly.Module instead
  // of starting a cold WASM fetch after its script loads.
  const rawRuntimeBoot = boot ? runtimeBoot(boot) : undefined;
  if (rawRuntimeBoot && rawRuntimeBoot.wasm.length === 0 && pageLogId(t) !== null && t.db.get("log_builtins", null) === null) {
    await pageBuiltins(t).catch(() => {});
  }
  const reqOrigin = req.headers.get("x-tendril-origin") ?? req.url;
  const staticOrigin = !index!.verified && !paranoia ? sharedStaticOrigin(t.env, new URL(reqOrigin)) : null;
  const sharedRuntimeBase = staticOrigin ? `${staticOrigin}/_tendril/runtime/${runtimeRelease.id}/` : undefined;
  const sharedWasm = (name: string) => `${staticOrigin ?? ""}/_tendril/runtime/${runtimeRelease.id}/wasm/${name}.wasm`;
  // A page whose programs use SQL (its log's boot answer names it, log-builtins.ts) needs SQLite-CAS
  // before it can show anything. Asked for only when the log names it, it arrives last of all; asked
  // for with the document, it shares the line with the program files.
  const sharedRuntimeWasm = [sharedWasm("quickjs-ng"), ...(knownPageBuiltins(t).includes("chronolog:sqlite") ? [sharedWasm("sqlite-cas")] : [])];
  // A private page's shell is one import into the shared SDK, and so is its Worker
  const shared = boot?.modules.includes("shell.mjs") && !index!.verified
    ? { base: `${staticOrigin ?? ""}/_tendril/sdk/`, ...runtimeRelease.pageBoot } : undefined;
  const runtimeBootHints = rawRuntimeBoot
    ? { ...rawRuntimeBoot, ...(rawRuntimeBoot.wasm.length > 0 ? {} : { wasm: sharedRuntimeWasm }), ...(shared ? { shared } : {}) }
    : undefined;
  const rasterIcon = rasterFavicon(t, base);
  const brand = branding();
  const rasterReq = iconRasterRequest(t, role);
  const features = t.features();
  const firstLog = t.db.get<boolean>("open_readers", false) ? pageLogId(t) : null;
  const config = {
    id: t.tid, base, version, application, branch: forkInfo, documentPath: path, features, publication: pubManifest,
    broadcastKeys,
    ...(bcSummary.activeCount > 0 ? { broadcastLatestSeq: bcSummary.latestSeq } : {}),
    viewerRole: role,
    signedOut: role === "guest" && !accountId,
    ...(role === "guest" && !accountId && firstLog !== null ? { firstLogRead: firstLogRead(firstLog) } : {}),
    ...(linkView ? { defaultView: linkView } : {}),
    branding: { ...brand, appleIcon, rasterIcon },
    iconRaster: rasterReq,
    ...(runtimeBootHints ? { boot: runtimeBootHints } : {}),
    ...(paranoia ? { paranoia } : {}),
    ...(sharedRuntimeBase ? { sharedRuntimeBase } : {}),
    ...(t.env.APPROVAL_HOST ? { approvalOrigin: `https://${t.env.APPROVAL_HOST.toLowerCase()}` } : {}),
  };
  if (paranoia) {
    // One viewer's own document: never stored by any cache, never memoized, never revalidated.
    headers.set("Cache-Control", "private, no-store");
    headers.append("Vary", "Cookie");
  }
  if (index!.verified) {
    const html = injectRuntime(verifiedDocument(brand.name), config);
    headers.set("Content-Security-Policy", await verifiedPolicy(html, req.headers.get("x-tendril-origin") ?? new URL(req.url).origin, base));
    headers.set(WAICT_HEADER, waictPolicy(t.env));
    if (paranoia) return new Response(req.method === "HEAD" ? null : html, { headers });
    headers.set("ETag", `W/"${(await sha256Hex(html)).slice(0, 24)}"`);
    if (etagMatches(req.headers.get("If-None-Match"), headers.get("ETag")!)) return new Response(null, { status: 304, headers });
    return new Response(req.method === "HEAD" ? null : html, { headers });
  }
  // The tag covers the authored bytes (by hash) and every injected value.
  const htmlTag = `W/"${(await sha256Hex(`${file.hash}|${JSON.stringify(config)}`)).slice(0, 24)}"`;
  if (!paranoia) headers.set("ETag", htmlTag);
  // Only what the document itself certainly fetches first: the runtime, the first stylesheets
  // and the build's boot hints (configuration, the entry module graph, and the WASM the runtime
  // compiles for the page Worker it starts). Worker dependencies can be prefetched for
  // the HTTP cache without creating a document preload.
  const preloadLinks = staticOrigin
    ? [`<${staticOrigin}>; rel=preconnect; crossorigin`, `<${sharedRuntimeBase}tendril.js>; rel=preload; as=script; crossorigin="anonymous"`]
    : [`<${pubManifest.runtime.base}tendril.js>; rel=preload; as=script`];
  let cssPreloads = 0;
  for (const asset of pubManifest.assets) {
    if (cssPreloads >= 2) break;
    if (asset.type.startsWith("text/css")) {
      preloadLinks.push(`<${pubManifest.base}${asset.path}>; rel=preload; as=style`);
      cssPreloads++;
    }
  }
  if (boot) preloadLinks.push(...bootLinks(boot, pubManifest.base));
  if (boot?.modules.includes("shell.mjs") && !staticOrigin) {
    preloadLinks.push("</_tendril/sdk/kit-private-shell.mjs>; rel=preload; as=script; crossorigin");
  }
  if (rawRuntimeBoot && rawRuntimeBoot.wasm.length === 0) {
    // Exclude sqlite-cas.wasm (~412 KB br) from head Link preloads so it never starves tendril.js,
    // kit-private-shell.mjs or quickjs-ng.wasm on constrained lines; EARLY_PRESTART_SCRIPT fetches
    // it once eager WASM finishes (skipping it completely on fast Home unlock/setup hash routes).
    const crossAttr = staticOrigin ? '; crossorigin="anonymous"' : "";
    preloadLinks.push(...sharedRuntimeWasm.filter(path => !path.endsWith('/sqlite-cas.wasm')).map(path => `<${path}>; rel=preload; as=fetch${crossAttr}`));
  }
  headers.set("Link", preloadLinks.join(", "));
  if (!paranoia && etagMatches(req.headers.get("If-None-Match"), htmlTag)) return new Response(null, { status: 304, headers });
  const remembered = paranoia ? undefined : injectedHtml.get(t)?.get(htmlTag);
  if (remembered !== undefined) {
    timing?.add("html", 0, "memo");
    return new Response(req.method === "HEAD" ? null : remembered, { headers });
  }
  const obj = await readStored(t, file, req, timing);
  if (!obj) return new Response("File content missing", { status: 500 });
  if (req.method === 'HEAD') return new Response(null, { headers });
  const rawHtml = await obj.text();
  const html = injectRuntime(rawHtml, config);
  if (!paranoia) rememberInjected(t, htmlTag, html);
  return new Response(html, { headers });
}

/**
 * The Worker's response for an authorized pinned publication file. Public source bytes
 * share an edge cache entry by digest. Private source bytes use a page-scoped entry.
 * Only the page's authorization check can resolve a file from a retained version.
 */
export async function pinnedAssetResponse(env: Env, req: Request, pageId: string, version: number, file: VersionFile,
  context?: CacheContext, options?: { readonly isPublic?: boolean; readonly finalized?: boolean }): Promise<Response> {
  // Only a finalized release is `immutable`: an open-scope release can still be rolled back (a
  // late revocation withdraws it), and its pinned URLs must stop serving within minutes.
  const headers = new Headers({
    "Cache-Control": `${options?.isPublic ? "public" : "private"}, ${options?.finalized ? "max-age=31536000, immutable" : `max-age=${PROVISIONAL_ASSET_MAX_AGE_S}`}`,
    "X-Tendril-Version": String(version),
    "X-Tendril-Publication": String(version), "X-Content-Type-Options": "nosniff", "Content-Type": file.type, ETag: `"${file.hash}"`,
    ...(options?.isPublic ? {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Cross-Origin-Resource-Policy": "cross-origin",
    } : {}),
  });
  if (etagMatches(req.headers.get("If-None-Match"), headers.get("ETag")!)) return new Response(null, { status: 304, headers });
  const obj = await storedFileImmutable(env, pageId, file.hash, {
    head: req.method === "HEAD", sha256: file.hash, expectedBytes: file.size, context,
    sharedPublicContent: options?.isPublic === true });
  if (!obj) return new Response("File content missing", { status: 500, headers: { "Cache-Control": "no-store" } });
  headers.set("Content-Length", String(file.size));
  return assetResponse(req, new Response(obj.body, { headers }));
}

/** Browser and edge lifetime of a pinned file of a release that is not finalized. */
const PROVISIONAL_ASSET_MAX_AGE_S = 300;

async function readStored(t: Tendril, file: VersionFile, req: Request, timing?: ServerTiming) {
  const start = Date.now();
  try {
    return await storedFileImmutable(t.env, t.tid, file.hash, {
      head: req.method === 'HEAD', sha256: file.hash, expectedBytes: file.size, context: t.ctx,
    });
  } finally { timing?.add("bytes", Date.now() - start); }
}
