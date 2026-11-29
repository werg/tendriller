/**
 * Control snapshot bundles (`POST _tendril/peers/control-snapshot`): a member-sealed Chronolog v4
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
 */
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import type { Principal } from './access';
import { readControlState } from './control-replay';
import { isBlocked, isReader, listControlOpRows, requirePrincipalRole, snapshotTrust, type ControlState } from './control-state';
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

interface StoredControlSnapshotMeta {
  readonly hash: string;
  readonly sealer: string;
  readonly opCount: number;
  readonly stateRoot: string;
  readonly historyDigest: string;
  readonly size: number;
  readonly uploadedAt: number;
}

const objectKey = (t: Tendril, hash: string): string => `t/${t.tid}/control-snapshots/${hash}`;

/** Store a member's control bundle (POST only; devices receive it through the bootstrap). */
export async function handleControlSnapshot(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Snapshot storage is unavailable');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  requirePrincipalRole(t, state, principal, 'read');
  if (!state.genesis.privateLog) throw new HttpError(400, 'invalid_snapshot', 'Control snapshots are for private logs; a public log has one partition');
  if (snapshotTrust(state) === 'none') throw new HttpError(403, 'snapshots_disabled', 'This page trusts no snapshot (paranoid mode or snapshot trust none); every device replays its history.');
  const rawBuf = await readBody(req, MAX_BYTES);
  const raw = new Uint8Array(rawBuf);
  const header = await readSnapshotBundleHeader(raw, state.logId).catch(() => null);
  if (!header || header.scope !== 'control') throw new HttpError(400, 'invalid_snapshot', 'Invalid control snapshot bundle');
  if (!isReader(state, header.sealer) || isBlocked(state, header.sealer)) throw new HttpError(403, 'forbidden', 'Snapshot sealer is not an admitted member');

  const prev = t.db.get<StoredControlSnapshotMeta | null>(META_KEY, null);
  const held = listControlOpRows(t).map(row => row.op_id).sort();
  if (header.ops.count < CONTROL_SNAPSHOT_MIN_OPS) return json({ stored: false, reason: 'too_small', minOps: CONTROL_SNAPSHOT_MIN_OPS });
  if (prev && header.ops.count < prev.opCount + CONTROL_SNAPSHOT_STEP) return json({ stored: false, reason: 'stale', opCount: prev.opCount });
  // Exactly the host's control ops, with the host's own replay roots.
  if (header.ops.count !== held.length || header.ops.ids.some((id, i) => id !== held[i])) {
    return json({ stored: false, reason: 'coverage', opCount: prev?.opCount ?? 0, hostOps: held.length });
  }
  if (!rootsMatch(state, header)) throw new HttpError(400, 'invalid_snapshot', 'The control snapshot does not match the control log');

  const hash = await sha256Hex(rawBuf);
  await t.env.FILES.put(objectKey(t, hash), rawBuf, { httpMetadata: { contentType: 'application/octet-stream' } });
  const next: StoredControlSnapshotMeta = {
    hash, sealer: header.sealer, opCount: header.ops.count,
    stateRoot: header.stateRoot, historyDigest: header.historyDigest, size: raw.byteLength, uploadedAt: t.now(),
  };
  t.db.set(META_KEY, next);
  if (prev && prev.hash !== hash) t.ctx.waitUntil(t.env.FILES.delete(objectKey(t, prev.hash)).catch(() => {}));
  return json({ stored: true, hash, opCount: next.opCount, size: next.size }, 201);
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
export async function bootstrapControlSnapshot(t: Tendril, state: ControlState): Promise<{ readonly record: { readonly record: string }; readonly opCount: number } | null> {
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
  return { record: authorityRecord(bytes), opCount: meta.opCount };
}
