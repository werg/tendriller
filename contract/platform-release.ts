// The platform files of a release that a release log signs (`shell/tendriller-platform/files`), from a verified read of the
// log. Shared by `tendril verify` and the browser extension (extension/). Portable: no `node:*`. Whoever asks
// brings the pin and reads the log with `readVerifiedReleaseChannel`; neither the host nor its answers name a log.
import { PLATFORM_RELEASE_KEY, parsePlatformManifest, platformDigest } from './platform-manifest.ts';
import type { PlatformManifestBundle } from './platform-manifest.ts';
import { parseReleaseChannelEntry, readVerifiedReleaseContent } from './release-channel-read.ts';
import type { ChannelCutSnapshot, ReleaseChannelCut, ReleaseChannelEntry, ReleaseChannelSource } from './release-channel-read.ts';

export const MAX_PLATFORM_MANIFEST_BYTES = 4 * 1024 * 1024;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
export const platformReleaseError = (code: string, message: string, exit = 1): Error & { code: string; exit: number } =>
  Object.assign(new Error(message), { code, exit });

export interface SignedPlatform extends PlatformManifestBundle {
  readonly cut: ReleaseChannelCut;
  readonly entry: ReleaseChannelEntry;
  /** `release-log-cas`, or the release URL that it came from. */
  readonly manifestSource: string;
}

/** The manifest bytes from one of the entry's release URLs, or null. The caller holds them to the signed digest. */
async function fromUrl(url: unknown, fetcher: typeof fetch, signal?: AbortSignal): Promise<{ href: string; bytes: Uint8Array } | null> {
  if (typeof url !== 'string' || !URL.canParse(url)) return null;
  const { protocol, hostname, href } = new URL(url);
  if (protocol !== 'https:' && !(protocol === 'http:' && LOOPBACK.includes(hostname))) return null;
  const response = await fetcher(href, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal });
  if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_PLATFORM_MANIFEST_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    total += part.value.byteLength;
    if (total > MAX_PLATFORM_MANIFEST_BYTES) {
      await reader?.cancel().catch(() => {});
      return null;
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return { href, bytes };
}

/**
 * The signed platform manifest that a verified read of `pin` names: from the log's own content store, or else
 * from the entry's URLs, in every case by the signed digest.
 */
export async function platformOfSnapshot(
  pin: ReleaseChannelSource,
  snapshot: ChannelCutSnapshot,
  { fetcher = globalThis.fetch, signal }: { readonly fetcher?: typeof fetch | undefined; readonly signal?: AbortSignal | undefined } = {},
): Promise<SignedPlatform> {
  const { cut } = snapshot;
  if (!cut || snapshot.lastError || snapshot.staleChannel) throw platformReleaseError('verify_channel_stale', `Could not verify a current cut for ${pin.viewName}.`);
  if (cut.auth.kind !== 'quorum') throw platformReleaseError('verify_quorum_required', 'Platform verification requires a quorum-authenticated release channel.');

  const entry = parseReleaseChannelEntry(snapshot.entries.get(PLATFORM_RELEASE_KEY));
  if (!entry) {
    throw platformReleaseError('verify_platform_entry_missing', `No signed ${PLATFORM_RELEASE_KEY} entry found on ${pin.viewName}. This release log has not recorded platform file hashes yet.`);
  }
  if (entry.revoked === true) throw platformReleaseError('verify_platform_revoked', `The signed platform release (${entry.version ?? 'unknown'}) on ${pin.viewName} has been revoked.`);
  const { sha256, commitSha } = entry;
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256) || typeof commitSha !== 'string' || !/^[a-f0-9]{40}$/u.test(commitSha)) {
    throw platformReleaseError('verify_platform_entry_invalid', `Malformed ${PLATFORM_RELEASE_KEY} entry on ${pin.viewName}.`);
  }

  let bytes: Uint8Array | null = null;
  let manifestSource = 'release-log-cas';
  if (typeof entry.treeRoot === 'string') {
    bytes = await readVerifiedReleaseContent(pin, entry.treeRoot, { fetcher, signal, maxBytes: MAX_PLATFORM_MANIFEST_BYTES }).catch(() => null);
  }
  for (const url of !bytes && Array.isArray(entry.urls) ? entry.urls : []) {
    signal?.throwIfAborted();
    const found = await fromUrl(url, fetcher, signal).catch(() => null);
    if (!found || platformDigest(found.bytes) !== sha256) continue;
    bytes = found.bytes;
    manifestSource = found.href;
    break;
  }
  signal?.throwIfAborted();
  if (!bytes) throw platformReleaseError('verify_manifest_unavailable', `Could not fetch platform-manifest.json matching signed SHA-256 ${sha256} from the release log or its release URLs.`);
  const parsed = parsePlatformManifest(bytes, { expectedSha256: sha256 });
  if (parsed.manifest.sourceCommit !== commitSha || parsed.manifest.version !== entry.version) {
    throw platformReleaseError('verify_manifest_mismatch', 'Signed platform-manifest.json does not match the release log commitSha or version.');
  }
  return { ...parsed, cut, entry, manifestSource };
}
