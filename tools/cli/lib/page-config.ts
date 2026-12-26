// Lightweight, zero-esbuild page configuration, boot hints, startup diagnostics, entry resolution, and output writers.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { PageSources } from '../../../contract/source-types.d.mts';
import type { PageContext } from './workspace.ts';

const decoder = new TextDecoder('utf-8', { fatal: true });
const failure = (code: string, message: string, extra: Record<string, unknown> = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...extra });

export const BOOT_HINTS_FILE = 'tendriller-boot.json';
export const BUNDLE_RECEIPT_PATH = 'tendriller-build.json';

/** Preferred entry extensions for pages, templates, and shared kit modules (`.ts` first, `.mjs` fallback). */
export const PAGE_ENTRY_EXTENSIONS = Object.freeze(['.ts', '.mjs'] as const);
/** Source module extensions accepted when scanning declarative `modules` directories. */
export const SOURCE_MODULE_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx'] as const);
export const SOURCE_MODULE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;

/** Resolve `<dir>/<base>.ts` first, then `<dir>/<base>.mjs`; returns the file name or null. */
export function resolveEntryFile(dir: string, base: string): string | null {
  for (const ext of PAGE_ENTRY_EXTENSIONS) {
    const candidate = `${base}${ext}`;
    if (existsSync(join(dir, candidate))) return candidate;
  }
  return null;
}

/** Resolve `<dir>/<base>.ts` first, then `<dir>/<base>.mjs`; returns the full path or null. */
export function resolveEntryPath(dir: string, base: string): string | null {
  const file = resolveEntryFile(dir, base);
  return file ? join(dir, file) : null;
}

export interface BundleFileEntry {
  path: string;
  bytes: Uint8Array;
}

export interface BundleReceipt {
  format: 'tendriller/bundle-receipt/v1';
  authority: 'release-publisher';
  engine: unknown;
  version: unknown;
  source: string | null;
  outputs: { path: string; size: number; sha256: string }[];
}

export async function bundleReceipt(
  files: BundleFileEntry[],
  { engine, version, source = null }: { engine: unknown; version: unknown; source?: unknown },
): Promise<BundleReceipt> {
  const seen = new Set([BUNDLE_RECEIPT_PATH]);
  const outputs = files.map(({ path, bytes }) => {
    if (seen.has(path)) throw Error('Duplicate or reserved bundle path ' + path);
    seen.add(path);
    return { path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    format: 'tendriller/bundle-receipt/v1',
    authority: 'release-publisher',
    engine,
    version,
    source: typeof source === 'string' ? source : null,
    outputs,
  };
}

export interface PageBootHintsOptions {
  wasm?: string[];
  builtins?: Record<string, string>;
  modules?: string[];
}

export interface PageBootHints {
  format: 'tendriller-boot/v1';
  document: 'index.html';
  configuration: 'configuration.json';
  modules: string[];
  worker: 'worker.mjs';
  wasm: string[];
  builtins: Record<string, string>;
  workerModules: string[];
}

// The host and the browser consume the same publication-relative boot graph.
// Keep key order stable for pinned builds. Lazy imports stay out of both lists.
export function pageBootHints(
  modules: string[],
  { wasm = [], builtins = {}, modules: workerModules = ['worker.mjs'] }: PageBootHintsOptions = {},
): PageBootHints {
  return {
    format: 'tendriller-boot/v1',
    document: 'index.html',
    configuration: 'configuration.json',
    modules,
    worker: 'worker.mjs',
    wasm,
    builtins,
    workerModules,
  };
}

/** A keyed page link's `/s/<key>/` segment: the link is the owner's or a guest's, never public. */
const KEYED_PAGE_LINK = /\/s\/[A-Za-z0-9_-]{8,}(?:\/|$)/u;

/**
 * Refuse a public artifact that names a keyed page link (`/s/<key>/`) or the page's own link key:
 * the published release is readable by anyone the page serves, so only the page's bare address
 * may appear. `secrets` are further strings (the page key) that may never appear anywhere.
 */
export function assertNoOwnerLinks<T>(
  value: T,
  { secrets = [], where = 'configuration.json' }: { secrets?: unknown[]; where?: string } = {},
): T {
  const keys = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 8);
  const visit = (item: unknown, path: string): void => {
    if (typeof item === 'string') {
      if (KEYED_PAGE_LINK.test(item) || keys.some(key => item.includes(key))) {
        throw failure('public_owner_link', `${where} ${path || 'value'} names a keyed page link; a public artifact may name only the page's bare address.`);
      }
    } else if (Array.isArray(item)) item.forEach((entry, index) => visit(entry, `${path}[${index}]`));
    else if (item && typeof item === 'object') {
      for (const [name, entry] of Object.entries(item)) {
        visit(name, path);
        visit(entry, path ? `${path}.${name}` : name);
      }
    }
  };
  visit(value, '');
  return value;
}

/** The page's public address: its origin, without the `/s/<key>/` link the agent holds. */
function barePageAddress(pageUrl: string | null | undefined): string | null | undefined {
  return typeof pageUrl === 'string' && pageUrl ? `${new URL(pageUrl).origin}/` : pageUrl;
}

/** The page link key in `pageUrl`, if it is a keyed link. */
function pageLinkKey(pageUrl: string | null | undefined): string | null {
  if (!pageUrl) return null;
  try { return /^\/s\/([A-Za-z0-9_-]+)\//u.exec(new URL(pageUrl).pathname)?.[1] ?? null; } catch { return null; }
}

const SOURCE_FIELDS = new Set(['space', 'rights', 'why']);

/**
 * The other places a page works with, by the page's own names for them (docs/NAMLU.md). Namlu checks the same.
 */
export function pageSources(sources: unknown, namlu: unknown): PageSources {
  const invalid = (message: string): never => { throw failure('page_sources_invalid', `tendril.json "sources": ${message}`); };
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) invalid('write an object, with a name of yours for each source.');
  const entries = Object.entries(sources as Record<string, unknown>);
  if (entries.length < 1 || entries.length > 20) invalid('name 1 to 20 sources, or leave the field out.');
  let service: URL | undefined;
  try { service = new URL(String(namlu)); } catch { /* validated below */ }
  if (!service || service.origin !== namlu || !/^https?:$/u.test(service.protocol)) {
    invalid('"configuration" needs "namlu", the address of the Namlu service that has the Spaces, e.g. "https://namlu.example".');
  }
  return Object.freeze(Object.fromEntries(entries.map(([name, value]) => {
    if (!/^[a-z][A-Za-z0-9_]{0,31}$/u.test(name)) invalid(`"${name}" is no name for a source. Start with a small letter, then letters, digits and _ (at most 32).`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`"${name}" must be an object with "space", "rights" and "why".`);
    const source = value as Record<string, unknown>;
    const unknown = Object.keys(source).find(field => !SOURCE_FIELDS.has(field));
    if (unknown !== undefined) invalid(`"${name}" has a field "${unknown}". There are "space", "rights" and "why".`);
    const { space, rights = 'read', why } = source;
    if (typeof space !== 'string' || !(space === '*' || /^[a-z0-9][a-z0-9-]{0,62}$/u.test(space))) invalid(`"${name}" needs "space": the app its Space has, the Space's id, or "*" for any Space.`);
    if (rights !== 'read' && rights !== 'write') invalid(`"${name}" has "rights" that are neither "read" nor "write".`);
    if (typeof why !== 'string' || why.trim() !== why || !why || why.length > 200 || /[\p{C}\p{Zl}\p{Zp}]/u.test(why)) invalid(`"${name}" needs "why": one line for the person who is asked, at most 200 characters.`);
    return [name, Object.freeze({ space, rights, why } as PageSources[string])];
  })));
}

export interface PageConfigurationOptions {
  configuration?: Record<string, unknown>;
  template?: { name: string; version: unknown };
  params?: Record<string, unknown>;
}

/**
 * The page's public `configuration.json`: its identity (the bare address, never the agent's keyed
 * link), passkey offer, template and params (after `prepared.json` proves this agent prepared this
 * exact page). Refuses a configuration that names a keyed page link.
 */
export async function pageConfiguration(
  context: PageContext,
  { configuration = {}, template, params = {} }: PageConfigurationOptions = {},
): Promise<Record<string, unknown>> {
  // The machine that made the page prepared it; one that joined it later has the join's record instead
  const joined = await context.readPrivate('initialized.json', true) as { joined?: boolean; applicationId?: string; publicKey?: string } | null;
  const prepared = await context.readPrivate('prepared.json', true) as { applicationId?: string; publisherKey?: string } | null
    ?? (joined?.joined === true ? { applicationId: joined.applicationId, publisherKey: joined.publicKey } : null);
  if (!prepared || prepared.applicationId !== context.page.applicationId || prepared.publisherKey !== context.signer.publicKey) {
    throw failure('page_not_prepared', `This machine has neither made nor joined this page. Join it with \`tendril connect ${context.page.id}\`, or finish creating it with \`tendril page init\`.`);
  }
  const passkey = (await context.readPrivate('passkey.json', true).catch(() => null) as { scope?: string } | null)?.scope;
  return assertNoOwnerLinks({
    applicationId: context.page.applicationId,
    page_url: barePageAddress(context.page.pageUrl),
    serviceOrigin: context.service,
    pageId: context.page.id,
    ...(passkey === 'page' || passkey === 'off' ? { passkey } : {}),
    ...configuration,
    ...(configuration.sources !== undefined ? { sources: pageSources(configuration.sources, configuration.namlu) } : {}),
    ...(template ? { template: { name: template.name, version: template.version } } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  }, { secrets: [pageLinkKey(context.page.pageUrl)] });
}

export interface PageStartupReport {
  hintedFiles?: number;
  hintedBytes?: number;
  largest?: { path: string; bytes: number }[];
  warnings?: string[];
}

// Diagnostic only. Do not write measurements into a reproducible publication.
// Count each local path once, even if the document and Worker both import it.
export function pageStartupReport(files: Map<string, Uint8Array>): PageStartupReport | undefined {
  const hints = files.get(BOOT_HINTS_FILE);
  if (!hints) return files.has('worker.mjs') ? { warnings: ['No boot hints. Check worker startup in a cold browser.'] } : undefined;
  let boot: Record<string, unknown> | undefined;
  try { boot = JSON.parse(decoder.decode(hints)) as Record<string, unknown>; } catch { /* handled below */ }
  if (boot?.format !== 'tendriller-boot/v1') return { warnings: ['Invalid boot hints. The runtime cannot start the worker early.'] };
  const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
  const portable = boot.protocol === 'tendriller-page-build/v3-wasm';
  const configuration = boot.configuration ?? (portable ? 'configuration.json' : undefined);
  const paths = new Set(
    [
      boot.document ?? 'index.html',
      configuration,
      portable ? boot.entry : undefined,
      ...list(boot.modules),
      boot.worker,
      ...list(boot.workerModules),
      ...list(boot.wasm),
    ].filter((path): path is string => typeof path === 'string'),
  );
  const missing = [...paths].filter(path => !files.has(path));
  const assets = [...paths]
    .filter(path => files.has(path))
    .map(path => ({ path, bytes: files.get(path)!.byteLength }));
  assets.sort((a, b) => b.bytes - a.bytes);
  const warnings: string[] = [];
  if (missing.length) warnings.push('Missing startup files: ' + missing.join(', '));
  if (!boot.worker && files.has('worker.mjs')) warnings.push('The worker can only start after the page opens it.');
  if (!configuration && files.has('configuration.json')) warnings.push('The host cannot preload configuration from these hints.');
  if (list(boot.modules).length > 16) warnings.push('Only the first 16 page modules receive host preload hints.');
  return {
    hintedFiles: assets.length,
    hintedBytes: assets.reduce((sum, item) => sum + item.bytes, 0),
    largest: assets.slice(0, 3),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Write built files to `output` (replacing it). */
export async function writePageOutput(output: string, files: Map<string, Uint8Array>): Promise<void> {
  const { mkdir, rm, writeFile } = await import('node:fs/promises');
  await rm(output, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(output, path)), { recursive: true });
    await writeFile(join(output, path), bytes);
  }
}

const ASSET_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

export function guessAssetType(path: string): string {
  const ext = posix.extname(path).toLowerCase();
  return ASSET_TYPES[ext] ?? 'application/octet-stream';
}
