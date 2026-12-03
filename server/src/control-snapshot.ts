/**
 * Control snapshot bundles (`POST _tendril/peers/control-snapshot`): a member-sealed Chronolog v6
 * bundle of the public control partition (`scope: 'control'`, plaintext), so a never-opened
 * device adopts the control state instead of replaying every control op before it is admitted.
 *
 * The host stores the latest one in R2 (`t/<tid>/control-snapshots/<hash>`, metadata in the page
 * object) and serves it inside the 1-RTT bootstrap (`GET _tendril/application?bootstrap=1`)
 * beside every control op (the device folds only those newer than the bundle and verifies or
 * audits it with the covered ones). The host never vouches for it: a device decides trust from
 * the seal and its own verified control state under `$admission.snapshotTrust`. The host only
 * refuses what it can check cheaply against its own blind replay:
 * - the sealer is an admitted, unblocked reader;
 * - the bundle covers exactly the control ops the host holds and its roots equal the host's
 *   control replay of them;
 * - it covers at least `CONTROL_SNAPSHOT_MIN_OPS` ops and `CONTROL_SNAPSHOT_STEP` more than the
 *   stored one (bounds the upload rate to one per STEP control ops), within `MAX_BYTES`.
 * A page that never received one (old pages) bootstraps with every control op, as before.
 * Bootstrap includes the public execution descriptor, not its retained trie descendants;
 * normal sync-v3 casWant requests retrieve the paths a suffix or audit actually reads.
 */
import { collectControlReferencedCasHashes, decodeCasNode, parseCasRef, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import type { Principal } from './access';
import { CONTROL_CAS_LIMITS, freshAuthorityAccess, withAuthorityMutation } from './authority';
import { readComputedControlCas, readControlState, withControlCandidate } from './control-replay';
import { isBlocked, isReader, listControlCasRows, requirePrincipalRole, snapshotTrust, storedKernelOp, type ControlState } from './control-state';
import { scheduleHistoryArchive, verifiedSealClaim, type SealClaim } from './history-archive';
import { blob } from './bytes';
import { HttpError, json, readBody } from './http';
import { sha256Hex } from './ids';
import { immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

/** A page's control log must be at least this long before a bundle is worth storing. */
export const CONTROL_SNAPSHOT_MIN_OPS = 16;
/** A replacement must cover at least this many more control ops than the stored bundle. */
export const CONTROL_SNAPSHOT_STEP = 16;
const MAX_BYTES = 8 * 1024 * 1024;
const META_KEY = 'latest_control_snapshot';

export interface StoredControlSnapshotMeta {
  readonly hash: string;
  readonly sealer: string;
  readonly opCount: number;
  readonly stateRoot: string;
  readonly historyDigest: string;
  /** Own replay roots at the matched frontier; keep them while this bundle is served. */
  readonly executionState: Readonly<Record<string, string>>;
  readonly size: number;
  readonly uploadedAt: number;
  /** The sealer's verified `control` claim of the bundle's derivation, null for an unproven cache. */
  readonly claim?: SealClaim | null;
}

const objectKey = (t: Tendril, hash: string): string => `t/${t.tid}/control-snapshots/${hash}`;

/** Store a member's control bundle (POST only; devices receive it through the bootstrap). */
export async function handleControlSnapshot(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Snapshot storage is unavailable');
  const rawBuf = await readBody(req, MAX_BYTES);
  return withAuthorityMutation(t, () => storeControlSnapshot(t, rawBuf, principal));
}

async function storeControlSnapshot(t: Tendril, rawBuf: ArrayBuffer, principal: Principal): Promise<Response> {
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  requirePrincipalRole(t, state, principal, 'read');
  if (!state.genesis.privateLog) throw new HttpError(400, 'invalid_snapshot', 'Control snapshots are for private logs; a public log has one partition');
  if (snapshotTrust(state) === 'none') throw new HttpError(403, 'snapshots_disabled', 'This page trusts no snapshot (paranoid mode or snapshot trust none); every device replays its history.');
  const raw = new Uint8Array(rawBuf);
  const header = await readSnapshotBundleHeader(raw, state.logId).catch(() => null);
  if (!header || header.scope !== 'control') throw new HttpError(400, 'invalid_snapshot', 'Invalid control snapshot bundle');
  const claim = verifiedSealClaim(header);
  if (!isReader(state, header.sealer) || isBlocked(state, header.sealer)) throw new HttpError(403, 'forbidden', 'Snapshot sealer is not an admitted member');

  const prev = t.db.get<StoredControlSnapshotMeta | null>(META_KEY, null);
  // Archived ops (bytes in history segments) are held too: the row is the op's identity.
  const held = t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(row => row.op_id).sort();
  if (header.ops.count < CONTROL_SNAPSHOT_MIN_OPS) return json({ stored: false, reason: 'too_small', minOps: CONTROL_SNAPSHOT_MIN_OPS });
  if (prev && header.ops.count < prev.opCount + CONTROL_SNAPSHOT_STEP) return json({ stored: false, reason: 'stale', opCount: prev.opCount });
  // Exactly the host's control ops, with the host's own replay roots.
  if (header.ops.count !== held.length || header.ops.ids.some((id, i) => id !== held[i])) {
    return json({ stored: false, reason: 'coverage', opCount: prev?.opCount ?? 0, hostOps: held.length });
  }
  if (!rootsMatch(state, header)) throw new HttpError(400, 'invalid_snapshot', 'The control snapshot does not match the control log');

  // The root-only bundle need not upload execution metadata that this host has
  // already computed. Persist its exact public graph here so suffix reads still
  // work after the live root advances and this Durable Object is evicted.
  const existing = new Map(listControlCasRows(t).map(node => [node.hash, node.bytes]));
  const retained = new Map([...existing].filter(([hash]) => state.control.referencedCasHashes.has(hash)));
  let retainedBytes = [...retained.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const queue = state.control.executionState.public ? [parseCasRef(state.control.executionState.public)] : [];
  const queued = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    const hash = queue[index];
    const bytes = existing.get(hash) ?? await readComputedControlCas(t, hash);
    if (!bytes) throw new HttpError(409, 'control_snapshot_dependency_missing');
    if (!retained.has(hash)) { retained.set(hash, bytes); retainedBytes += bytes.byteLength; }
    if (bytes.byteLength > CONTROL_CAS_LIMITS.nodeBytes || retained.size > CONTROL_CAS_LIMITS.nodes || retainedBytes > CONTROL_CAS_LIMITS.totalBytes) {
      throw new HttpError(413, 'control_snapshot_cas_limit');
    }
    for (const link of decodeCasNode(bytes).links) {
      if (queued.has(link)) continue;
      if (queued.size >= CONTROL_CAS_LIMITS.nodes) throw new HttpError(413, 'control_snapshot_cas_limit');
      queued.add(link); queue.push(link);
    }
  }
  const addedCas = [...retained].filter(([hash]) => !existing.has(hash)).map(([hash, bytes]) => ({ hash, bytes }));
  const staleCas = [...existing.keys()].filter(hash => !retained.has(hash));
  const hash = await sha256Hex(rawBuf);
  const next: StoredControlSnapshotMeta = {
    hash, sealer: header.sealer, opCount: header.ops.count,
    stateRoot: header.stateRoot, historyDigest: header.historyDigest, size: raw.byteLength, uploadedAt: t.now(),
    executionState: state.control.executionState, claim,
  };
  await withControlCandidate(t, state.genesisBytes, { publicOps: [], publicCas: addedCas, checkpoints: [] }, () => false, async ({ commit }) => {
    await freshAuthorityAccess(t, principal);
    await t.env.FILES.put(objectKey(t, hash), rawBuf, { httpMetadata: { contentType: 'application/octet-stream' } });
    t.transaction(() => {
      // Unreferenced control CAS is not deleted here: the history archive moves it to cold `cas`
      // segments (a replay from genesis may need it again; `archiveControlCas`).
      for (const node of addedCas) t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
      t.db.set(META_KEY, next);
      commit({ droppedCas: staleCas });
    });
  });
  if (prev && prev.hash !== hash) t.ctx.waitUntil(t.env.FILES.delete(objectKey(t, prev.hash)).catch(() => {}));
  // The ops it covers leave the page object for history segments (history-archive.ts).
  scheduleHistoryArchive(t, state, { force: true });
  return json({ stored: true, hash, opCount: next.opCount, size: next.size }, 201);
}

/** The stored control bundle the host serves now, or null (none, trust `none`, or its sealer is no longer a reader). */
export function servedControlSnapshotMeta(t: Tendril, state: ControlState): StoredControlSnapshotMeta | null {
  const meta = t.db.get<StoredControlSnapshotMeta | null>(META_KEY, null);
  if (!meta || snapshotTrust(state) === 'none' || !isReader(state, meta.sealer)) return null;
  return meta;
}

const coveredIdsByBundle = new WeakMap<Tendril, { hash: string; ids: ReadonlySet<string> }>();
/**
 * The control op ids the served control bundle covers (read from its sealed header, once per
 * bundle and isolate), or null. The history archive moves exactly these ops' bytes out of the
 * page object: a device that trusts the bundle needs none of them.
 */
export async function controlSnapshotCoveredIds(t: Tendril, state: ControlState): Promise<ReadonlySet<string> | null> {
  const meta = servedControlSnapshotMeta(t, state);
  if (!meta || !t.env.FILES) return null;
  const cached = coveredIdsByBundle.get(t);
  if (cached?.hash === meta.hash) return cached.ids;
  const object = await immutableObject(t.env, objectKey(t, meta.hash), { sha256: meta.hash, expectedBytes: meta.size, context: t.ctx });
  if (!object) return null;
  const header = await readSnapshotBundleHeader(new Uint8Array(await object.arrayBuffer()), state.logId).catch(() => null);
  if (!header || header.scope !== 'control') return null;
  const ids = new Set(header.ops.ids);
  coveredIdsByBundle.set(t, { hash: meta.hash, ids });
  return ids;
}

/**
 * A root-only bundle still needs its original execution graph when folding a
 * newer operation. The current root alone no longer reaches every old trie node.
 * Retain the served frontier's public graph under the ordinary control CAS quota.
 */
export async function controlSnapshotReferencedCas(
  t: Tendril, state: ControlState, casNodes: ReadonlyMap<string, Uint8Array>,
): Promise<ReadonlySet<string>> {
  const meta = t.db.get<StoredControlSnapshotMeta | null>(META_KEY, null);
  if (!meta || !isReader(state, meta.sealer)) return new Set();
  return collectControlReferencedCasHashes({ executionState: meta.executionState, casNodes });
}

function rootsMatch(state: ControlState, header: { readonly stateRoot: string; readonly historyDigest: string; readonly partitions: Readonly<Record<string, { readonly stateRoot: string | null; readonly historyDigest: string | null }>> }): boolean {
  const own = state.control.publicPartition;
  return header.stateRoot === state.control.stateRoot && header.historyDigest === state.control.historyDigest &&
    header.partitions.public?.stateRoot === own.stateRoot && header.partitions.public?.historyDigest === own.historyDigest;
}

/**
 * The stored control bundle for the bootstrap, or null: none stored, its sealer is no longer a
 * reader, or its object is gone (the metadata is then dropped).
 */
export async function bootstrapControlSnapshot(t: Tendril, state: ControlState): Promise<{
  readonly record: { readonly record: string };
  readonly opCount: number;
  readonly executionState: Readonly<Record<string, string>>;
} | null> {
  const meta = t.db.get<StoredControlSnapshotMeta | null>(META_KEY, null);
  if (!meta || !t.env.FILES || snapshotTrust(state) === 'none') return null;
  // A sealer removed since is no longer served (devices would judge its bundle on its own anyway).
  if (!isReader(state, meta.sealer)) return null;
  const cached = await immutableObject(t.env, objectKey(t, meta.hash), { sha256: meta.hash, expectedBytes: meta.size, context: t.ctx }).catch(() => null);
  if (!cached) {
    t.db.del(META_KEY);
    return null;
  }
  const bytes = new Uint8Array(await cached.arrayBuffer());
  return { record: authorityRecord(bytes), opCount: meta.opCount, executionState: meta.executionState };
}

/**
 * A cold device needs reducer/data dependencies and the execution descriptors,
 * not every retained execution trie. Descendants stay pinned in control_cas and
 * are served by ordinary casWant requests as replay or a suffix reads each path.
 */
export async function bootstrapControlCas(
  t: Tendril, state: ControlState,
  ops: readonly { readonly op_id: string; readonly raw: Uint8Array }[],
  snapshotExecutionState: Readonly<Record<string, string>> = {},
): Promise<Array<{ hash: string; bytes: Uint8Array }>> {
  const rows = listControlCasRows(t);
  const { executionState: genesisExecutionState, ...dataGenesis } = state.genesis;
  const required = await collectControlReferencedCasHashes({
    genesis: dataGenesis,
    topics: state.control.topics,
    executionState: {},
    publicOps: ops.map(row => storedKernelOp(row).core),
    roots: state.control.verifiedFactEvidence.filter(e => e.kind === 'observation').map(e => (e.payload as {certificate:string}).certificate),
    casNodes: new Map(rows.map(node => [node.hash, node.bytes])),
  });
  for (const root of [genesisExecutionState?.public, snapshotExecutionState.public]) {
    if (root !== undefined) required.add(parseCasRef(root));
  }
  return rows.filter(node => required.has(node.hash));
}
