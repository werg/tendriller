// History closing for open-write pages (docs/LOCAL_FIRST.md "History closing on open-write pages").
//
// A page that accepts anonymous writes is a free-for-all chronolog: anonymous ops enter the log with
// full effect, and the page periodically closes history behind a checkpoint. The frontier is the
// existing history-admission closed frontier (`$admission.schedule`, `signed-frontier`): the signer
// is a member or administrator device, or the page's agent program, never the host. Behind it,
// anonymous op bytes may be evicted everywhere (the host's hot store, its archive segments and
// peers); new devices boot from the checkpoint.
//
// Two pieces run on devices:
// - `closeHistoryOnce(session)`: on the scheduled signer, sign a checkpoint through `now - lagMs`
//   once the last one is at least `cadenceMs` old, and submit it as admission evidence (the next
//   host sync carries it). Cadence and lag come from page policy (`$admission.historyClosing`:
//   `{ cadenceMs, lagMs, evictMembers }`), defaulting to a daily checkpoint 24 h behind now.
// - `restampExcluded(session)`: an op of this device that sorts before the closed frontier and the
//   checkpoint did not include is excluded on every peer (and refused by the host, `closed`). Its
//   content is submitted again as a new op after the frontier: same updates and visibility, a new
//   timestamp and a derived operation id (`<original>~r<n>`). The excluded original stays
//   inspectable (`operations.get`), as every excluded op does.
// - `evictClosedHistory(session)`: behind the closed frontier, drop this device's stored bytes of
//   anonymous ops (authors that are not members; every op under `historyClosing.evictMembers`)
//   that its settled, persisted state frontier covers (`session.evictClosedOps`). The state keeps
//   their effect and sync keeps counting them as held.
import { bytesToHex, decodeSignedOperation, operationIdDigest } from '@chronolog/peer-session';
import { decodeOperationCore } from '@chronolog/peer-session/kernel';

export const HISTORY_CLOSING_DEFAULTS = Object.freeze({ cadenceMs: 24 * 3_600_000, lagMs: 24 * 3_600_000 });

/** The page's history-closing policy (`$admission.historyClosing`) with defaults. */
export function historyClosingPolicy(session) {
  const policy = session.topic?.('$admission')?.historyClosing;
  const ms = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
  return Object.freeze({
    cadenceMs: ms(policy?.cadenceMs, HISTORY_CLOSING_DEFAULTS.cadenceMs),
    lagMs: ms(policy?.lagMs, HISTORY_CLOSING_DEFAULTS.lagMs),
    evictMembers: policy?.evictMembers === true,
  });
}

/** The `signed-frontier` policy in force now that names this device as its signer, or null. */
function signerPolicy(session, now) {
  const status = session.admission.status();
  const entry = [...(status.schedule ?? [])].filter(item => Number(item.effectiveAfterMs) <= now).at(-1);
  const policy = entry?.policy;
  return policy && typeof policy === 'object' && policy.kind === 'signed-frontier' && policy.signer === session.identity.publicKey ? policy : null;
}

/**
 * One closing step: when this device signs the page's frontier and the closed frontier is at least
 * `cadenceMs` behind `now - lagMs`, sign a checkpoint through `now - lagMs` and submit it. Returns
 * the new `closedThroughMs` (bigint), or null when nothing was due.
 */
export async function closeHistoryOnce(session, { now = Date.now(), cadenceMs, lagMs } = {}) {
  if (session.genesis?.privateLog !== false || !signerPolicy(session, now)) return null;
  const policy = historyClosingPolicy(session);
  const through = BigInt(now - (lagMs ?? policy.lagMs));
  const closed = session.admission.status().closedThroughMs ?? null;
  if (closed !== null && through - BigInt(closed) < BigInt(cadenceMs ?? policy.cadenceMs)) return null;
  if (through <= 0n) return null;
  const { evidence } = await session.admission.createCheckpoint({ throughMs: through, compact: true });
  await session.admission.submitEvidence([evidence]);
  return through;
}

const restamped = new WeakMap();

/**
 * Submit again, after the closed frontier, every op this device authored that the frontier
 * excluded. Returns the new operations. Each original is re-stamped once per session.
 */
export async function restampExcluded(session) {
  const status = session.admission.status();
  const closed = status.closedThroughMs;
  if (closed === null || closed === undefined || !status.excludedOpIds?.size) return [];
  const done = restamped.get(session) ?? new Set();
  restamped.set(session, done);
  const ids = [...status.excludedOpIds].filter(id => !done.has(id));
  if (!ids.length) return [];
  const facts = await session.exportFactsById('public', ids);
  const out = [];
  for (const bytes of facts.publicOps ?? []) {
    const signed = decodeSignedOperation(bytes);
    const id = bytesToHex(operationIdDigest(signed.coreBytes));
    const core = decodeOperationCore(signed.coreBytes);
    if (done.has(id) || bytesToHex(core.author) !== session.identity.publicKey || core.authorTimestampMs > BigInt(closed)) continue;
    done.add(id);
    const operationId = `${core.operationId || id}~r${done.size}`;
    const now = BigInt(Date.now());
    out.push(await session.submit({
      operationId,
      visibility: core.visibility,
      // After the frontier, whatever this device's clock says.
      authorTimestampMs: now > BigInt(closed) ? now : BigInt(closed) + 1n,
      updates: core.updates,
      ...(core.attestation === undefined ? {} : { attestation: core.attestation }),
    }));
  }
  return out;
}

/**
 * Peers' share of history closing: drop held anonymous ops behind the closed frontier that the
 * settled adopted frontier covers (members' ops too under `historyClosing.evictMembers`). Returns
 * how many were dropped (0 when Chronolog has no `evictClosedOps`, or nothing is closed).
 */
export async function evictClosedHistory(session) {
  if (typeof session.evictClosedOps !== 'function' || session.genesis?.privateLog !== false) return 0;
  const { evictMembers } = historyClosingPolicy(session);
  // Anonymous: no roster record (on an open page `isMember` is true for everyone).
  return session.evictClosedOps(op => evictMembers || !session.member?.(op.author));
}
