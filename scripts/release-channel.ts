import { releaseEntries } from '../contract/release-manifest.ts';
export { releaseEntries };
import { parseReleaseChannelEntry, readVerifiedReleaseChannel } from '../session/release-channel.ts';

export interface ReleaseChannelPin {
  logId: string;
  logUrl: string;
  authPolicy?: string;
}

export interface VerifyDeploymentOptions {
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

export interface VerifiedDeploymentResult {
  logId: string;
  viewName: string;
  authoritySeq: number;
  cutTimeMs: number;
  viewRoot: string;
  source: string;
  sha256: string;
}

export async function verifyDeployment(
  bytes: Uint8Array | string,
  stream: string,
  pin: ReleaseChannelPin | null | undefined,
  { fetcher, signal }: VerifyDeploymentOptions = {},
): Promise<VerifiedDeploymentResult> {
  if (!['staging', 'production'].includes(stream)) throw Error('Choose staging or production');
  if (!pin?.logId || !pin.logUrl) throw Error('Pin the official release log ID and RPC URL before deployment');
  if (pin.authPolicy !== undefined && pin.authPolicy !== 'quorum') throw Error('Deployment requires quorum authentication');
  const entries = releaseEntries(bytes);
  const viewName = 'channel/' + stream;
  const snapshot = await readVerifiedReleaseChannel(
    { logId: pin.logId, logUrl: pin.logUrl, viewName, authPolicy: 'quorum' },
    { keys: entries.map(e => e.key), fetcher, signal },
  );
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut.auth.kind !== 'quorum')
    throw Error('Deployment requires a fresh authenticated cut');
  for (const expected of entries) {
    const raw = snapshot.entries.get(expected.key);
    const actual = raw && parseReleaseChannelEntry(raw);
    if (!actual) throw Error('Missing or malformed ' + expected.key);
    if (actual.revoked) throw Error('Revoked ' + expected.key);
    if (actual.commitSha !== expected.commitSha || actual.version !== expected.version ||
        (expected.key === 'template/home'
          ? actual.treeRoot !== expected.treeRoot || actual.manifestHash !== expected.manifestHash
          : expected.key === 'shell/tendriller-platform/files'
          ? actual.sha256 !== expected.sha256 || actual.treeRoot !== expected.treeRoot || !expected.urls?.[0] || !actual.urls?.includes(expected.urls[0])
          : actual.sha256 !== expected.sha256 || !expected.urls?.[0] || !actual.urls?.includes(expected.urls[0])))
      throw Error('Release mismatch for ' + expected.key);
  }
  if (typeof snapshot.cut.auth.authoritySeq !== 'number') throw Error('Missing authority sequence in release cut');
  if (!entries[0]?.sha256) throw Error('Missing sha256 on release entry');
  return {
    logId: pin.logId,
    viewName,
    authoritySeq: snapshot.cut.auth.authoritySeq,
    cutTimeMs: snapshot.cut.cutTimeMs,
    viewRoot: snapshot.cut.viewRoot,
    source: entries[0].commitSha,
    sha256: entries[0].sha256,
  };
}
