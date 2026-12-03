/**
 * Cross-Log Team Authority Delegation Bridge (`@tendriller/core/team-authority`).
 *
 * Connects a subsidiary Tendril to a Team Home Tendril's pinned `teamLogId` so the
 * subsidiary can verify 1-hop (Team -> Device) and 2-hop (Team -> Personal Home -> Device)
 * grants, evaluate blanket/qualified/team-custom policies, and react to live authority
 * revocations (via untrusted WS hints when non-Paranoid, or direct polling when Paranoid).
 */
import {
  createCrossLogWatcher,
  createTeamAuthorityGrant,
  endorseTeamAuthorityGrant,
  evaluateTeamAccessPolicy,
  revokeTeamAuthorityGrant,
  teamAuthorityGrantId,
  verifyTeamAuthorityChain,
} from '@chronolog/peer-session/browser';

export {
  createTeamAuthorityGrant,
  endorseTeamAuthorityGrant,
  evaluateTeamAccessPolicy,
  revokeTeamAuthorityGrant,
  teamAuthorityGrantId,
  verifyTeamAuthorityChain,
};

const HEX64_RE = /^[0-9a-f]{64}$/u;

/**
 * Create a live Team Authority verification bridge for a subsidiary Tendril.
 * - Non-Paranoid pages subscribe to live `upstream_hint` wake-up frames from the host
 *   (which trigger cryptographic re-verification against `teamLogId`).
 * - Paranoid pages strictly ignore host hints and poll directly.
 */
export function createTeamAuthorityBridge(session, {
  teamLogId,
  targetLogId,
  teamHomeUrl = null,
  rules = [],
  paranoid = false,
  pollIntervalMs = 300_000,
  fetcher = globalThis.fetch,
  evaluatePredicate = null,
  onUpdate = null,
} = {}) {
  if (!HEX64_RE.test(teamLogId ?? '')) throw new Error('TEAM_AUTHORITY_TEAM_LOG_ID_INVALID');
  if (!HEX64_RE.test(targetLogId ?? '')) throw new Error('TEAM_AUTHORITY_TARGET_LOG_ID_INVALID');

  const sourceId = `team:${teamLogId.slice(0, 12)}`;
  const mode = paranoid ? 'poll' : 'hint-driven';

  const watcher = createCrossLogWatcher({
    mode,
    pollIntervalMs,
    checkOnStart: Boolean(teamHomeUrl),
    sources: [{
      sourceId,
      kind: 'observation',
      async check({ signal }) {
        if (!teamHomeUrl) return null;
        const base = teamHomeUrl.endsWith('/') ? teamHomeUrl : `${teamHomeUrl}/`;
        const res = await fetcher(new URL('_tendril/upstream/release', base).href, {
          headers: { Accept: 'application/json' },
          signal,
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.logId && data.logId !== teamLogId) {
          throw Object.assign(new Error('Team Home logId mismatch'), { code: 'TEAM_LOG_ID_MISMATCH' });
        }
        return {
          revision: Number(data?.revision ?? 0),
          digest: String(data?.treeRoot || data?.commitSha || data?.revision || '0'),
          updateAvailable: true,
          payload: data,
        };
      },
    }],
  });

  const unsubscribeWatcher = onUpdate ? watcher.subscribe(state => onUpdate(state[sourceId] ?? null)) : () => {};
  let unsubscribePush = () => {};
  if (!paranoid && typeof session?.extensions?.subscribe === 'function') {
    unsubscribePush = session.extensions.subscribe(msg => {
      if (msg?.topic !== 'upstream_hint' || !msg.hint) return;
      if (msg.hint.sourceId && msg.hint.sourceId !== sourceId && msg.hint.sourceId !== 'upstream') return;
      watcher.notifyHint({
        sourceId,
        revision: typeof msg.hint.latestRev === 'number' ? msg.hint.latestRev : undefined,
        observedAtMs: typeof msg.hint.observedAtMs === 'number' ? msg.hint.observedAtMs : Date.now(),
      });
    });
  }

  async function verifyMemberChain(chain, { devicePublicKey = undefined, requiredCapability = undefined, nowMs = Date.now() } = {}) {
    const verification = await verifyTeamAuthorityChain(chain, {
      targetLogId,
      expectedTeamLogId: teamLogId,
      ...(devicePublicKey ? { devicePublicKey } : {}),
      ...(requiredCapability ? { requiredCapability } : {}),
      nowMs,
      ...(typeof evaluatePredicate === 'function' ? { evaluatePredicate } : {}),
    });
    const access = evaluateTeamAccessPolicy(rules, teamLogId, verification);
    return { verification, access };
  }

  return Object.freeze({
    mode,
    sourceId,
    teamLogId,
    targetLogId,
    verifyMemberChain,
    checkNow: () => watcher.checkNow(sourceId),
    snapshot: () => watcher.snapshot()[sourceId] ?? null,
    stop() {
      unsubscribeWatcher();
      unsubscribePush();
      watcher.stop();
    },
  });
}
