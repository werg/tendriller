// One copy of an OS image per host, shared by every page (docs/design/SHARED_OS_IMAGE.md), and
// of the kit's content (its tools and apps, docs/tutorial/shared/helpers/kit-content.mjs) and the
// catalogue of nixpkgs packages alike.
//
// The store holds public CAS nodes as Chronolog stores and sends them (`encodeCasBody`: a
// compressed frame of the canonical bytes, or the canonical bytes when compressing saves too
// little), in packs: one object per upload call holding that call's nodes as
// `put_shared_content` frames. A node's name is the hash of its canonical bytes: a call's frames
// are inflated and hashed as they are taken, and an answer goes out as it is stored. A node enters only as part
// of the graph of an admitted root, one the release manifest lists (`runtime-release.json`
// `osImages`, `kitContent`, `nixCatalogue` and `osImageBuilds`), and only once a node of that graph already taken links it. Pages never write here,
// so it is no way around their quotas, and a page's sweeper never sees it (it is outside
// `t/<tid>/`). Nothing here is trusted: a reader checks every node against its hash.
//
// A call's storage work is a few writes, whatever its node count: its pack and its batch record.
// What a root waits for is computed in memory from its batch records, never stored per node.
//
// Records, all under `shared/` in `FILES`:
// - `roots/v3/<root>`: the root's state (`filling`, `complete`, `collecting`), the day it was
//   admitted and the day a node of it was last served.
// - `packs/v3/<pack>`: one upload call's nodes, as frames; `<pack>` is the SHA-256 of those frames.
// - `batches/v3/<root>/<batch>`: the nodes one call (or one walk) took for the root, each as
//   `[hash, pack, offset, length, links]` (the stored body's place and length). A walk that finds a node in another held image records
//   it pointing into that image's pack, so the node is neither sent nor stored again.
// - `index/v3/<root>`: a complete root's whole graph in the same entries, written once: what reads
//   look up (cached per isolate, so a warm read looks nothing up).
// - `refs/v1/<root>/<tid>`: a page whose OS binding names the root, or (a kit root) whose log took
//   content under it from the host.
import { compressedCasBodyPlainLength, decodeCasBody } from '@chronolog/peer-session/kernel';
import { LOG_SERVICE_CONTENT_BATCH_BYTES, contentInStore } from '@chronolog/peer-session/log-service';
import { casNodeLinks } from './bytes';
import type { Env } from './env';
import { sha256Hex } from './ids';
import runtimeRelease from './runtime-release.json';

const HEX = /^[0-9a-f]{64}$/u;
// v3: nodes as stored bodies (frames). Storage of the v2 form (canonical bytes) is not read.
const ROOTS = 'shared/roots/v3/';
const PACKS = 'shared/packs/v3/';
const BATCHES = 'shared/batches/v3/';
const INDEX = 'shared/index/v3/';
const SNAPSHOT = 'shared/snapshot/v1';
const REFS = 'shared/refs/v1/';

/** Days a root no page references and no reader asks for stays after its release stops listing it. */
export const SHARED_GRACE_DAYS = 90;
/**
 * Most nodes one upload call takes. Its storage work does not grow with them (one pack, one batch
 * record); its CPU is the hashing of its bytes, bounded by the route's byte cap.
 */
export const SHARED_BATCH_NODES = 1024;
/** Most missing nodes a walk names: an uploader sends them and asks again. */
export const SHARED_MISSING_NODES = 4096;
/**
 * A root marked for collection keeps its packs this long: a walk of another root that found it
 * still complete just before has written its references to them by then.
 */
export const SHARED_COLLECT_DELAY_MS = 60 * 60 * 1000;
/** One node must fit one content answer. The dynamic Python image has a 1.4 MiB package node. */
const MAX_NODE_BYTES = LOG_SERVICE_CONTENT_BATCH_BYTES;
/**
 * Most canonical bytes one upload call's nodes inflate to, what it may cost to inflate and hash
 * (a call's body is at most 32 MiB; it inflates one node at a time, keeping none).
 */
export const SHARED_CALL_PLAIN_BYTES = 32 * 1024 * 1024;

/** The canonical bytes `body` stands for, as its frame declares (checked when it is inflated). */
export function sharedPlainLength(body: Uint8Array): number {
  return compressedCasBodyPlainLength(body) ?? body.byteLength;
}

/**
 * The links of the node `body` (a stored body, `encodeCasBody`) holds, when it inflates to at most
 * MAX_NODE_BYTES of canonical bytes hashing to `hash`; null otherwise.
 */
function sharedBodyLinks(hash: string, body: Uint8Array): readonly string[] | null {
  if (sharedPlainLength(body) > MAX_NODE_BYTES) return null;
  let plain: Uint8Array;
  try { plain = decodeCasBody(body, MAX_NODE_BYTES); } catch { return null; }
  return casNodeLinks(hash, plain);
}

export type SharedRootState = 'filling' | 'complete' | 'collecting';
export interface SharedRootRecord {
  readonly root: string;
  readonly state: SharedRootState;
  /** UTC day (`YYYY-MM-DD`) the root was admitted on this host. */
  readonly admittedDay: string;
  /** UTC day a node of the root was last served (written at most once a day). */
  readonly lastServedDay: string | null;
  /**
   * `kit`: the kit's content (`kitContent`), which a page refers to by taking content under it.
   * `catalogue`: the nixpkgs catalogue (`nixCatalogue`), never collected: each OS image lists the
   * packages of its release's, and a page keeps its image for years. Keeping one costs its new
   * packages' bytes, and an install then writes no reference.
   */
  readonly kind?: 'kit' | 'catalogue';
  /** Collecting: when it was marked, the state it had, and whether its packs are being deleted. */
  readonly collectingSince?: number;
  readonly collectingFrom?: 'filling' | 'complete';
  readonly deleting?: boolean;
}

/** A node of a root: its hash, the pack holding it, where, and its links. */
type Entry = readonly [hash: string, pack: string, offset: number, length: number, links: readonly string[]];

const listedRoots = (key: 'osImages' | 'kitContent' | 'nixCatalogue' | 'osImageBuilds'): ReadonlySet<string> => {
  const listed = (runtimeRelease as { osImages?: unknown; kitContent?: unknown; nixCatalogue?: unknown; osImageBuilds?: unknown })[key];
  return new Set(Array.isArray(listed) ? listed.filter((r): r is string => typeof r === 'string' && HEX.test(r)) : []);
};
/** The OS image roots this release admits (what a setup names as its OS's image). */
export function releaseImageRoots(): ReadonlySet<string> { return listedRoots('osImages'); }
/** The kit content roots this release admits (the tools and apps a setup installs). */
export function releaseKitRoots(): ReadonlySet<string> { return listedRoots('kitContent'); }
/** The root of the release's catalogue of converted nixpkgs packages, which a page installs by ref. */
export function releaseCatalogueRoots(): ReadonlySet<string> { return listedRoots('nixCatalogue'); }
/**
 * The roots of the builds the release's OS images pin (`osImageBuilds`): outside every image's
 * closure, so each is a root of its own, which a device fetches only when a run takes it.
 */
export function releaseImageBuildRoots(): ReadonlySet<string> { return listedRoots('osImageBuilds'); }
/** Every root this release admits: their graphs may be uploaded, and they are never collected. */
export function releaseSharedRoots(): ReadonlySet<string> { return new Set([...releaseImageRoots(), ...releaseKitRoots(), ...releaseCatalogueRoots(), ...releaseImageBuildRoots()]); }

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const EMPTY = new Uint8Array(0);
const nameOf = (key: string) => key.slice(key.lastIndexOf('/') + 1);

// Per-isolate caches: a warm read looks nothing up, and the reads of a day write one
// last-served day per root. A complete root's index never changes; a filling root's batches are
// listed again after ROOT_TTL_MS (an upload in this isolate adds its own at once).
const ROOT_TTL_MS = 30_000;
const rootCache = new Map<string, { readonly record: SharedRootRecord | null; readonly at: number }>();
let rootListCache: { readonly roots: readonly string[]; readonly at: number } | null = null;
interface RootMap { readonly entries: Map<string, Entry>; readonly batches: Set<string>; complete: boolean; at: number }
const mapCache = new Map<string, RootMap>();
interface DonorCandidate { readonly root: string; readonly entry: Entry }
/** Reverse lookup across loaded complete root indexes: hash -> candidates sorted by donor root. */
let donorHashIndex: Map<string, DonorCandidate[]> | null = null;
const indexedDonorRoots = new Set<string>();
const servedCache = new Map<string, string>();
/** `<root>/<tid>` references this isolate wrote: each is written once. */
const referencedCache = new Set<string>();
const referenceInFlight = new Map<string, Promise<void>>();

function indexCompleteDonor(root: string, map: RootMap): void {
  if (donorHashIndex === null || !map.complete || indexedDonorRoots.has(root)) return;
  indexedDonorRoots.add(root);
  for (const entry of map.entries.values()) {
    const hash = entry[0];
    const list = donorHashIndex.get(hash);
    if (list === undefined) {
      donorHashIndex.set(hash, [{ root, entry }]);
    } else {
      // Preserve lexicographical donor root order (matches R2 listKeys(INDEX) order).
      let at = list.length;
      while (at > 0 && list[at - 1]!.root > root) at--;
      list.splice(at, 0, { root, entry });
    }
  }
}

function resetDonorHashIndex(): void {
  donorHashIndex = null;
  indexedDonorRoots.clear();
}

interface SharedSnapshot {
  readonly v: 2;
  readonly stamp: string;
  readonly rootEtags: Readonly<Record<string, string>>;
  readonly roots: readonly SharedRootRecord[];
  readonly packs: readonly string[];
  /** [hash, packIndex, offset, length, rootIndices] */
  readonly nodes: readonly (readonly [string, number, number, number, readonly number[]])[];
}
interface HydratedSnapshot {
  readonly stamp: string;
  readonly byHash: Map<string, readonly { readonly record: SharedRootRecord; readonly entry: Entry }[]>;
  at: number;
}
let snapshotCache: HydratedSnapshot | null = null;
let rootsLoading: Promise<void> | null = null;

/** Tests: forget what this isolate cached. */
export function clearSharedContentCaches(): void {
  rootCache.clear(); mapCache.clear(); resetDonorHashIndex(); servedCache.clear(); rootListCache = null; snapshotCache = null; rootsLoading = null;
}

async function readJson<T>(env: Env, key: string): Promise<T | null> {
  const object = await env.FILES.get(key);
  return object === null ? null : await object.json<T>();
}

async function readGzipJson<T>(env: Env, key: string): Promise<T | null> {
  const object = await env.FILES.get(key);
  if (object === null) return null;
  try {
    const text = await new Response(object.body.pipeThrough(new DecompressionStream('gzip'))).text();
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function writeGzipJson(env: Env, key: string, value: unknown): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const compressed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  await env.FILES.put(key, compressed);
}

async function listObjects(env: Env, prefix: string): Promise<{ readonly key: string; readonly etag: string }[]> {
  const out: { readonly key: string; readonly etag: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    for (const object of page.objects) out.push({ key: object.key, etag: object.etag });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return out;
}

async function listKeys(env: Env, prefix: string): Promise<string[]> {
  return (await listObjects(env, prefix)).map(object => object.key);
}

async function deleteKeys(env: Env, keys: readonly string[]): Promise<void> {
  for (let at = 0; at < keys.length; at += 1000) await env.FILES.delete(keys.slice(at, at + 1000));
}

export async function sharedRoot(env: Env, root: string, now = Date.now()): Promise<SharedRootRecord | null> {
  const hit = rootCache.get(root);
  if (hit !== undefined && now >= hit.at && now - hit.at < ROOT_TTL_MS) return hit.record;
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  rootCache.set(root, { record, at: now });
  return record;
}

async function writeRoot(env: Env, record: SharedRootRecord, now: number): Promise<void> {
  const prev = rootCache.get(record.root)?.record ?? null;
  await env.FILES.put(ROOTS + record.root, JSON.stringify(record));
  rootCache.set(record.root, { record, at: now });
  if (rootListCache !== null && !rootListCache.roots.includes(record.root)) rootListCache = { ...rootListCache, roots: [...rootListCache.roots, record.root] };
  if (prev === null || prev.state !== record.state || prev.kind !== record.kind) snapshotCache = null;
}

/** The roots this host has records for. */
async function rootList(env: Env, now: number, fresh = false): Promise<readonly string[]> {
  if (!fresh && rootListCache !== null && now >= rootListCache.at && now - rootListCache.at < ROOT_TTL_MS) return rootListCache.roots;
  rootListCache = { roots: (await listKeys(env, ROOTS)).map(nameOf), at: now };
  return rootListCache.roots;
}

/**
 * The nodes `root` holds: its index once complete, else its batch records (listed again when
 * `fresh`, or after ROOT_TTL_MS).
 */
async function rootMap(env: Env, root: string, now: number, { fresh = false } = {}): Promise<RootMap> {
  let map = mapCache.get(root);
  if (map?.complete) return map;
  if (map === undefined) {
    const index = await readJson<{ entries: Entry[] }>(env, INDEX + root);
    map = { entries: new Map(index?.entries.map(entry => [entry[0], entry])), batches: new Set(), complete: index !== null, at: -Infinity };
    mapCache.set(root, map);
    if (map.complete) return map;
  }
  if (!fresh && now >= map.at && now - map.at < ROOT_TTL_MS) return map;
  const keys = (await listKeys(env, BATCHES + root + '/')).filter(key => !map!.batches.has(key));
  for (let at = 0; at < keys.length; at += 16) {
    const batches = await Promise.all(keys.slice(at, at + 16).map(key => readJson<{ entries: Entry[] }>(env, key)));
    batches.forEach((batch, i) => addBatch(map!, keys[at + i]!, batch?.entries ?? []));
  }
  map.at = now;
  return map;
}

function addBatch(map: RootMap, key: string, entries: readonly Entry[]): void {
  map.batches.add(key);
  for (const entry of entries) if (!map.entries.has(entry[0])) map.entries.set(entry[0], entry);
}

/** Roots whose records and indexes are read at once (`loadRoots`). */
export const SHARED_ROOT_LOAD_PARALLEL = 32;
/** A root's record and node map being read (`loadRoots`): one read for every caller meanwhile. */
const rootLoads = new Map<string, Promise<void>>();

function buildSnapshot(stamp: string, rootEtags: Readonly<Record<string, string>>, records: readonly SharedRootRecord[]): SharedSnapshot {
  const packIds = new Map<string, number>();
  const packs: string[] = [];
  const byHash = new Map<string, { packIdx: number; offset: number; length: number; rootIndices: number[] }>();
  records.forEach((record, rootIdx) => {
    const map = mapCache.get(record.root);
    if (map === undefined) return;
    for (const entry of map.entries.values()) {
      const [hash, pack, offset, length] = entry;
      const existing = byHash.get(hash);
      if (existing !== undefined) {
        existing.rootIndices.push(rootIdx);
        continue;
      }
      let packIdx = packIds.get(pack);
      if (packIdx === undefined) {
        packIdx = packs.length;
        packIds.set(pack, packIdx);
        packs.push(pack);
      }
      byHash.set(hash, { packIdx, offset, length, rootIndices: [rootIdx] });
    }
  });
  const nodes: (readonly [string, number, number, number, readonly number[]])[] = [];
  for (const [hash, item] of byHash) nodes.push([hash, item.packIdx, item.offset, item.length, item.rootIndices]);
  return { v: 2, stamp, rootEtags, roots: records, packs, nodes };
}

function patchSnapshot(
  prev: SharedSnapshot,
  stamp: string,
  rootEtags: Readonly<Record<string, string>>,
  records: readonly SharedRootRecord[],
  addedRoots: ReadonlySet<string>,
): SharedSnapshot {
  const newRootIdxById = new Map<string, number>();
  records.forEach((record, idx) => newRootIdxById.set(record.root, idx));
  const prevIdxRemap = prev.roots.map(record => newRootIdxById.get(record.root) ?? -1);
  const packIds = new Map<string, number>();
  const packs: string[] = [];
  const internPack = (pack: string): number => {
    let id = packIds.get(pack);
    if (id === undefined) { id = packs.length; packIds.set(pack, id); packs.push(pack); }
    return id;
  };
  const byHash = new Map<string, { packIdx: number; offset: number; length: number; rootIndices: number[] }>();
  for (const [hash, oldPackIdx, offset, length, oldRootIndices] of prev.nodes) {
    const kept: number[] = [];
    for (const oldIdx of oldRootIndices) {
      const nextIdx = prevIdxRemap[oldIdx] ?? -1;
      if (nextIdx >= 0) kept.push(nextIdx);
    }
    if (kept.length === 0) continue;
    byHash.set(hash, { packIdx: internPack(prev.packs[oldPackIdx]!), offset, length, rootIndices: kept });
  }
  for (const root of addedRoots) {
    const rootIdx = newRootIdxById.get(root);
    const map = mapCache.get(root);
    if (rootIdx === undefined || map === undefined) continue;
    for (const entry of map.entries.values()) {
      const [hash, pack, offset, length] = entry;
      const existing = byHash.get(hash);
      if (existing !== undefined) {
        if (!existing.rootIndices.includes(rootIdx)) existing.rootIndices.push(rootIdx);
        continue;
      }
      byHash.set(hash, { packIdx: internPack(pack), offset, length, rootIndices: [rootIdx] });
    }
  }
  const nodes: (readonly [string, number, number, number, readonly number[]])[] = [];
  for (const [hash, item] of byHash) nodes.push([hash, item.packIdx, item.offset, item.length, item.rootIndices]);
  return { v: 2, stamp, rootEtags, roots: records, packs, nodes };
}

function hydrateSnapshot(snap: SharedSnapshot, now: number): HydratedSnapshot {
  for (const record of snap.roots) rootCache.set(record.root, { record, at: now });
  const byHash = new Map<string, readonly { readonly record: SharedRootRecord; readonly entry: Entry }[]>();
  for (const [hash, packIdx, offset, length, rootIndices] of snap.nodes) {
    const entry: Entry = [hash, snap.packs[packIdx]!, offset, length, []];
    byHash.set(hash, rootIndices.map(i => ({ record: snap.roots[i]!, entry })));
  }
  return { stamp: snap.stamp, byHash, at: now };
}

/**
 * Read the record and node map of every root this host has into this isolate,
 * SHARED_ROOT_LOAD_PARALLEL roots at once, so a cold isolate serving nodes of several roots reads
 * their indexes side by side rather than one after another. Once all live roots are complete, a
 * compressed snapshot stamped by the root ETags lets future cold isolates hydrate in one R2 list
 * and one R2 get (and incrementally patch only changed roots on updates). A warm isolate reads nothing.
 */
async function loadRoots(env: Env, now: number): Promise<void> {
  if (snapshotCache !== null && now >= snapshotCache.at && now - snapshotCache.at < ROOT_TTL_MS) return;
  if (rootsLoading !== null) return rootsLoading;
  rootsLoading = (async () => {
    const objects = await listObjects(env, ROOTS);
    const roots = objects.map(o => nameOf(o.key));
    rootListCache = { roots, at: now };
    if (roots.length === 0) { snapshotCache = null; return; }
    const currentEtags: Record<string, string> = {};
    for (const o of objects) currentEtags[nameOf(o.key)] = o.etag;
    const stamp = await sha256Hex(objects.map(o => `${nameOf(o.key)}:${o.etag}`).sort().join('\n'));
    if (snapshotCache !== null && snapshotCache.stamp === stamp) {
      snapshotCache.at = now;
      return;
    }
    const snap = await readGzipJson<SharedSnapshot>(env, SNAPSHOT);
    if (snap !== null && snap.v === 2 && snap.stamp === stamp) {
      snapshotCache = hydrateSnapshot(snap, now);
      return;
    }
    if (snap !== null && snap.v === 2) {
      // Incrementally patch the existing snapshot by reading only roots whose ETag changed.
      const prevByRoot = new Map(snap.roots.map(record => [record.root, record]));
      const changed = roots.filter(root => snap.rootEtags[root] !== currentEtags[root]);
      const addedRoots = new Set<string>();
      let hasFilling = false;
      for (let at = 0; at < changed.length; at += SHARED_ROOT_LOAD_PARALLEL) {
        await Promise.all(changed.slice(at, at + SHARED_ROOT_LOAD_PARALLEL).map(async root => {
          const record = await sharedRoot(env, root, now);
          if (record === null || record.state === 'collecting') return;
          if (record.state !== 'complete') { hasFilling = true; return; }
          if (!prevByRoot.has(root)) {
            const map = await rootMap(env, root, now);
            if (!map.complete) { hasFilling = true; return; }
            addedRoots.add(root);
          }
        }));
      }
      if (!hasFilling) {
        const nextRecords: SharedRootRecord[] = [];
        for (const root of roots) {
          if (snap.rootEtags[root] === currentEtags[root]) {
            const kept = prevByRoot.get(root);
            if (kept !== undefined) nextRecords.push(kept);
            continue;
          }
          const rec = rootCache.get(root)?.record ?? null;
          if (rec !== null && rec.state === 'complete') nextRecords.push(rec);
        }
        if (nextRecords.length > 0) {
          const patched = patchSnapshot(snap, stamp, currentEtags, nextRecords, addedRoots);
          await writeGzipJson(env, SNAPSHOT, patched);
          snapshotCache = hydrateSnapshot(patched, now);
          return;
        }
      }
    }
    snapshotCache = null;
    const toLoad = roots.filter(root => {
      const hit = rootCache.get(root);
      const freshRecord = hit !== undefined && now >= hit.at && now - hit.at < ROOT_TTL_MS;
      if (freshRecord && (hit.record === null || hit.record.state === 'collecting')) return false;
      const map = mapCache.get(root);
      if (freshRecord && map?.complete) return false;
      return true;
    });
    for (let at = 0; at < toLoad.length; at += SHARED_ROOT_LOAD_PARALLEL) {
      await Promise.all(toLoad.slice(at, at + SHARED_ROOT_LOAD_PARALLEL).map(root => {
        let load = rootLoads.get(root);
        if (load === undefined) {
          load = (async () => {
            const mapHit = mapCache.get(root);
            if (mapHit?.complete) {
              await sharedRoot(env, root, now);
              return;
            }
            // Fetch root record and index in parallel on cold isolates to halve R2 round trips.
            const [record] = await Promise.all([sharedRoot(env, root, now), rootMap(env, root, now)]);
            if (record !== null && record.state === 'collecting') return;
          })().finally(() => rootLoads.delete(root));
          rootLoads.set(root, load);
        }
        return load;
      }));
    }
    const completeRecords: SharedRootRecord[] = [];
    let allSettled = true;
    for (const root of roots) {
      const record = rootCache.get(root)?.record ?? null;
      if (record === null || record.state === 'collecting') continue;
      if (record.state !== 'complete' || !mapCache.get(root)?.complete) { allSettled = false; break; }
      completeRecords.push(record);
    }
    if (allSettled && completeRecords.length > 0) {
      const built = buildSnapshot(stamp, currentEtags, completeRecords);
      await writeGzipJson(env, SNAPSHOT, built);
      snapshotCache = hydrateSnapshot(built, now);
    }
  })().finally(() => { rootsLoading = null; });
  return rootsLoading;
}

/** The live roots (not being collected) holding `hash`, with its entry in each. */
async function holders(env: Env, hash: string, now: number): Promise<{ record: SharedRootRecord; entry: Entry }[]> {
  await loadRoots(env, now);
  if (snapshotCache !== null) {
    const hit = snapshotCache.byHash.get(hash);
    return hit === undefined ? [] : [...hit];
  }
  const out: { record: SharedRootRecord; entry: Entry }[] = [];
  for (const root of await rootList(env, now)) {
    const hit = rootCache.get(root);
    const record = hit !== undefined && now >= hit.at && now - hit.at < ROOT_TTL_MS ? hit.record : await sharedRoot(env, root, now);
    if (record === null || record.state === 'collecting') continue;
    const cachedMap = mapCache.get(root);
    const map = cachedMap?.complete ? cachedMap : await rootMap(env, root, now);
    const entry = map.entries.get(hash);
    if (entry !== undefined) out.push({ record, entry });
  }
  return out;
}

/**
 * Whether the host holds the whole graph under `hash`: from a complete root's index, never a walk.
 * Asked for page `tid`'s log, a kit root holding it is that page's from then on (its log names
 * content under it): the page refers to the root for as long as it lives.
 */
export async function holdsWhole(env: Env, hash: string, now = Date.now(), tid: string | null = null): Promise<boolean> {
  return (await holdsManyWhole(env, [hash], now, tid))[0] ?? false;
}

/**
 * Batched `holdsWhole`: loads the shared root index once and resolves all hashes in memory,
 * deduplicating kit-root reference writes across the whole batch.
 */
export async function holdsManyWhole(env: Env, hashes: readonly string[], now = Date.now(), tid: string | null = null): Promise<boolean[]> {
  if (hashes.length === 0) return [];
  await loadRoots(env, now);
  const out = new Array<boolean>(hashes.length).fill(false);
  const kitRootsToRef = tid === null ? null : new Set<string>();
  if (snapshotCache !== null) {
    const byHash = snapshotCache.byHash;
    for (let i = 0; i < hashes.length; i++) {
      const hash = hashes[i]!;
      if (!HEX.test(hash)) continue;
      const hit = byHash.get(hash);
      if (hit === undefined) continue;
      let hasComplete = false;
      for (const { record } of hit) {
        if (record.state !== 'complete') continue;
        hasComplete = true;
        if (kitRootsToRef !== null && record.kind === 'kit') kitRootsToRef.add(record.root);
      }
      if (hasComplete) out[i] = true;
    }
  } else {
    for (let i = 0; i < hashes.length; i++) {
      const hash = hashes[i]!;
      if (!HEX.test(hash)) continue;
      const complete = (await holders(env, hash, now)).filter(({ record }) => record.state === 'complete');
      if (complete.length > 0) {
        out[i] = true;
        if (kitRootsToRef !== null) {
          for (const { record } of complete) if (record.kind === 'kit') kitRootsToRef.add(record.root);
        }
      }
    }
  }
  if (kitRootsToRef !== null && kitRootsToRef.size > 0) {
    await Promise.all([...kitRootsToRef].map(root => referenceOnce(env, root, tid!)));
  }
  return out;
}

async function referenceOnce(env: Env, root: string, tid: string): Promise<void> {
  const key = root + '/' + tid;
  if (referencedCache.has(key)) return;
  let pending = referenceInFlight.get(key);
  if (!pending) {
    pending = referenceSharedRoot(env, root, tid)
      .then(() => { referencedCache.add(key); })
      .finally(() => { referenceInFlight.delete(key); });
    referenceInFlight.set(key, pending);
  }
  await pending;
}

/** A node of `record` was served: at most one write per root per day. */
async function noteServed(env: Env, record: SharedRootRecord, now: number): Promise<void> {
  const today = utcDay(now);
  if (servedCache.get(record.root) === today) return;
  servedCache.set(record.root, today);
  if (record.lastServedDay === today) return;
  const current = await readJson<SharedRootRecord>(env, ROOTS + record.root);
  if (current === null || current.state === 'collecting' || current.lastServedDay === today) return;
  await writeRoot(env, { ...current, lastServedDay: today }, now);
}

/** Where a shared node's bytes are: a key of `FILES` and the range in it. */
export interface SharedNodeLocation { readonly key: string; readonly offset: number; readonly length: number }

/**
 * Where to read `hash` from the shared store, when a root not being collected holds it (otherwise
 * a reader takes it from a peer). Records the serve on its roots.
 */
export async function serveSharedNode(env: Env, hash: string, now = Date.now()): Promise<SharedNodeLocation | null> {
  if (!HEX.test(hash)) return null;
  const held = await holders(env, hash, now);
  for (const { record } of held) await noteServed(env, record, now);
  const entry = held[0]?.entry;
  return entry === undefined ? null : { key: PACKS + entry[1], offset: entry[2], length: entry[3] };
}

/** A shared node's stored bytes, or null when the host does not serve it. */
export async function readSharedNode(env: Env, hash: string, now = Date.now()): Promise<Uint8Array | null> {
  const at = await serveSharedNode(env, hash, now);
  if (at === null) return null;
  const object = await env.FILES.get(at.key, { range: { offset: at.offset, length: at.length } });
  return object === null ? null : new Uint8Array(await object.arrayBuffer());
}

/** Bytes between two nodes of one pack that one ranged read may carry and drop, rather than read twice. */
export const SHARED_RANGE_GAP_BYTES = 64 * 1024;
/** Most bytes one ranged read carries: a content answer's byte budget. */
export const SHARED_RANGE_MAX_BYTES = LOG_SERVICE_CONTENT_BATCH_BYTES;

/**
 * Shared nodes' stored bytes, in the order of `hashes` (null for one the host does not serve, or
 * a null hash): the nodes of one pack in as few ranged reads as their places allow. Nodes of a
 * pack are read in runs by offset; a run takes the next node while the gap before it is at most
 * SHARED_RANGE_GAP_BYTES and the run stays within SHARED_RANGE_MAX_BYTES. The reads go out at
 * once. The host vouches for nothing: the reader checks each node against its hash.
 */
export async function readSharedNodes(env: Env, hashes: readonly (string | null)[], now = Date.now()): Promise<(Uint8Array | null)[]> {
  // One after another: the first reads the roots' indexes into this isolate (side by side,
  // `loadRoots`), the rest find them there
  const places: (SharedNodeLocation | null)[] = [];
  for (const hash of hashes) places.push(hash === null ? null : await serveSharedNode(env, hash, now));
  const byPack = new Map<string, { readonly offset: number; readonly length: number; readonly index: number }[]>();
  places.forEach((at, index) => {
    if (at === null) return;
    const list = byPack.get(at.key) ?? [];
    list.push({ offset: at.offset, length: at.length, index });
    byPack.set(at.key, list);
  });
  const out: (Uint8Array | null)[] = hashes.map(() => null);
  const reads: Promise<void>[] = [];
  for (const [key, list] of byPack) {
    list.sort((a, b) => a.offset - b.offset);
    for (let first = 0; first < list.length;) {
      const start = list[first]!.offset;
      let end = start + list[first]!.length, last = first + 1;
      for (; last < list.length; last++) {
        const next = list[last]!;
        const reach = Math.max(end, next.offset + next.length);
        if (next.offset - end > SHARED_RANGE_GAP_BYTES || reach - start > SHARED_RANGE_MAX_BYTES) break;
        end = reach;
      }
      const run = list.slice(first, last);
      reads.push((async () => {
        const object = await env.FILES.get(key, { range: { offset: start, length: end - start } });
        if (object === null) return;
        const bytes = new Uint8Array(await object.arrayBuffer());
        for (const node of run) out[node.index] = bytes.slice(node.offset - start, node.offset - start + node.length);
      })());
      first = last;
    }
  }
  await Promise.all(reads);
  return out;
}

const sharedHash = (key: string): string | null => key.startsWith('cas/pub/') ? key.slice('cas/pub/'.length) : null;

/**
 * The shared store as a page log's service reads it (Chronolog `LogServiceOptions.sharedContent`):
 * read-only public CAS keys (`cas/pub/<hash>`), one at a time or a batch in a few ranged reads
 * (`getMany`, what a content answer reads), and the whole-graph answer.
 */
export function sharedContentSource(env: Env, now: () => number = Date.now, tid: string | null = null) {
  const readOnly = () => Promise.reject(new Error('SHARED_CONTENT_READ_ONLY'));
  return contentInStore({
    store: {
      get: async (key: string) => { const hash = sharedHash(key); return hash === null ? null : readSharedNode(env, hash, now()); },
      getMany: (keys: readonly string[]) => readSharedNodes(env, keys.map(sharedHash), now()),
      put: readOnly,
      delete: readOnly,
    },
    whole: (hashes: readonly string[]) => holdsManyWhole(env, hashes, now(), tid),
  });
}

// --- Admission and upload ---------------------------------------------------------------------

/**
 * Admit `root` (the release lists it): its graph may be uploaded from now on. Idempotent. A root a
 * sweep had marked for collection goes back to what it was if none of its packs were deleted yet;
 * otherwise it is collected to the end, then filled again from its root.
 */
export async function admitSharedRoot(env: Env, root: string, now = Date.now()): Promise<SharedRootRecord> {
  if (!HEX.test(root)) throw new Error('SHARED_ROOT_INVALID');
  const current = await readJson<SharedRootRecord>(env, ROOTS + root);
  const kind = releaseKitRoots().has(root) ? { kind: 'kit' as const } : releaseCatalogueRoots().has(root) ? { kind: 'catalogue' as const } : {};
  if (current !== null && current.state !== 'collecting') {
    if (kind.kind === undefined || current.kind === kind.kind) return current;
    const record: SharedRootRecord = { ...current, ...kind };
    await writeRoot(env, record, now);
    return record;
  }
  if (current !== null && current.deleting !== true) {
    const { collectingSince: _since, collectingFrom, deleting: _deleting, ...kept } = current;
    const record: SharedRootRecord = { ...kept, ...kind, state: collectingFrom ?? 'filling' };
    await writeRoot(env, record, now);
    return record;
  }
  if (current !== null) while (!(await collect(env, root, 1000, now, { force: true })).finished) { /* in pages */ }
  const record: SharedRootRecord = { root, state: 'filling', admittedDay: utcDay(now), lastServedDay: current?.lastServedDay ?? null, ...kind };
  await writeRoot(env, record, now);
  return record;
}

export interface SharedUploadResult {
  /** Nodes written to the store. */
  readonly stored: number;
  /** Nodes refused: not linked by a node the root holds, not hashing to their name, or not a CAS node. */
  readonly refused: readonly string[];
}

/** `put_shared_content` frames: hash (32 bytes), length (u32 BE), node bytes. */
export function encodeSharedFrames(nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[]): Uint8Array {
  const out = new Uint8Array(nodes.reduce((n, node) => n + 36 + node.bytes.byteLength, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const node of nodes) {
    for (let i = 0; i < 32; i++) out[at + i] = parseInt(node.hash.slice(2 * i, 2 * i + 2), 16);
    view.setUint32(at + 32, node.bytes.byteLength);
    out.set(node.bytes, at + 36);
    at += 36 + node.bytes.byteLength;
  }
  return out;
}

/**
 * Take nodes for admitted `root` (`put_shared_content`). A node is taken only if the root waits for
 * it (it is the root, or a node the root holds links it, one taken earlier in the same call
 * included) and only if its body (`encodeCasBody`) inflates to canonical bytes hashing to its name.
 * A node the root holds already is skipped by its hash, before it is inflated, and one another
 * complete image holds points into that image's pack. The nodes taken go to the store as their
 * bodies came, in one pack and one batch record, whatever their number. A call whose bodies
 * inflate to more than SHARED_CALL_PLAIN_BYTES is refused whole (SHARED_BATCH_TOO_LARGE).
 */
export async function putSharedNodes(
  env: Env,
  root: string,
  nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[],
  now = Date.now(),
  /** The call's body, when `nodes` are its frames (decodeSharedFrames): stored as the pack when it takes all of them in order. */
  { frames }: { frames?: Uint8Array } = {},
): Promise<SharedUploadResult> {
  if (nodes.length > SHARED_BATCH_NODES) throw new Error('SHARED_BATCH_TOO_LARGE');
  if (nodes.reduce((n, node) => n + sharedPlainLength(node.bytes), 0) > SHARED_CALL_PLAIN_BYTES) throw new Error('SHARED_BATCH_TOO_LARGE');
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  if (record === null) throw new Error('SHARED_ROOT_NOT_ADMITTED');
  const map = await rootMap(env, root, now, { fresh: record.state === 'filling' });
  const refused: string[] = [];
  let waiting: { hash: string; bytes: Uint8Array; links: readonly string[] }[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.hash) || map.entries.has(node.hash)) continue;
    seen.add(node.hash);
    const links = record.state !== 'filling' ? null : sharedBodyLinks(node.hash, node.bytes);
    if (links === null) refused.push(node.hash);
    else waiting.push({ hash: node.hash, bytes: node.bytes, links });
  }
  // What the root waits for: its root, and every link of a node it holds or takes now (O(N), preserving input order)
  const wanted = new Set([root]);
  for (const entry of map.entries.values()) for (const link of entry[4]) wanted.add(link);
  const waitingByHash = new Map<string, (typeof waiting)[number]>();
  for (const node of waiting) waitingByHash.set(node.hash, node);
  const accepted = new Set<string>();
  const queue: (typeof waiting)[number][] = [];
  for (const node of waiting) {
    if (!wanted.has(node.hash)) continue;
    accepted.add(node.hash);
    waitingByHash.delete(node.hash);
    queue.push(node);
  }
  for (let at = 0; at < queue.length; at++) {
    const node = queue[at]!;
    for (const link of node.links) {
      wanted.add(link);
      const child = waitingByHash.get(link);
      if (child !== undefined) {
        accepted.add(link);
        waitingByHash.delete(link);
        queue.push(child);
      }
    }
  }
  const taken: typeof waiting = [];
  for (const node of waiting) {
    if (accepted.has(node.hash)) taken.push(node);
    else refused.push(node.hash);
  }
  // A node another complete image holds is taken from there, not stored again
  const borrowed: Entry[] = [], fresh: typeof taken = [];
  if (taken.length > 0) {
    const donorEntries = await donorsOf(env, root, now)(taken.map(node => node.hash));
    for (const node of taken) {
      const entry = donorEntries.get(node.hash);
      if (entry === undefined) fresh.push(node);
      else borrowed.push(entry);
    }
  }
  if (fresh.length > 0) {
    const placed: [string, number, number, readonly string[]][] = [];
    let offset = 0;
    for (const node of fresh) {
      placed.push([node.hash, offset + 36, node.bytes.byteLength, node.links]);
      offset += 36 + node.bytes.byteLength;
    }
    // The pack first: a batch record never names bytes the store lacks. A call that takes all it
    // sent, in order (the fill's calls), stores its body as it came: no second copy of its bytes
    // (a Worker holds several calls in one isolate's 128 MB)
    const whole = frames !== undefined && fresh.length === nodes.length && fresh.every((node, i) => node.hash === nodes[i]!.hash) &&
      frames.byteLength === offset;
    const body = whole ? frames : encodeSharedFrames(fresh);
    // Named by its bytes: a node may arrive compressed or canonical, so the same node hashes in
    // another encoding are another pack, never an overwrite under offsets recorded for the first
    const pack = await sha256Hex(body);
    const entries: Entry[] = placed.map(([hash, at, length, links]) => [hash, pack, at, length, links]);
    await env.FILES.put(PACKS + pack, body);
    await writeBatch(env, map, root, pack, entries);
  }
  if (borrowed.length > 0) {
    await writeBatch(env, map, root, 'borrowed-' + await sha256Hex(borrowed.map(entry => entry[0]).sort().join('')), borrowed);
  }
  return { stored: fresh.length, refused: refused.sort() };
}

/**
 * List immutable indexes once per walk and resolve batches of hashes in O(1) per hash via the
 * isolate's reverse donor index. Read a root's live state only if its index contains a requested
 * hash, verifying newly matched donors in parallel. An index can outlive the transition to
 * collecting, so its presence alone never authorizes borrowing. SHARED_COLLECT_DELAY_MS covers a
 * sweep after the state check.
 */
function donorsOf(env: Env, root: string, now: number): (hashes: readonly string[]) => Promise<Map<string, Entry>> {
  const checked = new Map<string, boolean>();
  async function load() {
    const roots = (await listKeys(env, INDEX)).map(nameOf).filter(other => other !== root);
    const listed = new Set(roots);
    // Bound cold index reads and populate the isolate's reverse index once per complete root.
    for (let at = 0; at < roots.length; at += SHARED_ROOT_LOAD_PARALLEL) {
      const group = roots.slice(at, at + SHARED_ROOT_LOAD_PARALLEL);
      const maps = await Promise.all(group.map(other => rootMap(env, other, now)));
      if (donorHashIndex === null && group.length > 0) donorHashIndex = new Map();
      group.forEach((other, i) => indexCompleteDonor(other, maps[i]!));
    }
    return { listed, index: donorHashIndex };
  }
  let loaded: ReturnType<typeof load> | undefined;
  return async hashes => {
    const resolved = new Map<string, Entry>();
    if (hashes.length === 0) return resolved;
    loaded ??= load();
    const { listed, index } = await loaded;
    if (index === null || listed.size === 0) return resolved;

    const pending: { readonly hash: string; readonly candidates: readonly DonorCandidate[]; cursor: number }[] = [];
    for (const hash of new Set(hashes)) {
      const all = index.get(hash);
      if (all === undefined) continue;
      const candidates = all.filter(c => c.root !== root && listed.has(c.root));
      if (candidates.length > 0) pending.push({ hash, candidates, cursor: 0 });
    }

    while (pending.length > 0) {
      const toVerify = new Set<string>();
      let write = 0;
      for (let i = 0; i < pending.length; i++) {
        const item = pending[i]!;
        while (item.cursor < item.candidates.length) {
          const cand = item.candidates[item.cursor]!;
          const state = checked.get(cand.root);
          if (state === false) { item.cursor++; continue; }
          if (state === true) { resolved.set(item.hash, cand.entry); break; }
          toVerify.add(cand.root);
          pending[write++] = item;
          break;
        }
      }
      pending.length = write;
      if (toVerify.size === 0) break;
      const rootsToCheck = [...toVerify];
      for (let at = 0; at < rootsToCheck.length; at += SHARED_ROOT_LOAD_PARALLEL) {
        const group = rootsToCheck.slice(at, at + SHARED_ROOT_LOAD_PARALLEL);
        const records = await Promise.all(group.map(donorRoot => readJson<SharedRootRecord>(env, ROOTS + donorRoot)));
        group.forEach((donorRoot, i) => checked.set(donorRoot, records[i]?.state === 'complete'));
      }
    }
    return resolved;
  };
}

/** Record `entries` as a batch of `root` named `name`, unless empty. */
async function writeBatch(env: Env, map: RootMap, root: string, name: string, entries: readonly Entry[]): Promise<void> {
  if (entries.length === 0) return;
  const key = BATCHES + root + '/' + name;
  await env.FILES.put(key, JSON.stringify({ entries }));
  addBatch(map, key, entries);
}

export interface SharedAdvance {
  readonly state: SharedRootState;
  /** Nodes the root waits for and the store lacks: what an uploader sends next. */
  readonly missing: readonly string[];
}

/**
 * Walk `root`'s graph over the nodes it holds. A node it lacks that another complete image holds
 * is taken from that image (recorded pointing into its pack: never sent or stored again); the rest
 * are reported missing, at most `limit` of them. With nothing missing the root's index is written
 * and it is complete. The walk is in memory: its storage work is reading the root's batch records
 * and at most three writes.
 */
export async function advanceSharedRoot(env: Env, root: string, now = Date.now(), limit = SHARED_MISSING_NODES): Promise<SharedAdvance> {
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  if (record === null) throw new Error('SHARED_ROOT_NOT_ADMITTED');
  if (record.state !== 'filling') return { state: record.state, missing: [] };
  const map = await rootMap(env, root, now, { fresh: true });
  const resolveDonors = donorsOf(env, root, now);
  const reached: Entry[] = [], borrowed: Entry[] = [], missing: string[] = [];
  const seen = new Set([root]);
  const stack = [root];
  while (stack.length > 0) {
    const absent: string[] = [];
    while (stack.length > 0) {
      const hash = stack.pop()!;
      const entry = map.entries.get(hash);
      if (entry === undefined) { absent.push(hash); continue; }
      reached.push(entry);
      for (const link of entry[4]) if (!seen.has(link)) { seen.add(link); stack.push(link); }
    }
    if (absent.length === 0) break;
    const resolved = await resolveDonors(absent);
    for (const hash of absent) {
      const entry = resolved.get(hash);
      if (entry === undefined) { missing.push(hash); continue; }
      borrowed.push(entry);
      reached.push(entry);
      for (const link of entry[4]) if (!seen.has(link)) { seen.add(link); stack.push(link); }
    }
  }
  if (borrowed.length > 0) {
    await writeBatch(env, map, root, 'borrowed-' + await sha256Hex(borrowed.map(entry => entry[0]).sort().join('')), borrowed);
  }
  if (missing.length > 0) return { state: 'filling', missing: missing.slice(0, limit) };
  // Whole: the index is the graph reached from the root, each node hash-checked when it was taken
  await env.FILES.put(INDEX + root, JSON.stringify({ entries: reached }));
  const completed: RootMap = { entries: new Map(reached.map(entry => [entry[0], entry])), batches: map.batches, complete: true, at: now };
  mapCache.set(root, completed);
  indexCompleteDonor(root, completed);
  await writeRoot(env, { ...record, state: 'complete' }, now);
  return { state: 'complete', missing: [] };
}

// --- Pages that reference a root ------------------------------------------------------------------

/** A page's OS binding names `root`: the root stays hot while any page does. */
export async function referenceSharedRoot(env: Env, root: string, tid: string): Promise<void> {
  if (!HEX.test(root)) return;
  // Asked again by every cold isolate; a look costs a twelfth of a write
  const key = REFS + root + '/' + tid;
  if (await env.FILES.head(key) === null) await env.FILES.put(key, EMPTY);
}

/** The page no longer names `root` (deleted, or upgraded off it). */
export async function releaseSharedRoot(env: Env, root: string, tid: string): Promise<void> {
  if (HEX.test(root)) await env.FILES.delete(REFS + root + '/' + tid);
  const key = root + '/' + tid;
  referencedCache.delete(key);
  referenceInFlight.delete(key);
}

/**
 * A deleted page no longer refers to any root. Include retired kit versions and
 * clear only this page's reference keys. R2 batch deletes tolerate absent keys,
 * so no individual root lookups are needed, even after an interrupted deletion.
 */
export async function releasePageSharedRoots(env: Env, tid: string, now = Date.now()): Promise<void> {
  const keys = (await rootList(env, now, true)).map(root => root + '/' + tid);
  await deleteKeys(env, keys.map(key => REFS + key));
  for (const key of keys) {
    referencedCache.delete(key);
    referenceInFlight.delete(key);
  }
}

const OS_IMAGE_REF = /^cas:sha256-([0-9a-f]{64})$/u;

/** The image roots a page's bindings name (`config.osImage`, chronolog-os `createOs`). */
export function boundImageRoots(bindings: Iterable<{ readonly config?: unknown }>): string[] {
  const roots = new Set<string>();
  for (const binding of bindings) {
    const ref = (binding.config as { osImage?: unknown } | null | undefined)?.osImage;
    const hash = typeof ref === 'string' ? OS_IMAGE_REF.exec(ref)?.[1] : undefined;
    if (hash !== undefined) roots.add(hash);
  }
  return [...roots].sort();
}

/**
 * Bring a page's references to shared roots from `before` to `roots`: a root it names now keeps
 * its record hot (only a root this host holds), and one it no longer names is released.
 */
export async function notePageImages(env: Env, tid: string, before: readonly string[], roots: readonly string[]): Promise<void> {
  for (const root of roots) if (!before.includes(root) && (await sharedRoot(env, root)) !== null) await referenceSharedRoot(env, root, tid);
  for (const root of before) if (!roots.includes(root)) await releaseSharedRoot(env, root, tid);
}

// --- Retention ----------------------------------------------------------------------------------

export interface SharedSweepResult {
  readonly kept: readonly string[];
  readonly collected: readonly string[];
  /** Roots being collected that are not finished: the next sweep goes on. */
  readonly collecting: readonly string[];
  /** Packs deleted. */
  readonly deletedPacks: number;
}

/**
 * Collect retired, cold images. A root is kept if the current release lists it, a page references
 * it, or its last use (admission or a serve) is within `SHARED_GRACE_DAYS`. Otherwise it is marked
 * `collecting` first (its nodes stop being served); SHARED_COLLECT_DELAY_MS later its packs are
 * deleted, in pages, except a pack another root's nodes point into. The record goes last. A sweep
 * that stops midway resumes where it stopped, and one over a finished root does nothing.
 */
export async function sweepSharedRoots(env: Env, options: {
  readonly current?: ReadonlySet<string>;
  readonly now?: number;
  /** Most objects deleted in this call. */
  readonly budget?: number;
} = {}): Promise<SharedSweepResult> {
  const current = options.current ?? releaseSharedRoots();
  const now = options.now ?? Date.now(), today = utcDay(now);
  let budget = options.budget ?? 2000;
  const kept: string[] = [], collected: string[] = [], collecting: string[] = [];
  let deletedPacks = 0;
  for (const key of await listKeys(env, ROOTS)) {
    let record = await readJson<SharedRootRecord>(env, key);
    if (record === null) continue;
    if (current.has(record.root) || record.kind === 'catalogue') {
      // Never collect the current release's image, nor any release's catalogue. One a sweep had
      // marked (the release lists it again) is admitted again.
      if (record.state === 'collecting') record = await admitSharedRoot(env, record.root, now);
      kept.push(record.root);
      continue;
    }
    if (record.state !== 'collecting') {
      const referenced = (await env.FILES.list({ prefix: REFS + record.root + '/', limit: 1 })).objects.length > 0;
      const lastUse = record.lastServedDay !== null && record.lastServedDay > record.admittedDay ? record.lastServedDay : record.admittedDay;
      if (referenced || daysBetween(lastUse, today) < SHARED_GRACE_DAYS) { kept.push(record.root); continue; }
      record = { ...record, state: 'collecting', collectingSince: now, collectingFrom: record.state };
      await writeRoot(env, record, now);
    }
    if (budget <= 0) { collecting.push(record.root); continue; }
    const done = await collect(env, record.root, budget, now);
    deletedPacks += done.deleted;
    budget -= done.visited;
    (done.finished ? collected : collecting).push(record.root);
  }
  return { kept, collected, collecting, deletedPacks };
}

async function collect(env: Env, root: string, budget: number, now: number, { force = false } = {}): Promise<{ readonly finished: boolean; readonly deleted: number; readonly visited: number }> {
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  if (record === null) return { finished: true, deleted: 0, visited: 0 };
  if (!force && now - (record.collectingSince ?? 0) < SHARED_COLLECT_DELAY_MS) return { finished: false, deleted: 0, visited: 0 };
  if (record.deleting !== true) await writeRoot(env, { ...record, deleting: true }, now);
  // Its own packs (its upload batches are named by them), less those another root's nodes point into
  const batches = await listKeys(env, BATCHES + root + '/');
  const own = new Set(batches.map(nameOf).filter(name => HEX.test(name)));
  for (const other of await rootList(env, now, true)) {
    if (other === root) continue;
    const map = await rootMap(env, other, now, { fresh: true });
    for (const entry of map.entries.values()) own.delete(entry[1]);
  }
  const stored = (await listKeys(env, PACKS)).map(nameOf).filter(pack => own.has(pack));
  const deleting = stored.slice(0, budget);
  await deleteKeys(env, deleting.map(pack => PACKS + pack));
  if (deleting.length < stored.length) return { finished: false, deleted: deleting.length, visited: deleting.length };
  // The batch records go after the packs: a sweep stopped before this finds the packs again
  await deleteKeys(env, [...batches, INDEX + root, SNAPSHOT, ...await listKeys(env, REFS + root + '/')]);
  await env.FILES.delete(ROOTS + root);
  rootCache.set(root, { record: null, at: now });
  mapCache.delete(root);
  resetDonorHashIndex();
  snapshotCache = null;
  if (rootListCache !== null) rootListCache = { ...rootListCache, roots: rootListCache.roots.filter(r => r !== root) };
  return { finished: true, deleted: deleting.length, visited: deleting.length + batches.length };
}
