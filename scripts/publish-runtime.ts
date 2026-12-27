// Retain a complete immutable runtime graph in FILES before deploying its service.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { verifyRuntimeManifest, type RuntimeManifest } from './runtime-manifest.ts';
import { declaredRuntimeResources, installRuntimeResources, uploadRuntimeFile, type RuntimeResourceEntry } from './install-runtime-resources.ts';

const root = resolve(import.meta.dirname, '..');

interface WranglerR2Binding {
  binding: string;
  bucket_name?: string;
  jurisdiction?: string;
}

interface WranglerConfig {
  account_id?: string;
  vars?: { CLOUDFLARE_ACCOUNT_ID?: string };
  r2_buckets?: WranglerR2Binding[];
}

export interface R2ListedObject {
  key: string;
  size: number;
  etag: string;
  http_metadata?: { contentType?: string };
}

export interface ListRetainedObjectsInput {
  config: WranglerConfig;
  configPath: string;
  bucket: string;
  prefixes: string[];
  jurisdiction?: string;
}

export interface PublishRuntimeOptions {
  configPath: string;
  directory?: string;
  registry?: readonly RuntimeResourceEntry[];
  fetcher?: typeof fetch;
  upload?: typeof uploadRuntimeFile;
  list?: (input: ListRetainedObjectsInput) => Promise<Map<string, R2ListedObject>>;
}

export async function publishRuntime({
  configPath,
  directory = join(root, 'dist/runtime/assets'),
  registry,
  fetcher,
  upload = uploadRuntimeFile,
  list = listRetainedObjects,
}: PublishRuntimeOptions): Promise<{ id: string; files: number; resources: number }> {
  configPath = resolve(configPath);
  directory = resolve(directory);
  const { experimental_readRawConfig } = createRequire(import.meta.url)('wrangler') as {
    experimental_readRawConfig(opts: { config: string }): { rawConfig: WranglerConfig };
  };
  const { rawConfig: config } = experimental_readRawConfig({ config: configPath });
  const binding = config.r2_buckets?.find(item => item.binding === 'FILES');
  const bucket = binding?.bucket_name;
  if (!bucket) throw Error('The selected deployment has no FILES bucket.');
  const manifest = verifyRuntimeManifest(JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as RuntimeManifest);
  const paths = new Set(['manifest.json']);
  const assets = manifest.assets as Array<{ path: string; sha256: string; type: string }>;
  const files = assets.map(file => {
    const path = resolve(directory, file.path);
    if (!path.startsWith(directory + '/') || paths.has(file.path)) throw Error('Unsafe or duplicate runtime asset path.');
    paths.add(file.path);
    const bytes = readFileSync(path);
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw Error(`Runtime integrity check failed: ${file.path}`);
    return {
      key: `runtime/${manifest.id}/${file.path}`,
      path,
      type: file.type,
      size: bytes.length,
      etag: createHash('md5').update(bytes).digest('hex'),
    };
  });
  const dependencies = declaredRuntimeResources(manifest, registry);
  const manifestPath = join(directory, 'manifest.json');
  const manifestBytes = readFileSync(manifestPath);
  const marker = {
    key: `runtime/${manifest.id}/manifest.json`,
    path: manifestPath,
    type: 'application/json',
    size: manifestBytes.length,
    etag: createHash('md5').update(manifestBytes).digest('hex'),
  };
  const destination = { bucket, remote: true, configPath, jurisdiction: binding.jurisdiction };
  const prefixes = [`runtime/${manifest.id}/`, ...dependencies.map(resource => resource.url.slice('_tendril/'.length))];
  const retained = await list({ config, ...destination, prefixes });
  const missing = (file: { key: string; type: string; size?: number; etag?: string }): boolean => {
    const object = retained.get(file.key);
    return !object || object.http_metadata?.contentType !== file.type
      || !file.etag || object.size !== file.size || object.etag !== file.etag;
  };
  // Compare the actual single-PUT ETag and length with the expected bytes.
  // Resource source bytes still require SHA-256 verification on upload.
  const neededResources = new Set(dependencies
    .map(resource => ({ ...resource, key: resource.url.slice('_tendril/'.length) }))
    .filter(missing).map(resource => resource.key));
  const resources = await installRuntimeResources({
    ...destination,
    manifest,
    registry,
    fetcher,
    upload,
    needed: key => neededResources.has(key),
  });
  let uploaded = 0;
  for (const file of files.filter(missing)) { await upload({ ...destination, ...file }); uploaded++; }
  // Publish the manifest only after every declared file and dependency exists.
  if (missing(marker)) { await upload({ ...destination, ...marker }); uploaded++; }
  return { id: manifest.id, files: uploaded, resources };
}

async function listRetainedObjects({ config, configPath, bucket, prefixes, jurisdiction }: ListRetainedObjectsInput): Promise<Map<string, R2ListedObject>> {
  const wrangler = <T>(...args: string[]): T => JSON.parse(execFileSync(
    process.execPath,
    [join(root, 'node_modules/wrangler/bin/wrangler.js'), ...args, '--json', '--config', configPath],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )) as T;
  let account = config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID || config.vars?.CLOUDFLARE_ACCOUNT_ID;
  if (!account) {
    const accounts = wrangler<{ accounts?: Array<{ id: string }> }>('whoami').accounts;
    if (accounts?.length === 1) account = accounts[0]?.id;
  }
  if (!/^[a-f0-9]{32}$/.test(account ?? '')) throw Error('Select the Cloudflare account for the FILES bucket.');
  const credential = wrangler<{ token?: string; key?: string; email?: string }>('auth', 'token');
  const headers: Record<string, string> = credential.token
    ? { Authorization: `Bearer ${credential.token}` }
    : { 'X-Auth-Key': credential.key ?? '', 'X-Auth-Email': credential.email ?? '' };
  if (Object.values(headers).some(value => !value)) throw Error('Wrangler did not return R2 API credentials.');
  if (jurisdiction) headers['cf-r2-jurisdiction'] = jurisdiction;
  const retained = new Map<string, R2ListedObject>();
  await Promise.all(prefixes.map(async prefix => {
    const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects`);
    url.searchParams.set('prefix', prefix);
    do {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error(`Could not list immutable R2 objects (HTTP ${response.status})`);
      const body = (await response.json()) as {
        success?: boolean;
        result?: R2ListedObject[];
        result_info?: { is_truncated?: boolean; cursor?: string };
      };
      if (!body.success || !Array.isArray(body.result)) throw Error('Invalid immutable R2 listing response');
      for (const entry of body.result) retained.set(entry.key, entry);
      if (!body.result_info?.is_truncated) break;
      const cursor = body.result_info.cursor;
      if (!cursor || cursor === url.searchParams.get('cursor')) throw Error('Invalid immutable R2 list cursor');
      url.searchParams.set('cursor', cursor);
    } while (true);
  }));
  return retained;
}

async function runBounded<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      if (item !== undefined) await task(item);
    }
  });
  await Promise.all(workers);
}

export interface DeclaredDesktopAsset {
  name: string;
  sha256: string;
  key: string;
  path: string;
  type: string;
  size: number;
  etag: string;
}

/** Resolve and SHA-256-verify the externalized desktop JSON assets declared in the built kit. */
export async function declaredDesktopAssets({
  manifestPath = join(root, 'dist/kit/templates/desktop/desktop-assets.mjs'),
  sourceDir = join(root, 'docs/tutorial/templates/desktop-assets'),
}: { manifestPath?: string; sourceDir?: string } = {}): Promise<DeclaredDesktopAsset[]> {
  if (!existsSync(manifestPath)) return [];
  const mod = (await import(`${pathToFileURL(resolve(manifestPath)).href}?v=${Date.now()}`)) as {
    EXTERNAL_DESKTOP_ASSETS?: Record<string, { sha256?: string; size?: number; etag?: string }>;
  };
  const entries = mod.EXTERNAL_DESKTOP_ASSETS;
  if (!entries || typeof entries !== 'object') return [];
  const files: DeclaredDesktopAsset[] = [];
  for (const [name, meta] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/u.test(name) || !/^[a-f0-9]{64}$/u.test(meta?.sha256 ?? '')) {
      throw Error(`Invalid external desktop asset entry: ${name}`);
    }
    const path = resolve(sourceDir, name);
    if (!path.startsWith(resolve(sourceDir) + '/')) throw Error(`Unsafe desktop asset path: ${name}`);
    const bytes = readFileSync(path);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = createHash('md5').update(bytes).digest('hex');
    if (sha256 !== meta.sha256 || bytes.length !== meta.size || (meta.etag && etag !== meta.etag)) {
      throw Error(`Desktop asset integrity check failed: ${name}`);
    }
    files.push({
      name,
      sha256,
      key: `assets/${sha256}/${name}`,
      path,
      type: 'application/json',
      size: bytes.length,
      etag,
    });
  }
  return files;
}

/** Retain all content-addressed external desktop assets (Freedoom, NetHack, Chess, 40 Puzzles) in R2. */
export async function publishDesktopAssets({
  configPath,
  manifestPath = join(root, 'dist/kit/templates/desktop/desktop-assets.mjs'),
  sourceDir = join(root, 'docs/tutorial/templates/desktop-assets'),
  upload = uploadRuntimeFile,
  list = listRetainedObjects,
  concurrency = 6,
}: {
  configPath: string;
  manifestPath?: string;
  sourceDir?: string;
  upload?: typeof uploadRuntimeFile;
  list?: (input: ListRetainedObjectsInput) => Promise<Map<string, R2ListedObject>>;
  concurrency?: number;
}): Promise<{ total: number; uploaded: number }> {
  const files = await declaredDesktopAssets({ manifestPath, sourceDir });
  if (!files.length) return { total: 0, uploaded: 0 };
  configPath = resolve(configPath);
  const { experimental_readRawConfig } = createRequire(import.meta.url)('wrangler') as {
    experimental_readRawConfig(opts: { config: string }): { rawConfig: WranglerConfig };
  };
  const { rawConfig: config } = experimental_readRawConfig({ config: configPath });
  const binding = config.r2_buckets?.find(entry => entry.binding === 'FILES');
  const bucket = binding?.bucket_name;
  if (!bucket) throw Error('The selected deployment has no FILES bucket.');
  const destination = { bucket, remote: true, configPath, jurisdiction: binding.jurisdiction };
  const retained = await list({ config, ...destination, prefixes: ['assets/'] });
  const missing = files.filter(file => {
    const object = retained.get(file.key);
    return !object || object.http_metadata?.contentType !== file.type || object.size !== file.size || object.etag !== file.etag;
  });
  await runBounded(missing, concurrency, async file => {
    await upload({ ...destination, ...file });
  });
  return { total: files.length, uploaded: missing.length };
}

/** Seed externalized desktop assets into local Wrangler R2 for `npm run dev` (fast-pathed by stamp). */
export async function ensureLocalDesktopAssets({
  bucket = 'tendriller-local-files',
  manifestPath = join(root, 'dist/kit/templates/desktop/desktop-assets.mjs'),
  sourceDir = join(root, 'docs/tutorial/templates/desktop-assets'),
  configPath = join(root, 'server/wrangler.jsonc'),
  persistTo = null,
  stateDir = persistTo ? join(persistTo, 'v3/r2') : join(root, 'server/.wrangler/state/v3/r2'),
  upload = uploadRuntimeFile,
  concurrency = 6,
}: {
  bucket?: string;
  manifestPath?: string;
  sourceDir?: string;
  configPath?: string;
  persistTo?: string | null;
  stateDir?: string;
  upload?: typeof uploadRuntimeFile;
  concurrency?: number;
} = {}): Promise<{ installed: number; total: number }> {
  const files = await declaredDesktopAssets({ manifestPath, sourceDir });
  if (!files.length) return { installed: 0, total: 0 };
  const stampPath = join(stateDir, `${bucket}.desktop-assets.json`);
  let installed: Record<string, string> = {};
  try {
    const raw = JSON.parse(readFileSync(stampPath, 'utf8')) as unknown;
    if (raw && typeof raw === 'object') installed = raw as Record<string, string>;
  } catch { /* not seeded yet */ }
  const missing = files.filter(file => installed[file.key] !== file.sha256);
  if (!missing.length) return { installed: 0, total: files.length };
  await runBounded(missing, concurrency, async file => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await upload({ bucket, key: file.key, path: file.path, type: file.type, remote: false, configPath, ...(persistTo ? { persistTo } : {}) });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= 6 || !/SQLITE_BUSY|database is locked/iu.test(message)) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 150 * (attempt + 1) + Math.floor(Math.random() * 150)));
      }
    }
  });
  mkdirSync(stateDir, { recursive: true });
  const wanted = Object.fromEntries(files.map(file => [file.key, file.sha256]));
  writeFileSync(stampPath, JSON.stringify({ ...installed, ...wanted }, null, 2) + '\n');
  return { installed: missing.length, total: files.length };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw Error('Usage: node scripts/publish-runtime.ts --config server/wrangler.<environment>.jsonc');
  const configPath = resolve(root, values.config);
  const result = await publishRuntime({ configPath });
  const desktop = await publishDesktopAssets({ configPath });
  console.log(`Retained runtime ${result.id} (${result.files} file uploads, ${result.resources} resource uploads, ${desktop.uploaded}/${desktop.total} desktop assets).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
