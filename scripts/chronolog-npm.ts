import { npmEntries, packages, nameOf } from '../contract/release-manifest.ts';
export { npmEntries };
// The same ordered set that Chronolog publishes. Relay-only builds are test evidence.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface ChronologNpmManifest {
  format: 'chronolog-npm-release/v1';
  source_commit: string;
  version: string;
  artifacts: Array<{ name: string; sha256: string }>;
}

export interface ChannelReleaseRow {
  revoked?: boolean;
  commitSha: string;
  version: string;
  sha256: string;
  urls?: string[];
}

export function npmManifest(root: string, commit: string): ChronologNpmManifest {
  let version: string | undefined;
  let tree: string | undefined;
  const artifacts = packages.map((id: string) => {
    const dir = join(root, id === 'pack' || id === 'peer-session' ? id :
      'standalone/' + (id === 'chronolog-db' ? 'sqlite-cas' : id));
    const files = readdirSync(dir).filter(file => file.endsWith('.tgz'));
    const archiveFile = files[0];
    if (files.length !== 1 || !archiveFile) throw Error('Expected one archive for ' + id);
    const bytes = readFileSync(join(dir, archiveFile));
    const json = (file: string): Record<string, unknown> =>
      JSON.parse(execFileSync('tar', ['-xzOf', '-', 'package/' + file], { input: bytes, maxBuffer: 8 << 20 }).toString('utf8')) as Record<string, unknown>;
    const pkg = json('package.json');
    const proof = json('provenance.json');
    version ??= pkg.version as string;
    tree ??= proof.sourceTree as string;
    if (pkg.name !== nameOf(id) || pkg.version !== version || proof.source !== commit ||
        proof.repository !== 'werg/chronolog' || proof.dirty !== false ||
        !/^[a-f0-9]{40}$/u.test(tree) || proof.sourceTree !== tree) throw Error('Wrong build for ' + id);
    return { name: pkg.name as string, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const result: ChronologNpmManifest = {
    format: 'chronolog-npm-release/v1',
    source_commit: commit,
    version: version ?? '',
    artifacts,
  };
  npmEntries(result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , rootArg, commitArg] = process.argv;
  if (!rootArg || !commitArg) throw Error('Usage: node scripts/chronolog-npm.ts <root> <commit>');
  console.log(JSON.stringify(npmManifest(rootArg, commitArg), null, 2));
}

export const npmKeys: string[] = packages.map((id: string) => 'shell/' + nameOf(id).replace('@chronolog/', 'chronolog-') + '/npm');

export function npmFromChannel(rows: Map<string, ChannelReleaseRow>): ChronologNpmManifest {
  const firstKey = npmKeys[0];
  const first = firstKey ? rows.get(firstKey) : undefined;
  const manifest: ChronologNpmManifest = {
    format: 'chronolog-npm-release/v1',
    source_commit: first?.commitSha ?? '',
    version: first?.version ?? '',
    artifacts: packages.map((id: string, i: number) => {
      const key = npmKeys[i];
      return { name: nameOf(id), sha256: (key ? rows.get(key)?.sha256 : undefined) ?? '' };
    }),
  };
  for (const entry of npmEntries(manifest)) {
    const actual = rows.get(entry.key);
    const expectedUrl = entry.urls?.[0];
    if (!actual || actual.revoked || actual.commitSha !== entry.commitSha || actual.version !== entry.version ||
        !expectedUrl || !actual.urls?.includes(expectedUrl)) throw Error('Inconsistent Chronolog release at ' + entry.key);
  }
  return manifest;
}
