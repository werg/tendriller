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
  OBJECT_STORE_CAS_IO_PARALLEL,
  OBJECT_STORE_INLINE_BYTES,
  OBJECT_STORE_PAGE_READ_PARALLEL,
  OBJECT_STORE_STAGE_WRITE_PARALLEL,
  clearObjectStoreCaches,
  createObjectLogStore,
  createReadOnlyObjectLogStore,
  openObjectLogSnapshot,
  sweepObjectLogGarbage,
  transactObjectLogStore,
  type ObjectLogSnapshot,
  type ObjectLogStoreOptions,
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
export const CAS_IO_PARALLEL = OBJECT_STORE_CAS_IO_PARALLEL;
export type R2TransactStats = ObjectStoreTransactStats;

const prefixOf = (tid: string) => `t/${tid}/`;
const bucketOf = (env: Env) => env.FILES as unknown as ObjectStorageBucket;

function r2StoreOptions(onStats?: (stats: R2TransactStats) => void): ObjectLogStoreOptions {
  return {
    maxBytes: ACCOUNT_STORAGE_LIMIT,
    // The release before this one cannot read a manifest that carries a tail; the next release drops this line
    tailBytes: 0,
    onStorageLimit: () => new HttpError(413, 'quota', 'Page log storage limit reached'),
    onContention: (kind) => new HttpError(503, 'notary_busy', kind === 'cas' ? 'Concurrent CAS pack writes; retry' : 'Concurrent log writes; retry'),
    ...(onStats ? { onStats } : {}),
  };
}

/** The last key under each prefix, read from one snapshot. */
export async function lastNotaryKeys(env: Env, tid: string, prefixes: readonly string[]): Promise<(string | null)[]> {
  const snapshot = await openObjectLogSnapshot(bucketOf(env), prefixOf(tid), r2StoreOptions());
  return Promise.all(prefixes.map(prefix => snapshot.lastKey(prefix)));
}

export async function transact<T>(
  env: Env,
  tid: string,
  fn: (s: ObjectLogSnapshot) => Promise<T>,
  onStats?: (stats: R2TransactStats) => void,
) {
  return transactObjectLogStore(bucketOf(env), prefixOf(tid), fn, r2StoreOptions(onStats));
}

/** Independent callers use the same transaction protocol as the hosted service. */
export function createPureR2LogStore(env: Env, tid: string, part: 'store' | 'casStore' = 'store'): BytesStore {
  return createObjectLogStore(bucketOf(env), prefixOf(tid), part, r2StoreOptions());
}

/** Request-scoped read-only snapshot store (e.g. zero-copy public parent lineage CAS read-through). */
export function createReadOnlyR2LogStore(env: Env, tid: string, part: 'store' | 'casStore' = 'casStore'): BytesStore {
  return createReadOnlyObjectLogStore(bucketOf(env), prefixOf(tid), part, r2StoreOptions());
}

export async function notaryLogBytes(env: Env, tid: string) {
  return (await openObjectLogSnapshot(bucketOf(env), prefixOf(tid), r2StoreOptions())).bytes;
}

/** Old snapshots get a read grace. A failed CAS cannot retire objects still reachable from the head. */
export async function sweepNotaryGarbage(env: Env, tid: string, now = Date.now()) {
  return sweepObjectLogGarbage(bucketOf(env), prefixOf(tid), { now });
}
