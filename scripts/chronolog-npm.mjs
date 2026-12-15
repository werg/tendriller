// The same ordered set that Chronolog publishes. Relay-only builds are test evidence.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packages = ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog',
  'kernel', 'chronolog-db', 'materializer', 'derivations'];
const nameOf = id => id === 'chronolog-db' ? id : '@chronolog/' + id;

export function npmEntries({ source_commit: commitSha, version, artifacts }) {
  if (typeof commitSha !== 'string' || !/^[a-f0-9]{40}$/u.test(commitSha) ||
      typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version) ||
      !Array.isArray(artifacts) || artifacts.length !== packages.length) throw Error('Invalid Chronolog package set');
  return packages.map((id, i) => {
    const { name, sha256 } = artifacts[i] ?? {};
    if (name !== nameOf(id) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256))
      throw Error('Invalid Chronolog package ' + id);
    return { key: 'shell/' + name.replace('@chronolog/', 'chronolog-') + '/npm', commitSha, version, sha256,
      urls: ['https://registry.npmjs.org/' + name + '/-/' + id + '-' + version + '.tgz'] };
  });
}

export function npmManifest(root, commit) {
  let version, tree;
  const artifacts = packages.map(id => {
    const dir = join(root, id === 'pack' || id === 'peer-session' ? id :
      'standalone/' + (id === 'chronolog-db' ? 'sqlite-cas' : id));
    const files = readdirSync(dir).filter(file => file.endsWith('.tgz'));
    if (files.length !== 1) throw Error('Expected one archive for ' + id);
    const bytes = readFileSync(join(dir, files[0]));
    const json = file => JSON.parse(execFileSync('tar', ['-xzOf', '-', 'package/' + file], { input: bytes, maxBuffer: 8 << 20 }));
    const pkg = json('package.json');
    const proof = json('provenance.json');
    version ??= pkg.version;
    tree ??= proof.sourceTree;
    if (pkg.name !== nameOf(id) || pkg.version !== version || proof.source !== commit ||
        proof.repository !== 'werg/chronolog' || proof.dirty !== false ||
        !/^[a-f0-9]{40}$/u.test(tree) || proof.sourceTree !== tree) throw Error('Wrong build for ' + id);
    return { name: pkg.name, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const result = { format: 'chronolog-npm-release/v1', source_commit: commit, version, artifacts };
  npmEntries(result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(npmManifest(process.argv[2], process.argv[3]), null, 2));

export const npmKeys = packages.map(id => 'shell/' + nameOf(id).replace('@chronolog/', 'chronolog-') + '/npm');

export function npmFromChannel(rows) {
  const first = rows.get(npmKeys[0]);
  const manifest = { format: 'chronolog-npm-release/v1', source_commit: first?.commitSha, version: first?.version,
    artifacts: packages.map((id, i) => ({ name: nameOf(id), sha256: rows.get(npmKeys[i])?.sha256 })) };
  for (const entry of npmEntries(manifest)) {
    const actual = rows.get(entry.key);
    if (actual.revoked || actual.commitSha !== entry.commitSha || actual.version !== entry.version ||
        !actual.urls?.includes(entry.urls[0])) throw Error('Inconsistent Chronolog release at ' + entry.key);
  }
  return manifest;
}
