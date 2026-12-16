// Both jobs consult the same independently pinned logs. A staging receipt fixes
// the entire package set and the exact host manifest for production.
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { readFile, appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseReleaseChannelEntry } from '@chronolog/peer-session';
import { readVerifiedReleaseChannel } from '../session/release-channel.mjs';
import { npmEntries, npmKeys, npmFromChannel } from './chronolog-npm.mjs';
import { verifyOS } from './os-release.mjs';
import { verifyDeployment } from './release-channel.mjs';

export async function verifyPair(bytes, stream, { host, packages, os }, { expected, fetcher = fetch, signal, npm } = {}) {
  if (!host?.logId || !packages?.logId || host.logId === packages.logId) throw Error('Pin two distinct release logs');
  const manifest = JSON.parse(bytes);
  if (manifest.format !== 'tendriller-core-release') throw Error('Expected the sealed Tendriller manifest');
  if (!os?.logId || os.logId === host.logId || os.logId === packages.logId) throw Error('Pin a distinct OS release log');
  const [deployment, snapshot, system] = await Promise.all([
    verifyDeployment(bytes, stream, host, { fetcher, signal }),
    readVerifiedReleaseChannel({ logId: packages.logId, logUrl: packages.logUrl, viewName: 'channel/' + stream, authPolicy: 'quorum' },
      { keys: npmKeys, fetcher, signal }),
    verifyOS(manifest.os?.archives, os, { fetcher, signal }),
  ]);
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut.auth.kind !== 'quorum')
    throw Error('Need a fresh Chronolog quorum cut');
  const candidate = npmFromChannel(new Map(npmKeys.map(key => {
    const raw = snapshot.entries.get(key);
    return [key, raw && parseReleaseChannelEntry(raw)];
  })));
  const entries = npmEntries(candidate);
  if (candidate.source_commit !== manifest.chronolog?.source ||
      entries[0].sha256 !== manifest.artifacts.find(a => a.role === 'session')?.sha256 ||
      entries[1].sha256 !== manifest.chronolog.packSha256)
    throw Error('Host and Chronolog archive pins differ');
  if (npm && JSON.stringify(npmEntries(npm)) !== JSON.stringify(entries)) throw Error('npm evidence differs from the release');
  const pair = createHash('sha256').update(JSON.stringify(['release-pair/v2', system, host.logId, deployment.sha256,
    packages.logId, entries])).digest('hex');
  if ((stream === 'production' || expected !== undefined) && expected !== pair)
    throw Error('Release pair differs from staging');
  // The host can only go live after the registry serves the approved bytes.
  // The npm authorizer itself runs before publication.
  if (stream === 'production' && !npm) {
    await Promise.all(entries.map(async entry => {
      const response = await fetcher(entry.urls[0], { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
      if (response.status === 404) throw Error('Package not yet published: ' + entry.key);
      if (!response.ok || !response.body) throw Error('Package unavailable: ' + entry.key);
      const hash = createHash('sha256');
      for await (const chunk of response.body) hash.update(chunk);
      if (hash.digest('hex') !== entry.sha256) throw Error('Registry mismatch for ' + entry.key);
    }));
  }
  return { pair, deployment, os: system, chronolog: { logId: packages.logId, source: candidate.source_commit, viewRoot: snapshot.cut.viewRoot } };
}

// The public staging service selects a candidate, never the trusted keys.
// Both logs must independently endorse the same bytes before npm can publish.
export async function authorizeNpm(npm, pins, { fetcher = fetch, signal } = {}) {
  const origin = 'https://staging.tendriller.dev';
  const get = async url => {
    const response = await fetcher(url, { signal, credentials: 'omit', cache: 'no-store' });
    if (!response.ok) throw Error('Release lookup failed at ' + url);
    return response;
  };
  const status = await (await get(origin + '/api/readiness')).json();
  const sha = status.build?.sourceCommit;
  if (status.serviceOrigin !== origin || !/^[0-9a-f]{40}$/u.test(sha)) throw Error('Invalid staging identity');
  const response = await get('https://github.com/werg/tendriller/releases/download/source-' + sha + '/manifest.json');
  const bytes = Buffer.from(await response.arrayBuffer());
  const manifest = JSON.parse(bytes);
  if (manifest.source_commit !== sha || !manifest.composition?.id || manifest.composition.id !== status.build.compositionId ||
      !manifest.runtime || manifest.runtime !== status.build.runtimeId) throw Error('Staging composition mismatch');
  if (manifest.chronolog?.source !== npm.source_commit) throw Error('Staging still serves another Chronolog revision');
  const staged = await verifyPair(bytes, 'staging', pins, { fetcher, signal, npm });
  return verifyPair(bytes, 'production', pins, { fetcher, signal, npm, expected: staged.pair });
}

// The package job can finish its builds before staging, and npm can take
// time to expose a published version. Retry only read-only verification.
// Each attempt rechecks both signed logs and never relaxes a digest check.
export async function awaitPublication(stream, check, { attempts = 1, pause = delay } = {}) {
  for (let n = 1; ; n++) {
    try { return await check(); }
    catch (error) {
      const pending = stream === 'npm'
        ? /^(Staging still serves another Chronolog revision|Release mismatch for |Deployment requires a fresh authenticated cut|Need a fresh Chronolog quorum cut|Host and Chronolog archive pins differ)/u
        : stream === 'production' ? /^Package not yet published: /u : /^(Need a fresh Chronolog quorum cut|Host and Chronolog archive pins differ)/u;
      if (n >= attempts || !pending.test(error.message)) throw error;
      console.warn('Waiting for the other release job (%d/%d) %s', n, attempts, error.message);
      await pause(30000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [stream, file = 'dist/manifest.json'] = process.argv.slice(2);
  const pin = prefix => ({ logId: process.env[prefix + '_RELEASE_CHANNEL_LOG_ID'], logUrl: process.env[prefix + '_RELEASE_CHANNEL_URL'] });
  const pins = { host: pin('TENDRIL'), packages: pin('CHRONOLOG'), os: pin('OS') };
  const bytes = await readFile(file);
  const attempts = process.env.RELEASE_MODE !== 'owner-ci' ? 1 : stream === 'npm' ? 240 : 30;
  const result = await awaitPublication(stream, () => {
    const signal = AbortSignal.timeout(60000);
    return stream === 'npm' ? authorizeNpm(JSON.parse(bytes), pins, { signal }) :
      verifyPair(bytes, stream, pins, { expected: process.env.STAGED_PAIR, signal });
  }, { attempts });
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'pair=' + result.pair + '\n');
}
