import type { BytesStore } from '@chronolog/peer-session/kernel';
import type { Env } from './env';
import { TtlCache } from './isolate-cache';
import { HttpError } from './http';
import { ACCOUNT_STORAGE_LIMIT } from './limits';

// A reader pins one manifest. The manifest contains only range boundaries and immutable leaf
// references; leaves contain small values or references to immutable bodies. All mutations of
// both Chronolog stores become visible together, after (and only after) a successful head CAS.
type Value = { data: string } | { object: string; size: number };
type Leaf = [string, Value][];
type Garbage = { name: string; key?: string };
// Pack small records together, including 4 KiB WASI RAM pages with CBOR/CAS framing
// (~4.2 KiB), so sparse process checkpoints stage into one index pack instead of dozens of R2 puts.
export const INLINE_BYTES = 4608;
const LEAF_PAYLOAD = 48 * 1024;
export const STAGE_WRITE_PARALLEL = 6;
export const PAGE_READ_PARALLEL = 6;
const READER_GRACE_MS = 10 * 60_000;
// A sparse CAS upload can touch hundreds of disjoint ranges. Keep small
// ordered leaves for scans, but stage many of them in one immutable R2 put.
const INDEX_PACK_BYTES = 384 * 1024;
// Each range has a base and at most one small set of new keys. Neither
// points at another layer. Replacing a base key consolidates the range.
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
type Manifest = { leaves: Boundary[]; bytes: number };
const length = (v?: Value) => (!v ? 0 : 'size' in v ? v.size : atob(v.data).length);
const equal = (a: Uint8Array | null, b: Uint8Array | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Only immutable UUID objects reached from the freshly read manifest. A new
// head never reuses a replaced body's name, even after a lost CAS. Keep
// completed reads scoped to their bucket and give callers private byte copies.
const indexes = new TtlCache<Leaf[]>(60_000, 0, 512);
const bodies = new TtlCache<Uint8Array>(60_000, 0, 512);
const MAX_CACHED_BODY = 64 * 1024;

async function snapshot(env: Env, tid: string) {
  const files = env.FILES,
    base = `t/${tid}/log-store/`,
    head = base + 'manifest';
  const object = await files.get(head);
  const { leaves, bytes }: Manifest = object ? await object.json() : { leaves: [], bytes: 0 };
  const dirty = new Map<string, Uint8Array | null>();
  const cached = new Map<string, Promise<Leaf[]>>();
  const part = async (id: string, offset: number) => {
    let p = cached.get(id);
    if (!p) {
      p = indexes.get(base + id, async () => {
        const obj = await files.get(base + id);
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
    return existing.concat(additions).sort(([a],[b]) => cmp(a,b));
  }
  async function lookup([, id, offset, extra]: Boundary, key: string) {
    // Readers awakened by a new fact usually want its freshly inserted nodes.
    const added = extra && (await part(...extra)).find(([k]) => k === key);
    return added?.[1] ?? (await part(id, offset)).find(([k]) => k === key)?.[1];
  }
  // The manifest is sorted by the first key in each immutable leaf.
  function slot(key: string) {
    let lo = 0, hi = leaves.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (leaves[mid]![0] <= key) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  }
  async function get(key: string) {
    if (dirty.has(key)) return dirty.get(key)?.slice() ?? null;
    const b = leaves[slot(key)];
    if (!b) return null;
    const v = await lookup(b, key);
    if (!v) return null;
    if ('data' in v) return Uint8Array.from(atob(v.data), (c) => c.charCodeAt(0));
    const load = async () => {
      const body = await files.get(v.object);
      if (!body) throw new Error('Missing notary value');
      return new Uint8Array(await body.arrayBuffer());
    };
    if (v.size > MAX_CACHED_BODY) return load();
    return (await bodies.get(v.object, load, files)).slice();
  }
  function store(ns: string): BytesStore {
    // A paged pull often stops after a single row. Read later leaves only
    // on demand, merging transaction-local changes into their owning leaf.
    async function* range(prefix = '', after?: string, before?: string, limit = Infinity, width = 1) {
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
      for (let i = first; i < Math.max(1, leaves.length) && limit > 0; i++) {
        if (i > first && !leaves[i]![0].startsWith(p)) break;
        const existing = leaves[i] ? await leaf(leaves[i]!) : [];
        const values = new Map(existing);
        const keys = [...values.keys()];
        let batch: string[] = [];
        const changes = staged.get(i);
        for (const k of changes ? [...new Set([...keys, ...changes])].sort() : keys) {
          if (!k.startsWith(p)) continue;
          const name = k.slice(ns.length);
          if (before !== undefined && name >= before) {
            if (batch.length) yield batch;
            return;
          }
          if ((after !== undefined && name <= after) || dirty.get(k) === null) continue;
          // A bounded service page may overlap small body reads within this leaf.
          // Keep large objects and open-ended scans strictly demand driven.
          const value = values.get(k);
          const large = value && 'size' in value && value.size > MAX_CACHED_BODY;
          if (large && batch.length) { yield batch; batch = []; }
          batch.push(name);
          limit--;
          if (large || batch.length >= width || limit <= 0) { yield batch; batch = []; }
          if (limit <= 0) return;
        }
        if (batch.length) yield batch;
      }
    }
    async function keys(prefix = '') {
      const result: string[] = [];
      for await (const batch of range(prefix)) result.push(...batch);
      return result;
    }
    const read = (k: string) => get(ns + k);
    return {
      get: read,
      getMany: (ks) => Promise.all(ks.map(read)),
      keys,
      async put(k, v) {
        dirty.set(ns + k, v.slice());
      },
      async putMany(es) {
        for (const e of es) dirty.set(ns + e.key, e.value.slice());
      },
      async delete(k) {
        dirty.set(ns + k, null);
      },
      async deleteMany(ks) {
        for (const k of ks) dirty.set(ns + k, null);
      },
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
        const width = Number.isFinite(opts?.limit) ? PAGE_READ_PARALLEL : 1;
        for await (const batch of range(p, opts?.after, opts?.before, opts?.limit, width)) {
          // A later failure matters only if that row is consumed. Drain all reads
          // before yielding so an early return cannot leave outstanding storage I/O.
          const results = await Promise.allSettled(batch.map(read));
          for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') throw result.reason;
            yield { key: batch[index]!, value: result.value! };
          }
        }
      },
    };
  }
  return {
    store: store('l:'),
    casStore: store('c:'),
    bytes,
    dirty,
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
    async commit() {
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
        // Pin only affected ranges. The per-snapshot cache shares each
        // physical read, even when many dirty keys fall in the same pack.
        const touched = [...new Set([...dirty.keys()].map(slot))].sort((a,b) => a-b);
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
          else if (v.length <= INLINE_BYTES) rows.set(k, { data: btoa(String.fromCharCode(...v)) });
          else {
            const name = (k.startsWith('c:') ? `t/${tid}/log-cas/` : base) + crypto.randomUUID();
            pending.push({ name, value: v });
            rows.set(k, { object: name, size: v.length });
          }
        }
        if (total > ACCOUNT_STORAGE_LIMIT && total > bytes)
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
        function stage(index: Leaf, json: string, bytes: number): Part {
          if (size + bytes > INDEX_PACK_BYTES) flush();
          const ref: Part = [id, pack.length];
          pack.push(index);
          encoded.push(json);
          size += bytes;
          return ref;
        }
        for (const [i, rows] of changed) {
          const boundary = leaves[i];
          if (boundary) {
            const [, original, offset] = boundary;
            const existing = await part(original, offset);
            // The maps above retain the exact Value objects for untouched keys.
            // Only pure insertions may reuse the base. Fold previous additions
            // into this batch so a cold read always needs at most two parts.
            const substantial = existing.length >= 8 || existing.some(([,v]) => 'data' in v && v.data.length >= 1024);
            if (substantial && rows.size <= existing.length + 32 &&
                existing.every(([key, value]) => rows.get(key) === value)) {
              const keys = new Set(existing.map(([key]) => key));
              const extra = [...rows].filter(([key]) => !keys.has(key)).sort(([a],[b]) => cmp(a,b));
              if (!extra.length) {
                replacement.set(i, [[existing[0]![0], original, offset]]);
                continue;
              }
              const json = JSON.stringify(extra);
              const cost = encoder.encode(json).length + 1;
              if (cost <= LEAF_PAYLOAD / 4) {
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
            while (end < sorted.length && end - j < 96) {
              const value = sorted[end]![1];
              payload += 'data' in value ? value.data.length : 0;
              if (end > j && payload > LEAF_PAYLOAD) break;
              end++;
            }
            const index = sorted.slice(j, end);
            const json = JSON.stringify(index);
            const bytes = encoder.encode(json).length + 1;
            ranges.push([sorted[j]![0], ...stage(index, json, bytes)]);
            j = end;
          }
          replacement.set(i, ranges);
        }
        flush();
        next = leaves.length ? leaves.flatMap((b, i) => replacement.get(i) ?? [b]) : (replacement.get(0) ?? []);
        // Untouched ranges may still point into a partly replaced pack.
        const retired = referencedPacks(leaves);
        for (const name of referencedPacks(next)) retired.delete(name);
        for (const name of retired) garbage.push({ name: base + name });
        if (garbage.length) {
          const name = base + 'gc/' + crypto.randomUUID();
          pending.push({ name, value: JSON.stringify(garbage) });
        }
        // These names are fresh and invisible to readers until the manifest commit. Wait for
        // every put in an attempted batch before cleaning up, including a sibling of a failed put.
        for (let i = 0; i < pending.length; i += STAGE_WRITE_PARALLEL) {
          const batch = pending.slice(i, i + STAGE_WRITE_PARALLEL);
          staged.push(...batch.map(({ name }) => name));
          const results = await Promise.allSettled(batch.map(async ({ name, value }) => files.put(name, value)));
          const failed = results.find((result) => result.status === 'rejected');
          if (failed) throw failed.reason;
        }
      } catch (e) {
        await cleanup();
        throw e;
      }
      // Never delete staged values on an ambiguous transport failure: the manifest may be live.
      const won = await files.put(head, JSON.stringify({ bytes: total, leaves: next }), {
        onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: '*' },
      });
      if (!won) {
        await cleanup();
        return false;
      }
      // A notice can bring many readers at once. Seed only committed immutable
      // objects so the first wave need not download identical leaves and bodies.
      // Each transaction still reads the current manifest from the bucket.
      for (const { name, value, index } of pending) {
        if (index) indexes.set(name, index, files);
        else if (value instanceof Uint8Array && value.length <= MAX_CACHED_BODY) bodies.set(name, value.slice(), files);
      }
      return true;
    },
  };
}

export async function lastNotaryKey(env: Env, tid: string, prefix: string) {
  return (await snapshot(env, tid)).lastKey(prefix);
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export async function transact<T>(env: Env, tid: string, fn: (s: Snapshot) => Promise<T>) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const s = await snapshot(env, tid),
      out = await fn(s);
    if (await s.commit()) return out;
    await new Promise((resolve) => setTimeout(resolve, (1 + Math.random()) * (1 << attempt)));
  }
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
  const files = env.FILES,
    prefix = `t/${tid}/log-store/gc/`;
  let cursor: string | undefined,
    deleted = 0;
  do {
    const batch: R2Objects = await files.list({ prefix, cursor });
    for (const q of batch.objects) {
      if (q.uploaded.getTime() + READER_GRACE_MS >= now) continue;
      const record = await files.get(q.key);
      if (!record) continue;
      const state = await snapshot(env, tid),
        expired: string[] = [];
      for (const item of await record.json<Garbage[]>()) if (!(await state.referenced(item))) expired.push(item.name);
      for (let i = 0; i < expired.length; i += 1000) await files.delete(expired.slice(i, i + 1000));
      await files.delete(q.key);
      deleted += expired.length;
    }
    cursor = batch.truncated ? batch.cursor : undefined;
  } while (cursor);
  return deleted;
}
