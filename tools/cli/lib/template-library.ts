// Downloadable template libraries: global catalog (tendriller-contrib / self-hosted HTTPS index.json)
// and E2EE Tendril-page-backed libraries (personal Home Tendril, org Home Tendril, or any Tendril
// page carrying `templates/<name>/template.json` in its `chronolog/source` repository).
//
// Installed templates record `.template-source.json` with per-file SHA-256 digests so
// `tendril template update` updates unmodified files cleanly and never clobbers local edits
// unless `--force` is passed.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { unpackTarGz } from '@tendriller/core/archive';
import { DEFAULT_GLOBAL_TEMPLATE_CATALOG } from '@tendriller/core/onboarding';
import type { SourceRepo } from '@tendriller/core/source';
import type { WorkspaceHomes } from './home.ts';
import {
  TEMPLATE_FILE,
  builtinTemplatesDir,
  detectRepoRoot,
  installedTemplateDir,
  installedTemplateNames,
  listTemplates,
  loadTemplate,
  validateManifest,
} from './template-registry.ts';

export { DEFAULT_GLOBAL_TEMPLATE_CATALOG };

export const TEMPLATE_CATALOG_FORMAT = 'tendriller-template-catalog/v1';
export const TEMPLATE_SOURCE_LOCK_FILE = '.template-source.json';
export const TEMPLATE_SOURCE_LOCK_FORMAT = 'tendriller-template-source/v1';

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const SKIP_DIRS = new Set(['dist', 'node_modules', '.git']);
const SKIP_FILES = new Set(['.DS_Store', TEMPLATE_SOURCE_LOCK_FILE]);
const NAME = /^[a-z][a-z0-9-]{0,47}$/u;

/** The Tendril page a library lives on. */
export interface LibraryTarget {
  id?: string;
  slug?: string;
}

/** Attaches to a library page and hands `fn` its source repository. */
export type SourceLibraryOpener = <T>(
  target: LibraryTarget,
  fn: (repo: SourceRepo, page: { id: string }) => Promise<T>,
) => Promise<T>;

/** Where an installed template came from. */
export interface Provenance {
  source: string;
  sourceUrl?: string;
  pageId?: string;
  commitSha?: string;
  archiveSha256?: string;
  version: string;
}

/** `.template-source.json`; `files` maps each path to its SHA-256. */
export interface TemplateLock extends Provenance {
  format: string;
  name: string;
  installedAt: string;
  files: Record<string, string>;
}

export interface CatalogEntry {
  name: string;
  version: string;
  title: string;
  description: string;
  icon?: string;
  tags?: string[];
  choose?: string[];
  archive: string;
  sha256: string;
  size: number | null;
  digest: string | null;
  files: object | null;
}

const failure = (code: string, message: string, exit = 64) => Object.assign(new Error(message), { code, exit });
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function readBoundedBytes(response: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw failure('template_download_too_large', `${label} exceeds ${maxBytes} bytes.`, 1);
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw failure('template_download_too_large', `${label} exceeds ${maxBytes} bytes.`, 1);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// The same relative path must identify the same file on POSIX and Windows installations.
function checkTemplatePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || /[\\:\x00]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw failure('template_archive_unsafe', `Unsafe template path: ${path}`, 1);
  }
}

function validateCatalogUrl(raw: string): string {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw failure('template_source_invalid', `Invalid template catalog URL: ${raw}`); }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw failure('template_source_invalid', `Template catalog URL must use https:// (got ${parsed.protocol}).`);
  }
  return parsed.href;
}

/** Resolve the global catalog URL from env override, service `/.well-known/tendriller.json`, or default. */
export async function resolveGlobalCatalogUrl(
  { serviceOrigin, fetcher = globalThis.fetch, signal }: {
    serviceOrigin?: string | null;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  if (process.env.TENDRIL_TEMPLATE_CATALOG_URL?.trim()) {
    return validateCatalogUrl(process.env.TENDRIL_TEMPLATE_CATALOG_URL.trim());
  }
  if (serviceOrigin) {
    try {
      const wellKnown = new URL('/.well-known/tendriller.json', serviceOrigin).href;
      const res = await fetcher(wellKnown, {
        headers: { Accept: 'application/json' },
        signal: signal ?? AbortSignal.timeout(6_000),
      });
      if (res.ok) {
        const doc = (await res.json()) as { templates?: { global?: unknown } } | null;
        const url = doc?.templates?.global;
        if (typeof url === 'string' && url.trim()) return validateCatalogUrl(url.trim());
      }
    } catch { /* fall back to canonical default */ }
  }
  return DEFAULT_GLOBAL_TEMPLATE_CATALOG;
}

/** Fetch and validate a static HTTP(S) `tendriller-template-catalog/v1` index. */
export async function fetchHttpTemplateCatalog(
  catalogUrl: string,
  { fetcher = globalThis.fetch, signal }: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<{ catalogUrl: string; templates: CatalogEntry[] }> {
  const checkedUrl = validateCatalogUrl(catalogUrl);
  const res = await fetcher(checkedUrl, {
    headers: { Accept: 'application/json' },
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw failure('template_catalog_unavailable', `Template catalog ${checkedUrl} returned HTTP ${res.status}.`, 1);
  const bytes = await readBoundedBytes(res, MAX_CATALOG_BYTES, checkedUrl);
  let doc: { format?: unknown; templates?: unknown } | null;
  try { doc = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw failure('template_catalog_invalid', `Template catalog ${checkedUrl} is not valid JSON.`, 1); }
  if (doc?.format !== TEMPLATE_CATALOG_FORMAT || !Array.isArray(doc.templates)) {
    throw failure('template_catalog_invalid', `Template catalog ${checkedUrl} must declare format "${TEMPLATE_CATALOG_FORMAT}".`, 1);
  }
  const templates: CatalogEntry[] = (doc.templates as Record<string, unknown>[]).map(item => ({
    name: String(item.name ?? ''),
    version: String(item.version ?? ''),
    title: String(item.title ?? ''),
    description: String(item.description ?? ''),
    ...(item.icon ? { icon: String(item.icon) } : {}),
    ...(Array.isArray(item.tags) ? { tags: item.tags.map(String) } : {}),
    ...(Array.isArray(item.choose) ? { choose: item.choose.map(String) } : {}),
    archive: typeof item.archive === 'string' ? item.archive : '',
    sha256: typeof item.sha256 === 'string' ? item.sha256 : '',
    size: Number.isSafeInteger(item.size) ? (item.size as number) : null,
    digest: typeof item.digest === 'string' ? item.digest : null,
    files: item.files && typeof item.files === 'object' ? item.files : null,
  })).filter(item => NAME.test(item.name));
  return { catalogUrl: checkedUrl, templates };
}

/** Download and hash-verify one template archive from an HTTP(S) catalog, returning `{ entry, files: Map<relPath, Uint8Array>, catalogUrl }`. */
export async function downloadHttpTemplate(
  catalogUrl: string,
  name: string,
  { fetcher = globalThis.fetch, signal }: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
) {
  if (!NAME.test(name)) throw failure('template_unknown', `Invalid template name "${name}".`);
  const catalog = await fetchHttpTemplateCatalog(catalogUrl, { fetcher, signal });
  const entry = catalog.templates.find(item => item.name === name);
  if (!entry) throw failure('template_not_found', `Template "${name}" was not found in ${catalog.catalogUrl}.`, 1);
  if (!entry.archive || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
    throw failure('template_catalog_invalid', `Catalog entry "${name}" is missing an archive path or SHA-256 checksum.`, 1);
  }
  const archiveUrl = validateCatalogUrl(new URL(entry.archive, catalog.catalogUrl).href);
  const res = await fetcher(archiveUrl, { signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw failure('template_download_failed', `Could not download ${archiveUrl} (HTTP ${res.status}).`, 1);
  const bytes = await readBoundedBytes(res, MAX_ARCHIVE_BYTES, archiveUrl);
  const actualSha = sha256(bytes);
  if (actualSha !== entry.sha256) {
    throw failure('template_hash_mismatch', `Checksum mismatch for ${name} from ${archiveUrl}: expected ${entry.sha256}, got ${actualSha}.`, 1);
  }
  const unpacked = unpackTarGz(bytes, { maxTotalBytes: MAX_UNPACKED_BYTES });
  const files = new Map<string, Uint8Array>();
  for (const [rawPath, data] of unpacked.entries()) {
    const clean = rawPath.replace(/^\.\/+/u, '');
    if (!clean || clean.endsWith('/')) continue;
    checkTemplatePath(clean);
    if (clean === TEMPLATE_SOURCE_LOCK_FILE) continue;
    files.set(clean, new Uint8Array(data));
  }
  const manifestBytes = files.get(TEMPLATE_FILE);
  if (!manifestBytes) throw failure('template_invalid', `Downloaded template "${name}" is missing ${TEMPLATE_FILE}.`, 1);
  const manifest = validateManifest(JSON.parse(new TextDecoder().decode(manifestBytes)), name);
  return { catalogUrl: catalog.catalogUrl, entry, manifest, files, archiveSha256: actualSha };
}

async function sourceTree(repo: SourceRepo, ref: string | undefined) {
  const first = await repo.tree(ref, { limit: 10_000 });
  const files = [...first.files];
  let cursor = first.cursor;
  const visited = new Set<string>();
  while (cursor) {
    if (visited.has(cursor)) throw failure('template_source_inconsistent', 'Tree pagination repeated a cursor.');
    visited.add(cursor);
    const next = await repo.tree(first.commitSha as string, { cursor, limit: 10_000 });
    if (next.commitSha !== first.commitSha) {
      throw failure('template_source_inconsistent', 'Could not read the complete template tree.');
    }
    files.push(...next.files);
    cursor = next.cursor;
  }
  return { commitSha: first.commitSha, files };
}

/** List templates stored under `templates/<name>/template.json` inside a Tendril page's `chronolog/source` repo. */
export async function listSourceLibraryTemplates(repo: SourceRepo, { ref }: { ref?: string } = {}) {
  const tree = await sourceTree(repo, ref);
  const manifests = (tree.files ?? []).filter(file => /^templates\/[a-z][a-z0-9-]{0,47}\/template\.json$/u.test(file.path));
  const out: {
    name: string;
    version: string;
    title: string;
    description: string;
    icon?: string;
    tags?: string[];
    choose?: string[];
    commitSha: string;
  }[] = [];
  for (const item of manifests) {
    const name = item.path.split('/')[1];
    if (!name) continue;
    const read = await repo.read(tree.commitSha as string, item.path);
    try {
      const manifest = validateManifest(JSON.parse(new TextDecoder().decode(read.bytes)), name);
      out.push({
        name: manifest.name,
        version: manifest.version,
        title: manifest.title,
        description: manifest.description,
        ...(manifest.icon ? { icon: manifest.icon } : {}),
        ...(Array.isArray(manifest.tags) ? { tags: manifest.tags } : {}),
        ...(Array.isArray(manifest.choose) ? { choose: manifest.choose } : {}),
        commitSha: tree.commitSha as string,
      });
    } catch { /* skip malformed entries when listing */ }
  }
  return { commitSha: tree.commitSha, templates: out.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** Read all files of `templates/<name>/*` from a Tendril page's `chronolog/source` repo. */
export async function readSourceLibraryTemplate(repo: SourceRepo, name: string, { ref }: { ref?: string } = {}) {
  if (!NAME.test(name)) throw failure('template_unknown', `Invalid template name "${name}".`);
  const tree = await sourceTree(repo, ref);
  const prefix = `templates/${name}/`;
  const matching = (tree.files ?? []).filter(file => file.path.startsWith(prefix));
  if (!matching.length) throw failure('template_not_found', `Template "${name}" was not found in this Tendril library.`, 1);
  const files = new Map<string, Uint8Array>();
  for (const item of matching) {
    const rel = item.path.slice(prefix.length);
    if (rel === TEMPLATE_SOURCE_LOCK_FILE) continue;
    checkTemplatePath(rel);
    const read = await repo.read(tree.commitSha as string, item.path);
    files.set(rel, new Uint8Array(read.bytes));
  }
  const manifestBytes = files.get(TEMPLATE_FILE);
  if (!manifestBytes) throw failure('template_invalid', `Library template "${name}" is missing ${TEMPLATE_FILE}.`, 1);
  const manifest = validateManifest(JSON.parse(new TextDecoder().decode(manifestBytes)), name);
  return { commitSha: tree.commitSha as string, manifest, files };
}

async function collectLocalTemplateFiles(dir: string, prefix = '', out: Map<string, Uint8Array> = new Map()): Promise<Map<string, Uint8Array>> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectLocalTemplateFiles(join(dir, entry.name), `${prefix}${entry.name}/`, out);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      out.set(`${prefix}${entry.name}`, new Uint8Array(await readFile(join(dir, entry.name))));
    }
  }
  return out;
}

/** Publish a local template (from repo, workspace, or builtin) into a Tendril library's `chronolog/source`. */
export async function publishTemplateToSourceLibrary(
  repo: SourceRepo,
  workspaceRoot: string,
  name: string,
  { repoRoot, ref, message, author }: {
    repoRoot?: string | null;
    ref?: string;
    message?: string;
    author?: Parameters<SourceRepo['commit']>[0]['author'];
  } = {},
) {
  const template = await loadTemplate(workspaceRoot, name, { repoRoot });
  const localFiles = await collectLocalTemplateFiles(template.directory);
  if (!localFiles.has(TEMPLATE_FILE)) {
    throw failure('template_invalid', `Template "${name}" has no ${TEMPLATE_FILE} in ${template.directory}.`);
  }
  const tree = await sourceTree(repo, ref);
  const prefix = `templates/${name}/`;
  const patch: Record<string, Uint8Array | null> = {};
  for (const existing of tree.files ?? []) {
    if (existing.path.startsWith(prefix)) {
      const rel = existing.path.slice(prefix.length);
      if (!localFiles.has(rel)) patch[existing.path] = null;
    }
  }
  for (const [rel, bytes] of localFiles.entries()) {
    patch[`${prefix}${rel}`] = bytes;
  }
  const commit = await repo.commit({
    patch,
    ref,
    expectedOldSha: tree.commitSha,
    message: message || `Publish template ${name}@${template.version}`,
    ...(author ? { author } : {}),
    skipIfUnchanged: true,
  });
  return {
    name,
    version: template.version,
    scope: template.scope,
    files: localFiles.size,
    commitSha: commit.commitSha ?? commit.sha ?? null,
    outcome: commit.outcome ?? 'committed',
  };
}

function targetTemplatesRoot(workspaceRoot: string, { repoRoot }: { repoRoot?: string | null } = {}) {
  if (repoRoot) {
    const resolved = detectRepoRoot(resolve(repoRoot)) ?? resolve(repoRoot);
    return { scope: 'repo', dir: join(resolved, '.tendriller', 'templates'), repoRoot: resolved };
  }
  return { scope: 'workspace', dir: join(resolve(workspaceRoot), 'templates'), repoRoot: null };
}

async function readLockFile(templateDir: string): Promise<TemplateLock | null> {
  try {
    const raw = JSON.parse(await readFile(join(templateDir, TEMPLATE_SOURCE_LOCK_FILE), 'utf8'));
    if (raw?.format === TEMPLATE_SOURCE_LOCK_FORMAT) return raw as TemplateLock;
  } catch { /* absent or malformed */ }
  return null;
}

/** Check whether any file in `templateDir` was modified locally relative to its `.template-source.json` lockfile. */
export async function detectLocalTemplateEdits(templateDir: string) {
  const lock = await readLockFile(templateDir);
  if (!lock) return { tracked: false as const, modified: [] as string[], added: [] as string[], removed: [] as string[] };
  const current = await collectLocalTemplateFiles(templateDir);
  const trackedFiles = lock.files ?? {};
  const modified: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [rel, expectedSha] of Object.entries(trackedFiles)) {
    const bytes = current.get(rel);
    if (!bytes) removed.push(rel);
    else if (sha256(bytes) !== expectedSha) modified.push(rel);
  }
  for (const rel of current.keys()) {
    if (!Object.hasOwn(trackedFiles, rel)) added.push(rel);
  }
  return { tracked: true as const, lock, modified, added, removed };
}

/**
 * Atomically write a verified template file map into `<workspace>/templates/<name>` (or repo `.tendriller/templates/<name>`)
 * along with `.template-source.json` provenance. Refuses to clobber unmanaged directories or locally edited files unless `force`.
 */
export async function writeInstalledTemplate(
  workspaceRoot: string,
  name: string,
  files: Map<string, Uint8Array>,
  provenance: Provenance,
  { repoRoot, force = false }: { repoRoot?: string | null; force?: boolean } = {},
) {
  if (!NAME.test(name)) throw failure('template_invalid', 'Invalid template name.');
  const target = targetTemplatesRoot(workspaceRoot, { repoRoot });
  const state = join(target.dir, '.install', name);
  await mkdir(state, { recursive: true });
  // An OS-backed SQLite lock is released even when the installer is killed.
  await writeFile(join(target.dir, '.install', '.gitignore'), '*\n', { flag: 'wx' }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
  });
  const { DatabaseSync } = await import('node:sqlite');
  const gate = new DatabaseSync(join(state, 'lock.sqlite'));
  try {
    gate.exec('BEGIN IMMEDIATE');
    return await installLocked(target, state, workspaceRoot, name, files, provenance, force);
  } finally {
    gate.close();
  }
}

async function installLocked(
  target: ReturnType<typeof targetTemplatesRoot>,
  state: string,
  workspaceRoot: string,
  name: string,
  files: Map<string, Uint8Array>,
  provenance: Provenance,
  force: boolean,
) {
  const destination = join(target.dir, name);
  const previous = join(state, 'previous');
  if (existsSync(previous)) {
    if (existsSync(destination)) await rm(previous, { recursive: true });
    else await rename(previous, destination);
  }
  if (existsSync(destination)) {
    const diff = await detectLocalTemplateEdits(destination);
    if (!force) {
      if (!diff.tracked) {
        throw failure('template_exists_unmanaged', `${destination} already exists and was not installed from a template library. Pass --force to overwrite.`);
      }
      const dirty = [...diff.modified, ...diff.added, ...diff.removed];
      if (dirty.length) {
        throw failure('template_locally_modified', `${name} has local edits (${dirty.join(', ')}). Pass --force to overwrite them.`);
      }
    }
  }
  const stage = join(state, 'pending');
  await rm(stage, { recursive: true, force: true });
  const fileHashes: Record<string, string> = {};
  try {
    await mkdir(stage, { recursive: true });
    for (const [rel, bytes] of [...files.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      checkTemplatePath(rel);
      const destFile = join(stage, rel);
      await mkdir(dirname(destFile), { recursive: true });
      await writeFile(destFile, bytes);
      fileHashes[rel] = sha256(bytes);
    }
    const lock: TemplateLock = {
      format: TEMPLATE_SOURCE_LOCK_FORMAT,
      source: provenance.source,
      ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
      ...(provenance.pageId ? { pageId: provenance.pageId } : {}),
      ...(provenance.commitSha ? { commitSha: provenance.commitSha } : {}),
      ...(provenance.archiveSha256 ? { archiveSha256: provenance.archiveSha256 } : {}),
      name,
      version: provenance.version,
      installedAt: new Date().toISOString(),
      files: fileHashes,
    };
    await writeFile(join(stage, TEMPLATE_SOURCE_LOCK_FILE), JSON.stringify(lock, null, 2) + '\n');
    if (existsSync(destination)) await rename(destination, previous);
    await rename(stage, destination);
    await rm(previous, { recursive: true, force: true });
  } catch (error) {
    if (!existsSync(destination) && existsSync(previous)) await rename(previous, destination);
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    name,
    version: provenance.version,
    scope: target.scope,
    directory: relative(target.repoRoot ?? resolve(workspaceRoot), destination).replaceAll('\\', '/'),
    source: provenance.source,
    ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
    ...(provenance.commitSha ? { commitSha: provenance.commitSha } : {}),
    ...(provenance.archiveSha256 ? { archiveSha256: provenance.archiveSha256 } : {}),
    files: Object.keys(fileHashes).length,
  };
}

/** Describe all configured template sources for `tendril template sources`. */
export async function describeTemplateSources(
  workspaceRoot: string,
  { repoRoot, serviceOrigin, homeInfo, fetcher, signal }: {
    repoRoot?: string | null;
    serviceOrigin?: string | null;
    homeInfo?: WorkspaceHomes;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
) {
  const sources: Record<string, unknown>[] = [];
  if (repoRoot) {
    const resolved = detectRepoRoot(resolve(repoRoot)) ?? resolve(repoRoot);
    sources.push({ id: 'repo', kind: 'local', path: join(resolved, '.tendriller', 'templates'), exists: existsSync(join(resolved, '.tendriller', 'templates')) });
  }
  const wsDir = join(resolve(workspaceRoot), 'templates');
  sources.push({ id: 'workspace', kind: 'local', path: wsDir, exists: existsSync(wsDir) });
  if (homeInfo?.account) {
    sources.push({ id: 'account', kind: 'tendril', pageId: homeInfo.account.id, ...(homeInfo.account.slug ? { slug: homeInfo.account.slug } : {}), ...(homeInfo.account.url ? { url: homeInfo.account.url } : {}) });
  }
  for (const org of homeInfo?.orgs ?? []) {
    sources.push({ id: `org:${org.scope}`, kind: 'tendril', scope: org.scope, pageId: org.id, ...(org.slug ? { slug: org.slug } : {}), ...(org.url ? { url: org.url } : {}) });
  }
  const globalUrl = await resolveGlobalCatalogUrl({ serviceOrigin, fetcher, signal });
  sources.push({ id: 'global', kind: 'catalog', url: globalUrl });
  const builtin = builtinTemplatesDir(workspaceRoot);
  sources.push({ id: 'builtin', kind: 'builtin', path: builtin, exists: Boolean(builtin) });
  return { sources };
}

/** Search templates across local + remote sources with optional query string. */
export async function searchTemplates({
  workspaceRoot,
  repoRoot,
  from = 'all',
  query = '',
  serviceOrigin,
  openSourceLibrary,
  homeInfo,
  fetcher = globalThis.fetch,
  signal,
}: {
  workspaceRoot?: string;
  repoRoot?: string | null;
  from?: string;
  query?: string;
  serviceOrigin?: string | null;
  openSourceLibrary?: SourceLibraryOpener;
  homeInfo?: WorkspaceHomes;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
} = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const matches = (item: { name: string; title: string; description: string; tags?: string[]; choose?: string[] }): boolean => {
    if (!q) return true;
    const hay = [item.name, item.title, item.description, ...(item.tags ?? []), ...(item.choose ?? [])].join(' ').toLowerCase();
    return hay.includes(q);
  };
  const results: { name: string; source: string; [key: string]: unknown }[] = [];
  const errors: { source: string; code: string; message: string }[] = [];

  const wantLocal = from === 'all' || from === 'local' || from === 'repo' || from === 'workspace' || from === 'builtin';
  if (wantLocal) {
    const local = await listTemplates(workspaceRoot as string, { repoRoot });
    for (const item of local) {
      if (from !== 'all' && from !== 'local' && item.scope !== from) continue;
      if (matches(item)) results.push({ ...item, source: item.scope });
    }
  }

  const wantGlobal = from === 'all' || from === 'global' || /^https?:\/\//u.test(from);
  if (wantGlobal) {
    try {
      const catalogUrl = /^https?:\/\//u.test(from) ? from : await resolveGlobalCatalogUrl({ serviceOrigin, fetcher, signal });
      const catalog = await fetchHttpTemplateCatalog(catalogUrl, { fetcher, signal });
      for (const item of catalog.templates) {
        if (matches(item)) results.push({ ...item, source: /^https?:\/\//u.test(from) ? catalogUrl : 'global', catalogUrl });
      }
    } catch (error) {
      if (from !== 'all') throw error;
      const { code, message } = error as Error & { code?: string };
      errors.push({ source: 'global', code: code ?? 'unavailable', message });
    }
  }

  const tendrilTargets: { label: string; target: LibraryTarget }[] = [];
  if (from === 'account' || (from === 'all' && homeInfo?.account)) {
    if (!homeInfo?.account) throw failure('home_not_configured', 'No personal Home Tendril is configured yet. Run `tendril home init` for the setup link.');
    tendrilTargets.push({ label: 'account', target: homeInfo.account });
  } else if (from.startsWith('org:')) {
    const orgScope = from.slice(4);
    const match = (homeInfo?.orgs ?? []).find(o => o.scope === orgScope || o.scope.endsWith(`:${orgScope}`));
    if (!match) throw failure('org_home_not_configured', `No Org Home Tendril found for "${orgScope}". Run \`tendril home init --org ${orgScope}\` first.`);
    tendrilTargets.push({ label: from, target: match });
  } else if (from.startsWith('tendril://')) {
    tendrilTargets.push({ label: from, target: { slug: from.slice('tendril://'.length).replace(/\/+$/u, '') } });
  } else if (from === 'all') {
    for (const org of homeInfo?.orgs ?? []) tendrilTargets.push({ label: `org:${org.scope}`, target: org });
  }

  if (openSourceLibrary) {
    for (const entry of tendrilTargets) {
      try {
        const listed = await openSourceLibrary(entry.target, repo => listSourceLibraryTemplates(repo));
        for (const item of listed.templates) {
          if (matches(item)) results.push({ ...item, source: entry.label });
        }
      } catch (error) {
        if (from !== 'all') throw error;
        const { code, message } = error as Error & { code?: string };
        errors.push({ source: entry.label, code: code ?? 'unavailable', message });
      }
    }
  }

  return { query: q || null, from, templates: results, ...(errors.length ? { warnings: errors } : {}) };
}

/** List installed library-tracked templates in `<workspace>/templates` (or repo `.tendriller/templates`). */
export async function listTrackedInstalledTemplates(workspaceRoot: string, { repoRoot }: { repoRoot?: string | null } = {}) {
  const target = targetTemplatesRoot(workspaceRoot, { repoRoot });
  const out: { name: string; directory: string; lock: TemplateLock }[] = [];
  for (const name of await installedTemplateNames(target.dir)) {
    const dir = installedTemplateDir(target.dir, name);
    const lock = await readLockFile(dir);
    if (lock) out.push({ name, directory: dir, lock });
  }
  return out;
}
