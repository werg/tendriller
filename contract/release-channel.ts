export interface ReleaseChannelSource {
  readonly logId: string;
  readonly logUrl: string;
  readonly viewName?: string;
  readonly domain?: string;
  readonly authPolicy?: 'quorum' | 'observation';
  readonly expectedCadenceMs?: number;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const STREAM = /^channel\/[a-z0-9][a-z0-9._-]{0,63}$/u;
const DEFAULT_CADENCE_MS = 30 * 24 * 60 * 60 * 1000;
const error = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

/** A pin is local configuration. The transport URL has no authority over the source log ID. */
export function normalizeReleaseChannelSource(source: unknown): Readonly<Required<ReleaseChannelSource>> | null {
  if (source == null) return null;
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw error('RELEASE_CHANNEL_INVALID', 'The release channel needs a pinned log ID, valid transport URL and channel options.');
  }
  const value = source as Record<string, unknown>;
  const logId = typeof value.logId === 'string' ? value.logId : '';
  const logUrl = typeof value.logUrl === 'string' ? value.logUrl : '';
  let url: URL | undefined;
  try { url = new URL(logUrl); } catch { /* handled below */ }
  const viewName = (value.viewName ?? 'channel/production') as string;
  const domain = (value.domain ?? 'release') as string;
  const authPolicy = (value.authPolicy ?? 'quorum') as ReleaseChannelSource['authPolicy'];
  const expectedCadenceMs = value.expectedCadenceMs ?? DEFAULT_CADENCE_MS;
  if (!HEX64.test(logId) || !url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      typeof viewName !== 'string' || !STREAM.test(viewName) || typeof domain !== 'string' || domain.length === 0 || domain.length > 128 ||
      (authPolicy !== 'quorum' && authPolicy !== 'observation') ||
      typeof expectedCadenceMs !== 'number' || !Number.isSafeInteger(expectedCadenceMs) || expectedCadenceMs <= 0) {
    throw error('RELEASE_CHANNEL_INVALID', 'The release channel needs a pinned log ID, valid transport URL and channel options.');
  }
  return Object.freeze({ logId, logUrl: url.href.replace(/\/$/u, ''), viewName, domain, authPolicy, expectedCadenceMs });
}
