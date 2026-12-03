/**
 * Retained CAS: opaque nodes the page's public `$publications.retained` names, kept in R2.
 *
 * A key group's private release is group content (`content.put(..., { visibility: 'private',
 * group })`): an `chronolog-enc-blob/v1` manifest whose links are the ciphertext chunks, both
 * ordinary public-partition CAS nodes. The release itself lives in the encrypted
 * `chronolog.publications.<group>`, which this host cannot read, so its publisher names the
 * manifests to keep with a public `$publications` `{ action: 'retain', key, roots }` (bounded by
 * the reducer: 32 keys, 1024 roots per set, the newest 3 sets per key). This host stores a node
 * only while it is in the closure of those roots (a root, or a link of a node it already keeps),
 * serves it through the CAS mirror (`/_tendril/cas`) to the page's readers, and drops what the
 * retained sets no longer reach. It never learns paths, branch names or plaintext; it sees how
 * many opaque objects a release has and their sizes.
 *
 * Bytes count against the page's storage quota (`pageStorageBytes`) and the global byte budget.
 */
import { decodeCasNode } from '@chronolog/peer-session/kernel';
import { RESOURCE_LIMITS } from '../../contract/limits.mjs';
import { cachedAccountEntitlements } from './billing/entitlements';
import { publications, type ControlState } from './control-state';
import { immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

const HEX32 = /^[0-9a-f]{64}$/u;
const META_PREFIX = 'rcas:';
const ROOTS_DIGEST_KEY = 'rcas_roots';
// Rebuild the aggregate once from node metadata after upgrading from the old counter.
const TOTAL_BYTES_KEY = 'rcas_total_bytes_v2';
const mutations = new WeakMap<Tendril, Promise<unknown>>();

/** Keep quota checks, R2 writes, and collection from racing across requests. */
function mutateRetainedCas<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  const pending = (mutations.get(t) ?? Promise.resolve()).catch(() => {}).then(work);
  mutations.set(t, pending);
  return pending.finally(() => {
    if (mutations.get(t) === pending) mutations.delete(t);
  });
}

interface RetainedMeta {
  readonly size: number;
  readonly links: readonly string[];
}

export function retainedCasKey(t: Tendril, hash: string): string {
  return `t/${t.tid}/rcas/${hash}`;
}

/** Every root of every retained set of `$publications.retained`. */
export function retainedRoots(state: ControlState | null): Set<string> {
  const out = new Set<string>();
  const retained = (state ? (publications(state) as { retained?: unknown }).retained : null) as Record<string, { sets?: unknown }> | null | undefined;
  if (!retained || typeof retained !== 'object') return out;
  for (const entry of Object.values(retained)) {
    if (!entry || !Array.isArray(entry.sets)) continue;
    for (const set of entry.sets) if (Array.isArray(set)) for (const root of set) if (typeof root === 'string' && HEX32.test(root)) out.add(root);
  }
  return out;
}

function meta(t: Tendril, hash: string): RetainedMeta | null {
  return t.db.get<RetainedMeta | null>(`${META_PREFIX}${hash}`, null);
}

function storedHashes(t: Tendril): string[] {
  return t.db.all<{ k: string }>("SELECT k FROM meta WHERE k >= 'rcas:' AND k < 'rcas;'")
    .map(row => row.k.slice(META_PREFIX.length)).filter(hash => HEX32.test(hash));
}

/** The closure of the retained roots over the nodes this host keeps. */
function retainedClosure(t: Tendril, roots: ReadonlySet<string>): Set<string> {
  const reached = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (reached.has(hash)) continue;
    reached.add(hash);
    for (const link of meta(t, hash)?.links ?? []) if (!reached.has(link)) stack.push(link);
  }
  return reached;
}

/** Whether this host keeps `hash` as a retained node. */
export function hasRetainedNode(t: Tendril, hash: string): boolean {
  return meta(t, hash) !== null;
}

/** The encoded node, or null. */
export async function getRetainedNode(t: Tendril, hash: string): Promise<Uint8Array | null> {
  if (!t.env.FILES || meta(t, hash) === null) return null;
  const resp = await immutableObject(t.env, retainedCasKey(t, hash), { context: t.ctx });
  return resp ? new Uint8Array(await resp.arrayBuffer()) : null;
}

async function pageStorageLimit(t: Tendril): Promise<number> {
  const owner = t.db.get<string | null>('owner_account', null);
  return (owner ? (await cachedAccountEntitlements(t.env, owner).catch(() => null))?.quotas.pageStorageBytes : undefined) ?? RESOURCE_LIMITS.page_bytes;
}

function retainedBytes(t: Tendril): number {
  const cached = t.db.get<number | null>(TOTAL_BYTES_KEY, null);
  if (typeof cached === 'number' && Number.isFinite(cached) && cached >= 0) return cached;
  const total = storedHashes(t).reduce((sum, h) => sum + (meta(t, h)?.size ?? 0), 0);
  t.db.set(TOTAL_BYTES_KEY, total);
  return total;
}

async function keep(t: Tendril, hash: string, encodedNode: Uint8Array, links: readonly string[]): Promise<void> {
  const currentTotal = retainedBytes(t);
  if (currentTotal + encodedNode.byteLength > await pageStorageLimit(t)) {
    throw Object.assign(new Error('RETAINED_CAS_QUOTA_EXCEEDED'), { status: 413 });
  }
  await t.reserveGlobalBytes(encodedNode.byteLength);
  try {
    await t.env.FILES!.put(retainedCasKey(t, hash), encodedNode, { httpMetadata: { contentType: 'application/octet-stream' } });
  } catch (error) {
    await t.releaseGlobalBytes(encodedNode.byteLength).catch(() => {});
    throw error;
  }
  t.transaction(() => {
    t.db.set(`${META_PREFIX}${hash}`, { size: encodedNode.byteLength, links: [...links] } satisfies RetainedMeta);
    t.db.set(TOTAL_BYTES_KEY, currentTotal + encodedNode.byteLength);
  });
}

/**
 * Store `encodedNode` (already verified against `hash` by the mirror handler) when the retained
 * sets reach it: it is a retained root, or a link of a retained node already kept (upload a root
 * before its links). Returns false for any other node (the caller falls back to its own store).
 */
export async function putRetainedNode(t: Tendril, state: ControlState | null, hash: string, encodedNode: Uint8Array): Promise<boolean> {
  if (!t.env.FILES || !HEX32.test(hash)) return false;
  const roots = retainedRoots(state);
  return mutateRetainedCas(t, async () => {
    if (meta(t, hash) !== null) return true;
    if (roots.size === 0 || (!roots.has(hash) && !retainedClosure(t, roots).has(hash))) return false;
    let links: readonly string[];
    try { links = decodeCasNode(encodedNode).links; } catch { return false; }
    await keep(t, hash, encodedNode, links);
    return true;
  });
}

/**
 * Move a retained root's closure that arrived before its `retain` (it landed in the control CAS,
 * which would archive it as unreferenced) into the retained store.
 */
async function promoteFromControl(t: Tendril, roots: ReadonlySet<string>): Promise<void> {
  const stack = [...roots].filter(hash => meta(t, hash) === null);
  const seen = new Set<string>();
  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (seen.has(hash)) continue;
    seen.add(hash);
    let links: readonly string[] | undefined = meta(t, hash)?.links;
    if (links === undefined) {
      const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash);
      if (!row) continue;
      const bytes = row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes);
      try { links = decodeCasNode(bytes).links; } catch { continue; }
      await keep(t, hash, bytes, links);
    }
    for (const link of links) if (!seen.has(link)) stack.push(link);
  }
}

/**
 * After the control state changed: keep what the retained sets newly reach (from the control CAS)
 * and drop every kept node they no longer reach. Cheap when nothing changed.
 */
export function collectRetainedCas(t: Tendril, state: ControlState): Promise<number> {
  return mutateRetainedCas(t, () => collect(t, state));
}

async function collect(t: Tendril, state: ControlState): Promise<number> {
  const roots = retainedRoots(state);
  const digest = [...roots].sort().join(',');
  const complete = [...roots].every(root => meta(t, root) !== null);
  if (complete && t.db.get<string | null>(ROOTS_DIGEST_KEY, null) === digest) return 0;
  if (t.env.FILES) await promoteFromControl(t, roots).catch(error => { console.error('Retained CAS promotion failed', error); });
  const reachable = retainedClosure(t, roots);
  let total = retainedBytes(t);
  let dropped = 0;
  for (const hash of storedHashes(t)) {
    if (reachable.has(hash)) continue;
    const size = meta(t, hash)?.size ?? 0;
    if (t.env.FILES) await t.env.FILES.delete(retainedCasKey(t, hash));
    total -= size;
    t.transaction(() => {
      t.db.del(`${META_PREFIX}${hash}`);
      t.db.set(TOTAL_BYTES_KEY, total);
    });
    await t.releaseGlobalBytes(size).catch(() => {});
    dropped++;
  }
  t.db.set(ROOTS_DIGEST_KEY, digest);
  return dropped;
}
