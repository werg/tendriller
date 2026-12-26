import { osNames, osCatalog, osEntry, osBytes, setId, normalize } from '../contract/release-manifest.ts';
export { osNames, osCatalog, osEntry, osBytes };
// One immutable release key per tested package set. Website releases can
// continue to verify an older set after a newer OS has shipped.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReleaseChannelEntry, readVerifiedReleaseChannel } from '../session/release-channel.ts';

export interface OsArchiveRecord {
  name: string;
  version: string;
  integrity: string;
}

export interface OsChannelPin {
  logId: string;
  logUrl: string;
}

export function buildOSCatalog(directory: string, source: string): ReturnType<typeof osCatalog> {
  const files = readdirSync(directory).filter(file => file.endsWith('.tgz')).sort();
  const archives: OsArchiveRecord[] = files.map(file => {
    const path = join(directory, file);
    const pkg = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' })) as {
      name: string;
      version: string;
      repository?: { url?: string };
    };
    if (!osNames.includes(pkg.name) || pkg.repository?.url !== 'git+https://github.com/werg/chronolog-os.git' ||
        file !== pkg.name.replace('@chronolog/', 'chronolog-') + '-' + pkg.version + '.tgz') {
      throw Error('Wrong OS archive ' + file);
    }
    return {
      name: pkg.name,
      version: pkg.version,
      integrity: 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64'),
    };
  });
  return osCatalog(archives.sort((a, b) => osNames.indexOf(a.name) - osNames.indexOf(b.name)), source);
}

export async function verifyOS(
  archives: OsArchiveRecord[],
  pin: OsChannelPin | null | undefined,
  { fetcher = fetch, signal }: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ logId: string; source: string; sha256: string }> {
  if (!pin?.logId || !pin.logUrl) throw Error('Pin the independent Chronolog OS release log');
  const key = 'shell/chronolog-os/' + setId(normalize(archives));
  const snapshot = await readVerifiedReleaseChannel({
    logId: pin.logId,
    logUrl: pin.logUrl,
    viewName: 'channel/production',
    authPolicy: 'quorum',
  }, { keys: [key], fetcher, signal });
  const raw = snapshot.entries.get(key);
  const entry = raw && parseReleaseChannelEntry(raw);
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut.auth.kind !== 'quorum' || !entry || entry.revoked || !entry.commitSha) {
    throw Error('OS package set missing, stale or revoked');
  }
  const expected = osEntry(osCatalog(archives, entry.commitSha));
  const expectedUrl = expected.urls?.[0];
  if (!expectedUrl || entry.version !== expected.version || entry.sha256 !== expected.sha256 ||
      entry.urls?.length !== 1 || entry.urls[0] !== expectedUrl) {
    throw Error('OS catalog mismatch');
  }
  if (!expected.sha256) throw Error('OS catalog entry missing sha256');
  return { logId: pin.logId, source: entry.commitSha, sha256: expected.sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , dirArg, commitArg] = process.argv;
  if (!dirArg || !commitArg) throw Error('Usage: node scripts/os-release.ts <dir> <commit>');
  const catalog = buildOSCatalog(dirArg, commitArg);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'tag=os-set-' + setId(catalog.archives) + '\n');
  process.stdout.write(osBytes(catalog));
}
