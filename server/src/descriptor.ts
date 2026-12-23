import { CONTRACT_VERSION, CORE_RELEASE, RESOURCE_LIMITS } from '../../contract/index.mjs';
import { normalizeReleaseChannelSource } from '../../contract/release-channel.mjs';
import type { Env } from './env';
import { hostAttestationKey } from './host-attestation';
/** Limits of the page host and the host attestation key pages pin. */
export function serviceDescriptor(env: Env) {
  return { contract: CONTRACT_VERSION, core_release: CORE_RELEASE,
    limits: { resources: RESOURCE_LIMITS }, attestationKey: hostAttestationKey(env) };
}

/** The release log this service pins (its operator's settings), or null. Half a pin or an invalid one throws. */
export function releaseChannelSource(env: Env) {
  const logId = env.OFFICIAL_RELEASE_CHANNEL_LOG_ID?.trim();
  const logUrl = env.OFFICIAL_RELEASE_CHANNEL_LOG_URL?.trim();
  if (!logId && !logUrl) return null;
  return normalizeReleaseChannelSource({ logId, logUrl, viewName: env.OFFICIAL_RELEASE_CHANNEL_VIEW?.trim() || 'channel/production' });
}
