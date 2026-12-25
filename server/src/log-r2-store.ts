/**
 * Cloudflare R2 + account-storage-quota adapter over Chronolog's upstream storage-agnostic
 * `ObjectBytesStore` (`@chronolog/peer-session/log-service`).
 *
 * All B-tree manifest, 12 KiB inline-fact packing, packed CAS, 4 KiB manifest
 * Bloom filter, isolate TTL caching, 16-way parallel CAS I/O, and reader-grace GC logic lives
 * upstream in Chronolog so any S3/R2/GCS/MinIO Chronolog host benefits automatically.
 */
import type { BytesStore } from '@chronolog/peer-session/kernel';
import {
  OBJECT_STORE_INLINE_BYTES,
  OBJECT_STORE_PAGE_READ_PARALLEL,
  OBJECT_STORE_STAGE_WRITE_PARALLEL,
  ObjectLog,
  clearObjectStoreCaches,
  type ObjectLogOptions,
  type ObjectLogSnapshot,
  type ObjectStorageBucket,
  type ObjectStoreTransactStats,
} from '@chronolog/peer-session/log-service';
import type { Env } from './env';
import { HttpError } from './http';
import { registerIsolateCacheClearer } from './isolate-cache';
import { ACCOUNT_STORAGE_LIMIT } from './limits';

registerIsolateCacheClearer(clearObjectStoreCaches);

export const INLINE_BYTES = OBJECT_STORE_INLINE_BYTES;
export const STAGE_WRITE_PARALLEL = OBJECT_STORE_STAGE_WRITE_PARALLEL;
export const PAGE_READ_PARALLEL = OBJECT_STORE_PAGE_READ_PARALLEL;
export type R2TransactStats = ObjectStoreTransactStats;

const prefixOf = (tid: string) => `t/${tid}/`;
const bucketOf = (env: Env) => env.FILES as unknown as ObjectStorageBucket;

function r2StoreOptions(onStats?: (stats: R2TransactStats) => void): ObjectLogOptions {
  return {
    maxBytes: ACCOUNT_STORAGE_LIMIT,
    onStorageLimit: () => new HttpError(413, 'quota', 'Page log storage limit reached'),
    onContention: () => new HttpError(503, 'notary_busy', 'Concurrent log writes; retry'),
    ...(onStats ? { onStats } : {}),
  };
}

function objectLog(env: Env, tid: string, onStats?: (stats: R2TransactStats) => void): ObjectLog {
  return new ObjectLog(bucketOf(env), prefixOf(tid), r2StoreOptions(onStats));
}

/** The last key under each prefix, read from one snapshot. */
export async function lastNotaryKeys(env: Env, tid: string, prefixes: readonly string[]): Promise<(string | null)[]> {
  const snapshot = await objectLog(env, tid).snapshot();
  return Promise.all(prefixes.map(prefix => snapshot.lastKey(prefix)));
}

export async function transact<T>(
  env: Env,
  tid: string,
  fn: (s: ObjectLogSnapshot) => Promise<T>,
  onStats?: (stats: R2TransactStats) => void,
) {
  return objectLog(env, tid, onStats).transact(fn);
}

/** Independent callers use the same transaction protocol as the hosted service. */
export function createPureR2LogStore(env: Env, tid: string): BytesStore {
  return objectLog(env, tid).store;
}

/** Request-scoped read-only snapshot store (e.g. zero-copy public parent lineage CAS read-through). */
export function createReadOnlyR2LogStore(env: Env, tid: string): BytesStore {
  return objectLog(env, tid).readOnly();
}

export async function notaryLogBytes(env: Env, tid: string) {
  try { return (await objectLog(env, tid).snapshot()).size(); } catch { return 0; }
}

/** Old snapshots get a read grace. A failed CAS cannot retire objects still reachable from the head. */
export async function sweepNotaryGarbage(env: Env, tid: string, now = Date.now()) {
  return objectLog(env, tid).sweep({ now });
}
