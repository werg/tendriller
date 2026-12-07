// History closing for open-write pages (docs/LOCAL_FIRST.md "History closing on open-write pages").
//
// A page that accepts anonymous writes is a free-for-all chronolog: anonymous ops enter the log with
// full effect, and the page periodically closes history behind a checkpoint. The frontier is the
// existing history-admission closed frontier (`$admission.schedule`, `signed-frontier`): the signer
// is a member or administrator device, or the page's agent program, never the host. Behind it,
// inclusion may be finalized by policy; original signed operations remain available for
// independent computation verification. A checkpoint signature never certifies state.
//
// Two pieces run on devices:
// - `closeHistoryOnce(session)`: on the scheduled signer, sign a checkpoint through `now - lagMs`
//   once the last one is at least `cadenceMs` old, and submit it as admission evidence (the next
//   host sync carries it). Cadence and lag come from page policy (`$admission.historyClosing`:
//   `{ cadenceMs, lagMs }`), defaulting to a daily checkpoint 24 h behind now.
// Excluded inputs remain inspectable. A new interpretation input is authored only when the
// caller explicitly requests resubmission; a background checkpoint writer never rewrites intent.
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
  const { evidence } = await session.admission.createCheckpoint({ throughMs: through });
  await session.admission.submitEvidence([evidence]);
  return through;
}

/**
 * Explicitly re-author one excluded public request after the accepted closure boundary.
 * The new request is a separate intent. Its stable identity survives uncertain replies and
 * restart; repeated calls retry the retained signed bytes, never invent another generation.
 */
export async function resubmitExcluded(session, opId) {
  const status = session.admission.status();
  const closed = status.closedThroughMs;
  if (closed === null || closed === undefined || !status.excludedOpIds?.has(opId)) {
    throw Object.assign(new Error('The request is not excluded by the current closure.'), { code: 'REQUEST_NOT_EXCLUDED' });
  }
  const operationId = `resubmit:${opId}`;
  const existing = await session.operations.get(operationId);
  if (existing) return session.operations.retry(operationId);
  const facts = await session.exportFactsById('public', [opId]);
  const bytes = (facts.publicOps ?? []).find(bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)) === opId);
  if (!bytes) throw Object.assign(new Error('The original signed request is unavailable.'), { code: 'RESUBMISSION_INPUT_MISSING' });
  const core = decodeOperationCore(decodeSignedOperation(bytes).coreBytes);
  if (bytesToHex(core.author) !== session.identity.publicKey) {
    throw Object.assign(new Error('Only the original author can re-author this request.'), { code: 'RESUBMISSION_AUTHOR_REQUIRED' });
  }
  const now = BigInt(Date.now());
  const minTs = BigInt(closed) + 1n;
  return session.submit({
    operationId,
    visibility: core.visibility,
    authorTimestampMs: now > minTs ? now : minTs,
    updates: core.updates,
    ...(core.assumptions === undefined ? {} : { assumptions: core.assumptions }),
    ...(core.attestation === undefined ? {} : { attestation: core.attestation }),
  });
}
