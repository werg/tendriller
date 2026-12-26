#!/usr/bin/env node
// The build of the release production runs, for scripts/bench/paired.ts: its published packages,
// so it is measured as users get it and nothing is built again.
//
//   node scripts/bench/live-release.ts commit          print the commit production runs
//   node scripts/bench/live-release.ts fetch <dir>     <dir> a checkout of that commit: add its
//                                                       packages (dist/) and built service (server/public)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeploymentPath } from '../deployment-bundle.ts';

const PRODUCTION = 'https://tendriller.dev';
/** The release assets the bench reads: the packages it installs and the deployed build. */
const ROLES = ['deployment', 'engine', 'sdk', 'kit', 'tools'];

async function download(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw Error(`HTTP ${response.status} from ${url}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

interface ReleaseManifest {
  source_commit: string;
  version: string;
  artifacts: Array<{ role: string; file: string; sha256: string }>;
}

const [command, directory] = process.argv.slice(2);
if (command === 'commit') {
  const readiness = JSON.parse(String(await download(`${PRODUCTION}/api/readiness`))) as { build?: { sourceCommit?: string } };
  const commit = readiness.build?.sourceCommit ?? '';
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw Error(`${PRODUCTION} does not name the commit it runs: ${commit}`);
  console.log(commit);
} else if (command === 'fetch' && directory) {
  const root = resolve(directory);
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const base = `https://github.com/werg/tendriller/releases/download/source-${commit}`;
  const manifest = JSON.parse(String(await download(`${base}/manifest.json`))) as ReleaseManifest;
  if (manifest.source_commit !== commit) throw Error(`The release at ${base} is of ${manifest.source_commit}, not ${commit}`);
  await mkdir(join(root, 'dist'), { recursive: true });
  for (const role of ROLES) {
    const artifact = manifest.artifacts.find((item) => item.role === role);
    if (!artifact || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(artifact.file)) throw Error(`The release has no ${role} package`);
    const bytes = await download(`${base}/${artifact.file}`);
    if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw Error(`${artifact.file} is not the bytes the release names`);
    await writeFile(join(root, 'dist', artifact.file), bytes);
  }
  const archive = join(root, 'dist/tendriller-deployment.tgz');
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim().split('\n');
  if (!entries.every(isDeploymentPath)) throw Error('The deployment holds a path outside the release');
  execFileSync('tar', ['-xzf', archive, '-C', root]);
  // Fetch any npm-pinned @chronolog archives the live release needs so bench/run.ts can install
  // the exact live version even without running `npm ci` in the live checkout.
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const specs = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
  for (const name of ['peer-session', 'pack']) {
    const spec = specs[`@chronolog/${name}`];
    if (typeof spec !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(spec)) continue;
    const tgz = await download(`https://registry.npmjs.org/@chronolog/${name}/-/${name}-${spec}.tgz`);
    await writeFile(join(root, 'dist', `chronolog-${name}-${spec}.tgz`), tgz);
  }
  const proof = JSON.parse(await readFile(join(root, 'dist/engine/provenance.json'), 'utf8')) as { source: string };
  console.log(`live release ${commit}: ${manifest.version}, engine built from ${proof.source}`);
} else {
  throw Error('usage: node scripts/bench/live-release.ts commit | fetch <checkout>');
}
