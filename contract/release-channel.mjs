const HEX64 = /^[0-9a-f]{64}$/u;
const STREAM = /^channel\/[a-z0-9][a-z0-9._-]{0,63}$/u;
const DEFAULT_CADENCE_MS = 30 * 24 * 60 * 60 * 1000;
const error = (code, message) => Object.assign(new Error(message), { code });

/** A pin is local configuration. The transport URL has no authority over the source log ID. */
export function normalizeReleaseChannelSource(value) {
  if (value == null) return null;
  let url;
  try { url = new URL(value.logUrl); } catch { /* handled below */ }
  const viewName = value.viewName ?? 'channel/production';
  const domain = value.domain ?? 'release';
  const authPolicy = value.authPolicy ?? 'quorum';
  const expectedCadenceMs = value.expectedCadenceMs ?? DEFAULT_CADENCE_MS;
  if (!HEX64.test(value.logId ?? '') || !url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      !STREAM.test(viewName) || typeof domain !== 'string' || domain.length === 0 || domain.length > 128 ||
      !['quorum', 'observation'].includes(authPolicy) || !Number.isSafeInteger(expectedCadenceMs) || expectedCadenceMs <= 0) {
    throw error('RELEASE_CHANNEL_INVALID', 'The release channel needs a pinned log ID, valid transport URL and channel options.');
  }
  return Object.freeze({ logId: value.logId, logUrl: url.href.replace(/\/$/u, ''), viewName, domain, authPolicy, expectedCadenceMs });
}

