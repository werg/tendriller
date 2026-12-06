import { decodeOperationCore } from '@chronolog/peer-session/kernel';
import { authorityCommandId, bytesToHex, normalizeAuthorityCommand, decodeSignedOperation, verifySignedOperation } from '@chronolog/peer-session';

/** Recover reviewable requests from original signed history, never from a caller's summary.
 * This is a bounded presentation query; the pinned authority program decides every endorsement. */
export async function pendingAuthorityProposals(session) {
  const policy = await session.authority.query({ kind: 'controllers' });
  if (!policy) return [];
  const view = (await session.query('$authority', {query:'view',arguments:{}})).value;
  const wanted = new Set(Object.entries(view?.votes ?? {}).filter(([, votes]) => votes.length < policy.threshold).map(([id]) => id));
  if (!wanted.size) return [];
  const { publicOps } = await session.exportPublicControlFacts();
  const proposals = new Map();
  for (const raw of publicOps) {
    const signed = decodeSignedOperation(raw);
    // Skip unrelated originals before doing expensive signature verification.
    const candidate = decodeOperationCore(signed.coreBytes);
    if (candidate?.updates?.length !== 1 || candidate.updates[0].topic !== '$authority') continue;
    const { core } = await verifySignedOperation(signed);
    if (bytesToHex(core.logId) !== session.logId || core.updates.length !== 1 || core.updates[0].topic !== '$authority') continue;
    const input = core.updates[0].input;
    if (input?.command !== 'endorse') continue;
    let command;
    try { command = normalizeAuthorityCommand(input.arguments?.command); } catch { continue; }
    const generation = authorityCommandId(session.logId, command);
    if (command.epoch !== policy.epoch || !wanted.has(generation) || !view.votes[generation].includes(bytesToHex(core.author))) continue;
    proposals.set(generation, { source: session.logId, generation, command });
    if (proposals.size >= 100) break;
  }
  return [...proposals.values()].sort((a, b) => a.generation.localeCompare(b.generation));
}
