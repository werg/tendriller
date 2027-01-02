// The signed platform release as the extension takes it: only from what the log's signers made final. All
// that follows the read of the log is shared with `tendril verify` (contract/platform-release.ts).
import type { BytesStore } from '@chronolog/peer-session';
import { PLATFORM_RELEASE_KEY } from '../../contract/platform-manifest.ts';
import { platformOfSnapshot, platformReleaseError } from '../../contract/platform-release.ts';
import type { SignedPlatform } from '../../contract/platform-release.ts';
import { normalizeReleaseChannelSource, readVerifiedReleaseChannel } from '../../contract/release-channel-read.ts';
import type { ReleaseChannelSource } from '../../contract/release-channel-read.ts';

export type { SignedPlatform };

/** `store` keeps the time of the last final cut, so that an older answer of the log is noticed. */
export async function loadSignedPlatformManifest(
  source: ReleaseChannelSource,
  { fetcher = globalThis.fetch, signal, store }: { fetcher?: typeof fetch; signal?: AbortSignal; store?: Pick<BytesStore, 'get' | 'put'> } = {},
): Promise<SignedPlatform> {
  const pin = normalizeReleaseChannelSource(source);
  if (!pin) throw platformReleaseError('release_channel_unconfigured', 'Pin a release log: its ID and its address.', 64);
  if (pin.authPolicy !== 'quorum') throw platformReleaseError('verify_quorum_required', 'Platform verification requires a quorum-authenticated release channel.');
  // `readVerifiedReleaseChannel` records a cut only when the log's signers made it final, and its answer doesn't
  // say so otherwise. Entries that nobody has made final could be all that a host chooses to show.
  let final = false;
  const cuts: BytesStore = {
    get: async key => await store?.get(key) ?? null,
    put: async (key, bytes) => { final = true; await store?.put(key, bytes); },
  };
  const snapshot = await readVerifiedReleaseChannel(pin, { keys: [PLATFORM_RELEASE_KEY], fetcher, signal, store: cuts }).catch((cause: unknown) => {
    throw platformReleaseError('verify_channel_unavailable', `Could not verify ${pin.viewName} from the pinned release log (${cause instanceof Error ? cause.message : String(cause)}).`);
  });
  if (!final) throw platformReleaseError('verify_channel_not_final', `The signers of the release log have made nothing of ${pin.viewName} final.`);
  return platformOfSnapshot(pin, snapshot, { fetcher, signal });
}
