// Both jobs consult the same independently pinned logs. A staging receipt fixes
// the entire package set and the exact host manifest for production.
import { planId } from '../contract/release-plan.mjs';
import { createHash } from 'node:crypto';
import { parseReleaseChannelEntry } from '@chronolog/peer-session';
import { readVerifiedReleaseChannel } from '../session/release-channel.mjs';
import { npmEntries, npmKeys, npmFromChannel } from './chronolog-npm.mjs';
import { verifyOS } from './os-release.mjs';
import { verifyDeployment } from './release-channel.mjs';

export async function verifyPair(
  bytes,
  stream,
  { host, packages, os },
  { expected, fetcher = fetch, signal, revision, registry = false, reusePackages = false } = {}
) {
  if (!host?.logId || !packages?.logId || host.logId === packages.logId) throw Error('Pin two distinct release logs');
  const manifest = JSON.parse(bytes);
  if (manifest.format !== 'tendriller-core-release') throw Error('Expected the sealed Tendriller manifest');
  if (!os?.logId || os.logId === host.logId || os.logId === packages.logId)
    throw Error('Pin a distinct OS release log');
  const [deployment, snapshot, system] = await Promise.all([
    verifyDeployment(bytes, stream, host, { fetcher, signal }),
    readVerifiedReleaseChannel(
      {
        logId: packages.logId,
        logUrl: packages.logUrl,
        viewName: 'channel/' + (reusePackages ? 'production' : stream),
        authPolicy: 'quorum',
      },
      { keys: npmKeys, fetcher, signal }
    ),
    verifyOS(manifest.os?.archives, os, { fetcher, signal }),
  ]);
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut.auth.kind !== 'quorum')
    throw Error('Need a fresh Chronolog quorum cut');
  const candidate = npmFromChannel(
    new Map(
      npmKeys.map((key) => {
        const raw = snapshot.entries.get(key);
        return [key, raw && parseReleaseChannelEntry(raw)];
      })
    )
  );
  const entries = npmEntries(candidate);
  if (
    candidate.source_commit !== manifest.chronolog?.source ||
    entries[0].sha256 !== manifest.artifacts.find((a) => a.role === 'session')?.sha256 ||
    entries[1].sha256 !== manifest.chronolog.packSha256
  )
    throw Error('Host and Chronolog archive pins differ');
  if (!Number.isSafeInteger(revision) || revision < 1) throw Error('Missing policy revision');
  const pair = planId(
    { tendriller: host.logId, chronolog: packages.logId, 'chronolog-os': os.logId },
    deployment.sha256,
    entries,
    system.sha256,
    revision
  );
  if ((stream === 'production' || expected !== undefined) && expected !== pair)
    throw Error('Release pair differs from staging');
  // The host can only go live after the registry serves the approved bytes.
  // The npm authorizer itself runs before publication.
  if (stream === 'production' || registry) {
    await Promise.all(
      entries.map(async (entry) => {
        const response = await fetcher(entry.urls[0], {
          signal,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
        });
        if (response.status === 404) throw Error('Package not yet published: ' + entry.key);
        if (!response.ok || !response.body) throw Error('Package unavailable: ' + entry.key);
        const hash = createHash('sha256');
        for await (const chunk of response.body) hash.update(chunk);
        if (hash.digest('hex') !== entry.sha256) throw Error('Registry mismatch for ' + entry.key);
      })
    );
  }
  return {
    pair,
    deployment,
    os: system,
    chronolog: { logId: packages.logId, source: candidate.source_commit, viewRoot: snapshot.cut.viewRoot },
  };
}
