import type { BytesStore } from '@chronolog/peer-session/kernel';
import type { Env } from './env';
import { TtlCache } from './isolate-cache';
import { HttpError } from './http';
import { ACCOUNT_STORAGE_LIMIT } from './limits';

// A reader pins one manifest for the mutable log store (`l:`). The manifest contains only range
// boundaries and immutable leaf references; leaves contain small values or references to immutable
// bodies. Mutable log mutations become visible together after (and only after) a successful head CAS.
//
// Immutable content-addressed CAS nodes and per-log markers (`casStore`) are decoupled from the
// mutable log manifest using a hybrid strategy:
// - Small interactive batches (<= CAS_PACK_THRESHOLD keys: CLIs, VFS edits, warm CoW deltas) write
//   directly to `t/<tid>/log-cas-kv/<key>` with zero manifest reads/writes and zero ETag contention.
// - Bulk batches (> CAS_PACK_THRESHOLD keys: cold 1,000-page CPython checkpoints) pack into 1 MiB
//   index packs under a separate `t/<tid>/log-cas-store/` manifest (~5 R2 PUTs total, staying well
//   below Cloudflare Workers' 1,000-subrequest limit while still keeping `log-store/manifest` tiny).
// Legacy `c:` leaves in pre-existing manifests remain transparently readable as a fallback.
type Value = { data: string } | { object: string; size: number };
type Leaf = [string, Value][];
type Garbage = { name: string; key?: string };
// Pack small records together, including 4 KiB WASI RAM pages and ML-DSA-65 signed facts
// (~5.5–8 KiB), so routine submits and pulls stay inline in one index pack without external body R2 I/O.
export const INLINE_BYTES = 12288;
const LEAF_PAYLOAD = 48 * 1024;
export const STAGE_WRITE_PARALLEL = 6;
export const PAGE_READ_PARALLEL = 6;
export const CAS_IO_PARALLEL = 16;
export const CAS_PACK_THRESHOLD = 320;
const READER_GRACE_MS = 10 * 60_000;
const INDEX_PACK_BYTES = 384 * 1024;
const CAS_LEAF_PAYLOAD = 128 * 1024;
const CAS_INDEX_PACK_BYTES = 512 * 1024;

type Part = [pack: string, offset: number];
type Boundary = [first: string, pack: string, offset: number, additions?: Part];
function referencedPacks(leaves: Boundary[]) {
  const ids = new Set<string>();
  for (const [, id, , extra] of leaves) {
    ids.add(id);
    if (extra) ids.add(extra[0]);
  }
  return ids;
}
type Manifest = { leaves: Boundary[]; bytes: number; bloom?: string };
const CAS_BLOOM_BYTES = 2048;
const CAS_BLOOM_BITS = CAS_BLOOM_BYTES * 8;
function bloomHashes(key: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return [h1, h2 | 1];
}
function bloomAdd(bits: Uint8Array, key: string): void {
  const [h1, h2] = bloomHashes(key);
  for (let i = 0; i < 4; i++) {
    const bit = (h1 + i * h2) & (CAS_BLOOM_BITS - 1);
    bits[bit >>> 3]! |= 1 << (bit & 7);
  }
}
function bloomMayContain(bits: Uint8Array, key: string): boolean {
  const [h1, h2] = bloomHashes(key);
  for (let i = 0; i < 4; i++) {
    const bit = (h1 + i * h2) & (CAS_BLOOM_BITS - 1);
    if ((bits[bit >>> 3]! & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}
const length = (v?: Value) => (!v ? 0 : 'size' in v ? v.size : atob(v.data).length);
const equal = (a: Uint8Array | null, b: Uint8Array | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 8192)));
  }
  return btoa(bin);
}

function findInLeaf(rows: Leaf, key: string): Value | undefined {
  let lo = 0, hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const k = rows[mid]![0];
    if (k === key) return rows[mid]![1];
    if (k < key) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export interface R2TransactStats {
  mgetMs: number;
  lgetMs: number;
  lgetN: number;
  bgetMs: number;
  bgetN: number;
  cgetMs: number;
  cgetN: number;
  cputMs: number;
  cputN: number;
  sputMs: number;
  sputN: number;
  mputMs: number;
  tries: number;
}

function emptyStats(): R2TransactStats {
  return { mgetMs: 0, lgetMs: 0, lgetN: 0, bgetMs: 0, bgetN: 0, cgetMs: 0, cgetN: 0, cputMs: 0, cputN: 0, sputMs: 0, sputN: 0, mputMs: 0, tries: 0 };
}

// Only immutable objects reached from committed state. Scoped to their R2 bucket; callers get private byte copies.
const indexes = new TtlCache<Leaf[]>(60_000, 0, 4096);
const bodies = new TtlCache<Uint8Array>(60_000, 0, 2048);
const casValues = new TtlCache<Uint8Array>(60_000, 0, 4096);
const packedManifests = new TtlCache<Manifest & { exists: boolean }>(60_000, 0, 512);
const MAX_CACHED_BODY = 64 * 1024;

interface BtreeOptions {
  base: string;
  bodyBase?: string;
  leafPayload: number;
  indexPackBytes: number;
  maxLeafRows: number;
  stats?: R2TransactStats;
  isCas?: boolean;
  useManifestCache?: boolean;
}

async function openBtree(files: R2Bucket, opts: BtreeOptions) {
  const { base, leafPayload, indexPackBytes, maxLeafRows, stats, isCas, useManifestCache } = opts;
  const head = base + 'manifest';
  const cachedManifest = useManifestCache ? packedManifests.peek(head, files) : undefined;
  let object: R2ObjectBody | null = null;
  let manifest: Manifest;
  let exists: boolean;
  if (cachedManifest !== undefined) {
    manifest = cachedManifest;
    exists = cachedManifest.exists;
  } else {
    const tMget = performance.now();
    object = await files.get(head);
    manifest = object ? await object.json<Manifest>() : { leaves: [], bytes: 0 };
    exists = object !== null;
    if (stats) {
      if (isCas) { stats.cgetN += 1; stats.cgetMs += performance.now() - tMget; }
      else stats.mgetMs += performance.now() - tMget;
    }
    if (isCas) packedManifests.set(head, { ...manifest, exists }, files);
  }
  const { leaves, bytes } = manifest;
  const bloomBytes = typeof manifest.bloom === 'string' ? decodeBase64(manifest.bloom) : null;
  const dirty = new Map<string, Uint8Array | null>();
  const cached = new Map<string, Promise<Leaf[]>>();

  const part = async (id: string, offset: number) => {
    let p = cached.get(id);
    if (!p) {
      p = indexes.get(base + id, async () => {
        const t0 = performance.now();
        const obj = await files.get(base + id);
        if (stats) {
          if (isCas) { stats.cgetN += 1; stats.cgetMs += performance.now() - t0; }
          else { stats.lgetN += 1; stats.lgetMs += performance.now() - t0; }
        }
        if (!obj) throw new Error('Missing notary index leaf');
        return obj.json<Leaf[]>();
      }, files);
      cached.set(id, p);
    }
    const rows = (await p)[offset];
    if (!rows) throw new Error('Missing notary index range');
    return rows;
  };
  async function leaf([, id, offset, extra]: Boundary): Promise<Leaf> {
    if (!extra) return part(id, offset);
    const [existing, additions] = await Promise.all([part(id, offset), part(...extra)]);
    return existing.concat(additions).sort(([a], [b]) => cmp(a, b));
  }
  async function lookup([, id, offset, extra]: Boundary, key: string) {
    const added = extra ? findInLeaf(await part(...extra), key) : undefined;
    return added ?? findInLeaf(await part(id, offset), key);
  }
  function slot(key: string) {
    let lo = 0, hi = leaves.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (leaves[mid]![0] <= key) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  }
  async function readValue(v: Value): Promise<Uint8Array> {
    if ('data' in v) return decodeBase64(v.data);
    const load = async () => {
      const t0 = performance.now();
      const body = await files.get(v.object);
      if (stats) {
        if (isCas) { stats.cgetN += 1; stats.cgetMs += performance.now() - t0; }
        else { stats.bgetN += 1; stats.bgetMs += performance.now() - t0; }
      }
      if (!body) throw new Error('Missing notary value');
      return new Uint8Array(await body.arrayBuffer());
    };
    if (v.size > MAX_CACHED_BODY) return load();
    return (await bodies.get(v.object, load, files)).slice();
  }
  async function get(key: string) {
    if (dirty.has(key)) return dirty.get(key)?.slice() ?? null;
    const b = leaves[slot(key)];
    if (!b) return null;
    const v = await lookup(b, key);
    if (!v) return null;
    return readValue(v);
  }
  function view(ns: string): BytesStore {
    async function* rangeEntries(prefix = '', after?: string, before?: string, limit = Infinity, width = 1) {
      const p = ns + prefix;
      const first = slot(after !== undefined && ns + after > p ? ns + after : p);
      const staged = new Map<number, string[]>();
      for (const k of dirty.keys()) {
        if (!k.startsWith(p)) continue;
        const i = slot(k);
        const keys = staged.get(i);
        if (keys) keys.push(k);
        else staged.set(i, [k]);
      }
      const totalLeaves = Math.max(1, leaves.length);
      let endLeaf = totalLeaves - 1;
      if (before !== undefined && leaves.length > 0) {
        endLeaf = Math.min(endLeaf, slot(ns + before));
      }
      const prefetched = new Map<number, Promise<Leaf>>();
      const getLeaf = (idx: number): Promise<Leaf> => {
        if (!leaves[idx]) return Promise.resolve([]);
        const hit = prefetched.get(idx);
        if (hit) return hit;
        if (before !== undefined && endLeaf > first) {
          const upto = Math.min(endLeaf, idx + PAGE_READ_PARALLEL - 1);
          for (let j = idx; j <= upto; j++) {
            if (j > first && !leaves[j]![0].startsWith(p)) break;
            if (!prefetched.has(j)) prefetched.set(j, leaf(leaves[j]!));
          }
          return prefetched.get(idx) ?? leaf(leaves[idx]!);
        }
        return leaf(leaves[idx]!);
      };
      for (let i = first; i <= endLeaf && limit > 0; i++) {
        if (i > first && leaves[i] && !leaves[i]![0].startsWith(p)) break;
        const existing = await getLeaf(i);
        const values = new Map(existing);
        const keys = [...values.keys()];
        let batch: { name: string; fullKey: string; value?: Value }[] = [];
        const changes = staged.get(i);
        for (const k of changes ? [...new Set([...keys, ...changes])].sort() : keys) {
          if (!k.startsWith(p)) continue;
          const name = k.slice(ns.length);
          if (before !== undefined && name >= before) {
            if (batch.length) yield batch;
            return;
          }
          if ((after !== undefined && name <= after) || dirty.get(k) === null) continue;
          const value = dirty.has(k) ? undefined : values.get(k);
          const large = value !== undefined && 'size' in value && value.size > MAX_CACHED_BODY;
          if (large && batch.length) { yield batch; batch = []; }
          batch.push({ name, fullKey: k, value });
          limit--;
          if (large || batch.length >= width || limit <= 0) { yield batch; batch = []; }
          if (limit <= 0) return;
        }
        if (batch.length) yield batch;
      }
    }
    async function keys(prefix = '') {
      const result: string[] = [];
      for await (const batch of rangeEntries(prefix)) {
        for (const item of batch) result.push(item.name);
      }
      return result;
    }
    const read = (k: string) => get(ns + k);
    return {
      get: read,
      getMany: (ks) => Promise.all(ks.map(read)),
      keys,
      async put(k, v) { dirty.set(ns + k, v.slice()); },
      async putMany(es) { for (const e of es) dirty.set(ns + e.key, e.value.slice()); },
      async delete(k) { dirty.set(ns + k, null); },
      async deleteMany(ks) { for (const k of ks) dirty.set(ns + k, null); },
      async compareAndSwap(k, expected, v) {
        if (!equal(await read(k), expected)) return false;
        dirty.set(ns + k, v.slice());
        return true;
      },
      async conditionalBatch(cond, changes) {
        if (changes.length > 128 || new Set(changes.map((c) => c.key)).size !== changes.length)
          throw new Error('Invalid conditional batch');
        if (!equal(await read(cond.key), cond.expected)) return false;
        for (const c of changes) dirty.set(ns + c.key, c.value?.slice() ?? null);
        return true;
      },
      async *iteratePrefix(p, opts) {
        const width = (Number.isFinite(opts?.limit) || opts?.before !== undefined) ? PAGE_READ_PARALLEL : 1;
        for await (const batch of rangeEntries(p, opts?.after, opts?.before, opts?.limit, width)) {
          const results = await Promise.allSettled(batch.map(async (item) => {
            if (dirty.has(item.fullKey)) return dirty.get(item.fullKey)!.slice();
            if (item.value !== undefined) return readValue(item.value);
            return get(item.fullKey);
          }));
          for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') throw result.reason;
            yield { key: batch[index]!.name, value: result.value! };
          }
        }
      },
    };
  }
  async function commit(extraBytes = 0) {
    if (!dirty.size) return true;
    let total = bytes;
    const garbage: Garbage[] = [];
    const replacement = new Map<number, Boundary[]>(),
      staged: string[] = [];
    const pending: { name: string; value: Uint8Array | string; index?: Leaf[] }[] = [];
    let next: Boundary[];
    const changed = new Map<number, Map<string, Value>>();
    const cleanup = async () => {
      for (let i = 0; i < staged.length; i += 1000) await files.delete(staged.slice(i, i + 1000));
    };
    try {
      const touched = [...new Set([...dirty.keys()].map(slot))].sort((a, b) => a - b);
      for (let at = 0; at < touched.length; at += PAGE_READ_PARALLEL) {
        const batch = touched.slice(at, at + PAGE_READ_PARALLEL);
        const rows = await Promise.all(batch.map(i => leaves[i] ? leaf(leaves[i]!) : []));
        batch.forEach((i, j) => changed.set(i, new Map(rows[j]!)));
      }
      for (const [k, v] of dirty) {
        const i = slot(k);
        const rows = changed.get(i)!;
        const old = rows.get(k);
        if (old && 'object' in old) garbage.push({ name: old.object, key: k });
        total += (v?.length ?? 0) - length(old);
        if (!v) rows.delete(k);
        else if (v.length <= INLINE_BYTES) rows.set(k, { data: encodeBase64(v) });
        else {
          const name = (opts.bodyBase ?? base) + crypto.randomUUID();
          pending.push({ name, value: v });
          rows.set(k, { object: name, size: v.length });
        }
      }
      if (total + extraBytes > ACCOUNT_STORAGE_LIMIT && total > bytes)
        throw new HttpError(413, 'quota', 'Page log storage limit reached');
      let pack: Leaf[] = [], encoded: string[] = [], size = 2;
      let id = 'index/' + crypto.randomUUID();
      const flush = () => {
        if (!pack.length) return;
        pending.push({ name: base + id, value: '[' + encoded.join(',') + ']', index: pack });
        pack = [];
        encoded = [];
        size = 2;
        id = 'index/' + crypto.randomUUID();
      };
      const encoder = new TextEncoder();
      function stage(index: Leaf, json: string, len: number): Part {
        if (size + len > indexPackBytes) flush();
        const ref: Part = [id, pack.length];
        pack.push(index);
        encoded.push(json);
        size += len;
        return ref;
      }
      for (const [i, rows] of changed) {
        const boundary = leaves[i];
        if (boundary) {
          const [, original, offset] = boundary;
          const existing = await part(original, offset);
          const substantial = existing.length >= 8 || existing.some(([, v]) => 'data' in v && v.data.length >= 1024);
          if (substantial && rows.size <= existing.length + 32 &&
              existing.every(([key, value]) => rows.get(key) === value)) {
            const keys = new Set(existing.map(([key]) => key));
            const extra = [...rows].filter(([key]) => !keys.has(key)).sort(([a], [b]) => cmp(a, b));
            if (!extra.length) {
              replacement.set(i, [[existing[0]![0], original, offset]]);
              continue;
            }
            const json = JSON.stringify(extra);
            const cost = encoder.encode(json).length + 1;
            if (cost <= leafPayload / 4) {
              const first = extra[0]![0] < existing[0]![0] ? extra[0]![0] : existing[0]![0];
              replacement.set(i, [[first, original, offset, stage(extra, json, cost)]]);
              continue;
            }
          }
        }
        const sorted = [...rows].sort(([a], [b]) => cmp(a, b));
        const ranges: Boundary[] = [];
        for (let j = 0; j < sorted.length;) {
          let end = j, payload = 0;
          while (end < sorted.length && end - j < maxLeafRows) {
            const value = sorted[end]![1];
            payload += 'data' in value ? value.data.length : 0;
            if (end > j && payload > leafPayload) break;
            end++;
          }
          const index = sorted.slice(j, end);
          const json = JSON.stringify(index);
          const len = encoder.encode(json).length + 1;
          ranges.push([sorted[j]![0], ...stage(index, json, len)]);
          j = end;
        }
        replacement.set(i, ranges);
      }
      flush();
      next = leaves.length ? leaves.flatMap((b, i) => replacement.get(i) ?? [b]) : (replacement.get(0) ?? []);
      const retired = referencedPacks(leaves);
      for (const name of referencedPacks(next)) retired.delete(name);
      for (const name of retired) garbage.push({ name: base + name });
      if (garbage.length) {
        const name = base + 'gc/' + crypto.randomUUID();
        pending.push({ name, value: JSON.stringify(garbage) });
      }
      for (let i = 0; i < pending.length; i += STAGE_WRITE_PARALLEL) {
        const batch = pending.slice(i, i + STAGE_WRITE_PARALLEL);
        staged.push(...batch.map(({ name }) => name));
        const t0 = performance.now();
        const results = await Promise.allSettled(batch.map(async ({ name, value }) => files.put(name, value)));
        if (stats) {
          if (isCas) { stats.cputN += batch.length; stats.cputMs += performance.now() - t0; }
          else { stats.sputN += batch.length; stats.sputMs += performance.now() - t0; }
        }
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      }
    } catch (e) {
      await cleanup();
      throw e;
    }
    let nextBloom: string | undefined;
    if (isCas) {
      const nextBloomBytes = bloomBytes
        ? bloomBytes.slice()
        : (leaves.length === 0 ? new Uint8Array(CAS_BLOOM_BYTES) : null);
      if (nextBloomBytes) {
        for (const [k, v] of dirty) if (v !== null) bloomAdd(nextBloomBytes, k);
        nextBloom = encodeBase64(nextBloomBytes);
      }
    }
    const nextManifest: Manifest = nextBloom !== undefined
      ? { bytes: total, leaves: next, bloom: nextBloom }
      : { bytes: total, leaves: next };
    const tMput = performance.now();
    const won = await files.put(head, JSON.stringify(nextManifest), {
      onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: '*' },
    });
    if (stats) {
      if (isCas) { stats.cputN += 1; stats.cputMs += performance.now() - tMput; }
      else stats.mputMs += performance.now() - tMput;
    }
    if (!won) {
      await cleanup();
      return false;
    }
    if (isCas) packedManifests.set(head, { ...nextManifest, exists: true }, files);
    for (const { name, value, index } of pending) {
      if (index) indexes.set(name, index, files);
      else if (value instanceof Uint8Array && value.length <= MAX_CACHED_BODY) bodies.set(name, value.slice(), files);
    }
    return true;
  }

  return {
    exists,
    fromCache: cachedManifest !== undefined,
    mayContain: (key: string) => bloomBytes === null || bloomMayContain(bloomBytes, key),
    leaves,
    bytes,
    dirty,
    view,
    commit,
    async referenced(candidate: Garbage) {
      if (candidate.key === undefined) return candidate.name.startsWith(base) && referencedPacks(leaves).has(candidate.name.slice(base.length));
      const b = leaves[slot(candidate.key)];
      const value = b && await lookup(b, candidate.key);
      return value && 'object' in value && value.object === candidate.name;
    },
    async lastKey(prefix: string) {
      const p = 'l:' + prefix;
      for (let i = slot(p + '\uffff'); i >= slot(p) && leaves[i]; i--) {
        const key = (await leaf(leaves[i]!)).findLast(([k]) => k.startsWith(p))?.[0];
        if (key) return key.slice(2);
      }
      return null;
    },
  };
}

async function commitPackedCasBatch(
  files: R2Bucket,
  tid: string,
  puts: readonly { key: string; value: Uint8Array }[],
  deletes: readonly string[],
  logBytes: number,
  stats?: R2TransactStats,
) {
  const casPackBase = `t/${tid}/log-cas-store/`;
  for (let attempt = 0; attempt < 8; attempt++) {
    const packed = await openBtree(files, {
      base: casPackBase,
      bodyBase: `t/${tid}/log-cas/`,
      leafPayload: CAS_LEAF_PAYLOAD,
      indexPackBytes: CAS_INDEX_PACK_BYTES,
      maxLeafRows: 256,
      stats,
      isCas: true,
    });
    const view = packed.view('c:');
    if (puts.length) await view.putMany!(puts);
    if (deletes.length && packed.exists) await view.deleteMany!(deletes);
    if (await packed.commit(logBytes)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, (1 + Math.random()) * (1 << attempt)));
  }
  throw new HttpError(503, 'notary_busy', 'Concurrent CAS pack writes; retry');
}

async function snapshot(env: Env, tid: string, stats?: R2TransactStats, writtenCas?: Set<string>) {
  const files = env.FILES,
    base = `t/${tid}/log-store/`,
    casBase = `t/${tid}/log-cas-kv/`,
    casPackBase = `t/${tid}/log-cas-store/`;
  const main = await openBtree(files, {
    base,
    bodyBase: base,
    leafPayload: LEAF_PAYLOAD,
    indexPackBytes: INDEX_PACK_BYTES,
    maxLeafRows: 96,
    stats,
  });
  const hasLegacyCas = main.leaves.length > 0 && main.leaves[0]![0].startsWith('c:');
  const legacyCas = hasLegacyCas ? main.view('c:') : null;
  const casDirty = new Map<string, Uint8Array | null>();

  let packedPromise: Promise<Awaited<ReturnType<typeof openBtree>>> | null = null;
  const loadPacked = (bypassCache = false) => {
    if (bypassCache) {
      packedManifests.delete(casPackBase + 'manifest');
      packedPromise = null;
    }
    packedPromise ??= openBtree(files, {
      base: casPackBase,
      bodyBase: `t/${tid}/log-cas/`,
      leafPayload: CAS_LEAF_PAYLOAD,
      indexPackBytes: CAS_INDEX_PACK_BYTES,
      maxLeafRows: 256,
      stats,
      isCas: true,
      useManifestCache: !bypassCache,
    });
    return packedPromise;
  };

  let casIoActive = 0;
  const casIoQueue: (() => void)[] = [];
  const limitCasIo = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (casIoActive >= CAS_IO_PARALLEL) {
      await new Promise<void>((resolve) => casIoQueue.push(resolve));
    }
    casIoActive += 1;
    try {
      return await fn();
    } finally {
      casIoActive -= 1;
      const next = casIoQueue.shift();
      if (next) next();
    }
  };

  async function casGet(k: string): Promise<Uint8Array | null> {
    if (casDirty.has(k)) return casDirty.get(k)?.slice() ?? null;
    const hit = casValues.peek(casBase + k, files);
    if (hit !== undefined) return hit.slice();
    // Check isolate-cached packed CAS manifest + 2 KiB Bloom filter first:
    // - Keys absent from the Bloom filter (98.5% of direct log-cas-kv/ CoW deltas) skip packed
    //   512 KiB packs completely (0 pack R2 GETs).
    // - Keys present in the Bloom filter (100% of bulk-packed checkpoints) read packed first
    //   (0 404 R2 probes on log-cas-kv/).
    const packed = await loadPacked();
    if (packed.exists && packed.mayContain('c:' + k)) {
      const fromPack = await packed.view('c:').get(k);
      if (fromPack !== null) {
        if (fromPack.length <= MAX_CACHED_BODY) casValues.set(casBase + k, fromPack.slice(), files);
        return fromPack;
      }
    }
    const obj = await limitCasIo(async () => {
      const t0 = performance.now();
      const got = await files.get(casBase + k);
      if (stats) { stats.cgetN += 1; stats.cgetMs += performance.now() - t0; }
      return got;
    });
    if (obj) {
      const value = new Uint8Array(await obj.arrayBuffer());
      if (value.length <= MAX_CACHED_BODY) casValues.set(casBase + k, value, files);
      return value.slice();
    }
    if (packed.fromCache) {
      const freshPacked = await loadPacked(true);
      if (freshPacked.exists && freshPacked.mayContain('c:' + k)) {
        const fromPack = await freshPacked.view('c:').get(k);
        if (fromPack !== null) {
          if (fromPack.length <= MAX_CACHED_BODY) casValues.set(casBase + k, fromPack.slice(), files);
          return fromPack;
        }
      }
    }
    if (legacyCas !== null) return legacyCas.get(k);
    return null;
  }
  async function casGetMany(ks: readonly string[]): Promise<(Uint8Array | null)[]> {
    const out = new Array<Uint8Array | null>(ks.length);
    for (let i = 0; i < ks.length; i += CAS_IO_PARALLEL) {
      const slice = ks.slice(i, i + CAS_IO_PARALLEL);
      const batch = await Promise.all(slice.map(casGet));
      for (let j = 0; j < batch.length; j++) out[i + j] = batch[j]!;
    }
    return out;
  }
  async function casKeys(prefix = '', after?: string, before?: string, limit = Infinity): Promise<string[]> {
    const found = new Set<string>();
    const fullPrefix = casBase + prefix;
    let cursor: string | undefined;
    do {
      const page: R2Objects = await files.list({ prefix: fullPrefix, cursor });
      for (const obj of page.objects) {
        const name = obj.key.slice(casBase.length);
        if (after !== undefined && name <= after) continue;
        if (before !== undefined && name >= before) continue;
        if (casDirty.get(name) === null) continue;
        found.add(name);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    const packed = await loadPacked();
    if (packed.exists) {
      for (const name of await packed.view('c:').keys!(prefix)) {
        if (after !== undefined && name <= after) continue;
        if (before !== undefined && name >= before) continue;
        if (casDirty.get(name) === null) continue;
        found.add(name);
      }
    }
    if (legacyCas !== null) {
      for (const name of await legacyCas.keys!(prefix)) {
        if (after !== undefined && name <= after) continue;
        if (before !== undefined && name >= before) continue;
        if (casDirty.get(name) === null) continue;
        found.add(name);
      }
    }
    for (const [name, val] of casDirty) {
      if (!name.startsWith(prefix)) continue;
      if (after !== undefined && name <= after) continue;
      if (before !== undefined && name >= before) continue;
      if (val === null) found.delete(name);
      else found.add(name);
    }
    const sorted = [...found].sort(cmp);
    return Number.isFinite(limit) ? sorted.slice(0, Math.max(0, limit)) : sorted;
  }
  const casStore: BytesStore = {
    get: casGet,
    getMany: casGetMany,
    keys: (p = '') => casKeys(p),
    async put(k, v) { casDirty.set(k, v.slice()); },
    async putMany(es) { for (const e of es) casDirty.set(e.key, e.value.slice()); },
    async delete(k) {
      casDirty.set(k, null);
      if (legacyCas !== null) main.dirty.set('c:' + k, null);
    },
    async deleteMany(ks) {
      for (const k of ks) {
        casDirty.set(k, null);
        if (legacyCas !== null) main.dirty.set('c:' + k, null);
      }
    },
    async compareAndSwap(k, expected, v) {
      if (!equal(await casGet(k), expected)) return false;
      casDirty.set(k, v.slice());
      return true;
    },
    async conditionalBatch(cond, changes) {
      if (changes.length > 128 || new Set(changes.map((c) => c.key)).size !== changes.length)
        throw new Error('Invalid conditional batch');
      if (!equal(await casGet(cond.key), cond.expected)) return false;
      for (const c of changes) {
        casDirty.set(c.key, c.value?.slice() ?? null);
        if (c.value === null && legacyCas !== null) main.dirty.set('c:' + c.key, null);
      }
      return true;
    },
    async *iteratePrefix(p, opts) {
      const ks = await casKeys(p, opts?.after, opts?.before, opts?.limit);
      for (let i = 0; i < ks.length; i += PAGE_READ_PARALLEL) {
        const slice = ks.slice(i, i + PAGE_READ_PARALLEL);
        const results = await Promise.allSettled(slice.map(casGet));
        for (const [idx, r] of results.entries()) {
          if (r.status === 'rejected') throw r.reason;
          if (r.value !== null) yield { key: slice[idx]!, value: r.value };
        }
      }
    },
  };

  return {
    store: main.view('l:'),
    casStore,
    bytes: main.bytes,
    dirty: main.dirty,
    referenced: main.referenced,
    lastKey: main.lastKey,
    async commit() {
      if (casDirty.size > 0) {
        const puts: { key: string; value: Uint8Array }[] = [];
        const deletes: string[] = [];
        let casAddedBytes = 0;
        for (const [k, v] of casDirty) {
          if (v === null) {
            deletes.push(k);
          } else if (!writtenCas?.has(k) && !equal(casValues.peek(casBase + k, files) ?? null, v)) {
            puts.push({ key: k, value: v });
            casAddedBytes += v.length;
          }
        }
        if (main.bytes + casAddedBytes > ACCOUNT_STORAGE_LIMIT && casAddedBytes > 0)
          throw new HttpError(413, 'quota', 'Page log storage limit reached');
        if (puts.length > CAS_PACK_THRESHOLD) {
          // Bulk upload (e.g. cold 1,000-page CPython checkpoint): pack into 1 MiB R2 index packs
          // under a dedicated CAS manifest to stay well under Cloudflare's 1,000-subrequest limit.
          await commitPackedCasBatch(files, tid, puts, deletes, main.bytes, stats);
          for (const { key, value } of puts) {
            writtenCas?.add(key);
            if (value.length <= MAX_CACHED_BODY) casValues.set(casBase + key, value.slice(), files);
          }
        } else {
          for (let i = 0; i < puts.length; i += CAS_IO_PARALLEL) {
            const batch = puts.slice(i, i + CAS_IO_PARALLEL);
            const t0 = performance.now();
            const results = await Promise.allSettled(batch.map(({ key, value }) => files.put(casBase + key, value)));
            if (stats) { stats.cputN += batch.length; stats.cputMs += performance.now() - t0; }
            const failed = results.find((r) => r.status === 'rejected');
            if (failed) throw failed.reason;
            for (const { key, value } of batch) {
              writtenCas?.add(key);
              if (value.length <= MAX_CACHED_BODY) casValues.set(casBase + key, value.slice(), files);
            }
          }
        }
        if (deletes.length > 0) {
          for (let i = 0; i < deletes.length; i += 1000) {
            await files.delete(deletes.slice(i, i + 1000).map((k) => casBase + k));
          }
          if (puts.length <= CAS_PACK_THRESHOLD && packedManifests.peek(casPackBase + 'manifest', files)?.exists !== false) {
            await commitPackedCasBatch(files, tid, [], deletes, main.bytes, stats);
          }
          for (const k of deletes) {
            writtenCas?.delete(k);
            casValues.delete(casBase + k);
          }
        }
      }
      return main.commit();
    },
  };
}

export async function lastNotaryKey(env: Env, tid: string, prefix: string) {
  return (await snapshot(env, tid)).lastKey(prefix);
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export async function transact<T>(
  env: Env,
  tid: string,
  fn: (s: Snapshot) => Promise<T>,
  onStats?: (stats: R2TransactStats) => void,
) {
  const stats = onStats ? emptyStats() : undefined;
  const writtenCas = new Set<string>();
  for (let attempt = 0; attempt < 8; attempt++) {
    if (stats) stats.tries = attempt + 1;
    const s = await snapshot(env, tid, stats, writtenCas),
      out = await fn(s);
    if (await s.commit()) {
      onStats?.(stats!);
      return out;
    }
    await new Promise((resolve) => setTimeout(resolve, (1 + Math.random()) * (1 << attempt)));
  }
  onStats?.(stats!);
  throw new HttpError(503, 'notary_busy', 'Concurrent log writes; retry');
}

/** Independent callers use the same transaction protocol as the hosted service. */
export function createPureR2LogStore(env: Env, tid: string, part: 'store' | 'casStore' = 'store'): BytesStore {
  const run = <T>(fn: (s: BytesStore) => Promise<T>) => transact(env, tid, (s) => fn(s[part]));
  return {
    get: (k) => run((s) => s.get(k)),
    getMany: (ks) => run((s) => s.getMany!(ks)),
    put: (k, v) => run((s) => s.put(k, v)),
    putMany: (es) => run((s) => s.putMany!(es)),
    delete: (k) => run((s) => s.delete!(k)),
    deleteMany: (ks) => run((s) => s.deleteMany!(ks)),
    compareAndSwap: (k, e, v) => run((s) => s.compareAndSwap!(k, e, v)),
    conditionalBatch: (c, ms) => run((s) => s.conditionalBatch!(c, ms)),
    keys: (p) => run((s) => s.keys!(p)),
    async *iteratePrefix(p, o) {
      yield* (await snapshot(env, tid))[part].iteratePrefix!(p, o);
    },
  };
}

export async function notaryLogBytes(env: Env, tid: string) {
  return (await snapshot(env, tid)).bytes;
}

/** Old snapshots get a read grace. A failed CAS cannot retire objects still reachable from the head. */
export async function sweepNotaryGarbage(env: Env, tid: string, now = Date.now()) {
  const files = env.FILES;
  let deleted = 0;
  for (const storeBase of [`t/${tid}/log-store/`, `t/${tid}/log-cas-store/`]) {
    const prefix = storeBase + 'gc/';
    let cursor: string | undefined;
    do {
      const batch: R2Objects = await files.list({ prefix, cursor });
      for (const q of batch.objects) {
        if (q.uploaded.getTime() + READER_GRACE_MS >= now) continue;
        const record = await files.get(q.key);
        if (!record) continue;
        const state = await openBtree(files, {
          base: storeBase,
          leafPayload: storeBase.includes('cas') ? CAS_LEAF_PAYLOAD : LEAF_PAYLOAD,
          indexPackBytes: storeBase.includes('cas') ? CAS_INDEX_PACK_BYTES : INDEX_PACK_BYTES,
          maxLeafRows: storeBase.includes('cas') ? 256 : 96,
        });
        const expired: string[] = [];
        for (const item of await record.json<Garbage[]>()) if (!(await state.referenced(item))) expired.push(item.name);
        for (let i = 0; i < expired.length; i += 1000) await files.delete(expired.slice(i, i + 1000));
        await files.delete(q.key);
        deleted += expired.length;
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
  }
  return deleted;
}
