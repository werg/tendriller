#!/usr/bin/env node
// Fetch the artifacts too large to keep in git (test/artifacts/external.json) into
// test/artifacts/external/, where package.json's `file:` dependencies find them. Run it before
// `npm ci` (CI does, through .github/actions/external-artifacts).
//
// Each entry is `{ name, file, url, sha256 }`. A download lands in a cache directory first
// (TENDRILLER_ARTIFACT_CACHE, else $XDG_CACHE_HOME/tendriller-artifacts, else
// ~/.cache/tendriller-artifacts) as `<sha256>.tgz`, and is used only when its SHA-256 matches the
// manifest. A mismatch, a failed download or no network fails the run: nothing is skipped, and
// `npm ci` would refuse the missing file anyway (the lockfile pins its integrity too).
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = join(ROOT, 'test/artifacts/external.json');
const TARGET = join(ROOT, 'test/artifacts/external');
const SHA256 = /^[0-9a-f]{64}$/u;
const FILE = /^[A-Za-z0-9._-]+\.tgz$/u;

export interface ExternalArtifactEntry {
  name: string;
  file: string;
  url: string;
  sha256: string;
}

export interface FetchArtifactsOptions {
  manifest?: string;
  target?: string;
  cache?: string;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TENDRILLER_ARTIFACT_CACHE) return resolve(env.TENDRILLER_ARTIFACT_CACHE);
  return join(env.XDG_CACHE_HOME ? resolve(env.XDG_CACHE_HOME) : join(homedir(), '.cache'), 'tendriller-artifacts');
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'ARTIFACT_FETCH_FAILED' });
}

/** The manifest's entries, checked: each names a file, an https URL and a SHA-256. */
export async function readManifest(path: string = MANIFEST): Promise<ExternalArtifactEntry[]> {
  const entries = JSON.parse(await readFile(path, 'utf8')) as unknown;
  if (!Array.isArray(entries)) fail(`${path}: expected a list of { name, file, url, sha256 }`);
  for (const e of entries) {
    const rec = e as Partial<ExternalArtifactEntry> | null;
    if (typeof rec?.name !== 'string' || !FILE.test(rec?.file ?? '') || !SHA256.test(rec?.sha256 ?? '') || !/^https:\/\//u.test(rec?.url ?? '')) {
      fail(`${path}: malformed entry ${JSON.stringify(e)}`);
    }
  }
  return entries as ExternalArtifactEntry[];
}

/** The cached copy of `entry`, downloaded when absent or wrong; its SHA-256 always checked. */
async function cachedArtifact(entry: ExternalArtifactEntry, cache: string = cacheDir(), fetchImpl: typeof fetch = fetch): Promise<string> {
  const path = join(cache, `${entry.sha256}.tgz`);
  if (existsSync(path)) {
    if (await sha256Of(path) === entry.sha256) return path;
    await rm(path, { force: true }); // a corrupt or truncated copy: fetch it again
  }
  await mkdir(cache, { recursive: true });
  let response: Response;
  try {
    response = await fetchImpl(entry.url, { redirect: 'follow' });
  } catch (error) {
    const err = error as Error & { cause?: NodeJS.ErrnoException };
    fail(`${entry.name}: cannot download ${entry.url} (${err?.cause?.code ?? err?.message ?? String(error)}). Connect to the network, or put the file at ${path}.`);
  }
  if (!response.ok) fail(`${entry.name}: ${entry.url} answered ${response.status}`);
  const partial = `${path}.${process.pid}.partial`;
  try {
    await writeFile(partial, new Uint8Array(await response.arrayBuffer()));
    const got = await sha256Of(partial);
    if (got !== entry.sha256) fail(`${entry.name}: ${entry.url} has SHA-256 ${got}, the manifest pins ${entry.sha256}. Refusing it.`);
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
  return path;
}

/** Put every manifest entry at test/artifacts/external/<file>, verified. */
export async function fetchArtifacts({ manifest = MANIFEST, target = TARGET, cache = cacheDir(), fetchImpl = fetch, log = console.log }: FetchArtifactsOptions = {}): Promise<string[]> {
  const placed: string[] = [];
  for (const entry of await readManifest(manifest)) {
    const dest = join(target, entry.file);
    if (existsSync(dest) && await sha256Of(dest) === entry.sha256) {
      placed.push(dest);
      continue;
    }
    const source = await cachedArtifact(entry, cache, fetchImpl);
    await mkdir(target, { recursive: true });
    await copyFile(source, `${dest}.partial`);
    await rename(`${dest}.partial`, dest);
    if (await sha256Of(dest) !== entry.sha256) fail(`${entry.name}: ${dest} does not match its SHA-256 after copying`);
    log(`${entry.name}: ${dest} (sha256 ${entry.sha256.slice(0, 12)}...)`);
    placed.push(dest);
  }
  return placed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  fetchArtifacts().catch((error: unknown) => {
    console.error(`fetch-artifacts: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
