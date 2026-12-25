import { products } from '../contract/release-plan.mjs';

export function releasePins(encoded) {
  if (!encoded)
    throw Error('Missing RELEASE_CHANNELS. Complete owner review with scripts/install-release-channels.mjs as described in docs/RELEASE_ADMINISTRATION.md.');
  const invalid = 'Invalid RELEASE_CHANNELS. Check the three public log IDs against the approved team setup before making changes.';
  let config;
  try {
    config = JSON.parse(encoded);
  } catch {
    throw Error(invalid);
  }
  const { base, pins } = config ?? {};
  if (
    typeof base !== 'string' ||
    !/^https:\/\/(staging\.)?tendriller\.dev\/team\/releases\/[a-z2-7]{12}$/.test(base) ||
    !products.every((p) => /^[0-9a-f]{64}$/.test(pins?.[p])) ||
    new Set(products.map((p) => pins[p])).size !== 3
  )
    throw Error(invalid);
  const pin = (p) => ({ logId: pins[p], logUrl: base + '/_tendril/log' });
  return { base, pins, sources: { host: pin('tendriller'), packages: pin('chronolog'), os: pin('chronolog-os') } };
}

/**
 * The release log a deployment by hand pins: from `RELEASE_CHANNELS`, else as the service at `channelBase`
 * names it now, or none if the operator says so. Never silently none.
 * @param {{ noChannel?: boolean, channelBase?: string }} options
 * @param {{ env?: NodeJS.ProcessEnv, fetcher?: typeof fetch }} [context]
 */
export async function deploymentChannel({ noChannel = false, channelBase }, { env = process.env, fetcher = fetch } = {}) {
  if (noChannel) return undefined;
  if (channelBase) {
    const base = channelBase.replace(/\/+$/u, '');
    try {
      const response = await fetcher(base + '/status', { signal: AbortSignal.timeout(10000), cache: 'no-store', redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw Error('it answered ' + response.status); }
      const { pins } = await response.json();
      return releasePins(JSON.stringify({ base, pins })).sources.host;
    } catch (error) {
      throw Error(`Could not read the release logs at ${base}/status: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  if (env.RELEASE_CHANNELS) return releasePins(env.RELEASE_CHANNELS).sources.host;
  throw Error('Name the release logs this deployment follows: set RELEASE_CHANNELS or pass --channel-base <https://…/team/releases/…>. Pass --no-channel to deploy without release logs.');
}
