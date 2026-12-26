import { products } from '../contract/release-plan.ts';
import type { ReleaseChannelSource } from '../contract/release-channel.ts';

export type { ReleaseChannelSource };

export interface ReleasePinsConfig {
  base: string;
  pins: Record<string, string>;
  sources: {
    host: ReleaseChannelSource;
    packages: ReleaseChannelSource;
    os: ReleaseChannelSource;
  };
}

export function releasePins(encoded: string | undefined): ReleasePinsConfig {
  if (!encoded) {
    throw Error('Missing RELEASE_CHANNELS. Complete owner review with scripts/install-release-channels.ts as described in docs/RELEASE_ADMINISTRATION.md.');
  }
  const invalid = 'Invalid RELEASE_CHANNELS. Check the three public log IDs against the approved team setup before making changes.';
  let config: { base?: unknown; pins?: Record<string, unknown> } | null;
  try {
    config = JSON.parse(encoded) as { base?: unknown; pins?: Record<string, unknown> } | null;
  } catch {
    throw Error(invalid);
  }
  const { base, pins } = config ?? {};
  if (
    typeof base !== 'string' ||
    !/^https:\/\/(staging\.)?tendriller\.dev\/team\/releases\/[a-z2-7]{12}$/.test(base) ||
    !pins ||
    !products.every((p: string) => typeof pins[p] === 'string' && /^[0-9a-f]{64}$/.test(pins[p] as string)) ||
    new Set(products.map((p: string) => pins[p])).size !== 3
  ) {
    throw Error(invalid);
  }
  const validatedPins = pins as Record<string, string>;
  const pin = (p: string): ReleaseChannelSource => {
    const logId = validatedPins[p];
    if (!logId) throw Error(invalid);
    return { logId, logUrl: base + '/_tendril/log' };
  };
  return { base, pins: validatedPins, sources: { host: pin('tendriller'), packages: pin('chronolog'), os: pin('chronolog-os') } };
}

/**
 * The release log a deployment by hand pins: from `RELEASE_CHANNELS`, else as the service at `channelBase`
 * names it now, or none if the operator says so. Never silently none.
 */
export async function deploymentChannel(
  { noChannel = false, channelBase }: { noChannel?: boolean; channelBase?: string },
  { env = process.env, fetcher = fetch }: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {},
): Promise<ReleaseChannelSource | undefined> {
  if (noChannel) return undefined;
  if (channelBase) {
    const base = channelBase.replace(/\/+$/u, '');
    try {
      const response = await fetcher(base + '/status', { signal: AbortSignal.timeout(10000), cache: 'no-store', redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw Error('it answered ' + response.status); }
      const { pins } = (await response.json()) as { pins?: Record<string, unknown> };
      return releasePins(JSON.stringify({ base, pins })).sources.host;
    } catch (error) {
      throw Error(`Could not read the release logs at ${base}/status: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  if (env.RELEASE_CHANNELS) return releasePins(env.RELEASE_CHANNELS).sources.host;
  throw Error('Name the release logs this deployment follows: set RELEASE_CHANNELS or pass --channel-base <https://…/team/releases/…>. Pass --no-channel to deploy without release logs.');
}
