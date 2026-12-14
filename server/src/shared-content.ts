// One copy of an OS image per host, shared by every page (docs/design/SHARED_OS_IMAGE.md).
//
// `shared/cas/v1/<hash>` in `FILES` holds public CAS nodes in the page logs' own encoding. A node
// enters only as part of the graph of an admitted image root, one the release manifest lists
// (`runtime-release.json` `osImages`). Pages never write here, so it is no way around their
// quotas, and a page's sweeper never sees it (it is outside `t/<tid>/`). Nothing here is trusted:
// a reader checks every node against its hash.
//
// Records, all under `shared/`:
// - `roots/v1/<root>`: the root's state (`filling`, `complete`, `collecting`), the day it was
//   admitted and the day a node of it was last served.
// - `pending/v1/<root>/<hash>`: a node the root's graph needs that is not confirmed yet. A node
//   is taken for a root only while it is pending there, so only nodes reachable from an admitted
//   root get in. A pending node the store already holds (shared with another image) is confirmed
//   without being sent again.
// - `members/v1/<root>/<hash>`: the root's confirmed nodes, what collection walks. A member's
//   node is stored and each of its links is a member or pending, so a root with nothing pending
//   is whole.
// - `node-roots/v1/<hash>`: the roots a node belongs to: what a read and a collection look up.
// - `refs/v1/<root>/<tid>`: a page whose OS binding names the root.
import { casNodeLinks } from './bytes';
import type { Env } from './env';
import runtimeRelease from './runtime-release.json';

const HEX = /^[0-9a-f]{64}$/u;
export const SHARED_CAS_PREFIX = 'shared/cas/v1/';
const ROOTS = 'shared/roots/v1/';
const PENDING = 'shared/pending/v1/';
const MEMBERS = 'shared/members/v1/';
const NODE_ROOTS = 'shared/node-roots/v1/';
const REFS = 'shared/refs/v1/';

/** A cold root no release lists is collected this many days after its last use. */
export const SHARED_GRACE_DAYS = 90;
/** Most nodes one upload takes, and most pending nodes one advance confirms. */
export const SHARED_BATCH_NODES = 64;
/** A CAS node is at most a 64 KiB chunk plus its links; anything larger is not one. */
const MAX_NODE_BYTES = 1024 * 1024;

export type SharedRootState = 'filling' | 'complete' | 'collecting';
export interface SharedRootRecord {
  readonly root: string;
  readonly state: SharedRootState;
  /** UTC day (`YYYY-MM-DD`) the root was admitted on this host. */
  readonly admittedDay: string;
  /** UTC day a node of the root was last served (written at most once a day). */
  readonly lastServedDay: string | null;
}

/** The image roots this release admits: their graphs may be uploaded, and they are never collected. */
export function releaseImageRoots(): ReadonlySet<string> {
  const listed = (runtimeRelease as { osImages?: unknown }).osImages;
  return new Set(Array.isArray(listed) ? listed.filter((r): r is string => typeof r === 'string' && HEX.test(r)) : []);
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const EMPTY = new Uint8Array(0);
const nameOf = (key: string) => key.slice(key.lastIndexOf('/') + 1);

// Per-isolate caches: a warm read looks nothing up, and the reads of a day write one
// last-served day per root.
const ROOT_TTL_MS = 30_000;
const rootCache = new Map<string, { readonly record: SharedRootRecord | null; readonly at: number }>();
const nodeRootsCache = new Map<string, readonly string[]>();
const servedCache = new Map<string, string>();

/** Tests: forget what this isolate cached. */
export function clearSharedContentCaches(): void {
  rootCache.clear(); nodeRootsCache.clear(); servedCache.clear();
}

async function readJson<T>(env: Env, key: string): Promise<T | null> {
  const object = await env.FILES.get(key);
  return object === null ? null : await object.json<T>();
}

export async function sharedRoot(env: Env, root: string, now = Date.now()): Promise<SharedRootRecord | null> {
  const hit = rootCache.get(root);
  if (hit !== undefined && now >= hit.at && now - hit.at < ROOT_TTL_MS) return hit.record;
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  rootCache.set(root, { record, at: now });
  return record;
}

async function writeRoot(env: Env, record: SharedRootRecord, now: number): Promise<void> {
  await env.FILES.put(ROOTS + record.root, JSON.stringify(record));
  rootCache.set(record.root, { record, at: now });
}

async function nodeRoots(env: Env, hash: string): Promise<readonly string[]> {
  const hit = nodeRootsCache.get(hash);
  if (hit !== undefined) return hit;
  const roots = (await readJson<string[]>(env, NODE_ROOTS + hash)) ?? [];
  if (nodeRootsCache.size > 65_536) nodeRootsCache.clear();
  nodeRootsCache.set(hash, roots);
  return roots;
}

/** Add `root` to the roots of `hash`: a conditional write, so concurrent fills of two images race safely. */
async function addNodeRoot(env: Env, hash: string, root: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const object = await env.FILES.get(NODE_ROOTS + hash);
    const roots: string[] = object === null ? [] : await object.json<string[]>();
    if (roots.includes(root)) { nodeRootsCache.set(hash, roots); return; }
    const next = [...roots, root].sort();
    const won = await env.FILES.put(NODE_ROOTS + hash, JSON.stringify(next),
      { onlyIf: object === null ? { etagDoesNotMatch: '*' } : { etagMatches: object.etag } });
    if (won !== null) { nodeRootsCache.set(hash, next); return; }
  }
  throw new Error('SHARED_CONTENT_BUSY');
}

const exists = async (env: Env, key: string) => (await env.FILES.head(key)) !== null;

/** The roots of `hash` that serve it: any not being collected. */
async function liveRoots(env: Env, hash: string, now: number): Promise<SharedRootRecord[]> {
  const out: SharedRootRecord[] = [];
  for (const root of await nodeRoots(env, hash)) {
    const record = await sharedRoot(env, root, now);
    if (record !== null && record.state !== 'collecting') out.push(record);
  }
  return out;
}

/** Whether the host holds the whole graph under `hash`: from the admission index, never a walk. */
export async function holdsWhole(env: Env, hash: string, now = Date.now()): Promise<boolean> {
  if (!HEX.test(hash)) return false;
  return (await liveRoots(env, hash, now)).some(record => record.state === 'complete');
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

/**
 * Whether `hash` may be served from the shared store: it belongs to a root not being collected
 * (otherwise a reader takes it from a peer). Records the serve on its roots.
 */
export async function serveSharedNode(env: Env, hash: string, now = Date.now()): Promise<boolean> {
  if (!HEX.test(hash)) return false;
  const live = await liveRoots(env, hash, now);
  for (const record of live) await noteServed(env, record, now);
  return live.length > 0;
}

/** A shared node's stored bytes, or null when the host does not serve it. */
export async function readSharedNode(env: Env, hash: string, now = Date.now()): Promise<Uint8Array | null> {
  if (!(await serveSharedNode(env, hash, now))) return null;
  const object = await env.FILES.get(SHARED_CAS_PREFIX + hash);
  return object === null ? null : new Uint8Array(await object.arrayBuffer());
}

/**
 * The shared store as a page log's service reads it (Chronolog `LogServiceOptions.sharedContent`):
 * read-only public CAS keys (`cas/pub/<hash>`) and the whole-graph answer.
 */
export function sharedContentSource(env: Env, now: () => number = Date.now) {
  const readOnly = () => Promise.reject(new Error('SHARED_CONTENT_READ_ONLY'));
  return {
    store: {
      get: async (key: string) => key.startsWith('cas/pub/') ? readSharedNode(env, key.slice('cas/pub/'.length), now()) : null,
      put: readOnly,
      delete: readOnly,
    },
    holdsWhole: (hash: string) => holdsWhole(env, hash, now()),
  };
}

// --- Admission and upload ---------------------------------------------------------------------

/**
 * Admit `root` (the release lists it): its graph may be uploaded from now on. Idempotent. A root a
 * sweep had started to collect is first collected to the end, since its members no longer
 * describe what is stored, then filled again from its root.
 */
export async function admitSharedRoot(env: Env, root: string, now = Date.now()): Promise<SharedRootRecord> {
  if (!HEX.test(root)) throw new Error('SHARED_ROOT_INVALID');
  const current = await readJson<SharedRootRecord>(env, ROOTS + root);
  if (current !== null && current.state !== 'collecting') return current;
  if (current !== null) while (!(await collect(env, root, 1000, now)).finished) { /* in pages */ }
  await env.FILES.put(PENDING + root + '/' + root, EMPTY);
  const record: SharedRootRecord = { root, state: 'filling', admittedDay: utcDay(now), lastServedDay: current?.lastServedDay ?? null };
  await writeRoot(env, record, now);
  return record;
}

/** Confirm stored `hash` as a node of `root`: index it, and ask for each of its links. */
async function confirm(env: Env, root: string, hash: string, links: readonly string[]): Promise<void> {
  await addNodeRoot(env, hash, root);
  // A link already a member is dropped from pending by the next advance
  for (const link of links) await env.FILES.put(PENDING + root + '/' + link, EMPTY);
  await env.FILES.put(MEMBERS + root + '/' + hash, EMPTY);
  await env.FILES.delete(PENDING + root + '/' + hash);
}

export interface SharedUploadResult {
  /** Nodes written to the store. */
  readonly stored: number;
  /** Nodes refused: not pending for the root, not hashing to their name, or not a CAS node. */
  readonly refused: readonly string[];
}

/**
 * Take nodes for admitted `root` (`put_shared_content`). A node is taken only while the root waits
 * for it (it is the root, or a confirmed node links it) and only if its bytes hash to its name. A
 * node the store holds already is confirmed without writing it again.
 */
export async function putSharedNodes(
  env: Env,
  root: string,
  nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[],
): Promise<SharedUploadResult> {
  if (nodes.length > SHARED_BATCH_NODES) throw new Error('SHARED_BATCH_TOO_LARGE');
  let stored = 0;
  const refused: string[] = [];
  for (const node of nodes) {
    const links = node.bytes.byteLength > MAX_NODE_BYTES ? null : casNodeLinks(node.hash, node.bytes);
    if (links === null || !(await exists(env, PENDING + root + '/' + node.hash))) { refused.push(node.hash); continue; }
    if (!(await exists(env, SHARED_CAS_PREFIX + node.hash))) {
      await env.FILES.put(SHARED_CAS_PREFIX + node.hash, node.bytes);
      stored++;
    }
    await confirm(env, root, node.hash, links);
  }
  return { stored, refused };
}

export interface SharedAdvance {
  readonly state: SharedRootState;
  /** Nodes the root waits for and the store lacks: what an uploader sends next. */
  readonly missing: readonly string[];
}

/**
 * Move `root` toward complete: drop pending nodes that are members already, confirm the ones the
 * store holds (shared with another image), and report the ones it lacks. Complete once nothing is
 * pending. Bounded per call: an uploader alternates this with `putSharedNodes`.
 */
export async function advanceSharedRoot(env: Env, root: string, now = Date.now(), budget = SHARED_BATCH_NODES): Promise<SharedAdvance> {
  const record = await readJson<SharedRootRecord>(env, ROOTS + root);
  if (record === null) throw new Error('SHARED_ROOT_NOT_ADMITTED');
  if (record.state !== 'filling') return { state: record.state, missing: [] };
  const missing = new Set<string>();
  let work = 0, cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ prefix: PENDING + root + '/', limit: budget, cursor });
    for (const object of listed.objects) {
      const hash = nameOf(object.key);
      if (await exists(env, MEMBERS + root + '/' + hash)) { await env.FILES.delete(object.key); continue; }
      const held = await env.FILES.get(SHARED_CAS_PREFIX + hash);
      if (held === null) { missing.add(hash); continue; }
      // Only checked nodes are ever stored; one that no longer decodes is asked for again
      const links = casNodeLinks(hash, new Uint8Array(await held.arrayBuffer()));
      if (links === null) { missing.add(hash); continue; }
      await confirm(env, root, hash, links);
      if (++work >= budget) break;
    }
    cursor = listed.truncated && work < budget && missing.size < budget ? listed.cursor : undefined;
  } while (cursor !== undefined);
  if ((await env.FILES.list({ prefix: PENDING + root + '/', limit: 1 })).objects.length > 0) return { state: 'filling', missing: [...missing] };
  await writeRoot(env, { ...record, state: 'complete' }, now);
  return { state: 'complete', missing: [] };
}

// --- Pages that reference a root ------------------------------------------------------------------

/** A page's OS binding names `root`: the root stays hot while any page does. */
export async function referenceSharedRoot(env: Env, root: string, tid: string): Promise<void> {
  if (HEX.test(root)) await env.FILES.put(REFS + root + '/' + tid, EMPTY);
}

/** The page no longer names `root` (deleted, or upgraded off it). */
export async function releaseSharedRoot(env: Env, root: string, tid: string): Promise<void> {
  if (HEX.test(root)) await env.FILES.delete(REFS + root + '/' + tid);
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
  /** Roots being collected whose sweep ran out of budget: the next sweep goes on. */
  readonly collecting: readonly string[];
  readonly deletedNodes: number;
}

/**
 * Collect retired, cold images. A root is kept if the current release lists it, a page references
 * it, or its last use (admission or a serve) is within `SHARED_GRACE_DAYS`. Otherwise it is marked
 * `collecting` first (its nodes stop being served), then its nodes are deleted in pages; a node
 * another root holds is kept for that root. The record goes last. A sweep that stops midway resumes
 * where it stopped, and one over a finished root does nothing.
 */
export async function sweepSharedRoots(env: Env, options: {
  readonly current?: ReadonlySet<string>;
  readonly now?: number;
  /** Most member visits in this call. */
  readonly budget?: number;
} = {}): Promise<SharedSweepResult> {
  const current = options.current ?? releaseImageRoots();
  const now = options.now ?? Date.now(), today = utcDay(now);
  let budget = options.budget ?? 2000;
  const kept: string[] = [], collected: string[] = [], collecting: string[] = [];
  let deletedNodes = 0, cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: ROOTS, cursor });
    for (const object of page.objects) {
      let record = await readJson<SharedRootRecord>(env, object.key);
      if (record === null) continue;
      if (current.has(record.root)) {
        // Never collect the current release's image. One a sweep had begun on (the release
        // listed it again) is filled again.
        if (record.state === 'collecting') record = await admitSharedRoot(env, record.root, now);
        kept.push(record.root);
        continue;
      }
      if (record.state !== 'collecting') {
        const referenced = (await env.FILES.list({ prefix: REFS + record.root + '/', limit: 1 })).objects.length > 0;
        const lastUse = record.lastServedDay !== null && record.lastServedDay > record.admittedDay ? record.lastServedDay : record.admittedDay;
        if (referenced || daysBetween(lastUse, today) < SHARED_GRACE_DAYS) { kept.push(record.root); continue; }
        record = { ...record, state: 'collecting' };
        await writeRoot(env, record, now);
      }
      if (budget <= 0) { collecting.push(record.root); continue; }
      const done = await collect(env, record.root, budget, now);
      deletedNodes += done.deleted;
      budget -= done.visited;
      (done.finished ? collected : collecting).push(record.root);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return { kept, collected, collecting, deletedNodes };
}

async function collect(env: Env, root: string, budget: number, now: number): Promise<{ readonly finished: boolean; readonly deleted: number; readonly visited: number }> {
  let deleted = 0, visited = 0;
  while (visited < budget) {
    const page = await env.FILES.list({ prefix: MEMBERS + root + '/', limit: Math.min(1000, budget - visited) });
    if (page.objects.length === 0) break;
    for (const object of page.objects) {
      const hash = nameOf(object.key);
      const keep: string[] = [];
      for (const other of (await readJson<string[]>(env, NODE_ROOTS + hash)) ?? []) {
        if (other !== root && (await readJson<SharedRootRecord>(env, ROOTS + other)) !== null) keep.push(other);
      }
      if (keep.length > 0) {
        await env.FILES.put(NODE_ROOTS + hash, JSON.stringify(keep));
        nodeRootsCache.set(hash, keep);
      } else {
        await env.FILES.delete([SHARED_CAS_PREFIX + hash, NODE_ROOTS + hash]);
        nodeRootsCache.delete(hash);
        deleted++;
      }
      // The member goes last: a sweep stopped before it visits this node again
      await env.FILES.delete(object.key);
      visited++;
    }
  }
  if ((await env.FILES.list({ prefix: MEMBERS + root + '/', limit: 1 })).objects.length > 0) return { finished: false, deleted, visited };
  for (const prefix of [PENDING + root + '/', REFS + root + '/']) {
    let cursor: string | undefined;
    do {
      const page = await env.FILES.list({ prefix, cursor });
      if (page.objects.length > 0) await env.FILES.delete(page.objects.map(o => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  }
  await env.FILES.delete(ROOTS + root);
  rootCache.set(root, { record: null, at: now });
  return { finished: true, deleted, visited };
}
