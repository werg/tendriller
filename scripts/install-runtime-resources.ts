// Install the exact content-addressed dependencies of a built runtime manifest.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { execFile, type ExecException } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { RUNTIME_RESOURCES, TINYASR_PACK_CATALOG } from '../runtime/resources.ts';
import { verifyRuntimeManifest, type RuntimeManifest } from './runtime-manifest.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

const root = resolve(import.meta.dirname, '..');
const run = promisify(execFile);
export const DEFAULT_SPEECH_CACHE_DIR = process.env.TENDRIL_SPEECH_CACHE
  || join(homedir(), '.cache', 'tendriller-e2e', 'speech-4.0.0');

export type RuntimeResourceEntry = (typeof RUNTIME_RESOURCES)[number] & { etag?: string; size?: number };

export function declaredRuntimeResources(manifest: RuntimeManifest, registry: readonly RuntimeResourceEntry[] = RUNTIME_RESOURCES): RuntimeResourceEntry[] {
  verifyRuntimeManifest(manifest);
  const declaredList = manifest.resources as Array<{ url: string; sha256: string; type: string }>;
  if (!Array.isArray(declaredList) || declaredList.length !== registry.length) {
    throw Error('Runtime resource registry does not match the built manifest');
  }
  const resources = new Map<string, RuntimeResourceEntry>();
  for (const resource of registry) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(resource.name) || !/^[a-f0-9]{64}$/.test(resource.sha256) ||
        resource.url !== `_tendril/assets/${resource.sha256}/${resource.name}` ||
        typeof resource.type !== 'string' || !resource.type || new URL(resource.source).protocol !== 'https:' ||
        resources.has(resource.url)) {
      throw Error('Invalid or duplicate runtime resource registry entry');
    }
    resources.set(resource.url, resource);
  }
  return declaredList.map(declared => {
    const resource = resources.get(declared.url);
    if (!resource || resource.sha256 !== declared.sha256 || resource.type !== declared.type) {
      throw Error(`Runtime resource registry does not match the built manifest: ${declared.url}`);
    }
    resources.delete(declared.url);
    return resource;
  });
}

export interface UploadRuntimeFileOptions {
  bucket: string;
  key: string;
  path: string;
  type: string;
  remote?: boolean;
  configPath?: string;
  jurisdiction?: string;
  persistTo?: string;
}

export async function uploadRuntimeFile({ bucket, key, path, type, remote = false, configPath, jurisdiction, persistTo }: UploadRuntimeFileOptions): Promise<void> {
  if (!/^[a-z0-9-]+$/.test(bucket ?? '')) throw Error('Pass an R2 bucket name');
  const args = [
    join(root, 'node_modules/wrangler/bin/wrangler.js'), 'r2', 'object', 'put',
    `${bucket}/${key}`, '--file', path, '--content-type', type,
    '--cache-control', 'public, max-age=31536000, immutable', remote ? '--remote' : '--local',
    ...(configPath ? ['--config', configPath] : []), ...(jurisdiction ? ['--jurisdiction', jurisdiction] : []),
    // A local store elsewhere than .wrangler/state (the e2e server's own state directory)
    ...(!remote && persistTo ? ['--persist-to', persistTo] : []),
  ];
  for (let attempt = 1; ; attempt++) {
    try {
      await run(process.execPath, args, { cwd: root });
      return;
    } catch (error) {
      const stderr = String((error as ExecException).stderr ?? '');
      const retryableRemote = remote && / - (?:429|50[0234]):|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|fetch failed/.test(stderr);
      // wrangler reaches its local store over a socket too
      const retryableLocal = !remote && /statusCode = 500|Unspecified error|SQLITE_BUSY|EBUSY|fetch failed|Network connection lost/.test(stderr);
      if (attempt === 4 || (!retryableRemote && !retryableLocal)) throw error;
      console.warn(`Retrying immutable upload for ${key} after an R2 error (${attempt}/3)`);
      await delay((remote ? 1000 : 250) * 2 ** (attempt - 1));
    }
  }
}

function matchesIntegrity(bytes: Buffer, resource: RuntimeResourceEntry): boolean {
  if (createHash('sha256').update(bytes).digest('hex') !== resource.sha256) return false;
  if (resource.etag && (bytes.length !== resource.size || createHash('md5').update(bytes).digest('hex') !== resource.etag)) return false;
  return true;
}

export interface InstallRuntimeResourcesOptions {
  bucket: string;
  manifest: RuntimeManifest;
  registry?: readonly RuntimeResourceEntry[];
  remote?: boolean;
  configPath?: string;
  jurisdiction?: string;
  cacheDir?: string;
  fetcher?: typeof fetch;
  upload?: typeof uploadRuntimeFile;
  needed?: (key: string) => boolean;
}

export async function installRuntimeResources({
  bucket,
  manifest,
  registry = RUNTIME_RESOURCES,
  remote = false,
  configPath,
  jurisdiction,
  cacheDir,
  fetcher = fetch,
  upload = uploadRuntimeFile,
  needed = () => true,
}: InstallRuntimeResourcesOptions): Promise<number> {
  if (!/^[a-z0-9-]+$/.test(bucket ?? '')) throw Error('Pass an R2 bucket name');
  const resources = declaredRuntimeResources(manifest, registry).filter(resource => needed(resource.url.slice('_tendril/'.length)));
  if (!resources.length) return 0;
  const directory = cacheDir ? resolve(cacheDir) : ownedTempDir('tendriller-resources-');
  if (cacheDir) await mkdir(directory, { recursive: true });
  try {
    for (const resource of resources) {
      const target = join(directory, resource.name);
      let bytes: Buffer | undefined;
      if (cacheDir) {
        try {
          const cached = await readFile(target);
          if (matchesIntegrity(cached, resource)) bytes = cached;
        } catch { /* download below */ }
      }
      if (!bytes) {
        const response = await fetcher(resource.source);
        if (!response.ok) throw Error(`${resource.name}: HTTP ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
        if (!matchesIntegrity(bytes, resource)) throw Error(`${resource.name}: integrity mismatch`);
        if (cacheDir) {
          const temp = `${target}.${process.pid}.tmp`;
          await writeFile(temp, bytes);
          await rename(temp, target);
        } else {
          await writeFile(target, bytes);
        }
      }
      await upload({ bucket, key: resource.url.slice('_tendril/'.length), path: target, type: resource.type, remote, configPath, jurisdiction });
    }
    return resources.length;
  } finally {
    if (!cacheDir) await rm(directory, { recursive: true, force: true });
  }
}

/** Ensure pinned speech/runtime resources are seeded in local Wrangler R2 (fast-pathed when already installed). */
export async function ensureLocalRuntimeResources({
  bucket = 'tendriller-local-files',
  manifestPath = join(root, 'dist/runtime/assets/manifest.json'),
  configPath = join(root, 'server/wrangler.jsonc'),
  cacheDir = DEFAULT_SPEECH_CACHE_DIR,
  stateDir = join(root, 'server/.wrangler/state/v3/r2'),
  fetcher = fetch,
  upload = uploadRuntimeFile,
}: {
  bucket?: string;
  manifestPath?: string;
  configPath?: string;
  cacheDir?: string;
  stateDir?: string;
  fetcher?: typeof fetch;
  upload?: typeof uploadRuntimeFile;
} = {}): Promise<{ installed: number; total: number }> {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as RuntimeManifest;
  const declared = declaredRuntimeResources(manifest);
  const stampPath = join(stateDir, `${bucket}.runtime-resources.json`);
  const wanted = Object.fromEntries(declared.map(r => [r.url.slice('_tendril/'.length), r.sha256]));
  let installed: Record<string, string> = {};
  try {
    const raw = JSON.parse(await readFile(stampPath, 'utf8')) as unknown;
    if (raw && typeof raw === 'object') installed = raw as Record<string, string>;
  } catch { /* not seeded yet */ }
  const missing = declared.filter(r => installed[r.url.slice('_tendril/'.length)] !== r.sha256);
  if (!missing.length) return { installed: 0, total: declared.length };
  const missingKeys = new Set(missing.map(r => r.url.slice('_tendril/'.length)));
  const count = await installRuntimeResources({
    bucket,
    manifest,
    remote: false,
    configPath,
    cacheDir,
    fetcher,
    upload,
    needed: key => missingKeys.has(key),
  });
  await mkdir(stateDir, { recursive: true });
  await writeFile(stampPath, JSON.stringify({ ...installed, ...wanted }, null, 2) + '\n');
  return { installed: count, total: declared.length };
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      remote: { type: 'boolean', default: false },
      config: { type: 'string' },
      manifest: { type: 'string', default: join(root, 'dist/runtime/assets/manifest.json') },
      'tinyasr-packs': { type: 'string' },
    },
  });
  const [bucket] = positionals;
  if (positionals.length !== 1 || !bucket) throw Error('Usage: node scripts/install-runtime-resources.ts <bucket> [--remote] [--config <config>] [--manifest <manifest>] [--tinyasr-packs <id1,id2|all>]');
  const count = await installRuntimeResources({
    bucket,
    manifest: JSON.parse(await readFile(values.manifest, 'utf8')) as RuntimeManifest,
    remote: values.remote,
    configPath: values.config ? resolve(values.config) : undefined,
  });
  let extraCount = 0;
  if (values['tinyasr-packs']) {
    const raw = values['tinyasr-packs'].trim();
    const selected = raw === 'all'
      ? TINYASR_PACK_CATALOG.filter(p => !p.hosted)
      : raw.split(',').map(s => s.trim()).filter(Boolean).map(id => {
          const hit = TINYASR_PACK_CATALOG.find(p => p.id === id);
          if (!hit) throw Error(`Unknown TinyASR language pack "${id}". Available: ${TINYASR_PACK_CATALOG.map(p => p.id).join(', ')}`);
          return hit;
        }).filter(p => !p.hosted);
    const directory = ownedTempDir('tendriller-tinyasr-packs-');
    try {
      for (const pack of selected) {
        const res = await fetch(pack.source);
        if (!res.ok) throw Error(`${pack.file}: HTTP ${res.status}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length !== pack.size || createHash('sha256').update(bytes).digest('hex') !== pack.sha256) {
          throw Error(`${pack.file}: integrity mismatch`);
        }
        const target = join(directory, pack.file);
        await writeFile(target, bytes);
        await uploadRuntimeFile({
          bucket,
          key: pack.url.slice('_tendril/'.length),
          path: target,
          type: 'application/octet-stream',
          remote: values.remote,
          configPath: values.config ? resolve(values.config) : undefined,
        });
        extraCount++;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  console.log(`Installed ${count} immutable runtime resources${extraCount ? ` + ${extraCount} extra TinyASR pack(s)` : ''}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
