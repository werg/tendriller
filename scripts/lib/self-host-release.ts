// A release directory for self-host tests, made from this checkout's build output: a manifest and a
// sealed deployment, as `tendril host --artifacts` reads them. `edit` may change the engine first.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ARCHIVE_METADATA } from '../archive-metadata.ts';

const root = resolve(import.meta.dirname, '../..');
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export interface MakeSelfHostReleaseOptions {
  directory: string;
  commit: string;
  edit?: (engine: string) => void;
}

export interface SelfHostRelease {
  commit: string;
  artifacts: string;
  runtime: string;
}

interface ProvenanceManifest {
  source?: string;
  dirty?: boolean;
  files: Record<string, string>;
}

export function makeSelfHostRelease({ directory, commit, edit }: MakeSelfHostReleaseOptions): SelfHostRelease {
  const work = join(directory, `work-${commit.slice(0, 8)}`);
  const out = join(directory, commit);
  const engine = join(work, 'dist/engine');
  mkdirSync(out, { recursive: true });
  cpSync(join(root, 'dist/engine'), engine, { recursive: true });
  const { id } = JSON.parse(readFileSync(join(root, 'dist/runtime/assets/manifest.json'), 'utf8')) as { id: string };
  const runtimes = join(root, 'server/public/_tendril/runtime');
  const earlier = new Set(readdirSync(runtimes).filter(name => name !== id).map(name => join(runtimes, name)));
  // Guides and the Home bundle are plain files the host only stores: leaving them out makes a release in a second
  const skipped = new Set([...earlier, ...['docs', 'legal', 'downloads', 'verify', '_tendril/home-bundle'].map(path => join(root, 'server/public', path))]);
  cpSync(join(root, 'server/public'), join(work, 'server/public'), { recursive: true, filter: source => !skipped.has(source) });
  edit?.(engine);
  const proof = JSON.parse(readFileSync(join(engine, 'provenance.json'), 'utf8')) as ProvenanceManifest;
  Object.assign(proof, { source: commit, dirty: false, files: Object.fromEntries(Object.keys(proof.files).map(file => [file, digest(readFileSync(join(engine, file)))])) });
  writeFileSync(join(engine, 'provenance.json'), JSON.stringify(proof));
  const file = 'tendriller-deployment.tgz';
  execFileSync('tar', [...ARCHIVE_METADATA, '-I', 'gzip -1', '-cf', join(out, file), '-C', work, 'dist', 'server']);
  const bytes = readFileSync(join(out, file));
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ source_commit: commit, version: '0.0.0-test', artifacts: [{ role: 'deployment', file, size: bytes.length, sha256: digest(bytes) }] }));
  return { commit, artifacts: out, runtime: id };
}

/** Append one account migration to a built engine. */
export function addAccountMigration(engine: string, name: string, statements: string[]): void {
  const path = join(engine, 'self-host.mjs');
  const source = readFileSync(path, 'utf8');
  const end = source.lastIndexOf('] }]);');
  if (end < 0) throw Error('self-host.mjs has another shape');
  writeFileSync(path, `${source.slice(0, end + 3)}, ${JSON.stringify({ name, statements })}${source.slice(end + 3)}`);
}
