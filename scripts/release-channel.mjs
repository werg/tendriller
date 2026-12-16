// The deployment, the kit and the binaries are one reviewed candidate.
// Hash the actual manifest bytes, including the graph of assets it commits.
import { osBytes, osCatalog, osEntry } from './os-release.mjs';
import { npmEntries } from './chronolog-npm.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReleaseChannelEntry } from '@chronolog/peer-session';
import { readVerifiedReleaseChannel } from '../session/release-channel.mjs';

const HOST = 'shell/tendriller-host/manifest';
const KIT = 'shell/tendriller-kit/universal';
const SESSION = 'shell/chronolog-peer-session/universal';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function releaseEntries(bytes) {
  const manifest = JSON.parse(bytes);
  if (manifest.format === 'chronolog-os-release/v1') {
    const catalog = osCatalog(manifest.archives, manifest.source_commit);
    if (!Buffer.from(bytes).equals(Buffer.from(osBytes(catalog)))) throw Error('OS catalog is not canonical');
    return [osEntry(catalog)];
  }
  if (manifest.format === 'chronolog-npm-release/v1') return npmEntries(manifest);
  const { format, source_commit: commitSha, version, artifacts, home } = manifest;
  if (format !== 'tendriller-core-release' || !/^[a-f0-9]{40}$/u.test(commitSha) ||
      typeof version !== 'string' || !version || !Array.isArray(artifacts)) throw Error('Invalid release manifest');
  const root = `https://github.com/werg/tendriller/releases/download/source-${commitSha}/`;
  const entries = [{ key: HOST, commitSha, version, sha256: sha256(bytes), urls: [root + 'manifest.json'] }];
  for (const { role, sha256: hash, file, url } of artifacts) {
    const key = role === 'first-app' ? KIT : role === 'session' ? SESSION :
      /^sea-[a-z0-9-]+$/u.test(role) ? 'shell/tendril-cli/' + role.slice(4) : null;
    if (!key) continue;
    if (entries.some(item => item.key === key)) throw Error('Duplicate release entry ' + key);
    if (!/^[a-zA-Z0-9._+-]+\.tgz$/u.test(file) || url !== root + file) throw Error('Invalid release URL for ' + key);
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw Error('Invalid SHA-256 for ' + key);
    entries.push({ key, version, commitSha, sha256: hash, urls: [url] });
  }
  for (const key of [KIT, SESSION]) if (!entries.some(item => item.key === key)) throw Error('Missing ' + key);
  if (!/^cas:sha256-[a-f0-9]{64}$/u.test(home?.treeRoot) || !/^[a-f0-9]{64}$/u.test(home?.manifestHash))
    throw Error('Missing Home template tree or manifest hash');
  entries.push({ key: 'template/home', commitSha, version, treeRoot: home.treeRoot, manifestHash: home.manifestHash });
  return entries;
}

export async function verifyDeployment(bytes, stream, pin, { fetcher, signal } = {}) {
  if (!['staging', 'production'].includes(stream)) throw Error('Choose staging or production');
  if (!pin?.logId || !pin.logUrl) throw Error('Pin the official release log ID and RPC URL before deployment');
  if (pin.authPolicy !== undefined && pin.authPolicy !== 'quorum') throw Error('Deployment requires quorum authentication');
  const entries = releaseEntries(bytes);
  const viewName = 'channel/' + stream;
  const snapshot = await readVerifiedReleaseChannel({ logId: pin.logId, logUrl: pin.logUrl, viewName, authPolicy: 'quorum' },
    { keys: entries.map(e => e.key), fetcher, signal });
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
          : actual.sha256 !== expected.sha256 || !actual.urls?.includes(expected.urls[0])))
      throw Error('Release mismatch for ' + expected.key);
  }
  return { logId: pin.logId, viewName, authoritySeq: snapshot.cut.auth.authoritySeq, cutTimeMs: snapshot.cut.cutTimeMs, viewRoot: snapshot.cut.viewRoot,
    source: entries[0].commitSha, sha256: entries[0].sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, file = 'dist/manifest.json'] = process.argv.slice(2);
  const bytes = await readFile(file);
  const result = command === 'plan' ? { format: 'chronolog-release-manifest/v1', entries: releaseEntries(bytes) } :
    await verifyDeployment(bytes, command, {
      logId: process.env.TENDRIL_RELEASE_CHANNEL_LOG_ID, logUrl: process.env.TENDRIL_RELEASE_CHANNEL_URL,
    }, { signal: AbortSignal.timeout(60000) });
  console.log(JSON.stringify(result, null, 2));
}
