import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReleaseArtifacts, type ReleaseManifest } from './release-composition.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

interface GitRefObject {
  type: string;
  sha: string;
}

interface GitRefResponse {
  ref: string;
  object: GitRefObject;
}

interface GitTagResponse {
  object: GitRefObject;
}

interface ReleaseResponse {
  tag_name: string;
  assets: Array<{ name: string }>;
}

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8')) as ReleaseManifest;
if (manifest.version !== pkg.version) throw new Error('The release manifest version must match package.json.');
if (process.argv[2] !== 'refs/heads/main') {
  throw new Error('The release ref must be refs/heads/main.');
}
const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (manifest.source_commit !== source || (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== source)) {
  throw new Error('The release manifest and workflow must identify the exact checked-out source commit.');
}
const tag = `source-${source}`;
verifyReleaseArtifacts(root, manifest, { requireSea: true });

// Callers may add generated metadata files after the ref; discovery is always last.
const files = [...manifest.artifacts.map(artifact => artifact.file), ...process.argv.slice(3), 'manifest.json'];
if (new Set(files).size !== files.length) throw new Error('Release asset names must be unique.');
for (const file of files) {
  if (file !== basename(file) || !/^[a-zA-Z0-9._-]+$/.test(file)) throw new Error(`Invalid release asset name: ${file}`);
  readFileSync(join(dist, file));
}

function api<T>(path: string, allowMissing: boolean = false): T | null {
  const result = spawnSync('gh', ['api', `repos/{owner}/{repo}/${path}`], { cwd: root, encoding: 'utf8' });
  if (result.status === 0) return JSON.parse(result.stdout) as T;
  if (allowMissing && /\(HTTP 404\)/.test(result.stderr)) return null;
  throw new Error(result.error?.message || result.stderr || `Unable to inspect ${path}.`);
}

function inspectTag(): string | null {
  const ref = api<GitRefResponse>(`git/ref/tags/${encodeURIComponent(tag)}`, true);
  if (!ref) return null;
  if (ref.ref !== `refs/tags/${tag}`) throw new Error('The inspected ref does not match the release tag.');
  let target = ref.object;
  const visited = new Set<string>();
  while (target.type === 'tag') {
    if (visited.has(target.sha)) throw new Error('The release tag contains a cycle.');
    visited.add(target.sha);
    const tagObj = api<GitTagResponse>(`git/tags/${target.sha}`);
    if (!tagObj) throw new Error(`Unable to inspect tag ${target.sha}.`);
    target = tagObj.object;
  }
  if (target.type !== 'commit' || target.sha !== source) {
    throw new Error('The release tag must point to the exact tested source commit; existing tags are never moved.');
  }
  return target.sha;
}

inspectTag();
const releasePath = `releases/tags/${encodeURIComponent(tag)}`;
let remote = api<ReleaseResponse>(releasePath, true);
if (!remote) {
  // --target creates a missing tag at this tested commit, never at the default branch.
  execFileSync('gh', ['release', 'create', tag, '--target', source, '--generate-notes', '--prerelease'], { cwd: root, stdio: 'inherit' });
  remote = api<ReleaseResponse>(releasePath);
}
if (!remote || remote.tag_name !== tag) throw new Error('The inspected release does not match the requested tag.');
if (!inspectTag()) throw new Error('The published release tag is missing.');

const existing = new Set(remote.assets.map(asset => asset.name));
const temporary = ownedTempDir('tendriller-release-');
try {
  // Check every existing name before uploading anything. Published bytes are immutable.
  for (const file of files.filter(file => existing.has(file))) {
    execFileSync('gh', ['release', 'download', tag, '--pattern', file, '--dir', temporary], { cwd: root, stdio: 'inherit' });
    if (!readFileSync(join(dist, file)).equals(readFileSync(join(temporary, file)))) {
      throw new Error(`Published release asset differs from the build: ${file}`);
    }
  }
  const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
  const uploadAsset = (file: string): void => {
    const localPath = join(dist, file);
    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = spawnSync('gh', ['release', 'upload', tag, localPath], { cwd: root, encoding: 'utf8' });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.status === 0) return;
      // GitHub's uploads.github.com edge can transiently return HTTP 404/5xx right after `gh release create`.
      const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      const transient = /\bHTTP (?:404|429|5\d\d)\b|already_exists/i.test(combined);
      if (!transient || attempt === 4) {
        throw new Error(result.error?.message || combined.trim() || `gh release upload failed for ${file} (exit ${result.status})`);
      }
      sleep(3000 * 2 ** (attempt - 1));
      const refreshed = api<ReleaseResponse>(releasePath, true);
      if (refreshed?.assets?.some(asset => asset.name === file)) {
        execFileSync('gh', ['release', 'download', tag, '--pattern', file, '--dir', temporary, '--clobber'], { cwd: root, stdio: 'inherit' });
        if (readFileSync(localPath).equals(readFileSync(join(temporary, file)))) return;
        throw new Error(`Published release asset differs from the build: ${file}`);
      }
    }
  };
  // Publish the manifest last so discovery follows successful upload of its complete graph.
  for (const file of files.filter(file => !existing.has(file))) {
    uploadAsset(file);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
console.log(`Verified immutable release ${tag} from ${source}: ${files.length} assets.`);
