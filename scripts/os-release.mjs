// One immutable release key per tested package set. Website releases can
// continue to verify an older set after a newer OS has shipped.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReleaseChannelEntry } from '@chronolog/peer-session';
import { readVerifiedReleaseChannel } from '../session/release-channel.mjs';

export const osNames = Object.freeze(['', '-apps', '-nixpkgs', '-tools'].map(suffix => '@chronolog/wasm-os' + suffix));
const digest = value => createHash('sha256').update(value).digest('hex');
const prefix = 'shell/chronolog-os/';
const origin = 'https://github.com/werg/chronolog-os/releases/download/';
const format = 'chronolog-os-release/v1';

export function osCatalog(archives, source) {
  if (typeof source !== 'string' || !/^[a-f0-9]{40}$/u.test(source)) throw Error('Invalid OS source commit');
  return { format, source_commit: source, archives: normalize(archives) };
}

function normalize(archives) {
  if (!Array.isArray(archives) || archives.length !== osNames.length)
    throw Error('Expected the complete OS package set and source commit');
  return osNames.map((name, i) => {
    const row = archives[i];
    if (row?.name !== name || typeof row.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(row.version) ||
        typeof row.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(row.integrity))
      throw Error('Invalid OS pin for ' + name);
    return { name, version: row.version, integrity: row.integrity };
  });
}

export const osBytes = catalog => JSON.stringify(catalog) + '\n';
const setId = archives => digest(JSON.stringify(archives));

export function osEntry(manifest) {
  const catalog = osCatalog(manifest.archives, manifest.source_commit);
  const id = setId(catalog.archives);
  return { key: prefix + id, version: catalog.archives[0].version + '+os.' + id, commitSha: catalog.source_commit,
    sha256: digest(osBytes(catalog)), urls: [origin + 'os-set-' + id + '/os.json'] };
}

// The release reducer retains earlier entries. Only historical OS catalog
// keys may accompany a new OS set in a signed view.
export function historicalOSRow(key, value, source) {
  const id = key.slice(prefix.length);
  return key.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(id) && value.commitSha !== source &&
    value.version?.endsWith('+os.' + id) && value.urls?.length === 1 && value.urls[0] === origin + 'os-set-' + id + '/os.json';
}

export function buildOSCatalog(directory, source) {
  const files = readdirSync(directory).filter(file => file.endsWith('.tgz')).sort();
  const archives = files.map(file => {
    const path = join(directory, file);
    const pkg = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }));
    if (!osNames.includes(pkg.name) || pkg.repository?.url !== 'git+https://github.com/werg/chronolog-os.git' ||
        file !== pkg.name.replace('@chronolog/', 'chronolog-') + '-' + pkg.version + '.tgz') throw Error('Wrong OS archive ' + file);
    return { name: pkg.name, version: pkg.version, integrity: 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64') };
  });
  return osCatalog(archives.sort((a, b) => osNames.indexOf(a.name) - osNames.indexOf(b.name)), source);
}

export async function verifyOS(archives, pin, { fetcher = fetch, signal } = {}) {
  if (!pin?.logId || !pin.logUrl) throw Error('Pin the independent Chronolog OS release log');
  const key = prefix + setId(normalize(archives));
  const snapshot = await readVerifiedReleaseChannel({ logId: pin.logId, logUrl: pin.logUrl,
    viewName: 'channel/production', authPolicy: 'quorum' }, { keys: [key], fetcher, signal });
  const raw = snapshot.entries.get(key);
  const entry = raw && parseReleaseChannelEntry(raw);
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut.auth.kind !== 'quorum' || !entry || entry.revoked)
    throw Error('OS package set missing, stale or revoked');
  const expected = osEntry(osCatalog(archives, entry.commitSha));
  if (entry.version !== expected.version || entry.sha256 !== expected.sha256 ||
      entry.urls?.length !== 1 || entry.urls[0] !== expected.urls[0]) throw Error('OS catalog mismatch');
  return { logId: pin.logId, source: entry.commitSha, sha256: expected.sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const catalog = buildOSCatalog(process.argv[2], process.argv[3]);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'tag=os-set-' + setId(catalog.archives) + '\n');
  process.stdout.write(osBytes(catalog));
}
