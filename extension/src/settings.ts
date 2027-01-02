// What the person pins: the release log, by its ID and address, and the hosts whose code is checked against it.
// The build may bring a default. Nothing here is ever taken from a host.
import { normalizeReleaseChannelSource } from '../../contract/release-channel.ts';
import type { ReleaseChannelSource } from '../../contract/release-channel.ts';
import type { StorageArea } from './webext.ts';

export const DEFAULT_HOSTS: readonly string[] = ['https://tendriller.dev/*', 'https://*.tendriller.site/*'];
/** Set by `extension/build.ts`. */
declare const __RELEASE_LOG__: ReleaseChannelSource | null;
const BUILT_IN = typeof __RELEASE_LOG__ === 'undefined' ? null : __RELEASE_LOG__;

export interface Settings {
  readonly release: Readonly<Required<ReleaseChannelSource>> | null;
  /** Match patterns of whole hosts: `https://host/*` or `https://*.host/*`. */
  readonly hosts: readonly string[];
}

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST = new RegExp(`^(?:https://(?:\\*\\.)?${LABEL}(?:\\.${LABEL})+|http://(?:localhost|127\\.0\\.0\\.1))/\\*$`, 'u');

/** Checked settings. Throws on what can't be used, and never falls back to something else. */
export function parseSettings(input: { release?: unknown; hosts?: unknown }): Settings {
  const hosts = input.hosts ?? DEFAULT_HOSTS;
  if (!Array.isArray(hosts) || !hosts.length || !hosts.every((host): host is string => typeof host === 'string' && HOST.test(host))) {
    throw new Error('Write each host as https://example.org/* or https://*.example.org/*.');
  }
  return { release: normalizeReleaseChannelSource(input.release === undefined ? BUILT_IN : input.release), hosts: [...new Set(hosts)] };
}

export async function readSettings(area: StorageArea): Promise<Settings> {
  return parseSettings((await area.get('settings')).settings as { release?: unknown; hosts?: unknown } | undefined ?? {});
}

/** Whether a URL is on one of the hosts. Ports don't count, as in match patterns. */
export function onHosts(hosts: readonly string[], url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return hosts.some(pattern => {
    const [scheme, host = ''] = pattern.slice(0, -2).split('://');
    if (protocol !== `${scheme}:`) return false;
    return host.startsWith('*.') ? hostname === host.slice(2) || hostname.endsWith(host.slice(1)) : hostname === host;
  });
}
